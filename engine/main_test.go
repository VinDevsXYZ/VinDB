package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDuplicateRejected(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "dup")
	row := Record{"id": json.RawMessage("\"test\"")}
	if err := build(dir, Input{Collection: "Items", IDField: "id", Records: []Record{row, row}}); err == nil {
		t.Fatal("duplicate accepted")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("failed build left a generation")
	}
}
func TestChecksum(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "collection")
	row := Record{"id": json.RawMessage("\"test\""), "flag": json.RawMessage("true")}
	if err := build(dir, Input{Collection: "Items", IDField: "id", Records: []Record{row}}); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "index")
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(p, []byte(strings.Replace(string(b), "Items", "Other", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if db, err := openDB(dir); err == nil {
		db.data.Close()
		t.Fatal("changed index accepted")
	}
}
