package formulablock

import (
	"errors"
	"slices"
)

var errInvalidBlock = errors.New("invalid formula block")

// MarshalBinary returns an independent copy of the experimental block.
// Lifetimes, checksums and versioning belong to the file format that embeds it.
func (b Block) MarshalBinary() ([]byte, error) {
	if len(b.data) == 0 {
		return nil, errInvalidBlock
	}
	return slices.Clone(b.data), nil
}

// ParseBlock verifies and takes an independent copy, including validation of
// all sizes used by At. It does not execute input or infer missing data.
func ParseBlock(data []byte) (Block, error) {
	if len(data) < Header {
		return Block{}, errInvalidBlock
	}
	n := int(le.Uint16(data[1:]))
	if n < 1 || n > MaxRows {
		return Block{}, errInvalidBlock
	}
	p := data[Header:]
	valid := false
	switch kind := data[0]; kind {
	case raw:
		valid = len(p) == 8*n
	case packed:
		if len(p) >= 9 {
			width := int(p[8])
			valid = width <= 64 && len(p) == 9+(width*n+7)/8
		}
	case constant, linear, quadratic:
		coeffs := 8 * int(kind-constant+1)
		if len(p) <= coeffs {
			break
		}
		count := int(p[coeffs])
		r := p[coeffs+1:]
		if count > maxExceptions || len(r) != 10*count {
			break
		}
		last := -1
		valid = true
		for i := 0; i < count; i++ {
			index := int(le.Uint16(r[10*i:]))
			if index <= last || index >= n {
				valid = false
				break
			}
			last = index
		}
	case motif:
		if len(p) >= 9 {
			period := int(p[0])
			valid = period >= 2 && period <= maxPeriod && period <= n && len(p) == 9+8*period
		}
	case geometric:
		valid = len(p) == 16
	}
	if !valid {
		return Block{}, errInvalidBlock
	}
	return Block{data: slices.Clone(data)}, nil
}
