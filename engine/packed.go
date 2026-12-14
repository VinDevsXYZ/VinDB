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

type packedIndexEntry struct {
	hash                   uint32
	offset, length, prefix int
}
type packTable struct {
	name   string
	fields []string
	rows   [][]packBuffer
	keys   []string
}

func encodePacked(all []Input) ([]byte, error) {
	return encodePackedVersion(all, false)
}

func encodePackedPaged(all []Input) ([]byte, error) {
	return encodePackedVersion(all, true)
}

func encodePackedVersion(all []Input, paged bool) ([]byte, error) {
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
		t := packTable{name: x.Collection, fields: fields}
		ids := map[string]bool{}
		for _, r := range x.Records {
			key, e := recordKey(r[x.IDField])
			if e != nil {
				return nil, e
			}
			if ids[key] {
				return nil, fmt.Errorf("duplicate record ID")
			}
			ids[key] = true
			t.keys = append(t.keys, key)
			cells := make([]packBuffer, len(fields))
			size := 0
			for col, field := range fields {
				data, ok := r[field]
				if !ok {
					size++
					continue
				}
				var v any
				dec := json.NewDecoder(bytes.NewReader(data))
				dec.UseNumber()
				if e = dec.Decode(&v); e != nil {
					return nil, e
				}
				if e = cells[col].value(v, 0); e != nil {
					return nil, e
				}
				cell := cells[col]
				size += len(cell)
				if col > 0 && len(cell) > 5 && len(cell) <= 1024 {
					counts[string(cell)]++
				}
			}
			if size > maxRow {
				return nil, fmt.Errorf("packed row exceeds 16 MiB")
			}
			total += size
			if total > packLimit {
				return nil, fmt.Errorf("expanded catalog exceeds 256 MiB")
			}
			t.rows = append(t.rows, cells)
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
		b.u32(len(t.rows))
		lengthAt := len(b)
		b.u32(0)
		indexAt := len(b)
		b = append(b, make([]byte, len(t.rows)*width)...)
		start := len(b)
		entries := make([]packedIndexEntry, len(t.rows))
		for i, cells := range t.rows {
			offset := len(b)
			size := 0
			for col, c := range cells {
				if c == nil {
					cells[col] = packBuffer{pMissing}
				} else if col > 0 && len(c) > 5 && len(c) <= 1024 {
					if ref, ok := refs[string(c)]; ok {
						cells[col] = ref
					}
				}
				size += len(cells[col])
			}
			if paged {
				b = binary.AppendUvarint(b, uint64(size))
			}
			for _, cell := range cells {
				b = append(b, cell...)
			}
			entries[i] = packedIndexEntry{hash: packedHash(t.keys[i]), offset: offset - start, length: size}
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
		return wrapPaged(b, fences)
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

func decodePacked(data []byte) ([]Input, error) {
	var body, fences []byte
	compressed := len(data) >= 8 && string(data[:8]) == packCompressedMagic
	paged := compressed || (len(data) >= 8 && string(data[:8]) == packPagedMagic)
	width := packEntry
	if paged {
		var err error
		if compressed {
			body, fences, err = unwrapCompressedPaged(data)
		} else {
			body, fences, err = unwrapPaged(data)
		}
		if err != nil {
			return nil, err
		}
		width = packPagedEntry
	} else {
		if len(data) < 16+sha256.Size || len(data) > packLimit || string(data[:8]) != packMagic {
			return nil, fmt.Errorf("invalid VINDBP1, VINDBP2 or VINDBP3 snapshot")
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
		items := make([]Record, n)
		ids := map[string]bool{}
		offset := 0
		for j, v := range entries {
			if v.offset != offset {
				return nil, fmt.Errorf("packed row gap or overlap")
			}
			offset += v.prefix
			row := packedCursor{rows[offset : offset+v.length]}
			offset += v.length
			item := Record{}
			for _, field := range fields {
				data, e := row.value(0, dict)
				if e != nil {
					return nil, e
				}
				if data != nil {
					item[field] = data
					expanded += len(data)
				}
				if expanded > packLimit*2 {
					return nil, fmt.Errorf("packed expansion limit")
				}
			}
			if len(row.rest) != 0 {
				return nil, fmt.Errorf("unused row bytes")
			}
			key, e := recordKey(item[fields[0]])
			if e != nil || ids[key] || packedHash(key) != v.hash {
				return nil, fmt.Errorf("invalid or duplicate packed ID")
			}
			ids[key] = true
			items[j] = item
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
		return fmt.Errorf("usage: vindb pack|pack-paged|compress-paged|expand-paged|unpack INPUT NEW_FILE, or verify-packed FILE")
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
	if args[0] == "pack" || args[0] == "pack-paged" || args[0] == "compress-paged" || args[0] == "expand-paged" {
		var encoded []byte
		if args[0] == "compress-paged" {
			encoded, e = compressPaged(data)
		} else if args[0] == "expand-paged" {
			encoded, e = decompressPaged(data)
		} else {
			catalog, parseErr := readCatalog(bytes.NewReader(data))
			if parseErr != nil {
				return parseErr
			}
			encoded, e = encodePackedVersion(catalog, args[0] == "pack-paged")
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
			_, e := decodePacked(staged)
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
