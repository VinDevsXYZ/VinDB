package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

const patternBatchLimit = 256
const patternBatchReplyMax = 16 << 20

// Batch output is staged in a bounded buffer. An invalid ID or oversized
// response rejects the whole request without disrupting the next reply.
func patternBatch(r *patternNativeReader, raw json.RawMessage, field *string) ([]byte, error) {
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, e := d.Token(); e != nil || t != json.Delim('[') {
		return nil, fmt.Errorf("expected an array of IDs")
	}
	b := []byte("{\"results\":[")
	for n := 0; d.More(); n++ {
		if n == patternBatchLimit {
			return nil, fmt.Errorf("expected at most %d IDs", patternBatchLimit)
		}
		var id json.RawMessage
		if e := d.Decode(&id); e != nil {
			return nil, e
		}
		reply, e := r.get(id, field)
		if e != nil {
			return nil, e
		}
		encoded, e := json.Marshal(reply)
		if e != nil {
			return nil, e
		}
		if len(b)+len(encoded)+4 > patternBatchReplyMax {
			return nil, fmt.Errorf("pattern batch reply exceeds 16 MiB; use fewer IDs")
		}
		if n > 0 {
			b = append(b, ',')
		}
		b = append(b, encoded...)
	}
	if t, e := d.Token(); e != nil || t != json.Delim(']') {
		return nil, fmt.Errorf("invalid ID array")
	}
	return append(b, ']', '}', '\n'), nil
}

func servePattern(r *patternNativeReader, in io.Reader, out io.Writer) error {
	enc := json.NewEncoder(out)
	if e := enc.Encode(struct {
		Ready      bool   `json:"ready"`
		Collection string `json:"collection"`
		IDField    string `json:"idField"`
		Count      uint64 `json:"count"`
	}{true, r.m.name, r.m.id, r.m.rows}); e != nil {
		return e
	}

	scan := bufio.NewScanner(in)
	scan.Buffer(make([]byte, 4096), maxRow)
	for scan.Scan() {
		req, e := parsePatternJSONObject(scan.Bytes(), false)
		var field *string
		var reply patternReply
		var batch []byte
		if e == nil {
			if raw, ok := req["field"]; ok {
				var s string
				if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
					e = fmt.Errorf("invalid field request")
				} else {
					field = &s
				}
				delete(req, "field")
			}
		}
		if e == nil {
			switch {
			case len(req) != 1:
				e = fmt.Errorf("invalid lookup request")
			case req["id"] != nil:
				reply, e = r.get(req["id"], field)
			case req["ids"] != nil:
				batch, e = patternBatch(r, req["ids"], field)
			default:
				e = fmt.Errorf("invalid lookup request")
			}
		}
		if e != nil {
			if e = enc.Encode(map[string]string{"error": e.Error()}); e != nil {
				return e
			}
		} else if batch != nil {
			if _, e = out.Write(batch); e != nil {
				return e
			}
		} else if e = enc.Encode(reply); e != nil {
			return e
		}
	}
	return scan.Err()
}

func patternPackedCommand(args []string, in io.Reader, out io.Writer) error {
	switch args[0] {
	case "pack-pattern-jsonl":
		if len(args) != 5 {
			return fmt.Errorf("usage: vindb pack-pattern-jsonl INPUT NEW_FILE COLLECTION ID_FIELD")
		}
		return compilePattern(args[1], args[2], args[3], args[4], out)
	case "pack-pattern-vdon-stream":
		if len(args) != 5 {
			return fmt.Errorf("usage: vindb pack-pattern-vdon-stream INPUT NEW_FILE COLLECTION ID_FIELD")
		}
		return compilePatternStream(args[1], args[2], args[3], args[4], out)
	case "get-pattern-packed":
		if len(args) < 3 || len(args) > 4 {
			return fmt.Errorf("usage: vindb get-pattern-packed FILE ID_JSON [FIELD]")
		}
	case "export-pattern-jsonl":
		if len(args) != 3 {
			return fmt.Errorf("usage: vindb export-pattern-jsonl FILE NEW_FILE")
		}
	default:
		if len(args) != 2 {
			return fmt.Errorf("usage: vindb %s FILE", args[0])
		}
	}
	f, e := openPatternFile(args[1])
	if e != nil {
		return e
	}
	defer f.Close()
	r, e := newPatternNativeReader(f)
	if e != nil {
		return e
	}
	switch args[0] {
	case "get-pattern-packed":
		var field *string
		if len(args) == 4 {
			field = &args[3]
		}
		reply, e := r.get(json.RawMessage(args[2]), field)
		if e != nil {
			return e
		}
		return json.NewEncoder(out).Encode(reply)
	case "serve-pattern-packed":
		return servePattern(r, in, out)
	case "export-pattern-jsonl":
		if e = exportPatternFile(r, args[2]); e != nil {
			return e
		}
	case "verify-pattern-packed":
		if e = r.verify(nil, nil, ""); e != nil {
			return e
		}
	}
	return encodePatternReport(out, r.m)
}
