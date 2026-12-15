package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestIndexedJournalPageCacheBoundsAndFreshVerification(t *testing.T) {
	f, err := os.Create(filepath.Join(t.TempDir(), "cache.vj"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	setup := journalSetup{Collection: "Items", IDField: "id", Indexes: []string{"rank"}}
	rows := map[string]Record{}
	for i := 0; i < 25; i++ {
		id := fmt.Sprintf("%03d", i)
		key, err := recordKey(json.RawMessage(fmt.Sprintf("%q", id)))
		if err != nil {
			t.Fatal(err)
		}
		n := 40 << 10
		if i == 24 {
			n = pagedJournalCacheBudget + 10
		}
		rows[key] = Record{"id": json.RawMessage(fmt.Sprintf("%q", id)), "rank": json.RawMessage(fmt.Sprint(i)), "pad": json.RawMessage(fmt.Sprintf("%q", strings.Repeat("x", n)))}
	}
	if err := writePagedJournal(f, setup, 1, rows); err != nil {
		t.Fatal(err)
	}
	st, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	b, err := openPagedJournalBase(f, st.Size(), true)
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Pages) != 25 {
		t.Fatalf("unexpected layout: %d pages", len(b.Pages))
	}
	for i := 0; i < 24; i++ {
		if err := b.readPage(f, i); err != nil {
			t.Fatal(err)
		}
	}
	if len(b.recent) != pagedJournalCachePages || b.recentBytes > pagedJournalCacheBudget || b.recent[len(b.recent)-1].index != 8 {
		t.Fatal("invalid cache budget or order")
	}
	if err := b.readPage(f, 8); err != nil {
		t.Fatal(err)
	}
	if b.recent[0].index != 8 {
		t.Fatal("cache hit did not update eviction order")
	}
	before := b.recentBytes
	if err := b.readPage(f, 24); err != nil {
		t.Fatal(err)
	}
	if b.recentBytes != before || b.recent[0].index != 8 {
		t.Fatal("oversized page displaced the cache")
	}
	var v [1]byte
	at := b.Pages[8].Offset
	if _, err := f.ReadAt(v[:], at); err != nil {
		t.Fatal(err)
	}
	v[0] ^= 1
	if _, err := f.WriteAt(v[:], at); err != nil {
		t.Fatal(err)
	}
	if err := b.verifyIndexes(f); err == nil || !strings.Contains(err.Error(), "page checksum") {
		t.Fatalf("scrub accepted a corrupted cached page: %v", err)
	}
}
