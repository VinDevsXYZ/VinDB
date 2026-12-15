package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestJournalOwnershipRejectsParkedDescriptorAfterReplacement(t *testing.T) {
	d := t.TempDir()
	path, next := filepath.Join(d, "current.vj"), filepath.Join(d, "next.vj")
	schema := journalSetup{Collection: "Items", IDField: "id"}
	for _, name := range []string{path, next} {
		if err := initJournal(name, schema); err != nil {
			t.Fatal(err)
		}
	}
	old, err := openJournal(path)
	if err != nil {
		t.Fatal(err)
	}
	defer old.file.Close()
	waiting, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer waiting.Close()
	newOwner, err := openJournal(next)
	if err != nil {
		t.Fatal(err)
	}
	defer newOwner.file.Close()
	if err = os.Rename(next, path); err != nil {
		t.Fatal(err)
	}
	if other, e := openJournal(path); e == nil {
		other.file.Close()
		t.Fatal("new canonical path allowed another writer before handoff")
	}
	if err = old.file.Close(); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []int{syscall.LOCK_EX, syscall.LOCK_SH} {
		if _, e := lockCurrentJournalFile(waiting, path, mode); e == nil || !strings.Contains(e.Error(), "was replaced") {
			t.Fatalf("stale descriptor was not rejected for lock mode %d: %v", mode, e)
		}
	}
	if err = newOwner.file.Close(); err != nil {
		t.Fatal(err)
	}
	owner, err := openJournal(path)
	if err != nil {
		t.Fatal(err)
	}
	defer owner.file.Close()
	st, err := owner.file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	stale, err := waiting.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if os.SameFile(st, stale) {
		t.Fatal("reopened the unlinked journal")
	}
}
