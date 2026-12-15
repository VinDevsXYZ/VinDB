package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
)

const packJumpMagic = "VINDBP4\n"
const packJumpHeader = 24
const packJumpStride = 64

// listDictionaryJumps derives the directory from the encoded body, not the
// input records. The Node reader and Go verifier follow identical bounds.
func listDictionaryJumps(body []byte) (count, end int, starts []uint32, err error) {
	if len(body) < 8 {
		return 0, 0, nil, fmt.Errorf("truncated dictionary header")
	}
	count = int(binary.LittleEndian.Uint32(body[4:]))
	if count < 0 || count > packRows || count > (len(body)-8)/5 {
		return 0, 0, nil, fmt.Errorf("invalid dictionary count")
	}
	starts = make([]uint32, 0, (count+packJumpStride-1)/packJumpStride)
	pos := 8
	for i := 0; i < count; i++ {
		if i%packJumpStride == 0 {
			starts = append(starts, uint32(pos))
		}
		if pos > len(body)-4 {
			return 0, 0, nil, fmt.Errorf("truncated dictionary jump entry")
		}
		n := int(binary.LittleEndian.Uint32(body[pos:]))
		if n < 1 || n > 1024 || n > len(body)-4-pos {
			return 0, 0, nil, fmt.Errorf("invalid dictionary jump entry")
		}
		pos += 4 + n
	}
	return count, pos, starts, nil
}

func wrapJumpPaged(body []byte, fences []uint32) ([]byte, error) {
	count, dictionaryEnd, jumps, err := listDictionaryJumps(body)
	if err != nil {
		return nil, err
	}
	pages := (len(body) + packPage - 1) / packPage
	size := packJumpHeader + pages*sha256.Size + (len(fences)+len(jumps))*4 + sha256.Size + len(body)
	if size > packLimit {
		return nil, fmt.Errorf("indexed snapshot exceeds 256 MiB")
	}
	out := make([]byte, 0, size)
	out = append(out, packJumpMagic...)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(body)))
	out = binary.LittleEndian.AppendUint32(out, uint32(len(fences)))
	out = binary.LittleEndian.AppendUint32(out, uint32(count))
	out = binary.LittleEndian.AppendUint32(out, uint32(dictionaryEnd))
	for start := 0; start < len(body); start += packPage {
		sum := sha256.Sum256(body[start:min(start+packPage, len(body))])
		out = append(out, sum[:]...)
	}
	for _, fence := range fences {
		out = binary.LittleEndian.AppendUint32(out, fence)
	}
	for _, jump := range jumps {
		out = binary.LittleEndian.AppendUint32(out, jump)
	}
	sum := sha256.Sum256(out)
	out = append(out, sum[:]...)
	return append(out, body...), nil
}

func unwrapJumpPaged(data []byte) (body, fences []byte, err error) {
	if len(data) < packJumpHeader || len(data) > packLimit || string(data[:8]) != packJumpMagic {
		return nil, nil, fmt.Errorf("invalid VINDBP4 header")
	}
	bodyBytes, fenceCount := binary.LittleEndian.Uint32(data[8:]), binary.LittleEndian.Uint32(data[12:])
	count, end := binary.LittleEndian.Uint32(data[16:]), binary.LittleEndian.Uint32(data[20:])
	if bodyBytes < 8 || bodyBytes > packLimit || fenceCount > (packRows+packBlock-1)/packBlock+128 ||
		count > packRows || end < 8 || end > bodyBytes {
		return nil, nil, fmt.Errorf("invalid dictionary manifest counts")
	}
	pages := (int(bodyBytes) + packPage - 1) / packPage
	jumps := (int(count) + packJumpStride - 1) / packJumpStride
	fenceStart := packJumpHeader + pages*sha256.Size
	jumpStart := fenceStart + int(fenceCount)*4
	rootStart := jumpStart + jumps*4
	bodyStart := rootStart + sha256.Size
	if len(data) != bodyStart+int(bodyBytes) {
		return nil, nil, fmt.Errorf("invalid dictionary manifest size")
	}
	sum := sha256.Sum256(data[:rootStart])
	if !bytes.Equal(sum[:], data[rootStart:bodyStart]) {
		return nil, nil, fmt.Errorf("dictionary manifest checksum mismatch")
	}
	body = data[bodyStart:]
	for i := 0; i < pages; i++ {
		offset := i * packPage
		digest := sha256.Sum256(body[offset:min(offset+packPage, len(body))])
		slot := packJumpHeader + i*sha256.Size
		if !bytes.Equal(digest[:], data[slot:slot+sha256.Size]) {
			return nil, nil, fmt.Errorf("packed page %d checksum mismatch", i)
		}
	}
	actualCount, actualEnd, actualJumps, err := listDictionaryJumps(body)
	if err != nil {
		return nil, nil, err
	}
	if int(count) != actualCount || int(end) != actualEnd {
		return nil, nil, fmt.Errorf("dictionary manifest does not match body")
	}
	for i, jump := range actualJumps {
		if jump != binary.LittleEndian.Uint32(data[jumpStart+i*4:]) {
			return nil, nil, fmt.Errorf("dictionary jump %d does not match body", i)
		}
	}
	return body, data[fenceStart:jumpStart], nil
}
