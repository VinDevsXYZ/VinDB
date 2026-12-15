package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

const seriesMarker = "  @series"
const seriesMax = 1024
const seriesWidth = 16
const seriesMin = 8
const seriesExpandedRows = 1_000_000
const seriesExpandedCells = 4_000_000
const seriesSafe int64 = (1 << 53) - 1

type seriesCell struct{ a, d, dd int64 }

// No alternate spelling is regenerated: negative zero, exponents and decimals
// stay literal even if their mathematical value would fit an integer.
func seriesInteger(s string, limit int64) (int64, bool) {
	if len(s) == 0 || len(s) > 19 || s[0] == '+' || len(s) > 1 && s[0] == '0' || strings.HasPrefix(s, "-0") {
		return 0, false
	}
	n, e := strconv.ParseInt(s, 10, 64)
	return n, e == nil && n >= -limit && n <= limit
}

func detectSeries(rows []Record, keys []string, notes map[string]string) []byte {
	if len(keys) > seriesWidth || len(rows) < seriesMin {
		return nil
	}
	var cells [seriesWidth]seriesCell
	for j, key := range keys {
		var x [3]int64
		for i := range x {
			n, ok := seriesInteger(string(rows[i][key]), seriesSafe)
			if !ok {
				return nil
			}
			x[i] = n
		}
		cells[j] = seriesCell{x[0], x[1] - x[0], (x[2] - x[1]) - (x[1] - x[0])}
	}
	// Reject near-patterns with late outliers before scanning the entire
	// block. Modular arithmetic here is only a cheap rejection filter; a
	// candidate still has to pass the bounded, signed reconstruction below.
	for _, i := range [...]int{len(rows) - 1, len(rows) / 2} {
		n := uint64(i)
		for j, key := range keys {
			c := cells[j]
			want := int64(uint64(c.a) + n*uint64(c.d) + (n*(n-1)/2)*uint64(c.dd))
			got, ok := seriesInteger(string(rows[i][key]), seriesSafe)
			if !ok || got != want {
				return nil
			}
		}
	}
	// Check every original spelling. A nonmatching value rejects the whole
	// block. Generated values and differences are bounded while still live.
	probe := cells
	literalBytes := 0
	for _, row := range rows {
		literalBytes += 5 + len(keys) - 1
		for j, key := range keys {
			p := &probe[j]
			s := string(row[key])
			var scratch [20]byte
			if p.a < -seriesSafe || p.a > seriesSafe ||
				s != string(strconv.AppendInt(scratch[:0], p.a, 10)) {
				return nil
			}
			if j != 0 && notes[s] != "" {
				s = notes[s]
			}
			literalBytes += len(s)
			p.a += p.d
			p.d += p.dd
		}
	}
	line := append([]byte(seriesMarker), '(')
	line = strconv.AppendInt(line, int64(len(rows)), 10)
	for _, c := range cells[:len(keys)] {
		line = append(line, ',', '(')
		line = strconv.AppendInt(line, c.a, 10)
		line = append(line, ',')
		line = strconv.AppendInt(line, c.d, 10)
		line = append(line, ',')
		line = strconv.AppendInt(line, c.dd, 10)
		line = append(line, ')')
	}
	line = append(line, ')', '\n')
	if len(line) >= literalBytes {
		return nil
	}
	return line
}

func parseSeries(line string, width int) (int, []seriesCell, error) {
	if len(line) > 1200 || width < 1 || width > seriesWidth {
		return 0, nil, fmt.Errorf("invalid series width or length")
	}
	var scratch [seriesWidth + 1]string
	parts, e := splitPositional(line[len(seriesMarker):], scratch[:0], width+1)
	if e != nil || len(parts) != width+1 {
		return 0, nil, fmt.Errorf("invalid series width")
	}
	n, ok := seriesInteger(parts[0], seriesMax)
	if !ok || n < seriesMin {
		return 0, nil, fmt.Errorf("invalid series row count")
	}
	cells := make([]seriesCell, width)
	for i, part := range parts[1:] {
		var fields [3]string
		tuple, e := splitPositional(part, fields[:0], 3)
		if e != nil || len(tuple) != 3 {
			return 0, nil, fmt.Errorf("invalid series coefficient tuple")
		}
		a, oka := seriesInteger(tuple[0], seriesSafe)
		d, okd := seriesInteger(tuple[1], 2*seriesSafe)
		dd, okdd := seriesInteger(tuple[2], 4*seriesSafe)
		if !oka || !okd || !okdd {
			return 0, nil, fmt.Errorf("invalid series coefficients")
		}
		cells[i] = seriesCell{a, d, dd}
	}
	return int(n), cells, nil
}

func nextSeriesRow(cells []seriesCell, keys []string, budget *scriptBudget) (Record, error) {
	row := make(Record, len(keys))
	raw := make([]byte, 0, 17*len(keys))
	for j, key := range keys {
		p := &cells[j]
		if p.a < -seriesSafe || p.a > seriesSafe {
			return nil, fmt.Errorf("series exceeds safe integer range")
		}
		start := len(raw)
		raw = strconv.AppendInt(raw, p.a, 10)
		row[key] = json.RawMessage(raw[start:len(raw):len(raw)])
		p.a += p.d
		p.d += p.dd
		if budget != nil {
			budget.values--
			budget.bytes -= len(raw) - start + len(key)
			if budget.values < 0 || budget.bytes < 0 || budget.scanned < 0 {
				return nil, fmt.Errorf("expanded VDON data exceeds script limit")
			}
		}
	}
	return row, nil
}
