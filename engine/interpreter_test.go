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

func TestVDONNumericRanges(t *testing.T) {
	src := "A(id):\n"
	for i, n := range []string{"-1.010", "-1", "-0e3", "0.001", "10.00", "9007199254740993", "'10'", "None", "True", "[]", "{}"} {
		src += fmt.Sprintf("  -\n    id: %d\n    n: %s\n", i, n)
	}
	src += "  -\n    id: 99\nrun:\n"
	for pred, n := range map[string]int{
		"n < -1": 1, "n <= -1": 2, "n <= -0": 3, "n < 1e-2147483648": 3,
		"n >= 1e-3": 3, "n > 9007199254740992": 1, "n < 1e2147483647": 6,
		"n >= 1e1 and n <= 10": 1, "n>0 and n<0.00101": 1, "n>=-1 and n<1e1": 3,
		"n>=1 and n!=10 and id>4": 1, "n == -0.0 and n <= 0": 1,
		"n>=0" + strings.Repeat(" and n >= 0", 7): 4,
	} {
		got, err := execVDONTest(t, src+"  count A where "+pred, "-")
		if err != nil || got != fmt.Sprintf("A: %d\n", n) {
			t.Fatalf("%s got %q, %v", pred, got, err)
		}
	}
}

func TestVDONAndNested(t *testing.T) {
	catalog, err := os.ReadFile("../examples/catalog.vdon")
	if err != nil {
		t.Fatal(err)
	}
	src := string(catalog) + "\nrun:\n  select Assets where maker.verified == True and item.stats.weight >= 4 and item.rarity == 'rare' limit 1"
	got, err := execVDONTest(t, src, "-")
	if err != nil || !strings.Contains(got, "steel-crane") || strings.Contains(got, "harbor-crane") {
		t.Fatal(got, err)
	}
	src = "A(id):\n  -\n    id: 1\n    name: 'rock and roll\\'s limit 3'\nrun:\n  print A where name == 'rock and roll\\'s limit 3'   and   id>=1 limit 2"
	got, err = execVDONTest(t, src, "-")
	if err != nil || !strings.Contains(got, "id: 1") {
		t.Fatal(got, err)
	}
	st, err := parseVDONStatement(1, "  count A where id>=1 and id<=10")
	if err != nil {
		t.Fatal(err)
	}
	b := scriptBudget{queries: 1, scanned: 3}
	if _, err = st.matches(Record{"id": []byte("1")}, &b); err == nil || !strings.Contains(err.Error(), "byte budget") {
		t.Fatal("second condition must consume scan budget", err)
	}
}

func TestVDONBadConditions(t *testing.T) {
	src := "A(id):\n  -\n    id: 1\nrun:\n  count A\n  select A "
	for _, bad := range []string{"and id > 2", "where id > '1'", "where id <= True", "where id >= None", "where id < 1e2147483648", "where id == 1 and", "where id==1 and and id==2", "where id==1 or id==2", "where id == 1 where id == 1", "where id=='x'limit 1", "where id==1 and run()", "where id==1" + strings.Repeat(" and id==1", 8)} {
		got, err := execVDONTest(t, src+bad, "-")
		if got != "" || err == nil || !strings.Contains(err.Error(), "line 6:") {
			t.Fatalf("%q got %q, %v", bad, got, err)
		}
	}
}
