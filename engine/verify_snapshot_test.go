package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSnapshotProofVerifiesPreviouslyUncoveredHeaderAndSeparators(t *testing.T) {
	for _, where := range []string{"header", "separator"} {
		t.Run(where, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "records")
			if e := build(dir, Input{Collection: "Catalog", IDField: "id", Records: []Record{{"id": json.RawMessage("1")}}}); e != nil {
				t.Fatal(e)
			}
			d, e := openDB(dir)
			if e != nil {
				t.Fatal(e)
			}
			if _, e = d.walkSnapshot(false); e != nil {
				t.Fatal(e)
			}
			d.close()
			path := filepath.Join(dir, "data.vdon")
			b, e := os.ReadFile(path)
			if e != nil {
				t.Fatal(e)
			}
			if where == "header" {
				b[0] ^= 1
			} else {
				b[len(b)-1] ^= 1
			}
			if e = os.WriteFile(path, b, 0600); e != nil {
				t.Fatal(e)
			}
			d, e = openDB(dir)
			if e != nil {
				t.Fatal(e)
			}
			defer d.close()
			if r, e := d.get("i:1"); e != nil || r == nil {
				t.Fatalf("unchanged row is exact and should be readable: %v", e)
			}
			if _, e = d.walkSnapshot(false); e == nil {
				t.Fatal("corrupted unused bytes passed whole-file verification")
			}
		})
	}
}
