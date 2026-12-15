package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type streamTail func([]byte) (int, error)

func (f streamTail) Read(p []byte) (int, error) { return f(p) }

// A footer can be late on a pipe. At this point output exceeds the decoder's
// 64 KiB buffer, so the test exercises a real staged prefix, not just RAM.
func TestVDONImportBeforeFooter(t *testing.T) {
	src := "{\"id\":1,\"value\":\"" + strings.Repeat("s", 96<<10) + "\"}\n"
	var wire bytes.Buffer
	if err := run([]string{"encode-vdon-stream", "Events", "id"}, strings.NewReader(src), &wire); err != nil {
		t.Fatal(err)
	}
	end := bytes.LastIndex(wire.Bytes(), []byte("\nend ")) + 1
	if end <= 0 {
		t.Fatal("missing test stream footer")
	}
	for _, race := range []bool{false, true} {
		dir := t.TempDir()
		path := filepath.Join(dir, "events.jsonl")
		var stdout bytes.Buffer
		lateErr := errors.New("simulated read failure")
		observed := false
		tail := streamTail(func(_ []byte) (int, error) {
			observed = true
			if _, err := os.Lstat(path); !os.IsNotExist(err) {
				t.Fatalf("destination visible before footer: %v", err)
			}
			entries, err := os.ReadDir(dir)
			if err != nil || len(entries) != 1 {
				t.Fatalf("expected a single staging file, got %v: %v", entries, err)
			}
			st, err := entries[0].Info()
			if err != nil || st.Size() < 64<<10 || st.Mode().Perm()&0077 != 0 {
				t.Fatalf("staged prefix missing or not private: %v (%v)", st, err)
			}
			if !race {
				return 0, lateErr
			}
			if err := os.WriteFile(path, []byte("other writer"), 0600); err != nil {
				t.Fatal(err)
			}
			return 0, io.EOF
		})
		input := io.MultiReader(bytes.NewReader(wire.Bytes()[:end]), tail, bytes.NewReader(wire.Bytes()[end:]))
		err := run([]string{"import-vdon-stream", path}, input, &stdout)
		if !observed || err == nil || stdout.Len() != 0 {
			t.Fatalf("late error or race did not block publication: %v", err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		if race {
			got, err := os.ReadFile(path)
			if len(entries) != 1 || err != nil || string(got) != "other writer" {
				t.Fatalf("overwrote concurrent destination or leaked temp: %v (%v)", entries, err)
			}
		} else if len(entries) != 0 {
			t.Fatalf("files after interrupted import: %v", entries)
		}
	}
}
