package main

import (
	"encoding/json"
	"fmt"
)

type journalPatch struct {
	ID    json.RawMessage `json:"id"`
	Set   Record          `json:"set,omitempty"`
	Unset []string        `json:"unset,omitempty"`
}

// Resolve against the committed revision. Replay still sees only puts and deletes.
func (j *journal) resolvePatches(changes []mutation) ([]mutation, error) {
	if len(changes) < 1 || len(changes) > 10000 {
		return nil, fmt.Errorf("expected 1 to 10000 changes")
	}
	var resolved []mutation
	for i, m := range changes {
		p := m.Patch
		if p == nil {
			continue
		}
		if m.Put != nil || m.Delete != nil || (len(p.Set) == 0 && len(p.Unset) == 0) {
			return nil, fmt.Errorf("patch needs set or unset and cannot be combined with put or delete")
		}
		key, err := recordKey(p.ID)
		if err != nil {
			return nil, err
		}
		old, err := j.lookup(key)
		if err != nil {
			return nil, err
		}
		if old == nil {
			return nil, fmt.Errorf("cannot patch a missing record")
		}
		next := make(Record, len(old))
		for k, v := range old {
			next[k] = v
		}
		seen := map[string]bool{}
		for k, v := range p.Set {
			if k == "" || k == j.setup.IDField {
				return nil, fmt.Errorf("patch field cannot be empty or change the ID")
			}
			seen[k] = true
			next[k] = v
		}
		for _, k := range p.Unset {
			if k == "" || k == j.setup.IDField {
				return nil, fmt.Errorf("patch field cannot be empty or change the ID")
			}
			if seen[k] {
				return nil, fmt.Errorf("patch field is repeated or both set and unset")
			}
			seen[k] = true
			delete(next, k)
		}
		if resolved == nil {
			resolved = append([]mutation(nil), changes...)
		}
		resolved[i] = mutation{Put: next}
	}
	if resolved != nil {
		return resolved, nil
	}
	return changes, nil
}
