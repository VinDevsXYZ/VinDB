package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestNativeVDONTypedValues(t *testing.T) {
	values := []string{
		`null`, `true`, `false`, `0`, `-0`, `9223372036854775807`, `-9223372036854775808`, `999999999999999999999999999`, `1.25e-8`,
		`"السلام عليكم / 日本語"`, `"a\\b\n\u0001\ud800"`, `["a",{"arr":[null,[-1,true]],"a b":{"":{}}}]`,
		` {"\ud800": "two \\ quote \"", "x":{},"empty":[],"array":[ true ,  7 ] } `,
	}
	for _, s := range values {
		b, e := nativeValue(nil, []byte(s))
		if e != nil {
			t.Fatalf("%s: %v", s, e)
		}
		c := nativeCursor{b}
		got, e := c.value(nil, 0)
		if e != nil || len(c.p) != 0 {
			t.Fatalf("%s: %v", s, e)
		}
		wantB, e := nativeValue(nil, got)
		if e != nil || !bytes.Equal(wantB, b) {
			t.Fatalf("not exact: %s -> %s: %v", s, got, e)
		}
	}
	deep := []byte(strings.Repeat("[", valueDepth+3) + "1" + strings.Repeat("]", valueDepth+3))
	if _, e := nativeValue(nil, deep); e == nil {
		t.Fatal("excess nesting accepted")
	}
}
func TestNativeJournalFormatAndLegacyUpgrade(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, "legacy.vj")
	fresh := filepath.Join(dir, "fresh.vj")
	next := filepath.Join(dir, "new.vj")
	setup := journalSetup{Collection: "Assets", IDField: "id", Indexes: []string{"rarity"}}
	fs, e := journalFrame(journalEvent{Setup: &setup}, false)
	if e != nil {
		t.Fatal(e)
	}
	event := journalEvent{Revision: 1, Changes: []mutation{{Put: Record{"id": json.RawMessage(`"x"`), "rarity": json.RawMessage(`"rare"`), "info": json.RawMessage(`{"a":[1,2.9,null],"size":9007199254740993}`)}}}}
	old, e := journalFrame(event, false)
	if e != nil {
		t.Fatal(e)
	}
	source := append(append([]byte(journalMagic), fs...), old...)
	if e = os.WriteFile(legacy, source, 0600); e != nil {
		t.Fatal(e)
	}
	if e = initJournal(fresh, setup); e != nil {
		t.Fatal(e)
	}
	for _, p := range []string{fresh, next} {
		if p == next {
			if j, e := upgradeJournal(legacy, next); e != nil || j.revision != 1 {
				t.Fatalf("upgrade: %v", e)
			}
			if _, e := upgradeJournal(legacy, next); e == nil {
				t.Fatal("overwrote existing file")
			}
			if after, e := os.ReadFile(legacy); e != nil || !bytes.Equal(after, source) {
				t.Fatal("legacy changed")
			}
		}
		j, e := openJournal(p)
		if e != nil {
			t.Fatal(e)
		}
		if !j.native {
			t.Fatal("native header missing")
		}
		if p == fresh {
			expected := uint64(0)
			if e = j.transact(&expected, event.Changes); e != nil {
				t.Fatal(e)
			}
		}
		if j.revision != 1 || !reflect.DeepEqual(j.rows["s:x"], event.Changes[0].Put) {
			t.Fatalf("row mismatch: %+v", j.rows)
		}
		j.file.Close()
		data, e := os.ReadFile(p)
		if e != nil || !bytes.HasPrefix(data, []byte(nativeJournalMagic)) || bytes.Contains(data, []byte(`"revision":`)) || bytes.Contains(data, []byte(`"rarity":`)) {
			t.Fatal("unexpected JSON persistence")
		}
	}
}
func TestNativeEventRejectsTruncation(t *testing.T) {
	e := journalEvent{Revision: 3, Changes: []mutation{{Put: Record{"id": json.RawMessage("56"), "n": json.RawMessage(`{"x":[6,7,"x"]}`)}}}}
	b, err := encodeNativeEvent(e)
	if err != nil {
		t.Fatal(err)
	}
	for i := range b {
		if _, err := decodeNativeEvent(b[:i]); err == nil {
			t.Fatalf("incomplete payload accepted at %d", i)
		}
	}
	if _, err := decodeNativeEvent(append(b, 0)); err == nil {
		t.Fatal("accepted trailing byte")
	}
}

func BenchmarkJournalFormats(b *testing.B) {
	event := journalEvent{Revision: 971, Changes: []mutation{
		{Put: Record{"id": json.RawMessage(`"asset-25"`), "name": json.RawMessage(`"Quarterframe"`), "rarity": json.RawMessage(`"common"`), "metadata": json.RawMessage(`{"kind":"mesh","tags":["catalog","demo"],"price":25.75,"active":true,"description":null}`)}},
		{Put: Record{"id": json.RawMessage(`"asset-26"`), "name": json.RawMessage(`"Minor light"`), "rarity": json.RawMessage(`"rare"`), "metadata": json.RawMessage(`{"kind":"mesh","tags":["catalog","demo"],"price":10,"active":false,"description":null}`)}},
	}}
	for _, version := range []struct {
		name   string
		native bool
	}{{"JSON-v1", false}, {"VDON-v2", true}} {
		b.Run(version.name, func(b *testing.B) {
			sample, e := journalFrame(event, version.native)
			if e != nil {
				b.Fatal(e)
			}
			b.ReportAllocs()
			b.ReportMetric(float64(len(sample)), "bytes/frame")
			for i := 0; i < b.N; i++ {
				frame, e := journalFrame(event, version.native)
				if e != nil {
					b.Fatal(e)
				}
				var decoded journalEvent
				if version.native {
					decoded, e = decodeNativeEvent(frame[40:])
				} else {
					e = strictJSON(frame[40:], &decoded)
				}
				if e != nil || decoded.Revision != event.Revision {
					b.Fatal("codec round-trip")
				}
			}
		})
	}
}

func FuzzNativeVDONRoundTrip(f *testing.F) {
	for _, sample := range []string{`{"a":[false,"b",null,1e-3]}`, `["\ud800","\uFFFD","\uD83D\uDE03"]`, `-0`, `{"a":"1"}`, `"a\n"`} {
		f.Add(sample)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		if len(raw) > 65536 {
			return
		}
		packed, e := nativeValue(nil, json.RawMessage(raw))
		if e != nil {
			return
		}
		c := nativeCursor{packed}
		decoded, e := c.value(nil, 0)
		if e != nil || len(c.p) != 0 || !json.Valid(decoded) {
			t.Fatalf("invalid replay for %q: %q %v", raw, decoded, e)
		}
		canonical, e := nativeValue(nil, decoded)
		if e != nil || !bytes.Equal(canonical, packed) {
			t.Fatalf("mismatched native bytes: %q -> %q (%v)", raw, decoded, e)
		}
	})
}
