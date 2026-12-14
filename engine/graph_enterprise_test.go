package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"testing"
	"time"
)

func TestGraphEnterpriseRead(t *testing.T) {
	root := os.Getenv("VDON_GRAPH_DATA")
	if root == "" {
		t.Skip("set VDON_GRAPH_DATA")
	}
	out := map[string]any{"go": runtime.Version(), "timing": "Warm in-process parsing into the same Go record representation, reads outside timer, no graph validation/resolution included in timed interval."}
	for _, stem := range []string{"referencePreserved", "materialized"} {
		j, e := os.ReadFile(filepath.Join(root, stem+".json"))
		if e != nil {
			t.Fatal(e)
		}
		v, e := os.ReadFile(filepath.Join(root, stem+".vdon"))
		if e != nil {
			t.Fatal(e)
		}
		var jj []Input
		if e = json.Unmarshal(j, &jj); e != nil {
			t.Fatal(e)
		}
		vv, e := readCatalog(bytes.NewReader(v))
		if e != nil {
			t.Fatal(e)
		}
		normalize := func(x []Input) any {
			b, e := json.Marshal(x)
			if e != nil {
				t.Fatal(e)
			}
			var p any
			d := json.NewDecoder(bytes.NewReader(b))
			d.UseNumber()
			if e = d.Decode(&p); e != nil {
				t.Fatal(e)
			}
			return p
		}
		if !reflect.DeepEqual(normalize(jj), normalize(vv)) {
			t.Fatal("equivalence failed")
		}
		data := map[string][]float64{"json": {}, "vdon": {}}
		for i := 0; i < 36; i++ {
			for k := 0; k < 2; k++ {
				mode := "json"
				if (i+k)%2 == 1 {
					mode = "vdon"
				}
				var a []Input
				start := time.Now()
				if mode == "json" {
					e = json.Unmarshal(j, &a)
				} else {
					a, e = readCatalog(bytes.NewReader(v))
				}
				elapsed := float64(time.Since(start).Nanoseconds()) / 1e6
				if e != nil || len(a) != 1 || len(a[0].Records) != len(jj[0].Records) {
					t.Fatal("bad decode", e)
				}
				if i >= 6 {
					data[mode] = append(data[mode], elapsed)
				}
			}
		}
		report := map[string]any{}
		for k, s := range data {
			sort.Float64s(s)
			report[k] = map[string]any{"n": len(s), "p50Ms": s[len(s)/2-1], "p95Ms": s[len(s)*95/100]}
		}
		out[stem] = report
	}
	b, e := json.MarshalIndent(out, "", "  ")
	if e != nil {
		t.Fatal(e)
	}
	fmt.Println(string(b))
	if e = os.WriteFile(filepath.Join(root, "k8s-native-parse.json"), b, 0600); e != nil {
		t.Fatal(e)
	}
}
