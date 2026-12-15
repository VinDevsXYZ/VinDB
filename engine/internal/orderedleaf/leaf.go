// Package orderedleaf experiments with direct field reads in a source-ordered
// leaf used by the opt-in pattern snapshot. Older packed formats are unchanged.
package orderedleaf

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"unicode/utf8"

	"github.com/VinDevsXYZ/vindb/engine/internal/formulablock"
)

const (
	MaxRows   = formulablock.MaxRows
	maxFields = 64
	maxName   = 256
	maxCell   = 1 << 20
	maxWire   = 8 << 20
	safe      = 1<<53 - 1
	magic     = "ORDERX1\n"
	dense     = 1
	indexed   = 2
)

// An ID must be constructed with Integer or Text. Invalid IDs never match.
type ID struct{ key string }

func Integer(n int64) ID {
	if n < -safe || n > safe {
		return ID{}
	}
	var b [9]byte
	b[0] = 'i'
	binary.BigEndian.PutUint64(b[1:], uint64(n)^(1<<63))
	return ID{string(b[:])}
}

func Text(s string) ID {
	if !validName(s) {
		return ID{}
	}
	return ID{"s" + s}
}

func validName(s string) bool { return len(s) > 0 && len(s) <= maxName && utf8.ValidString(s) }

func (id ID) integer() (int64, bool) {
	if len(id.key) != 9 || id.key[0] != 'i' {
		return 0, false
	}
	n := int64(binary.BigEndian.Uint64([]byte(id.key[1:])) ^ (1 << 63))
	return n, n >= -safe && n <= safe
}

type Row struct {
	ID     ID
	Fields map[string]json.RawMessage // An absent field is different from the token null.
}

var (
	le         = binary.LittleEndian
	errInvalid = errors.New("invalid experimental ordered leaf")
)

type Leaf struct {
	rows       int
	start      int64
	ids        table // nil ends for dense consecutive integer IDs
	columns    map[string]column
	indexBytes int
}

// IndexBytes includes the index tag and its length, not the common leaf header.
func (l *Leaf) IndexBytes() int { return l.indexBytes }

// Ordinal maps an exact typed ID to the original row position; only the
// directory is sorted. The payload keeps the order where patterns exist.
func (l *Leaf) Ordinal(id ID) (int, bool) {
	if l.ids.ends == nil {
		n, ok := id.integer()
		if !ok || n < l.start || n-l.start >= int64(l.rows) {
			return 0, false
		}
		return int(n - l.start), true
	}
	i := sort.Search(l.rows, func(i int) bool {
		entry, _ := l.ids.at(i)
		return string(entry[2:]) >= id.key
	})
	if i == l.rows {
		return 0, false
	}
	entry, _ := l.ids.at(i)
	if string(entry[2:]) != id.key {
		return 0, false
	}
	return int(le.Uint16(entry)), true
}

// Lookup returns a private copy of just the requested field. Missing fields
// and IDs return false; callers can distinguish those via Ordinal.
func (l *Leaf) Lookup(id ID, field string) (json.RawMessage, bool) {
	i, ok := l.Ordinal(id)
	if !ok {
		return nil, false
	}
	return l.ValueAt(i, field)
}

func (l *Leaf) Len() int { return l.rows }

// ValueAt decodes one cell after the snapshot routes an ID to an ordinal.
func (l *Leaf) ValueAt(i int, field string) (json.RawMessage, bool) {
	if i < 0 || i >= l.rows {
		return nil, false
	}
	col, ok := l.columns[field]
	if !ok {
		return nil, false
	}
	raw := col.cell(i)
	return raw, len(raw) != 0
}

func (l *Leaf) RowAt(i int) map[string]json.RawMessage {
	if i < 0 || i >= l.rows {
		return nil
	}
	row := make(map[string]json.RawMessage, len(l.columns))
	for name, col := range l.columns {
		if raw := col.cell(i); len(raw) != 0 {
			row[name] = raw
		}
	}
	return row
}

func index(rows []Row) (byte, []byte, error) {
	base, linear := rows[0].ID.integer()
	order := make([]int, len(rows))
	for i, r := range rows {
		if r.ID.key == "" {
			return 0, nil, errInvalid
		}
		n, ok := r.ID.integer()
		linear = linear && ok && base+int64(i) == n
		order[i] = i
	}
	if linear {
		return dense, le.AppendUint64(nil, uint64(base)), nil
	}
	sort.Slice(order, func(i, j int) bool { return rows[order[i]].ID.key < rows[order[j]].ID.key })
	buf := make([]byte, len(rows)*4)
	for i, k := range order {
		if i > 0 && rows[order[i-1]].ID == rows[k].ID {
			return 0, nil, errors.New("duplicate typed ID")
		}
		buf = le.AppendUint16(buf, uint16(k))
		buf = append(buf, rows[k].ID.key...)
		le.PutUint32(buf[4*i:], uint32(len(buf)-4*len(rows)))
	}
	return indexed, buf, nil
}

// EncodeBaseline uses the same ID directory, offsets and non-formula integer
// packing as Encode, without discovering text or numeric relationships.
func EncodeBaseline(rows []Row) ([]byte, error) { return encode(rows, false) }
func Encode(rows []Row) ([]byte, error)         { return encode(rows, true) }

func encode(rows []Row, patterns bool) ([]byte, error) {
	if len(rows) < 1 || len(rows) > MaxRows {
		return nil, errInvalid
	}
	mode, ids, err := index(rows)
	if err != nil {
		return nil, err
	}
	fields := make(map[string]struct{})
	total := 0
	for _, row := range rows {
		for k, v := range row.Fields {
			total += len(v)
			if !validName(k) || len(v) > maxCell || total > maxWire || !utf8.Valid(v) || !json.Valid(v) {
				return nil, errInvalid
			}
			fields[k] = struct{}{}
			if len(fields) > maxFields {
				return nil, errInvalid
			}
		}
	}
	var names []string
	for k := range fields {
		names = append(names, k)
	}
	sort.Strings(names)
	buf := le.AppendUint16([]byte(magic), uint16(len(rows)))
	buf = le.AppendUint16(buf, uint16(len(names)))
	buf = append(buf, mode)
	buf = le.AppendUint32(buf, uint32(len(ids)))
	buf = append(buf, ids...)
	cells := make([]json.RawMessage, len(rows))
	for _, k := range names {
		for i, row := range rows {
			cells[i] = row.Fields[k]
		}
		tag, payload := encodeColumn(cells, patterns)
		buf = le.AppendUint16(buf, uint16(len(k)))
		buf = append(buf, k...)
		buf = append(buf, tag)
		buf = le.AppendUint32(buf, uint32(len(payload)))
		if len(buf)+len(payload)+sha256.Size > maxWire {
			return nil, errInvalid
		}
		buf = append(buf, payload...)
	}
	sum := sha256.Sum256(buf)
	buf = append(buf, sum[:]...)
	// The first experiment prioritizes exact reconstruction over build speed.
	// Check the final wire, including the complete typed directory and all
	// missing cells, before returning it to the caller.
	leaf, err := Open(buf)
	if err != nil {
		return nil, err
	}
	for i, row := range rows {
		if pos, ok := leaf.Ordinal(row.ID); !ok || pos != i {
			return nil, errInvalid
		}
		for _, k := range names {
			if !bytes.Equal(leaf.columns[k].cell(i), row.Fields[k]) {
				return nil, errInvalid
			}
		}
	}
	return buf, nil
}

// Open validates a complete bounded leaf and owns its storage. The checksum
// detects accidental corruption, not substitution by a malicious source.
func Open(wire []byte) (*Leaf, error) {
	if len(wire) < len(magic)+9+sha256.Size || len(wire) > maxWire {
		return nil, errInvalid
	}
	body := slices.Clone(wire[:len(wire)-sha256.Size])
	sum := sha256.Sum256(body)
	if !bytes.Equal(sum[:], wire[len(body):]) || string(body[:len(magic)]) != magic {
		return nil, errInvalid
	}
	body = body[len(magic):]
	n, names := int(le.Uint16(body)), int(le.Uint16(body[2:]))
	mode, sz := body[4], le.Uint32(body[5:])
	body = body[9:]
	if n < 1 || n > MaxRows || names > maxFields || sz > uint32(len(body)) {
		return nil, errInvalid
	}
	l := &Leaf{rows: n, indexBytes: 5 + int(sz), columns: make(map[string]column, names)}
	ids := body[:sz]
	body = body[sz:]
	switch mode {
	case dense:
		if sz != 8 {
			return nil, errInvalid
		}
		l.start = int64(le.Uint64(ids))
		if l.start < -safe || l.start > safe-int64(n-1) {
			return nil, errInvalid
		}
	case indexed:
		var ok bool
		l.ids, ok = parseTable(ids, n)
		if !ok {
			return nil, errInvalid
		}
		var seen [MaxRows]bool
		var prev string
		for i := 0; i < n; i++ {
			entry, flag := l.ids.at(i)
			if flag || len(entry) < 4 || len(entry) > maxName+3 {
				return nil, errInvalid
			}
			ord := int(le.Uint16(entry))
			id := ID{string(entry[2:])}
			_, integer := id.integer()
			if (!integer && (id.key[0] != 's' || !validName(id.key[1:]))) || id.key <= prev || ord >= n || seen[ord] {
				return nil, errInvalid
			}
			seen[ord], prev = true, id.key
		}
	default:
		return nil, errInvalid
	}
	prev := ""
	budget := maxWire
	for j := 0; j < names; j++ {
		if len(body) < 2 {
			return nil, errInvalid
		}
		width := int(le.Uint16(body))
		body = body[2:]
		if width > maxName || len(body) < width+5 {
			return nil, errInvalid
		}
		name := string(body[:width])
		tag, count := body[width], le.Uint32(body[width+1:])
		body = body[width+5:]
		if !validName(name) || name <= prev || count > uint32(len(body)) {
			return nil, errInvalid
		}
		col, ok := readColumn(tag, body[:count], n, &budget)
		if !ok {
			return nil, errInvalid
		}
		l.columns[name], prev = col, name
		body = body[count:]
	}
	if len(body) != 0 {
		return nil, errInvalid
	}
	return l, nil
}
