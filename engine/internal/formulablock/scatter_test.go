package formulablock

import (
	"bytes"
	"testing"
)

func scatterMix(x uint32) uint32 {
	x = (x ^ x>>16) * 0x7feb352d
	x = (x ^ x>>15) * 0x846ca68b
	return x ^ x>>16
}

func TestScatterDirectAccess(t *testing.T) {
	var rows [MaxRows]uint64
	var plain, compact, corrected int
	for block := 0; block < 100; block++ {
		for i := range rows {
			j := uint64(block*MaxRows + i)
			n := uint64(scatterMix(uint32(j)))
			rows[i] = 10 + j*j + 2*j
			if n%17 == 0 {
				rows[i] = n
				corrected++
			}
		}
		b, err := Encode(rows[:])
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := EncodeBaseline(rows[:])
		payload, _ := b.MarshalBinary()
		again, _ := Encode(rows[:])
		againPayload, _ := again.MarshalBinary()
		if !bytes.Equal(payload, againPayload) {
			t.Fatal("non-deterministic encoding")
		}
		reread, err := ParseBlock(payload)
		if err != nil {
			t.Fatal(err)
		}
		for i := range rows {
			j := (i * 719) % MaxRows
			if got, ok := reread.At(j); !ok || got != rows[j] {
				t.Fatalf("block %d row %d: got %d, expected %d", block, j, got, rows[j])
			}
		}
		plain += raw.Bytes()
		compact += b.Bytes()
	}
	t.Logf("%d rows, %d injected exceptions: baseline=%d bytes, encoded=%d bytes", 100*MaxRows, corrected, plain, compact)
	if compact > plain/4 {
		t.Fatal("expected at least 4x savings relative to the exact integer baseline")
	}
}

func TestScatteredNoiseMatchesBaseline(t *testing.T) {
	var rows [MaxRows]uint64
	for block := 0; block < 32; block++ {
		for i := range rows {
			rows[i] = uint64(scatterMix(uint32(block*MaxRows + i)))
		}
		baseline, _ := EncodeBaseline(rows[:])
		actual, _ := Encode(rows[:])
		b, _ := baseline.MarshalBinary()
		a, _ := actual.MarshalBinary()
		if !bytes.Equal(a, b) {
			t.Fatal("unique-mixer data did not use the original size-optimal fallback")
		}
	}
}

func BenchmarkScatterSeek(b *testing.B) {
	var rows [MaxRows]uint64
	for i := range rows {
		j := uint64(100_000 + i)
		rows[i] = 10 + j*j + 2*j
		v := scatterMix(uint32(j))
		if v%17 == 0 {
			rows[i] = uint64(v)
		}
	}
	pattern, _ := Encode(rows[:])
	fallback, _ := EncodeBaseline(rows[:])
	for _, c := range []struct {
		name  string
		block Block
	}{
		{"formula", pattern}, {"frame", fallback},
	} {
		b.Run(c.name, func(b *testing.B) {
			i := 0
			for b.Loop() {
				point, _ = c.block.At(i & (MaxRows - 1))
				i += 719
			}
		})
	}
}
