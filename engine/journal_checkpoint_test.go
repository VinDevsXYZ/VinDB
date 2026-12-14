package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestCheckpointLegacyPrecision(t *testing.T) {
	dir := t.TempDir()
	input, output := filepath.Join(dir, "legacy.vj"), filepath.Join(dir, "checkpoint.vj")
	setup, err := journalFrame(journalEvent{Setup: &journalSetup{Collection: "Test", IDField: "id", Indexes: []string{"rank"}}}, false)
	if err != nil {
		t.Fatal(err)
	}
	payload := json.RawMessage(`{"label":"\u263a \u0022","number":9007199254740993123456.0123e-40}`)
	event, err := journalFrame(journalEvent{Revision: 1, Changes: []mutation{{Put: Record{"id": json.RawMessage(`"key"`), "details": payload, "rank": json.RawMessage("1")}}}}, false)
	if err != nil {
		t.Fatal(err)
	}
	original := append(append([]byte(journalMagic), setup...), event...)
	if err = os.WriteFile(input, original, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = compactJournal(input, output); err != nil {
		t.Fatal(err)
	}
	j, err := openJournal(output)
	if err != nil {
		t.Fatal(err)
	}
	defer j.file.Close()
	k, err := recordKey(json.RawMessage(`"key"`))
	if err != nil {
		t.Fatal(err)
	}
	var values map[string]json.RawMessage
	if err = json.Unmarshal(j.rows[k]["details"], &values); err != nil {
		t.Fatal(err)
	}
	if string(values["number"]) != "9007199254740993123456.0123e-40" || j.revision != 1 {
		t.Fatalf("precision or revision changed: %s at %d", values["number"], j.revision)
	}
	after, err := os.ReadFile(input)
	if err != nil || string(after) != string(original) {
		t.Fatal("legacy file changed", err)
	}
}
