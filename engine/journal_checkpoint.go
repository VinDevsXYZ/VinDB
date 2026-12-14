package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"hash"
	"io"
	"os"
	"reflect"
	"slices"
	"sort"
	"syscall"
)

const checkpointMagic = "VINDBJ3\n"
const checkpointHeaderSize = 16 + sha256.Size
const checkpointChunkTarget = 256 << 10

// A J3 header binds the base revision and prefix length to the ordered setup
// and live-record frames. Only bytes beyond that prefix can be tail-repaired.
type journalCheckpoint struct {
	revision uint64
	end      int64
	expected [sha256.Size]byte
	digest   hash.Hash
	lastKey  string
}

func readJournalCheckpoint(f *os.File, off, size int64) (*journalCheckpoint, error) {
	h := make([]byte, checkpointHeaderSize)
	if _, err := f.ReadAt(h, off); err != nil {
		return nil, fmt.Errorf("incomplete journal checkpoint header: %w", err)
	}
	rev, length := binary.BigEndian.Uint64(h), binary.BigEndian.Uint64(h[8:])
	start := off + checkpointHeaderSize
	if rev > maxRevision || length == 0 || start > size || length > uint64(size-start) {
		return nil, fmt.Errorf("invalid journal checkpoint bounds")
	}
	c := &journalCheckpoint{revision: rev, end: start + int64(length), digest: sha256.New()}
	copy(c.expected[:], h[16:])
	c.digest.Write(h[:16])
	return c, nil
}

func (j *journal) applyCheckpointChunk(event journalEvent, c *journalCheckpoint) error {
	if event.Setup != nil || event.Revision != 0 || c.revision == 0 {
		return fmt.Errorf("invalid checkpoint record frame")
	}
	keys, err := j.validate(event.Changes)
	if err != nil {
		return err
	}
	for i, k := range keys {
		if event.Changes[i].Put == nil || k <= c.lastKey {
			return fmt.Errorf("invalid or unordered checkpoint record")
		}
		c.lastKey = k
	}
	j.apply(keys, event)
	return nil
}

type journalCompaction struct {
	Revision        uint64 `json:"revision"`
	Records         int    `json:"records"`
	SourceBytes     int64  `json:"sourceBytes"`
	CheckpointBytes int64  `json:"checkpointBytes"`
}

func writeJournalCheckpoint(dst *os.File, src *journal) error {
	if _, err := dst.WriteString(checkpointMagic); err != nil {
		return err
	}
	h := make([]byte, checkpointHeaderSize)
	if _, err := dst.Write(h); err != nil {
		return err
	}
	setup, err := journalFrame(journalEvent{Setup: &src.setup}, true)
	if err != nil {
		return err
	}
	if _, err = dst.Write(setup); err != nil {
		return err
	}
	keys := make([]string, 0, len(src.rows))
	for k := range src.rows {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var body []byte
	var count uint64
	flush := func() error {
		if count == 0 {
			return nil
		}
		payload := nativeU([]byte{1, 0}, count)
		payload = append(payload, body...)
		frame, err := framedJournalPayload(payload)
		if err != nil {
			return err
		}
		if _, err = dst.Write(frame); err != nil {
			return err
		}
		body = body[:0]
		count = 0
		return nil
	}
	for _, k := range keys {
		row, err := appendNativePut(nil, src.rows[k])
		if err != nil {
			return err
		}
		if count == 10000 || (count != 0 && len(body)+len(row)+4 > checkpointChunkTarget) {
			if err = flush(); err != nil {
				return err
			}
		}
		body = append(body, row...)
		count++
	}
	if err = flush(); err != nil {
		return err
	}
	end, err := dst.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	start := int64(len(checkpointMagic) + checkpointHeaderSize)
	binary.BigEndian.PutUint64(h, src.revision)
	binary.BigEndian.PutUint64(h[8:], uint64(end-start))
	sum := sha256.New()
	sum.Write(h[:16])
	if n, err := io.Copy(sum, io.NewSectionReader(dst, start, end-start)); err != nil {
		return err
	} else if n != end-start {
		return io.ErrUnexpectedEOF
	}
	copy(h[16:], sum.Sum(nil))
	_, err = dst.WriteAt(h, int64(len(checkpointMagic)))
	return err
}

func compactJournal(source, target string) (journalCompaction, error) {
	return rewriteClosedJournal(source, target, false)
}

func rewriteClosedJournal(source, target string, paged bool) (journalCompaction, error) {
	var result journalCompaction
	f, err := os.OpenFile(source, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return result, err
	}
	defer f.Close()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		return result, fmt.Errorf("close the journal before compacting: %w", err)
	}
	st, err := f.Stat()
	if err != nil {
		return result, err
	}
	if !st.Mode().IsRegular() {
		return result, fmt.Errorf("journal must be a regular file")
	}
	src := &journal{file: f, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	if err = src.replay(false); err != nil {
		return result, err
	}
	if paged && len(src.setup.Indexes) != 0 {
		return result, fmt.Errorf("paged journals do not support secondary indexes")
	}
	current, err := src.currentRows()
	if err != nil {
		return result, err
	}
	result = journalCompaction{Revision: src.revision, Records: len(current), SourceBytes: st.Size()}
	err = publishNewFile(target, func(dst *os.File) error {
		if paged {
			err = writePagedJournal(dst, src.setup, src.revision, current)
		} else {
			err = writeJournalCheckpoint(dst, &journal{setup: src.setup, revision: src.revision, rows: current})
		}
		if err != nil {
			return err
		}
		verified := &journal{file: dst, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
		if err := verified.replay(false); err != nil {
			return err
		}
		actual, err := verified.currentRows()
		if err != nil {
			return err
		}
		if !verified.native || verified.revision != src.revision || verified.setup.Collection != src.setup.Collection || verified.setup.IDField != src.setup.IDField || !slices.Equal(verified.setup.Indexes, src.setup.Indexes) ||
			len(actual) != len(current) || !reflect.DeepEqual(verified.indexes, src.indexes) {
			return fmt.Errorf("compacted journal verification failed")
		}
		for k, old := range current {
			got, ok := actual[k]
			if !ok || len(got) != len(old) {
				return fmt.Errorf("compacted record mismatch")
			}
			for field, a := range old {
				b, ok := got[field]
				if !ok {
					return fmt.Errorf("compacted field missing")
				}
				x, err := nativeValue(nil, a)
				if err != nil {
					return err
				}
				y, err := nativeValue(nil, b)
				if err != nil || !bytes.Equal(x, y) {
					return fmt.Errorf("compacted value mismatch")
				}
			}
		}
		info, err := dst.Stat()
		if err != nil {
			return err
		}
		result.CheckpointBytes = info.Size()
		return nil
	})
	return result, err
}
