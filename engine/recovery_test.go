package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecoveryBoundaries(t *testing.T) {
	for _, size := range []int{0, 1, 15, vdrBlock - 1, vdrBlock, vdrBlock + 1, vdrBlock * vdrLanes, vdrBlock*vdrLanes + 1, 17*vdrBlock + 7, 1 << 20} {
		dir := t.TempDir()
		data := make([]byte, size)
		for i := range data {
			data[i] = byte((i*7 + i/vdrBlock*23) % 251)
		}
		path := filepath.Join(dir, "input")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		src, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		archive, err := os.CreateTemp(dir, "vdr")
		if err != nil {
			t.Fatal(err)
		}
		if err = writeProtection(src, archive, int64(size), false); err != nil {
			t.Fatal(err)
		}
		if err = src.Close(); err != nil {
			t.Fatal(err)
		}
		var output bytes.Buffer
		p, err := readProtection(archive, &output)
		if err != nil || !bytes.Equal(output.Bytes(), data) {
			t.Fatalf("size %d: %v", size, err)
		}
		expected := int64(2*vdrMeta + (p.DataChunks+p.ParityChunks)*(p.ChunkBytes+vdrPrefix))
		if p.ArchiveBytes != expected {
			t.Fatalf("size %d: protected length %d want %d", size, p.ArchiveBytes, expected)
		}
		if size == 1<<20 && expected != 1192482 {
			t.Fatal("overhead regression")
		}
		// Visit every data frame in small fixtures. A damaged header is an erasure.
		for i := 0; i < min(20, p.DataChunks); i++ {
			pos := int64(vdrMeta + (p.ParityChunks+i)*(vdrPrefix+p.ChunkBytes))
			if _, err = archive.WriteAt([]byte{0}, pos); err != nil {
				t.Fatal(err)
			}
			output.Reset()
			report, e := readProtection(archive, &output)
			if e != nil || len(report.Recovered) != 1 || report.Recovered[0] != i || !bytes.Equal(output.Bytes(), data) {
				t.Fatalf("size %d, chunk %d: %v", size, i, e)
			}
			if _, err = archive.WriteAt([]byte(vdrMarker[:1]), pos); err != nil {
				t.Fatal(err)
			}
		}
		if err = archive.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRecoveryRequiresFullSourceHash(t *testing.T) {
	dir := t.TempDir()
	src, err := os.CreateTemp(dir, "input")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if _, err = src.WriteString("123"); err != nil {
		t.Fatal(err)
	}
	archive, err := os.CreateTemp(dir, "vdr")
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	if err = writeProtection(src, archive, 3, false); err != nil {
		t.Fatal(err)
	}
	meta := readManifest(archive, 0)
	frame := make([]byte, vdrPrefix+3)
	offset := int64(vdrMeta + len(frame))
	if _, err = archive.ReadAt(frame, offset); err != nil {
		t.Fatal(err)
	}
	frame[vdrPrefix] = '4'
	copy(frame[12:vdrPrefix], frameHash(meta, frame))
	if _, err = archive.WriteAt(frame, offset); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, "restored")
	if err = protectionCommand([]string{"recover", archive.Name(), dest}, &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatalf("accepted mismatched data: %v", err)
	}
	if _, err = os.Stat(dest); !os.IsNotExist(err) {
		t.Fatal("published failed reconstruction")
	}
}
