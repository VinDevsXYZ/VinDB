package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVerifyPagedCandidateRejectsUnfitStaging(t *testing.T) {
	setup := journalSetup{Collection: "Items", IDField: "id", Indexes: []string{"rank"}}
	rows := map[string]Record{"s:a": {"id": json.RawMessage(`"a"`), "rank": json.RawMessage("1")}}
	src := &journal{setup: setup, revision: 15, rows: rows}
	for _, kind := range []string{"wrong record", "extra tail", "primary checksum", "secondary checksum"} {
		t.Run(kind, func(t *testing.T) {
			f, err := os.Create(filepath.Join(t.TempDir(), "staged.vj"))
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			data := rows
			if kind == "wrong record" {
				data = map[string]Record{"s:a": {"id": json.RawMessage(`"a"`), "rank": json.RawMessage("2")}}
			}
			if err = writePagedJournal(f, setup, 15, data); err != nil {
				t.Fatal(err)
			}
			if kind != "wrong record" {
				if _, err = verifyCompactedJournal(f, src, rows); err != nil {
					t.Fatal(err)
				}
			}
			want := "value mismatch"
			if kind == "extra tail" {
				if _, err = f.Write([]byte{0}); err != nil {
					t.Fatal(err)
				}
				want = "verification failed"
			}
			if strings.HasSuffix(kind, "checksum") {
				st, e := f.Stat()
				if e != nil {
					t.Fatal(e)
				}
				p, e := openPagedJournalBase(f, st.Size(), true)
				if e != nil {
					t.Fatal(e)
				}
				offset := p.Pages[0].Offset
				if kind == "secondary checksum" {
					offset = p.Secondary[0].Pages[0].Offset
				}
				var raw [1]byte
				if _, e = f.ReadAt(raw[:], offset); e != nil {
					t.Fatal(e)
				}
				raw[0] ^= 1
				if _, e = f.WriteAt(raw[:], offset); e != nil {
					t.Fatal(e)
				}
				want = "page checksum"
			}
			if _, err = verifyCompactedJournal(f, src, rows); err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("wanted %q, got %v", want, err)
			}
		})
	}
}
