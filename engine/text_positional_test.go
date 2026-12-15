package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
)

func TestPositionalCatalog(t *testing.T) {
	data := []Input{{Collection: "Rows", IDField: "id", Records: []Record{
		{"id": []byte("1"), "a": []byte("null"), "v": []byte(`["it's",{"嵌":[true,false,9007199254740993,-0,2e-5]}]`)},
		{"id": []byte("2"), "v": []byte(`"escaped: \\ and \" and \ud800"`)},
		{"id": []byte("3"), "a": []byte("false"), "": []byte("[]")},
		{"id": []byte("4"), "f,é'": []byte(`"x"`)},
		{"id": []byte("5"), "v": []byte(`["it's",{"嵌":[true,false,9007199254740993,-0,2e-5]}]`)},
	}}, {Collection: "LegacyCompatible", IDField: "key", Records: []Record{{"key": []byte(`"s"`)}}}}
	var w bytes.Buffer
	if err := writePositionalCatalog(&w, data); err != nil {
		t.Fatal(err)
	}
	var x bytes.Buffer
	if err := writePositionalCatalog(&x, data); err != nil || !bytes.Equal(w.Bytes(), x.Bytes()) {
		t.Fatalf("determinism: %v", err)
	}
	if !strings.Contains(w.String(), "^2 = ") || !strings.Contains(w.String(), "~") {
		t.Fatalf("expected exact references and missing markers: %s", w.String())
	}
	got, err := readCatalog(bytes.NewReader(w.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	verifySame(t, data, got)
	if !bytes.Contains(got[0].Records[1]["v"], []byte(`\ud800`)) {
		t.Fatal("changed unpaired surrogate token")
	}
	if _, ok := got[0].Records[1]["a"]; ok {
		t.Fatal("missing value materialized")
	}
	if string(got[0].Records[0]["a"]) != "null" {
		t.Fatal("null lost")
	}
	// Caller-mutable raw footnote slices must be isolated across rows.
	got[0].Records[0]["v"][0] = 'x'
	if got[0].Records[4]["v"][0] != '[' {
		t.Fatal("reference aliasing")
	}
	api := []Input{{Collection: "API", IDField: "id", Records: []Record{{"id": []byte("1"), "r": []byte("true")}}}}
	raw, _ := json.Marshal(api)
	w.Reset()
	if err := run([]string{"encode-catalog-positional"}, bytes.NewReader(raw), &w); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"decode-catalog"}, bytes.NewReader(w.Bytes()), io.Discard); err != nil {
		t.Fatal(err)
	}
}

func TestPositionalCandidateCapDeterminism(t *testing.T) {
	rows := []Record{}
	add := func(tokens ...string) {
		row := Record{"id": json.RawMessage(fmt.Sprintf("%d", len(rows)))}
		for i, v := range tokens {
			row[fmt.Sprintf("v%d", i)] = json.RawMessage(fmt.Sprintf("%q", v))
		}
		rows = append(rows, row)
	}
	for i := 0; i < positionalSearchLimit-2; i++ {
		add(fmt.Sprintf("unique candidate %05d", i))
	}
	for i := 0; i < 8; i++ {
		add("long value aardvark", "long value zebra", "long value bear", "long value aardvark", "long value cow")
	}
	for i := positionalSearchLimit - 2; i < 2*positionalSearchLimit+50; i++ {
		add(fmt.Sprintf("unique candidate %05d", i))
	}
	all := []Input{{Collection: "Items", IDField: "id", Records: rows}}
	var want bytes.Buffer
	if e := writePositionalCatalog(&want, all); e != nil {
		t.Fatal(e)
	}
	text := want.String()
	if !strings.Contains(text, "^2 = 'long value aardvark'\n^3 = 'long value bear'\n") ||
		strings.Contains(text, "^4 = ") {
		t.Fatal("expected deterministic admissions including a repeated value in the cap-crossing row")
	}
	for _, series := range []bool{false, true} {
		for i := 0; i < 6; i++ {
			var got bytes.Buffer
			if e := writePositional(&got, all, series); e != nil || !bytes.Equal(got.Bytes(), want.Bytes()) {
				t.Fatalf("deterministic series=%t trial %d: %v", series, i, e)
			}
		}
	}
	got, e := readCatalog(bytes.NewReader(want.Bytes()))
	if e != nil {
		t.Fatal(e)
	}
	verifySame(t, all, got)
}

func TestPositionalCatalogRejects(t *testing.T) {
	for _, src := range []string{
		"T(id):\n  @columns(id,id)\n",
		"T(id):\n  @columns(other,foo)\n",
		"T(id):\n  @columns(id,x)\n  (1,None,True)\n",
		"T(id):\n  @columns(id,x)\n  (1,)\n",
		"T(id):\n  @columns(id,x)\n  (~,None)\n",
		"T(id):\n  @columns(id,x)\n  (1,True)\n  (1,False)\n",
		"T(id):\n  @columns(id,x)\n  (1,none)\n",
		"T(id):\n  @columns(id,x)\n  (1,^99)\n",
		"T(id):\n  @columns(id,x)\n  -\n    id: 1\n",
		"T(id):\n  -\n    id: 1\n  @columns(id,x)\n",
	} {
		if _, err := readCatalog(strings.NewReader(src)); err == nil {
			t.Fatalf("accepted %q", src)
		}
	}
}
func TestPositionalMatrix(t *testing.T) {
	if os.Getenv("VINDB_POSITIONAL_MATRIX") != "1" {
		t.Skip("set VINDB_POSITIONAL_MATRIX=1 for measurements")
	}
	for _, kind := range []string{"shared", "unique-nested", "sparse", "numeric"} {
		t.Run(kind, func(t *testing.T) {
			all := positionalFixture(kind, 100000)
			j, err := json.Marshal(all)
			if err != nil {
				t.Fatal(err)
			}
			var p bytes.Buffer
			if err = writePositionalCatalog(&p, all); err != nil {
				t.Fatal(err)
			}
			got, err := readCatalog(bytes.NewReader(p.Bytes()))
			if err != nil {
				t.Fatal(err)
			}
			verifySame(t, all, got)
			jw := inProc(t, func() error { _, err := json.Marshal(all); return err })
			pw := inProc(t, func() error { var b bytes.Buffer; return writePositionalCatalog(&b, all) })
			jr := inProc(t, func() error { var result []Input; return json.Unmarshal(j, &result) })
			pr := inProc(t, func() error { _, err := readCatalog(bytes.NewReader(p.Bytes())); return err })
			t.Logf("%s JSON=%d positional=%d write(ms)=%.3f/%.3f read(ms)=%.3f/%.3f", kind, len(j), p.Len(), jw.P50Ms, pw.P50Ms, jr.P50Ms, pr.P50Ms)
		})
	}
}
func positionalFixture(kind string, n int) []Input {
	rows := make([]Record, n)
	for i := range rows {
		r := Record{"id": json.RawMessage(fmt.Sprintf("%d", i)), "active": []byte("true")}
		switch kind {
		case "shared":
			r["site"] = []byte(`{"region":"ap-southeast","provider":"enterprise cloud","labels":["shared","critical"]}`)
			r["manager"] = []byte(`"Examples Corporation"`)
		case "unique-nested":
			r["meta"] = []byte(fmt.Sprintf(`{"path":"/docs/%x","note":"Café ☕ & line\\nquoted","score":%.6f,"extra":[null,{"x":%d}]}`, i, float64(i)/7, i%7))
		case "sparse":
			if i%20 == 0 {
				r["note"] = []byte(fmt.Sprintf(`"request-%d"`, i))
			}
			if i%13 == 0 {
				r["reason"] = []byte("null")
			}
		case "numeric":
			r["counter"] = []byte(fmt.Sprintf("%d", i*i+12312))
			r["value"] = []byte(fmt.Sprintf("%g", float64(i%500)/7))
			r["bits"] = []byte(fmt.Sprintf("%d", uint64(i)*0xd1b54a32d192ed03))
			if i%7 == 0 {
				r["limit"] = []byte("9007199254740993")
			}
		}
		rows[i] = r
	}
	return []Input{{Collection: "Records", IDField: "id", Records: rows}}
}
