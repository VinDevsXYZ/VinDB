package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const vdonStreamMagic = "VDON-STREAM 1\n"
const vdonStreamRawLimit = 1 << 20
const vdonStreamFrameLimit = 8 << 20
const vdonStreamRowsPerFrame = 8192
const vdonStreamFrameSlots = 256 << 10
const vdonStreamControlLine = 96

// A stream is an ordered sequence of bounded, independently decodable VDON
// catalogs, not a materialized database collection. IDs may repeat across
// frames; split on a repeated ID to keep each catalog valid.
func encodeVDONStream(in io.Reader, out io.Writer, collection, id string) error {
	if !largeNameOK(collection, id) {
		return fmt.Errorf("invalid stream collection or ID field")
	}
	if _, err := io.WriteString(out, vdonStreamMagic); err != nil {
		return err
	}
	x := Input{Collection: collection, IDField: id, Records: make([]Record, 0, vdonStreamRowsPerFrame)}
	ids := make(map[string]bool, vdonStreamRowsPerFrame)
	total := sha256.New()
	fields := make(map[string]bool)
	rawBytes := 0
	flush := func() error {
		if len(x.Records) == 0 {
			return nil
		}
		var payload bytes.Buffer
		if err := writePositionalPatterns(&payload, []Input{x}); err != nil {
			return err
		}
		if payload.Len() > vdonStreamFrameLimit {
			return fmt.Errorf("VDON stream frame exceeds wire limit")
		}
		sum := sha256.Sum256(payload.Bytes())
		if _, err := fmt.Fprintf(out, "frame %d %x\n", payload.Len(), sum); err != nil {
			return err
		}
		if _, err := io.Copy(out, &payload); err != nil {
			return err
		}
		total.Write(sum[:])
		clear(x.Records)
		x.Records = x.Records[:0]
		clear(ids)
		clear(fields)
		rawBytes = 0
		return nil
	}
	if err := scanLargeRows(in, id, func(raw []byte, key string, row Record) error {
		if len(raw) > vdonStreamRawLimit {
			return fmt.Errorf("NDJSON row exceeds VDON stream input limit")
		}
		width := len(fields)
		for field := range row {
			if !fields[field] {
				width++
			}
		}
		if len(row) > positionalColumnLimit {
			return fmt.Errorf("too many columns in VDON stream row")
		}
		if len(x.Records) == vdonStreamRowsPerFrame || rawBytes+len(raw) > vdonStreamRawLimit ||
			ids[key] || width > positionalColumnLimit || width*(len(x.Records)+1) > vdonStreamFrameSlots {
			if err := flush(); err != nil {
				return err
			}
		}
		ids[key] = true
		for field := range row {
			fields[field] = true
		}
		rawBytes += len(raw)
		x.Records = append(x.Records, row)
		return nil
	}); err != nil {
		return err
	}
	if err := flush(); err != nil {
		return err
	}
	_, err := fmt.Fprintf(out, "end %x\n", total.Sum(nil))
	return err
}

func decodeVDONStream(in io.Reader, out io.Writer) error {
	return decodeVDONStreamSchema(in, out, "", "")
}

func decodeVDONStreamSchema(in io.Reader, out io.Writer, collection, id string) error {
	r := bufio.NewReaderSize(in, 64<<10)
	line := func() (string, error) {
		b, err := r.ReadSlice('\n')
		if err != nil || len(b) > vdonStreamControlLine {
			return "", fmt.Errorf("missing or invalid VDON stream control line")
		}
		return string(b[:len(b)-1]), nil
	}
	header, err := line()
	if err != nil || header+"\n" != vdonStreamMagic {
		return fmt.Errorf("expected VDON stream header")
	}
	w := bufio.NewWriterSize(out, 64<<10)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	total := sha256.New()
	var schema Input
	var payload []byte
	for {
		control, err := line()
		if err != nil {
			return err
		}
		if end, ok := strings.CutPrefix(control, "end "); ok {
			if end != hex.EncodeToString(total.Sum(nil)) {
				return fmt.Errorf("VDON stream footer checksum mismatch")
			}
			if _, err := r.ReadByte(); err != io.EOF {
				return fmt.Errorf("unexpected data after VDON stream footer")
			}
			return w.Flush()
		}
		frame, ok := strings.CutPrefix(control, "frame ")
		nText, hash, split := strings.Cut(frame, " ")
		n, err := strconv.Atoi(nText)
		if !ok || !split || err != nil || n <= 0 || n > vdonStreamFrameLimit || len(hash) != 2*sha256.Size {
			return fmt.Errorf("invalid VDON stream frame header")
		}
		if cap(payload) < n {
			payload = make([]byte, n)
		}
		payload = payload[:n]
		if _, err := io.ReadFull(r, payload); err != nil {
			return fmt.Errorf("truncated VDON stream frame: %w", err)
		}
		sum := sha256.Sum256(payload)
		if hash != hex.EncodeToString(sum[:]) {
			return fmt.Errorf("VDON stream frame checksum mismatch")
		}
		total.Write(sum[:])
		budget := scriptBudget{bytes: 16 << 20, values: 256 << 10, scanned: 32 << 20}
		catalog, err := readCatalogBounded(bytes.NewReader(payload), &budget)
		if err != nil {
			return fmt.Errorf("invalid VDON stream frame: %w", err)
		}
		if len(catalog) != 1 || len(catalog[0].Records) == 0 || len(catalog[0].Records) > vdonStreamRowsPerFrame {
			return fmt.Errorf("invalid VDON stream frame rows or collections")
		}
		x := catalog[0]
		if collection != "" && (x.Collection != collection || x.IDField != id) {
			return fmt.Errorf("VDON stream schema differs from requested snapshot")
		}
		if schema.Collection != "" && (schema.Collection != x.Collection || schema.IDField != x.IDField) {
			return fmt.Errorf("VDON stream frame changed collection or ID field")
		}
		schema.Collection, schema.IDField = x.Collection, x.IDField
		for _, row := range x.Records {
			if err := encoder.Encode(row); err != nil {
				return err
			}
		}
	}
}

func vdonStreamCommand(args []string, in io.Reader, out io.Writer) error {
	switch args[0] {
	case "encode-vdon-stream":
		if len(args) != 3 {
			return fmt.Errorf("usage: vindb encode-vdon-stream COLLECTION ID_FIELD < INPUT.jsonl")
		}
		return encodeVDONStream(in, out, args[1], args[2])
	case "import-vdon-stream":
		if len(args) != 2 || args[1] == "" {
			return fmt.Errorf("usage: vindb import-vdon-stream NEW_OUTPUT.jsonl < INPUT.vdonstream")
		}
		// Don't consume a potentially unbounded stream for an existing destination.
		// This early check is not the no-overwrite guarantee: publishNewFile uses
		// an atomic link after decodeVDONStream verifies the footer and EOF.
		path := args[1]
		if _, err := os.Lstat(path); err == nil {
			return &os.PathError{Op: "import", Path: path, Err: os.ErrExist}
		} else if !os.IsNotExist(err) {
			return err
		}
		return publishNewFile(path, func(staged *os.File) error {
			return decodeVDONStream(in, staged)
		})
	case "decode-vdon-stream":
		if len(args) != 1 {
			return fmt.Errorf("usage: vindb decode-vdon-stream < INPUT.vdonstream")
		}
		return decodeVDONStream(in, out)
	}
	return fmt.Errorf("unknown VDON stream command")
}
