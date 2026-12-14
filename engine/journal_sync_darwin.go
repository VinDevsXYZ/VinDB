package main

import (
	"os"
	"runtime"
	"syscall"
)

// On macOS fsync alone need not flush a drive's write cache.
func syncJournal(f *os.File) error {
	_, _, errno := syscall.Syscall(syscall.SYS_FCNTL, f.Fd(), syscall.F_FULLFSYNC, 0)
	runtime.KeepAlive(f)
	if errno != 0 {
		return errno
	}
	return nil
}
