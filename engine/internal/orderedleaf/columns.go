package orderedleaf

import (
	"bytes"
	"encoding/json"
	"slices"
	"sort"
	"strconv"
	"unicode/utf8"

	"github.com/VinDevsXYZ/vindb/engine/internal/formulablock"
)

const (
	literal byte = iota
	integers
	affix
	fragment uint32 = 1 << 31
	maxAffix        = 96
)

// Each end offset also has one bit for an abbreviated string. A zero-length
// literal is missing; a zero-length fragment is a valid template match.
type table struct{ ends, data []byte }

func parseTable(raw []byte, n int) (table, bool) {
	if len(raw) < 4*n {
		return table{}, false
	}
	t := table{raw[:4*n], raw[4*n:]}
	var last uint32
	for i := 0; i < n; i++ {
		end := le.Uint32(t.ends[i*4:]) &^ fragment
		if end < last || end > uint32(len(t.data)) {
			return table{}, false
		}
		last = end
	}
	return t, last == uint32(len(t.data))
}

func (t table) at(i int) ([]byte, bool) {
	var start uint32
	if i > 0 {
		start = le.Uint32(t.ends[(i-1)*4:]) &^ fragment
	}
	end := le.Uint32(t.ends[i*4:])
	return t.data[start : end&^fragment], end&fragment != 0
}

type template struct{ left, right []byte }

func (t template) width() int { return len(t.left) + len(t.right) }

func (t template) matches(v []byte) bool {
	return len(v) >= t.width() && len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' && bytes.HasPrefix(v, t.left) && bytes.HasSuffix(v, t.right)
}

// Both the samples and comparison lengths are bounded. Store affixes as raw
// byte slices: even a split inside a Unicode character or an escape must
// reassemble to the original valid JSON token, including its spelling.
func propose(cells []json.RawMessage) template {
	var sample [8][]byte
	count := 0
	for i := range sample {
		raw := cells[i*(len(cells)-1)/(len(sample)-1)]
		if len(raw) >= 4 && raw[0] == '"' && raw[len(raw)-1] == '"' {
			sample[count] = raw
			count++
		}
	}
	var best template
	score := 0
	for i, a := range sample[:count] {
		for _, b := range sample[i+1 : count] {
			limit := min(len(a), len(b), maxAffix)
			p, s := 0, 0
			for p < limit && a[p] == b[p] {
				p++
			}
			for s < limit && a[len(a)-1-s] == b[len(b)-1-s] {
				s++
			}
			for _, pair := range [][2]int{{p, 0}, {0, s}, {p, min(s, min(len(a), len(b))-p)}} {
				c := template{a[:pair[0]], a[len(a)-pair[1]:]}
				if c.width() < 4 {
					continue
				}
				hits := 0
				for _, v := range sample[:count] {
					if c.matches(v) {
						hits++
					}
				}
				if gain := (hits - 1) * c.width(); gain > score {
					score, best = gain, c
				}
			}
		}
	}
	return best
}

func literalData(cells []json.RawMessage, t template) []byte {
	var out []byte
	if t.width() != 0 {
		out = append(out, byte(len(t.left)), byte(len(t.right)))
		out = append(out, t.left...)
		out = append(out, t.right...)
	}
	first := len(out)
	out = append(out, make([]byte, 4*len(cells))...)
	base := len(out)
	for i, v := range cells {
		flag := uint32(0)
		if t.width() > 0 && t.matches(v) {
			flag = fragment
			v = v[len(t.left) : len(v)-len(t.right)]
		}
		out = append(out, v...)
		le.PutUint32(out[first+4*i:], flag|uint32(len(out)-base))
	}
	return out
}

// Keep the original ordinal for each data point. Non-integers and missing
// values use a sparse escape table, not coercion to a numeric value.
func numericData(cells []json.RawMessage, patterns bool) []byte {
	words := make([]uint64, len(cells))
	var escapes []int
	for i, v := range cells {
		// JSON syntax was checked by encode. Do not parse large raw cells as integers.
		if len(v) > 0 && len(v) <= 20 && (v[0] == '-' || v[0] >= '0' && v[0] <= '9') {
			if n, err := strconv.ParseInt(string(v), 10, 64); err == nil && (n != 0 || len(v) == 1) {
				words[i] = uint64(n)
				continue
			}
		}
		escapes = append(escapes, i)
		if len(escapes) > len(cells)/4 {
			return nil
		}
	}
	encode := formulablock.EncodeBaseline
	if patterns {
		encode = formulablock.Encode
	}
	block, err := encode(words)
	if err != nil {
		return nil
	}
	raw, err := block.MarshalBinary()
	if err != nil {
		return nil
	}
	b := le.AppendUint16(nil, uint16(len(raw)))
	b = append(b, raw...)
	b = le.AppendUint16(b, uint16(len(escapes)))
	first := len(b)
	b = append(b, make([]byte, 4*len(escapes))...)
	base := len(b)
	for j, i := range escapes {
		b = le.AppendUint16(b, uint16(i))
		b = append(b, cells[i]...)
		le.PutUint32(b[first+j*4:], uint32(len(b)-base))
	}
	return b
}

func encodeColumn(cells []json.RawMessage, patterns bool) (byte, []byte) {
	best := literalData(cells, template{})
	if b := numericData(cells, patterns); b != nil && len(b) < len(best) {
		return integers, b
	}
	if patterns && len(cells) >= 8 {
		if t := propose(cells); t.width() > 0 {
			if b := literalData(cells, t); len(b) < len(best) {
				return affix, b
			}
		}
	}
	return literal, best
}

type column struct {
	block formulablock.Block
	template
	table
}

func (c column) cell(i int) json.RawMessage {
	if c.block.Len() != 0 {
		n := len(c.ends) / 4
		if n != 0 {
			j := sort.Search(n, func(j int) bool { v, _ := c.at(j); return int(le.Uint16(v)) >= i })
			if j < n {
				v, _ := c.at(j)
				if int(le.Uint16(v)) == i {
					return slices.Clone(v[2:])
				}
			}
		}
		numeric, _ := c.block.At(i)
		return strconv.AppendInt(nil, int64(numeric), 10)
	}
	v, part := c.at(i)
	if !part {
		return slices.Clone(v)
	}
	dst := make([]byte, 0, len(v)+c.width())
	dst = append(dst, c.left...)
	dst = append(dst, v...)
	return append(dst, c.right...)
}

func readColumn(tag byte, b []byte, n int, budget *int) (column, bool) {
	var c column
	var ok bool
	switch tag {
	case integers:
		if len(b) < 4 {
			return c, false
		}
		k := int(le.Uint16(b))
		if len(b) < k+4 {
			return c, false
		}
		block, err := formulablock.ParseBlock(b[2 : 2+k])
		if err != nil || block.Len() != n {
			return c, false
		}
		c.block = block
		count := int(le.Uint16(b[2+k:]))
		if count > n/4 {
			return c, false
		}
		c.table, ok = parseTable(b[4+k:], count)
		if !ok {
			return c, false
		}
		last := -1
		for i := 0; i < count; i++ {
			v, flag := c.at(i)
			if flag || len(v) < 2 || !validLiteral(v[2:], budget) {
				return c, false
			}
			j := int(le.Uint16(v))
			if j <= last || j >= n {
				return c, false
			}
			if word, ok := block.At(j); !ok || word != 0 {
				return c, false
			}
			last = j
		}
		// ParseBlock has checked every offset and length. Other words
		// are int64 by construction (at most 20 rendered bytes). Do
		// not expand any of them just to open a leaf.
		return c, true
	case affix, literal:
		if tag == affix {
			if len(b) < 2 {
				return c, false
			}
			p, s := int(b[0]), int(b[1])
			if p > maxAffix || s > maxAffix || p+s < 4 || len(b) < 2+p+s {
				return c, false
			}
			c.template = template{b[2 : 2+p], b[2+p : 2+p+s]}
			b = b[2+p+s:]
		}
		c.table, ok = parseTable(b, n)
		if !ok {
			return c, false
		}
	default:
		return c, false
	}
	// Validate raw and templated JSON without retaining expanded rows.
	for i := 0; i < n; i++ {
		raw, flag := c.at(i)
		if flag {
			if tag != affix || len(raw)+c.width() > maxCell {
				return c, false
			}
			raw = c.cell(i)
			if raw[0] != '"' || raw[len(raw)-1] != '"' {
				return c, false
			}
		}
		if !validLiteral(raw, budget) {
			return c, false
		}
	}
	return c, true
}

func validLiteral(raw []byte, budget *int) bool {
	*budget -= len(raw)
	return *budget >= 0 && len(raw) <= maxCell &&
		(len(raw) == 0 || utf8.Valid(raw) && json.Valid(raw))
}
