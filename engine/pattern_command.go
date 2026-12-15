package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
)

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
		req, e := parsePatternSourceRow(scan.Bytes())
		var field *string
		if e == nil {
			if raw, ok := req["field"]; ok {
				var s string
				if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil || len(req) != 2 {
					e = fmt.Errorf("invalid field request")
				} else {
					field = &s
				}
			} else if len(req) != 1 {
				e = fmt.Errorf("invalid lookup request")
			}
		}
		var reply patternReply
		if e == nil {
			reply, e = r.get(req["id"], field)
		}
		if e != nil {
			if e = enc.Encode(map[string]string{"error": e.Error()}); e != nil {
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
