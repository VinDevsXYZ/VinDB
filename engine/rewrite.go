package main

// Whole-file compare-and-swap for immutable local snapshots. All writers use
// the same persistent directory lock: locking the replaced inode would allow
// two writers to hold "the" lock across a rename.
import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

type snapshotRevision struct {
	SHA256 string `json:"sha256"`
	Bytes  int    `json:"bytes"`
}
type rewriteReceipt struct {
	snapshotRevision
	Previous string `json:"previousSha256"`
	Backup   string `json:"backup"`
	Changed  bool   `json:"changed"`
}
type rewritePlan struct {
	source, target, expected, restore string
}

// A callback injected by the test binary only. No environment-driven failure
// switches in the shipped CLI.
type rewriteCheckpoint func(string) error

func (c rewriteCheckpoint) at(point string) error {
	if c != nil {
		return c(point)
	}
	return nil
}

var rewriteHash = regexp.MustCompile("^[0-9a-f]{64}$")

func snapshotDigest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func verifyRewriteData(data []byte) error {
	if !bytes.HasPrefix(data, []byte(packMagic)) && !bytes.HasPrefix(data, []byte(packPagedMagic)) {
		return fmt.Errorf("expected VINDBP1 or VINDBP2; refusing to convert other formats")
	}
	_, err := decodePacked(data)
	return err
}

// Resolve the final component without following links or waiting for a FIFO.
// This is for a trusted local directory; flock does not exclude rogue writers.
func readRewriteFile(path string, target bool) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > packLimit {
		return nil, fmt.Errorf("%s: expected a regular file of at most 256 MiB", path)
	}
	if target && info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return nil, fmt.Errorf("cannot replace a hard-linked target")
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_SH|syscall.LOCK_NB); err != nil {
		return nil, fmt.Errorf("cannot lock %s; use a closed file: %w", path, err)
	}
	before, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(info, before) || before.Size() != info.Size() {
		return nil, fmt.Errorf("%s changed before reading", path)
	}
	data := make([]byte, before.Size())
	if _, err = io.ReadFull(f, data); err != nil {
		return nil, err
	}
	after, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !os.SameFile(before, after) || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return nil, fmt.Errorf("%s changed while reading", path)
	}
	return data, nil
}

func lockRewrites(dir string) (*os.File, error) {
	path := filepath.Join(dir, ".vindb-rewrite.lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && (!info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1) {
		err = fmt.Errorf("expected a regular, singly-linked rewrite lock")
	}
	if err == nil {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// Fixed length, even for long filenames. Bind the previous copy to this
// basename and content so rollback cannot select another target or an arbitrary path.
func previousSnapshot(target, hash string) string {
	name := snapshotDigest([]byte(filepath.Base(target)))[:32]
	return filepath.Join(filepath.Dir(target), ".vindb-"+name+"-"+hash+".previous")
}

func (p rewritePlan) candidate(paged bool) ([]byte, error) {
	if p.restore != "" {
		raw, err := readRewriteFile(previousSnapshot(p.target, p.restore), false)
		if err != nil {
			return nil, err
		}
		if snapshotDigest(raw) != p.restore {
			return nil, fmt.Errorf("rollback backup hash mismatch")
		}
		if bytes.HasPrefix(raw, []byte(packPagedMagic)) != paged {
			return nil, fmt.Errorf("rollback would change snapshot format")
		}
		return raw, nil
	}
	raw, err := readRewriteFile(p.source, false)
	if err != nil {
		return nil, err
	}
	// Cap expansion through VDON footnotes as well as the raw file size.
	catalog, err := readCatalogBounded(bytes.NewReader(raw), &scriptBudget{bytes: 2 * packLimit, values: 16_000_000, scanned: 2 * packLimit})
	if err != nil {
		return nil, err
	}
	if paged {
		return encodePackedPaged(catalog)
	}
	return encodePacked(catalog)
}

func writeRewriteStage(f *os.File, data []byte, check rewriteCheckpoint) error {
	half := len(data) / 2
	if _, err := f.Write(data[:half]); err != nil {
		return err
	}
	if err := check.at("stage-partial"); err != nil {
		return err
	}
	if _, err := f.Write(data[half:]); err != nil {
		return err
	}
	return syncJournal(f)
}

func checkRewriteCopy(path string, want []byte, target bool) error {
	b, err := readRewriteFile(path, target)
	if err != nil {
		return err
	}
	if !bytes.Equal(b, want) {
		return fmt.Errorf("%s: byte comparison failed", path)
	}
	return nil
}

func retainPrevious(path string, old []byte, check rewriteCheckpoint) error {
	// Use an independent copy, not a hard link to the mutable name's inode.
	// A retry may already have published this exact backup before interruption.
	st, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return publishNewFile(path, func(f *os.File) error {
			if _, err := f.Write(old); err != nil {
				return err
			}
			return check.at("backup-written")
		})
	}
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("expected regular backup file")
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = syncJournal(f); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

func rewriteSnapshot(p rewritePlan, check rewriteCheckpoint) (rewriteReceipt, error) {
	var r rewriteReceipt
	if !rewriteHash.MatchString(p.expected) || (p.restore != "" && !rewriteHash.MatchString(p.restore)) {
		return r, fmt.Errorf("expected lowercase whole-file SHA-256")
	}
	dir, name := filepath.Split(p.target)
	if !strings.HasSuffix(strings.ToLower(name), ".vindb") {
		return r, fmt.Errorf("target must end in .vindb")
	}
	if dir == "" {
		dir = "."
	}
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return r, err
	}
	p.target = filepath.Join(dir, name)
	lock, err := lockRewrites(dir)
	if err != nil {
		return r, fmt.Errorf("cannot lock snapshot directory: %w", err)
	}
	defer lock.Close()
	old, err := readRewriteFile(p.target, true)
	if err != nil {
		return r, err
	}
	if snapshotDigest(old) != p.expected {
		return r, fmt.Errorf("%w: snapshot SHA-256 changed", errConflict)
	}
	if err = verifyRewriteData(old); err != nil {
		return r, fmt.Errorf("invalid current snapshot: %w", err)
	}
	next, err := p.candidate(bytes.HasPrefix(old, []byte(packPagedMagic)))
	if err != nil {
		return r, err
	}
	r = rewriteReceipt{snapshotRevision: snapshotRevision{snapshotDigest(next), len(next)}, Previous: p.expected}
	if bytes.Equal(old, next) {
		return r, nil
	}
	stage, err := os.CreateTemp(dir, ".vindb-rewrite-stage-*")
	if err != nil {
		return r, err
	}
	path := stage.Name()
	defer os.Remove(path)
	err = writeRewriteStage(stage, next, check)
	if closeErr := stage.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return r, err
	}
	if err = check.at("stage-synced"); err != nil {
		return r, err
	}
	if err = verifyRewriteData(next); err != nil {
		return r, fmt.Errorf("invalid staged snapshot: %w", err)
	}
	backup := previousSnapshot(p.target, p.expected)
	if err = retainPrevious(backup, old, check); err != nil {
		return r, err
	}
	if err = check.at("backup-synced"); err != nil {
		return r, err
	}
	// Verify all names after both files have been synced. Exact equality to
	// the already decoded buffers checks every byte, including all metadata.
	if err = checkRewriteCopy(path, next, true); err != nil {
		return r, fmt.Errorf("invalid staged copy: %w", err)
	}
	if err = checkRewriteCopy(backup, old, false); err != nil {
		return r, fmt.Errorf("invalid previous snapshot: %w", err)
	}
	if err = checkRewriteCopy(p.target, old, true); err != nil {
		return r, fmt.Errorf("%w: %v", errConflict, err)
	}
	if err = os.Rename(path, p.target); err != nil {
		return r, err
	}
	if err = check.at("renamed"); err == nil {
		err = syncDir(dir)
	}
	if err != nil {
		return r, fmt.Errorf("snapshot replaced but durability uncertain; check snapshot-hash before retry: %w", err)
	}
	r.Backup = backup
	r.Changed = true
	return r, nil
}

func rewriteCommand(args []string, out io.Writer) error {
	var p rewritePlan
	switch {
	case args[0] == "snapshot-hash" && len(args) == 2:
		b, err := readRewriteFile(args[1], false)
		if err != nil {
			return err
		}
		if err = verifyRewriteData(b); err != nil {
			return err
		}
		return json.NewEncoder(out).Encode(snapshotRevision{snapshotDigest(b), len(b)})
	case args[0] == "rewrite" && len(args) == 4:
		p = rewritePlan{source: args[1], target: args[2], expected: args[3]}
	case args[0] == "rollback" && len(args) == 4 && args[3] != "":
		p = rewritePlan{target: args[1], expected: args[2], restore: args[3]}
	default:
		return fmt.Errorf("usage: vindb snapshot-hash FILE | rewrite SOURCE.vdon TARGET.vindb EXPECTED_SHA256 | rollback TARGET.vindb EXPECTED_SHA256 BACKUP_SHA256")
	}
	r, err := rewriteSnapshot(p, nil)
	if err != nil {
		return err
	}
	if err = json.NewEncoder(out).Encode(r); err != nil {
		return fmt.Errorf("cannot report result; check snapshot-hash before retry: %w", err)
	}
	return nil
}
