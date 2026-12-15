package formulablock

import (
	"math"
	"math/rand/v2"
	"testing"
)

func patterns() map[string][]uint64 {
	a := make([]uint64, MaxRows)
	b := make([]uint64, MaxRows)
	g := make([]uint64, MaxRows)
	w := make([]uint64, MaxRows)
	clock := []uint64{16, 145, 153, 278, 99, 12, 34}
	overflow := []uint64{math.MaxUint64, 1 << 59, 6, 910}
	g[0], w[0] = 4, math.MaxUint64
	for i := range a {
		a[i] = clock[i%len(clock)]
		b[i] = overflow[i%len(overflow)] + uint64(i/len(overflow))*0xf1890238ab447107
		if i > 0 {
			g[i] = g[i-1] * 48271
			w[i] = w[i-1] * 0x7b83abccd0fc0709
		}
	}
	return map[string][]uint64{"weekly": a, "drift": b, "geometric-even": g, "geometric-wrap": w}
}

func TestNewPatterns(t *testing.T) {
	for name, a := range patterns() {
		t.Run(name, func(t *testing.T) {
			verify(t, a)
			got, _ := Encode(a)
			baseline, _ := EncodeBaseline(a)
			want := "periodic"
			if name == "geometric-even" || name == "geometric-wrap" {
				want = "geometric"
			}
			if got.Encoding() != want {
				t.Fatalf("wanted %q, found %q", want, got.Encoding())
			}
			t.Logf("%s: %d -> %d bytes", name, baseline.Bytes(), got.Bytes())
			corrupted := append([]uint64(nil), a...)
			corrupted[933] ^= 1 << 47 // Outside the initial candidate probes.
			verify(t, corrupted)
			fallback, _ := Encode(corrupted)
			if fallback.Encoding() == want {
				t.Fatal("selected a formula that failed exact verification")
			}
		})
	}
}

func TestPatternsRejectOutOfModelGeometric(t *testing.T) {
	a := make([]uint64, MaxRows)
	a[0] = 48271
	for i := 1; i < len(a); i++ {
		a[i] = a[i-1] * 48271 % 2147483647
	}
	verify(t, a)
	x, _ := Encode(a)
	if x.Encoding() == "geometric" {
		t.Fatal("this mode is not prime-modulus arithmetic")
	}
}

func TestSavedPatternBytes(t *testing.T) {
	all := patterns()
	for k, v := range cases() {
		all[k] = v
	}
	for name, a := range all {
		block, _ := Encode(a)
		encoded, err := block.MarshalBinary()
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := ParseBlock(encoded)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		encoded[0] = 255
		if _, err = ParseBlock(encoded); err == nil {
			t.Fatal("accepted invalid encoding")
		}
		for i, want := range a {
			if have, ok := decoded.At(i); !ok || have != want {
				t.Fatalf("%s/%d", name, i)
			}
		}
		if plain, _ := block.MarshalBinary(); plain[0] == 255 {
			t.Fatal("source block mutated")
		}
	}
}
func FuzzSavedPatternBytes(f *testing.F) {
	for _, a := range patterns() {
		block, _ := Encode(a)
		encoded, _ := block.MarshalBinary()
		f.Add(encoded)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) > 9000 {
			return
		}
		block, err := ParseBlock(b)
		if err != nil {
			return
		}
		for i := 0; i < block.Len(); i++ {
			if _, ok := block.At(i); !ok {
				t.Fatalf("row %d", i)
			}
		}
	})
}

func FuzzNewPatterns(f *testing.F) {
	f.Add(uint64(8), uint64(48271), byte(7), uint16(MaxRows))
	f.Add(uint64(5), uint64(7), byte(31), uint16(921))
	f.Fuzz(func(t *testing.T, base, step uint64, p byte, n uint16) {
		size := int(n)%MaxRows + 1
		period := int(p)%maxPeriod + 1
		a, b := make([]uint64, size), make([]uint64, size)
		motif := make([]uint64, period)
		r := rand.New(rand.NewPCG(base, step))
		for i := range motif {
			motif[i] = r.Uint64()
		}
		for i := range a {
			a[i] = motif[i%period] + uint64(i/period)*step
			b[i] = base
			base *= step
		}
		verify(t, a)
		verify(t, b)
	})
}

func BenchmarkNewPatterns(b *testing.B) {
	all := patterns()
	all["noise"] = cases()["noise"]
	all["narrow"] = cases()["narrow"]
	for _, name := range []string{"weekly", "drift", "geometric-wrap", "noise", "narrow"} {
		a := all[name]
		for _, cfg := range []struct {
			name   string
			encode func([]uint64) (Block, error)
		}{{"baseline", EncodeBaseline}, {"auto", Encode}} {
			b.Run(name+"/"+cfg.name, func(b *testing.B) {
				for b.Loop() {
					result, _ = cfg.encode(a)
				}
			})
			block, _ := cfg.encode(a)
			b.Run(name+"/point-"+cfg.name, func(b *testing.B) {
				i := 0
				for b.Loop() {
					point, _ = block.At(i & 1023)
					i += 719
				}
			})
		}
	}
}
