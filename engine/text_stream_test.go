package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"strconv"
	"strings"
	"testing"
)

func TestVDONStreamCLI(t *testing.T) {
	const source = "{\"id\":1,\"value\":1.2300e-5}\n" +
		"{\"id\":\"1\",\"value\":\"l'été, ⌛\\n\\\"\"}\n" +
		"{\"id\":1,\"value\":[-0,1e001,null]}\n" +
		"{\"id\":2}\n" +
		"{\"id\":3,\"value\":null}\n"
	var wire, decoded bytes.Buffer
	if err := run([]string{"encode-vdon-stream", "Runs", "id"}, strings.NewReader(source), &wire); err != nil {
		t.Fatal(err)
	}
	if bytes.Count(wire.Bytes(), []byte("\nframe ")) != 2 {
		t.Fatalf("repeat should start second frame, got %q", wire.Bytes())
	}
	if err := run([]string{"decode-vdon-stream"}, bytes.NewReader(wire.Bytes()), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.String() != source {
		t.Fatalf("changed input tokens: %q != %q", decoded.String(), source)
	}
	corrupted := bytes.Replace(wire.Bytes(), []byte("1.2300e-5"), []byte("1.2300e-6"), 1)
	if bytes.Equal(corrupted, wire.Bytes()) {
		t.Fatal("test did not mutate the payload")
	}
	split := bytes.LastIndex(wire.Bytes(), []byte("\nend ")) + 1
	second := bytes.LastIndex(wire.Bytes(), []byte("\nframe ")) + 1
	swapped := []byte(vdonStreamMagic)
	swapped = append(swapped, wire.Bytes()[second:split]...)
	swapped = append(swapped, wire.Bytes()[len(vdonStreamMagic):second]...)
	swapped = append(swapped, wire.Bytes()[split:]...)
	for name, p := range map[string][]byte{
		"changed payload":  corrupted,
		"missing footer":   wire.Bytes()[:split],
		"reordered frames": swapped,
		"short payload":    wire.Bytes()[:split-15],
		"trailing bytes":   append(append([]byte{}, wire.Bytes()...), '\n'),
		"huge frame":       []byte(vdonStreamMagic + "frame 1000000000 " + strings.Repeat("a", 64) + "\n"),
	} {
		t.Run(name, func(t *testing.T) {
			if err := run([]string{"decode-vdon-stream"}, bytes.NewReader(p), io.Discard); err == nil {
				t.Fatal("accepted invalid frame")
			}
		})
	}
}

func vdonStreamTestRow(i int, dest []byte) []byte {
	dest = append(dest, `{"id":`...)
	dest = strconv.AppendInt(dest, int64(i), 10)
	dest = append(dest, `,"value":`...)
	dest = strconv.AppendInt(dest, int64(i)*int64(i)+10, 10)
	return append(dest, '}', '\n')
}

type vdonStreamTestInput struct {
	current int
	end     int
	pending []byte
	storage [80]byte
}

func (r *vdonStreamTestInput) Read(p []byte) (int, error) {
	n := 0
	for len(p) > 0 {
		if len(r.pending) == 0 {
			if r.current == r.end {
				if n == 0 {
					return 0, io.EOF
				}
				break
			}
			r.pending = vdonStreamTestRow(r.current, r.storage[:0])
			r.current++
		}
		k := copy(p, r.pending)
		n += k
		r.pending = r.pending[k:]
		p = p[k:]
	}
	return n, nil
}

func TestVDONStreamOverMillion(t *testing.T) {
	if testing.Short() {
		t.Skip("full streaming round trip")
	}
	const n = 1_000_003
	streamR, streamW := io.Pipe()
	rowsR, rowsW := io.Pipe()
	defer rowsR.Close()
	defer streamR.Close()
	defer rowsW.Close()
	defer streamW.Close()
	go func() {
		err := run([]string{"encode-vdon-stream", "Data", "id"}, &vdonStreamTestInput{end: n}, streamW)
		streamW.CloseWithError(err)
	}()
	go func() {
		err := run([]string{"decode-vdon-stream"}, streamR, rowsW)
		rowsW.CloseWithError(err)
	}()
	lines := bufio.NewScanner(rowsR)
	for i := 0; i < n; i++ {
		var expected [80]byte
		want := vdonStreamTestRow(i, expected[:0])
		if !lines.Scan() || !bytes.Equal(lines.Bytes(), want[:len(want)-1]) {
			t.Fatalf("row %d: invalid output %q (%v)", i, lines.Bytes(), lines.Err())
		}
	}
	if lines.Scan() || lines.Err() != nil {
		t.Fatalf("stream did not finish exactly: %v", lines.Err())
	}
}

func TestVDONStreamTextPatterns(t *testing.T) {
	var source, wire, decoded bytes.Buffer
	for i := 0; i < 2049; i++ {
		value := fmt.Sprintf("company/infra/production/region/ap-southeast-1/node-%d has finished ✅", i)
		if i%17 == 0 {
			value = fmt.Sprintf("unmatched event %d", i)
		}
		fmt.Fprintf(&source, "{\"id\":%d,\"value\":%q}\n", i, value)
	}
	if err := run([]string{"encode-vdon-stream", "Runs", "id"}, bytes.NewReader(source.Bytes()), &wire); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(wire.Bytes(), []byte("\n  @text(")) {
		t.Fatal("stream missed text pattern")
	}
	if err := run([]string{"decode-vdon-stream"}, bytes.NewReader(wire.Bytes()), &decoded); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decoded.Bytes(), source.Bytes()) {
		t.Fatal("pattern stream changed ordered input")
	}
}
