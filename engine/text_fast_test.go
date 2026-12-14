package main

import (
	"bytes"
	"encoding/json"
	"math/rand"
	"strings"
	"testing"
)

func TestTextFastFieldsMatchGrammar(t *testing.T) {
	cases := []string{"    x: ''", "    _: 0", "    'a: b': 'c'", "    'a\\'b': 'x'", "    '': True", "    'δοκιμή': 1", "    a9: 'hello'", "     id: 1", "    9a: 2", "    x: ", "    a: \t", "    a: b: c", "    's': {'v': 7}", "    x : y"}
	rnd := rand.New(rand.NewSource(8341))
	alphabet := []byte(" abcABC012?!_:'\\\"{}[]")
	for i := 0; i < 5000; i++ {
		var buf strings.Builder
		if i%2 == 0 {
			buf.WriteString("    ")
		}
		for j, n := 0, rnd.Intn(24); j < n; j++ {
			buf.WriteByte(alphabet[rnd.Intn(len(alphabet))])
		}
		cases = append(cases, buf.String())
	}
	for _, line := range cases {
		a := fieldPattern.FindStringSubmatch(line)
		k, v, ok, e := splitTextField(line)
		if (a != nil) != ok {
			t.Fatalf("field recognition differs for %q", line)
		}
		if a != nil {
			expected, err := parseField(a[1])
			if (err != nil) != (e != nil) || expected != k || v != a[2] {
				t.Fatalf("field parse differs for %q", line)
			}
		}
	}
}
func TestVDONConvertedReferencesIndependent(t *testing.T) {
	const source = "^2 = {'x': 'same', 'z': {'q': 3}}\n\nA(id):\n  -\n    id: 1\n    v: ^2\n  -\n    id: 2\n    v: ^2\n  -\n    id: 3\n    v: ^2_delta({'x': 'another'})\n"
	rows, e := readCatalog(strings.NewReader(source))
	if e != nil {
		t.Fatal(e)
	}
	a, b, c := rows[0].Records[0]["v"], rows[0].Records[1]["v"], rows[0].Records[2]["v"]
	a[0] = 'X'
	if !json.Valid(b) || !bytes.Contains(b, []byte("same")) || !bytes.Contains(c, []byte("another")) || !bytes.Contains(c, []byte("\"q\":3")) {
		t.Fatalf("unexpected references %s, %s", b, c)
	}
}
