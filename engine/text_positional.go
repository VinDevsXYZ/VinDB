package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const positionalColumns = "  @columns"
const positionalColumnLimit = 1024
const positionalSearchLimit = 4096

// appendPositionalValue translates the literal's punctuation and primitive
// spellings without parsing an object tree or converting numeric values.
func appendPositionalValue(dst []byte, v json.RawMessage) ([]byte, error) {
	if !utf8.Valid(v) || !json.Valid(v) {
		return nil, fmt.Errorf("invalid positional literal")
	}
	quoted := false
	for i := 0; i < len(v); i++ {
		c := v[i]
		if quoted {
			switch c {
			case '"':
				dst = append(dst, '\'')
				quoted = false
			case '\\':
				dst = append(dst, c, v[i+1])
				i++
			case '\'':
				dst = append(dst, '\\', '\'')
			default:
				dst = append(dst, c)
			}
		} else {
			switch c {
			case '"':
				dst = append(dst, '\'')
				quoted = true
			case 'n':
				dst = append(dst, "None"...)
				i += 3
			case 't':
				dst = append(dst, "True"...)
				i += 3
			case 'f':
				dst = append(dst, "False"...)
				i += 4
			case ' ', '\t', '\r', '\n':
			default:
				dst = append(dst, c)
			}
		}
	}
	return dst, nil
}

func writePositionalCatalog(out io.Writer, all []Input) error {
	return writePositional(out, all, false)
}

func writePositional(out io.Writer, all []Input, series bool) error {
	return writePositionalMode(out, all, series, false)
}

func writePositionalPatterns(out io.Writer, all []Input) error {
	return writePositionalMode(out, all, true, true)
}

func writePositionalMode(out io.Writer, all []Input, series, textPatterns bool) error {
	if len(all) == 0 {
		return fmt.Errorf("empty VDON catalog")
	}
	// Do not grow a candidate table with the data. Exact matching repeats only;
	// an unobserved or unprofitable value always remains a literal.
	counts := make(map[string]int)
	fields := make([][]string, len(all))
	names := make(map[string]bool)
	for i, x := range all {
		if !bareField(x.Collection) || x.IDField == "" || !utf8.ValidString(x.IDField) || names[x.Collection] {
			return fmt.Errorf("invalid or duplicate collection or ID field")
		}
		names[x.Collection] = true
		frequencies := make(map[string]int)
		ids := make(map[string]bool, len(x.Records))
		for _, row := range x.Records {
			id, err := recordKey(row[x.IDField])
			if err != nil {
				return err
			}
			if ids[id] {
				return fmt.Errorf("duplicate record ID")
			}
			ids[id] = true
			// Only sort if this row could reach the cap. Before that point
			// every eligible new value fits, regardless of map iteration order.
			boundary := len(counts) < positionalSearchLimit && len(counts)+len(row)-1 > positionalSearchLimit
			var pending []string
			for k, v := range row {
				if k == x.IDField {
					continue
				}
				if !utf8.ValidString(k) {
					return fmt.Errorf("invalid UTF-8 field name")
				}
				frequencies[k]++
				if len(frequencies)+1 > positionalColumnLimit {
					return fmt.Errorf("too many positional columns")
				}
				if len(v) < 9 || len(v) > 1024 {
					continue
				}
				if n := counts[string(v)]; n > 0 {
					counts[string(v)] = n + 1
				} else if boundary {
					pending = append(pending, string(v))
				} else if len(counts) < positionalSearchLimit {
					counts[string(v)] = 1
				}
			}
			if len(pending) != 0 {
				sort.Strings(pending)
				for _, v := range pending {
					if n := counts[v]; n > 0 || len(counts) < positionalSearchLimit {
						counts[v] = n + 1
					}
				}
			}
		}
		keys := make([]string, 1, 1+len(frequencies))
		keys[0] = x.IDField
		for k := range frequencies {
			keys = append(keys, k)
		}
		sort.Slice(keys[1:], func(i, j int) bool {
			a, b := keys[i+1], keys[j+1]
			if frequencies[a] == frequencies[b] {
				return a < b
			}
			return frequencies[a] > frequencies[b]
		})
		fields[i] = keys
	}
	w := bufio.NewWriterSize(out, 64<<10)
	notes := make(map[string]string)
	candidates := make([]string, 0)
	for raw, n := range counts {
		if n > 1 {
			candidates = append(candidates, raw)
		}
	}
	sort.Strings(candidates)
	for _, raw := range candidates {
		value, err := appendPositionalValue(nil, json.RawMessage(raw))
		if err != nil {
			return err
		}
		ref := "^" + strconv.Itoa(len(notes)+2)
		if counts[raw]*(len(value)-len(ref)) <= len(ref)+len(value)+5 {
			continue
		}
		notes[raw] = ref
		w.WriteString(ref + " = ")
		w.Write(value)
		w.WriteByte('\n')
	}
	if len(notes) != 0 {
		w.WriteByte('\n')
	}
	var line []byte
	var template textTemplate
	generatedRows, generatedCells := 0, 0
	for i, x := range all {
		keys := fields[i]
		w.WriteString(x.Collection + "(" + fieldText(x.IDField) + "):\n")
		w.WriteString(positionalColumns + "(")
		headerBytes := len(positionalColumns) + 2
		for j, k := range keys {
			if j != 0 {
				w.WriteByte(',')
			}
			field := fieldText(k)
			headerBytes += len(field) + 1
			if headerBytes >= maxRow {
				return fmt.Errorf("positional layout exceeds line limit")
			}
			w.WriteString(field)
		}
		w.WriteString(")\n")
		var spans []seriesSpan
		blockStart := 0
		for at, literalUntil := 0, 0; at < len(x.Records); at++ {
			if series && at == literalUntil {
				spans = nil
				template = textTemplate{}
				blockStart = at
				available := min(seriesExpandedRows-generatedRows, (seriesExpandedCells-generatedCells)/len(keys))
				literalUntil = min(at+seriesMax, len(x.Records))
				if available >= seriesMin {
					rows := x.Records[at:literalUntil]
					if run := detectSeries(rows, keys, notes); run != nil {
						spans = []seriesSpan{{start: 0, count: len(rows), line: run}}
					} else {
						spans = findSeriesSpans(rows, keys, notes)
					}
				}
				// A text scope counts the positional rows following its header.
				// Do not interleave generated numeric spans inside it.
				if textPatterns && len(spans) == 0 {
					if plan, ok := detectTextTemplate(x.Records[at:literalUntil], keys, notes); ok {
						template = plan
						w.Write(template.directive())
					}
				}
			}
			if len(spans) > 0 && blockStart+spans[0].start == at {
				span := spans[0]
				spans = spans[1:]
				if generatedRows+span.count <= seriesExpandedRows && generatedCells+span.count*len(keys) <= seriesExpandedCells {
					w.Write(span.line)
					generatedRows += span.count
					generatedCells += span.count * len(keys)
					at += span.count - 1
					continue
				}
			}
			row := x.Records[at]
			line = append(line[:0], "  ("...)
			last := len(keys) - 1
			for last > 0 {
				if _, ok := row[keys[last]]; ok {
					break
				}
				last--
			}
			for j, k := range keys[:last+1] {
				if j != 0 {
					line = append(line, ',')
				}
				raw, ok := row[k]
				switch {
				case !ok:
					line = append(line, '~')
				case j != 0 && notes[string(raw)] != "":
					line = append(line, notes[string(raw)]...)
				default:
					var e error
					if template.rows > 0 && j == template.column {
						if mid, matched := template.encodedCell(raw); matched {
							line = append(line, '&')
							raw = quoteTextBody(mid)
						}
					}
					line, e = appendPositionalValue(line, raw)
					if e != nil {
						return e
					}
				}
				if len(line) >= maxRow-2 {
					return fmt.Errorf("positional record exceeds line limit")
				}
			}
			line = append(line, ')', '\n')
			w.Write(line)
		}
	}
	return w.Flush()
}

// Split a bounded tuple without allocating a slice for common narrow rows.
func splitPositional(line string, parts []string, limit int) ([]string, error) {
	if len(line) < 2 || line[0] != '(' || line[len(line)-1] != ')' {
		return nil, fmt.Errorf("invalid positional tuple")
	}
	line = line[1 : len(line)-1]
	start, depth := 0, 0
	quoted := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		if quoted {
			if c == '\\' {
				i++
			} else if c == '\'' {
				quoted = false
			}
			continue
		}
		switch c {
		case '\'':
			quoted = true
		case '[', '{', '(':
			depth++
		case ']', '}', ')':
			depth--
			if depth < 0 {
				return nil, fmt.Errorf("invalid positional nesting")
			}
		case ',':
			if depth == 0 {
				if len(parts)+1 >= limit {
					return nil, fmt.Errorf("too many positional fields")
				}
				parts = append(parts, strings.TrimSpace(line[start:i]))
				start = i + 1
			}
		}
	}
	if quoted || depth != 0 {
		return nil, fmt.Errorf("unclosed positional tuple")
	}
	return append(parts, strings.TrimSpace(line[start:])), nil
}

func parsePositionalColumns(line, id string) ([]string, error) {
	if !strings.HasPrefix(line, positionalColumns) {
		return nil, fmt.Errorf("invalid positional layout")
	}
	parts, err := splitPositional(line[len(positionalColumns):], nil, positionalColumnLimit)
	if err != nil {
		return nil, err
	}
	if len(parts) == 0 || len(parts) > positionalColumnLimit {
		return nil, fmt.Errorf("invalid positional width")
	}
	seen := make(map[string]bool, len(parts))
	for i, part := range parts {
		key, err := parseField(part)
		if err != nil || seen[key] || i == 0 && key != id {
			return nil, fmt.Errorf("invalid positional field or ID")
		}
		seen[key] = true
		parts[i] = strings.Clone(key)
	}
	return parts, nil
}

func positionalRecord(line string, columns []string, get func(int) (json.RawMessage, error), budget *scriptBudget) (Record, error) {
	return positionalRecordWithText(line, columns, get, budget, textTemplate{})
}

func positionalRecordWithText(line string, columns []string, get func(int) (json.RawMessage, error), budget *scriptBudget, template textTemplate) (Record, error) {
	var scratch [16]string
	parts, err := splitPositional(line, scratch[:0], len(columns))
	if err != nil || len(parts) > len(columns) {
		return nil, fmt.Errorf("invalid positional row width")
	}
	row := make(Record, len(parts))
	for i, part := range parts {
		if part == "~" {
			if i == 0 {
				return nil, fmt.Errorf("missing positional ID")
			}
			continue
		}
		var raw json.RawMessage
		if template.rows > 0 && i == template.column && strings.HasPrefix(part, "&") {
			raw, err = template.decodeCell(part[1:])
		} else {
			raw, err = decodePosition(part, get)
		}
		if err != nil {
			return nil, err
		}
		key := columns[i]
		if budget != nil {
			budget.values--
			budget.bytes -= len(raw) + len(key)
			if budget.values < 0 || budget.bytes < 0 || budget.scanned < 0 {
				return nil, fmt.Errorf("expanded VDON data exceeds script limit")
			}
		}
		row[key] = raw
	}
	return row, nil
}

func decodePosition(s string, get func(int) (json.RawMessage, error)) (json.RawMessage, error) {
	if len(s) == 0 {
		return nil, fmt.Errorf("empty positional cell")
	}
	if s[0] == '^' {
		return resolveValueRaw(s, get, true)
	}
	if plainQuotedASCII(s, '\'') {
		p := []byte(s)
		p[0], p[len(p)-1] = '"', '"'
		return p, nil
	}
	var quoted bool
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quoted {
			switch c {
			case '\'':
				out = append(out, '"')
				quoted = false
			case '"':
				out = append(out, '\\', '"')
			case '\\':
				i++
				if i == len(s) {
					return nil, fmt.Errorf("unterminated positional escape")
				}
				if s[i] != '\'' {
					out = append(out, '\\')
				}
				out = append(out, s[i])
			default:
				out = append(out, c)
			}
		} else {
			switch c {
			case '\'':
				out = append(out, '"')
				quoted = true
			case '"', 'n', 't', 'f':
				return nil, fmt.Errorf("invalid positional literal")
			case 'N', 'T', 'F':
				expected, replacement := "None", "null"
				if c == 'T' {
					expected, replacement = "True", "true"
				} else if c == 'F' {
					expected, replacement = "False", "false"
				}
				if !strings.HasPrefix(s[i:], expected) {
					return nil, fmt.Errorf("invalid positional token")
				}
				out = append(out, replacement...)
				i += len(expected) - 1
			default:
				out = append(out, c)
			}
		}
	}
	if quoted || !json.Valid(out) {
		return nil, fmt.Errorf("invalid positional literal")
	}
	return out, nil
}
