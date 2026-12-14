package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"time"
)

const batchIDs = 256

func (d *DB) batch(ids []json.RawMessage) ([]json.RawMessage, error) {
	if len(ids) < 1 || len(ids) > batchIDs {
		return nil, fmt.Errorf("batch needs 1 to %d IDs", batchIDs)
	}
	keys := make([]string, len(ids))
	for i, id := range ids {
		k, e := recordKey(id)
		if e != nil {
			return nil, e
		}
		keys[i] = k
	}
	result := make([]json.RawMessage, len(keys))
	used := len(keys) + 16
	cache := map[string]json.RawMessage{}
	for i, k := range keys {
		b, ok := cache[k]
		if !ok {
			r, e := d.get(k)
			if e != nil {
				return nil, e
			}
			b, e = json.Marshal(r)
			if e != nil {
				return nil, e
			}
			cache[k] = b
		}
		used += len(b)
		if used > maxRow {
			return nil, fmt.Errorf("batch reply exceeds 16 MiB; split the request")
		}
		result[i] = b
	}
	return result, nil
}
func (d *DB) profileReads(in io.Reader, out io.Writer) error {
	const maxInput = 8 << 20
	data, e := io.ReadAll(io.LimitReader(in, maxInput+1))
	if e != nil {
		return e
	}
	if len(data) > maxInput {
		return fmt.Errorf("profile input too large")
	}
	var ids []json.RawMessage
	if e = json.Unmarshal(data, &ids); e != nil {
		return e
	}
	if len(ids) < 1 || len(ids) > 100000 {
		return fmt.Errorf("expected up to 100000 lookup IDs")
	}
	keys := make([]string, len(ids))
	for i, id := range ids {
		k, e := recordKey(id)
		if e != nil {
			return e
		}
		keys[i] = k
	}
	// Populate the same lazily used index partitions before measuring pure in-process reads.
	for _, k := range keys {
		if _, e = d.get(k); e != nil {
			return e
		}
	}
	ns := make([]int64, len(keys))
	found := 0
	for i, k := range keys {
		begin := time.Now()
		r, e := d.get(k)
		ns[i] = time.Since(begin).Nanoseconds()
		if e != nil {
			return e
		}
		if r != nil {
			found++
		}
	}
	sort.Slice(ns, func(i, j int) bool { return ns[i] < ns[j] })
	pct := func(p int) int64 { return ns[(p*len(ns)+99)/100-1] }
	return json.NewEncoder(out).Encode(map[string]any{"samples": len(ns), "found": found, "p50_ns": pct(50), "p95_ns": pct(95), "p99_ns": pct(99)})
}
func (d *DB) scanRead(raw []byte) map[string]any {
	if bytes.HasPrefix(raw, []byte("{")) {
		var q struct {
			IDs []json.RawMessage `json:"ids"`
		}
		if e := strictJSON(raw, &q); e != nil {
			return map[string]any{"error": e.Error()}
		}
		rows, e := d.batch(q.IDs)
		if e != nil {
			return map[string]any{"error": e.Error()}
		}
		return map[string]any{"records": rows}
	}
	k, e := recordKey(raw)
	if e != nil {
		return map[string]any{"error": e.Error()}
	}
	r, e := d.get(k)
	if e != nil {
		return map[string]any{"error": e.Error()}
	}
	return map[string]any{"record": r}
}
