package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"testing"
	"time"
)

type sweepMetric struct {
	P50MS      float64
	MaxMS      float64
	BytesPerOp float64
}
type sweepRow struct {
	Rows        int
	SourceBytes int
	SHA256      string
	Decode      sweepMetric
	Encode      sweepMetric
	JSONDecode  sweepMetric
	JSONEncode  sweepMetric
}

func measureSweep(t *testing.T, n int, fn func() error) sweepMetric {
	t.Helper()
	runtime.GC()
	var a, b runtime.MemStats
	var vals []float64
	runtime.ReadMemStats(&a)
	for i := 0; i < n; i++ {
		now := time.Now()
		e := fn()
		vals = append(vals, float64(time.Since(now).Nanoseconds())/1e6)
		if e != nil {
			t.Fatal(e)
		}
	}
	runtime.ReadMemStats(&b)
	sort.Float64s(vals)
	return sweepMetric{vals[len(vals)/2], vals[len(vals)-1], float64(b.TotalAlloc-a.TotalAlloc) / float64(n)}
}
func TestTextScaleSweep(t *testing.T) {
	if os.Getenv("VDON_LAB_INPUT") == "" {
		t.Skip("use VDON_LAB_INPUT and VDON_LAB_RESULTS")
	}
	src, e := os.ReadFile(os.Getenv("VDON_LAB_INPUT"))
	if e != nil {
		t.Fatal(e)
	}
	var original []Record
	if e = json.Unmarshal(src, &original); e != nil || len(original) != 50000 {
		t.Fatal("Expected exact 50k fixture")
	}
	counts := []int{5000, 50000, 200000, 500000}
	if s := os.Getenv("VDON_LAB_ROWS"); s != "" {
		n, e := strconv.Atoi(s)
		if e != nil || n < 1 || n > 1000000 {
			t.Fatal("invalid count")
		}
		counts = []int{n}
	}
	type sweepOut struct {
		Version       string
		Go            string
		FixtureSHA256 string
		Data          []sweepRow
	}
	out := sweepOut{os.Getenv("VDON_LAB_VERSION"), runtime.Version(), fmt.Sprintf("%x", sha256.Sum256(src)), nil}
	for _, n := range counts {
		rs := make([]Record, n)
		for i := range rs {
			if i < len(original) {
				rs[i] = original[i]
				continue
			}
			cp := Record{}
			for k, v := range original[i%len(original)] {
				cp[k] = v
			}
			cp["id"] = json.RawMessage(strconv.Itoa(1000000 + i))
			rs[i] = cp
		}
		obj := []Input{{"Contacts", "id", rs}}
		var v bytes.Buffer
		if e := writeCatalog(&v, obj); e != nil {
			t.Fatal(e)
		}
		j, e := json.Marshal(obj)
		if e != nil {
			t.Fatal(e)
		}
		expected, e := readCatalog(bytes.NewReader(v.Bytes()))
		if e != nil {
			t.Fatal(e)
		}
		if len(expected) != 1 || len(expected[0].Records) != n {
			t.Fatal("wrong row count")
		}
		for i, rec := range expected[0].Records {
			if !reflect.DeepEqual(rec, rs[i]) {
				t.Fatalf("unequal record %d", i)
			}
		}
		expected = nil
		r := sweepRow{Rows: n, SourceBytes: v.Len(), SHA256: fmt.Sprintf("%x", sha256.Sum256(v.Bytes()))}
		r.Decode = measureSweep(t, 3, func() error { _, e := readCatalog(bytes.NewReader(v.Bytes())); return e })
		r.Encode = measureSweep(t, 3, func() error { return writeCatalog(io.Discard, obj) })
		r.JSONDecode = measureSweep(t, 3, func() error { var x []Input; return json.Unmarshal(j, &x) })
		r.JSONEncode = measureSweep(t, 3, func() error { return json.NewEncoder(io.Discard).Encode(obj) })
		out.Data = append(out.Data, r)
		report, e := os.Create(os.Getenv("VDON_LAB_RESULTS"))
		if e != nil {
			t.Fatal(e)
		}
		enc := json.NewEncoder(report)
		enc.SetIndent("", "  ")
		if e = enc.Encode(out); e != nil {
			t.Fatal(e)
		}
		if e = report.Close(); e != nil {
			t.Fatal(e)
		}
		t.Logf("%d rows, decode %.2f ms, encode %.2f ms", n, r.Decode.P50MS, r.Encode.P50MS)
	}
}
