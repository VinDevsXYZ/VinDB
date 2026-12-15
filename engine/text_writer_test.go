package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestBoundedTextWriter(t *testing.T) {
	rows := make([]Record, textExactCandidates+100)
	for i := range rows {
		rows[i] = Record{"id": json.RawMessage(fmt.Sprint(i)), "always": json.RawMessage(`{"tags":["alpha","beta"],"owner":"Example Company"}`),
			"loose": json.RawMessage(fmt.Sprintf(`{"i":%d,"n":%d,"text":"Café & user's value"}`, i, i+1))}
	}
	p := newTextDictionaryPlanner()
	for _, r := range rows {
		p.observe(r, "id")
	}
	if len(p.count) != textExactCandidates {
		t.Fatal("sample budget was not enforced")
	}
	d, _ := p.render()
	if len(d.values) == 0 {
		t.Fatal("failed to emit useful repeated anchor")
	}
	input := []Input{{Collection: "Audit", IDField: "id", Records: rows}}
	var a, b bytes.Buffer
	if err := writeCatalog(&a, input); err != nil {
		t.Fatal(err)
	}
	if err := writeCatalog(&b, input); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Fatal("candidate budget caused unstable output")
	}
	out, err := readCatalog(bytes.NewReader(a.Bytes()))
	if err != nil || len(out[0].Records) != len(rows) {
		t.Fatalf("round trip: %v", err)
	}
	for i, r := range out[0].Records {
		for key, value := range r {
			equalVDONValue(t, value, rows[i][key])
		}
	}
}

func equalVDONValue(t *testing.T, a, b []byte) {
	t.Helper()
	var x, y any
	d := json.NewDecoder(bytes.NewReader(a))
	d.UseNumber()
	if err := d.Decode(&x); err != nil {
		t.Fatal(err)
	}
	d = json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if err := d.Decode(&y); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(x, y) {
		t.Fatalf("got %s wanted %s", a, b)
	}
}

func TestNativeVDONScannerExact(t *testing.T) {
	for _, raw := range []string{
		`{"é":["\u2028","A'B","\\'","\n"],"n":-0,"A":90071992547409931234}`,
		`{"c":[{"x":[]},{"b":1E-40,"a":false},null],"b":{"slash":"https:\/\/x"},"a":{}}`,
		`{"dup":1,"dup":2,"\u0078": {"b": 1}}`,
		strings.Repeat("[", 50) + "1" + strings.Repeat("]", 50),
	} {
		if !json.Valid([]byte(raw)) {
			t.Fatalf("invalid fixture: %s", raw)
		}
		encoded, err := notation([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := decode(encoded)
		if err != nil {
			t.Fatalf("failed %q: %v", encoded, err)
		}
		equalVDONValue(t, decoded, []byte(raw))
	}
	for _, raw := range []string{"0", "-0", "20", "0.1", "-12.00e-99", "00", "0e", "--1", "12\n", "1.", "-", "1e+"} {
		if validNumberLiteral([]byte(raw)) != number.MatchString(raw) {
			t.Fatalf("invalid number recognition %q", raw)
		}
	}
}

func FuzzVDONCompoundScanner(f *testing.F) {
	for _, seed := range []string{`[0,-2,3.0e5,{"k":"A'B\t\\\""}]`, `{"x":1,"\u0078":2}`, `["新しい","x\\'y",null]`} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, input string) {
		if len(input) < 1 || len(input) > 8000 || (input[0] != '{' && input[0] != '[') {
			return
		}
		encoded, ok := scanNotation([]byte(input))
		if !ok {
			return
		}
		raw, err := decode(encoded)
		if err != nil {
			t.Fatal(err)
		}
		equalVDONValue(t, raw, []byte(input))
	})
}

func BenchmarkBoundedTextWriter(b *testing.B) {
	for _, shape := range []string{"shared", "unique", "numeric"} {
		rows := make([]Record, 100000)
		for i := range rows {
			r := Record{"id": json.RawMessage(fmt.Sprint(i)), "active": json.RawMessage("true")}
			if shape == "shared" {
				r["policy"] = json.RawMessage(`{"one":"Europe","two":["common",1,true],"three":"Policy Team"}`)
			}
			if shape == "unique" {
				r["meta"] = json.RawMessage(fmt.Sprintf(`{"path":"/docs/%x","note":"Café ☕ & line\\nquoted","score":%.6f,"extra":[null,{"x":%d}]}`, i, float64(i)/7, i%7))
			}
			if shape == "numeric" {
				r["counter"] = json.RawMessage(fmt.Sprint(int64(i)*int64(i) + 12312))
				r["score"] = json.RawMessage(fmt.Sprintf("%.12g", float64(i)/7))
			}
			rows[i] = r
		}
		for _, codec := range []string{"json", "vdon"} {
			b.Run(shape+"/"+codec, func(b *testing.B) {
				input := []Input{{Collection: "Records", IDField: "id", Records: rows}}
				var size int
				for b.Loop() {
					c := new(countWrites)
					var err error
					if codec == "vdon" {
						err = writeCatalog(c, input)
					} else {
						err = json.NewEncoder(c).Encode(input)
					}
					if err != nil {
						b.Fatal(err)
					}
					size = c.n
				}
				b.ReportMetric(float64(size), "out-bytes")
			})
		}
	}
}

type countWrites struct{ n int }

func (c *countWrites) Write(b []byte) (int, error) { c.n += len(b); return io.Discard.Write(b) }
