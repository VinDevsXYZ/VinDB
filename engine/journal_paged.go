package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"sort"
)

const (
	pagedJournalMagic         = "VINDBJ4\n"
	pagedJournalHeader        = 8 + 16 + sha256.Size
	pagedJournalPageTarget    = 64 << 10
	pagedJournalManifestLimit = 8 << 20
	pagedJournalTailLimit     = 8 << 20
	pagedJournalCacheBudget   = 1 << 20
	pagedJournalCachePages    = 16
)

type journalPage struct {
	Offset int64  `json:"offset"`
	Size   int    `json:"size"`
	First  string `json:"first"`
	Last   string `json:"last"`
	Count  int    `json:"count"`
	Hash   string `json:"sha256"`
}
type pagedJournalManifest struct {
	Setup     journalSetup         `json:"setup"`
	Revision  uint64               `json:"revision"`
	Pages     []journalPage        `json:"pages"`
	Secondary []secondaryDirectory `json:"secondary,omitempty"`
}
type verifiedJournalPage struct {
	raw  []byte
	keys []string
	ends []int
}

type journalPageCacheEntry struct {
	index int
	cost  int
	page  verifiedJournalPage
}

type pagedJournalBase struct {
	pagedJournalManifest
	tailStart int64
	tailBytes int64
	cached    int
	verifiedJournalPage
	recent         []journalPageCacheEntry
	recentBytes    int
	secCacheOffset int64
	secCache       []indexedKey
}

func openPagedJournalBase(f *os.File, size int64, indexed bool) (*pagedJournalBase, error) {
	var h [pagedJournalHeader - 8]byte
	if _, err := f.ReadAt(h[:], 8); err != nil {
		return nil, fmt.Errorf("incomplete paged journal header: %w", err)
	}
	off, n := binary.BigEndian.Uint64(h[:]), binary.BigEndian.Uint64(h[8:])
	if off < pagedJournalHeader || off > uint64(size) || n == 0 || n > pagedJournalManifestLimit || n > uint64(size)-off {
		return nil, fmt.Errorf("invalid paged journal manifest bounds")
	}
	raw := make([]byte, int(n))
	if _, err := f.ReadAt(raw, int64(off)); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(raw)
	if !bytes.Equal(digest[:], h[16:]) {
		return nil, fmt.Errorf("invalid paged journal manifest checksum")
	}
	b := &pagedJournalBase{tailStart: int64(off + n), cached: -1}
	if err := strictJSON(raw, &b.pagedJournalManifest); err != nil {
		return nil, err
	}
	if err := validateSetup(b.Setup); err != nil {
		return nil, err
	}
	if b.Revision > maxRevision || (b.Revision == 0 && len(b.Pages) != 0) {
		return nil, fmt.Errorf("invalid paged journal schema or revision")
	}
	end := int64(pagedJournalHeader)
	last := ""
	for _, p := range b.Pages {
		if p.Offset != end || p.Size < 1 || p.Size > maxRow || int64(p.Size) > int64(off)-end ||
			p.Count < 1 || p.Count > 256 || p.First <= last || p.Last < p.First || len(p.Hash) != sha256.Size*2 {
			return nil, fmt.Errorf("invalid paged journal directory")
		}
		if _, err := hex.DecodeString(p.Hash); err != nil {
			return nil, fmt.Errorf("invalid paged journal page digest")
		}
		end += int64(p.Size)
		last = p.Last
	}
	if e := b.validateSecondary(end, int64(off), indexed); e != nil {
		return nil, e
	}
	return b, nil
}

// Verify a touched page, then read its key and record-offset directory.
func (b *pagedJournalBase) readPage(f *os.File, i int) error {
	if b.cached == i {
		return nil
	}
	for hit, entry := range b.recent {
		if entry.index == i {
			copy(b.recent[1:hit+1], b.recent[:hit])
			b.recent[0] = entry
			b.cached, b.verifiedJournalPage = i, entry.page
			return nil
		}
	}
	page, size, err := b.decodePage(f, i)
	if err != nil {
		return err
	}
	b.cached, b.verifiedJournalPage = i, page
	// Only indexed journals retain extra pages. Range results often jump across
	// primary pages. A single oversized row remains readable, but it
	// cannot evict the working set or occupy the reusable cache.
	if len(b.Secondary) > 0 {
		cost := size + len(page.keys)*16 + len(page.ends)*8
		for _, key := range page.keys {
			cost += len(key)
		}
		if cost <= pagedJournalCacheBudget {
			for len(b.recent) == pagedJournalCachePages || b.recentBytes+cost > pagedJournalCacheBudget {
				last := len(b.recent) - 1
				b.recentBytes -= b.recent[last].cost
				b.recent[last] = journalPageCacheEntry{}
				b.recent = b.recent[:last]
			}
			b.recent = append(b.recent, journalPageCacheEntry{})
			copy(b.recent[1:], b.recent[:len(b.recent)-1])
			b.recent[0] = journalPageCacheEntry{i, cost, page}
			b.recentBytes += cost
		}
	}
	return nil
}

func (b *pagedJournalBase) decodePage(f *os.File, i int) (verifiedJournalPage, int, error) {
	p := b.Pages[i]
	raw := make([]byte, p.Size)
	if _, err := f.ReadAt(raw, p.Offset); err != nil {
		return verifiedJournalPage{}, 0, err
	}
	hash := sha256.Sum256(raw)
	if hex.EncodeToString(hash[:]) != p.Hash {
		return verifiedJournalPage{}, 0, fmt.Errorf("invalid paged journal page checksum at byte %d", p.Offset)
	}
	keys := make([]string, p.Count)
	ends := make([]int, p.Count+1)
	c := nativeCursor{raw}
	last := ""
	for k := range keys {
		key, err := c.text()
		if err != nil || key <= last || (k == 0 && key != p.First) || key > p.Last {
			return verifiedJournalPage{}, 0, fmt.Errorf("invalid paged journal row directory key")
		}
		n, err := c.uint()
		if err != nil || n == 0 || n > uint64(len(raw)-ends[k]) {
			return verifiedJournalPage{}, 0, fmt.Errorf("invalid paged journal row directory length")
		}
		keys[k], ends[k+1], last = key, ends[k]+int(n), key
	}
	if last != p.Last || ends[len(keys)] != len(c.p) {
		return verifiedJournalPage{}, 0, fmt.Errorf("paged journal row directory does not cover the page")
	}
	page := verifiedJournalPage{c.p, keys, ends}
	return page, len(raw), nil
}

func (b *pagedJournalBase) row(i int) (Record, error) {
	raw := append([]byte{1, 0, 1}, b.raw[b.ends[i]:b.ends[i+1]]...)
	event, err := decodeNativeEvent(raw)
	if err != nil {
		return nil, err
	}
	r := event.Changes[0].Put
	key, err := recordKey(r[b.Setup.IDField])
	if err != nil || key != b.keys[i] {
		return nil, fmt.Errorf("paged journal record ID disagrees with its directory")
	}
	return r, nil
}

func (b *pagedJournalBase) load(f *os.File, i int) (map[string]Record, error) {
	if err := b.readPage(f, i); err != nil {
		return nil, err
	}
	rows := make(map[string]Record, len(b.keys))
	for k, key := range b.keys {
		r, err := b.row(k)
		if err != nil {
			return nil, err
		}
		rows[key] = r
	}
	return rows, nil
}

func (j *journal) lookup(key string) (Record, error) {
	if r, ok := j.rows[key]; ok {
		return r, nil
	}
	b := j.paged
	if b == nil {
		return nil, nil
	}
	return b.find(j.file, key)
}

func (b *pagedJournalBase) find(f *os.File, key string) (Record, error) {
	i := sort.Search(len(b.Pages), func(i int) bool { return b.Pages[i].Last >= key })
	if i == len(b.Pages) || key < b.Pages[i].First {
		return nil, nil
	}
	if err := b.readPage(f, i); err != nil {
		return nil, err
	}
	pos := sort.SearchStrings(b.keys, key)
	if pos == len(b.keys) || b.keys[pos] != key {
		return nil, nil
	}
	return b.row(pos)
}

func (j *journal) recordCount() (int, error) {
	if j.paged == nil {
		return len(j.rows), nil
	}
	count := 0
	for _, p := range j.paged.Pages {
		count += p.Count
	}
	keys := make([]string, 0, len(j.rows))
	for k := range j.rows {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		old, err := j.paged.find(j.file, k)
		if err != nil {
			return 0, err
		}
		next := j.rows[k]
		if old == nil && next != nil {
			count++
		}
		if old != nil && next == nil {
			count--
		}
	}
	return count, nil
}

func (j *journal) currentRows() (map[string]Record, error) {
	if j.paged == nil {
		return j.rows, nil
	}
	all := map[string]Record{}
	for i := range j.paged.Pages {
		rows, err := j.paged.load(j.file, i)
		if err != nil {
			return nil, err
		}
		for k, r := range rows {
			all[k] = r
		}
	}
	for k, r := range j.rows {
		if r == nil {
			delete(all, k)
		} else {
			all[k] = r
		}
	}
	return all, nil
}

func writePagedJournal(dst *os.File, setup journalSetup, revision uint64, rows map[string]Record) error {
	var h [pagedJournalHeader]byte
	magic := pagedJournalMagic
	if len(setup.Indexes) > 0 {
		magic = indexedPagedMagic
	}
	copy(h[:], magic)
	if _, err := dst.Write(h[:]); err != nil {
		return err
	}
	m := pagedJournalManifest{Setup: setup, Revision: revision}
	keys := make([]string, 0, len(rows))
	for k := range rows {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var directory, body []byte
	count := 0
	offset := int64(len(h))
	first, last := "", ""
	flush := func() error {
		if count == 0 {
			return nil
		}
		p := append(directory, body...)
		if len(p) > maxRow {
			return fmt.Errorf("paged journal row exceeds the page size limit")
		}
		d := sha256.Sum256(p)
		if _, err := dst.Write(p); err != nil {
			return err
		}
		m.Pages = append(m.Pages, journalPage{Offset: offset, Size: len(p), First: first, Last: last, Count: count, Hash: hex.EncodeToString(d[:])})
		offset += int64(len(p))
		directory, body = directory[:0], body[:0]
		count = 0
		return nil
	}
	for _, key := range keys {
		row, err := appendNativePut(nil, rows[key])
		if err != nil {
			return err
		}
		if count == 256 || (count > 0 && len(directory)+len(body)+len(key)+len(row)+20 > pagedJournalPageTarget) {
			if err = flush(); err != nil {
				return err
			}
		}
		if count == 0 {
			first = key
		}
		last = key
		directory = nativeU(nativeString(directory, key), uint64(len(row)))
		body = append(body, row...)
		count++
	}
	if err := flush(); err != nil {
		return err
	}
	if e := writeSecondaryPages(dst, &m, rows, &offset); e != nil {
		return e
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if len(raw) > pagedJournalManifestLimit {
		return fmt.Errorf("paged journal directory exceeds the manifest size limit")
	}
	if _, err = dst.Write(raw); err != nil {
		return err
	}
	binary.BigEndian.PutUint64(h[8:], uint64(offset))
	binary.BigEndian.PutUint64(h[16:], uint64(len(raw)))
	d := sha256.Sum256(raw)
	copy(h[24:], d[:])
	_, err = dst.WriteAt(h[:], 0)
	return err
}
