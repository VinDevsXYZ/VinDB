package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func BenchmarkVerifyPagedCandidate(b *testing.B) {
	const n = 15000
	setup := journalSetup{Collection: "Items", IDField: "id", Indexes: []string{"rank", "group"}}
	data := make(map[string]Record, n)
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("%05d", i)
		data["s:"+id] = Record{
			"id":    json.RawMessage(fmt.Sprintf("%q", id)),
			"rank":  json.RawMessage(fmt.Sprint(i % 500)),
			"group": json.RawMessage(fmt.Sprintf("%q", fmt.Sprintf("group-%03d", i%50))),
			"body":  json.RawMessage(fmt.Sprintf("%q", strings.Repeat("p", 320))),
		}
	}
	f, err := os.Create(filepath.Join(b.TempDir(), "staged.vj"))
	if err != nil {
		b.Fatal(err)
	}
	defer f.Close()
	if err = writePagedJournal(f, setup, 77, data); err != nil {
		b.Fatal(err)
	}
	src := &journal{setup: setup, revision: 77, rows: data}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := verifyCompactedJournal(f, src, data)
		if err != nil || out.revision != 77 {
			b.Fatalf("candidate verification failed: %v", err)
		}
	}
}
