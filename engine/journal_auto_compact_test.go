package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

func autoCompactFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	source, path := filepath.Join(dir, "source.vj"), filepath.Join(dir, "paged.vj")
	if e := initJournal(source, journalSetup{Collection: "Items", IDField: "id", Indexes: []string{"rank"}}); e != nil {
		t.Fatal(e)
	}
	if _, e := rewriteClosedJournal(source, path, true); e != nil {
		t.Fatal(e)
	}
	j, e := openJournal(path)
	if e != nil {
		t.Fatal(e)
	}
	defer j.file.Close()
	rev := uint64(0)
	if e = j.transact(&rev, []mutation{{Put: Record{"id": json.RawMessage(`"a"`), "rank": json.RawMessage("1")}}}); e != nil {
		t.Fatal(e)
	}
	rev++
	if e = j.transact(&rev, []mutation{{Put: Record{"id": json.RawMessage(`"a"`), "rank": json.RawMessage("2")}}, {Put: Record{"id": json.RawMessage(`"b"`), "rank": json.RawMessage("5")}}}); e != nil {
		t.Fatal(e)
	}
	return path
}

func TestAutoCompactProcessKill(t *testing.T) {
	if phase := os.Getenv("VINDB_TEST_ROTATE_KILL"); phase != "" {
		path := os.Getenv("VINDB_TEST_ROTATE_PATH")
		j, e := openJournal(path)
		if e != nil {
			t.Fatal(e)
		}
		if e = j.enableAutoCompact(path); e != nil {
			t.Fatal(e)
		}
		e = j.compactOwnedJournal(func(at string) error {
			if at == phase {
				if other, err := openJournal(path); err == nil {
					other.file.Close()
					t.Fatal("competing writer opened the canonical file during rotation")
				}
				return syscall.Kill(os.Getpid(), syscall.SIGKILL)
			}
			return nil
		})
		t.Fatalf("worker did not die at %s: %v", phase, e)
	}
	for _, phase := range []string{"before-file-sync", "after-file-sync", "after-rename", "after-directory-sync"} {
		t.Run(phase, func(t *testing.T) {
			path := autoCompactFixture(t)
			old, e := openJournal(path)
			if e != nil {
				t.Fatal(e)
			}
			want, e := old.snapshot()
			if e != nil {
				t.Fatal(e)
			}
			old.file.Close()
			bin, e := os.Executable()
			if e != nil {
				t.Fatal(e)
			}
			cmd := exec.Command(bin, "-test.run=^TestAutoCompactProcessKill$")
			cmd.Env = append(os.Environ(), "VINDB_TEST_ROTATE_KILL="+phase, "VINDB_TEST_ROTATE_PATH="+path)
			out, e := cmd.CombinedOutput()
			var exit *exec.ExitError
			if !errors.As(e, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
				t.Fatalf("expected SIGKILL: %v / %s", e, out)
			}
			j, e := openJournal(path)
			if e != nil {
				t.Fatal(e)
			}
			defer j.file.Close()
			got, e := j.snapshot()
			if e != nil || j.revision != 2 || !reflect.DeepEqual(want, got) {
				t.Fatalf("reopened with different logical data: %v / %v", got, e)
			}
			wantEmpty := phase == "after-rename" || phase == "after-directory-sync"
			if (j.paged.tailBytes == 0) != wantEmpty {
				t.Fatalf("unexpected generation after kill: %d bytes", j.paged.tailBytes)
			}
			r, e := j.request(journalRequest{Op: "find", Field: "rank", Value: json.RawMessage("2"), Limit: 5})
			if e != nil || r["total"] != 1 {
				t.Fatalf("index mismatch: %v / %v", r, e)
			}
			rev := j.revision
			if e = j.transact(&rev, []mutation{{Delete: json.RawMessage(`"b"`)}}); e != nil {
				t.Fatal(e)
			}
		})
	}
}

func TestAutoCompactFailureKeepsVerifiedGeneration(t *testing.T) {
	for _, phase := range []string{"after-file-sync", "after-rename"} {
		t.Run(phase, func(t *testing.T) {
			path := autoCompactFixture(t)
			j, e := openJournal(path)
			if e != nil {
				t.Fatal(e)
			}
			defer func() { j.file.Close() }()
			if e = j.enableAutoCompact(path); e != nil {
				t.Fatal(e)
			}
			old, e := os.ReadFile(path)
			if e != nil {
				t.Fatal(e)
			}
			failure := errors.New("simulated I/O failure")
			e = j.compactOwnedJournal(func(at string) error {
				if at == phase {
					return failure
				}
				return nil
			})
			if !errors.Is(e, failure) {
				t.Fatalf("unexpected failure: %v", e)
			}
			renamed := phase == "after-rename"
			if j.poisoned != renamed {
				t.Fatal("incorrect post-failure writer state")
			}
			data, e := os.ReadFile(path)
			if e != nil || reflect.DeepEqual(data, old) == renamed {
				t.Fatalf("unexpected generation after failure: %v", e)
			}
			rev := j.revision
			e = j.transact(&rev, []mutation{{Delete: json.RawMessage(`"b"`)}})
			if (e != nil) != renamed {
				t.Fatalf("unexpected write after failure: %v", e)
			}
		})
	}
}

func TestAutoCompactRejectsAliasedJournals(t *testing.T) {
	path := autoCompactFixture(t)
	j, e := openJournal(path)
	if e != nil {
		t.Fatal(e)
	}
	defer j.file.Close()
	alias := filepath.Join(filepath.Dir(path), "alias")
	if e = os.Symlink(path, alias); e != nil {
		t.Fatal(e)
	}
	if e = j.enableAutoCompact(alias); e == nil {
		t.Fatal("accepted a symlink")
	}
	if e = os.Remove(alias); e != nil {
		t.Fatal(e)
	}
	if e = os.Link(path, alias); e != nil {
		t.Fatal(e)
	}
	if e = j.enableAutoCompact(path); e == nil {
		t.Fatal("accepted multiple hard links")
	}
	if j.autoCompactPath != "" {
		t.Fatal("enabled after rejecting an alias")
	}
}

func TestAutoCompactFilesystemFailures(t *testing.T) {
	tests := []struct {
		name          string
		err           error
		newGeneration bool
		inject        func(*compactIO)
	}{
		{"partial write, no space", syscall.ENOSPC, false, func(o *compactIO) {
			o.write = func(f *os.File, _ journalSetup, _ uint64, _ map[string]Record) error {
				if _, e := f.WriteString(indexedPagedMagic + "incomplete"); e != nil {
					return e
				}
				return syscall.ENOSPC
			}
		}},
		{"file sync I/O error", syscall.EIO, false, func(o *compactIO) {
			o.syncFile = func(*os.File) error { return syscall.EIO }
		}},
		{"rename refused", syscall.EACCES, false, func(o *compactIO) {
			o.publish = func(string, string) error { return syscall.EACCES }
		}},
		{"directory sync I/O error", syscall.EIO, true, func(o *compactIO) {
			o.syncParent = func(string) error { return syscall.EIO }
		}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			path := autoCompactFixture(t)
			j, err := openJournal(path)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { j.file.Close() }()
			if err = j.enableAutoCompact(path); err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			want, err := j.snapshot()
			if err != nil {
				t.Fatal(err)
			}
			ops := realCompactIO()
			tc.inject(&ops)
			err = j.compactOwnedJournalWith(ops, nil)
			if !errors.Is(err, tc.err) {
				t.Fatalf("wrong error: %v", err)
			}
			after, err := os.ReadFile(path)
			if err != nil || reflect.DeepEqual(before, after) == tc.newGeneration {
				t.Fatalf("wrong generation after error: %v", err)
			}
			if j.poisoned != tc.newGeneration {
				t.Fatal("wrong owner state")
			}
			if matches, e := filepath.Glob(filepath.Join(filepath.Dir(path), ".vindb-rotate-*")); e != nil || len(matches) != 0 {
				t.Fatalf("orphaned staging file after a reported error: %v %v", matches, e)
			}
			if other, e := openJournal(path); e == nil {
				other.file.Close()
				t.Fatal("owner lock lost")
			}
			if tc.newGeneration {
				rev := j.revision
				if e := j.transact(&rev, []mutation{{Delete: json.RawMessage(`"a"`)}}); e == nil {
					t.Fatal("uncertain owner continued writing")
				}
			}
			if err = j.file.Close(); err != nil {
				t.Fatal(err)
			}
			j, err = openJournal(path)
			if err != nil {
				t.Fatal(err)
			}
			got, err := j.snapshot()
			if err != nil || j.revision != 2 || !reflect.DeepEqual(got, want) {
				t.Fatalf("reopened with different data: %v", err)
			}
			reply, err := j.request(journalRequest{Op: "find", Field: "rank", Value: json.RawMessage("2"), Limit: 5})
			if err != nil || reply["total"] != 1 {
				t.Fatalf("reopened with incorrect index: %v %v", reply, err)
			}
			rev := j.revision
			if err = j.transact(&rev, []mutation{{Delete: json.RawMessage(`"b"`)}}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
