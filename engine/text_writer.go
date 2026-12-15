package main

import "sort"

const (
	textExactCandidates = 8192
	textDeltaCandidates = 256
)

// Count cheap raw literals first, then parse only candidates that could pay
// off. Missing a match affects compression only; literals stay authoritative.
type textDictionaryPlanner struct {
	count map[string]int
	keys  []string
}

func newTextDictionaryPlanner() textDictionaryPlanner {
	return textDictionaryPlanner{count: make(map[string]int)}
}
func (p *textDictionaryPlanner) observe(row Record, id string) {
	p.keys = p.keys[:0]
	for key, raw := range row {
		if key != id && len(raw) >= 7 && len(raw) <= 1024 &&
			(raw[0] == '"' || raw[0] == '{' || raw[0] == '[' || len(raw) >= 12) {
			p.keys = append(p.keys, key)
		}
	}
	// Stable admission at the cap, regardless of Go map iteration order.
	if len(p.count) < textExactCandidates {
		sort.Strings(p.keys)
	}
	for _, key := range p.keys {
		raw := row[key]
		if n, ok := p.count[string(raw)]; ok {
			p.count[string(raw)] = n + 1
		} else if len(p.count) < textExactCandidates {
			p.count[string(raw)] = 1
		}
	}
}
func (p *textDictionaryPlanner) render() (dictionary, map[string]string) {
	keys := make([]string, 0, len(p.count))
	for raw := range p.count {
		keys = append(keys, raw)
	}
	sort.Strings(keys)
	canonical := make(map[string]string)
	count := make(map[string]int)
	samples := 0
	for _, raw := range keys {
		n := p.count[raw]
		if n < 2 {
			if raw[0] != '{' || len(raw) < 28 || samples == textDeltaCandidates {
				continue
			}
			samples++
		}
		v, err := notation([]byte(raw))
		if err != nil {
			continue
		} // The writer still validates the literal.
		canonical[raw] = v
		count[v] += n
	}
	d := makeBoundedTextDictionary(count, textDeltaCandidates)
	for raw, v := range canonical {
		if alt := d.render[v]; alt != "" {
			canonical[raw] = alt
		}
	}
	return d, canonical
}

// Validate a complete ASCII JSON number without allocation, token objects or
// regexp backtracking. No conversion to floating point is involved.
func validNumberLiteral(p []byte) bool {
	i := 0
	if len(p) == 0 {
		return false
	}
	if p[0] == '-' {
		i++
	}
	if i == len(p) {
		return false
	}
	isDigit := func(b byte) bool { return b >= '0' && b <= '9' }
	if p[i] == '0' {
		i++
	} else {
		if !isDigit(p[i]) {
			return false
		}
		for i < len(p) && isDigit(p[i]) {
			i++
		}
	}
	if i < len(p) && p[i] == '.' {
		i++
		start := i
		for i < len(p) && isDigit(p[i]) {
			i++
		}
		if start == i {
			return false
		}
	}
	if i < len(p) && (p[i] == 'e' || p[i] == 'E') {
		i++
		if i < len(p) && (p[i] == '+' || p[i] == '-') {
			i++
		}
		start := i
		for i < len(p) && isDigit(p[i]) {
			i++
		}
		if start == i {
			return false
		}
	}
	return i == len(p)
}
