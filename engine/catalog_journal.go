package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"syscall"
)

type catalogJournal struct {
	mu          sync.Mutex
	file        *os.File
	byName      map[string]int
	collections []*journal
	revision    uint64
	recovered   int64
	poisoned    bool
}
type catalogLookup struct {
	Collection string          `json:"collection"`
	ID         json.RawMessage `json:"id"`
}
type catalogRequest struct {
	Op         string            `json:"op"`
	Collection string            `json:"collection,omitempty"`
	ID         json.RawMessage   `json:"id,omitempty"`
	IDs        []json.RawMessage `json:"ids,omitempty"`
	Lookups    []catalogLookup   `json:"lookups,omitempty"`
	Field      string            `json:"field,omitempty"`
	Value      json.RawMessage   `json:"value,omitempty"`
	Limit      int               `json:"limit,omitempty"`
	Range      *journalRange     `json:"range,omitempty"`
	Expected   *uint64           `json:"expectedRevision,omitempty"`
	Groups     []catalogGroup    `json:"groups,omitempty"`
	Path       string            `json:"path,omitempty"`
}

func (c *catalogJournal) installSchema(schema []journalSetup) error {
	if len(schema) == 0 || len(schema) > catalogMaxCollections {
		return fmt.Errorf("expected 1 to %d collections", catalogMaxCollections)
	}
	names := make(map[string]int, len(schema))
	children := make([]*journal, len(schema))
	for i, s := range schema {
		if err := validateSetup(s); err != nil {
			return err
		}
		if _, ok := names[s.Collection]; ok {
			return fmt.Errorf("duplicate collection %q", s.Collection)
		}
		names[s.Collection] = i
		j := &journal{setup: s, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
		for _, f := range s.Indexes {
			j.indexes[f] = map[string]map[string]struct{}{}
		}
		children[i] = j
	}
	c.byName, c.collections = names, children
	return nil
}

func initCatalog(path string, schema []journalSetup) error {
	var c catalogJournal
	if err := c.installSchema(schema); err != nil {
		return err
	}
	p, err := json.Marshal(schema)
	if err != nil {
		return err
	}
	if len(p) > 65536 {
		return fmt.Errorf("catalog schema is too large")
	}
	b, err := framedJournalPayload(p)
	if err != nil {
		return err
	}
	return writeNewJournal(path, io.MultiReader(strings.NewReader(catalogMagic), bytes.NewReader(b)))
}

// The first frame is schema. Each subsequent frame is exactly one transaction,
// including its changes for every touched collection. A partial frame is never applied.
func (c *catalogJournal) replay(repair bool) error {
	st, err := c.file.Stat()
	if err != nil {
		return err
	}
	var magic [len(catalogMagic)]byte
	if _, err = c.file.ReadAt(magic[:], 0); err != nil || string(magic[:]) != catalogMagic {
		return fmt.Errorf("invalid catalog journal header")
	}
	start := int64(len(magic))
	var hdr [8 + sha256.Size]byte
	pos := start
	for pos < st.Size() {
		remaining := st.Size() - pos
		if remaining < 8 {
			break
		}
		if _, err = c.file.ReadAt(hdr[:8], pos); err != nil {
			return err
		}
		n := binary.BigEndian.Uint32(hdr[:])
		if n == 0 || n > maxRow || (pos == start && n > 65536) || binary.BigEndian.Uint32(hdr[4:]) != ^n {
			return fmt.Errorf("invalid catalog frame header at %d", pos)
		}
		if remaining < int64(len(hdr))+int64(n) {
			break
		}
		if _, err = c.file.ReadAt(hdr[8:], pos+8); err != nil {
			return err
		}
		p := make([]byte, n)
		if _, err = c.file.ReadAt(p, pos+int64(len(hdr))); err != nil {
			return err
		}
		h := sha256.Sum256(p)
		if !bytes.Equal(h[:], hdr[8:]) {
			return fmt.Errorf("catalog frame checksum mismatch at %d", pos)
		}
		if pos == start {
			var schema []journalSetup
			if err = strictJSON(p, &schema); err != nil {
				return err
			}
			if err = c.installSchema(schema); err != nil {
				return err
			}
		} else {
			rev, batches, err := decodeCatalogTx(p, len(c.collections))
			if err != nil {
				return err
			}
			if rev != c.revision+1 {
				return fmt.Errorf("invalid catalog revision order")
			}
			ready, err := c.prepare(batches)
			if err != nil {
				return err
			}
			c.apply(rev, ready)
		}
		pos += int64(len(hdr)) + int64(n)
	}
	if pos == start {
		return fmt.Errorf("missing catalog schema")
	}
	if pos != st.Size() {
		if !repair {
			return fmt.Errorf("incomplete catalog transaction")
		}
		c.recovered = st.Size() - pos
		if err = c.file.Truncate(pos); err != nil {
			return err
		}
		if err = syncJournal(c.file); err != nil {
			return err
		}
	}
	_, err = c.file.Seek(pos, io.SeekStart)
	return err
}

type catalogPrepared struct {
	j       *journal
	keys    []string
	changes []mutation
}

func (c *catalogJournal) prepare(batches []catalogBatch) ([]catalogPrepared, error) {
	out := make([]catalogPrepared, 0, len(batches))
	for _, b := range batches {
		j := c.collections[b.slot]
		ms, err := j.resolvePatches(b.changes)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", j.setup.Collection, err)
		}
		for _, change := range ms {
			// Small deltas must not accumulate into an unbounded row. Check
			// a cheap upper bound first, then count escaped JSON only near it.
			if change.Put == nil {
				continue
			}
			if len(change.Put) > catalogFieldLimit {
				return nil, fmt.Errorf("%s: too many catalog fields", j.setup.Collection)
			}
			rough := 2
			for field, value := range change.Put {
				rough += len(field) + len(value) + 4
			}
			if rough > maxRow/36 {
				raw, marshalErr := json.Marshal(change.Put)
				if marshalErr != nil {
					return nil, marshalErr
				}
				if len(raw) > maxRow/6 {
					return nil, fmt.Errorf("%s: catalog record exceeds the row size limit", j.setup.Collection)
				}
			}
		}
		keys, err := j.validate(ms)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", j.setup.Collection, err)
		}
		out = append(out, catalogPrepared{j, keys, ms})
	}
	return out, nil
}
func (c *catalogJournal) apply(revision uint64, ready []catalogPrepared) {
	for _, r := range ready {
		r.j.apply(r.keys, journalEvent{Revision: revision, Changes: r.changes})
	}
	c.revision = revision
}
func (c *catalogJournal) commit(expected *uint64, groups []catalogGroup) error {
	if expected == nil {
		return fmt.Errorf("expected revision is required")
	}
	if *expected != c.revision {
		return errConflict
	}
	if c.revision == maxRevision {
		return fmt.Errorf("maximum revision reached")
	}
	if len(groups) == 0 || len(groups) > len(c.collections) {
		return fmt.Errorf("invalid collection group count")
	}
	total := 0
	seen := make(map[int]bool, len(groups))
	batches := make([]catalogBatch, 0, len(groups))
	for _, g := range groups {
		slot, ok := c.byName[g.Collection]
		if !ok || seen[slot] {
			return fmt.Errorf("unknown or repeated collection %q", g.Collection)
		}
		seen[slot] = true
		total += len(g.Changes)
		if len(g.Changes) == 0 || total > catalogMaxChanges {
			return fmt.Errorf("expected 1 to %d total changes with no empty group", catalogMaxChanges)
		}
		batches = append(batches, catalogBatch{slot, g.Changes})
	}
	sort.Slice(batches, func(i, j int) bool { return batches[i].slot < batches[j].slot })
	prepared, err := c.prepare(batches)
	if err != nil {
		return err
	}
	frame, err := encodeCatalogTx(c.revision+1, batches)
	if err != nil {
		return err
	}
	if _, err = c.file.Write(frame); err == nil {
		err = syncJournal(c.file)
	}
	if err != nil {
		c.poisoned = true
		return err
	}
	c.apply(c.revision+1, prepared)
	return nil
}

type catalogReceipt struct {
	Revision uint64 `json:"revision"`
	SHA256   string `json:"sha256"`
	Bytes    int64  `json:"bytes"`
}

func copyVerifiedCatalog(source *os.File, target string, expected *string) (catalogReceipt, error) {
	var r catalogReceipt
	err := publishNewFile(target, func(staged *os.File) error {
		st, err := source.Stat()
		if err != nil {
			return err
		}
		hash := sha256.New()
		n, err := io.Copy(io.MultiWriter(staged, hash), io.NewSectionReader(source, 0, st.Size()))
		if err != nil {
			return err
		}
		if n != st.Size() {
			return io.ErrUnexpectedEOF
		}
		r.SHA256, r.Bytes = hex.EncodeToString(hash.Sum(nil)), n
		if expected != nil && *expected != r.SHA256 {
			return fmt.Errorf("catalog SHA-256 does not match the trusted backup receipt")
		}
		verified := catalogJournal{file: staged}
		if err = verified.replay(false); err != nil {
			return err
		}
		r.Revision = verified.revision
		return nil
	})
	return r, err
}

// One command returns all requested rows at one committed revision. Grouped
// and mixed reads both use the same direct lookup path.
func (c *catalogJournal) lookupBatch(lookups []catalogLookup) (any, error) {
	if len(lookups) > 256 {
		return nil, fmt.Errorf("expected at most 256 IDs")
	}
	rows := make([]Record, 0, len(lookups))
	size := 0
	for _, q := range lookups {
		slot, ok := c.byName[q.Collection]
		if !ok {
			return nil, fmt.Errorf("collection %q not found", q.Collection)
		}
		key, err := recordKey(q.ID)
		if err != nil {
			return nil, err
		}
		row := c.collections[slot].rows[key]
		// Bound the reply even when the caller repeats a large record.
		size += 6
		for field, value := range row {
			size += 6*(len(field)+len(value)) + 5
		}
		if size > maxRow {
			return nil, fmt.Errorf("query response too large; use fewer IDs")
		}
		rows = append(rows, row)
	}
	return map[string]any{"revision": c.revision, "records": rows}, nil
}
func (c *catalogJournal) query(q catalogRequest) (any, error) {
	switch q.Op {
	case "getAcross":
		return c.lookupBatch(q.Lookups)
	case "commit":
		if err := c.commit(q.Expected, q.Groups); err != nil {
			return nil, err
		}
		return map[string]any{"revision": c.revision}, nil
	case "backup":
		if q.Path == "" {
			return nil, fmt.Errorf("backup path required")
		}
		return copyVerifiedCatalog(c.file, q.Path, nil)
	}
	slot, ok := c.byName[q.Collection]
	if !ok {
		return nil, fmt.Errorf("collection %q not found", q.Collection)
	}
	j := c.collections[slot]
	switch q.Op {
	case "get", "find", "range", "export":
		reply, err := j.request(journalRequest{Op: q.Op, ID: q.ID, Field: q.Field, Value: q.Value, Limit: q.Limit, Range: q.Range})
		if err != nil {
			return nil, err
		}
		reply["revision"] = c.revision
		return reply, nil
	case "getMany":
		if len(q.IDs) > 256 {
			return nil, fmt.Errorf("expected at most 256 IDs")
		}
		lookups := make([]catalogLookup, len(q.IDs))
		for i, id := range q.IDs {
			lookups[i] = catalogLookup{q.Collection, id}
		}
		return c.lookupBatch(lookups)
	default:
		return nil, fmt.Errorf("unknown catalog operation")
	}
}
func catalogJournalCommand(args []string, in io.Reader, out io.Writer) error {
	if len(args) < 2 {
		return fmt.Errorf("catalog journal path required")
	}
	path := args[1]
	enc := json.NewEncoder(out)
	switch args[0] {
	case "journal-catalog-init":
		if len(args) != 2 {
			return fmt.Errorf("expected one destination path")
		}
		p, err := io.ReadAll(io.LimitReader(in, 65537))
		if err != nil {
			return err
		}
		if len(p) > 65536 {
			return fmt.Errorf("catalog schema is too large")
		}
		var schema []journalSetup
		if err = strictJSON(p, &schema); err != nil {
			return err
		}
		return initCatalog(path, schema)
	case "journal-catalog-restore":
		if len(args) != 4 {
			return fmt.Errorf("expected backup, new path and trusted SHA-256")
		}
		if len(args[3]) != sha256.Size*2 {
			return fmt.Errorf("invalid SHA-256")
		}
		if _, err := hex.DecodeString(args[3]); err != nil {
			return fmt.Errorf("invalid SHA-256")
		}
		f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer f.Close()
		if _, err = lockCurrentJournalFile(f, path, syscall.LOCK_SH); err != nil {
			return err
		}
		expected := strings.ToLower(args[3])
		r, err := copyVerifiedCatalog(f, args[2], &expected)
		if err != nil {
			return err
		}
		return enc.Encode(r)
	case "journal-catalog-serve", "journal-catalog-listen":
		listen := args[0] == "journal-catalog-listen"
		if (!listen && len(args) != 2) || (listen && len(args) != 3) {
			return fmt.Errorf("expected a journal path and, for listen, a local socket path")
		}
		f, err := os.OpenFile(path, os.O_RDWR|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer f.Close()
		if _, err = lockCurrentJournalFile(f, path, syscall.LOCK_EX); err != nil {
			return fmt.Errorf("cannot acquire catalog writer lock: %w", err)
		}
		c := catalogJournal{file: f}
		if err = c.replay(true); err != nil {
			return err
		}
		if listen {
			return c.serveLocal(args[2], out)
		}
		return c.serveStream(in, out)
	default:
		return fmt.Errorf("unknown catalog journal command")
	}
}

func (c *catalogJournal) startup() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.poisoned {
		return map[string]any{"error": "catalog owner must reopen after uncertain write", "code": "uncertain"}
	}
	names := make([]string, 0, len(c.collections))
	for _, j := range c.collections {
		names = append(names, j.setup.Collection)
	}
	return map[string]any{"ready": true, "revision": c.revision, "recoveredTailBytes": c.recovered, "collections": names}
}

func (c *catalogJournal) serveStream(in io.Reader, out io.Writer) error {
	enc := json.NewEncoder(out)
	hello := c.startup()
	if err := enc.Encode(hello); err != nil {
		return err
	}
	if hello["ready"] != true {
		return fmt.Errorf("catalog owner must reopen after uncertain write")
	}
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 4096), maxRow+4096)
	for sc.Scan() {
		var q catalogRequest
		var reply any
		err := strictJSON(sc.Bytes(), &q)
		c.mu.Lock()
		if c.poisoned {
			err = fmt.Errorf("catalog owner must reopen after uncertain write")
		}
		if err == nil {
			reply, err = c.query(q)
		}
		poisoned := c.poisoned
		c.mu.Unlock()
		if err != nil {
			code := "invalid"
			if errors.Is(err, errConflict) {
				code = "conflict"
			} else if poisoned {
				code = "uncertain"
			}
			reply = map[string]any{"error": err.Error(), "code": code}
		}
		// Committed rows are immutable. A slow client must not hold the
		// execution lock while receiving its reply.
		if err = enc.Encode(reply); err != nil {
			return err
		}
		if poisoned {
			return fmt.Errorf("catalog stopped after uncertain write")
		}
	}
	return sc.Err()
}
