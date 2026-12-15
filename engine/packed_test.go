package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
)

func TestPackedCoverageAfterReseal(t *testing.T) {
	rows, e := readCatalog(strings.NewReader("X(id):\n  -\n    id: 1\n  -\n    id: 2\n"))
	if e != nil {
		t.Fatal(e)
	}
	b, e := encodePacked(rows)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = decodePacked(b); e != nil {
		t.Fatal(e)
	}
	// The table has one field, two uint32 IDs, and no anchors.
	const first = 39
	for _, mutate := range []func([]byte){
		func(x []byte) { binary.LittleEndian.PutUint32(x[first+4:], 1) },     // gap / overlap
		func(x []byte) { copy(x[first+12:first+24], x[first:first+12]) },     // duplicate
		func(x []byte) { x[first] ^= 1 },                                     // fingerprint not bound to the actual key
		func(x []byte) { x[first+24] = 254 },                                 // unsupported type
		func(x []byte) { binary.LittleEndian.PutUint32(x[12:], 0xffffffff) }, // oversized dictionary
	} {
		broken := append([]byte(nil), b...)
		mutate(broken)
		end := len(broken) - sha256.Size
		h := sha256.Sum256(broken[:end])
		copy(broken[end:], h[:])
		if _, e = decodePacked(broken); e == nil {
			t.Fatal("invalid layout accepted after recomputing digest")
		}
		if _, e = walkPacked(broken, false); e == nil {
			t.Fatal("staged verification accepted invalid layout")
		}
	}
}

func FuzzPackedMeasureValue(f *testing.F) {
	for _, sample := range []string{string([]byte{pMissing}), string([]byte{pTrue}), "plain text", "😀\u2028\u2029<>\r\n\t\b\f\u0000", "\x00"} {
		f.Add([]byte(sample), false)
		f.Add([]byte(sample), true)
	}
	f.Fuzz(func(t *testing.T, data []byte, asString bool) {
		if len(data) > 1024 {
			return
		}
		if asString {
			var b packBuffer
			b.tag(pString)
			b.text(string(data))
			data = b
		}
		dict := []json.RawMessage{json.RawMessage("true")}
		a, b := packedCursor{data}, packedCursor{data}
		v, err := a.value(0, dict)
		got, measureErr := b.measureValue(dict)
		if (err != nil) != (measureErr != nil) || err == nil && (got != len(v) || len(a.rest) != len(b.rest)) {
			t.Fatalf("staged and full decode disagreed for %x: measured %d, %v; full %d, %v", data, got, measureErr, len(v), err)
		}
	})
}
