package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"syscall"
	"unicode/utf8"

	"github.com/VinDevsXYZ/vindb/engine/internal/orderedleaf"
)

// The source order is independent of the index order. A hash routes to one
// or more index pages, then the native reader compares the actual typed ID
// and touches a single column cell. Consecutive integer IDs need no routing
// pages. P1-P5 retain their original layouts and entry points.
const (
	patternMagic        = "VINDBL1\n"
	patternHeader       = 56
	patternManifestHead = 32
	patternDataSlot     = 48
	patternRouteSlot    = 52
	patternManifestMax  = 128 << 20
	patternPageMax      = (16 << 20) + 4*orderedleaf.MaxRows
	patternSourceTarget = 2 << 20
	patternRouteEntry   = 12
	patternRouteRows    = 4096
	patternMaxCollision = 256
	patternCachePages   = 64
	patternCacheBytes   = 32 << 20
	patternLiteral      = 0
	patternOrdered      = 1
	patternDense        = 1
)

type patternDataPage struct {
	start, offset uint64
	bytes         uint32
	rows          uint16
	kind          byte
	sum           [32]byte
}
type patternRoutePage struct {
	offset      uint64
	bytes       uint32
	first, last uint32
	sum         [32]byte
}
type patternManifest struct {
	name, id    string
	rows        uint64
	startID     int64
	dense       bool
	data        []patternDataPage
	routes      []patternRoutePage
	fileBytes   uint64
	routeBytes  uint64
	manifestLen int
}
type patternReport struct {
	Collections   int    `json:"collections"`
	Records       uint64 `json:"records"`
	Bytes         uint64 `json:"bytes"`
	Collection    string `json:"collection"`
	IDField       string `json:"idField"`
	Leaves        int    `json:"leaves"`
	PatternLeaves int    `json:"patternLeaves"`
	LiteralLeaves int    `json:"literalLeaves"`
	RoutePages    int    `json:"routePages"`
	RouteBytes    uint64 `json:"routeBytes"`
	ManifestBytes int    `json:"manifestBytes"`
	DenseIDs      bool   `json:"denseIDs"`
}

func (m patternManifest) report() patternReport {
	pat := 0
	for _, p := range m.data {
		if p.kind == patternOrdered {
			pat++
		}
	}
	return patternReport{
		1, m.rows, m.fileBytes, m.name, m.id, len(m.data), pat,
		len(m.data) - pat, len(m.routes), m.routeBytes,
		patternHeader + m.manifestLen, m.dense,
	}
}

func patternManifestBytes(m patternManifest) ([]byte, error) {
	n := int64(patternManifestHead+len(m.name)+len(m.id)) + int64(len(m.data))*patternDataSlot + int64(len(m.routes))*patternRouteSlot
	if n > patternManifestMax {
		return nil, fmt.Errorf("pattern directory exceeds metadata budget")
	}
	b := make([]byte, 0, n)
	b = largeLE.AppendUint64(b, m.rows)
	b = largeLE.AppendUint64(b, uint64(m.startID))
	flags := uint32(0)
	if m.dense {
		flags = patternDense
	}
	b = largeLE.AppendUint32(b, flags)
	b = largeLE.AppendUint32(b, uint32(len(m.data)))
	b = largeLE.AppendUint32(b, uint32(len(m.routes)))
	b = largeLE.AppendUint16(b, uint16(len(m.name)))
	b = largeLE.AppendUint16(b, uint16(len(m.id)))
	b = append(b, m.name...)
	b = append(b, m.id...)
	for _, p := range m.data {
		b = largeLE.AppendUint64(b, p.offset)
		b = largeLE.AppendUint32(b, p.bytes)
		b = largeLE.AppendUint16(b, p.rows)
		b = append(b, p.kind, 0)
		b = append(b, p.sum[:]...)
	}
	for _, p := range m.routes {
		b = largeLE.AppendUint64(b, p.offset)
		b = largeLE.AppendUint32(b, p.bytes)
		b = largeLE.AppendUint32(b, p.first)
		b = largeLE.AppendUint32(b, p.last)
		b = append(b, p.sum[:]...)
	}
	return b, nil
}

func readPatternManifest(f *os.File) (patternManifest, error) {
	var m patternManifest
	st, e := f.Stat()
	if e != nil {
		return m, e
	}
	if !st.Mode().IsRegular() || st.Size() < patternHeader+patternManifestHead || st.Size() > largeSafeInteger {
		return m, fmt.Errorf("expected regular pattern snapshot")
	}
	m.fileBytes = uint64(st.Size())
	h := make([]byte, patternHeader)
	if _, e = f.ReadAt(h, 0); e != nil {
		return m, e
	}
	start, size := largeLE.Uint64(h[8:]), largeLE.Uint64(h[16:])
	if string(h[:8]) != patternMagic || start < patternHeader || start > m.fileBytes ||
		size != m.fileBytes-start || size < patternManifestHead || size > patternManifestMax {
		return m, fmt.Errorf("invalid VINDBL1 pattern directory bounds")
	}
	b := make([]byte, int(size))
	if _, e = f.ReadAt(b, int64(start)); e != nil {
		return m, e
	}
	sum := sha256.Sum256(b)
	if !bytes.Equal(sum[:], h[24:]) {
		return m, fmt.Errorf("pattern directory checksum mismatch")
	}
	m.manifestLen = len(b)
	m.rows, m.startID = largeLE.Uint64(b), int64(largeLE.Uint64(b[8:]))
	flags := largeLE.Uint32(b[16:])
	n, nr := uint64(largeLE.Uint32(b[20:])), uint64(largeLE.Uint32(b[24:]))
	ln, li := int(largeLE.Uint16(b[28:])), int(largeLE.Uint16(b[30:]))
	m.dense = flags == patternDense
	metaEnd := patternManifestHead + ln + li
	if flags > patternDense || uint64(metaEnd)+n*patternDataSlot+nr*patternRouteSlot != size ||
		m.rows > n*orderedleaf.MaxRows || (m.rows == 0) != (n == 0) ||
		(m.dense && (nr != 0 || m.rows == 0 || m.startID < -largeSafeInteger ||
			m.startID > largeSafeInteger || m.rows-1 > uint64(largeSafeInteger-m.startID))) ||
		(!m.dense && (m.startID != 0 || (nr == 0) != (m.rows == 0))) {
		return m, fmt.Errorf("invalid pattern directory counts")
	}
	m.name, m.id = string(b[patternManifestHead:patternManifestHead+ln]), string(b[patternManifestHead+ln:metaEnd])
	if !largeNameOK(m.name, m.id) {
		return m, fmt.Errorf("invalid pattern schema")
	}
	b = b[metaEnd:]
	var next, seen uint64 = patternHeader, 0
	m.data = make([]patternDataPage, int(n))
	for i := range m.data {
		p := &m.data[i]
		p.start, p.offset, p.bytes = seen, largeLE.Uint64(b), largeLE.Uint32(b[8:])
		p.rows, p.kind = largeLE.Uint16(b[12:]), b[14]
		copy(p.sum[:], b[16:patternDataSlot])
		if p.offset != next || p.bytes < 4 || p.bytes > patternPageMax || uint64(p.bytes) > start-next ||
			p.rows == 0 || p.rows > orderedleaf.MaxRows || p.kind > patternOrdered || b[15] != 0 {
			return m, fmt.Errorf("invalid pattern data leaf bounds")
		}
		next += uint64(p.bytes)
		seen += uint64(p.rows)
		b = b[patternDataSlot:]
	}
	if seen != m.rows {
		return m, fmt.Errorf("pattern row count mismatch")
	}
	m.routes = make([]patternRoutePage, int(nr))
	var routeRows uint64
	for i := range m.routes {
		p := &m.routes[i]
		p.offset, p.bytes, p.first, p.last = largeLE.Uint64(b), largeLE.Uint32(b[8:]), largeLE.Uint32(b[12:]), largeLE.Uint32(b[16:])
		copy(p.sum[:], b[20:patternRouteSlot])
		if p.offset != next || p.bytes == 0 || p.bytes%patternRouteEntry != 0 || p.bytes > patternRouteRows*patternRouteEntry ||
			uint64(p.bytes) > start-next || p.first > p.last || i > 0 && m.routes[i-1].last > p.first {
			return m, fmt.Errorf("invalid pattern route page bounds")
		}
		next += uint64(p.bytes)
		m.routeBytes += uint64(p.bytes)
		routeRows += uint64(p.bytes / patternRouteEntry)
		b = b[patternRouteSlot:]
	}
	if next != start || !m.dense && routeRows != m.rows {
		return m, fmt.Errorf("pattern snapshot coverage mismatch")
	}
	return m, nil
}

func patternReadAt(f *os.File, at uint64, size uint32, want [32]byte) ([]byte, error) {
	b := make([]byte, size)
	if _, e := f.ReadAt(b, int64(at)); e != nil {
		return nil, e
	}
	if sha256.Sum256(b) != want {
		return nil, fmt.Errorf("pattern page checksum mismatch")
	}
	return b, nil
}

type patternOpened struct {
	literal []byte
	ordered *orderedleaf.Leaf
	n       int
}

func openPatternPage(f *os.File, p patternDataPage) (*patternOpened, error) {
	wire, err := patternReadAt(f, p.offset, p.bytes, p.sum)
	if err != nil {
		return nil, err
	}
	x := &patternOpened{n: int(p.rows)}
	if p.kind == patternOrdered {
		x.ordered, err = orderedleaf.Open(wire)
		if err != nil || x.ordered.Len() != x.n {
			return nil, fmt.Errorf("invalid ordered data leaf")
		}
		return x, nil
	}
	prev := 0
	if len(wire) <= x.n*4 {
		return nil, fmt.Errorf("truncated literal leaf")
	}
	for i := range x.n {
		end := int(largeLE.Uint32(wire[4*i:]))
		if end <= prev || end > len(wire)-x.n*4 || end-prev > maxRow {
			return nil, fmt.Errorf("invalid literal row offset")
		}
		prev = end
	}
	if prev != len(wire)-x.n*4 {
		return nil, fmt.Errorf("literal leaf row coverage mismatch")
	}
	x.literal = wire
	return x, nil
}
func (p *patternOpened) literalRow(i int) []byte {
	a := 0
	if i > 0 {
		a = int(largeLE.Uint32(p.literal[4*(i-1):]))
	}
	b := int(largeLE.Uint32(p.literal[4*i:]))
	return p.literal[p.n*4+a : p.n*4+b]
}
func (p *patternOpened) row(i int) (Record, error) {
	if p.ordered != nil {
		return p.ordered.RowAt(i), nil
	}
	raw := p.literalRow(i)
	var row Record
	if !utf8.Valid(raw) || json.Unmarshal(raw, &row) != nil || row == nil {
		return nil, fmt.Errorf("invalid literal row")
	}
	return row, nil
}
func (p *patternOpened) field(i int, k string) (json.RawMessage, error) {
	if p.ordered != nil {
		raw, _ := p.ordered.ValueAt(i, k)
		return raw, nil
	}
	row, e := p.row(i)
	return row[k], e
}

type patternNativeReader struct {
	file       *os.File
	m          patternManifest
	cache      map[int]*patternOpened
	recent     []int
	cacheBytes uint64
	indexCache map[int][]byte
	indexOrder []int
}

func newPatternNativeReader(f *os.File) (*patternNativeReader, error) {
	m, e := readPatternManifest(f)
	if e != nil {
		return nil, e
	}
	return &patternNativeReader{file: f, m: m, cache: make(map[int]*patternOpened), indexCache: make(map[int][]byte)}, nil
}
func (r *patternNativeReader) at(o uint64) (*patternOpened, int, error) {
	if o >= r.m.rows {
		return nil, 0, fmt.Errorf("pattern row address out of bounds")
	}
	i := sort.Search(len(r.m.data), func(i int) bool {
		p := r.m.data[i]
		return p.start+uint64(p.rows) > o
	})
	p := r.m.data[i]
	leaf := r.cache[i]
	if leaf == nil {
		var e error
		leaf, e = openPatternPage(r.file, p)
		if e != nil {
			return nil, 0, fmt.Errorf("data leaf %d: %w", i, e)
		}
		for len(r.recent) >= patternCachePages || len(r.recent) > 0 && r.cacheBytes+uint64(p.bytes) > patternCacheBytes {
			low := r.recent[0]
			r.cacheBytes -= uint64(r.m.data[low].bytes)
			delete(r.cache, low)
			r.recent = r.recent[1:]
		}
		r.cacheBytes += uint64(p.bytes)
		r.cache[i] = leaf
		r.recent = append(r.recent, i)
	} else {
		for j, x := range r.recent {
			if x == i {
				copy(r.recent[j:], r.recent[j+1:])
				r.recent[len(r.recent)-1] = i
				break
			}
		}
	}
	return leaf, int(o - p.start), nil
}

func routePatternKey(key string) uint32 {
	// Exactly the same avalanche as the existing typed-ID P5 router, without
	// discarding the low bits. IDs in each collision run are compared exactly.
	h := packedHash(key)
	h ^= h >> 16
	h *= 0x7feb352d
	h ^= h >> 15
	h *= 0x846ca68b
	return h ^ h>>16
}
func readPatternIndex(f *os.File, p patternRoutePage, total uint64) ([]byte, error) {
	b, e := patternReadAt(f, p.offset, p.bytes, p.sum)
	if e != nil {
		return nil, e
	}
	var prevH uint32
	var prevO uint64
	for i := 0; i < len(b); i += patternRouteEntry {
		h, o := largeLE.Uint32(b[i:]), largeLE.Uint64(b[i+4:])
		if o >= total || i > 0 && (h < prevH || h == prevH && o <= prevO) {
			return nil, fmt.Errorf("invalid pattern route entry")
		}
		prevH, prevO = h, o
	}
	if largeLE.Uint32(b) != p.first || prevH != p.last {
		return nil, fmt.Errorf("invalid pattern route fences")
	}
	return b, nil
}
func (r *patternNativeReader) route(i int) ([]byte, error) {
	b := r.indexCache[i]
	if b == nil {
		var e error
		b, e = readPatternIndex(r.file, r.m.routes[i], r.m.rows)
		if e != nil {
			return nil, e
		}
		if len(r.indexOrder) == 8 {
			delete(r.indexCache, r.indexOrder[0])
			r.indexOrder = r.indexOrder[1:]
		}
		r.indexCache[i] = b
		r.indexOrder = append(r.indexOrder, i)
	}
	return b, nil
}

type patternReply struct {
	Found   bool            `json:"found"`
	Present *bool           `json:"present,omitempty"`
	Record  Record          `json:"record,omitempty"`
	Value   json.RawMessage `json:"value,omitempty"`
}

func (r *patternNativeReader) keyAt(p *patternOpened, i int) (string, error) {
	raw, e := p.field(i, r.m.id)
	if e != nil {
		return "", e
	}
	return recordKey(raw)
}

func (r *patternNativeReader) locate(key string) (*patternOpened, int, error) {
	if r.m.dense {
		if key[0] != 'i' {
			return nil, 0, nil
		}
		n, err := strconv.ParseInt(key[2:], 10, 64)
		if err != nil || n < r.m.startID || uint64(n-r.m.startID) >= r.m.rows {
			return nil, 0, nil
		}
		p, i, err := r.at(uint64(n - r.m.startID))
		if err == nil {
			got, e := r.keyAt(p, i)
			if e != nil || got != key {
				return nil, 0, fmt.Errorf("pattern dense route mismatch")
			}
		}
		return p, i, err
	}
	h := routePatternKey(key)
	start := sort.Search(len(r.m.routes), func(i int) bool { return r.m.routes[i].last >= h })
	candidates := 0
	for j := start; j < len(r.m.routes) && r.m.routes[j].first <= h; j++ {
		b, err := r.route(j)
		if err != nil {
			return nil, 0, fmt.Errorf("route page %d: %w", j, err)
		}
		n := len(b) / patternRouteEntry
		k := sort.Search(n, func(i int) bool { return largeLE.Uint32(b[i*patternRouteEntry:]) >= h })
		for k < n {
			e := b[k*patternRouteEntry:]
			if largeLE.Uint32(e) != h {
				break
			}
			candidates++
			if candidates > patternMaxCollision {
				return nil, 0, fmt.Errorf("pattern hash collision budget")
			}
			p, i, err := r.at(largeLE.Uint64(e[4:]))
			if err != nil {
				return nil, 0, err
			}
			got, err := r.keyAt(p, i)
			if err != nil || routePatternKey(got) != h {
				return nil, 0, fmt.Errorf("pattern hash route mismatch")
			}
			if got == key {
				return p, i, nil
			}
			k++
		}
	}
	return nil, 0, nil
}
func (r *patternNativeReader) get(id json.RawMessage, field *string) (patternReply, error) {
	var reply patternReply
	id = bytes.Trim(id, " \t\r\n")
	if len(id) == 0 || len(id) >= maxRow || !utf8.Valid(id) || !validPatternSurrogates(id) || !json.Valid(id) {
		return reply, fmt.Errorf("invalid JSON ID")
	}
	key, e := recordKey(id)
	if e != nil {
		return reply, e
	}
	p, i, e := r.locate(key)
	if e != nil || p == nil {
		return reply, e
	}
	reply.Found = true
	if field == nil {
		reply.Record, e = p.row(i)
	} else {
		reply.Value, e = p.field(i, *field)
		present := len(reply.Value) != 0
		reply.Present = &present
	}
	return reply, e
}

// verify proves that each data-derived (typed hash, ordinal) occurs in
// the on-disk routes with an exact streaming comparison of sorted spills.
// Only actual full-hash collisions need random data reads to check exact
// ID uniqueness; well-distributed rows are decoded in order, once.
func (r *patternNativeReader) verify(digest hash.Hash, visit func([]byte) error, scratch string) error {
	var spool *patternSpool
	if len(r.m.routes) != 0 {
		dir, e := os.MkdirTemp(scratch, ".vindb-verify-routes-*")
		if e != nil {
			return e
		}
		defer os.RemoveAll(dir)
		spool = &patternSpool{dir: dir}
	}
	for j, p := range r.m.data {
		leaf, e := openPatternPage(r.file, p)
		if e != nil {
			return fmt.Errorf("data leaf %d: %w", j, e)
		}
		for i := 0; i < leaf.n; i++ {
			var row Record
			if digest == nil && leaf.ordered == nil {
				row, e = parsePatternSourceRow(leaf.literalRow(i))
			} else {
				row, e = leaf.row(i)
			}
			if e != nil {
				return e
			}
			key, e := recordKey(row[r.m.id])
			if e != nil {
				return e
			}
			ord := p.start + uint64(i)
			if r.m.dense && key != patternDenseKey(r.m.startID+int64(ord)) {
				return fmt.Errorf("pattern dense order mismatch")
			}
			if spool != nil {
				if e = spool.add(key, ord); e != nil {
					return e
				}
			}
			b, e := json.Marshal(row)
			if e != nil || len(b) >= maxRow {
				return fmt.Errorf("invalid reconstructed row")
			}
			// A compile supplies an independently computed digest of already
			// validated source rows. Standalone verification also checks nested
			// value budgets and surrogate escapes without relying on that digest.
			if digest == nil && leaf.ordered != nil {
				if _, e = parsePatternSourceRow(b); e != nil {
					return fmt.Errorf("stored row: %w", e)
				}
			}
			if digest != nil || visit != nil {
				b = append(b, '\n')
				if digest != nil {
					_, _ = digest.Write(b)
				}
				if visit != nil {
					if e = visit(b); e != nil {
						return e
					}
				}
			}
		}
	}
	if spool == nil {
		return nil
	}
	var prevH uint32
	var prevO uint64
	first := true
	keys := make(map[string]struct{})
	var stored []byte
	page := 0
	checkCollisions := func(b []byte) error {
		for i := 0; i < len(b); i += patternRouteEntry {
			h, o := largeLE.Uint32(b[i:]), largeLE.Uint64(b[i+4:])
			if first || h != prevH {
				clear(keys)
			} else {
				add := func(ordinal uint64) error {
					if len(keys) == patternMaxCollision {
						return fmt.Errorf("pattern hash collision budget")
					}
					leaf, pos, e := r.at(ordinal)
					if e != nil {
						return e
					}
					key, e := r.keyAt(leaf, pos)
					if e != nil || routePatternKey(key) != h {
						return fmt.Errorf("pattern row identity mismatch")
					}
					if _, seen := keys[key]; seen {
						return fmt.Errorf("duplicate typed ID")
					}
					keys[key] = struct{}{}
					return nil
				}
				if len(keys) == 0 {
					if e := add(prevO); e != nil {
						return e
					}
				}
				if e := add(o); e != nil {
					return e
				}
			}
			prevH, prevO, first = h, o, false
		}
		return nil
	}
	e := spool.writeRoutes(func(expected []byte) error {
		for len(expected) > 0 {
			if len(stored) == 0 {
				if page >= len(r.m.routes) {
					return fmt.Errorf("missing pattern route entries")
				}
				var e error
				stored, e = readPatternIndex(r.file, r.m.routes[page], r.m.rows)
				if e != nil {
					return fmt.Errorf("route page %d: %w", page, e)
				}
				page++
			}
			n := min(len(expected), len(stored))
			if !bytes.Equal(expected[:n], stored[:n]) {
				return fmt.Errorf("pattern row route mismatch")
			}
			if e := checkCollisions(expected[:n]); e != nil {
				return e
			}
			expected, stored = expected[n:], stored[n:]
		}
		return nil
	})
	if e != nil {
		return e
	}
	if len(stored) != 0 || page != len(r.m.routes) {
		return fmt.Errorf("extra pattern route entries")
	}
	return nil
}

func patternDenseKey(n int64) string { return "i:" + strconv.FormatInt(n, 10) }

func openPatternFile(path string) (*os.File, error) {
	f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return nil, e
	}
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("expected a regular file")
	}
	return f, nil
}

func rejectPatternDestination(path string) error {
	if _, e := os.Lstat(path); e == nil {
		return fmt.Errorf("destination already exists: %w", os.ErrExist)
	} else if !os.IsNotExist(e) {
		return e
	}
	return nil
}

func exportPatternFile(r *patternNativeReader, path string) error {
	if e := rejectPatternDestination(path); e != nil {
		return e
	}
	return publishNewFile(path, func(f *os.File) error {
		w := bufio.NewWriterSize(f, 128<<10)
		if e := r.verify(nil, func(b []byte) error { _, e := w.Write(b); return e }, filepath.Dir(path)); e != nil {
			return e
		}
		return w.Flush()
	})
}

func encodePatternReport(out io.Writer, m patternManifest) error {
	return json.NewEncoder(out).Encode(m.report())
}
