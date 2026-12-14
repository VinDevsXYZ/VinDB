package main

import (
	"bytes"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

func vdonHeader(ix Index) string {
	fields := make([]string, len(ix.Fields))
	for i, key := range ix.Fields {
		fields[i] = key
		if !ident.MatchString(key) {
			fields[i] = encode(key)
		}
	}
	var out strings.Builder
	out.WriteString("# VDON 2\n" + ix.Collection + "(" + strings.Join(fields, ", ") + ")\n")
	for i, v := range ix.Dictionary {
		out.WriteString("^" + strconv.Itoa(i+2) + " = " + v + "\n")
	}
	return out.String()
}

// walkSnapshot verifies every byte in the data and offset files. Normal exact-ID
// reads intentionally stay lazy and validate only the addressed partition and row.
func (d *DB) walkSnapshot(collect bool) ([]Record, error) {
	type entry struct {
		key string
		ref Ref
	}
	var entries []entry
	offsetAt := int64(0)
	for i, partition := range d.index.Buckets {
		if partition.Length == 0 {
			if partition != (Ref{}) {
				return nil, fmt.Errorf("invalid empty partition")
			}
			continue
		}
		if partition.Offset != offsetAt {
			return nil, fmt.Errorf("offset partitions do not cover the index file")
		}
		refs, e := d.bucket(byte(i))
		if e != nil {
			return nil, e
		}
		if len(refs) == 0 {
			return nil, fmt.Errorf("unnecessary empty partition")
		}
		for key, r := range refs {
			if bucketFor(key) != byte(i) {
				return nil, fmt.Errorf("misplaced record ID")
			}
			entries = append(entries, entry{key, r})
		}
		offsetAt += int64(partition.Length)
	}
	if offsetAt != d.index.OffsetSize {
		return nil, fmt.Errorf("unindexed bytes in offsets")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].ref.Offset < entries[j].ref.Offset })
	header := vdonHeader(d.index)
	if int64(len(header)) > d.index.Size {
		return nil, fmt.Errorf("missing VDON header")
	}
	b := make([]byte, len(header))
	if _, e := d.data.ReadAt(b, 0); e != nil {
		return nil, e
	}
	if !bytes.Equal(b, []byte(header)) {
		return nil, fmt.Errorf("VDON header or dictionary differs from verified index")
	}
	pos := int64(len(header))
	var rows []Record
	if collect {
		rows = make([]Record, 0, len(entries))
	}
	var end [1]byte
	for _, ent := range entries {
		if ent.ref.Offset != pos {
			return nil, fmt.Errorf("gap or overlap in indexed VDON rows")
		}
		row, e := d.get(ent.key)
		if e != nil {
			return nil, e
		}
		if row == nil {
			return nil, fmt.Errorf("missing indexed row")
		}
		pos += int64(ent.ref.Length)
		if _, e = d.data.ReadAt(end[:], pos); e != nil {
			return nil, e
		}
		if end[0] != '\n' {
			return nil, fmt.Errorf("missing VDON row separator")
		}
		pos++
		if collect {
			rows = append(rows, row)
		}
	}
	if pos != d.index.Size {
		return nil, fmt.Errorf("unindexed bytes in VDON data")
	}
	return rows, nil
}
