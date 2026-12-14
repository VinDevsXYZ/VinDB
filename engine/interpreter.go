package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

// VDON programs are declarative read-only queries, never host-language code.
// Limits are independent to also bound compact sources with many references.
const (
	scriptSourceLimit = 8 << 20
	scriptLineLimit   = 64 << 10
	scriptResultLimit = 1 << 20
)

type scriptBudget struct {
	bytes, values, queries, scanned int
}
type vdonStatement struct {
	line, limit    int
	op, collection string
	filters        []vdonFilter
}
type vdonFilter struct {
	path     []string
	operator string
	expected json.RawMessage
	bound    scriptDecimal
}

// Consume one whole literal at a time: 'sand and sea' is not two filters.
var (
	statementSyntax = regexp.MustCompile(`^  (print|select|count) +([A-Za-z_][A-Za-z0-9_]*)`)
	filterSyntax    = regexp.MustCompile(`^ *([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*) *(==|!=|>=|<=|>|<) *('(?:[^'\\]|\\.)*'|[^ ']+)`)
	limitSyntax     = regexp.MustCompile(`^limit +([0-9]+) *$`)
)

func parseVDONStatement(line int, src string) (vdonStatement, error) {
	st := vdonStatement{line: line, limit: 100}
	parts := statementSyntax.FindStringSubmatch(src)
	if parts == nil {
		return st, fmt.Errorf("line %d: expected two spaces then print, count or select Collection [where field == value] [limit N]", line)
	}
	st.op, st.collection = parts[1], parts[2]
	tail := src[len(parts[0]):]
	for keyword := "where "; len(tail) > 0 && tail[0] == ' '; keyword = "and " {
		rest, ok := strings.CutPrefix(strings.TrimLeft(tail, " "), keyword)
		if !ok {
			break
		}
		if len(st.filters) >= 8 {
			return st, fmt.Errorf("line %d: at most 8 conditions per statement", line)
		}
		match := filterSyntax.FindStringSubmatch(rest)
		if match == nil {
			return st, fmt.Errorf("line %d: expected a field, comparison operator and value", line)
		}
		f := vdonFilter{path: strings.Split(match[1], "."), operator: match[2]}
		if len(f.path) > 12 {
			return st, fmt.Errorf("line %d: field path exceeds 12 levels", line)
		}
		literal, e := decode(match[3])
		if e != nil || len(literal) == 0 || literal[0] == '[' || literal[0] == '{' {
			return st, fmt.Errorf("line %d: expected a string, number, True, False or None", line)
		}
		f.expected = literal
		if f.operator != "==" && f.operator != "!=" {
			if !isScriptNumber(literal[0]) {
				return st, fmt.Errorf("line %d: %s requires a numeric literal", line, f.operator)
			}
			f.bound, e = normDecimal(string(literal))
			if e != nil {
				return st, fmt.Errorf("line %d: %w", line, e)
			}
		}
		st.filters = append(st.filters, f)
		tail = rest[len(match[0]):]
	}
	if len(tail) != 0 && tail[0] != ' ' {
		return st, fmt.Errorf("line %d: expected a space before the next clause", line)
	}
	if tail = strings.TrimLeft(tail, " "); tail != "" {
		limit := limitSyntax.FindStringSubmatch(tail)
		if limit == nil {
			return st, fmt.Errorf("line %d: expected a where clause, and condition or limit N", line)
		}
		if st.op == "count" {
			return st, fmt.Errorf("line %d: count does not take a limit", line)
		}
		n, e := strconv.Atoi(limit[1])
		if e != nil || n < 1 || n > 1000 {
			return st, fmt.Errorf("line %d: limit must be 1 to 1000", line)
		}
		st.limit = n
	}
	return st, nil
}

// Literal nesting is bounded before decode and the recursive renderer. Strings
// may contain brackets, escaped apostrophes or even the word "run:".
func checkVDONDepth(s string) bool {
	quoted, depth := false, 0
	for i := 0; i < len(s); i++ {
		switch {
		case quoted && s[i] == '\\':
			i++
		case s[i] == '\'':
			quoted = !quoted
		case quoted:
			continue
		case s[i] == '[' || s[i] == '{':
			depth++
			if depth > 64 {
				return false
			}
		case s[i] == ']' || s[i] == '}':
			depth--
			if depth < 0 {
				return false
			}
		}
	}
	return true // The existing decoder checks shape and syntax.
}

func parseVDONProgram(src []byte, budget *scriptBudget) ([]Input, []vdonStatement, error) {
	src = bytes.TrimPrefix(src, []byte{0xef, 0xbb, 0xbf})
	var statements []vdonStatement
	runLine := 0
	catalog := src
	for off, line := 0, 1; off < len(src); line++ {
		end := bytes.IndexByte(src[off:], '\n')
		if end < 0 {
			end = len(src) - off
		}
		if end > scriptLineLimit {
			return nil, nil, fmt.Errorf("line %d: exceeds 64 KiB", line)
		}
		start := off
		off += end + 1
		raw := strings.TrimRight(string(src[start:start+end]), "\r ")
		if !utf8.ValidString(raw) || strings.ContainsRune(raw, '\t') {
			return nil, nil, fmt.Errorf("line %d: expected UTF-8 and spaces", line)
		}
		if raw == "" || strings.HasPrefix(strings.TrimSpace(raw), "#") {
			continue
		}
		if !checkVDONDepth(raw) {
			return nil, nil, fmt.Errorf("line %d: unbalanced brackets or literal depth exceeds 64", line)
		}
		if raw == "run:" {
			if runLine > 0 {
				return nil, nil, fmt.Errorf("line %d: only one run: block is allowed", line)
			}
			runLine = line
			catalog = src[:start]
			continue
		}
		if runLine == 0 {
			continue
		}
		if len(statements) >= 64 {
			return nil, nil, fmt.Errorf("line %d: more than 64 statements", line)
		}
		st, e := parseVDONStatement(line, raw)
		if e != nil {
			return nil, nil, e
		}
		statements = append(statements, st)
	}
	if runLine > 0 && len(statements) == 0 {
		return nil, nil, fmt.Errorf("line %d: run: needs an indented statement", runLine)
	}
	data, e := readCatalogBounded(bytes.NewReader(catalog), budget)
	if e != nil {
		return nil, nil, e
	}
	if runLine == 0 {
		for _, x := range data {
			statements = append(statements, vdonStatement{op: "print", collection: x.Collection, limit: 100})
		}
	}
	return data, statements, nil
}

// Decimal comparison is exact without converting large integers to float64 or
// expanding large exponents. Only validated JSON numeral tokens reach this path.
type scriptDecimal struct {
	sign      int
	digits    string
	magnitude int64
}

func isScriptNumber(c byte) bool { return c == '-' || c >= '0' && c <= '9' }

func normDecimal(s string) (scriptDecimal, error) {
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	exp := int64(0)
	if j := strings.IndexAny(s, "Ee"); j >= 0 {
		var e error
		exp, e = strconv.ParseInt(s[j+1:], 10, 32)
		if e != nil {
			return scriptDecimal{}, fmt.Errorf("numeric exponent out of range")
		}
		s = s[:j]
	}
	if i := strings.IndexByte(s, '.'); i >= 0 {
		exp -= int64(len(s) - i - 1)
		s = s[:i] + s[i+1:]
	}
	s = strings.TrimLeft(s, "0")
	if s == "" {
		return scriptDecimal{}, nil
	}
	sign := 1
	if neg {
		sign = -1
	}
	return scriptDecimal{sign, strings.TrimRight(s, "0"), exp + int64(len(s))}, nil
}

// With equal magnitude, compare digits lexically. A proper prefix is always
// smaller in absolute value because trailing zeros have already been removed.
func (a scriptDecimal) compare(b scriptDecimal) int {
	if a.sign != b.sign {
		return cmp.Compare(a.sign, b.sign)
	}
	if a.magnitude != b.magnitude {
		return a.sign * cmp.Compare(a.magnitude, b.magnitude)
	}
	return a.sign * strings.Compare(a.digits, b.digits)
}

func scriptEqual(a, b json.RawMessage) (bool, error) {
	if bytes.Equal(a, b) {
		return true, nil
	}
	if a[0] == '"' && b[0] == '"' {
		var l, r string
		if e := json.Unmarshal(a, &l); e != nil {
			return false, e
		}
		if e := json.Unmarshal(b, &r); e != nil {
			return false, e
		}
		return l == r, nil
	}
	if isScriptNumber(a[0]) && isScriptNumber(b[0]) {
		x, e := normDecimal(string(a))
		if e != nil {
			return false, e
		}
		y, e := normDecimal(string(b))
		if e != nil {
			return false, e
		}
		return x == y, nil
	}
	return false, nil
}

func (s vdonStatement) matches(r Record, b *scriptBudget) (bool, error) {
	b.queries--
	if b.queries < 0 {
		return false, fmt.Errorf("query row budget exceeded")
	}
	for i := range s.filters {
		ok, err := s.filters[i].matches(r, b)
		if err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}

func (s *vdonFilter) matches(r Record, b *scriptBudget) (bool, error) {
	for _, key := range s.path {
		b.scanned -= len(key)
	}
	if b.scanned < 0 {
		return false, fmt.Errorf("query byte budget exceeded")
	}
	raw, ok := r[s.path[0]]
	for _, key := range s.path[1:] {
		if !ok {
			return false, nil
		}
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 || raw[0] != '{' {
			return false, nil
		}
		b.scanned -= len(raw)
		if b.scanned < 0 {
			return false, fmt.Errorf("query byte budget exceeded")
		}
		var object map[string]json.RawMessage
		if e := json.Unmarshal(raw, &object); e != nil {
			return false, e
		}
		raw, ok = object[key]
	}
	if !ok {
		return false, nil
	}
	b.scanned -= len(raw) + len(s.expected)
	if b.scanned < 0 {
		return false, fmt.Errorf("query byte budget exceeded")
	}
	raw = bytes.TrimSpace(raw)
	if s.operator == "==" || s.operator == "!=" {
		eq, e := scriptEqual(raw, s.expected)
		return eq == (s.operator == "=="), e
	}
	if !isScriptNumber(raw[0]) {
		return false, nil
	}
	value, err := normDecimal(string(raw))
	if err != nil {
		return false, err
	}
	order := value.compare(s.bound)
	switch s.operator {
	case "<":
		return order < 0, nil
	case "<=":
		return order <= 0, nil
	case ">":
		return order > 0, nil
	case ">=":
		return order >= 0, nil
	default:
		return false, fmt.Errorf("invalid comparison")
	}
}

type scriptOutput struct {
	bytes.Buffer
	color bool
}

func (o *scriptOutput) add(s string, code string) error {
	if o.color && code != "" {
		s = "\x1b[" + code + "m" + s + "\x1b[0m"
	}
	if len(s)+o.Len() > scriptResultLimit {
		return fmt.Errorf("output exceeds 1 MiB; use a smaller limit or count")
	}
	_, e := o.WriteString(s)
	return e
}
func (o *scriptOutput) printRow(row Record, id string) error {
	if e := o.add("  -\n", "90"); e != nil {
		return e
	}
	keys := []string{id}
	for k := range row {
		if k != id {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys[1:])
	for _, k := range keys {
		if e := o.add("    "+fieldText(k)+": ", "36"); e != nil {
			return e
		}
		v, e := notation(row[k])
		if e != nil {
			return e
		}
		color := "33"
		switch v[0] {
		case '\'':
			color = "32"
		case 'N', 'T', 'F':
			color = "35"
		case '{', '[':
			color = "94"
		}
		if e = o.add(v, color); e != nil {
			return e
		}
		if e = o.add("\n", ""); e != nil {
			return e
		}
	}
	return nil
}
func (o *scriptOutput) execute(st vdonStatement, x Input, b *scriptBudget) error {
	if st.op != "count" {
		if e := o.add(x.Collection+"("+fieldText(x.IDField)+"):\n", "1;95"); e != nil {
			return e
		}
	}
	n := 0
	for _, r := range x.Records {
		ok, e := st.matches(r, b)
		if e != nil {
			return e
		}
		if !ok {
			continue
		}
		n++
		if st.op == "count" {
			continue
		}
		if n > st.limit {
			return o.add(fmt.Sprintf("  # Showing the first %d matches. Use count %s for totals.\n", st.limit, x.Collection), "90")
		}
		if e = o.printRow(r, x.IDField); e != nil {
			return e
		}
	}
	if st.op == "count" {
		return o.add(fmt.Sprintf("%s: %d\n", x.Collection, n), "1;95")
	}
	if n == 0 {
		return o.add("  # No matching records\n", "90")
	}
	return nil
}
func runVDON(args []string, in io.Reader, out io.Writer) error {
	color := false
	if len(args) > 0 && (args[0] == "--plain" || args[0] == "--color") {
		color = args[0] == "--color"
		args = args[1:]
	}
	if len(args) != 1 || args[0] == "" || strings.HasPrefix(args[0], "--") {
		return fmt.Errorf("usage: vindb run-vdon [--plain|--color] FILE|-")
	}
	if args[0] != "-" {
		f, e := os.OpenFile(args[0], os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if e != nil {
			return fmt.Errorf("cannot open VDON source: %w", e)
		}
		defer f.Close()
		st, e := f.Stat()
		if e != nil {
			return e
		}
		if !st.Mode().IsRegular() {
			return fmt.Errorf("VDON source must be a regular file")
		}
		in = f
	}
	src, e := io.ReadAll(io.LimitReader(in, scriptSourceLimit+1))
	if e != nil {
		return e
	}
	if len(src) > scriptSourceLimit {
		return fmt.Errorf("VDON source exceeds 8 MiB")
	}
	budget := scriptBudget{bytes: 32 << 20, values: 300000, queries: 1000000, scanned: 128 << 20}
	data, statements, e := parseVDONProgram(src, &budget)
	if e != nil {
		return e
	}
	lookup := map[string]Input{}
	for _, x := range data {
		lookup[x.Collection] = x
	}
	buffer := scriptOutput{color: color}
	for i, st := range statements {
		x, ok := lookup[st.collection]
		if !ok {
			return fmt.Errorf("line %d: unknown collection %s", st.line, st.collection)
		}
		if i != 0 {
			if e = buffer.add("\n", ""); e != nil {
				return e
			}
		}
		if e = buffer.execute(st, x, &budget); e != nil {
			if st.line > 0 {
				return fmt.Errorf("line %d: %w", st.line, e)
			}
			return e
		}
	}
	_, e = out.Write(buffer.Bytes())
	return e
}
