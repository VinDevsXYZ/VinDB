package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func writePatternFixture(t testing.TB, dir string, n int, dense bool) (string, []byte) {
	t.Helper()
	var b bytes.Buffer
	for i := range n {
		key := strconv.Itoa(1000 + i)
		if !dense && i%3 != 0 {
			key = fmt.Sprintf("%q", key)
		}
		_, _ = fmt.Fprintf(&b, "{\"id\":%s,\"site\":\"https://data.example.org/sensors/region/%04d/20.json\",\"value\":%d", key, i, 3*i*i-2*i+1)
		switch i % 17 {
		case 0:
			b.WriteString(",\"decimal\":1.2300,\"state\":null,\"signed\":-0")
		case 2:
			b.WriteString(",\"state\":\"literal\",\"signed\":2.400e+4")
		case 3:
			b.WriteString(",\"big\":90071992547409912,\"other\":{\"a\":[0,3.100]}")
		case 5:
			b.WriteString(",\"escaped\":\"\\uD83D\\uDE03 \\\\uD806\"")
		}
		_, _ = b.WriteString("}\n")
	}
	p := filepath.Join(dir, "source.ndjson")
	if e := os.WriteFile(p, b.Bytes(), 0600); e != nil {
		t.Fatal(e)
	}
	return p, b.Bytes()
}
func patternTestCommand(t testing.TB, in io.Reader, args ...string) []byte {
	t.Helper()
	var out bytes.Buffer
	if e := run(args, in, &out); e != nil {
		t.Fatalf("%v: %v", args, e)
	}
	return out.Bytes()
}
func comparePatternNDJSON(t testing.TB, want, got []byte) {
	t.Helper()
	normalize := func(b []byte) [][]byte {
		rows := bytes.Split(bytes.TrimSpace(b), []byte{'\n'})
		for i, r := range rows {
			v, e := parsePatternSourceRow(r)
			if e != nil {
				t.Fatal(e)
			}
			rows[i], e = json.Marshal(v)
			if e != nil {
				t.Fatal(e)
			}
		}
		return rows
	}
	a, b := normalize(want), normalize(got)
	if len(a) != len(b) {
		t.Fatalf("row count %d != %d", len(a), len(b))
	}
	for i := range a {
		if !bytes.Equal(a[i], b[i]) {
			t.Fatalf("row %d: got %s, want %s", i, b[i], a[i])
		}
	}
}
func TestPatternSnapshotCompileReadAndExport(t *testing.T) {
	for _, dense := range []bool{true, false} {
		t.Run(fmt.Sprint("dense=", dense), func(t *testing.T) {
			dir := t.TempDir()
			source, want := writePatternFixture(t, dir, 4100, dense)
			snap := filepath.Join(dir, "rows.vindb")
			raw := patternTestCommand(t, nil, "pack-pattern-jsonl", source, snap, "Readings", "id")
			var report patternReport
			if e := json.Unmarshal(raw, &report); e != nil {
				t.Fatal(e)
			}
			var routePages int
			if !dense {
				routePages = 2
			}
			if report.Records != 4100 || report.DenseIDs != dense || report.Leaves != 5 || report.PatternLeaves == 0 || report.RoutePages != routePages {
				t.Fatalf("unexpected report: %+v", report)
			}
			for _, q := range []struct {
				id, field, reply string
			}{
				{"1000", "decimal", "{\"found\":true,\"present\":true,\"value\":1.2300}\n"},
				{"1000", "signed", "{\"found\":true,\"present\":true,\"value\":-0}\n"},
				{"1000", "state", "{\"found\":true,\"present\":true,\"value\":null}\n"},
				{"1000", "absent", "{\"found\":true,\"present\":false}\n"},
				{"-70", "state", "{\"found\":false}\n"},
				{"\"1000\"", "state", "{\"found\":false}\n"},
			} {
				reply := patternTestCommand(t, nil, "get-pattern-packed", snap, q.id, q.field)
				if string(reply) != q.reply {
					t.Fatalf("%s %s: %s", q.id, q.field, reply)
				}
			}
			if got := patternTestCommand(t, nil, "verify-pattern-packed", snap); !bytes.Equal(got, raw) {
				t.Fatal("verify report changed")
			}
			back := filepath.Join(dir, "back.ndjson")
			patternTestCommand(t, nil, "export-pattern-jsonl", snap, back)
			got, e := os.ReadFile(back)
			if e != nil {
				t.Fatal(e)
			}
			comparePatternNDJSON(t, want, got)
			for _, args := range [][]string{
				{"pack-pattern-jsonl", source, snap, "Readings", "id"},
				{"export-pattern-jsonl", snap, back},
				{"verify-large-packed", snap},
			} {
				if e := run(args, nil, io.Discard); e == nil {
					t.Fatalf("accepted %v", args)
				}
			}
		})
	}
}

func TestPatternSnapshotRejectsInvalidPublication(t *testing.T) {
	dir := t.TempDir()
	source, _ := writePatternFixture(t, dir, 2100, false)
	snap := filepath.Join(dir, "good.vindb")
	patternTestCommand(t, nil, "pack-pattern-jsonl", source, snap, "Readings", "id")
	wire, e := os.ReadFile(snap)
	if e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(dir, "bad.vindb")
	copyWire := func(b []byte) {
		t.Helper()
		if e := os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	f, e := os.Open(snap)
	if e != nil {
		t.Fatal(e)
	}
	m, e := readPatternManifest(f)
	f.Close()
	if e != nil {
		t.Fatal(e)
	}
	one := bytes.Clone(wire)
	p := m.data[len(m.data)-1]
	one[p.offset+uint64(p.bytes)-1] ^= 1
	copyWire(one)
	// An on-demand read which routes to intact pages is not a claim that
	// the last leaf or full file is healthy.
	got := patternTestCommand(t, nil, "get-pattern-packed", path, "1000", "signed")
	if !bytes.Contains(got, []byte("\"value\":-0")) {
		t.Fatalf("unexpected intact read: %s", got)
	}
	out := filepath.Join(dir, "not-installed.ndjson")
	if err := run([]string{"export-pattern-jsonl", path, out}, nil, io.Discard); err == nil {
		t.Fatal("late damaged page published")
	}
	if _, err := os.Lstat(out); !os.IsNotExist(err) {
		t.Fatal("destination exists after rejected export")
	}

	// Re-seal the checksum after changing a route: independent evidence
	// is the actual data key and ordinal, not just the manifest digest.
	one = bytes.Clone(wire)
	x := m.routes[0]
	second := largeLE.Uint64(one[x.offset+patternRouteEntry+4:])
	largeLE.PutUint64(one[x.offset+4:], second)
	x.sum = sha256.Sum256(one[x.offset : x.offset+uint64(x.bytes)])
	m.routes[0] = x
	body, e := patternManifestBytes(m)
	if e != nil {
		t.Fatal(e)
	}
	copy(one[largeLE.Uint64(one[8:]):], body)
	h := sha256.Sum256(body)
	copy(one[24:patternHeader], h[:])
	copyWire(one)
	if e = run([]string{"verify-pattern-packed", path}, nil, io.Discard); e == nil {
		t.Fatal("verified re-sealed wrong route")
	}
	dup := filepath.Join(dir, "dup.ndjson")
	rows, e := os.ReadFile(source)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(dup, append(rows, []byte("{\"id\":1000}\n")...), 0600); e != nil {
		t.Fatal(e)
	}
	if e = run([]string{"pack-pattern-jsonl", dup, out, "Readings", "id"}, nil, io.Discard); e == nil || !strings.Contains(e.Error(), "duplicate typed ID") {
		t.Fatalf("duplicate across leaves was not rejected: %v", e)
	}
	if _, err := os.Lstat(out); !os.IsNotExist(err) {
		t.Fatal("destination exists after duplicate ID")
	}
}
func TestPatternRouteMatchesP5Partition(t *testing.T) {
	for i := range 5000 {
		for _, key := range []string{"s:" + strconv.Itoa(i), patternDenseKey(int64(i) - 2500)} {
			if int(routePatternKey(key)>>19) != largeRoute(packedHash(key), 8192) {
				t.Fatal("typed route changed")
			}
		}
	}
}

func TestPatternSnapshotKeepsSmallLeavesWithinCacheBudget(t *testing.T) {
	dir := t.TempDir()
	in, _ := writePatternFixture(t, dir, 12288, true)
	out := filepath.Join(dir, "cached.vindb")
	patternTestCommand(t, nil, "pack-pattern-jsonl", in, out, "Readings", "id")
	f, e := os.Open(out)
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	r, e := newPatternNativeReader(f)
	if e != nil {
		t.Fatal(e)
	}
	for _, p := range r.m.data {
		if _, _, e = r.at(p.start); e != nil {
			t.Fatal(e)
		}
	}
	if len(r.cache) != 12 || len(r.recent) != 12 || r.cacheBytes > patternCacheBytes {
		t.Fatalf("small leaves did not fit the cache: %d %d", len(r.cache), r.cacheBytes)
	}
}

func BenchmarkPatternNativePoint(b *testing.B) {
	for _, dense := range []bool{true, false} {
		dir := b.TempDir()
		input, _ := writePatternFixture(b, dir, 12288, dense)
		snap := filepath.Join(dir, "rows.vindb")
		patternTestCommand(b, nil, "pack-pattern-jsonl", input, snap, "Readings", "id")
		f, e := os.Open(snap)
		if e != nil {
			b.Fatal(e)
		}
		r, e := newPatternNativeReader(f)
		if e != nil {
			b.Fatal(e)
		}
		ids := make([]json.RawMessage, 12288)
		for i := range ids {
			id := strconv.Itoa(1000 + i)
			if !dense && i%3 != 0 {
				id = strconv.Quote(id)
			}
			ids[i] = json.RawMessage(id)
		}
		field := "value"
		for i, id := range ids {
			single, e := r.get(id, &field)
			row, f := r.get(id, nil)
			want := strconv.Itoa(3*i*i - 2*i + 1)
			if e != nil || f != nil || !row.Found || !single.Found || string(row.Record[field]) != want || string(single.Value) != want {
				b.Fatalf("mismatched field and row for %s", id)
			}
		}
		for _, full := range []bool{false, true} {
			b.Run(fmt.Sprintf("dense=%v/full=%v", dense, full), func(b *testing.B) {
				b.ReportAllocs()
				f := &field
				if full {
					f = nil
				}
				for i := range b.N {
					v, e := r.get(ids[(i*7919)%len(ids)], f)
					if e != nil || !v.Found {
						b.Fatal("point read failed", e)
					}
				}
			})
		}
		f.Close()
	}
}
