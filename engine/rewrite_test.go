package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const (
	oldText = "Projects(id):\n  -\n    id: 1\n    name: 'hull'\n"
	newText = "^2 = {'ready': True, 'status': 'pending'}\nProjects(id):\n  -\n    id: 1\n    item: ^2\n  -\n    id: '1'\n    item: ^2_delta({'ready': False})\n"
)

func rewriteEncode(t *testing.T, text string) []byte {
	t.Helper()
	cat, err := readCatalog(strings.NewReader(text))
	if err != nil {
		t.Fatal(err)
	}
	b, err := encodePacked(cat)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func rewriteWrite(t *testing.T, path string, b []byte) {
	t.Helper()
	if err := os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
}

func rewriteFixture(t *testing.T) (rewritePlan, []byte, []byte) {
	t.Helper()
	dir := t.TempDir()
	old, next := rewriteEncode(t, oldText), rewriteEncode(t, newText)
	p := rewritePlan{target: filepath.Join(dir, "catalog.vindb"), source: filepath.Join(dir, "edited.vdon"), expected: fmt.Sprintf("%x", sha256.Sum256(old))}
	rewriteWrite(t, p.target, old)
	rewriteWrite(t, p.source, []byte(newText))
	return p, old, next
}

func checkPublished(t *testing.T, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s not byte-identical", path)
	}
	if _, err = decodePacked(got); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil || st.Mode().Perm()&0077 != 0 {
		t.Fatal("expected private file", st, err)
	}
}

func rewriteCLI(t *testing.T, args ...string) rewriteReceipt {
	t.Helper()
	var out bytes.Buffer
	if err := run(args, nil, &out); err != nil {
		t.Fatal(args, err)
	}
	var r rewriteReceipt
	if err := json.Unmarshal(out.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestRewriteRoundTrip(t *testing.T) {
	p, old, next := rewriteFixture(t)
	reader, err := os.Open(p.target)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	h := rewriteCLI(t, "snapshot-hash", p.target)
	if h.SHA256 != p.expected || h.Bytes != len(old) {
		t.Fatal(h)
	}
	r := rewriteCLI(t, "rewrite", p.source, p.target, h.SHA256)
	if !r.Changed || r.Previous != p.expected || r.SHA256 != snapshotDigest(next) || r.Bytes != len(next) {
		t.Fatal(r)
	}
	checkPublished(t, p.target, next)
	checkPublished(t, r.Backup, old)
	stillOld, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(stillOld, old) {
		t.Fatal("open reader affected", err)
	}
	before, err := os.Stat(p.target)
	if err != nil {
		t.Fatal(err)
	}
	noop := rewriteCLI(t, "rewrite", p.source, p.target, r.SHA256)
	after, err := os.Stat(p.target)
	if err != nil || !os.SameFile(before, after) || noop.Changed || noop.Backup != "" || noop.SHA256 != r.SHA256 {
		t.Fatal(noop, err)
	}
	for _, args := range [][]string{{"rewrite", p.source, p.target, h.SHA256}, {"rollback", p.target, h.SHA256, r.Previous}} {
		if err = run(args, nil, io.Discard); !errors.Is(err, errConflict) {
			t.Fatal("expected stale revision conflict", err)
		}
		checkPublished(t, p.target, next)
	}
	restored := rewriteCLI(t, "rollback", p.target, r.SHA256, r.Previous)
	if !restored.Changed || restored.SHA256 != h.SHA256 || restored.Previous != r.SHA256 {
		t.Fatal(restored)
	}
	checkPublished(t, p.target, old)
	checkPublished(t, restored.Backup, next)
	redo := rewriteCLI(t, "rollback", p.target, h.SHA256, restored.Previous)
	checkPublished(t, p.target, next)
	if redo.Backup != r.Backup {
		t.Fatal("did not reuse verified previous copy")
	}
}

func TestRewriteInvalid(t *testing.T) {
	p, old, _ := rewriteFixture(t)
	for _, s := range []string{"", oldText + "run:\n  count Projects\n", oldText + "  -\n    id: 1\n", "Projects(id):\n  -\n    id: ^2\n", "[{}]", oldText + "    n: 9007199254740993\n"} {
		rewriteWrite(t, p.source, []byte(s))
		if _, err := rewriteSnapshot(p, nil); err == nil {
			t.Fatal("accepted invalid VDON", s)
		}
		checkPublished(t, p.target, old)
	}
	rewriteWrite(t, p.source, []byte(newText))
	for _, args := range [][]string{{"rewrite"}, {"snapshot-hash"}, {"rollback", p.target, p.expected, ""}, {"rollback", p.target, p.expected, "../another"}, {"rewrite", p.source, p.target, "-"}, {"rewrite", p.source, p.target, strings.Repeat("0", 64)}} {
		if err := run(args, nil, io.Discard); err == nil {
			t.Fatal("accepted", args)
		}
		checkPublished(t, p.target, old)
	}
	for _, bad := range [][]byte{old[:len(old)-1], []byte(journalMagic), []byte("VINDBP2\ntruncated")} {
		rewriteWrite(t, p.target, bad)
		p.expected = snapshotDigest(bad)
		if err := run([]string{"snapshot-hash", p.target}, nil, io.Discard); err == nil {
			t.Fatal("accepted invalid snapshot")
		}
		if _, err := rewriteSnapshot(p, nil); err == nil {
			t.Fatal("overwrote invalid snapshot")
		}
		if b, err := os.ReadFile(p.target); err != nil || !bytes.Equal(b, bad) {
			t.Fatal("changed invalid input", err)
		}
	}
}

func TestRewriteSpecialFiles(t *testing.T) {
	for _, kind := range []string{"target-link", "source-link", "lock-link", "backup-link", "fifo", "hardlink", "locked-source", "oversized"} {
		t.Run(kind, func(t *testing.T) {
			p, old, _ := rewriteFixture(t)
			dir := filepath.Dir(p.target)
			original := p.target
			var err error
			switch kind {
			case "target-link":
				p.target = filepath.Join(dir, "link.vindb")
				err = os.Symlink(original, p.target)
			case "source-link":
				link := filepath.Join(dir, "link.vdon")
				err = os.Symlink(p.source, link)
				p.source = link
			case "lock-link":
				err = os.Symlink(original, filepath.Join(dir, ".vindb-rewrite.lock"))
			case "backup-link":
				err = os.Symlink(original, previousSnapshot(p.target, p.expected))
			case "fifo":
				p.source = filepath.Join(dir, "pipe")
				err = syscall.Mkfifo(p.source, 0600)
			case "hardlink":
				err = os.Link(original, filepath.Join(dir, "alias.vindb"))
			case "locked-source":
				f, e := os.OpenFile(p.source, os.O_RDWR, 0)
				if e != nil {
					t.Fatal(e)
				}
				defer f.Close()
				err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
			case "oversized":
				err = os.Truncate(p.source, packLimit+1)
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err = rewriteSnapshot(p, nil); err == nil {
				t.Fatal("accepted unsafe path")
			}
			checkPublished(t, original, old)
		})
	}
}

func TestRewriteBackupIntegrity(t *testing.T) {
	p, old, next := rewriteFixture(t)
	backup := previousSnapshot(p.target, p.expected)
	rewriteWrite(t, backup, next) // A valid snapshot, but not this revision.
	if _, err := rewriteSnapshot(p, nil); err == nil {
		t.Fatal("overwrote a mismatched existing backup")
	}
	checkPublished(t, p.target, old)
	checkPublished(t, backup, next)
	rewriteWrite(t, backup, old)
	r, err := rewriteSnapshot(p, nil)
	if err != nil {
		t.Fatal(err)
	}
	rewriteWrite(t, r.Backup, next)
	if err = run([]string{"rollback", p.target, r.SHA256, r.Previous}, nil, io.Discard); err == nil {
		t.Fatal("restored mismatched backup")
	}
	checkPublished(t, p.target, next)
}

func TestRewriteConcurrentPublishers(t *testing.T) {
	p, old, next := rewriteFixture(t)
	other := p
	other.source = filepath.Join(filepath.Dir(p.source), "other.vdon")
	text := strings.Replace(oldText, "hull", "sail", 1)
	rewriteWrite(t, other.source, []byte(text))
	alternate := rewriteEncode(t, text)
	start := make(chan struct{})
	done := make(chan error, 2)
	for _, plan := range []rewritePlan{p, other} {
		go func() {
			<-start
			_, err := rewriteSnapshot(plan, nil)
			done <- err
		}()
	}
	close(start)
	a, b := <-done, <-done
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, errConflict) {
		t.Fatalf("expected one success and one conflict: %v, %v", a, b)
	}
	current, err := os.ReadFile(p.target)
	if err != nil || !(bytes.Equal(current, next) || bytes.Equal(current, alternate)) {
		t.Fatal("not a complete winning snapshot", err)
	}
	checkPublished(t, previousSnapshot(p.target, p.expected), old)
}

func TestRewriteFaults(t *testing.T) {
	for _, point := range []string{"stage-partial", "stage-synced", "backup-written", "backup-synced", "renamed", "corrupt-stage", "corrupt-backup", "replace-target"} {
		t.Run(point, func(t *testing.T) {
			p, old, next := rewriteFixture(t)
			errInjected := errors.New("injected failure")
			_, err := rewriteSnapshot(p, func(step string) error {
				if point == step {
					return errInjected
				}
				if point == "corrupt-stage" && step == "stage-synced" {
					files, e := filepath.Glob(filepath.Join(filepath.Dir(p.target), ".vindb-rewrite-stage-*"))
					if e != nil || len(files) != 1 {
						t.Fatal(e, files)
					}
					rewriteWrite(t, files[0], old)
				}
				if point == "corrupt-backup" && step == "backup-synced" {
					rewriteWrite(t, previousSnapshot(p.target, p.expected), next)
				}
				if point == "replace-target" && step == "backup-synced" {
					rewriteWrite(t, p.target, next)
				}
				return nil
			})
			if err == nil {
				t.Fatal("expected failure")
			}
			if point == "renamed" {
				if !strings.Contains(err.Error(), "durability uncertain") {
					t.Fatal(err)
				}
				checkPublished(t, p.target, next)
				checkPublished(t, previousSnapshot(p.target, p.expected), old)
			} else if point == "replace-target" {
				if !errors.Is(err, errConflict) {
					t.Fatal(err)
				}
				checkPublished(t, p.target, next)
			} else {
				checkPublished(t, p.target, old)
			}
			files, e := filepath.Glob(filepath.Join(filepath.Dir(p.target), ".vindb-rewrite-stage-*"))
			if e != nil || len(files) != 0 {
				t.Fatal("failed to clean staging", e, files)
			}
		})
	}
}

func rewritePagedFixture(t *testing.T) (rewritePlan, []byte, []byte) {
	t.Helper()
	p, _, _ := rewriteFixture(t)
	encode := func(text string) []byte {
		cat, err := readCatalog(strings.NewReader(text))
		if err != nil {
			t.Fatal(err)
		}
		b, err := encodePackedPaged(cat)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	field := "    description: '" + strings.Repeat("a", 17000) + "'\n"
	old, next := encode(oldText+field), encode(newText+field)
	p.expected = snapshotDigest(old)
	rewriteWrite(t, p.target, old)
	rewriteWrite(t, p.source, []byte(newText+field))
	return p, old, next
}

func TestRewritePaged(t *testing.T) {
	p, old, next := rewritePagedFixture(t)
	h := rewriteCLI(t, "snapshot-hash", p.target)
	if h.SHA256 != p.expected {
		t.Fatal(h)
	}
	r := rewriteCLI(t, "rewrite", p.source, p.target, h.SHA256)
	checkPublished(t, p.target, next)
	checkPublished(t, r.Backup, old)
	other := rewriteEncode(t, oldText)
	rewriteWrite(t, previousSnapshot(p.target, snapshotDigest(other)), other)
	if err := run([]string{"rollback", p.target, r.SHA256, snapshotDigest(other)}, nil, io.Discard); err == nil {
		t.Fatal("allowed silent P2 to P1 downgrade")
	}
	checkPublished(t, p.target, next)
	rewriteCLI(t, "rollback", p.target, r.SHA256, p.expected)
	checkPublished(t, p.target, old)
	old[len(old)-1] ^= 1
	rewriteWrite(t, p.target, old)
	p.expected = snapshotDigest(old)
	if _, err := rewriteSnapshot(p, nil); err == nil {
		t.Fatal("rewrote corrupt final page")
	}
}

func TestRewriteSIGKILL(t *testing.T) {
	if point := os.Getenv("VINDB_TEST_KILL_AT"); point != "" {
		dir := os.Getenv("VINDB_TEST_DIR")
		if dir == "" {
			t.Fatal("no test path")
		}
		p := rewritePlan{source: filepath.Join(dir, "edited.vdon"), target: filepath.Join(dir, "catalog.vindb"), expected: os.Getenv("VINDB_TEST_EXPECTED")}
		_, err := rewriteSnapshot(p, func(step string) error {
			if point == step {
				return syscall.Kill(os.Getpid(), syscall.SIGKILL)
			}
			return nil
		})
		t.Fatalf("did not reach kill point %s: %v", point, err)
	}
	for version, fixture := range map[string]func(*testing.T) (rewritePlan, []byte, []byte){"P1": rewriteFixture, "P2": rewritePagedFixture} {
		for _, point := range []string{"stage-partial", "stage-synced", "backup-written", "backup-synced", "renamed"} {
			t.Run(version+"/"+point, func(t *testing.T) {
				p, old, next := fixture(t)
				cmd := exec.Command(os.Args[0], "-test.run=^TestRewriteSIGKILL$")
				cmd.Env = append(os.Environ(), "VINDB_TEST_KILL_AT="+point, "VINDB_TEST_DIR="+filepath.Dir(p.target), "VINDB_TEST_EXPECTED="+p.expected)
				out, err := cmd.CombinedOutput()
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
					t.Fatalf("expected SIGKILL, got %v: %s", err, out)
				}
				backup := previousSnapshot(p.target, p.expected)
				if point == "renamed" {
					checkPublished(t, p.target, next)
					checkPublished(t, backup, old)
					if _, err = rewriteSnapshot(p, nil); !errors.Is(err, errConflict) {
						t.Fatal("stale retry accepted", err)
					}
				} else {
					checkPublished(t, p.target, old)
					if point == "backup-synced" {
						checkPublished(t, backup, old)
					}
					if _, err = rewriteSnapshot(p, nil); err != nil {
						t.Fatal("safe retry failed", err)
					}
					checkPublished(t, p.target, next)
					checkPublished(t, backup, old)
				}
				rewriteCLI(t, "rollback", p.target, snapshotDigest(next), p.expected)
				checkPublished(t, p.target, old)
			})
		}
	}
}
