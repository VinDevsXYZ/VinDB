package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

var headerPattern = regexp.MustCompile("^([A-Za-z_][A-Za-z0-9_]*)\\((.*)\\):$")
var fieldPattern = regexp.MustCompile("^ {4}([A-Za-z_][A-Za-z0-9_]*|'(?:[^'\\\\]|\\\\.)*'): (.+)$")
var notePattern = regexp.MustCompile("^\\^([2-9]|[1-9][0-9]+) = (.+)$")

func bareField(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '_' && !(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') &&
			!(i > 0 && c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

// The common case does not need regexp captures or a second identifier check.
// Quoted fields continue through the original grammar, including escape handling.
func splitTextField(line string) (key, value string, ok bool, err error) {
	if len(line) < 8 || line[:4] != "    " {
		return "", "", false, nil
	}
	body := line[4:]
	if body[0] != '\'' {
		k, v, found := strings.Cut(body, ": ")
		if found && len(v) > 0 && bareField(k) {
			return k, v, true, nil
		}
		return "", "", false, nil
	}
	f := fieldPattern.FindStringSubmatch(line)
	if f == nil {
		return "", "", false, nil
	}
	k, e := parseField(f[1])
	return k, f[2], true, e
}

func fieldText(k string) string {
	if bareField(k) {
		return k
	}
	return encode(k)
}
func parseField(s string) (string, error) {
	if bareField(s) {
		return s, nil
	}
	p, e := decode(s)
	if e != nil {
		return "", e
	}
	var k string
	e = json.Unmarshal(p, &k)
	return k, e
}
func writeCatalog(out io.Writer, all []Input) error {
	if len(all) == 0 {
		return fmt.Errorf("empty VDON catalog")
	}
	planner := newTextDictionaryPlanner()
	names := map[string]bool{}
	for _, x := range all {
		if !ident.MatchString(x.Collection) || x.IDField == "" || names[x.Collection] {
			return fmt.Errorf("invalid or duplicate collection or ID field")
		}
		names[x.Collection] = true
		ids := map[string]bool{}
		for _, row := range x.Records {
			id, e := recordKey(row[x.IDField])
			if e != nil {
				return e
			}
			if ids[id] {
				return fmt.Errorf("duplicate record ID")
			}
			ids[id] = true
			planner.observe(row, x.IDField)
		}
	}
	dict, byRaw := planner.render()

	w := bufio.NewWriter(out)
	for i, v := range dict.values {
		fmt.Fprintf(w, "^%d = %s\n", i+2, v)
	}
	if len(dict.values) > 0 {
		fmt.Fprintln(w)
	}
	var keys []string // Reuse sorted-key scratch between records.
	fieldNames := make(map[string]string)
	renderField := func(key string) string {
		if rendered, ok := fieldNames[key]; ok {
			return rendered
		}
		rendered := fieldText(key)
		if len(fieldNames) < 1024 {
			fieldNames[key] = rendered
		}
		return rendered
	}
	for i, x := range all {
		if i > 0 {
			fmt.Fprintln(w)
		}
		fmt.Fprintf(w, "%s(%s):\n", x.Collection, renderField(x.IDField))
		for _, row := range x.Records {
			keys = append(keys[:0], x.IDField)
			for k := range row {
				if k != x.IDField {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys[1:])
			w.WriteString("  -\n")
			for _, k := range keys {
				raw := row[k]
				v := ""
				if k != x.IDField {
					v = byRaw[string(raw)]
				}
				if v == "" {
					var err error
					v, err = notation(raw)
					if err != nil {
						return err
					}
				}

				w.WriteString("    ")
				w.WriteString(renderField(k))
				w.WriteString(": ")
				w.WriteString(v)
				w.WriteByte('\n')
			}
		}
	}
	return w.Flush()
}
func readCatalog(in io.Reader) ([]Input, error) {
	return readCatalogBounded(in, nil)
}

// Scripts cap expanded fields as well as source bytes: a short reference can
// materialize a large value. Existing data-only consumers retain their limits.
func readCatalogBounded(in io.Reader, budget *scriptBudget) ([]Input, error) {
	all := []Input{}
	s := bufio.NewScanner(in)
	s.Buffer(make([]byte, 4096), maxRow)
	var row Record
	var x *Input
	ids := map[string]bool{}
	type noteValue struct {
		raw         json.RawMessage
		sourceBytes int
	}
	notes := map[int]noteValue{}
	keys := map[string]string{}
	get := func(n int) (json.RawMessage, error) {
		found, ok := notes[n]
		if !ok {
			return nil, fmt.Errorf("undefined footnote ^%d", n)
		}
		// Keep the interpreter's original work bound even when decoding is cached.
		if budget != nil {
			budget.scanned -= found.sourceBytes
		}
		return found.raw, nil
	}
	names := map[string]bool{}
	finish := func() error {
		if row == nil {
			return nil
		}
		id, e := recordKey(row[x.IDField])
		if e != nil {
			return e
		}
		if ids[id] {
			return fmt.Errorf("duplicate record ID")
		}
		ids[id] = true
		x.Records = append(x.Records, row)
		row = nil
		return nil
	}
	var columns []string
	var template textTemplate
	generatedRows, generatedCells := 0, 0
	recordLine := 0
	for line := 1; s.Scan(); line++ {
		v := strings.TrimRight(s.Text(), "\r")
		if !utf8.ValidString(v) || strings.Contains(v, "\t") {
			return nil, fmt.Errorf("line %d: expected UTF-8 and spaces", line)
		}
		if trimmed := strings.TrimSpace(v); trimmed == "" || trimmed[0] == '#' {
			continue
		}
		var h []string
		if v[0] != ' ' {
			h = headerPattern.FindStringSubmatch(v)
		}
		if h != nil {
			if template.rows != 0 {
				return nil, fmt.Errorf("line %d: incomplete text template", line)
			}
			if budget != nil && len(all) >= 128 {
				return nil, fmt.Errorf("line %d: more than 128 collections", line)
			}
			if e := finish(); e != nil {
				return nil, fmt.Errorf("line %d: %w", line, e)
			}
			id, e := parseField(h[2])
			if e != nil || id == "" || names[h[1]] {
				return nil, fmt.Errorf("line %d: invalid or duplicate collection or ID field", line)
			}
			names[h[1]] = true
			all = append(all, Input{Collection: h[1], IDField: id, Records: []Record{}})
			x = &all[len(all)-1]
			ids = map[string]bool{}
			columns = nil
			continue
		}
		if x == nil {
			note := notePattern.FindStringSubmatch(v)
			if note == nil {
				return nil, fmt.Errorf("line %d: expected footnote or Collection(id):", line)
			}
			n, e := strconv.Atoi(note[1])
			if _, duplicate := notes[n]; e != nil || duplicate {
				return nil, fmt.Errorf("line %d: invalid or duplicate footnote", line)
			}
			raw, e := decode(note[2])
			if e != nil {
				return nil, fmt.Errorf("line %d: %w", line, e)
			}
			notes[n] = noteValue{raw, len(note[2])}
			continue
		}
		if strings.HasPrefix(v, positionalColumns) {
			if row != nil || columns != nil || len(x.Records) != 0 {
				return nil, fmt.Errorf("line %d: positional layout must precede records", line)
			}
			var err error
			columns, err = parsePositionalColumns(v, x.IDField)
			if err != nil {
				return nil, fmt.Errorf("line %d: %w", line, err)
			}
			continue
		}
		if columns != nil {
			if strings.HasPrefix(v, textMarker) {
				if template.rows != 0 {
					return nil, fmt.Errorf("line %d: nested text template", line)
				}
				var err error
				template, err = parseTextTemplate(v, len(columns))
				if err != nil {
					return nil, fmt.Errorf("line %d: %w", line, err)
				}
				continue
			}
			if strings.HasPrefix(v, seriesMarker) {
				if template.rows != 0 {
					return nil, fmt.Errorf("line %d: series inside text template", line)
				}
				n, cells, e := parseSeries(v, len(columns))
				if e == nil && (generatedRows+n > seriesExpandedRows || generatedCells+n*len(columns) > seriesExpandedCells) {
					e = fmt.Errorf("series expansion exceeds catalog limit")
				}
				for i := 0; e == nil && i < n; i++ {
					row, e = nextSeriesRow(cells, columns, budget)
					if e == nil {
						e = finish()
					}
				}
				if e != nil {
					return nil, fmt.Errorf("line %d: %w", line, e)
				}
				generatedRows += n
				generatedCells += n * len(columns)
				continue
			}
			if !strings.HasPrefix(v, "  (") {
				return nil, fmt.Errorf("line %d: expected positional row", line)
			}
			var err error
			row, err = positionalRecordWithText(v[2:], columns, get, budget, template)
			if err == nil {
				err = finish()
			}
			if template.rows > 0 {
				template.rows--
			}
			if err != nil {
				return nil, fmt.Errorf("line %d: %w", line, err)
			}
			continue
		}
		if v == "  -" {
			if e := finish(); e != nil {
				return nil, fmt.Errorf("line %d: %w", line, e)
			}
			recordLine = line
			row = Record{}
			continue
		}
		k, source, ok, e := splitTextField(v)
		if !ok || row == nil {
			return nil, fmt.Errorf("line %d: expected record marker or four-space field", line)
		}
		if e != nil {
			return nil, fmt.Errorf("line %d: invalid field", line)
		}
		if interned, found := keys[k]; found {
			k = interned
		} else {
			k = strings.Clone(k) // Do not keep an entire large field line alive via its key.
			if len(keys) < 1024 {
				keys[k] = k
			}
		}
		if _, ok := row[k]; ok {
			return nil, fmt.Errorf("line %d: duplicate field", line)
		}
		value, e := resolveValueRaw(source, get, true)
		if e != nil {
			return nil, fmt.Errorf("line %d: %w", line, e)
		}
		if budget != nil {
			budget.values--
			budget.bytes -= len(value) + len(k)
			if budget.values < 0 || budget.bytes < 0 || budget.scanned < 0 {
				return nil, fmt.Errorf("line %d: expanded VDON data exceeds script limit", line)
			}
		}
		row[k] = value
	}
	if e := s.Err(); e != nil {
		return nil, e
	}
	if template.rows != 0 {
		return nil, fmt.Errorf("incomplete text template")
	}
	if len(all) == 0 {
		return nil, fmt.Errorf("missing collection header")
	}
	if e := finish(); e != nil {
		return nil, fmt.Errorf("line %d: %w", recordLine, e)
	}
	return all, nil
}
func textCommand(cmd string, in io.Reader, out io.Writer) error {
	if cmd == "decode-text" || cmd == "decode-catalog" {
		all, e := readCatalog(in)
		if e != nil {
			return e
		}
		if cmd == "decode-catalog" {
			return json.NewEncoder(out).Encode(all)
		}
		if len(all) != 1 {
			return fmt.Errorf("catalog has multiple collections; use decode-catalog")
		}
		return json.NewEncoder(out).Encode(all[0])
	}
	d := json.NewDecoder(in)
	var all []Input
	if cmd == "encode-catalog" || cmd == "encode-catalog-positional" || cmd == "encode-catalog-series" || cmd == "encode-catalog-patterns" {
		if e := d.Decode(&all); e != nil {
			return e
		}
	} else {
		var x Input
		if e := d.Decode(&x); e != nil {
			return e
		}
		all = []Input{x}
	}
	var trailing any
	if e := d.Decode(&trailing); e != io.EOF {
		return fmt.Errorf("expected exactly one input")
	}
	if cmd == "encode-catalog-positional" {
		return writePositionalCatalog(out, all)
	}
	if cmd == "encode-catalog-series" {
		return writePositional(out, all, true)
	}
	if cmd == "encode-catalog-patterns" {
		return writePositionalPatterns(out, all)
	}
	return writeCatalog(out, all)
}
