package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"unicode/utf8"
)

const journalMagic = "VINDBJ1\n"
const maxRevision = (1 << 53) - 1

var errConflict = errors.New("revision conflict")

type mutation struct {
	Put    Record          `json:"put,omitempty"`
	Delete json.RawMessage `json:"delete,omitempty"`
	Patch  *journalPatch   `json:"patch,omitempty"`
}
type journalEvent struct {
	Revision uint64        `json:"revision"`
	Setup    *journalSetup `json:"setup,omitempty"`
	Changes  []mutation    `json:"changes,omitempty"`
}
type journalSetup struct {
	Collection string   `json:"collection"`
	IDField    string   `json:"idField"`
	Indexes    []string `json:"indexes,omitempty"`
}
type journal struct {
	file            *os.File
	autoCompactPath string
	setup           journalSetup
	revision        uint64
	rows            map[string]Record
	indexes         map[string]map[string]map[string]struct{}
	poisoned        bool
	recovered       int64
	native          bool
	observe         func(journalEvent) error
	ordered         journalOrderedCache
	cursorKey       []byte
	paged           *pagedJournalBase
}
type journalRequest struct {
	Op       string          `json:"op"`
	ID       json.RawMessage `json:"id,omitempty"`
	Field    string          `json:"field,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
	Limit    int             `json:"limit,omitempty"`
	Expected *uint64         `json:"expectedRevision,omitempty"`
	Changes  []mutation      `json:"changes,omitempty"`
	Path     string          `json:"path,omitempty"`
	Range    *journalRange   `json:"range,omitempty"`
}

func strictJSON(data []byte, v any) error {
	if !utf8.Valid(data) {
		return fmt.Errorf("invalid UTF-8")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	var extra any
	if err := d.Decode(&extra); err != io.EOF {
		return fmt.Errorf("expected one JSON value")
	}
	return nil
}
func journalFrame(event journalEvent, native bool) ([]byte, error) {
	var p []byte
	var e error
	if native {
		p, e = encodeNativeEvent(event)
	} else {
		p, e = json.Marshal(event)
	}
	if e != nil {
		return nil, e
	}
	return framedJournalPayload(p)
}

func framedJournalPayload(p []byte) ([]byte, error) {
	if len(p) > maxRow {
		return nil, fmt.Errorf("transaction exceeds 16 MiB")
	}
	frame := make([]byte, 8+sha256.Size+len(p))
	n := uint32(len(p))
	binary.BigEndian.PutUint32(frame, n)
	binary.BigEndian.PutUint32(frame[4:], ^n)
	h := sha256.Sum256(p)
	copy(frame[8:], h[:])
	copy(frame[8+sha256.Size:], p)
	return frame, nil
}
func writeNewJournal(path string, r io.Reader) error {
	return publishNewFile(path, func(f *os.File) error { _, err := io.Copy(f, r); return err })
}

// The destination is linked into place only after all writes, validation and file sync.
func publishNewFile(path string, write func(*os.File) error) error {
	parent := filepath.Dir(path)
	f, e := os.CreateTemp(parent, ".vindb-journal-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if e = write(f); e != nil {
		return e
	}
	if e = syncJournal(f); e != nil {
		return e
	}
	if e = f.Close(); e != nil {
		return e
	}
	if e = os.Link(f.Name(), path); e != nil {
		return e
	}
	if e = syncDir(parent); e != nil {
		return fmt.Errorf("destination was linked, but directory sync failed; verify it before use: %w", e)
	}
	return nil
}
func validateSetup(s journalSetup) error {
	if !ident.MatchString(s.Collection) || !ident.MatchString(s.IDField) || len(s.Indexes) > 16 {
		return fmt.Errorf("invalid journal schema")
	}
	fields := map[string]bool{s.IDField: true}
	for _, f := range s.Indexes {
		if !ident.MatchString(f) || fields[f] {
			return fmt.Errorf("invalid or duplicate secondary index")
		}
		fields[f] = true
	}
	return nil
}
func initJournal(path string, s journalSetup) error {
	if e := validateSetup(s); e != nil {
		return e
	}
	b, e := journalFrame(journalEvent{Setup: &s}, true)
	if e != nil {
		return e
	}
	return writeNewJournal(path, io.MultiReader(strings.NewReader(nativeJournalMagic), bytes.NewReader(b)))
}

// An inode lock alone is insufficient: a caller may have opened a file
// just before its path was atomically replaced. Confirm identity after
// locking, before replay can repair a tail or an offline reader can copy it.
func lockCurrentJournalFile(f *os.File, path string, mode int) (os.FileInfo, error) {
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("journal must be a regular file")
	}
	if err = syscall.Flock(int(f.Fd()), mode|syscall.LOCK_NB); err != nil {
		return nil, err
	}
	if err = verifyJournalIdentity(path, st); err != nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		return nil, err
	}
	// Refresh size only after acquiring the lock. A previous writer may
	// have finished a commit between Open and Flock.
	st, err = f.Stat()
	if err != nil {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	}
	return st, err
}

func verifyJournalIdentity(path string, descriptor os.FileInfo) error {
	atPath, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("cannot confirm journal at its path: %w", err)
	}
	if !os.SameFile(descriptor, atPath) {
		return fmt.Errorf("journal was replaced before ownership could be confirmed; retry by path")
	}
	return nil
}

func openJournal(path string) (*journal, error) {
	f, e := os.OpenFile(path, os.O_RDWR|syscall.O_NONBLOCK, 0)
	if e != nil {
		return nil, e
	}
	fail := func(e error) (*journal, error) { f.Close(); return nil, e }
	if _, e = lockCurrentJournalFile(f, path, syscall.LOCK_EX); e != nil {
		return fail(fmt.Errorf("cannot acquire journal writer lock: %w", e))
	}
	j := &journal{file: f, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	if e = j.replay(true); e != nil {
		return fail(e)
	}
	return j, nil
}
func (j *journal) replay(repair bool) error {
	st, e := j.file.Stat()
	if e != nil {
		return e
	}
	magic := make([]byte, len(journalMagic))
	if _, e = j.file.ReadAt(magic, 0); e != nil || (string(magic) != journalMagic && string(magic) != nativeJournalMagic && string(magic) != checkpointMagic && string(magic) != pagedJournalMagic && string(magic) != indexedPagedMagic) {
		return fmt.Errorf("invalid journal header")
	}
	j.native = string(magic) != journalMagic
	offset := int64(len(magic))
	setup := false
	var checkpoint *journalCheckpoint
	if string(magic) == checkpointMagic {
		if j.observe != nil {
			return fmt.Errorf("checkpoint journal is already native; use compact-journal to make a new checkpoint")
		}
		checkpoint, e = readJournalCheckpoint(j.file, offset, st.Size())
		if e != nil {
			return e
		}
		offset += checkpointHeaderSize
	}
	if string(magic) == pagedJournalMagic || string(magic) == indexedPagedMagic {
		if j.observe != nil {
			return fmt.Errorf("paged journal is already native; use page-journal or compact-journal")
		}
		j.paged, e = openPagedJournalBase(j.file, st.Size(), string(magic) == indexedPagedMagic)
		if e != nil {
			return e
		}
		j.setup, j.revision = j.paged.Setup, j.paged.Revision
		for _, field := range j.setup.Indexes {
			j.indexes[field] = map[string]map[string]struct{}{}
		}
		offset, setup = j.paged.tailStart, true
	}
	for offset < st.Size() {
		hdr := make([]byte, 8+sha256.Size)
		remain := st.Size() - offset
		if checkpoint != nil {
			remain = checkpoint.end - offset
		}
		if remain < 8 {
			break
		}
		if _, e = j.file.ReadAt(hdr[:8], offset); e != nil {
			return e
		}
		n := binary.BigEndian.Uint32(hdr)
		if n == 0 || n > maxRow || binary.BigEndian.Uint32(hdr[4:]) != ^n {
			return fmt.Errorf("invalid journal frame header at byte %d", offset)
		}
		size := int64(len(hdr)) + int64(n)
		if remain < size {
			break
		}
		if j.paged != nil && offset-j.paged.tailStart+size > pagedJournalTailLimit {
			return fmt.Errorf("paged journal tail exceeds the replay limit")
		}
		if _, e = j.file.ReadAt(hdr[8:], offset+8); e != nil {
			return e
		}
		p := make([]byte, n)
		if _, e = j.file.ReadAt(p, offset+int64(len(hdr))); e != nil {
			return e
		}
		h := sha256.Sum256(p)
		if !bytes.Equal(h[:], hdr[8:]) {
			return fmt.Errorf("invalid journal checksum at byte %d", offset)
		}
		if checkpoint != nil {
			checkpoint.digest.Write(hdr)
			checkpoint.digest.Write(p)
		}
		var event journalEvent
		if j.native {
			event, e = decodeNativeEvent(p)
		} else {
			e = strictJSON(p, &event)
		}
		if e != nil {
			return e
		}
		if !setup {
			if event.Setup == nil || event.Revision != 0 || len(event.Changes) != 0 {
				return fmt.Errorf("missing journal schema")
			}
			if e = validateSetup(*event.Setup); e != nil {
				return e
			}
			j.setup = *event.Setup
			for _, field := range j.setup.Indexes {
				j.indexes[field] = map[string]map[string]struct{}{}
			}
			setup = true
		} else if checkpoint != nil {
			if e = j.applyCheckpointChunk(event, checkpoint); e != nil {
				return e
			}
		} else {
			if event.Setup != nil || event.Revision != j.revision+1 || event.Revision > maxRevision {
				return fmt.Errorf("invalid journal revision")
			}
			keys, e := j.validate(event.Changes)
			if e != nil {
				return e
			}
			j.apply(keys, event)
		}
		if j.observe != nil {
			if e = j.observe(event); e != nil {
				return e
			}
		}
		offset += size
		if checkpoint != nil && offset == checkpoint.end {
			if !bytes.Equal(checkpoint.digest.Sum(nil), checkpoint.expected[:]) {
				return fmt.Errorf("checkpoint checksum mismatch")
			}
			j.revision = checkpoint.revision
			checkpoint = nil
		}
	}
	if checkpoint != nil {
		return fmt.Errorf("incomplete journal checkpoint")
	}
	if !setup {
		return fmt.Errorf("missing journal schema")
	}
	if offset != st.Size() {
		if !repair {
			return fmt.Errorf("incomplete backup journal")
		}
		j.recovered = st.Size() - offset
		if e = j.file.Truncate(offset); e != nil {
			return e
		}
		if e = syncJournal(j.file); e != nil {
			return e
		}
	}
	if j.paged != nil {
		j.paged.tailBytes = offset - j.paged.tailStart
		if !repair {
			if e = j.paged.verifyIndexes(j.file); e != nil {
				return e
			}
		}
	}
	_, e = j.file.Seek(offset, io.SeekStart)
	return e
}
func scalarIndex(v json.RawMessage) (string, error) {
	if bytes.Equal(v, []byte("null")) || bytes.Equal(v, []byte("true")) || bytes.Equal(v, []byte("false")) {
		return string(v), nil
	}
	if len(v) > 0 && v[0] == '"' {
		var s string
		if e := json.Unmarshal(v, &s); e != nil {
			return "", e
		}
		b, _ := json.Marshal(s)
		return string(b), nil
	}
	if len(v) > 0 && (v[0] == '-' || (v[0] >= '0' && v[0] <= '9')) {
		return recordKey(v)
	}
	return "", fmt.Errorf("indexed value must be null, boolean, string, or safe integer")
}
func (j *journal) validate(ms []mutation) ([]string, error) {
	if len(ms) == 0 || len(ms) > 10000 {
		return nil, fmt.Errorf("expected 1 to 10000 changes")
	}
	keys := make([]string, len(ms))
	seen := map[string]bool{}
	for i, m := range ms {
		if m.Patch != nil || (m.Put == nil) == (m.Delete == nil) {
			return nil, fmt.Errorf("each change needs exactly one put or delete")
		}
		var v json.RawMessage
		if m.Put != nil {
			v = m.Put[j.setup.IDField]
			for f := range j.indexes {
				if a, ok := m.Put[f]; ok {
					if _, e := scalarIndex(a); e != nil {
						return nil, fmt.Errorf("field %s: %w", f, e)
					}
				}
			}
		} else {
			v = m.Delete
		}
		k, e := recordKey(v)
		if e != nil {
			return nil, e
		}
		if seen[k] {
			return nil, fmt.Errorf("duplicate ID in transaction")
		}
		seen[k] = true
		keys[i] = k
	}
	return keys, nil
}
func (j *journal) index(k string, r Record, add bool) {
	if j.paged != nil {
		return
	}
	for field, table := range j.indexes {
		if raw, ok := r[field]; ok {
			v, _ := scalarIndex(raw)
			if add {
				if table[v] == nil {
					table[v] = map[string]struct{}{}
				}
				table[v][k] = struct{}{}
			} else {
				delete(table[v], k)
				if len(table[v]) == 0 {
					delete(table, v)
				}
			}
		}
	}
}
func (j *journal) apply(keys []string, event journalEvent) {
	j.ordered = journalOrderedCache{}
	for i, k := range keys {
		j.index(k, j.rows[k], false)
		if r := event.Changes[i].Put; r != nil {
			j.rows[k] = r
			j.index(k, r, true)
		} else if j.paged != nil {
			j.rows[k] = nil // Hide an immutable base row.
		} else {
			delete(j.rows, k)
		}
	}
	j.revision = event.Revision
}
func (j *journal) transact(expected *uint64, changes []mutation) error {
	if j.poisoned {
		return fmt.Errorf("journal must be reopened after I/O failure")
	}
	if expected == nil {
		return fmt.Errorf("expected revision is required")
	}
	if *expected != j.revision {
		return errConflict
	}
	if j.revision >= maxRevision {
		return fmt.Errorf("maximum revision reached")
	}
	changes, e := j.resolvePatches(changes)
	if e != nil {
		return e
	}
	keys, e := j.validate(changes)
	if e != nil {
		return e
	}
	event := journalEvent{Revision: j.revision + 1, Changes: changes}
	b, e := journalFrame(event, j.native)
	if e != nil {
		return e
	}
	if j.paged != nil && j.paged.tailBytes+int64(len(b)) > pagedJournalTailLimit {
		if j.autoCompactPath == "" || len(b) > pagedJournalTailLimit {
			return fmt.Errorf("paged journal tail is full; close and compact into a new file")
		}
		if e = j.compactOwnedJournal(nil); e != nil {
			return e
		}
	}
	if _, e = j.file.Write(b); e != nil {
		j.poisoned = true
		return e
	}
	if e = syncJournal(j.file); e != nil {
		j.poisoned = true
		return e
	}
	j.apply(keys, event)
	if j.paged != nil {
		j.paged.tailBytes += int64(len(b))
	}
	return nil
}
func (j *journal) snapshot() (Input, error) {
	current, e := j.currentRows()
	if e != nil {
		return Input{}, e
	}
	keys := make([]string, 0, len(current))
	for k := range current {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	rows := make([]Record, 0, len(keys))
	for _, k := range keys {
		rows = append(rows, current[k])
	}
	return Input{Collection: j.setup.Collection, IDField: j.setup.IDField, Records: rows}, nil
}
func (j *journal) request(q journalRequest) (map[string]any, error) {
	if j.poisoned {
		return nil, fmt.Errorf("journal must be reopened after I/O failure")
	}
	reply := map[string]any{"revision": j.revision}
	switch q.Op {
	case "get":
		k, e := recordKey(q.ID)
		if e != nil {
			return nil, e
		}
		record, e := j.lookup(k)
		if e != nil {
			return nil, e
		}
		reply["record"] = record
	case "find":
		table, ok := j.indexes[q.Field]
		if !ok {
			return nil, fmt.Errorf("secondary index not found")
		}
		v, e := scalarIndex(q.Value)
		if e != nil {
			return nil, e
		}
		if q.Limit < 1 || q.Limit > 1000 {
			return nil, fmt.Errorf("limit must be 1 to 1000")
		}
		if j.paged != nil {
			return j.pagedFind(q.Field, v, q.Limit)
		}
		keys := make([]string, 0, len(table[v]))
		for k := range table[v] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		reply["total"] = len(keys)
		rows := []Record{}
		size := 0
		for i, k := range keys {
			if i >= q.Limit {
				break
			}
			b, e := json.Marshal(j.rows[k])
			if e != nil {
				return nil, e
			}
			if size+len(b) > maxRow {
				return nil, fmt.Errorf("query response too large; reduce limit")
			}
			size += len(b)
			rows = append(rows, j.rows[k])
		}
		reply["records"] = rows
	case "range":
		return j.rangeReply(q.Range)
	case "commit":
		if e := j.transact(q.Expected, q.Changes); e != nil {
			return nil, e
		}
		reply["revision"] = j.revision
	case "export":
		snapshot, e := j.snapshot()
		if e != nil {
			return nil, e
		}
		reply["data"] = snapshot
	case "backup":
		if q.Path == "" {
			return nil, fmt.Errorf("backup path required")
		}
		if j.paged != nil {
			verified := &journal{file: j.file, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
			if e := verified.replay(false); e != nil {
				return nil, e
			}
			if verified.revision != j.revision {
				return nil, fmt.Errorf("journal revision changed during backup")
			}
		}
		st, e := j.file.Stat()
		if e != nil {
			return nil, e
		}
		if e = writeNewJournal(q.Path, io.NewSectionReader(j.file, 0, st.Size())); e != nil {
			return nil, e
		}
	default:
		return nil, fmt.Errorf("unknown journal operation")
	}
	return reply, nil
}
func restoreJournal(source, target string) error {
	f, e := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return e
	}
	defer f.Close()
	st, e := lockCurrentJournalFile(f, source, syscall.LOCK_SH)
	if e != nil {
		return e
	}
	j := &journal{file: f, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	if e = j.replay(false); e != nil {
		return e
	}
	return writeNewJournal(target, io.NewSectionReader(f, 0, st.Size()))
}
func upgradeJournal(source, target string) (*journal, error) {
	f, e := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	if _, e = lockCurrentJournalFile(f, source, syscall.LOCK_SH); e != nil {
		return nil, e
	}
	src := &journal{file: f, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	e = publishNewFile(target, func(dst *os.File) error {
		if _, e := dst.WriteString(nativeJournalMagic); e != nil {
			return e
		}
		src.observe = func(event journalEvent) error {
			frame, e := journalFrame(event, true)
			if e != nil {
				return e
			}
			_, e = dst.Write(frame)
			return e
		}
		if e := src.replay(false); e != nil {
			return e
		}
		src.observe = nil
		verified := &journal{file: dst, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
		if e := verified.replay(false); e != nil {
			return e
		}
		if !verified.native || verified.revision != src.revision || len(verified.rows) != len(src.rows) {
			return fmt.Errorf("journal upgrade verification mismatch")
		}
		for k, old := range src.rows {
			newer, ok := verified.rows[k]
			if !ok || len(newer) != len(old) {
				return fmt.Errorf("journal upgrade record mismatch")
			}
			for field, a := range old {
				b, ok := newer[field]
				if !ok {
					return fmt.Errorf("journal upgrade field mismatch")
				}
				p, e := nativeValue(nil, a)
				if e != nil {
					return e
				}
				q, e := nativeValue(nil, b)
				if e != nil || !bytes.Equal(p, q) {
					return fmt.Errorf("journal upgrade value mismatch")
				}
			}
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	return src, nil
}

func journalCommand(args []string, in io.Reader, out io.Writer) error {
	if args[0] == "journal-compact" || args[0] == "journal-page" {
		if len(args) != 3 {
			return fmt.Errorf("expected closed source and new destination paths")
		}
		result, e := rewriteClosedJournal(args[1], args[2], args[0] == "journal-page")
		if e != nil {
			return e
		}
		return json.NewEncoder(out).Encode(result)
	}
	if args[0] == "journal-upgrade" {
		if len(args) != 3 {
			return fmt.Errorf("expected source and new journal paths")
		}
		result, e := upgradeJournal(args[1], args[2])
		if e != nil {
			return e
		}
		return json.NewEncoder(out).Encode(map[string]any{"revision": result.revision, "records": len(result.rows)})
	}
	if args[0] == "journal-restore" {
		if len(args) != 3 {
			return fmt.Errorf("expected backup and new destination paths")
		}
		return restoreJournal(args[1], args[2])
	}
	autoCompact := args[0] == "journal-serve" && len(args) == 3 && args[2] == "--auto-compact"
	if len(args) != 2 && !autoCompact {
		return fmt.Errorf("expected one journal path")
	}
	path := args[1]
	switch args[0] {
	case "journal-init":
		b, e := io.ReadAll(io.LimitReader(in, 65537))
		if e != nil {
			return e
		}
		if len(b) > 65536 {
			return fmt.Errorf("setup input too large")
		}
		var s journalSetup
		if e = strictJSON(b, &s); e != nil {
			return e
		}
		return initJournal(path, s)
	case "journal-verify":
		f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if e != nil {
			return e
		}
		defer f.Close()
		if _, e = lockCurrentJournalFile(f, path, syscall.LOCK_SH); e != nil {
			return e
		}
		j := &journal{file: f, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
		if e = j.replay(false); e != nil {
			return e
		}
		count, e := j.recordCount()
		if e != nil {
			return e
		}
		return json.NewEncoder(out).Encode(map[string]any{"revision": j.revision, "records": count})
	case "journal-serve":
		j, e := openJournal(path)
		if e != nil {
			return e
		}
		defer func() { j.file.Close() }()
		if autoCompact {
			if e = j.enableAutoCompact(path); e != nil {
				return e
			}
		}
		enc := json.NewEncoder(out)
		if e = enc.Encode(map[string]any{"ready": true, "revision": j.revision, "recoveredTailBytes": j.recovered}); e != nil {
			return e
		}
		sc := bufio.NewScanner(in)
		sc.Buffer(make([]byte, 4096), maxRow+4096)
		for sc.Scan() {
			var q journalRequest
			reply := map[string]any{}
			if e = strictJSON(sc.Bytes(), &q); e == nil {
				reply, e = j.request(q)
			}
			if e != nil {
				code := "invalid"
				if errors.Is(e, errConflict) {
					code = "conflict"
				} else if j.poisoned {
					code = "uncertain"
				}
				reply = map[string]any{"error": e.Error(), "code": code}
			}
			if e = enc.Encode(reply); e != nil {
				return e
			}
			if j.poisoned {
				return fmt.Errorf("journal stopped after uncertain write")
			}
		}
		return sc.Err()
	default:
		return fmt.Errorf("unknown journal command")
	}
}
