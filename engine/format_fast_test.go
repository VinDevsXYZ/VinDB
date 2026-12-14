package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestFormatFastPlainASCIIContract(t *testing.T) {
	values := []string{"", "Ahmed's", "quote:\"", "slash:\\", "literal\\n", "a<b>&c", "café", "كلام", "😀", "\u2028\u2029", strings.Repeat("long plain value ", 1100)}
	for i := 0; i < 256; i++ {
		values = append(values, "prefix "+string(rune(i))+" suffix")
	}
	for _, v := range values {
		p, e := json.Marshal(v)
		if e != nil {
			t.Fatal(e)
		}
		q, e := notation(p)
		if e != nil || q != encode(v) {
			t.Fatalf("encoding for %q: %q, %v", v, q, e)
		}
		raw, e := decode(q)
		if e != nil {
			t.Fatal(e)
		}
		var result string
		if e = json.Unmarshal(raw, &result); e != nil || result != v {
			t.Fatalf("roundtrip for %q: %q, %v", v, result, e)
		}
	}
	for _, s := range []string{"'unfinished", "'raw\nnewline'", "'bad\\z'", "'two' 'tokens'", "'a' bad", "'backslash\\'"} {
		if _, e := decode(s); e == nil {
			t.Fatalf("accepted malformed %q", s)
		}
	}
}
