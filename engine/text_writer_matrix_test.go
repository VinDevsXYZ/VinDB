package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

func TestVDONTextMatrix(t *testing.T) {
	if os.Getenv("VINDB_TEXT_MATRIX") != "1" {
		t.Skip("opt-in native VDON vs JSON benchmark")
	}
	for _, n := range []int{100, 10000, 100000} {
		for _, scenario := range []string{"shared", "unique-nested", "sparse", "numeric"} {
			rows := make([]Record, n)
			for i := range rows {
				r := Record{"id": json.RawMessage(strconv.Itoa(i)), "active": json.RawMessage("true")}
				switch scenario {
				case "shared":
					r["site"] = json.RawMessage(`{"region":"ap-southeast","provider":"enterprise cloud","labels":["shared","critical"]}`)
					r["manager"] = json.RawMessage(`"Examples Corporation"`)
				case "unique-nested":
					r["meta"] = json.RawMessage(fmt.Sprintf(`{"path":"/docs/%x","note":"Café ☕ & line\\nquoted","score":%.6f,"extra":[null,{"x":%d}]}`, i, float64(i)/7, i%7))
				case "sparse":
					if i%20 == 0 {
						r["note"] = json.RawMessage(fmt.Sprintf(`"request-%d"`, i))
					}
					if i%13 == 0 {
						r["reason"] = json.RawMessage("null")
					}
				case "numeric":
					r["counter"] = json.RawMessage(strconv.FormatInt(int64(i)*int64(i)+12312, 10))
					r["value"] = json.RawMessage(strconv.FormatFloat(float64(i%500)/7, 'g', -1, 64))
					r["bits"] = json.RawMessage(fmt.Sprintf("%d", uint64(i)*0xd1b54a32d192ed03))
					if i%7 == 0 {
						r["limit"] = json.RawMessage("9007199254740993")
					}
				}
				rows[i] = r
			}
			all := []Input{{"Records", "id", rows}}
			j, e := json.Marshal(all)
			if e != nil {
				t.Fatal(e)
			}
			var v bytes.Buffer
			if e = writeCatalog(&v, all); e != nil {
				t.Fatal(e)
			}
			out, e := readCatalog(bytes.NewReader(v.Bytes()))
			if e != nil {
				t.Fatal(e)
			}
			verifySame(t, all, out)
			gz := func(raw []byte) int {
				var b bytes.Buffer
				w := gzip.NewWriter(&b)
				w.Write(raw)
				w.Close()
				return b.Len()
			}
			je := inProc(t, func() error { _, e := json.Marshal(all); return e })
			jd := inProc(t, func() error { var target []Input; return json.Unmarshal(j, &target) })
			ve := inProc(t, func() error { var b bytes.Buffer; return writeCatalog(&b, all) })
			vd := inProc(t, func() error { _, e := readCatalog(bytes.NewReader(v.Bytes())); return e })
			fmt.Printf("RESULT,%s,%d,%d,%d,%d,%d,%.3f,%.3f,%.3f,%.3f,%d\n", scenario, n, len(j), v.Len(), gz(j), gz(v.Bytes()), je.P50Ms, ve.P50Ms, jd.P50Ms, vd.P50Ms, strings.Count(v.String(), "^"))
		}
	}
	if raw, e := os.ReadFile("../examples/catalog.vdon"); e == nil {
		out, e := readCatalog(bytes.NewReader(raw))
		if e != nil {
			t.Fatal(e)
		}
		compact, _ := json.Marshal(out)
		pretty, _ := json.MarshalIndent(out, "", "  ")
		fmt.Printf("MANUAL,%d,%d,%d\n", len(raw), len(compact), len(pretty))
	}
}
