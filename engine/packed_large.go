package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/bits"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf8"
)

const largeMagic = "VINDBP5\n"
const largeHeader = 24
const largeSlot = 48
const largeMaxPartitions = 8192
const largeSourceBudget = 24 << 20
const largeSafeInteger = 1<<53 - 1

type largePart struct {
	offset     uint64
	size, rows uint32
	root       [sha256.Size]byte
}
type largeManifest struct {
	name, id string
	rows     uint64
	parts    []largePart
}
type largeDistribution struct {
	rows, bytes uint64
}

var largeLE = binary.LittleEndian

// Avalanching the existing typed-ID fingerprint spreads nearby numeric and
// string IDs without changing their exact comparison inside a partition.
func largeRoute(h uint32, slots int) int {
	h ^= h >> 16
	h *= 0x7feb352d
	h ^= h >> 15
	h *= 0x846ca68b
	h ^= h >> 16
	if slots == 1 {
		return 0
	}
	return int(h >> (32 - bits.TrailingZeros32(uint32(slots))))
}

func largeNameOK(name, id string) bool {
	return len(name) > 0 && len(name) <= 1024 && bareField(name) && len(id) > 0 && len(id) <= 1024 && utf8.ValidString(id)
}

func scanLargeRows(r io.Reader, id string, visit func([]byte, string, Record) error) error {
	s := bufio.NewScanner(r)
	s.Buffer(make([]byte, 64<<10), maxRow)
	for line := 1; s.Scan(); line++ {
		raw := bytes.TrimSpace(s.Bytes())
		if len(raw) == 0 {
			continue
		}
		var row Record
		if !utf8.Valid(raw) || json.Unmarshal(raw, &row) != nil || row == nil {
			return fmt.Errorf("line %d: expected one UTF-8 JSON object", line)
		}
		key, e := recordKey(row[id])
		if e != nil {
			return fmt.Errorf("line %d: %w", line, e)
		}
		if e = visit(raw, key, row); e != nil {
			return fmt.Errorf("line %d: %w", line, e)
		}
	}
	return s.Err()
}

func chooseLargeParts(distribution []largeDistribution, fieldCount int) int {
	for slots := 1; slots <= len(distribution); slots *= 2 {
		step := len(distribution) / slots
		fits := true
		for base := 0; base < len(distribution); base += step {
			var rows, source uint64
			for _, bin := range distribution[base : base+step] {
				rows += bin.rows
				source += bin.bytes
			}
			// Conservative bounds on buffered source plus expanded sparse row
			// cells. A pathological bucket is refused, never grown in RAM.
			if rows > packRows || rows*uint64(fieldCount) > 16_000_000 || source > largeSourceBudget {
				fits = false
				break
			}
		}
		if fits {
			return slots
		}
	}
	return 0
}

func largeManifestBytes(m largeManifest) []byte {
	b := make([]byte, 0, largeHeader+len(m.name)+len(m.id)+8+len(m.parts)*largeSlot+sha256.Size)
	b = append(b, largeMagic...)
	b = largeLE.AppendUint32(b, uint32(len(m.parts)))
	b = largeLE.AppendUint32(b, uint32(len(m.name)+len(m.id)+8))
	b = largeLE.AppendUint64(b, m.rows)
	b = largeLE.AppendUint32(b, uint32(len(m.name)))
	b = append(b, m.name...)
	b = largeLE.AppendUint32(b, uint32(len(m.id)))
	b = append(b, m.id...)
	for _, p := range m.parts {
		b = largeLE.AppendUint64(b, p.offset)
		b = largeLE.AppendUint32(b, p.size)
		b = largeLE.AppendUint32(b, p.rows)
		b = append(b, p.root[:]...)
	}
	h := sha256.Sum256(b)
	return append(b, h[:]...)
}

func openLargeManifest(f *os.File) (largeManifest, int64, error) {
	var m largeManifest
	st, e := f.Stat()
	if e != nil {
		return m, 0, e
	}
	if !st.Mode().IsRegular() || st.Size() < largeHeader || st.Size() > largeSafeInteger {
		return m, 0, fmt.Errorf("expected regular large snapshot")
	}
	h := make([]byte, largeHeader)
	if _, e = f.ReadAt(h, 0); e != nil || string(h[:8]) != largeMagic {
		return m, 0, fmt.Errorf("invalid VINDBP5 header")
	}
	n, meta := int(largeLE.Uint32(h[8:])), int(largeLE.Uint32(h[12:]))
	m.rows = largeLE.Uint64(h[16:])
	if n < 1 || n > largeMaxPartitions || n&(n-1) != 0 || meta < 10 || meta > 2056 || m.rows > uint64(n)*packRows {
		return m, 0, fmt.Errorf("invalid large manifest bounds")
	}
	manifestSize := largeHeader + meta + n*largeSlot + sha256.Size
	if int64(manifestSize) > st.Size() {
		return m, 0, fmt.Errorf("truncated large manifest")
	}
	b := make([]byte, manifestSize)
	if _, e = f.ReadAt(b, 0); e != nil {
		return m, 0, e
	}
	if !bytes.Equal(b[:largeHeader], h) {
		return m, 0, fmt.Errorf("large manifest header changed")
	}
	rootAt := len(b) - sha256.Size
	hh := sha256.Sum256(b[:rootAt])
	if !bytes.Equal(hh[:], b[rootAt:]) {
		return m, 0, fmt.Errorf("large manifest checksum mismatch")
	}
	p := b[largeHeader : largeHeader+meta]
	nameLength := int(largeLE.Uint32(p))
	if nameLength < 1 || nameLength > len(p)-8 {
		return m, 0, fmt.Errorf("invalid manifest name")
	}
	m.name = string(p[4 : 4+nameLength])
	p = p[4+nameLength:]
	idLength := int(largeLE.Uint32(p))
	if idLength != len(p)-4 {
		return m, 0, fmt.Errorf("invalid manifest ID length")
	}
	m.id = string(p[4:])
	if !largeNameOK(m.name, m.id) {
		return m, 0, fmt.Errorf("invalid manifest schema")
	}
	offset, rows := uint64(manifestSize), uint64(0)
	m.parts = make([]largePart, n)
	for i := range m.parts {
		p = b[largeHeader+meta+i*largeSlot:]
		x := &m.parts[i]
		x.offset = largeLE.Uint64(p)
		x.size = largeLE.Uint32(p[8:])
		x.rows = largeLE.Uint32(p[12:])
		copy(x.root[:], p[16:largeSlot])
		if x.offset != offset || x.size > packLimit || x.rows > packRows || x.size != 0 && (x.rows == 0 || x.size < packJumpHeader+sha256.Size+8) ||
			x.size == 0 && (x.rows != 0 || x.root != [sha256.Size]byte{}) || uint64(x.size) > uint64(st.Size())-offset {
			return m, 0, fmt.Errorf("invalid large segment bounds")
		}
		offset += uint64(x.size)
		rows += uint64(x.rows)
	}
	if offset != uint64(st.Size()) || rows != m.rows {
		return m, 0, fmt.Errorf("large snapshot coverage mismatch")
	}
	return m, st.Size(), nil
}

func largeEmbeddedRoot(b []byte) ([]byte, error) {
	if len(b) < packJumpHeader+sha256.Size || string(b[:8]) != packJumpMagic {
		return nil, fmt.Errorf("large segment must be VINDBP4")
	}
	used := int(largeLE.Uint32(b[8:]))
	rootEnd := len(b) - used
	if used < 8 || rootEnd < packJumpHeader+sha256.Size {
		return nil, fmt.Errorf("invalid large segment body bounds")
	}
	return b[rootEnd-sha256.Size : rootEnd], nil
}

func verifyLarge(f *os.File) (largeManifest, int64, error) {
	m, size, e := openLargeManifest(f)
	if e != nil {
		return m, 0, e
	}
	for i, p := range m.parts {
		if p.size == 0 {
			continue
		}
		b := make([]byte, p.size)
		if _, e = f.ReadAt(b, int64(p.offset)); e != nil {
			return m, 0, e
		}
		root, e := largeEmbeddedRoot(b)
		if e != nil || !bytes.Equal(root, p.root[:]) {
			return m, 0, fmt.Errorf("large segment %d manifest mismatch", i)
		}
		verified := uint32(0)
		rows, e := walkPackedChecked(b, false, func(h uint32) error {
			if largeRoute(h, len(m.parts)) != i {
				return fmt.Errorf("ID routed outside segment")
			}
			verified++
			return nil
		})
		if e != nil {
			return m, 0, fmt.Errorf("large segment %d: %w", i, e)
		}
		if len(rows) != 1 || rows[0].Collection != m.name || rows[0].IDField != m.id || verified != p.rows {
			return m, 0, fmt.Errorf("invalid large segment schema or count")
		}
	}
	return m, size, nil
}

// Sinks reopen only while flushing a block, so descriptor use is independent
// of the eventual partition count and writes do not open a file per row.
func spoolLarge(src io.Reader, id, dir string, n int) ([]uint64, error) {
	const totalBuffer = 8 << 20
	block := min(64<<10, totalBuffer/n)
	sinks := make([][]byte, n)
	rows := make([]uint64, n)
	sizes := make([]uint64, n)
	flush := func(i int) error {
		if len(sinks[i]) == 0 {
			return nil
		}
		f, e := os.OpenFile(filepath.Join(dir, fmt.Sprint(i)), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		_, e = f.Write(sinks[i])
		c := f.Close()
		sinks[i] = sinks[i][:0]
		if e != nil {
			return e
		}
		return c
	}
	e := scanLargeRows(src, id, func(raw []byte, key string, _ Record) error {
		i := largeRoute(packedHash(key), n)
		rows[i]++
		sizes[i] += uint64(len(raw) + 1)
		if rows[i] > packRows || sizes[i] > largeSourceBudget {
			return fmt.Errorf("source changed or partition limit exceeded")
		}
		sinks[i] = append(sinks[i], raw...)
		sinks[i] = append(sinks[i], '\n')
		if len(sinks[i]) >= block {
			e := flush(i)
			if cap(sinks[i]) > block*3 {
				sinks[i] = nil
			}
			return e
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	for i := range sinks {
		if e = flush(i); e != nil {
			return nil, e
		}
	}
	return rows, nil
}

func compileLarge(source, destination, name, id string, out io.Writer) error {
	if !largeNameOK(name, id) {
		return fmt.Errorf("invalid collection name or ID field")
	}
	src, e := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return e
	}
	defer src.Close()
	if st, err := src.Stat(); err != nil || !st.Mode().IsRegular() {
		return fmt.Errorf("expected a regular NDJSON file")
	}
	sample := make([]largeDistribution, largeMaxPartitions)
	fields := make(map[string]bool)
	h := sha256.New()
	var count uint64
	e = scanLargeRows(io.TeeReader(src, h), id, func(raw []byte, key string, row Record) error {
		b := &sample[largeRoute(packedHash(key), len(sample))]
		b.rows++
		b.bytes += uint64(len(raw) + 1)
		count++
		if b.rows > packRows || b.bytes > largeSourceBudget {
			return fmt.Errorf("hash partition skew exceeds bounded build limits")
		}
		for k := range row {
			fields[k] = true
		}
		if len(fields) > packFields {
			return fmt.Errorf("too many snapshot fields")
		}
		return nil
	})
	if e != nil {
		return e
	}
	n := chooseLargeParts(sample, max(1, len(fields)))
	if n == 0 {
		return fmt.Errorf("no partitioning fits packed work limits")
	}
	m := largeManifest{name: name, id: id, rows: count, parts: make([]largePart, n)}
	if _, e = src.Seek(0, io.SeekStart); e != nil {
		return e
	}
	dir, e := os.MkdirTemp(filepath.Dir(destination), ".vindb-sort-*")
	if e != nil {
		return e
	}
	defer os.RemoveAll(dir)
	h2 := sha256.New()
	rows, e := spoolLarge(io.TeeReader(src, h2), id, dir, n)
	if e != nil {
		return e
	}
	if !bytes.Equal(h.Sum(nil), h2.Sum(nil)) {
		return fmt.Errorf("source changed during build")
	}
	var resultBytes int64
	e = publishNewFile(destination, func(f *os.File) error {
		pos := len(largeManifestBytes(m))
		if _, e := f.Seek(int64(pos), io.SeekStart); e != nil {
			return e
		}
		for i, c := range rows {
			m.parts[i].offset = uint64(pos)
			if c == 0 {
				continue
			}
			p := filepath.Join(dir, fmt.Sprint(i))
			s, e := os.Open(p)
			if e != nil {
				return e
			}
			input := Input{Collection: name, IDField: id, Records: make([]Record, 0, int(c))}
			e = scanLargeRows(s, id, func(_ []byte, _ string, row Record) error { input.Records = append(input.Records, row); return nil })
			cerr := s.Close()
			if e != nil {
				return e
			}
			if cerr != nil {
				return cerr
			}
			if len(input.Records) != int(c) {
				return fmt.Errorf("spool row count changed")
			}
			blob, e := encodePackedWithWrapper([]Input{input}, true, wrapJumpPaged)
			if e != nil {
				return fmt.Errorf("segment %d: %w", i, e)
			}
			root, e := largeEmbeddedRoot(blob)
			if e != nil {
				return e
			}
			x := &m.parts[i]
			x.size = uint32(len(blob))
			x.rows = uint32(c)
			copy(x.root[:], root)
			if _, e = f.Write(blob); e != nil {
				return e
			}
			pos += len(blob)
			if e = os.Remove(p); e != nil {
				return e
			}
		}
		if _, e = f.WriteAt(largeManifestBytes(m), 0); e != nil {
			return e
		}
		_, resultBytes, e = verifyLarge(f)
		return e
	})
	if e != nil {
		return e
	}
	return encodeLargeReport(out, m, resultBytes)
}

func encodeLargeReport(out io.Writer, m largeManifest, size int64) error {
	return json.NewEncoder(out).Encode(map[string]any{"collections": 1, "records": m.rows, "bytes": size, "segments": len(m.parts)})
}
func largePackedCommand(args []string, out io.Writer) error {
	if args[0] == "pack-large-jsonl" {
		if len(args) != 5 {
			return fmt.Errorf("usage: vindb pack-large-jsonl INPUT NEW_FILE COLLECTION ID_FIELD")
		}
		return compileLarge(args[1], args[2], args[3], args[4], out)
	}
	if len(args) != 2 {
		return fmt.Errorf("usage: vindb verify-large-packed FILE")
	}
	f, e := os.OpenFile(args[1], os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return e
	}
	defer f.Close()
	m, size, e := verifyLarge(f)
	if e != nil {
		return e
	}
	return encodeLargeReport(out, m, size)
}
