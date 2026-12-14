package main

import (
	"bytes"
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)

func execVDONTest(t *testing.T, src string, args ...string) (string, error) {
	t.Helper()
	var buf bytes.Buffer
	err := run(append([]string{"run-vdon"}, args...), strings.NewReader(src), &buf)
	return buf.String(), err
}

func TestVDONInterpreter(t *testing.T) {
	catalog, err := os.ReadFile("../examples/catalog.vdon")
	if err != nil {
		t.Fatal(err)
	}
	plain, err := execVDONTest(t, "ignored", "--plain", "../examples/catalog.vdon")
	if err != nil || !strings.Contains(plain, "Templates(id):") || !strings.Contains(plain, "'kind': 'prefab'") || strings.Contains(plain, "\x1b") {
		t.Fatal(plain, err)
	}
	src := string(catalog) + "\nrun:\n  count Assets where maker.verified == True\n  select Assets where item.rarity == 'rare'\n  count Templates where item.kind != 'prefab'"
	data, err := execVDONTest(t, src, "-")
	if err != nil || !strings.HasPrefix(data, "Assets: 2\n") || !strings.Contains(data, "steel-crane") || strings.Contains(data, "harbor-crane") || !strings.HasSuffix(data, "Templates: 0\n") {
		t.Fatal(data, err)
	}
	colored, err := execVDONTest(t, "\ufeff"+strings.ReplaceAll(src, "\n", "\r\n"), "--color", "-")
	if err != nil || !strings.Contains(colored, "\x1b[") || regexp.MustCompile("\x1b\\[[0-9;]*m").ReplaceAllString(colored, "") != data {
		t.Fatal(colored, err)
	}
	data, err = execVDONTest(t, string(catalog)+"\nrun:\n  print Assets limit 1\n", "-")
	if err != nil || strings.Contains(data, "steel-crane") || !strings.Contains(data, "Showing the first 1") {
		t.Fatal(data, err)
	}
	data, err = execVDONTest(t, "", "../examples/query.vdon")
	if err != nil || !strings.Contains(data, "steel-crane") || strings.Contains(data, "harbor-crane") {
		t.Fatal(data, err)
	}
}

func TestVDONTypedPredicates(t *testing.T) {
	src := "A(id):\n  -\n    id: 1\n    n: 9007199254740993\n    x: None\n    text: 'a\\'s run: language'\n  -\n    id: '1'\n    n: 10.00\n    text: '\\u001b[31m'\nrun:\n"
	for pred, n := range map[string]int{"id == 1": 1, "id == '1'": 1, "n == 9007199254740992": 0, "n == 1e1": 1, "n == '10'": 0, "x == None": 1, "x != None": 0, "z != None": 0, "text == 'a\\'s run: language'": 1, "n != 0": 2} {
		data, err := execVDONTest(t, src+"  count A where "+pred, "--plain", "-")
		if err != nil || data != fmt.Sprintf("A: %d\n", n) {
			t.Fatalf("%s got %q, %v", pred, data, err)
		}
	}
	data, err := execVDONTest(t, src+"  print A", "-")
	if err != nil || strings.Contains(data, "\x1b") {
		t.Fatal(data, err)
	}
}

func TestVDONRefusals(t *testing.T) {
	src := "A(id):\n  -\n    id: 1\nrun:\n  count A\n"
	for _, bad := range []string{"  select B", "print A", "  print A limit 0", "  print A limit 1001", "  count A limit 1", "  import os", "  print A; exit", "run:", "  print A where id == []", "  select A where id == eval(1)", "  exec 'echo hello'", "  print A where id == False or True", "  print A where " + strings.Repeat("x.", 12) + "id == None", "  print A\t", "  print A where x == " + strings.Repeat("[", 65)} {
		data, err := execVDONTest(t, src+bad, "-")
		if data != "" || err == nil || !strings.Contains(err.Error(), "line 6:") {
			t.Fatalf("%s got %q, %v", bad, data, err)
		}
	}
	for input, msg := range map[string]string{
		"A(id):\nrun:":                           "line 2",
		"A(id):\n  -\n    id: ^20":               "line 3",
		"A(id):\n  -\n    field: 3":              "line 2",
		src + strings.Repeat("  count A\n", 64):  "64 statements",
		strings.Repeat("#", scriptSourceLimit+1): "8 MiB",
		strings.Repeat("#", scriptLineLimit+1):   "64 KiB",
		"A(id):\n  -\n    id: 1\n    data: '" + strings.Repeat("x", 50000) + "'\nrun:\n" + strings.Repeat("  print A\n", 24): "1 MiB",
	} {
		data, err := execVDONTest(t, input, "-")
		if data != "" || err == nil || !strings.Contains(err.Error(), msg) {
			t.Fatalf("%s: output size %d, %v", msg, len(data), err)
		}
	}
	for _, args := range [][]string{{}, {"--bad", "-"}, {"-", "-"}, {"."}} {
		if _, err := execVDONTest(t, "", args...); err == nil {
			t.Fatalf("unexpected success: %v", args)
		}
	}
}
