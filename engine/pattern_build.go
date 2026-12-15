package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"unicode/utf8"

	"github.com/VinDevsXYZ/vindb/engine/internal/orderedleaf"
)

// Reject duplicate names even when the spelling differs, e.g. "x" and
// "\u0078". Keep RawMessage tokens for decimal and signed-zero fidelity.
func parsePatternSourceRow(raw []byte) (Record, error) {
	return parsePatternJSONObject(raw, true)
}

func parsePatternJSONObject(raw []byte, checkNested bool) (Record, error) {
	if !utf8.Valid(raw) || !validPatternSurrogates(raw) {
		return nil, fmt.Errorf("invalid UTF-8 or unpaired JSON surrogate")
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	start, e := d.Token()
	if e != nil || start != json.Delim('{') {
		return nil, fmt.Errorf("expected one JSON object")
	}
	row := make(Record)
	for d.More() {
		t, e := d.Token()
		k, ok := t.(string)
		if e != nil || !ok || len(row) >= packFields {
			return nil, fmt.Errorf("invalid object key or field limit")
		}
		if _, exists := row[k]; exists {
			return nil, fmt.Errorf("duplicate JSON name")
		}
		var value json.RawMessage
		if e = d.Decode(&value); e != nil {
			return nil, e
		}
		if len(value) == 0 {
			return nil, fmt.Errorf("missing JSON value")
		}
		if checkNested && (value[0] == '{' || value[0] == '[') {
			c := json.NewDecoder(bytes.NewReader(value))
			c.UseNumber()
			if e = checkPatternJSON(c, 1); e != nil {
				return nil, e
			}
		}
		row[k] = value
	}
	if t, err := d.Token(); err != nil || t != json.Delim('}') {
		return nil, fmt.Errorf("invalid JSON object end")
	}
	if t, err := d.Token(); t != nil || err != io.EOF {
		return nil, fmt.Errorf("expected one JSON object per line")
	}
	return row, nil
}

// encoding/json replaces lone UTF-16 surrogate escapes by default. A
// snapshot rejects these rather than aliasing or changing an ID or field.
func validPatternSurrogates(b []byte) bool {
	for i := 0; i+1 < len(b); i++ {
		if b[i] != '\\' {
			continue
		}
		i++
		if b[i] != 'u' {
			continue
		}
		if i+4 >= len(b) {
			return false
		}
		v, e := strconv.ParseUint(string(b[i+1:i+5]), 16, 16)
		if e != nil {
			return false
		}
		i += 4
		if v >= 0xdc00 && v <= 0xdfff {
			return false
		}
		if v >= 0xd800 && v <= 0xdbff {
			if i+6 >= len(b) || b[i+1] != '\\' || b[i+2] != 'u' {
				return false
			}
			w, e := strconv.ParseUint(string(b[i+3:i+7]), 16, 16)
			if e != nil || w < 0xdc00 || w > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}

func checkPatternJSON(d *json.Decoder, depth int) error {
	if depth > packDepth {
		return fmt.Errorf("JSON exceeds snapshot nesting limit")
	}
	t, e := d.Token()
	if e != nil {
		return e
	}
	switch t {
	case json.Delim('{'):
		names := make(map[string]struct{})
		for d.More() {
			k, e := d.Token()
			name, ok := k.(string)
			if e != nil || !ok || len(names) >= packFields {
				return fmt.Errorf("invalid nested field count")
			}
			if _, exists := names[name]; exists {
				return fmt.Errorf("duplicate JSON name")
			}
			names[name] = struct{}{}
			if e = checkPatternJSON(d, depth+1); e != nil {
				return e
			}
		}
		if t, err := d.Token(); t != json.Delim('}') || err != nil {
			return fmt.Errorf("invalid nested object end")
		}
	case json.Delim('['):
		for i := 0; d.More(); i++ {
			if i >= packRows {
				return fmt.Errorf("array exceeds snapshot value limit")
			}
			if e = checkPatternJSON(d, depth+1); e != nil {
				return e
			}
		}
		if t, err := d.Token(); t != json.Delim(']') || err != nil {
			return fmt.Errorf("invalid nested array end")
		}
	}
	return nil
}

type patternBuildRow struct {
	doc     Record
	literal []byte
}

func patternLeaf(rows []patternBuildRow) ([]byte, byte) {
	size := 4 * len(rows)
	for _, row := range rows {
		size += len(row.literal)
	}
	// Compare the complete physical leaf, including offset and leaf metadata.
	// Use source ordinals as the internal leaf IDs; the outer router verifies
	// the real typed ID in its own column, with no duplicate directory.
	input := make([]orderedleaf.Row, len(rows))
	for i, row := range rows {
		input[i] = orderedleaf.Row{ID: orderedleaf.Integer(int64(i)), Fields: row.doc}
	}
	if b, e := orderedleaf.Encode(input); e == nil && len(b) < size {
		return b, patternOrdered
	}
	b := make([]byte, 4*len(rows), size)
	for i, row := range rows {
		b = append(b, row.literal...)
		largeLE.PutUint32(b[4*i:], uint32(len(b)-len(rows)*4))
	}
	return b, patternLiteral
}

type patternSpool struct {
	dir     string
	buffers [256][]byte
}

func (s *patternSpool) path(i int) string {
	return filepath.Join(s.dir, strconv.Itoa(i))
}
func (s *patternSpool) flush(i int) error {
	b := s.buffers[i]
	if len(b) == 0 {
		return nil
	}
	f, e := os.OpenFile(s.path(i), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
	if e != nil {
		return e
	}
	_, e = f.Write(b)
	closeE := f.Close()
	s.buffers[i] = b[:0]
	if e != nil {
		return e
	}
	return closeE
}
func (s *patternSpool) add(key string, o uint64) error {
	h := routePatternKey(key)
	i := int(h >> 24)
	b := largeLE.AppendUint32(s.buffers[i], h)
	b = largeLE.AppendUint64(b, o)
	s.buffers[i] = b
	if len(b) >= 24<<10 {
		return s.flush(i)
	}
	return nil
}
func (s *patternSpool) writeRoutes(writeRoute func([]byte) error) error {
	const page = patternRouteEntry * patternRouteRows
	pending := make([]byte, 0, page)
	consume := func(b []byte) error {
		for len(b) > 0 {
			n := min(len(b), page-len(pending))
			pending = append(pending, b[:n]...)
			b = b[n:]
			if len(pending) == page {
				if e := writeRoute(pending); e != nil {
					return e
				}
				pending = pending[:0]
			}
		}
		return nil
	}
	for i := range s.buffers {
		if e := s.flush(i); e != nil {
			return e
		}
		if e := readPatternSpool(s.path(i), 23, consume); e != nil {
			return e
		}
	}
	if len(pending) > 0 {
		return writeRoute(pending)
	}
	return nil
}

// Sorting is bounded independently of total rows. Oversized buckets split
// on further hash bits; all output slices have globally monotone fences.
func readPatternSpool(path string, bit int, writeRoute func([]byte) error) error {
	const sortBudget = patternRouteEntry * (1 << 18)
	st, e := os.Stat(path)
	if os.IsNotExist(e) {
		return nil
	}
	if e != nil {
		return e
	}
	n := st.Size()
	if n < 0 || n%patternRouteEntry != 0 {
		return fmt.Errorf("invalid pattern index spill")
	}
	if n <= sortBudget {
		b, e := os.ReadFile(path)
		if e != nil {
			return e
		}
		entries := make([][patternRouteEntry]byte, len(b)/patternRouteEntry)
		for i := range entries {
			copy(entries[i][:], b[i*patternRouteEntry:])
		}
		slices.SortFunc(entries, func(a, b [patternRouteEntry]byte) int {
			ah, bh := largeLE.Uint32(a[:]), largeLE.Uint32(b[:])
			if ah < bh {
				return -1
			}
			if ah > bh {
				return 1
			}
			ao, bo := largeLE.Uint64(a[4:]), largeLE.Uint64(b[4:])
			if ao < bo {
				return -1
			}
			if ao > bo {
				return 1
			}
			return 0
		})
		for i := range entries {
			copy(b[i*patternRouteEntry:], entries[i][:])
		}
		for at := 0; at < len(b); {
			end := min(at+patternRouteEntry*patternRouteRows, len(b))
			if e = writeRoute(b[at:end]); e != nil {
				return e
			}
			at = end
		}
		return os.Remove(path)
	}
	if bit < 0 {
		return fmt.Errorf("pattern hash collision budget")
	}
	// Subdirectories avoid confusing a split child with another first-byte
	// bucket (e.g. bucket "10" vs. bucket "1"+"0").
	split, e := os.MkdirTemp(filepath.Dir(path), ".split-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(split)
	left, right := filepath.Join(split, "0"), filepath.Join(split, "1")
	if e = splitPatternSpool(path, bit, left, right); e != nil {
		return e
	}
	if e = os.Remove(path); e != nil {
		return e
	}
	if e = readPatternSpool(left, bit-1, writeRoute); e != nil {
		return e
	}
	return readPatternSpool(right, bit-1, writeRoute)
}
func splitPatternSpool(path string, bit int, left, right string) error {
	src, e := os.Open(path)
	if e != nil {
		return e
	}
	defer src.Close()
	a, e := os.OpenFile(left, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	defer a.Close()
	b, e := os.OpenFile(right, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	defer b.Close()
	r := bufio.NewReaderSize(src, 64<<10)
	w := [2]*bufio.Writer{bufio.NewWriterSize(a, 64<<10), bufio.NewWriterSize(b, 64<<10)}
	var entry [patternRouteEntry]byte
	for {
		_, e = io.ReadFull(r, entry[:])
		if e == io.EOF {
			break
		}
		if e != nil {
			return e
		}
		idx := (largeLE.Uint32(entry[:]) >> bit) & 1
		if _, e = w[idx].Write(entry[:]); e != nil {
			return e
		}
	}
	if e = w[0].Flush(); e != nil {
		return e
	}
	if e = w[1].Flush(); e != nil {
		return e
	}
	if e = a.Close(); e != nil {
		return e
	}
	return b.Close()
}

func compilePattern(source, destination, name, id string, out io.Writer) error {
	if !largeNameOK(name, id) {
		return fmt.Errorf("invalid collection or ID field")
	}
	if e := rejectPatternDestination(destination); e != nil {
		return e
	}
	src, e := openPatternFile(source)
	if e != nil {
		return e
	}
	defer src.Close()
	tmp, e := os.MkdirTemp(filepath.Dir(destination), ".vindb-pattern-*")
	if e != nil {
		return e
	}
	defer os.RemoveAll(tmp)
	var report patternManifest
	e = publishNewFile(destination, func(f *os.File) error {
		m := patternManifest{name: name, id: id, dense: true}
		offset := uint64(patternHeader)
		if _, e := f.Seek(int64(offset), io.SeekStart); e != nil {
			return e
		}
		spool := patternSpool{dir: tmp}
		rows := make([]patternBuildRow, 0, orderedleaf.MaxRows)
		canonical, original := sha256.New(), sha256.New()
		sourceBytes := 0
		flush := func() error {
			if len(rows) == 0 {
				return nil
			}
			wire, kind := patternLeaf(rows)
			if len(wire) > patternPageMax || int64(len(m.data)+1)*patternDataSlot > patternManifestMax {
				return fmt.Errorf("pattern leaf or directory budget")
			}
			m.data = append(m.data, patternDataPage{offset: offset, bytes: uint32(len(wire)), rows: uint16(len(rows)), kind: kind, sum: sha256.Sum256(wire)})
			if _, e := f.Write(wire); e != nil {
				return e
			}
			offset += uint64(len(wire))
			clear(rows)
			rows, sourceBytes = rows[:0], 0
			return nil
		}
		scanner := bufio.NewScanner(io.TeeReader(src, original))
		scanner.Buffer(make([]byte, 64<<10), maxRow)
		for line := 1; scanner.Scan(); line++ {
			raw := bytes.TrimSpace(scanner.Bytes())
			if len(raw) == 0 {
				continue
			}
			doc, e := parsePatternSourceRow(raw)
			if e != nil {
				return fmt.Errorf("line %d: %w", line, e)
			}
			key, e := recordKey(doc[id])
			if e != nil {
				return fmt.Errorf("line %d: %w", line, e)
			}
			row, e := json.Marshal(doc)
			if e != nil || len(row) >= maxRow {
				return fmt.Errorf("line %d: normalized row exceeds snapshot budget", line)
			}
			if m.dense {
				if m.rows == 0 && key[0] == 'i' {
					m.startID, _ = strconv.ParseInt(key[2:], 10, 64)
				}
				if key != patternDenseKey(m.startID+int64(m.rows)) {
					for o := uint64(0); o < m.rows; o++ {
						if e = spool.add(patternDenseKey(m.startID+int64(o)), o); e != nil {
							return e
						}
					}
					m.startID, m.dense = 0, false
				}
			}
			if !m.dense {
				if e = spool.add(key, m.rows); e != nil {
					return e
				}
			}
			charge := max(len(raw), len(row))
			if len(rows) == orderedleaf.MaxRows || len(rows) > 0 && sourceBytes+charge > patternSourceTarget {
				if e = flush(); e != nil {
					return e
				}
			}
			rows = append(rows, patternBuildRow{doc, row})
			sourceBytes += charge
			_, _ = canonical.Write(row)
			_, _ = canonical.Write([]byte{'\n'})
			m.rows++
		}
		if e := scanner.Err(); e != nil {
			return e
		}
		if e := flush(); e != nil {
			return e
		}
		if m.rows == 0 {
			m.dense = false
		}
		if !m.dense {
			if e := spool.writeRoutes(func(b []byte) error {
				if int64(len(m.data))*patternDataSlot+int64(len(m.routes)+1)*patternRouteSlot > patternManifestMax {
					return fmt.Errorf("pattern directory budget")
				}
				p := patternRoutePage{offset: offset, bytes: uint32(len(b)), first: largeLE.Uint32(b), last: largeLE.Uint32(b[len(b)-patternRouteEntry:]), sum: sha256.Sum256(b)}
				if _, e := f.Write(b); e != nil {
					return e
				}
				m.routes = append(m.routes, p)
				offset += uint64(len(b))
				return nil
			}); e != nil {
				return e
			}
		}
		body, e := patternManifestBytes(m)
		if e != nil {
			return e
		}
		// Seek already points just past the final page.
		if _, e = f.Write(body); e != nil {
			return e
		}
		h := largeLE.AppendUint64([]byte(patternMagic), offset)
		h = largeLE.AppendUint64(h, uint64(len(body)))
		sum := sha256.Sum256(body)
		h = append(h, sum[:]...)
		if _, e = f.WriteAt(h, 0); e != nil {
			return e
		}
		read, e := newPatternNativeReader(f)
		if e != nil {
			return e
		}
		roundtrip := sha256.New()
		if e = read.verify(roundtrip, nil, tmp); e != nil {
			return e
		}
		if !bytes.Equal(canonical.Sum(nil), roundtrip.Sum(nil)) {
			return fmt.Errorf("pattern snapshot round-trip mismatch")
		}
		if _, e = src.Seek(0, io.SeekStart); e != nil {
			return e
		}
		check := sha256.New()
		if _, e = io.Copy(check, src); e != nil {
			return e
		}
		if !bytes.Equal(original.Sum(nil), check.Sum(nil)) {
			return fmt.Errorf("source changed during build")
		}
		report = read.m
		return nil
	})
	if e != nil {
		return e
	}
	return encodePatternReport(out, report)
}

// Verify the VDON frame sequence and its declared schema before the decoded
// NDJSON is handed to the ordinary, independently verified snapshot builder.
func compilePatternStream(source, destination, name, id string, out io.Writer) error {
	if !largeNameOK(name, id) {
		return fmt.Errorf("invalid collection or ID field")
	}
	if e := rejectPatternDestination(destination); e != nil {
		return e
	}
	f, e := openPatternFile(source)
	if e != nil {
		return e
	}
	defer f.Close()
	staged, e := os.CreateTemp(filepath.Dir(destination), ".vindb-vdon-pattern-*")
	if e != nil {
		return e
	}
	defer os.Remove(staged.Name())
	defer staged.Close()
	if e = decodeVDONStreamSchema(f, staged, name, id); e != nil {
		return e
	}
	if e = staged.Close(); e != nil {
		return e
	}
	return compilePattern(staged.Name(), destination, name, id, out)
}
