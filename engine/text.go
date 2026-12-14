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

func fieldText(k string) string {
	if ident.MatchString(k) {
		return k
	}
	return encode(k)
}
func parseField(s string) (string, error) {
	if ident.MatchString(s) {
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
	count := map[string]int{}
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
			for k, raw := range row {
				if k == x.IDField {
					continue
				}
				v, e := notation(raw)
				if e != nil {
					return e
				}
				if len(v) >= 7 && len(v) <= 1024 {
					count[v]++
				}
			}
		}
	}
	dict := makeDictionary(count)
	w := bufio.NewWriter(out)
	for i, v := range dict.values {
		fmt.Fprintf(w, "^%d = %s\n", i+2, v)
	}
	if len(dict.values) > 0 {
		fmt.Fprintln(w)
	}
	for i, x := range all {
		if i > 0 {
			fmt.Fprintln(w)
		}
		fmt.Fprintf(w, "%s(%s):\n", x.Collection, fieldText(x.IDField))
		for _, row := range x.Records {
			keys := []string{x.IDField}
			for k := range row {
				if k != x.IDField {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys[1:])
			fmt.Fprintln(w, "  -")
			for _, k := range keys {
				v, e := notation(row[k])
				if e != nil {
					return e
				}
				if k != x.IDField && dict.render[v] != "" {
					v = dict.render[v]
				}
				fmt.Fprintf(w, "    %s: %s\n", fieldText(k), v)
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
	notes := map[int]string{}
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
	recordLine := 0
	for line := 1; s.Scan(); line++ {
		v := strings.TrimRight(s.Text(), "\r")
		if !utf8.ValidString(v) || strings.Contains(v, "\t") {
			return nil, fmt.Errorf("line %d: expected UTF-8 and spaces", line)
		}
		if strings.TrimSpace(v) == "" || strings.HasPrefix(strings.TrimSpace(v), "#") {
			continue
		}
		if h := headerPattern.FindStringSubmatch(v); h != nil {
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
			continue
		}
		if x == nil {
			note := notePattern.FindStringSubmatch(v)
			if note == nil {
				return nil, fmt.Errorf("line %d: expected footnote or Collection(id):", line)
			}
			n, e := strconv.Atoi(note[1])
			if e != nil || notes[n] != "" {
				return nil, fmt.Errorf("line %d: invalid or duplicate footnote", line)
			}
			if _, e = decode(note[2]); e != nil {
				return nil, fmt.Errorf("line %d: %w", line, e)
			}
			notes[n] = note[2]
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
		f := fieldPattern.FindStringSubmatch(v)
		if f == nil || row == nil {
			return nil, fmt.Errorf("line %d: expected record marker or four-space field", line)
		}
		k, e := parseField(f[1])
		if e != nil {
			return nil, fmt.Errorf("line %d: invalid field", line)
		}
		if _, ok := row[k]; ok {
			return nil, fmt.Errorf("line %d: duplicate field", line)
		}
		value, e := resolveValue(f[2], func(n int) (string, bool) {
			v, ok := notes[n]
			// Even a tiny delta result may have expanded a large base.
			if budget != nil {
				budget.scanned -= len(v)
			}
			return v, ok
		})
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
	if cmd == "encode-catalog" {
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
	return writeCatalog(out, all)
}
