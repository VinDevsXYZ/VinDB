package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

func seriesFixture(kind string, n int) []Input {
	rows := make([]Record, n)
	for i := range rows {
		noise := int64(uint64(i+1) * 0x517cc1b727220a95 >> 32)
		y := int64(i*i*11 - i*17 - 14)
		if kind == "irregular" || kind == "mixed" && i/seriesMax%2 == 1 {
			y = noise
		}
		rows[i] = Record{"id": json.RawMessage(strconv.Itoa(i)), "y": json.RawMessage(strconv.FormatInt(y, 10))}
	}
	return []Input{{"Series", "id", rows}}
}

func TestVDONSeriesRoundTrip(t *testing.T) {
	all := seriesFixture("mixed", seriesMax*3)
	for i, special := range []string{"2e-5", "-0", "9007199254740993", "null", "", "1.000", "1E+2"} {
		if special == "" {
			delete(all[0].Records[seriesMax+i], "y")
		} else {
			all[0].Records[seriesMax+i]["y"] = json.RawMessage(special)
		}
	}
	raw, _ := json.Marshal(all)
	var encoded bytes.Buffer
	if e := run([]string{"encode-catalog-series"}, bytes.NewReader(raw), &encoded); e != nil {
		t.Fatal(e)
	}
	if n := strings.Count(encoded.String(), "@series"); n != 2 {
		t.Fatalf("found %d arithmetic runs", n)
	}
	got, e := readCatalog(bytes.NewReader(encoded.Bytes()))
	if e != nil {
		t.Fatal(e)
	}
	if !sameSeriesCatalog(all, got) {
		t.Fatal("literal or generated raw bytes changed")
	}
	var exported bytes.Buffer
	if e := run([]string{"decode-catalog"}, bytes.NewReader(encoded.Bytes()), &exported); e != nil {
		t.Fatal(e)
	}
	if e := json.Unmarshal(exported.Bytes(), &got); e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("public decode mismatch: %v", e)
	}
	mutated := got[0].Records[0]
	mutated["id"][0] = '9'
	if string(mutated["y"]) != "-14" || string(got[0].Records[1]["id"]) != "1" {
		t.Fatal("cell or row aliases were mutated")
	}
}

func sameSeriesCatalog(want, got []Input) bool {
	if len(want) != len(got) {
		return false
	}
	for i, x := range want {
		if x.Collection != got[i].Collection || x.IDField != got[i].IDField || len(x.Records) != len(got[i].Records) {
			return false
		}
		for j, r := range x.Records {
			gr := got[i].Records[j]
			if len(r) != len(gr) {
				return false
			}
			for k, v := range r {
				if !bytes.Equal(v, gr[k]) {
					return false
				}
			}
		}
	}
	return true
}

func TestVDONSeriesLateOutlierStaysLiteral(t *testing.T) {
	all := seriesFixture("quadratic", seriesMax)
	all[0].Records[seriesMax-1]["y"] = json.RawMessage("1")
	var out bytes.Buffer
	if e := writePositional(&out, all, true); e != nil {
		t.Fatal(e)
	}
	s := out.String()
	if !strings.Contains(s, "@series(1023,") || !strings.HasSuffix(s, "  (1023,1)\n") {
		t.Fatal("expected compact exact prefix and original literal outlier")
	}
	got, e := readCatalog(bytes.NewReader(out.Bytes()))
	if e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("round trip %v", e)
	}
}

func TestVDONSeriesSpansHandleSparseIrregularity(t *testing.T) {
	const n = 10_000
	all := seriesFixture("quadratic", n)
	special := []string{"2e-5", "-0", "9007199254740993", "null", "", "1.000", "1E+2", "-9007199254740991"}
	nextSpecial := 0
	for i, row := range all[0].Records {
		m := uint32(i)
		m = (m ^ (m >> 16)) * 0x7feb352d
		m = (m ^ (m >> 15)) * 0x846ca68b
		m ^= m >> 16
		if m%17 != 0 {
			continue
		}
		if nextSpecial < len(special) {
			v := special[nextSpecial]
			if v == "" {
				delete(row, "y")
			} else {
				row["y"] = json.RawMessage(v)
			}
			nextSpecial++
		} else {
			row["y"] = json.RawMessage(strconv.FormatUint(uint64(m), 10))
		}
	}
	raw, e := json.Marshal(all)
	if e != nil {
		t.Fatal(e)
	}
	var a, b, plain, decoded bytes.Buffer
	for _, out := range []*bytes.Buffer{&a, &b} {
		if e = run([]string{"encode-catalog-series"}, bytes.NewReader(raw), out); e != nil {
			t.Fatal(e)
		}
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatal("series output was nondeterministic")
	}
	if e = writePositionalCatalog(&plain, all); e != nil {
		t.Fatal(e)
	}
	if strings.Count(a.String(), "@series") < 5 || a.Len() >= plain.Len()*3/4 {
		t.Fatalf("lost recoverable runs: %d bytes, literal=%d", a.Len(), plain.Len())
	}
	if e = run([]string{"decode-catalog"}, bytes.NewReader(a.Bytes()), &decoded); e != nil {
		t.Fatal(e)
	}
	var got []Input
	if e = json.Unmarshal(decoded.Bytes(), &got); e != nil || !sameSeriesCatalog(all, got) {
		t.Fatalf("public round trip %v", e)
	}
}

func TestVDONSeriesSpansWidthAndIntegerBoundaries(t *testing.T) {
	for _, raw := range []string{"0", "1", "-1", "9007199254740991", "-9007199254740991"} {
		want, _ := strconv.ParseInt(raw, 10, 64)
		if got, ok := canonicalSeriesCell([]byte(raw)); got != want || !ok {
			t.Fatalf("missed canonical value %q", raw)
		}
	}
	for _, raw := range []string{"", "-", "+1", "00", "-0", "01", "-01", "9007199254740992", "-9007199254740992", "1.0", "1e1", "null", " 1", "1 "} {
		if _, ok := canonicalSeriesCell([]byte(raw)); ok {
			t.Fatalf("admitted noncanonical value %q", raw)
		}
	}
	if spans := findSeriesSpans(seriesFixture("quadratic", seriesMax)[0].Records, make([]string, seriesWidth+1), nil); len(spans) != 0 {
		t.Fatal("attempted oversized block")
	}
	all := seriesFixture("irregular", seriesMax*2)
	var literal, series bytes.Buffer
	if e := writePositionalCatalog(&literal, all); e != nil {
		t.Fatal(e)
	}
	if e := writePositional(&series, all, true); e != nil || !bytes.Equal(literal.Bytes(), series.Bytes()) {
		t.Fatalf("non-pattern data changed format: %v", e)
	}
}

func TestVDONSeriesWitnessPreservesUnalignedMinimumRun(t *testing.T) {
	for start := range 4 {
		all := seriesFixture("quadratic", 15)
		for i, row := range all[0].Records {
			if i < start || i >= start+seriesMin {
				row["y"] = json.RawMessage("null")
			}
		}
		if spans := findSeriesSpans(all[0].Records, []string{"id", "y"}, nil); len(spans) != 1 ||
			spans[0].start != start || spans[0].count != seriesMin {
			t.Fatalf("missed unaligned run at %d", start)
		}
	}
}

func TestVDONSeriesRejections(t *testing.T) {
	for _, line := range []string{
		"@series(1025,(0,1,0),(0,1,0))",
		"@series(8,(0,1,0))",
		"@series(8,(0,0,0),(0,1,0))",
		"@series(8,(0,1,0),(9007199254740991,1,0))",
		"@series(8,(0,1,0),(-9007199254740991,-1,0))",
		"@series(8,(0,1,0),(0,1,1e0))",
		"@series(8,(0,1,0),(0,1,36028797018963965))",
		"@series(8,(0,1,0),(0,1,0)) extra",
		"@series(8,(0,1,0),(0,1,0))\n  (7,10)",
	} {
		if _, e := readCatalog(strings.NewReader("S(id):\n  @columns(id,y)\n  " + line + "\n")); e == nil {
			t.Fatalf("accepted %s", line)
		}
	}
	src := "S(id):\n  @columns(id,y)\n  @series(1024,(0,1,0),(0,1,0))\n"
	if _, e := readCatalogBounded(strings.NewReader(src), &scriptBudget{values: 2047, bytes: 1 << 20, scanned: 1 << 20}); e == nil {
		t.Fatal("interpreter ignored expanded value budget")
	}
}

func TestVDONSeriesMatrix(t *testing.T) {
	if os.Getenv("VINDB_SERIES_MATRIX") != "1" {
		t.Skip("set VINDB_SERIES_MATRIX=1 for measurements")
	}
	for _, kind := range []string{"quadratic", "mixed", "irregular"} {
		t.Run(kind, func(t *testing.T) {
			all := seriesFixture(kind, 100_000)
			var positional, series bytes.Buffer
			if e := writePositionalCatalog(&positional, all); e != nil {
				t.Fatal(e)
			}
			if e := writePositional(&series, all, true); e != nil {
				t.Fatal(e)
			}
			got, e := readCatalog(bytes.NewReader(series.Bytes()))
			if e != nil || !sameSeriesCatalog(all, got) {
				t.Fatalf("round trip %v", e)
			}
			if kind == "irregular" && !bytes.Equal(series.Bytes(), positional.Bytes()) {
				t.Fatal("irregular output changed")
			}
			pw, sw := seriesTimes(t, 6, func(series bool) error {
				return writePositional(&bytes.Buffer{}, all, series)
			})
			pr, sr := seriesTimes(t, 6, func(s bool) error {
				data := &positional
				if s {
					data = &series
				}
				_, err := readCatalog(bytes.NewReader(data.Bytes()))
				return err
			})
			t.Logf("%s bytes=%d/%d write_ms=%v/%v decode_ms=%v/%v", kind, positional.Len(), series.Len(), pw, sw, pr, sr)
		})
	}
}

func seriesTimes(t *testing.T, n int, f func(bool) error) (string, string) {
	t.Helper()
	var p, s []float64
	for i := 0; i < n; i++ {
		for j := 0; j < 2; j++ {
			series := (i+j)%2 != 0
			stats := inProc(t, func() error { return f(series) })
			if series {
				s = append(s, stats.P50Ms)
			} else {
				p = append(p, stats.P50Ms)
			}
		}
	}
	return fmt.Sprint(p), fmt.Sprint(s)
}
