package main

import (
	"encoding/json"
	"fmt"
	"sort"
)

const (
	catalogMagic               = "VINDBJ6\n"
	catalogMaxCollections      = 256
	catalogMaxChanges          = 10000
	catalogMaxRefs             = 4096
	catalogFieldLimit          = 65536
	catalogCapture        byte = 10
	catalogRef            byte = 11
)

type catalogGroup struct {
	Collection string     `json:"collection"`
	Changes    []mutation `json:"changes"`
}
type catalogBatch struct {
	slot    int
	changes []mutation
}
type catalogEncoder struct {
	p      []byte
	counts map[string]uint8
	slots  map[string]int
}

func (e *catalogEncoder) value(v json.RawMessage) error {
	if len(v) >= 12 && e.counts[string(v)] == 2 {
		if id, ok := e.slots[string(v)]; ok {
			e.p = nativeU(append(e.p, catalogRef), uint64(id))
			return nil
		}
		if len(e.slots) < catalogMaxRefs {
			e.slots[string(v)] = len(e.slots)
			e.p = append(e.p, catalogCapture)
		}
	}
	var err error
	e.p, err = nativeValue(e.p, v)
	return err
}
func (e *catalogEncoder) fields(r Record) error {
	if len(r) > catalogFieldLimit {
		return fmt.Errorf("too many catalog fields")
	}
	keys := make([]string, 0, len(r))
	for k := range r {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	e.p = nativeU(e.p, uint64(len(keys)))
	for _, k := range keys {
		e.p = nativeString(e.p, k)
		if err := e.value(r[k]); err != nil {
			return err
		}
	}
	return nil
}
func encodeCatalogTx(revision uint64, batches []catalogBatch) ([]byte, error) {
	e := catalogEncoder{p: nativeU(nil, revision), slots: make(map[string]int)}
	// A single change cannot share values between records. Skip its probe.
	if len(batches) != 1 || len(batches[0].changes) != 1 {
		e.counts = make(map[string]uint8)
		for _, b := range batches {
			for _, m := range b.changes {
				fields := m.Put
				if m.Patch != nil {
					fields = m.Patch.Set
				}
				for _, v := range fields {
					if len(v) < 12 {
						continue
					}
					if n, ok := e.counts[string(v)]; ok {
						if n == 1 {
							e.counts[string(v)] = 2
						}
					} else if len(e.counts) < catalogMaxRefs {
						e.counts[string(v)] = 1
					}
				}
			}
		}
	}
	e.p = nativeU(e.p, uint64(len(batches)))
	for _, b := range batches {
		e.p = nativeU(e.p, uint64(b.slot))
		e.p = nativeU(e.p, uint64(len(b.changes)))
		for _, m := range b.changes {
			switch {
			case m.Patch != nil:
				e.p = append(e.p, 2)
				if err := e.value(m.Patch.ID); err != nil {
					return nil, err
				}
				if err := e.fields(m.Patch.Set); err != nil {
					return nil, err
				}
				if len(m.Patch.Unset) > catalogFieldLimit {
					return nil, fmt.Errorf("too many catalog unset fields")
				}
				e.p = nativeU(e.p, uint64(len(m.Patch.Unset)))
				for _, key := range m.Patch.Unset {
					e.p = nativeString(e.p, key)
				}
			case m.Put != nil:
				e.p = append(e.p, 1)
				if err := e.fields(m.Put); err != nil {
					return nil, err
				}
			default:
				e.p = append(e.p, 0)
				if err := e.value(m.Delete); err != nil {
					return nil, err
				}
			}
		}
	}
	return framedJournalPayload(e.p)
}

type catalogDecoder struct {
	nativeCursor
	refs     []json.RawMessage
	expanded int
}

func (d *catalogDecoder) cell() (json.RawMessage, error) {
	kind, err := d.one()
	if err != nil {
		return nil, err
	}
	var v json.RawMessage
	switch kind {
	case catalogRef:
		n, err := d.uint()
		if err != nil || n >= uint64(len(d.refs)) {
			return nil, fmt.Errorf("invalid catalog value reference")
		}
		v = d.refs[n]
	case catalogCapture:
		if len(d.refs) >= catalogMaxRefs {
			return nil, fmt.Errorf("too many catalog value references")
		}
		v, err = d.value(nil, 0)
		if err != nil {
			return nil, err
		}
		d.refs = append(d.refs, v)
	default:
		v, err = d.valueOf(nil, kind, 0)
		if err != nil {
			return nil, err
		}
	}
	d.expanded += len(v)
	if d.expanded > 6*(maxRow+4096) {
		return nil, fmt.Errorf("catalog frame expands past limit")
	}
	return v, nil
}
func (d *catalogDecoder) fields() (Record, error) {
	n, err := d.uint()
	if err != nil || n > catalogFieldLimit || n > uint64(len(d.p))/2 {
		return nil, fmt.Errorf("invalid catalog field count")
	}
	r := make(Record)
	for i := uint64(0); i < n; i++ {
		key, err := d.text()
		if err != nil {
			return nil, err
		}
		if _, ok := r[key]; ok {
			return nil, fmt.Errorf("duplicate catalog field")
		}
		r[key], err = d.cell()
		if err != nil {
			return nil, err
		}
	}
	return r, nil
}
func decodeCatalogTx(p []byte, slots int) (uint64, []catalogBatch, error) {
	d := catalogDecoder{nativeCursor: nativeCursor{p}}
	revision, err := d.uint()
	if err != nil || revision == 0 || revision > maxRevision {
		return 0, nil, fmt.Errorf("invalid catalog revision")
	}
	n, err := d.uint()
	if err != nil || n == 0 || n > uint64(slots) {
		return 0, nil, fmt.Errorf("invalid catalog collection count")
	}
	out := make([]catalogBatch, 0, n)
	total := uint64(0)
	previous := -1
	for i := uint64(0); i < n; i++ {
		slot, err := d.uint()
		if err != nil || slot >= uint64(slots) || int(slot) <= previous {
			return 0, nil, fmt.Errorf("invalid or repeated catalog collection slot")
		}
		previous = int(slot)
		k, err := d.uint()
		if err != nil || k == 0 || k > catalogMaxChanges-total || k > uint64(len(d.p))/2 {
			return 0, nil, fmt.Errorf("invalid catalog change count")
		}
		total += k
		b := catalogBatch{slot: int(slot), changes: make([]mutation, int(k))}
		for j := range b.changes {
			m := &b.changes[j]
			kind, err := d.one()
			if err != nil {
				return 0, nil, err
			}
			switch kind {
			case 0:
				m.Delete, err = d.cell()
			case 1:
				m.Put, err = d.fields()
			case 2:
				p := &journalPatch{}
				m.Patch = p
				p.ID, err = d.cell()
				if err != nil {
					return 0, nil, err
				}
				p.Set, err = d.fields()
				if err != nil {
					return 0, nil, err
				}
				count, err := d.uint()
				if err != nil || count > catalogFieldLimit || count > uint64(len(d.p)) {
					return 0, nil, fmt.Errorf("invalid catalog unset count")
				}
				for x := uint64(0); x < count; x++ {
					key, err := d.text()
					if err != nil {
						return 0, nil, err
					}
					p.Unset = append(p.Unset, key)
				}
			default:
				return 0, nil, fmt.Errorf("invalid catalog change type")
			}
			if err != nil {
				return 0, nil, err
			}
		}
		out = append(out, b)
	}
	if len(d.p) != 0 {
		return 0, nil, fmt.Errorf("unexpected bytes after catalog commit")
	}
	return revision, out, nil
}
