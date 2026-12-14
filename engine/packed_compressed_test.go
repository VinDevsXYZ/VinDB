package main

import (
	"bytes"
	"compress/flate"
	"encoding/binary"
	"math/rand"
	"testing"
)

func TestPageCompressionRoundTripWithRawFallback(t *testing.T) {
	body := make([]byte, 3*packPage+7)
	rng := rand.New(rand.NewSource(101))
	if _, err := rng.Read(body[packPage : 2*packPage]); err != nil {
		t.Fatal(err)
	}
	copy(body[2*packPage:], []byte("A short page amidst repeated zero values."))
	original, err := wrapPaged(body, []uint32{20, 3434234})
	if err != nil {
		t.Fatal(err)
	}
	compressed, err := compressPaged(original)
	if err != nil {
		t.Fatal(err)
	}
	at := 16 + 4*32
	firstEnd, secondEnd := binary.LittleEndian.Uint32(compressed[at:]), binary.LittleEndian.Uint32(compressed[at+4:])
	if firstEnd >= packPage || secondEnd-firstEnd != packPage {
		t.Fatal("expected one compressed and one raw page")
	}
	unpacked, err := decompressPaged(compressed)
	if err != nil || !bytes.Equal(unpacked, original) {
		t.Fatal("not an exact P2 round trip", err)
	}

	tiny, err := wrapPaged([]byte("too small to win"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = compressPaged(tiny); err == nil {
		t.Fatal("P3 must not make the file bigger")
	}
}

func TestInflatePageChecksBoundAndFullInput(t *testing.T) {
	var compressed bytes.Buffer
	w, err := flate.NewWriter(&compressed, flate.BestSpeed)
	if err != nil {
		t.Fatal(err)
	}
	page := make([]byte, packPage)
	if _, err = w.Write(page); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	valid := compressed.Bytes()
	if err = expandPage(make([]byte, packPage), valid); err != nil {
		t.Fatal(err)
	}
	if err = expandPage(make([]byte, packPage-1), valid); err == nil {
		t.Fatal("overlong decoded output accepted")
	}
	if err = expandPage(make([]byte, packPage), valid[:len(valid)-1]); err == nil {
		t.Fatal("truncated deflate accepted")
	}
	if err = expandPage(make([]byte, packPage), append(valid, byte(1))); err == nil {
		t.Fatal("trailing deflate data accepted")
	}
}
