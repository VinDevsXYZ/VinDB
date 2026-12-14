package main

// VDR1 is an opt-in, self-repairing copy. No parser guesses missing values.
// Frame hashes locate valid survivors after a deletion shifts later bytes;
// the original SHA-256 is the final authority on the reconstructed stream.

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"syscall"
)

const (
	vdrMagic  = "VINDBR1\n"
	vdrMarker = "VDRFRM1\n"
	vdrBlock  = 4096
	vdrLanes  = 8
	vdrMax    = 1 << 30
	// magic, kind, unpadded size, full source digest, manifest digest.
	vdrMeta = 8 + 1 + 8 + sha256.Size*2
	// marker, logical frame index, checksum of manifest binding + index + payload.
	vdrPrefix = 8 + 4 + sha256.Size
)

type protection struct {
	Kind           string `json:"kind"`
	Bytes          int64  `json:"bytes"`
	SHA256         string `json:"sha256"`
	ChunkBytes     int    `json:"chunkBytes"`
	DataChunks     int    `json:"dataChunks"`
	ParityChunks   int    `json:"parityChunks"`
	ArchiveBytes   int64  `json:"archiveBytes"`
	ValidManifests int    `json:"validManifests"`
	Recovered      []int  `json:"recoveredChunks"`
	LostParity     []int  `json:"missingParity"`
	Codec          string `json:"codec,omitempty"`
	EncodedBytes   int64  `json:"encodedBytes,omitempty"`
}

func describeProtection(meta []byte) (protection, error) {
	size := binary.BigEndian.Uint64(meta[9:17])
	if size > vdrMax || meta[8] > 3 {
		return protection{}, fmt.Errorf("invalid VDR1 size or kind")
	}
	blocks := (int(size) + vdrBlock - 1) / vdrBlock
	stripes := (blocks + vdrLanes - 1) / vdrLanes
	return protection{
		Kind: []string{"bytes", "journal", "compact-bytes", "compact-journal"}[meta[8]], Bytes: int64(size), SHA256: hex.EncodeToString(meta[17:49]),
		ChunkBytes: min(vdrBlock, max(1, int(size))), DataChunks: blocks, ParityChunks: stripes,
		Recovered: []int{}, LostParity: []int{},
	}, nil
}

func readManifest(src *os.File, offset int64) []byte {
	var b [vdrMeta]byte
	if offset < 0 {
		return nil
	}
	if _, err := src.ReadAt(b[:], offset); err != nil || string(b[:8]) != vdrMagic {
		return nil
	}
	sum := sha256.Sum256(b[:49])
	if !bytes.Equal(b[49:], sum[:]) {
		return nil
	}
	return b[:]
}

func manifestPair(src *os.File) ([]byte, protection, int64, int64, error) {
	var result protection
	info, err := src.Stat()
	if err != nil {
		return nil, result, 0, 0, err
	}
	start, end := int64(0), info.Size()
	if end > vdrMax*5/4 {
		return nil, result, 0, 0, fmt.Errorf("VDR1 archive exceeds limit")
	}
	head := readManifest(src, 0)
	tail := readManifest(src, end-vdrMeta)
	if head == nil && tail == nil {
		return nil, result, 0, 0, fmt.Errorf("unrecoverable: both VDR1 manifests are missing or damaged")
	}
	if head != nil && tail != nil && !bytes.Equal(head, tail) {
		return nil, result, 0, 0, fmt.Errorf("unrecoverable: conflicting VDR1 manifests")
	}
	meta := head
	if meta == nil {
		meta = tail
	}
	result, err = describeProtection(meta)
	if err != nil {
		return nil, result, 0, 0, err
	}
	result.ArchiveBytes = end
	if head != nil {
		result.ValidManifests++
		start += vdrMeta
	}
	if tail != nil && end-start >= vdrMeta {
		result.ValidManifests++
		end -= vdrMeta
	}
	return meta, result, start, end, nil
}

func frameHash(meta, frame []byte) []byte {
	h := sha256.New()
	h.Write(meta[49:])
	h.Write(frame[8:12])
	h.Write(frame[vdrPrefix:])
	return h.Sum(nil)
}

func xorBytes(dst, src []byte) {
	for i, b := range src {
		dst[i] ^= b
	}
}

// Physical order is metadata, all parity, all data, metadata. Adjacent data
// chunks belong to different stripes whenever there is more than one stripe.
func writeProtection(src, dst *os.File, size int64, isJournal bool) error {
	if isJournal {
		if err := verifyClosedJournal(src); err != nil {
			return fmt.Errorf("cannot protect invalid journal: %w", err)
		}
		return writeProtectionKind(src, dst, size, 1)
	}
	return writeProtectionKind(src, dst, size, 0)
}
func writeProtectionKind(src, dst *os.File, size int64, kind byte) error {
	if size < 0 || size > vdrMax || kind > 3 {
		return fmt.Errorf("protected source exceeds 1 GiB")
	}
	var meta [vdrMeta]byte
	copy(meta[:], vdrMagic)
	meta[8] = kind
	binary.BigEndian.PutUint64(meta[9:17], uint64(size))
	h := sha256.New()
	if _, err := io.CopyN(h, io.NewSectionReader(src, 0, size), size); err != nil {
		return err
	}
	copy(meta[17:49], h.Sum(nil))
	sum := sha256.Sum256(meta[:49])
	copy(meta[49:], sum[:])
	p, err := describeProtection(meta[:])
	if err != nil {
		return err
	}
	if _, err = dst.WriteAt(meta[:], 0); err != nil {
		return err
	}
	frame := make([]byte, vdrPrefix+p.ChunkBytes)
	copy(frame, vdrMarker)
	payload := frame[vdrPrefix:]
	parity := make([]byte, p.ChunkBytes)
	emit := func(logical, physical int) error {
		binary.BigEndian.PutUint32(frame[8:12], uint32(logical))
		copy(frame[12:vdrPrefix], frameHash(meta[:], frame))
		_, e := dst.WriteAt(frame, vdrMeta+int64(physical)*int64(len(frame)))
		return e
	}
	for stripe := 0; stripe < p.ParityChunks; stripe++ {
		clear(parity)
		for i := stripe; i < p.DataChunks; i += p.ParityChunks {
			off := int64(i) * int64(p.ChunkBytes)
			n := min(size-off, int64(p.ChunkBytes))
			clear(payload)
			if _, err = src.ReadAt(payload[:n], off); err != nil {
				return err
			}
			xorBytes(parity, payload)
			if err = emit(i, p.ParityChunks+i); err != nil {
				return err
			}
		}
		copy(payload, parity)
		if err = emit(p.DataChunks+stripe, stripe); err != nil {
			return err
		}
	}
	_, err = dst.WriteAt(meta[:], vdrMeta+int64(p.DataChunks+p.ParityChunks)*int64(len(frame)))
	return err
}

// Scan forward for the next independently verified frame, rather than trusting
// offsets after damage. Retain just offsets, not the entire archive, in memory.
func frameLocations(src *os.File, meta []byte, p protection, start, end int64) ([]int64, error) {
	count := p.DataChunks + p.ParityChunks
	locations := make([]int64, count) // a payload always starts at offset >= vdrPrefix
	length := vdrPrefix + p.ChunkBytes
	reader := bufio.NewReaderSize(io.NewSectionReader(src, start, end-start), 64<<10)
	marker := []byte(vdrMarker)
	budget := count*4 + 4096
	for pos := start; pos <= end-int64(length); {
		frame, err := reader.Peek(length)
		if err != nil {
			return nil, err
		}
		skip := 0
		if bytes.HasPrefix(frame, marker) {
			budget--
			if budget < 0 {
				return nil, fmt.Errorf("too many invalid VDR1 markers")
			}
			id := int(binary.BigEndian.Uint32(frame[8:12]))
			if id >= 0 && id < count && bytes.Equal(frameHash(meta, frame), frame[12:vdrPrefix]) {
				if locations[id] != 0 {
					return nil, fmt.Errorf("ambiguous VDR1 archive: duplicate frame %d", id)
				}
				locations[id] = pos + vdrPrefix
				skip = length
			}
		}
		if skip == 0 {
			next := bytes.Index(frame[1:], marker)
			if next < 0 {
				skip = length - len(marker) + 1
			} else {
				skip = next + 1
			}
		}
		if _, err = reader.Discard(skip); err != nil {
			return nil, err
		}
		pos += int64(skip)
	}
	return locations, nil
}

func readProtection(src *os.File, dst io.Writer) (protection, error) {
	meta, p, start, end, err := manifestPair(src)
	if err != nil {
		return p, err
	}
	loc, err := frameLocations(src, meta, p, start, end)
	if err != nil {
		return p, err
	}
	for stripe := 0; stripe < p.ParityChunks; stripe++ {
		if loc[p.DataChunks+stripe] == 0 {
			p.LostParity = append(p.LostParity, stripe)
		}
		missing := -1
		for i := stripe; i < p.DataChunks; i += p.ParityChunks {
			if loc[i] != 0 {
				continue
			}
			if missing != -1 || loc[p.DataChunks+stripe] == 0 {
				return p, fmt.Errorf("unrecoverable stripe %d: multiple chunks missing or damaged; use an independent backup", stripe)
			}
			missing = i
		}
		if missing != -1 {
			p.Recovered = append(p.Recovered, missing)
		}
	}
	block := make([]byte, p.ChunkBytes)
	peer := make([]byte, p.ChunkBytes)
	h := sha256.New()
	out := io.MultiWriter(h, dst)
	for i := 0; i < p.DataChunks; i++ {
		if loc[i] != 0 {
			if _, err = src.ReadAt(block, loc[i]); err != nil {
				return p, err
			}
		} else {
			stripe := i % p.ParityChunks
			if _, err = src.ReadAt(block, loc[p.DataChunks+stripe]); err != nil {
				return p, err
			}
			for k := stripe; k < p.DataChunks; k += p.ParityChunks {
				if k == i {
					continue
				}
				if _, err = src.ReadAt(peer, loc[k]); err != nil {
					return p, err
				}
				xorBytes(block, peer)
			}
		}
		n := min(p.Bytes-int64(i)*int64(p.ChunkBytes), int64(p.ChunkBytes))
		if _, err = out.Write(block[:n]); err != nil {
			return p, err
		}
	}
	if !bytes.Equal(h.Sum(nil), meta[17:49]) {
		return p, fmt.Errorf("unrecoverable: reconstructed SHA-256 does not match the source")
	}
	return p, nil
}

func verifyClosedJournal(src *os.File) error {
	j := &journal{file: src, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	return j.replay(false)
}

func protectionCommand(args []string, out io.Writer) error {
	checking := args[0] == "check-protected"
	if (checking && len(args) != 2) || (!checking && len(args) != 3) {
		return fmt.Errorf("usage: vindb protect|protect-journal|protect-compact|protect-journal-compact|recover INPUT NEW_FILE, or vindb check-protected INPUT")
	}
	src, err := os.OpenFile(args[1], os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer src.Close()
	if err = syscall.Flock(int(src.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("cannot lock source; use a closed file or backup: %w", err)
	}
	info, err := src.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("protected source must be a regular file")
	}
	var p protection
	if checking {
		p, err = restoreProtection(src, nil)
	} else {
		err = publishNewFile(args[2], func(dst *os.File) error {
			if args[0] == "recover" {
				result, e := restoreProtection(src, dst)
				if e != nil {
					return e
				}
				p = result
				return nil
			}
			var e error
			if args[0] == "protect-compact" || args[0] == "protect-journal-compact" {
				e = writeCompactProtection(src, dst, info.Size(), args[0] == "protect-journal-compact")
			} else {
				e = writeProtection(src, dst, info.Size(), args[0] == "protect-journal")
			}
			if e != nil {
				return e
			}
			// Verify staged bytes, including every parity frame, before publication.
			result, e := restoreProtection(dst, nil)
			if e != nil {
				return e
			}
			if len(result.Recovered) != 0 || len(result.LostParity) != 0 || result.ValidManifests != 2 {
				return fmt.Errorf("staged archive failed integrity check")
			}
			after, e := src.Stat()
			if e != nil {
				return e
			}
			if info.Size() != after.Size() || !info.ModTime().Equal(after.ModTime()) {
				return fmt.Errorf("source changed while protection was being built")
			}
			p = result
			return nil
		})
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(p)
}
