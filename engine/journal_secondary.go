package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
)

const indexedPagedMagic = "VINDBJ5\n"
const secondaryPageEntries = 512

type secondaryKey struct {
	Key string `json:"key"`
	ID  string `json:"id"`
}

type secondaryPage struct {
	Offset int64        `json:"offset"`
	Size   int          `json:"size"`
	Count  int          `json:"count"`
	First  secondaryKey `json:"first"`
	Last   secondaryKey `json:"last"`
	Hash   string       `json:"sha256"`
}

type secondaryDirectory struct {
	Field string          `json:"field"`
	Pages []secondaryPage `json:"pages"`
}

func canonicalIndexKey(k string) bool {
	wire := k
	if strings.HasPrefix(k, "i:") {
		wire = k[2:]
	}
	key, e := scalarIndex(json.RawMessage(wire))
	return e == nil && key == k
}

func validSecondaryKey(k secondaryKey) bool {
	if !canonicalIndexKey(k.Key) {
		return false
	}
	switch {
	case strings.HasPrefix(k.ID, "s:"):
		return len(k.ID) > 2
	case strings.HasPrefix(k.ID, "i:"):
		id, e := recordKey(json.RawMessage(k.ID[2:]))
		return e == nil && id == k.ID
	default:
		return false
	}
}

func compareEntry(a, b journalOrderedEntry) int {
	if v := compareScalar(a.value, b.value); v != 0 {
		return v
	}
	return strings.Compare(a.id, b.id)
}

func (k secondaryKey) entry() journalOrderedEntry {
	return journalOrderedEntry{orderedIndexKey(k.Key), k.ID}
}

type indexedKey struct {
	wire  secondaryKey
	entry journalOrderedEntry
}

func secondaryEntries(rows map[string]Record, field string) ([]indexedKey, error) {
	var entries []indexedKey
	for id, r := range rows {
		raw, ok := r[field]
		if !ok {
			continue
		}
		wire, e := scalarIndex(raw)
		if e != nil {
			return nil, e
		}
		key := secondaryKey{wire, id}
		entries = append(entries, indexedKey{key, key.entry()})
	}
	slices.SortFunc(entries, func(a, b indexedKey) int { return compareEntry(a.entry, b.entry) })
	return entries, nil
}

func (b *pagedJournalBase) validateSecondary(end, manifestAt int64, indexed bool) error {
	if len(b.Secondary) != len(b.Setup.Indexes) || indexed != (len(b.Secondary) > 0) {
		return fmt.Errorf("paged journal secondary directories do not match its schema")
	}
	for i, d := range b.Secondary {
		if d.Field != b.Setup.Indexes[i] {
			return fmt.Errorf("invalid paged secondary directory name")
		}
		var last journalOrderedEntry
		for pi, p := range d.Pages {
			if p.Offset != end || p.Size < 1 || p.Size > maxRow || int64(p.Size) > manifestAt-end ||
				p.Count < 1 || p.Count > secondaryPageEntries || !validSecondaryKey(p.First) || !validSecondaryKey(p.Last) ||
				compareEntry(p.First.entry(), p.Last.entry()) > 0 || (pi > 0 && compareEntry(last, p.First.entry()) >= 0) ||
				len(p.Hash) != sha256.Size*2 {
				return fmt.Errorf("invalid paged secondary directory")
			}
			if _, err := hex.DecodeString(p.Hash); err != nil {
				return fmt.Errorf("invalid paged secondary page digest")
			}
			end += int64(p.Size)
			last = p.Last.entry()
		}
	}
	if end != manifestAt {
		return fmt.Errorf("paged journal directory does not cover its pages")
	}
	return nil
}

func writeSecondaryPages(dst *os.File, m *pagedJournalManifest, rows map[string]Record, offset *int64) error {
	for _, field := range m.Setup.Indexes {
		ordered, e := secondaryEntries(rows, field)
		if e != nil {
			return e
		}
		dir := secondaryDirectory{Field: field}
		for start := 0; start < len(ordered); {
			raw := make([]byte, 0, 4096)
			end := start
			for end < len(ordered) && end-start < secondaryPageEntries {
				k := ordered[end].wire
				size := len(k.Key) + len(k.ID) + 20
				if end > start && len(raw)+size > pagedJournalPageTarget {
					break
				}
				if len(raw)+size > maxRow {
					return fmt.Errorf("paged secondary key exceeds the page size limit")
				}
				raw = nativeString(nativeString(raw, k.Key), k.ID)
				end++
			}
			digest := sha256.Sum256(raw)
			if _, e = dst.Write(raw); e != nil {
				return e
			}
			dir.Pages = append(dir.Pages, secondaryPage{*offset, len(raw), end - start, ordered[start].wire, ordered[end-1].wire, hex.EncodeToString(digest[:])})
			*offset += int64(len(raw))
			start = end
		}
		m.Secondary = append(m.Secondary, dir)
	}
	return nil
}

func (b *pagedJournalBase) loadSecondary(f *os.File, p secondaryPage) ([]indexedKey, error) {
	if b.secCacheOffset == p.Offset {
		return b.secCache, nil
	}
	raw := make([]byte, p.Size)
	if _, err := f.ReadAt(raw, p.Offset); err != nil {
		return nil, err
	}
	h := sha256.Sum256(raw)
	if hex.EncodeToString(h[:]) != p.Hash {
		return nil, fmt.Errorf("paged secondary page checksum mismatch")
	}
	c := nativeCursor{raw}
	out := make([]indexedKey, p.Count)
	for i := range out {
		key, e := c.text()
		if e != nil {
			return nil, e
		}
		id, e := c.text()
		wire := secondaryKey{key, id}
		if e != nil || !validSecondaryKey(wire) {
			return nil, fmt.Errorf("invalid paged secondary key")
		}
		entry := wire.entry()
		if (i == 0 && wire != p.First) || (i > 0 && compareEntry(out[i-1].entry, entry) >= 0) ||
			(i == len(out)-1 && wire != p.Last) {
			return nil, fmt.Errorf("unordered paged secondary page or mismatched fence")
		}
		out[i] = indexedKey{wire, entry}
	}
	if len(c.p) != 0 {
		return nil, fmt.Errorf("unexpected bytes in paged secondary page")
	}
	b.secCacheOffset, b.secCache = p.Offset, out
	return out, nil
}

// Verify each secondary against all immutable rows, independent of the write tail.
func (b *pagedJournalBase) verifyIndexes(f *os.File) error {
	// An explicit scrub must read the file, not trust pages checked earlier.
	b.cached, b.verifiedJournalPage = -1, verifiedJournalPage{}
	b.recent, b.recentBytes = nil, 0
	b.secCacheOffset, b.secCache = 0, nil
	base := map[string]Record{}
	for i := range b.Pages {
		rows, e := b.load(f, i)
		if e != nil {
			return e
		}
		if len(b.Secondary) > 0 {
			for id, r := range rows {
				base[id] = r
			}
		}
	}
	return b.verifySecondaryAgainst(f, base)
}

func (b *pagedJournalBase) verifySecondaryAgainst(f *os.File, base map[string]Record) error {
	for _, dir := range b.Secondary {
		expected, e := secondaryEntries(base, dir.Field)
		if e != nil {
			return e
		}
		at := 0
		for _, p := range dir.Pages {
			actual, e := b.loadSecondary(f, p)
			if e != nil {
				return e
			}
			for _, k := range actual {
				if at >= len(expected) || k.wire != expected[at].wire {
					return fmt.Errorf("paged secondary index disagrees with base rows")
				}
				at++
			}
		}
		if at != len(expected) {
			return fmt.Errorf("paged secondary index omits base rows")
		}
	}
	return nil
}

type secondarySpan struct {
	low, high               orderedScalar
	includeLow, includeHigh bool
}

func (s secondarySpan) below(v orderedScalar) bool {
	kind := max(s.low.kind, s.high.kind)
	if v.kind != kind || s.low.kind == 0 {
		return v.kind < kind
	}
	c := compareScalar(v, s.low)
	return c < 0 || (c == 0 && !s.includeLow)
}

func (s secondarySpan) above(v orderedScalar) bool {
	kind := max(s.low.kind, s.high.kind)
	if kind == 0 {
		return false
	}
	if v.kind != kind || s.high.kind == 0 {
		return v.kind > kind
	}
	c := compareScalar(v, s.high)
	return c > 0 || (c == 0 && !s.includeHigh)
}

// Stream a merge of verified immutable postings and the sorted live tail.
// Any current tail entry hides the matching immutable ID, including tombstones.
func (j *journal) walkSecondary(field string, s secondarySpan, desc bool, after *journalOrderedEntry, visit func(journalOrderedEntry) (bool, error)) error {
	if j.ordered.field != field {
		t, e := secondaryEntries(j.rows, field)
		if e != nil {
			return e
		}
		entries := make([]journalOrderedEntry, len(t))
		for i, x := range t {
			entries[i] = x.entry
		}
		j.ordered = journalOrderedCache{field, entries}
	}
	// Inclusive range bounds apply to values; the resume bound applies to
	// the full (value, ID) order and excludes the previous page's last row.
	below := func(x journalOrderedEntry) bool {
		return s.below(x.value) || (after != nil && !desc && compareEntry(x, *after) <= 0)
	}
	above := func(x journalOrderedEntry) bool {
		return s.above(x.value) || (after != nil && desc && compareEntry(x, *after) >= 0)
	}
	t := j.ordered.entries
	lo := sort.Search(len(t), func(i int) bool { return !below(t[i]) })
	hi := sort.Search(len(t), func(i int) bool { return above(t[i]) })
	if lo > hi {
		return nil
	}
	pages := j.paged.secondaryPages(field)
	first := sort.Search(len(pages), func(i int) bool { return !below(pages[i].Last.entry()) })
	end := sort.Search(len(pages), func(i int) bool { return above(pages[i].First.entry()) })
	takeTail := func() journalOrderedEntry {
		if desc {
			hi--
			return t[hi]
		}
		x := t[lo]
		lo++
		return x
	}
	peekTail := func() journalOrderedEntry {
		if desc {
			return t[hi-1]
		}
		return t[lo]
	}
	baseEntry := func(k journalOrderedEntry) (bool, error) {
		if _, changed := j.rows[k.id]; changed {
			return true, nil
		}
		for lo < hi {
			c := compareEntry(peekTail(), k)
			if (!desc && c >= 0) || (desc && c <= 0) {
				break
			}
			if more, e := visit(takeTail()); e != nil || !more {
				return more, e
			}
		}
		return visit(k)
	}
	for i := first; i < end; i++ {
		at := i
		if desc {
			at = end - 1 - (i - first)
		}
		entries, e := j.paged.loadSecondary(j.file, pages[at])
		if e != nil {
			return e
		}
		start := sort.Search(len(entries), func(i int) bool { return !below(entries[i].entry) })
		stop := sort.Search(len(entries), func(i int) bool { return above(entries[i].entry) })
		for p := start; p < stop; p++ {
			k := p
			if desc {
				k = stop - 1 - (p - start)
			}
			if more, e := baseEntry(entries[k].entry); e != nil || !more {
				return e
			}
		}
	}
	for lo < hi {
		if more, e := visit(takeTail()); e != nil || !more {
			return e
		}
	}
	return nil
}

func (b *pagedJournalBase) secondaryPages(field string) []secondaryPage {
	for _, d := range b.Secondary {
		if d.Field == field {
			return d.Pages
		}
	}
	return nil
}

type secondaryRows struct {
	records []Record
	size    int
}

func (r *secondaryRows) append(j *journal, field string, k journalOrderedEntry) error {
	row, e := j.lookup(k.id)
	if e != nil {
		return e
	}
	if row == nil {
		return fmt.Errorf("paged secondary posting refers to a missing row")
	}
	indexed, e := scalarIndex(row[field])
	if e != nil || compareScalar(orderedIndexKey(indexed), k.value) != 0 {
		return fmt.Errorf("paged secondary posting disagrees with its record")
	}
	raw, e := json.Marshal(row)
	if e != nil {
		return e
	}
	if r.size+len(raw)+1 > maxRow {
		return fmt.Errorf("query response too large; reduce limit")
	}
	r.size += len(raw) + 1
	r.records = append(r.records, row)
	return nil
}

func (j *journal) pagedFind(field, key string, limit int) (map[string]any, error) {
	value := orderedIndexKey(key)
	rows := secondaryRows{records: make([]Record, 0, limit)}
	total := 0
	e := j.walkSecondary(field, secondarySpan{value, value, true, true}, false, nil, func(k journalOrderedEntry) (bool, error) {
		total++
		if len(rows.records) == limit {
			return true, nil
		}
		return true, rows.append(j, field, k)
	})
	if e != nil {
		return nil, e
	}
	return map[string]any{"records": rows.records, "total": total, "revision": j.revision}, nil
}

// These tokens expire with the owner process or revision. Keep oversized keys
// on the offset path rather than making the cursor or request grow unbounded.
const pagedCursorKeyLimit = 1024

func (j *journal) readPagedCursor(query []byte, after string) (int, *journalOrderedEntry, error) {
	if len(after) <= base64.RawURLEncoding.EncodedLen(8+sha256.Size) {
		pos, e := j.readRangeCursor(query, after)
		return pos, nil, e
	}
	bad := fmt.Errorf("invalid or stale range cursor")
	if len(after) > base64.RawURLEncoding.EncodedLen(9+pagedCursorKeyLimit+sha256.Size) || len(j.cursorKey) == 0 {
		return 0, nil, bad
	}
	raw, e := base64.RawURLEncoding.Strict().DecodeString(after)
	if e != nil || len(raw) <= 9+sha256.Size || raw[8] != 1 {
		return 0, nil, bad
	}
	body, mac := raw[:len(raw)-sha256.Size], raw[len(raw)-sha256.Size:]
	if !hmac.Equal(mac, j.cursorMAC(query, body)) {
		return 0, nil, bad
	}
	pos := binary.BigEndian.Uint64(body[:8])
	var k secondaryKey
	if pos == 0 || int(pos) < 0 || uint64(int(pos)) != pos || strictJSON(body[9:], &k) != nil || !validSecondaryKey(k) {
		return 0, nil, bad
	}
	entry := k.entry()
	return int(pos), &entry, nil
}

func (j *journal) newPagedCursor(query []byte, pos int, entry journalOrderedEntry) (string, error) {
	var key string
	switch entry.value.kind {
	case 1:
		key = "null"
	case 2:
		key = strconv.FormatBool(entry.value.number != 0)
	case 3:
		key = "i:" + strconv.FormatInt(entry.value.number, 10)
	case 4:
		// Avoid serializing a large value only to discard it below.
		if len(entry.value.text) > pagedCursorKeyLimit {
			return j.newRangeCursor(query, pos)
		}
		data, e := json.Marshal(entry.value.text)
		if e != nil {
			return "", e
		}
		key = string(data)
	}
	if len(key)+len(entry.id) > pagedCursorKeyLimit {
		return j.newRangeCursor(query, pos)
	}
	wire, e := json.Marshal(secondaryKey{Key: key, ID: entry.id})
	if e != nil {
		return "", e
	}
	if len(wire) > pagedCursorKeyLimit {
		return j.newRangeCursor(query, pos)
	}
	raw := binary.BigEndian.AppendUint64(nil, uint64(pos))
	return j.signRangeCursor(query, append(append(raw, 1), wire...))
}

func (j *journal) pagedRange(q *journalRange, span secondarySpan) (map[string]any, error) {
	key := rangeCursorQuery(q)
	offset, after, e := j.readPagedCursor(key, q.After)
	if e != nil {
		return nil, e
	}
	rows := secondaryRows{records: make([]Record, 0, q.Limit)}
	skip := offset
	if after != nil {
		skip = 0
	}
	var last journalOrderedEntry
	seen := 0
	hasNext := false
	e = j.walkSecondary(q.Field, span, q.Order == "desc", after, func(k journalOrderedEntry) (bool, error) {
		seen++
		if seen <= skip {
			return true, nil
		}
		if len(rows.records) == q.Limit {
			hasNext = true
			return false, nil
		}
		last = k
		return true, rows.append(j, q.Field, k)
	})
	if e != nil {
		return nil, e
	}
	if q.After != "" && seen <= skip {
		return nil, fmt.Errorf("invalid or stale range cursor")
	}
	var next any
	if hasNext {
		next, e = j.newPagedCursor(key, offset+len(rows.records), last)
		if e != nil {
			return nil, e
		}
	}
	return map[string]any{"revision": j.revision, "records": rows.records, "next": next}, nil
}
