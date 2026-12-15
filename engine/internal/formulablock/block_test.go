package formulablock

import (
	"math"
	"math/bits"
	"math/rand/v2"
	"testing"
)

func cases() map[string][]uint64 {
	r := rand.New(rand.NewPCG(13, 42))
	names := []string{"constant", "linear", "quadratic", "outliers", "noise", "narrow", "wrap"}
	x := map[string][]uint64{}
	for _, name := range names {
		x[name] = make([]uint64, 1024)
	}
	for j := range x["linear"] {
		i := uint64(j)
		x["constant"][j] = 55
		x["linear"][j] = 1000 + 5*i
		x["quadratic"][j] = 1000 + 5*i + i*i
		x["outliers"][j] = x["quadratic"][j]
		x["noise"][j] = r.Uint64()
		x["narrow"][j] = 100 + r.Uint64()%5
		x["wrap"][j] = math.MaxUint64 - 3 + 7*i - i*i
	}
	for _, i := range []int{0, 11, 501, 840} {
		x["outliers"][i] ^= 1 << 50
	}
	return x
}

func verify(t *testing.T, a []uint64) {
	t.Helper()
	got, err := Encode(a)
	if err != nil {
		t.Fatal(err)
	}
	baseline, err := EncodeBaseline(a)
	if err != nil || got.Bytes() > baseline.Bytes() {
		t.Fatalf("paid space penalty: %v", err)
	}
	for i, want := range a {
		if x, ok := got.At(i); !ok || x != want {
			t.Fatalf("row %d got %d wanted %d", i, x, want)
		}
		if x, ok := baseline.At(i); !ok || x != want {
			t.Fatalf("baseline row %d got %d wanted %d", i, x, want)
		}
	}
	for _, i := range []int{-1, len(a)} {
		if _, ok := got.At(i); ok {
			t.Fatal("accepted out-of-range read")
		}
	}
}

func TestDetector(t *testing.T) {
	want := map[string]string{"constant": "frame-of-reference", "linear": "linear", "quadratic": "quadratic", "outliers": "quadratic", "noise": "raw", "narrow": "frame-of-reference", "wrap": "quadratic"}
	for name, a := range cases() {
		t.Run(name, func(t *testing.T) {
			verify(t, a)
			got, _ := Encode(a)
			base, _ := EncodeBaseline(a)
			t.Logf("%s: baseline %d bytes, best-case single-width delta estimate %d bytes, automatic %d bytes", got.Encoding(), base.Bytes(), simpleDeltaBytes(a), got.Bytes())
			if got.Encoding() != want[name] {
				t.Fatalf("wanted %s", want[name])
			}
		})
	}
	for n := 1; n < 64; n++ {
		verify(t, cases()["narrow"][:n])
	}
	if _, e := Encode(nil); e == nil {
		t.Fatal("expected length validation")
	}
}

func FuzzExactBlock(f *testing.F) {
	f.Add([]byte{1, 4, 8, 12})
	f.Add([]byte("timeseries numeric block data"))
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) == 0 || len(raw) > MaxRows {
			return
		}
		a := make([]uint64, len(raw))
		for i, v := range raw {
			a[i] = uint64(int8(v))
		}
		verify(t, a)
	})
}

var result Block
var point uint64

func BenchmarkDetector(b *testing.B) {
	for _, name := range []string{"linear", "quadratic", "outliers", "noise", "narrow"} {
		a := cases()[name]
		b.Run(name+"/encode-baseline", func(b *testing.B) {
			for b.Loop() {
				result, _ = EncodeBaseline(a)
			}
		})
		b.Run(name+"/encode-auto", func(b *testing.B) {
			for b.Loop() {
				result, _ = Encode(a)
			}
		})
		block, _ := Encode(a)
		b.Run(name+"/point", func(b *testing.B) {
			i := 0
			for b.Loop() {
				point, _ = block.At(i & 1023)
				i += 719
			}
		})
	}
}

// Comparison reference: one base, a signed minimum delta, one bit width,
// and the packed unsigned differences from that minimum. No seek index.
func simpleDeltaBytes(a []uint64) int {
	if len(a) < 2 {
		return Header + 8*len(a)
	}
	lo, hi := int64(a[1]-a[0]), int64(a[1]-a[0])
	for i := 2; i < len(a); i++ {
		d := int64(a[i] - a[i-1])
		lo, hi = min(lo, d), max(hi, d)
	}
	return Header + 17 + (bits.Len64(uint64(hi)-uint64(lo))*(len(a)-1)+7)/8
}
