package main

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestCatalogCodecCrossCollectionReferencesAndDeltas(t *testing.T) {
	shared := json.RawMessage(`{"details":["abcdefghijklmnopqrstuvwxyz",1,null,"\u2028"]}`)
	batches := []catalogBatch{
		{slot: 0, changes: []mutation{{Put: Record{"id": json.RawMessage("1"), "group": shared}}}},
		{slot: 1, changes: []mutation{{Patch: &journalPatch{ID: json.RawMessage(`"event"`), Set: Record{"group": shared}, Unset: []string{"old"}}}}},
	}
	raw, err := encodeCatalogTx(7, batches)
	if err != nil {
		t.Fatal(err)
	}
	frame := raw[40:]
	if bytes.Count(frame, []byte("abcdefghijklmnopqrstuvwxyz")) != 1 {
		t.Fatal("repeated value stored more than once")
	}
	rev, decoded, err := decodeCatalogTx(frame, 2)
	if err != nil || rev != 7 {
		t.Fatalf("revision: %d error: %v", rev, err)
	}
	a := decoded[0].changes[0].Put["group"]
	b := decoded[1].changes[0].Patch.Set["group"]
	if !json.Valid(a) || !bytes.Equal(a, b) || &a[0] != &b[0] {
		t.Fatal("literal and ref did not share immutable decoded bytes")
	}
	for i := 0; i < len(frame); i++ {
		if _, _, err := decodeCatalogTx(frame[:i], 2); err == nil {
			t.Fatalf("accepted prefix %d", i)
		}
	}
	// One revision, one collection, one delete, with an undefined reference.
	if _, _, err := decodeCatalogTx([]byte{1, 1, 0, 1, 0, catalogRef, 0}, 1); err == nil {
		t.Fatal("accepted unresolved reference")
	}
}

func FuzzCatalogTxDecoder(f *testing.F) {
	f.Add([]byte{1, 1, 0, 1, 0, catalogRef, 0})
	f.Add([]byte{1, 1, 0, 1, 0, nvInt, 4})
	f.Add([]byte{1, 1, 0, 1, 1, 1, 2, 'i', 'd', nvInt, 2})
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) > 65536 {
			return
		}
		_, _, _ = decodeCatalogTx(raw, 4)
	})
}
