package formulablock

import "math/bits"

const maxPeriod = 32

// A motif can repeat as-is or drift by one fixed step each cycle. Probe
// complete-cycle differences first; only plausible candidates get a scan.
func repeating(a []uint64, budget int) (period int, drift uint64) {
	cap := min(maxPeriod, len(a)/4, (budget-Header-17)/8)
	for p := 2; p <= cap; p++ {
		step := a[p] - a[0]
		last := len(a) - p - 1
		if a[p+1]-a[1] != step || a[2*p]-a[p] != step ||
			a[last+p]-a[last] != step || a[last+p-1]-a[last-1] != step {
			continue
		}
		ok := true
		for i := p; i < len(a); i++ {
			if a[i]-a[i-p] != step {
				ok = false
				break
			}
		}
		if ok {
			return p, step
		}
	}
	return 0, 0
}

// Geometric words follow multiplication modulo 2^64, not float pow().
// Trimming the base's powers of two leaves an invertible odd factor; any
// high bits of the ratio that cannot affect the words are immaterial.
func geometricRatio(a []uint64) (uint64, bool) {
	if a[0] == 0 {
		return 0, false
	}
	z := bits.TrailingZeros64(a[0])
	odd := a[0] >> z
	inverse := uint64(1)
	for i := 0; i < 6; i++ {
		inverse *= 2 - odd*inverse
	}
	r := (a[1] >> z) * inverse
	if a[0]*r != a[1] || a[1]*r != a[2] || a[2]*r != a[3] ||
		a[len(a)-2]*r != a[len(a)-1] {
		return 0, false
	}
	v := a[0]
	for _, want := range a[1:] {
		v *= r
		if v != want {
			return 0, false
		}
	}
	return r, true
}
func power(base uint64, p int) uint64 {
	if p == 0 {
		return 1
	}
	result := uint64(1)
	for {
		if p&1 != 0 {
			result *= base
		}
		p >>= 1
		if p == 0 {
			return result
		}
		base *= base
	}
}
