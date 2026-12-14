package main

// P3 keeps the complete P2 logical body. Per-page end offsets are covered by
// the manifest hash; each decoded page must match the original P2 digest.
import (
	"bytes"
	"compress/flate"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"io"
)

const packCompressedMagic = "VINDBP3\n"

func compressPaged(data []byte) ([]byte, error) {
	body, _, err := unwrapPaged(data)
	if err != nil {
		return nil, err
	}
	pages := (len(body) + packPage - 1) / packPage
	digestEnd := 16 + pages*sha256.Size
	manifestEnd := len(data) - len(body) - sha256.Size
	result := make(packBuffer, 0, min(packLimit, len(data)))
	result = append(result, packCompressedMagic...)
	result = append(result, data[8:digestEnd]...)
	result = append(result, make([]byte, pages*4)...)
	result = append(result, data[digestEnd:manifestEnd]...)
	rootAt := len(result)
	result = append(result, make([]byte, sha256.Size)...)
	payloadAt := len(result)
	var temp bytes.Buffer
	w, err := flate.NewWriter(&temp, flate.BestSpeed)
	if err != nil {
		return nil, err
	}
	for i, from := 0, 0; from < len(body); i, from = i+1, from+packPage {
		page := body[from:min(from+packPage, len(body))]
		temp.Reset()
		w.Reset(&temp)
		if _, err := w.Write(page); err != nil {
			return nil, err
		}
		if err := w.Close(); err != nil {
			return nil, err
		}
		// Don't add a decompress step for negligible one-page savings.
		if temp.Len()+16 < len(page) {
			page = temp.Bytes()
		}
		if len(result)+len(page) >= len(data) {
			return nil, fmt.Errorf("P3 would not reduce this snapshot; retain the original P2")
		}
		result = append(result, page...)
		binary.LittleEndian.PutUint32(result[digestEnd+4*i:], uint32(len(result)-payloadAt))
	}
	root := sha256.Sum256(result[:rootAt])
	copy(result[rootAt:], root[:])
	return result, nil
}

func unwrapCompressedPaged(data []byte) (body, fences []byte, err error) {
	if len(data) < 16 || len(data) > packLimit || string(data[:8]) != packCompressedMagic {
		return nil, nil, fmt.Errorf("invalid VINDBP3 header")
	}
	size, n := int(binary.LittleEndian.Uint32(data[8:])), int(binary.LittleEndian.Uint32(data[12:]))
	if size < 8 || size > packLimit || n < 0 || n > (packRows+packBlock-1)/packBlock+128 {
		return nil, nil, fmt.Errorf("invalid packed manifest counts")
	}
	pages := (size + packPage - 1) / packPage
	indexStart := 16 + pages*sha256.Size
	fenceStart := indexStart + pages*4
	rootAt := fenceStart + n*4
	payloadAt := rootAt + sha256.Size
	// P3 can only be emitted when smaller than a legal P2 equivalent.
	if payloadAt > len(data) || size+rootAt-pages*4+sha256.Size > packLimit ||
		len(data) >= size+rootAt-pages*4+sha256.Size {
		return nil, nil, fmt.Errorf("invalid compressed manifest size")
	}
	root := sha256.Sum256(data[:rootAt])
	if !bytes.Equal(data[rootAt:payloadAt], root[:]) {
		return nil, nil, fmt.Errorf("packed manifest checksum mismatch")
	}
	stored := data[payloadAt:]
	var previous int
	for i := 0; i < pages; i++ {
		end := int(binary.LittleEndian.Uint32(data[indexStart+4*i:]))
		want := min(packPage, size-i*packPage)
		if end <= previous || end > len(stored) || end-previous > want {
			return nil, nil, fmt.Errorf("invalid stored page bounds")
		}
		previous = end
	}
	if previous != len(stored) {
		return nil, nil, fmt.Errorf("trailing compressed snapshot bytes")
	}
	body = make([]byte, size)
	previous = 0
	for i := 0; i < pages; i++ {
		end := int(binary.LittleEndian.Uint32(data[indexStart+4*i:]))
		decoded := body[i*packPage : min((i+1)*packPage, size)]
		if err := expandPage(decoded, stored[previous:end]); err != nil {
			return nil, nil, fmt.Errorf("packed page %d: %w", i, err)
		}
		digest := sha256.Sum256(decoded)
		at := 16 + i*sha256.Size
		if !bytes.Equal(digest[:], data[at:at+sha256.Size]) {
			return nil, nil, fmt.Errorf("packed page %d checksum mismatch", i)
		}
		previous = end
	}
	return body, data[fenceStart:rootAt], nil
}

func expandPage(decoded, stored []byte) error {
	if len(decoded) == len(stored) {
		copy(decoded, stored)
		return nil
	}
	input := bytes.NewReader(stored)
	r := flate.NewReader(input)
	defer r.Close()
	if _, err := io.ReadFull(r, decoded); err != nil {
		return fmt.Errorf("invalid compressed page length")
	}
	var tail [1]byte
	if n, err := io.ReadFull(r, tail[:]); n != 0 || err != io.EOF || input.Len() != 0 {
		return fmt.Errorf("invalid compressed page length or trailing data")
	}
	return nil
}

// Expanding restores the exact verified P2 layout, including index fences.
func decompressPaged(data []byte) ([]byte, error) {
	body, originalFences, err := unwrapCompressedPaged(data)
	if err != nil {
		return nil, err
	}
	fences := make([]uint32, len(originalFences)/4)
	for i := range fences {
		fences[i] = binary.LittleEndian.Uint32(originalFences[i*4:])
	}
	return wrapPaged(body, fences)
}
