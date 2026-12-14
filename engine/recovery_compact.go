package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"io"
	"os"
)

const compactMagic = "VDRGZIP1"
const compactHeader = 8 + 8 + sha256.Size

func protectionSize(n int64) int64 {
	blocks := (n + vdrBlock - 1) / vdrBlock
	parity := (blocks + vdrLanes - 1) / vdrLanes
	return 2*vdrMeta + (blocks+parity)*(vdrPrefix+min(vdrBlock, max(1, n)))
}

func writeCompactProtection(src, dst *os.File, size int64, journal bool) error {
	if size < 0 || size > vdrMax {
		return fmt.Errorf("protected source exceeds 1 GiB")
	}
	if journal {
		if e := verifyClosedJournal(src); e != nil {
			return fmt.Errorf("cannot protect invalid journal: %w", e)
		}
	}
	stage, e := os.CreateTemp("", "vindb-compact-*")
	if e != nil {
		return e
	}
	defer os.Remove(stage.Name())
	defer stage.Close()
	if _, e = stage.Write(make([]byte, compactHeader)); e != nil {
		return e
	}
	gz := gzip.NewWriter(stage)
	h := sha256.New()
	if _, e = io.CopyN(io.MultiWriter(gz, h), io.NewSectionReader(src, 0, size), size); e != nil {
		gz.Close()
		return e
	}
	if e = gz.Close(); e != nil {
		return e
	}
	st, e := stage.Stat()
	if e != nil {
		return e
	}
	if st.Size() > vdrMax || protectionSize(st.Size()) >= protectionSize(size) {
		if journal {
			return writeProtectionKind(src, dst, size, 1)
		}
		return writeProtectionKind(src, dst, size, 0)
	}
	var header [compactHeader]byte
	copy(header[:], compactMagic)
	binary.BigEndian.PutUint64(header[8:16], uint64(size))
	copy(header[16:], h.Sum(nil))
	if _, e = stage.WriteAt(header[:], 0); e != nil {
		return e
	}
	kind := byte(2)
	if journal {
		kind = 3
	}
	return writeProtectionKind(stage, dst, st.Size(), kind)
}

func expandCompact(original io.Reader, out io.Writer) (int64, string, error) {
	var header [compactHeader]byte
	if _, e := io.ReadFull(original, header[:]); e != nil {
		return 0, "", e
	}
	size := binary.BigEndian.Uint64(header[8:16])
	if string(header[:8]) != compactMagic || size > vdrMax {
		return 0, "", fmt.Errorf("invalid compact source header")
	}
	br := bufio.NewReader(original)
	gz, e := gzip.NewReader(br)
	if e != nil {
		return 0, "", e
	}
	defer gz.Close()
	gz.Multistream(false)
	h := sha256.New()
	n, e := io.CopyN(io.MultiWriter(out, h), gz, int64(size))
	if e != nil {
		return 0, "", fmt.Errorf("invalid compact source length: %w", e)
	}
	var tail [1]byte
	k, e := io.ReadFull(gz, tail[:])
	if k != 0 || e != io.EOF {
		return 0, "", fmt.Errorf("compact source length or gzip checksum mismatch")
	}
	if _, e = br.Peek(1); e != io.EOF {
		return 0, "", fmt.Errorf("unexpected trailing compact data")
	}
	if !bytes.Equal(h.Sum(nil), header[16:]) {
		return 0, "", fmt.Errorf("compact source SHA-256 mismatch")
	}
	return n, hex.EncodeToString(header[16:]), nil
}

func restoreProtection(src, dst *os.File) (protection, error) {
	meta, p, _, _, e := manifestPair(src)
	if e != nil {
		return p, e
	}
	if meta[8] < 2 {
		if dst == nil {
			return readProtection(src, io.Discard)
		}
		p, e = readProtection(src, dst)
		if e == nil && p.Kind == "journal" {
			e = verifyClosedJournal(dst)
		}
		return p, e
	}
	tmp, e := os.CreateTemp("", "vindb-repair-compact-*")
	if e != nil {
		return p, e
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	p, e = readProtection(src, tmp)
	if e != nil {
		return p, e
	}
	p.EncodedBytes = p.Bytes
	p.Codec = "gzip"
	p.Kind = "bytes"
	if meta[8] == 3 {
		p.Kind = "journal"
	}
	if _, e = tmp.Seek(0, io.SeekStart); e != nil {
		return p, e
	}
	var out io.Writer = io.Discard
	if dst != nil {
		out = dst
	} else if p.Kind == "journal" {
		v, e := os.CreateTemp("", "vindb-check-journal-*")
		if e != nil {
			return p, e
		}
		defer os.Remove(v.Name())
		defer v.Close()
		dst = v
		out = dst
	}
	p.Bytes, p.SHA256, e = expandCompact(tmp, out)
	if e == nil && p.Kind == "journal" {
		e = verifyClosedJournal(dst)
	}
	return p, e
}
