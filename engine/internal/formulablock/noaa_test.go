package formulablock

import (
	"bytes"
	"compress/flate"
	"crypto/sha256"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type gridColumn struct {
	name string
	data []uint64
}

const signedMask uint64 = 1 << 63

func noaaGrid(t testing.TB) []gridColumn {
	t.Helper()
	path := os.Getenv("VINDB_NOAA_GRID")
	if path == "" {
		t.Skip("set VINDB_NOAA_GRID to the official ERSSTv5 2020 ASCII file")
	}
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(source))
	pin := os.Getenv("VINDB_NOAA_SHA256")
	if pin == "" || hash != pin {
		t.Fatalf("NOAA SHA-256 mismatch: %s", hash)
	}
	const lon, lat, months = 180, 89, 12
	lines := bytes.Split(bytes.TrimSuffix(source, []byte("\n")), []byte("\n"))
	if len(lines) != lon*months {
		t.Fatalf("wrong row count: %d", len(lines))
	}
	sst := make([]uint64, 0, lon*lat*months)
	for _, line := range lines {
		if len(line) != lat*6 {
			t.Fatalf("wrong NOAA record width: %d", len(line))
		}
		for j := 0; j < lat; j++ {
			v, err := strconv.ParseInt(strings.TrimSpace(string(line[j*6:j*6+6])), 10, 32)
			if err != nil {
				t.Fatal(err)
			}
			// Order-preserving for signed integer words, including -9999
			// (NOAA's missing-cell marker). The transform is exactly reversible.
			sst = append(sst, uint64(v)^signedMask)
		}
	}
	lons, lats := make([]uint64, lon), make([]uint64, lat)
	for j := range lons {
		lons[j] = uint64(2*j) ^ signedMask
	}
	for j := range lats {
		lats[j] = uint64(int64(-88+2*j)) ^ signedMask
	}
	return []gridColumn{{"longitude", lons}, {"latitude", lats}, {"temperature", sst}}
}

var variants = []string{"formula", "packed-baseline", "deflate"}

type diskBlock struct {
	offset int64
	n      int
}
type diskGrid struct {
	zip           *flate.Writer
	zipBuf        bytes.Buffer
	decoder       io.ReadCloser
	f             *os.File
	index         []diskBlock
	selected      map[string]int
	size          int
	readerScratch []byte
	values        [MaxRows * 8]byte
}

func (d *diskGrid) store(col []uint64, codec string) error {
	d.index = d.index[:0]
	d.size = 0
	d.selected = map[string]int{}
	for start := 0; start < len(col); start += MaxRows {
		values := col[start:min(start+MaxRows, len(col))]
		var data []byte
		var kind string
		switch codec {
		case "formula", "packed-baseline":
			var packed Block
			var err error
			if codec == "formula" {
				packed, err = Encode(values)
			} else {
				packed, err = EncodeBaseline(values)
			}
			if err != nil {
				return err
			}
			data, kind = packed.data, packed.Encoding()
		case "deflate":
			for i, v := range values {
				le.PutUint64(d.values[i*8:], v)
			}
			d.zipBuf.Reset()
			if d.zip == nil {
				var err error
				d.zip, err = flate.NewWriter(&d.zipBuf, flate.BestSpeed)
				if err != nil {
					return err
				}
			} else {
				d.zip.Reset(&d.zipBuf)
			}
			if _, err := d.zip.Write(d.values[:len(values)*8]); err != nil {
				d.zip.Close()
				return err
			}
			if err := d.zip.Close(); err != nil {
				return err
			}
			data, kind = d.zipBuf.Bytes(), "deflate"
		}
		if _, err := d.f.WriteAt(data, int64(d.size)); err != nil {
			return err
		}
		d.index = append(d.index, diskBlock{int64(d.size), len(data)})
		d.size += len(data)
		d.selected[kind]++
	}
	return nil
}

func (d *diskGrid) load(j int, codec string, count int) (Block, error) {
	loc := d.index[j]
	if cap(d.readerScratch) < loc.n {
		d.readerScratch = make([]byte, loc.n)
	}
	buf := d.readerScratch[:loc.n]
	if _, err := d.f.ReadAt(buf, loc.offset); err != nil {
		return Block{}, err
	}
	if codec != "deflate" {
		return Block{data: buf}, nil
	}
	reader := bytes.NewReader(buf)
	if d.decoder == nil {
		d.decoder = flate.NewReader(reader)
	} else {
		if err := d.decoder.(flate.Resetter).Reset(reader, nil); err != nil {
			return Block{}, err
		}
	}
	_, err := io.ReadFull(d.decoder, d.values[:count*8])
	closeErr := d.decoder.Close()
	if err != nil {
		return Block{}, err
	}
	return Block{}, closeErr
}
func (d *diskGrid) pair(pair [2]int, codec string, size int) ([2]uint64, error) {
	var result [2]uint64
	prior := -1
	var loaded Block
	for pos, i := range pair {
		j, at := i/MaxRows, i%MaxRows
		if j != prior {
			var err error
			loaded, err = d.load(j, codec, min(MaxRows, size-j*MaxRows))
			if err != nil {
				return result, err
			}
			prior = j
		}
		if codec == "deflate" {
			result[pos] = le.Uint64(d.values[at*8:])
			continue
		}
		v, ok := loaded.At(at)
		if !ok {
			return result, fmt.Errorf("missing row %d", i)
		}
		result[pos] = v
	}
	return result, nil
}

func newDiskGrid(t testing.TB) *diskGrid {
	t.Helper()
	f, err := os.Create(filepath.Join(t.TempDir(), "grid.bin"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return &diskGrid{f: f}
}

func TestNOAAExactGrid(t *testing.T) {
	for _, col := range noaaGrid(t) {
		for _, codec := range variants {
			d := newDiskGrid(t)
			if err := d.store(col.data, codec); err != nil {
				t.Fatal(err)
			}
			if err := d.f.Sync(); err != nil {
				t.Fatal(err)
			}
			for j := range d.index {
				start := j * MaxRows
				n := min(MaxRows, len(col.data)-start)
				data, err := d.load(j, codec, n)
				if err != nil {
					t.Fatal(err)
				}
				for i, want := range col.data[start : start+n] {
					var got uint64
					if codec == "deflate" {
						got = le.Uint64(d.values[i*8:])
					} else {
						got, _ = data.At(i)
					}
					if got != want {
						t.Fatalf("%s / %s: row %d mismatch", col.name, codec, start+i)
					}
				}
			}
			t.Logf("%s %s: %d values, %d payload bytes, %d blocks, %v", col.name, codec, len(col.data), d.size, len(d.index), d.selected)
		}
	}
}
func BenchmarkNOAAExactGrid(b *testing.B) {
	for _, col := range noaaGrid(b) {
		r := rand.New(rand.NewPCG(12, 85))
		var pairs [4096][2]int
		for i := range pairs {
			pairs[i] = [2]int{r.IntN(len(col.data)), r.IntN(len(col.data))}
		}
		for _, codec := range variants {
			b.Run(col.name+"/"+codec+"/encode-write", func(b *testing.B) {
				d := newDiskGrid(b)
				for b.Loop() {
					if err := d.store(col.data, codec); err != nil {
						b.Fatal(err)
					}
				}
			})
			b.Run(col.name+"/"+codec+"/pair-read", func(b *testing.B) {
				d := newDiskGrid(b)
				if err := d.store(col.data, codec); err != nil {
					b.Fatal(err)
				}
				if err := d.f.Sync(); err != nil {
					b.Fatal(err)
				}
				step := 0
				for b.Loop() {
					pair := pairs[step%len(pairs)]
					got, err := d.pair(pair, codec, len(col.data))
					if err != nil || got[0] != col.data[pair[0]] || got[1] != col.data[pair[1]] {
						b.Fatalf("incorrect pair read: %v", err)
					}
					step++
				}
			})
		}
	}
}
