package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

type catalogSocket struct{ *net.UnixConn }

func (s catalogSocket) Read(p []byte) (int, error) {
	if err := s.SetReadDeadline(time.Now().Add(15 * time.Minute)); err != nil {
		return 0, err
	}
	return s.UnixConn.Read(p)
}
func (s catalogSocket) Write(p []byte) (int, error) {
	if err := s.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return 0, err
	}
	return s.UnixConn.Write(p)
}

func (c *catalogJournal) serveLocal(path string, ready io.Writer) error {
	parent := filepath.Dir(path)
	st, err := os.Lstat(parent)
	if err != nil {
		return err
	}
	owner, ok := st.Sys().(*syscall.Stat_t)
	if !ok || !st.IsDir() || st.Mode().Perm() != 0700 || int(owner.Uid) != os.Geteuid() {
		return fmt.Errorf("catalog socket requires a private 0700 directory owned by the server user")
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() { <-ctx.Done(); _ = listener.Close() }()
	if err = os.Chmod(path, 0600); err != nil {
		return err
	}
	if err = json.NewEncoder(ready).Encode(c.startup()); err != nil {
		return err
	}
	slots := make(chan struct{}, 32)
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
			go func(conn *net.UnixConn) {
				defer func() { <-slots }()
				defer conn.Close()
				stream := catalogSocket{conn}
				_ = c.serveStream(stream, stream)
			}(conn)
		default:
			_ = json.NewEncoder(catalogSocket{conn}).Encode(map[string]any{"error": "catalog connection limit reached", "code": "invalid"})
			conn.Close()
		}
	}
}
