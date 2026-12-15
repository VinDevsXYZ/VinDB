package main

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

type dictionary struct {
	values []string
	render map[string]string
}

// Profit is calculated against the literal payload and includes the anchor,
// delta wrappers, patch objects, and the dictionary definition.
func makeDictionary(count map[string]int) dictionary {
	return makeBoundedTextDictionary(count, -1)
}

func makeBoundedTextDictionary(count map[string]int, limit int) dictionary {
	d := dictionary{render: map[string]string{}}
	exact := []string{}
	for t, n := range count {
		if n > 1 && len(t) >= 7 && len(t) <= 1024 {
			exact = append(exact, t)
		}
	}
	sort.Strings(exact)
	add := func(base string) string {
		tag := "^" + strconv.Itoa(len(d.values)+2)
		d.values = append(d.values, base)
		return tag
	}
	for _, t := range exact {
		tag := "^" + strconv.Itoa(len(d.values)+2)
		if count[t]*(len(t)-len(tag)) > len(tag)+len(t)+4 {
			d.render[t] = add(t)
		}
	}
	type plan struct {
		base    string
		patches map[string]string
		score   int
	}
	groups := map[string]map[string]string{}
	candidates := make([]string, 0)
	for t := range count {
		if d.render[t] == "" && len(t) >= 28 && len(t) <= 1024 && t[0] == '{' {
			candidates = append(candidates, t)
		}
	}
	if limit >= 0 && len(candidates) > limit {
		sort.Slice(candidates, func(i, j int) bool {
			a, b := candidates[i], candidates[j]
			if count[a] == count[b] {
				return a < b
			}
			return count[a] > count[b]
		})
		candidates = candidates[:limit]
	}
	for _, t := range candidates {
		b, e := decode(t)
		if e != nil {
			continue
		}
		raw := map[string]json.RawMessage{}
		if json.Unmarshal(b, &raw) != nil || len(raw) < 2 || len(raw) > 12 {
			continue
		}
		keys := []string{}
		vals := map[string]string{}
		for k, v := range raw {
			n, e := notation(v)
			if e != nil {
				break
			}
			keys = append(keys, k)
			vals[k] = n
		}
		if len(keys) != len(raw) {
			continue
		}
		sort.Strings(keys)
		for _, changed := range keys {
			parts := []string{}
			for _, k := range keys {
				if k != changed {
					parts = append(parts, encode(k)+": "+vals[k])
				}
			}
			base := "{" + strings.Join(parts, ", ") + "}"
			if len(base) < 18 {
				continue
			}
			if groups[base] == nil {
				groups[base] = map[string]string{}
			}
			groups[base][t] = "{" + encode(changed) + ": " + vals[changed] + "}"
		}
	}
	eligible := []plan{}
	for base, p := range groups {
		if len(p) < 2 {
			continue
		}
		score := -len(base) - 10
		for t, patch := range p {
			if saved := len(t) - len(patch) - 12; saved > 0 {
				score += saved * count[t]
			}
		}
		if score > 0 {
			eligible = append(eligible, plan{base, p, score})
		}
	}
	sort.Slice(eligible, func(i, j int) bool {
		if eligible[i].score == eligible[j].score {
			return eligible[i].base < eligible[j].base
		}
		return eligible[i].score > eligible[j].score
	})
	anchors := map[string]string{}
	for i, v := range d.values {
		anchors[v] = "^" + strconv.Itoa(i+2)
	}
	for _, p := range eligible {
		tag := anchors[p.base]
		existing := tag != ""
		if !existing {
			tag = "^" + strconv.Itoa(len(d.values)+2)
		}
		gain, n := 0, 0
		for t, patch := range p.patches {
			alt := tag + "_delta(" + patch + ")"
			if d.render[t] == "" && len(alt) < len(t) {
				gain += (len(t) - len(alt)) * count[t]
				n++
			}
		}
		cost := 0
		if !existing {
			cost = len(tag) + len(p.base) + 4
		}
		if n < 2 || gain <= cost {
			continue
		}
		if !existing {
			anchors[p.base] = add(p.base)
		}
		for t, patch := range p.patches {
			alt := tag + "_delta(" + patch + ")"
			if d.render[t] == "" && len(alt) < len(t) {
				d.render[t] = alt
			}
		}
	}
	return d
}
func resolveValue(t string, get func(int) (string, bool)) (json.RawMessage, error) {
	return resolveValueRaw(t, func(n int) (json.RawMessage, error) {
		base, ok := get(n)
		if !ok {
			return nil, fmt.Errorf("undefined footnote ^%d", n)
		}
		return decode(base)
	}, false)
}

func resolveValueRaw(t string, get func(int) (json.RawMessage, error), cloneLiteral bool) (json.RawMessage, error) {
	if !strings.HasPrefix(t, "^") {
		return decode(t)
	}
	tail := t[1:]
	i := 0
	for i < len(tail) && tail[i] >= '0' && tail[i] <= '9' {
		i++
	}
	n, e := strconv.Atoi(tail[:i])
	if e != nil || n < 2 {
		return nil, fmt.Errorf("invalid footnote")
	}
	v, e := get(n)
	if e != nil {
		return nil, e
	}
	if i == len(tail) {
		if cloneLiteral {
			v = append(json.RawMessage(nil), v...)
		}
		return v, nil
	}
	change := tail[i:]
	if !strings.HasPrefix(change, "_delta(") || !strings.HasSuffix(change, ")") {
		return nil, fmt.Errorf("invalid footnote override")
	}
	patch, e := decode(change[len("_delta(") : len(change)-1])
	if e != nil {
		return nil, e
	}
	left, right := map[string]json.RawMessage{}, map[string]json.RawMessage{}
	if v[0] != '{' || patch[0] != '{' || json.Unmarshal(v, &left) != nil || json.Unmarshal(patch, &right) != nil {
		return nil, fmt.Errorf("footnote override needs two objects")
	}
	for k, x := range right {
		left[k] = x
	}
	return json.Marshal(left)
}
