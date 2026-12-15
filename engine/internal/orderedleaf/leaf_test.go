package orderedleaf

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

func mix(x uint32) uint32 {
	x = (x ^ x>>16) * 0x7feb352d
	x = (x ^ x>>15) * 0x846ca68b
	return x ^ x>>16
}

// Two keys with the same printable content must identify distinct rows.
func fixture(kind string, base int) []Row {
	rows := make([]Row, MaxRows)
	for i := range rows {
		j := base + i
		id := Integer(int64(j))
		hash := mix(uint32(j))
		v := uint64(j)*uint64(j+2) + 10
		if kind == "unique" || kind != "clean" && hash%17 == 0 {
			v = uint64(hash)
		}
		fields := map[string]json.RawMessage{"value": strconv.AppendUint(nil, v, 10)}
		if kind == "mixed" {
			id = Integer(int64(j / 2))
			if j%2 != 0 {
				id = Text(strconv.Itoa(j / 2))
			}
			s := fmt.Sprintf(`"https://eu.example/ingest/%d/log-✅"`, j)
			if hash%17 == 0 {
				s = fmt.Sprintf(`"other/%08x\u2603"`, hash)
			}
			fields["url"] = json.RawMessage(s)
			switch j % 127 {
			case 0:
				fields["value"] = json.RawMessage("null")
			case 1:
				delete(fields, "value")
			case 2:
				fields["value"] = json.RawMessage("-0")
			case 3:
				fields["value"] = json.RawMessage("1.00e+10")
			case 4:
				fields["value"] = json.RawMessage(`{"x":[0,null,"⚠"]}`)
			}
		}
		rows[i] = Row{ID: id, Fields: fields}
	}
	return rows
}

func check(t testing.TB, wire []byte, rows []Row) *Leaf {
	t.Helper()
	leaf, err := Open(wire)
	if err != nil {
		t.Fatal(err)
	}
	for j := range rows {
		i := j * 719 % len(rows)
		r := rows[i]
		if got, ok := leaf.Ordinal(r.ID); !ok || got != i {
			t.Fatalf("ordinal: %d != %d", got, i)
		}
		for field := range leaf.columns {
			want, present := r.Fields[field]
			got, ok := leaf.Lookup(r.ID, field)
			if ok != present || !bytes.Equal(got, want) {
				t.Fatalf("row %d field %q: got %q, want %q", i, field, got, want)
			}
			if ok {
				got[0] ^= 1
				if v, _ := leaf.Lookup(r.ID, field); !bytes.Equal(v, want) {
					t.Fatal("returned bytes alias immutable leaf")
				}
			}
		}
	}
	if _, ok := leaf.Lookup(Text("missing"), "value"); ok {
		t.Fatal("found missing key")
	}
	if _, ok := leaf.Lookup(rows[0].ID, "unknown"); ok {
		t.Fatal("found unknown field")
	}
	return leaf
}

func TestOrderedLeaf(t *testing.T) {
	for _, kind := range []string{"clean", "exceptions", "unique", "mixed"} {
		t.Run(kind, func(t *testing.T) {
			rows := fixture(kind, 0)
			plain, err := EncodeBaseline(rows)
			if err != nil {
				t.Fatal(err)
			}
			wire, err := Encode(rows)
			if err != nil {
				t.Fatal(err)
			}
			again, err := Encode(rows)
			if err != nil || !bytes.Equal(again, wire) {
				t.Fatal("encoding changed")
			}
			leaf := check(t, wire, rows)
			if kind == "unique" {
				if !bytes.Equal(plain, wire) {
					t.Fatal("noise should not pay a pattern penalty")
				}
			} else if len(wire) >= len(plain) {
				t.Fatal("expected net savings")
			}
			if kind == "mixed" {
				if leaf.ids.ends == nil || leaf.columns["url"].width() == 0 || leaf.columns["value"].block.Encoding() != "quadratic" {
					t.Fatal("expected independently fitted text and numeric columns with a typed index")
				}
			} else if leaf.IndexBytes() != 13 {
				t.Fatal("expected dense index")
			}
			t.Logf("%d rows: baseline %d bytes; patterns %d bytes including %d directory bytes", len(rows), len(plain), len(wire), leaf.IndexBytes())
			clear(wire)
			if got, ok := leaf.Lookup(rows[17].ID, "value"); !ok || !bytes.Equal(got, rows[17].Fields["value"]) {
				t.Fatal("reader borrowed wire")
			}
		})
	}
}

func TestExactLimits(t *testing.T) {
	rows := []Row{
		{Integer(-safe), map[string]json.RawMessage{"n": []byte("-9223372036854775808")}},
		{Text("1"), map[string]json.RawMessage{"n": []byte("9223372036854775807")}},
		{Integer(1), map[string]json.RawMessage{"n": []byte("18446744073709551616")}},
		{Integer(safe), map[string]json.RawMessage{"n": []byte("0.1000000000000000001")}},
	}
	wire, err := Encode(rows)
	if err != nil {
		t.Fatal(err)
	}
	check(t, wire, rows)
	for _, bad := range [][]Row{
		nil, make([]Row, MaxRows+1), {{Integer(safe + 1), nil}}, {{Text(""), nil}},
		{{Integer(3), nil}, {Integer(3), nil}}, {{Text("id"), nil}, {Text("id"), nil}},
		{{Text("ID"), map[string]json.RawMessage{"a": []byte("+1")}}},
		{{Text("ID"), map[string]json.RawMessage{"a": []byte(strings.Repeat("0", maxCell+1))}}},
	} {
		if _, err := Encode(bad); err == nil {
			t.Fatal("accepted invalid rows")
		}
	}
}

func TestCorruption(t *testing.T) {
	wire, err := Encode(fixture("mixed", 0))
	if err != nil {
		t.Fatal(err)
	}
	for _, i := range []int{0, 1, 10, len(wire) / 2, len(wire) - 1} {
		if _, err := Open(wire[:i]); err == nil {
			t.Fatal("accepted short leaf")
		}
		copy := bytes.Clone(wire)
		copy[i] ^= 1
		if _, err := Open(copy); err == nil {
			t.Fatal("accepted corrupt leaf")
		}
	}
	// Recompute the checksum so the parser must check directory bounds,
	// ordinal validity and tags independently.
	for _, off := range []int{0, 9, 11, 12, 16, 20, 17 + 4*MaxRows + 1, 17 + 4*MaxRows + 2} {
		b := bytes.Clone(wire[:len(wire)-32])
		b[off] = 255
		sum := sha256.Sum256(b)
		if _, err := Open(append(b, sum[:]...)); err == nil {
			t.Fatalf("accepted malformed body at %d", off)
		}
	}
}

func TestOrderedLeafMatrix(t *testing.T) {
	if os.Getenv("VINDB_LEAF_MATRIX") != "1" {
		t.Skip("opt-in comparison")
	}
	for _, kind := range []string{"clean", "exceptions", "unique", "mixed"} {
		var plain, pattern, ids int
		for j := 0; j < 100; j++ {
			rows := fixture(kind, j*MaxRows)
			a, err := EncodeBaseline(rows)
			if err != nil {
				t.Fatal(err)
			}
			b, err := Encode(rows)
			if err != nil {
				t.Fatal(err)
			}
			leaf := check(t, b, rows)
			plain += len(a)
			pattern += len(b)
			ids += leaf.IndexBytes()
		}
		t.Logf("%s: 100 independent leaves, %d total rows; baseline %d; patterns %d including typed directories %d", kind, 100*MaxRows, plain, pattern, ids)
	}
}

var result json.RawMessage

func BenchmarkLookup(b *testing.B) {
	for _, kind := range []string{"clean", "exceptions", "unique", "mixed"} {
		rows := fixture(kind, 100_000)
		for _, patterns := range []bool{false, true} {
			buf, err := encode(rows, patterns)
			if err != nil {
				b.Fatal(err)
			}
			l, err := Open(buf)
			if err != nil {
				b.Fatal(err)
			}
			for _, field := range []string{"value", "url"} {
				if field == "url" && kind != "mixed" {
					continue
				}
				b.Run(fmt.Sprintf("%s/%s/patterns=%t", kind, field, patterns), func(b *testing.B) {
					b.ReportAllocs()
					i := 0
					for b.Loop() {
						result, _ = l.Lookup(rows[i].ID, field)
						i = (i + 719) % MaxRows
					}
				})
			}
		}
	}
}

// This measures lookup in an already-open leaf. Keep open and build costs
// separately observable; neither of them is included in BenchmarkLookup.
func BenchmarkBuildOpen(b *testing.B) {
	for _, kind := range []string{"exceptions", "mixed"} {
		rows := fixture(kind, 100_000)
		for _, patterns := range []bool{false, true} {
			buf, err := encode(rows, patterns)
			if err != nil {
				b.Fatal(err)
			}
			b.Run(fmt.Sprintf("%s/build/patterns=%t", kind, patterns), func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if _, err := encode(rows, patterns); err != nil {
						b.Fatal(err)
					}
				}
			})
			b.Run(fmt.Sprintf("%s/open/patterns=%t", kind, patterns), func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if _, err := Open(buf); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
