package main

// VINDBP1 is the compiled, immutable representation of an editable VDON
// catalog. It has no JSON envelopes, persisted JSON values or JSON indexes.
// VINDBP2 shares its typed cells, but adds independently verifiable pages
// and replaces the length word in each index entry with a row uvarint.
// Fixed-width lengths, counts, hashes and offsets are uint32 little-endian.
import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"sort"
	"strconv"
	"syscall"
	"unicode/utf8"
)

const (
	packMagic      = "VINDBP1\n"
	packPagedMagic = "VINDBP2\n"
	packPage       = 8192
	packBlock      = 256
	packPagedEntry = 8
	packLimit      = 256 << 20
	packRows       = 1_000_000
	packFields     = 1024
	packDepth      = 48
	packEntry      = 12
)
const (
	pMissing byte = iota
	pNull
	pFalse
	pTrue
	pUint
	pDecimal
	pString
	pArray
	pObject
	pRef
)

type packBuffer []byte

func (b *packBuffer) u32(n int)     { *b = binary.LittleEndian.AppendUint32(*b, uint32(n)) }
func (b *packBuffer) text(s string) { b.u32(len(s)); *b = append(*b, s...) }
func (b *packBuffer) tag(t byte)    { *b = append(*b, t) }

func packedHash(key string) uint32 {
	h := uint32(2166136261)
	for i := 0; i < len(key); i++ {
		h = (h ^ uint32(key[i])) * 16777619
	}
	return h
}
func packedNumber(s string) bool {
	if !number.MatchString(s) {
		return false
	}
	f, e := strconv.ParseFloat(s, 64)
	return e == nil && !math.IsInf(f, 0) && (math.Trunc(f) != f || math.Abs(f) <= 9007199254740991)
}
func (b *packBuffer) value(v any, depth int) error {
	if depth > packDepth {
		return fmt.Errorf("packed value exceeds depth limit")
	}
	switch x := v.(type) {
	case nil:
		b.tag(pNull)
	case bool:
		if x {
			b.tag(pTrue)
		} else {
			b.tag(pFalse)
		}
	case string:
		b.tag(pString)
		b.text(x)
	case json.Number:
		if n, e := strconv.ParseUint(x.String(), 10, 32); e == nil {
			b.tag(pUint)
			b.u32(int(n))
		} else {
			if !packedNumber(x.String()) {
				return fmt.Errorf("number outside supported range; quote large integers")
			}
			b.tag(pDecimal)
			b.text(x.String())
		}
	case []any:
		if len(x) > packRows {
			return fmt.Errorf("packed array exceeds count limit")
		}
		b.tag(pArray)
		b.u32(len(x))
		for _, item := range x {
			if e := b.value(item, depth+1); e != nil {
				return e
			}
		}
	case map[string]any:
		if len(x) > packFields {
			return fmt.Errorf("packed object exceeds field limit")
		}
		b.tag(pObject)
		b.u32(len(x))
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			b.text(k)
			if e := b.value(x[k], depth+1); e != nil {
				return e
			}
		}
	default:
		return fmt.Errorf("unsupported packed value")
	}
	if len(*b) > maxRow {
		return fmt.Errorf("packed value too large")
	}
	return nil
}

// rawValue avoids allocating a decoder and generic Go value for common
// scalar fields. Only unequivocally plain scalars take this path; escaped
// strings and nested values still use the exact same typed encoder.
func (b *packBuffer) rawValue(data []byte) error {
	switch {
	case len(data) == 4 && string(data) == "null":
		b.tag(pNull)
		return nil
	case len(data) == 4 && string(data) == "true":
		b.tag(pTrue)
		return nil
	case len(data) == 5 && string(data) == "false":
		b.tag(pFalse)
		return nil
	case len(data) >= 2 && data[0] == '"' && data[len(data)-1] == '"':
		var plain = true
		for _, c := range data[1 : len(data)-1] {
			if c == '\\' || c == '"' || c < 0x20 || c >= 0x80 {
				plain = false
				break
			}
		}
		if plain {
			if len(data)+3 > maxRow {
				return fmt.Errorf("packed value too large")
			}
			b.tag(pString)
			b.u32(len(data) - 2)
			*b = append(*b, data[1:len(data)-1]...)
			return nil
		}
	case len(data) > 0 && len(data) <= 10 && (len(data) == 1 || data[0] != '0'):
		var n uint64
		var digit = true
		for _, ch := range data {
			if ch < '0' || ch > '9' {
				digit = false
				break
			}
			n = n*10 + uint64(ch-'0')
		}
		if digit && n <= math.MaxUint32 {
			b.tag(pUint)
			b.u32(int(n))
			return nil
		}
	}
	var v any
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return err
	}
	return b.value(v, 0)
}

type packCell struct{ start, size uint32 }
type packedIndexEntry struct {
	hash                   uint32
	offset, length, prefix int
}
type packTable struct {
	name   string
	fields []string
	cells  []packCell
	data   packBuffer
	hashes []uint32
}

func encodePacked(all []Input) ([]byte, error) {
	return encodePackedVersion(all, false)
}

func encodePackedPaged(all []Input) ([]byte, error) {
	return encodePackedVersion(all, true)
}

func encodePackedVersion(all []Input, paged bool) ([]byte, error) {
	return encodePackedWithWrapper(all, paged, wrapPaged)
}

func encodePackedWithWrapper(all []Input, paged bool, wrap func([]byte, []uint32) ([]byte, error)) ([]byte, error) {
	if len(all) < 1 || len(all) > 128 {
		return nil, fmt.Errorf("expected 1 to 128 packed collections")
	}
	counts := map[string]int{}
	tables := make([]packTable, 0, len(all))
	names := map[string]bool{}
	total, rowsTotal := 0, 0
	for _, x := range all {
		if !ident.MatchString(x.Collection) || names[x.Collection] || x.IDField == "" {
			return nil, fmt.Errorf("invalid or duplicate collection or key field")
		}
		names[x.Collection] = true
		rowsTotal += len(x.Records)
		if rowsTotal > packRows {
			return nil, fmt.Errorf("too many packed records")
		}
		fields := []string{x.IDField}
		seen := map[string]bool{x.IDField: true}
		for _, r := range x.Records {
			for k := range r {
				if !seen[k] {
					seen[k] = true
					fields = append(fields, k)
				}
			}
		}
		if len(fields) > packFields || int64(len(fields))*int64(len(x.Records)) > 16_000_000 {
			return nil, fmt.Errorf("packed table exceeds field or cell limit")
		}
		sort.Strings(fields[1:])
		t := packTable{
			name: x.Collection, fields: fields,
			cells:  make([]packCell, 0, len(fields)*len(x.Records)),
			hashes: make([]uint32, 0, len(x.Records)),
		}
		ids := make(map[string]bool, len(x.Records))
		for _, r := range x.Records {
			key, e := recordKey(r[x.IDField])
			if e != nil {
				return nil, e
			}
			if ids[key] {
				return nil, fmt.Errorf("duplicate record ID")
			}
			ids[key] = true
			t.hashes = append(t.hashes, packedHash(key))
			size := 0
			for col, field := range fields {
				data, ok := r[field]
				if !ok {
					t.cells = append(t.cells, packCell{})
					size++
					continue
				}
				var value packBuffer
				pos := len(t.data)
				// Borrow spare capacity, without exposing the earlier encoded data
				// to the scalar encoder's per-cell size limit.
				value = t.data[pos:pos]
				if e = value.rawValue(data); e != nil {
					return nil, e
				}
				// If append moved the cell, extend the arena separately.
				t.data = append(t.data, value...)
				t.cells = append(t.cells, packCell{uint32(pos), uint32(len(value))})
				size += len(value)
				if col > 0 && len(value) > 5 && len(value) <= 1024 {
					counts[string(value)]++
				}
			}
			if size > maxRow {
				return nil, fmt.Errorf("packed row exceeds 16 MiB")
			}
			total += size
			if total > packLimit {
				return nil, fmt.Errorf("expanded catalog exceeds 256 MiB")
			}
		}
		tables = append(tables, t)
	}
	// Five bytes per reference, four for the dictionary entry length. Only
	// share if it wins, even including the one stored copy.
	values := []string{}
	for value, n := range counts {
		if n > 1 && n*(len(value)-5) > len(value)+4 {
			values = append(values, value)
		}
	}
	if len(values) > packRows {
		return nil, fmt.Errorf("too many packed dictionary entries")
	}
	sort.Strings(values)
	var b packBuffer
	var fences []uint32
	width := packEntry
	if paged {
		width = packPagedEntry
	} else {
		b = packBuffer(packMagic)
	}
	b.u32(len(tables))
	b.u32(len(values))
	refs := map[string]packBuffer{}
	for i, v := range values {
		refs[v] = binary.LittleEndian.AppendUint32(packBuffer{pRef}, uint32(i))
		b.text(v)
	}
	for _, t := range tables {
		b.text(t.name)
		b.u32(len(t.fields))
		for _, key := range t.fields {
			b.text(key)
		}
		nRows := len(t.hashes)
		b.u32(nRows)
		lengthAt := len(b)
		b.u32(0)
		indexAt := len(b)
		b = append(b, make([]byte, nRows*width)...)
		start := len(b)
		entries := make([]packedIndexEntry, nRows)
		row := make([]packBuffer, len(t.fields))
		for i, h := range t.hashes {
			offset, size := len(b), 0
			for col, c := range t.cells[i*len(row) : (i+1)*len(row)] {
				if c.size == 0 {
					row[col] = nil
					size++
					continue
				}
				v := t.data[c.start : c.start+c.size]
				if col > 0 && c.size > 5 && c.size <= 1024 {
					if ref, ok := refs[string(v)]; ok {
						v = ref
					}
				}
				row[col] = v
				size += len(v)
			}
			if paged {
				b = binary.AppendUvarint(b, uint64(size))
			}
			for _, cell := range row {
				if cell == nil {
					b.tag(pMissing)
				} else {
					b = append(b, cell...)
				}
			}
			entries[i] = packedIndexEntry{hash: h, offset: offset - start, length: size}
			if len(b) > packLimit-sha256.Size {
				return nil, fmt.Errorf("packed snapshot exceeds 256 MiB")
			}
		}
		binary.LittleEndian.PutUint32(b[lengthAt:], uint32(len(b)-start))
		sort.Slice(entries, func(i, j int) bool {
			a, c := entries[i], entries[j]
			return a.hash < c.hash || (a.hash == c.hash && a.offset < c.offset)
		})
		for i, r := range entries {
			entry := b[indexAt+i*width:]
			binary.LittleEndian.PutUint32(entry, r.hash)
			binary.LittleEndian.PutUint32(entry[4:], uint32(r.offset))
			if !paged {
				binary.LittleEndian.PutUint32(entry[8:], uint32(r.length))
			} else if (i+1)%packBlock == 0 || i+1 == len(entries) {
				fences = append(fences, r.hash)
			}
		}
	}
	if paged {
		return wrap(b, fences)
	}
	if len(b) > packLimit-sha256.Size {
		return nil, fmt.Errorf("packed snapshot exceeds 256 MiB")
	}
	h := sha256.Sum256(b)
	return append(b, h[:]...), nil
}

// The manifest pins every page hash and each sorted index block's maximum
// fingerprint. The root hash detects damage; it is not a signature.
func wrapPaged(body []byte, fences []uint32) ([]byte, error) {
	pages := (len(body) + packPage - 1) / packPage
	size := 16 + pages*sha256.Size + len(fences)*4 + sha256.Size + len(body)
	if size > packLimit {
		return nil, fmt.Errorf("paged snapshot exceeds 256 MiB")
	}
	result := make(packBuffer, 0, size)
	result = append(result, packPagedMagic...)
	result.u32(len(body))
	result.u32(len(fences))
	for from := 0; from < len(body); from += packPage {
		hash := sha256.Sum256(body[from:min(from+packPage, len(body))])
		result = append(result, hash[:]...)
	}
	for _, fence := range fences {
		result = binary.LittleEndian.AppendUint32(result, fence)
	}
	root := sha256.Sum256(result)
	result = append(result, root[:]...)
	return append(result, body...), nil
}

func unwrapPaged(data []byte) (body, fences []byte, err error) {
	// Bound unverified counts before calculating offsets or slicing.
	if len(data) < 16 || len(data) > packLimit || string(data[:8]) != packPagedMagic {
		return nil, nil, fmt.Errorf("invalid VINDBP2 header")
	}
	size, n := int(binary.LittleEndian.Uint32(data[8:])), int(binary.LittleEndian.Uint32(data[12:]))
	if size < 8 || size > packLimit || n < 0 || n > (packRows+packBlock-1)/packBlock+128 {
		return nil, nil, fmt.Errorf("invalid packed manifest counts")
	}
	pages := (size + packPage - 1) / packPage
	end := 16 + pages*sha256.Size + 4*n
	if len(data) != end+sha256.Size+size {
		return nil, nil, fmt.Errorf("invalid packed manifest size")
	}
	root := sha256.Sum256(data[:end])
	if !bytes.Equal(data[end:end+sha256.Size], root[:]) {
		return nil, nil, fmt.Errorf("packed manifest checksum mismatch")
	}
	body = data[end+sha256.Size:]
	for page := 0; page < pages; page++ {
		from := page * packPage
		hash := sha256.Sum256(body[from:min(from+packPage, size)])
		start := 16 + page*sha256.Size
		if !bytes.Equal(data[start:start+sha256.Size], hash[:]) {
			return nil, nil, fmt.Errorf("packed page %d checksum mismatch", page)
		}
	}
	return body, data[16+pages*sha256.Size : end], nil
}

// Unpacking validates the complete logical layout, including untouched rows.
// Length checks precede slicing and all counts are bounded.
type packedCursor struct{ rest []byte }

func (r *packedCursor) take(n int) ([]byte, error) {
	if n < 0 || n > len(r.rest) {
		return nil, fmt.Errorf("truncated packed data")
	}
	b := r.rest[:n]
	r.rest = r.rest[n:]
	return b, nil
}
func (r *packedCursor) n(max int) (int, error) {
	b, e := r.take(4)
	if e != nil {
		return 0, e
	}
	n := int(binary.LittleEndian.Uint32(b))
	if n < 0 || n > max {
		return 0, fmt.Errorf("invalid packed count or length")
	}
	return n, nil
}
func (r *packedCursor) text() (string, error) {
	n, e := r.n(maxRow)
	if e != nil {
		return "", e
	}
	b, e := r.take(n)
	if e != nil || !utf8.Valid(b) {
		return "", fmt.Errorf("invalid packed text")
	}
	return string(b), nil
}
func (r *packedCursor) value(depth int, dict []json.RawMessage) (json.RawMessage, error) {
	if depth > packDepth {
		return nil, fmt.Errorf("packed depth limit")
	}
	t, e := r.take(1)
	if e != nil {
		return nil, e
	}
	switch t[0] {
	case pMissing:
		if depth == 0 && dict != nil {
			return nil, nil
		}
	case pNull:
		return json.RawMessage("null"), nil
	case pFalse:
		return json.RawMessage("false"), nil
	case pTrue:
		return json.RawMessage("true"), nil
	case pUint:
		b, e := r.take(4)
		if e != nil {
			return nil, e
		}
		return strconv.AppendUint(nil, uint64(binary.LittleEndian.Uint32(b)), 10), nil
	case pDecimal:
		s, e := r.text()
		if e != nil || !packedNumber(s) {
			return nil, fmt.Errorf("invalid packed number")
		}
		return json.RawMessage(s), nil
	case pString:
		s, e := r.text()
		if e != nil {
			return nil, e
		}
		return json.Marshal(s)
	case pArray:
		n, e := r.n(packRows)
		if e != nil || n > len(r.rest) {
			return nil, fmt.Errorf("invalid packed array")
		}
		a := make([]json.RawMessage, n)
		for i := range a {
			a[i], e = r.value(depth+1, nil)
			if e != nil {
				return nil, e
			}
		}
		return json.Marshal(a)
	case pObject:
		n, e := r.n(packFields)
		if e != nil {
			return nil, e
		}
		m := map[string]json.RawMessage{}
		for i := 0; i < n; i++ {
			k, e := r.text()
			if e != nil {
				return nil, e
			}
			if _, ok := m[k]; ok {
				return nil, fmt.Errorf("duplicate packed object key")
			}
			m[k], e = r.value(depth+1, nil)
			if e != nil {
				return nil, e
			}
		}
		return json.Marshal(m)
	case pRef:
		if depth == 0 && dict != nil {
			n, e := r.n(len(dict) - 1)
			if e != nil {
				return nil, e
			}
			return dict[n], nil
		}
	}
	return nil, fmt.Errorf("unsupported packed value tag")
}

// measureValue validates one staged cell without allocating a JSON copy
// for common scalars. Complex values still use the original full decoder.
func (r *packedCursor) measureValue(dict []json.RawMessage) (int, error) {
	if len(r.rest) == 0 {
		return 0, fmt.Errorf("missing packed value tag")
	}
	tag := r.rest[0]
	switch tag {
	case pMissing:
		r.rest = r.rest[1:]
		return 0, nil
	case pNull, pTrue, pFalse:
		r.rest = r.rest[1:]
		if tag == pFalse {
			return 5, nil
		}
		return 4, nil
	case pUint:
		r.rest = r.rest[1:]
		b, err := r.take(4)
		if err != nil {
			return 0, err
		}
		v := binary.LittleEndian.Uint32(b)
		n := 1
		for v >= 10 {
			n++
			v /= 10
		}
		return n, nil
	case pRef:
		r.rest = r.rest[1:]
		n, err := r.n(len(dict) - 1)
		if err != nil {
			return 0, err
		}
		return len(dict[n]), nil
	case pString:
		r.rest = r.rest[1:]
		n, err := r.n(maxRow)
		if err != nil {
			return 0, err
		}
		b, err := r.take(n)
		if err != nil || !utf8.Valid(b) {
			return 0, fmt.Errorf("invalid packed text")
		}
		// Count the bytes produced by encoding/json's string escapes.
		size := n + 2
		for i, c := range b {
			switch {
			case c == '"' || c == '\\' || c == '\b' || c == '\f' || c == '\n' || c == '\r' || c == '\t':
				size++
			case c < 0x20 || c == '<' || c == '>' || c == '&':
				size += 5
			case c == 0xe2 && i+2 < len(b) && b[i+1] == 0x80 && (b[i+2] == 0xa8 || b[i+2] == 0xa9):
				size += 3
			}
		}
		return size, nil
	default:
		decoded, err := r.value(0, dict)
		return len(decoded), err
	}
}

func decodePacked(data []byte) ([]Input, error) {
	return walkPacked(data, true)
}

// walkPacked checks exactly the same index coverage, cells and key hashes
// when used on a staged file, but need not retain its reconstructed records.
func walkPacked(data []byte, collect bool) ([]Input, error) {
	return walkPackedChecked(data, collect, nil)
}

// verifyCheck may inspect the validated typed-ID fingerprint without
// reconstructing whole records for metadata-only verification.
func walkPackedChecked(data []byte, collect bool, verifyCheck func(uint32) error) ([]Input, error) {
	var body, fences []byte
	compressed := len(data) >= 8 && string(data[:8]) == packCompressedMagic
	indexed := len(data) >= 8 && string(data[:8]) == packJumpMagic
	paged := compressed || indexed || (len(data) >= 8 && string(data[:8]) == packPagedMagic)
	width := packEntry
	if paged {
		var err error
		if compressed {
			body, fences, err = unwrapCompressedPaged(data)
		} else if indexed {
			body, fences, err = unwrapJumpPaged(data)
		} else {
			body, fences, err = unwrapPaged(data)
		}
		if err != nil {
			return nil, err
		}
		width = packPagedEntry
	} else {
		if len(data) < 16+sha256.Size || len(data) > packLimit || string(data[:8]) != packMagic {
			return nil, fmt.Errorf("invalid VINDBP1/P2/P3/P4 snapshot")
		}
		signed := data[:len(data)-sha256.Size]
		sum := sha256.Sum256(signed)
		if !bytes.Equal(data[len(signed):], sum[:]) {
			return nil, fmt.Errorf("packed snapshot checksum mismatch")
		}
		body = signed[8:]
	}
	cur := packedCursor{body}
	nc, e := cur.n(128)
	if e != nil || nc < 1 {
		return nil, fmt.Errorf("invalid packed collections")
	}
	nd, e := cur.n(packRows)
	if e != nil || nd > len(cur.rest)/5 {
		return nil, fmt.Errorf("invalid packed dictionary count")
	}
	dict := make([]json.RawMessage, nd)
	for i := range dict {
		n, e := cur.n(1024)
		if e != nil {
			return nil, e
		}
		raw, e := cur.take(n)
		if e != nil {
			return nil, e
		}
		c := packedCursor{raw}
		dict[i], e = c.value(0, nil)
		if e != nil || len(c.rest) != 0 {
			return nil, fmt.Errorf("invalid packed dictionary entry")
		}
	}
	names := map[string]bool{}
	all := make([]Input, nc)
	rowsTotal, expanded := 0, 0
	for i := range all {
		name, e := cur.text()
		if e != nil || !ident.MatchString(name) || names[name] {
			return nil, fmt.Errorf("invalid packed collection name")
		}
		names[name] = true
		nf, e := cur.n(packFields)
		if e != nil || nf == 0 {
			return nil, fmt.Errorf("invalid packed field count")
		}
		fields := make([]string, nf)
		seen := map[string]bool{}
		for j := range fields {
			field, e := cur.text()
			if e != nil || seen[field] || j == 0 && field == "" {
				return nil, fmt.Errorf("duplicate or invalid packed field")
			}
			seen[field] = true
			fields[j] = field
		}
		n, e := cur.n(packRows - rowsTotal)
		if e != nil || n*nf > 16_000_000 {
			return nil, fmt.Errorf("packed row or cell limit")
		}
		rowsTotal += n
		size, e := cur.n(packLimit)
		if e != nil {
			return nil, e
		}
		index, e := cur.take(n * width)
		if e != nil {
			return nil, e
		}
		rows, e := cur.take(size)
		if e != nil {
			return nil, e
		}
		entries := make([]packedIndexEntry, n)
		for j := 0; j < n; j++ {
			b := index[j*width:]
			v := packedIndexEntry{hash: binary.LittleEndian.Uint32(b), offset: int(binary.LittleEndian.Uint32(b[4:]))}
			if paged {
				if v.offset < 0 || v.offset >= len(rows) {
					return nil, fmt.Errorf("invalid packed row address")
				}
				length, prefix := binary.Uvarint(rows[v.offset:])
				if prefix < 1 || prefix > 4 || length < 1 || length > maxRow || (prefix > 1 && rows[v.offset+prefix-1] == 0) {
					return nil, fmt.Errorf("invalid packed row length")
				}
				v.length, v.prefix = int(length), prefix
				if (j+1)%packBlock == 0 || j+1 == n {
					if len(fences) < 4 || binary.LittleEndian.Uint32(fences) != v.hash {
						return nil, fmt.Errorf("invalid packed index boundary")
					}
					fences = fences[4:]
				}
			} else {
				v.length = int(binary.LittleEndian.Uint32(b[8:]))
			}
			if v.length < 1 || v.length > maxRow || v.offset < 0 || v.offset > len(rows)-v.length-v.prefix {
				return nil, fmt.Errorf("invalid packed row address")
			}
			if j > 0 && (v.hash < entries[j-1].hash || (v.hash == entries[j-1].hash && v.offset <= entries[j-1].offset)) {
				return nil, fmt.Errorf("invalid packed index order")
			}
			entries[j] = v
		}
		sort.Slice(entries, func(a, b int) bool { return entries[a].offset < entries[b].offset })
		var items []Record
		if collect {
			items = make([]Record, n)
		}
		ids := make(map[string]bool, n)
		offset := 0
		for j, v := range entries {
			if v.offset != offset {
				return nil, fmt.Errorf("packed row gap or overlap")
			}
			offset += v.prefix
			row := packedCursor{rows[offset : offset+v.length]}
			offset += v.length
			var item Record
			if collect {
				item = make(Record, len(fields))
			}
			var id json.RawMessage
			for col, field := range fields {
				var bytes int
				if collect || col == 0 {
					raw, err := row.value(0, dict)
					if err != nil {
						return nil, err
					}
					bytes = len(raw)
					if collect && raw != nil {
						item[field] = raw
					}
					if col == 0 {
						id = raw
					}
				} else {
					var err error
					bytes, err = row.measureValue(dict)
					if err != nil {
						return nil, err
					}
				}
				expanded += bytes
				if expanded > packLimit*2 {
					return nil, fmt.Errorf("packed expansion limit")
				}
			}
			if len(row.rest) != 0 {
				return nil, fmt.Errorf("unused row bytes")
			}
			key, e := recordKey(id)
			if e != nil || ids[key] || packedHash(key) != v.hash {
				return nil, fmt.Errorf("invalid or duplicate packed ID")
			}
			ids[key] = true
			if verifyCheck != nil {
				if e = verifyCheck(v.hash); e != nil {
					return nil, e
				}
			}
			if collect {
				items[j] = item
			}
		}
		if offset != len(rows) {
			return nil, fmt.Errorf("unindexed packed row bytes")
		}
		all[i] = Input{Collection: name, IDField: fields[0], Records: items}
	}
	if len(cur.rest) != 0 || len(fences) != 0 {
		return nil, fmt.Errorf("trailing packed bytes")
	}
	return all, nil
}

func packedCommand(args []string, out io.Writer) error {
	if (args[0] == "verify-packed" && len(args) != 2) || (args[0] != "verify-packed" && len(args) != 3) {
		return fmt.Errorf("usage: vindb pack|pack-paged|pack-json-paged|pack-indexed|pack-json-indexed|compress-paged|expand-paged|unpack INPUT NEW_FILE, or verify-packed FILE")
	}
	src, e := os.OpenFile(args[1], os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return e
	}
	defer src.Close()
	st, e := src.Stat()
	if e != nil {
		return e
	}
	if !st.Mode().IsRegular() || st.Size() > packLimit {
		return fmt.Errorf("expected a regular file at most 256 MiB")
	}
	data, e := io.ReadAll(io.LimitReader(src, packLimit+1))
	if e != nil {
		return e
	}
	if len(data) > packLimit || int64(len(data)) != st.Size() {
		return fmt.Errorf("source changed or too large")
	}
	if args[0] == "pack" || args[0] == "pack-paged" || args[0] == "pack-json-paged" || args[0] == "pack-indexed" || args[0] == "pack-json-indexed" || args[0] == "compress-paged" || args[0] == "expand-paged" {
		var encoded []byte
		if args[0] == "compress-paged" {
			encoded, e = compressPaged(data)
		} else if args[0] == "expand-paged" {
			encoded, e = decompressPaged(data)
		} else {
			var catalog []Input
			if args[0] == "pack-json-paged" || args[0] == "pack-json-indexed" {
				if !utf8.Valid(data) {
					return fmt.Errorf("invalid UTF-8")
				}
				e = json.Unmarshal(data, &catalog)
				if e == nil {
					for _, collection := range catalog {
						if collection.Records == nil {
							return fmt.Errorf("expected a records array in every JSON collection")
						}
					}
				}
			} else {
				catalog, e = readCatalog(bytes.NewReader(data))
			}
			if e != nil {
				return e
			}
			if e != nil {
				return e
			}
			if args[0] == "pack-indexed" || args[0] == "pack-json-indexed" {
				encoded, e = encodePackedWithWrapper(catalog, true, wrapJumpPaged)
			} else {
				encoded, e = encodePackedVersion(catalog, args[0] != "pack")
			}
		}
		if e != nil {
			return e
		}
		return publishNewFile(args[2], func(f *os.File) error {
			if _, e := f.Write(encoded); e != nil {
				return e
			}
			staged := make([]byte, len(encoded))
			if _, e := f.ReadAt(staged, 0); e != nil {
				return e
			}
			if !bytes.Equal(staged, encoded) {
				return fmt.Errorf("staged snapshot changed")
			}
			_, e := walkPacked(staged, false)
			return e
		})
	}
	catalog, e := decodePacked(data)
	if e != nil {
		return e
	}
	if args[0] == "unpack" {
		return publishNewFile(args[2], func(f *os.File) error { return writeCatalog(f, catalog) })
	}
	rows := 0
	for _, c := range catalog {
		rows += len(c.Records)
	}
	return json.NewEncoder(out).Encode(map[string]any{"collections": len(catalog), "records": rows, "bytes": len(data)})
}
