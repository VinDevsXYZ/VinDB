// Package formulablock is a prototype for exact integer column blocks.
// Its byte layout is experimental and is not used by VinDB files.
package formulablock

import (
	"encoding/binary"
	"fmt"
	"math/bits"
)

const MaxRows = 1024
const Header = 3
const maxExceptions = 128
const seedCount = 12

const (
	raw byte = iota
	packed
	constant
	linear
	quadratic
	motif
	geometric
)

var le = binary.LittleEndian

// Arithmetic is deliberately modulo 2^64. A wrapped calculation must still
// reproduce the complete original 64-bit word, not merely a close value.
type model struct{ base, step, curve uint64 }

func triangle(i uint64) uint64     { return i * (i - 1) / 2 }
func (m model) at(i uint64) uint64 { return m.base + m.step*i + m.curve*triangle(i) }

type exception struct {
	i     int
	value uint64
}

func candidate(a []uint64, j int, kind byte) model {
	k := uint64(j)
	base := a[j]
	if kind == constant {
		return model{base: base}
	}
	d := a[j+1] - base
	if kind == linear {
		return model{base: base - k*d, step: d}
	}
	c := a[j+2] - a[j+1] - d
	step := d - k*c
	return model{base: base - step*k - c*triangle(k), step: step, curve: c}
}

func plausible(a []uint64, m model) bool {
	miss := 0
	// Keep the gate tolerant of sparse scatter but reject unrelated models
	// before a full pass. The gate does not replace exact verification.
	for j := 0; j < 32; j++ {
		i := j * (len(a) - 1) / 31
		if m.at(uint64(i)) != a[i] {
			miss++
			if miss > 8 {
				return false
			}
		}
	}
	return true
}

// Encode tries bounded, sampled integer models. It verifies all rows for a
// candidate that passes the sample, and otherwise uses the smallest simple
// non-formula representation. No formula is executed as code.
func Encode(a []uint64) (Block, error)         { return encode(a, true) }
func EncodeBaseline(a []uint64) (Block, error) { return encode(a, false) }

func encode(a []uint64, detect bool) (Block, error) {
	if len(a) == 0 || len(a) > MaxRows {
		return Block{}, fmt.Errorf("expected 1 to %d rows", MaxRows)
	}
	minVal, maxVal := a[0], a[0]
	for _, v := range a[1:] {
		minVal = min(minVal, v)
		maxVal = max(maxVal, v)
	}
	width := bits.Len64(maxVal - minVal)
	kind, best := raw, Header+8*len(a)
	if n := Header + 9 + (width*len(a)+7)/8; n < best {
		kind, best = packed, n
	}
	var fitted model
	var corrections [maxExceptions]exception
	count, period := 0, 0
	var drift, ratio uint64
	if detect && len(a) >= 32 {
		for k := constant; k <= quadratic; k++ {
			coeffBytes := 8 * int(k-constant+1)
			cost := Header + 1 + coeffBytes
			// Allow a small saving margin to pay for the extra point-read work.
			limit := min(maxExceptions, len(a)/8, (best-cost-8)/10)
			if cost+8 > best || limit < 0 {
				continue
			}
			var tried [seedCount]model
			for seed := range seedCount {
				// Visit well-separated thirds first for common outlier cases,
				// then drift the seed within each third. The last pair of
				// rows is reserved for second differences.
				j := (len(a) - 2) * (seed%3*4 + seed/3) / seedCount
				m := candidate(a, j, k)
				duplicate := false
				for _, prev := range tried[:seed] {
					if prev == m {
						duplicate = true
						break
					}
				}
				tried[seed] = m
				if duplicate || !plausible(a, m) {
					continue
				}
				var fixes [maxExceptions]exception
				n := 0
				for i, v := range a {
					if m.at(uint64(i)) != v {
						n++
						if n > limit {
							break
						}
						fixes[n-1] = exception{i, v}
					}
				}
				if n <= limit && cost+10*n+8 <= best {
					kind, best, fitted, count = k, cost+10*n, m, n
					copy(corrections[:n], fixes[:n])
					limit = min(limit, (best-cost-8)/10)
					if n == 0 {
						break
					}
				}
			}
		}
		if best >= 2*(Header+16) {
			if r, ok := geometricRatio(a); ok {
				kind, best, ratio = geometric, Header+16, r
			}
		}
		if best >= Header+17+16 {
			if p, d := repeating(a, best); p != 0 {
				kind, best, period, drift = motif, Header+9+8*p, p, d
			}
		}
	}
	b := make([]byte, best)
	b[0] = kind
	le.PutUint16(b[1:], uint16(len(a)))
	switch kind {
	case raw:
		for i, v := range a {
			le.PutUint64(b[Header+8*i:], v)
		}
	case packed:
		le.PutUint64(b[Header:], minVal)
		b[Header+8] = byte(width)
		for i, v := range a {
			writeBits(b[Header+9:], i*width, width, v-minVal)
		}
	case motif:
		b[Header] = byte(period)
		le.PutUint64(b[Header+1:], drift)
		for i, v := range a[:period] {
			le.PutUint64(b[Header+9+8*i:], v)
		}
	case geometric:
		le.PutUint64(b[Header:], a[0])
		le.PutUint64(b[Header+8:], ratio)
	default:
		var off int
		for j, v := range [...]uint64{fitted.base, fitted.step, fitted.curve} {
			if j > int(kind-constant) {
				break
			}
			off = Header + 8*j
			le.PutUint64(b[off:], v)
		}
		off += 8
		b[off] = byte(count)
		off++
		for _, x := range corrections[:count] {
			le.PutUint16(b[off:], uint16(x.i))
			le.PutUint64(b[off+2:], x.value)
			off += 10
		}
	}
	return Block{data: b}, nil
}

func writeBits(b []byte, offset, width int, v uint64) {
	for width > 0 {
		shift := offset % 8
		n := min(width, 8-shift)
		b[offset/8] |= byte(v&((1<<n)-1)) << shift
		offset += n
		width -= n
		v >>= n
	}
}
func readBits(b []byte, offset, width int) uint64 {
	var v uint64
	for pos := 0; width > 0; {
		shift := offset % 8
		n := min(width, 8-shift)
		v |= uint64((b[offset/8]>>shift)&byte((1<<n)-1)) << pos
		offset += n
		width -= n
		pos += n
	}
	return v
}

// Block holds only encoded bytes. At never walks preceding rows.
type Block struct{ data []byte }

func (b Block) Len() int {
	if len(b.data) == 0 {
		return 0
	}
	return int(le.Uint16(b.data[1:]))
}
func (b Block) Bytes() int { return len(b.data) }
func (b Block) Encoding() string {
	if len(b.data) == 0 {
		return "empty"
	}
	return [...]string{"raw", "frame-of-reference", "constant", "linear", "quadratic", "periodic", "geometric"}[b.data[0]]
}
func (b Block) At(i int) (uint64, bool) {
	if i < 0 || i >= b.Len() {
		return 0, false
	}
	p := b.data[Header:]
	kind := b.data[0]
	switch kind {
	case raw:
		return le.Uint64(p[i*8:]), true
	case packed:
		width := int(p[8])
		return le.Uint64(p) + readBits(p[9:], i*width, width), true
	case motif:
		period := int(p[0])
		return le.Uint64(p[9+8*(i%period):]) + uint64(i/period)*le.Uint64(p[1:]), true
	case geometric:
		return le.Uint64(p) * power(le.Uint64(p[8:]), i), true
	}
	m := model{base: le.Uint64(p)}
	p = p[8:]
	if kind >= linear {
		m.step = le.Uint64(p)
		p = p[8:]
	}
	if kind >= quadratic {
		m.curve = le.Uint64(p)
		p = p[8:]
	}
	n := int(p[0])
	p = p[1:]
	lo, hi := 0, n
	for lo < hi {
		mid := (lo + hi) / 2
		if int(le.Uint16(p[10*mid:])) < i {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < n && int(le.Uint16(p[10*lo:])) == i {
		return le.Uint64(p[10*lo+2:]), true
	}
	return m.at(uint64(i)), true
}
