package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
)

type journalRange struct {
	Field string          `json:"field"`
	GT    json.RawMessage `json:"gt,omitempty"`
	GTE   json.RawMessage `json:"gte,omitempty"`
	LT    json.RawMessage `json:"lt,omitempty"`
	LTE   json.RawMessage `json:"lte,omitempty"`
	Order string          `json:"order,omitempty"`
	Limit int             `json:"limit"`
	After string          `json:"after,omitempty"`
}

type orderedScalar struct {
	kind   uint8
	number int64
	text   string
}

func compareScalar(a, b orderedScalar) int {
	if a.kind < b.kind {
		return -1
	}
	if a.kind > b.kind {
		return 1
	}
	if a.number < b.number {
		return -1
	}
	if a.number > b.number {
		return 1
	}
	return strings.Compare(a.text, b.text)
}

func orderedIndexKey(k string) orderedScalar {
	switch k {
	case "null":
		return orderedScalar{kind: 1}
	case "false":
		return orderedScalar{kind: 2}
	case "true":
		return orderedScalar{kind: 2, number: 1}
	}
	if strings.HasPrefix(k, "i:") {
		n, _ := strconv.ParseInt(k[2:], 10, 64)
		return orderedScalar{kind: 3, number: n}
	}
	var t string
	// Index keys are canonical and validated when a record is committed or replayed.
	_ = json.Unmarshal([]byte(k), &t)
	return orderedScalar{kind: 4, text: t}
}

type journalOrderedEntry struct {
	value orderedScalar
	id    string
}

type journalOrderedCache struct {
	field   string
	entries []journalOrderedEntry
}

func (j *journal) orderedEntries(field string, table map[string]map[string]struct{}) []journalOrderedEntry {
	if j.ordered.field == field {
		return j.ordered.entries
	}
	n := 0
	for _, ids := range table {
		n += len(ids)
	}
	entries := make([]journalOrderedEntry, 0, n)
	for k, ids := range table {
		value := orderedIndexKey(k)
		for id := range ids {
			entries = append(entries, journalOrderedEntry{value, id})
		}
	}
	slices.SortFunc(entries, func(a, b journalOrderedEntry) int {
		if c := compareScalar(a.value, b.value); c != 0 {
			return c
		}
		return strings.Compare(a.id, b.id)
	})
	j.ordered = journalOrderedCache{field, entries}
	return entries
}

func rangeBound(a, b json.RawMessage) (orderedScalar, bool, error) {
	if len(a) != 0 && len(b) != 0 {
		return orderedScalar{}, false, fmt.Errorf("choose one bound per side")
	}
	inclusive := len(b) != 0
	if len(a) == 0 {
		a = b
	}
	if len(a) == 0 {
		return orderedScalar{}, false, nil
	}
	key, err := scalarIndex(a)
	if err != nil {
		return orderedScalar{}, false, err
	}
	return orderedIndexKey(key), inclusive, nil
}

func (j *journal) cursorMAC(query []byte, pos []byte) []byte {
	m := hmac.New(sha256.New, j.cursorKey)
	m.Write(pos)
	var r [8]byte
	binary.BigEndian.PutUint64(r[:], j.revision)
	m.Write(r[:])
	m.Write(query)
	return m.Sum(nil)
}

func rangeCursorQuery(q *journalRange) []byte {
	raw, _ := json.Marshal([]string{q.Field, q.Order, string(q.GT), string(q.GTE), string(q.LT), string(q.LTE)})
	return raw
}

func (j *journal) readRangeCursor(query []byte, after string) (int, error) {
	if after == "" {
		return 0, nil
	}
	bad := fmt.Errorf("invalid or stale range cursor")
	if len(after) != base64.RawURLEncoding.EncodedLen(8+sha256.Size) || len(j.cursorKey) == 0 {
		return 0, bad
	}
	token, e := base64.RawURLEncoding.Strict().DecodeString(after)
	if e != nil || len(token) != 8+sha256.Size || !hmac.Equal(token[8:], j.cursorMAC(query, token[:8])) {
		return 0, bad
	}
	n := binary.BigEndian.Uint64(token[:8])
	if int(n) < 0 || uint64(int(n)) != n {
		return 0, bad
	}
	return int(n), nil
}

func (j *journal) newRangeCursor(query []byte, pos int) (string, error) {
	return j.signRangeCursor(query, binary.BigEndian.AppendUint64(nil, uint64(pos)))
}

func (j *journal) signRangeCursor(query, raw []byte) (string, error) {
	if len(j.cursorKey) == 0 {
		j.cursorKey = make([]byte, 32)
		if _, e := rand.Read(j.cursorKey); e != nil {
			j.cursorKey = nil
			return "", e
		}
	}
	return base64.RawURLEncoding.EncodeToString(append(raw, j.cursorMAC(query, raw)...)), nil
}

func (j *journal) rangeReply(q *journalRange) (map[string]any, error) {
	if q == nil {
		return nil, fmt.Errorf("range options are required")
	}
	table, ok := j.indexes[q.Field]
	if !ok {
		return nil, fmt.Errorf("secondary index not found")
	}
	if q.Limit < 1 || q.Limit > 1000 {
		return nil, fmt.Errorf("limit must be 1 to 1000")
	}
	if q.Order == "" {
		q.Order = "asc"
	}
	if q.Order != "asc" && q.Order != "desc" {
		return nil, fmt.Errorf("order must be asc or desc")
	}
	lower, includeLower, err := rangeBound(q.GT, q.GTE)
	if err != nil {
		return nil, err
	}
	upper, includeUpper, err := rangeBound(q.LT, q.LTE)
	if err != nil {
		return nil, err
	}
	if lower.kind != 0 && upper.kind != 0 && lower.kind != upper.kind {
		return nil, fmt.Errorf("range bounds must have the same type")
	}
	if j.paged != nil {
		return j.pagedRange(q, secondarySpan{lower, upper, includeLower, includeUpper})
	}
	presentKind := max(lower.kind, upper.kind)
	entries := j.orderedEntries(q.Field, table)
	start := sort.Search(len(entries), func(i int) bool {
		v := entries[i].value
		if v.kind != presentKind || lower.kind == 0 {
			return v.kind >= presentKind
		}
		c := compareScalar(v, lower)
		return c > 0 || (includeLower && c == 0)
	})
	end := len(entries)
	if presentKind != 0 {
		end = sort.Search(len(entries), func(i int) bool {
			v := entries[i].value
			if v.kind != presentKind || upper.kind == 0 {
				return v.kind > presentKind
			}
			c := compareScalar(v, upper)
			return c > 0 || (!includeUpper && c == 0)
		})
	}
	total := max(0, end-start)
	query := rangeCursorQuery(q)
	offset, e := j.readRangeCursor(query, q.After)
	if e != nil {
		return nil, e
	}
	if q.After != "" && offset >= total {
		return nil, fmt.Errorf("invalid or stale range cursor")
	}
	stop := min(total, offset+q.Limit)
	rows := make([]Record, 0, stop-offset)
	size := 0
	for i := offset; i < stop; i++ {
		at := start + i
		if q.Order == "desc" {
			at = end - 1 - i
		}
		row := j.rows[entries[at].id]
		b, e := json.Marshal(row)
		if e != nil {
			return nil, e
		}
		if size+len(b)+1 > maxRow {
			return nil, fmt.Errorf("query response too large; reduce limit")
		}
		size += len(b) + 1
		rows = append(rows, row)
	}
	var next any
	if stop < total {
		next, e = j.newRangeCursor(query, stop)
		if e != nil {
			return nil, e
		}
	}
	return map[string]any{"revision": j.revision, "records": rows, "next": next}, nil
}
