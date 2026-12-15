package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

const autoCompactSourceLimit = 32 << 20

func (j *journal) enableAutoCompact(path string) error {
	if j.paged == nil {
		return fmt.Errorf("auto compaction requires a paged journal")
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return err
	}
	parent, err = filepath.Abs(parent)
	if err != nil {
		return err
	}
	info, err := os.Stat(parent)
	if err != nil {
		return err
	}
	dir, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() || info.Mode().Perm()&0022 != 0 || int(dir.Uid) != os.Geteuid() {
		return fmt.Errorf("auto compaction requires an owner-controlled directory")
	}
	path = filepath.Join(parent, filepath.Base(path))
	if _, err = ownedCompactSource(j.file, path); err != nil {
		return err
	}
	j.autoCompactPath = path
	return nil
}

// In-place rotation assumes a stable, private directory and all participants
// using identity-aware binaries. Offline compaction accepts other layouts.
func ownedCompactSource(f *os.File, path string) (os.FileInfo, error) {
	descriptor, err := f.Stat()
	if err != nil {
		return nil, err
	}
	named, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	inode, ok := named.Sys().(*syscall.Stat_t)
	if !ok || !named.Mode().IsRegular() || !os.SameFile(descriptor, named) ||
		named.Mode().Perm() != 0600 || named.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 ||
		inode.Nlink != 1 || int(inode.Uid) != os.Geteuid() {
		return nil, fmt.Errorf("auto compaction requires a private, single-link 0600 journal owned by this user")
	}
	return named, nil
}

type compactIO struct {
	write      func(*os.File, journalSetup, uint64, map[string]Record) error
	syncFile   func(*os.File) error
	publish    func(string, string) error
	syncParent func(string) error
}

func realCompactIO() compactIO {
	return compactIO{writePagedJournal, syncJournal, os.Rename, syncDir}
}

func (j *journal) compactOwnedJournal(atPhase func(string) error) error {
	return j.compactOwnedJournalWith(realCompactIO(), atPhase)
}

// Build and verify a full copy while the old exclusive lock still holds.
// The staged inode is also locked before its name can become current.
func (j *journal) compactOwnedJournalWith(ops compactIO, atPhase func(string) error) error {
	runPhase := func(phase string) error {
		if atPhase != nil {
			return atPhase(phase)
		}
		return nil
	}
	path := j.autoCompactPath
	initial, err := ownedCompactSource(j.file, path)
	if err != nil {
		return err
	}
	if initial.Size() > autoCompactSourceLimit {
		return fmt.Errorf("auto compaction source exceeds 32 MiB; use offline compaction")
	}
	src := &journal{file: j.file, rows: map[string]Record{}, indexes: map[string]map[string]map[string]struct{}{}}
	if err = src.replay(false); err != nil {
		return err
	}
	if src.paged == nil || src.revision != j.revision {
		return fmt.Errorf("journal changed before auto compaction")
	}
	records, err := src.currentRows()
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".vindb-rotate-*")
	if err != nil {
		return err
	}
	keep := false
	defer func() {
		if !keep {
			f.Close()
			os.Remove(f.Name())
		}
	}()
	if err = f.Chmod(0600); err != nil {
		return err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return err
	}
	if err = ops.write(f, src.setup, src.revision, records); err != nil {
		return fmt.Errorf("write compacted journal: %w", err)
	}
	next, err := verifyCompactedJournal(f, src, records)
	if err != nil {
		return err
	}
	if err = runPhase("before-file-sync"); err != nil {
		return err
	}
	if err = ops.syncFile(f); err != nil {
		return fmt.Errorf("sync compacted journal: %w", err)
	}
	if err = runPhase("after-file-sync"); err != nil {
		return err
	}
	current, err := ownedCompactSource(j.file, path)
	if err != nil {
		return err
	}
	if initial.Size() != current.Size() || !initial.ModTime().Equal(current.ModTime()) {
		return fmt.Errorf("journal changed during auto compaction")
	}
	if err = ops.publish(f.Name(), path); err != nil {
		return fmt.Errorf("publish compacted journal: %w", err)
	}
	// From here on the new inode is current. Even on failure, hold its lock
	// until the poisoned owner exits and never append through the old file.
	old := j.file
	next.autoCompactPath, next.cursorKey, next.recovered = path, j.cursorKey, j.recovered
	*j = *next
	keep = true
	defer old.Close()
	if err = runPhase("after-rename"); err == nil {
		err = ops.syncParent(filepath.Dir(path))
	}
	if err == nil {
		err = runPhase("after-directory-sync")
	}
	if err != nil {
		j.poisoned = true
		return fmt.Errorf("journal rotation publication is uncertain; reopen before writing: %w", err)
	}
	return nil
}
