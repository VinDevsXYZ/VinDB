package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sort"
	"syscall"
)

const catalogCheckpointMagic = "VINDBJ7\n"
const catalogCheckpointMetaBytes = 24 + sha256.Size

type catalogCheckpoint struct {
	revision, count, size uint64
	digest                [sha256.Size]byte
}

func (m catalogCheckpoint) frame() ([]byte, error) {
	p := make([]byte, catalogCheckpointMetaBytes)
	binary.BigEndian.PutUint64(p[0:], m.revision)
	binary.BigEndian.PutUint64(p[8:], m.count)
	binary.BigEndian.PutUint64(p[16:], m.size)
	copy(p[24:], m.digest[:])
	return framedJournalPayload(p)
}

func readCatalogFrame(f *os.File, pos, end int64, limit uint32) (p []byte, next int64, err error) {
	var h [8 + sha256.Size]byte
	if end-pos < 8 {
		return nil, pos, io.ErrUnexpectedEOF
	}
	if _, err = f.ReadAt(h[:8], pos); err != nil {
		return nil, pos, err
	}
	n := binary.BigEndian.Uint32(h[:])
	if n == 0 || n > limit || binary.BigEndian.Uint32(h[4:]) != ^n {
		return nil, pos, fmt.Errorf("invalid catalog frame header at %d", pos)
	}
	next = pos + int64(len(h)) + int64(n)
	if next < pos || next > end {
		return nil, pos, io.ErrUnexpectedEOF
	}
	if _, err = f.ReadAt(h[8:], pos+8); err != nil {
		return nil, pos, err
	}
	p = make([]byte, n)
	if _, err = f.ReadAt(p, pos+int64(len(h))); err != nil {
		return nil, pos, err
	}
	sum := sha256.Sum256(p)
	if !bytes.Equal(sum[:], h[8:]) {
		return nil, pos, fmt.Errorf("catalog frame checksum mismatch at %d", pos)
	}
	return p, next, nil
}

func hashCatalogChunk(w io.Writer, p []byte) {
	var size [4]byte
	binary.BigEndian.PutUint32(size[:], uint32(len(p)))
	_, _ = w.Write(size[:])
	_, _ = w.Write(p)
}

// Load only contiguous, ordered checkpoint chunks before allowing tail repair.
// The digest binds their lengths and payloads; the revision is separately framed.
func (c *catalogJournal) loadCheckpoint(start, fileSize int64, schema []byte) (int64, error) {
	raw, pos, err := readCatalogFrame(c.file, start, fileSize, catalogCheckpointMetaBytes)
	if err != nil || len(raw) != catalogCheckpointMetaBytes {
		return start, fmt.Errorf("missing or invalid catalog checkpoint metadata")
	}
	revision := binary.BigEndian.Uint64(raw[0:])
	count := binary.BigEndian.Uint64(raw[8:])
	size := binary.BigEndian.Uint64(raw[16:])
	if revision > maxRevision || size > uint64(fileSize-pos) || (revision == 0 && (size != 0 || count != 0)) {
		return start, fmt.Errorf("invalid or incomplete catalog checkpoint")
	}
	end := pos + int64(size)
	digest := sha256.New()
	hashCatalogChunk(digest, schema)
	var observed uint64
	lastSlot, lastKey := -1, ""
	for pos < end {
		p, next, err := readCatalogFrame(c.file, pos, end, maxRow)
		if err != nil {
			return start, fmt.Errorf("catalog checkpoint: %w", err)
		}
		observed++
		ordinal, batches, err := decodeCatalogTx(p, len(c.collections))
		if err != nil || ordinal != observed || observed > count || len(batches) != 1 {
			return start, fmt.Errorf("invalid ordered catalog checkpoint chunk")
		}
		b := batches[0]
		if b.slot < lastSlot {
			return start, fmt.Errorf("checkpoint collections out of order")
		}
		if b.slot != lastSlot {
			lastSlot, lastKey = b.slot, ""
		}
		for _, m := range b.changes {
			if m.Put == nil {
				return start, fmt.Errorf("checkpoint only accepts full records")
			}
		}
		ready, err := c.prepare(batches)
		if err != nil {
			return start, err
		}
		for _, key := range ready[0].keys {
			if key <= lastKey {
				return start, fmt.Errorf("duplicate or out-of-order checkpoint ID")
			}
			lastKey = key
		}
		hashCatalogChunk(digest, p)
		c.apply(revision, ready)
		pos = next
	}
	if observed != count || !bytes.Equal(digest.Sum(nil), raw[24:]) {
		return start, fmt.Errorf("catalog checkpoint content mismatch")
	}
	c.revision = revision
	return end, nil
}

type catalogCompaction struct {
	Revision        uint64 `json:"revision"`
	Collections     int    `json:"collections"`
	Records         int    `json:"records"`
	SourceBytes     int64  `json:"sourceBytes"`
	CheckpointBytes int64  `json:"checkpointBytes"`
}

func writeCatalogCheckpoint(out *os.File, c *catalogJournal) error {
	schema := make([]journalSetup, 0, len(c.collections))
	for _, j := range c.collections {
		schema = append(schema, j.setup)
	}
	p, err := json.Marshal(schema)
	if err != nil {
		return err
	}
	if len(p) > 65536 {
		return fmt.Errorf("catalog schema exceeds checkpoint limit")
	}
	schemaFrame, err := framedJournalPayload(p)
	if err != nil {
		return err
	}
	if _, err = out.WriteString(catalogCheckpointMagic); err != nil {
		return err
	}
	if _, err = out.Write(schemaFrame); err != nil {
		return err
	}
	metaPos := int64(len(catalogCheckpointMagic) + len(schemaFrame))
	meta := catalogCheckpoint{revision: c.revision}
	placeholder, err := meta.frame()
	if err != nil {
		return err
	}
	if _, err = out.Write(placeholder); err != nil {
		return err
	}
	digest := sha256.New()
	hashCatalogChunk(digest, p)
	for slot, j := range c.collections {
		keys := make([]string, 0, len(j.rows))
		for k := range j.rows {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		batch := make([]mutation, 0, 256)
		estimated := 0
		flush := func() error {
			if len(batch) == 0 {
				return nil
			}
			meta.count++
			frame, err := encodeCatalogTx(meta.count, []catalogBatch{{slot: slot, changes: batch}})
			if err != nil {
				return err
			}
			if _, err = out.Write(frame); err != nil {
				return err
			}
			hashCatalogChunk(digest, frame[8+sha256.Size:])
			meta.size += uint64(len(frame))
			clear(batch)
			batch = batch[:0]
			estimated = 0
			return nil
		}
		for _, k := range keys {
			r := j.rows[k]
			weight := 16
			for field, value := range r {
				weight += len(field) + len(value) + 12
			}
			if len(batch) >= 256 || estimated+weight > 512<<10 {
				if err = flush(); err != nil {
					return err
				}
			}
			batch = append(batch, mutation{Put: r})
			estimated += weight
		}
		if err = flush(); err != nil {
			return err
		}
	}
	copy(meta.digest[:], digest.Sum(nil))
	final, err := meta.frame()
	if err != nil {
		return err
	}
	_, err = out.WriteAt(final, metaPos)
	return err
}

func compactCatalog(source, target string) (catalogCompaction, error) {
	var report catalogCompaction
	f, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return report, err
	}
	defer f.Close()
	st, err := lockCurrentJournalFile(f, source, syscall.LOCK_SH)
	if err != nil {
		return report, fmt.Errorf("catalog must be closed before compaction: %w", err)
	}
	c := catalogJournal{file: f}
	if err = c.replay(false); err != nil {
		return report, err
	}
	report.Revision, report.Collections, report.SourceBytes = c.revision, len(c.collections), st.Size()
	err = publishNewFile(target, func(out *os.File) error {
		if err := writeCatalogCheckpoint(out, &c); err != nil {
			return err
		}
		st, err := out.Stat()
		if err != nil {
			return err
		}
		stage := catalogJournal{file: out}
		if err = stage.replay(false); err != nil {
			return err
		}
		if stage.revision != c.revision || len(stage.collections) != len(c.collections) {
			return fmt.Errorf("catalog checkpoint verification mismatch")
		}
		for i, j := range c.collections {
			other := stage.collections[i]
			before, _ := json.Marshal(j.setup)
			after, _ := json.Marshal(other.setup)
			if !bytes.Equal(before, after) || len(other.rows) != len(j.rows) {
				return fmt.Errorf("checkpoint collection mismatch")
			}
			for id, row := range j.rows {
				restored, ok := other.rows[id]
				if !ok || len(restored) != len(row) {
					return fmt.Errorf("checkpoint lost a row or field")
				}
				for key, raw := range row {
					if !bytes.Equal(raw, restored[key]) {
						// Native text may canonically escape the same content.
						a, e1 := json.Marshal(raw)
						b, e2 := json.Marshal(restored[key])
						if e1 != nil || e2 != nil || !bytes.Equal(a, b) {
							return fmt.Errorf("checkpoint field did not round-trip")
						}
					}
				}
			}
			report.Records += len(j.rows)
		}
		report.CheckpointBytes = st.Size()
		return nil
	})
	return report, err
}
