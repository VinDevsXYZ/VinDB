package main

import (
	"crypto/sha256"
	"encoding/binary"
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
	}
}
