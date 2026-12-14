// Read-only lookup microbenchmark; accepts only run.py's synthetic fixture.
package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"os"
)

const rowsCount = 54888
const queryCount = 65536
const slots = 131072

type entry struct{ key, value uint64 }

var rows [rowsCount]entry
var table [slots]entry
var requests [queryCount]uint64

func slot(k uint64) int { return int(((k * 2654435761) & 0xffffffff) >> 15) }
func indexed(k uint64) uint64 {
	for i := slot(k); table[i].key != 0; i = (i + 1) & (slots - 1) {
		if table[i].key == k {
			return table[i].value
		}
	}
	return 0
}
func ordered(k uint64) uint64 {
	low, high := 0, len(rows)
	for low < high {
		mid := low + (high-low)/2
		if rows[mid].key < k {
			low = mid + 1
		} else {
			high = mid
		}
	}
	if low < len(rows) && rows[low].key == k {
		return rows[low].value
	}
	return 0
}
func main() {
	if len(os.Args) != 2 {
		os.Exit(1)
	}
	raw, e := os.ReadFile(os.Args[1])
	if e != nil || len(raw) != (rowsCount*2+queryCount)*8 {
		os.Exit(2)
	}
	for i := range rows {
		rows[i] = entry{binary.LittleEndian.Uint64(raw[16*i:]), binary.LittleEndian.Uint64(raw[16*i+8:])}
		j := slot(rows[i].key)
		for table[j].key != 0 {
			j = (j + 1) & (slots - 1)
		}
		table[j] = rows[i]
	}
	for i := range requests {
		requests[i] = binary.LittleEndian.Uint64(raw[16*rowsCount+8*i:])
	}
	fmt.Println("ready", ordered(requests[0]))
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		var sum uint64
		switch scan.Text() {
		case "binary":
			for i, k := range requests {
				sum += ordered(k) * uint64(i+1)
			}
		case "hash":
			for i, k := range requests {
				sum += indexed(k) * uint64(i+1)
			}
		case "ping":
		default:
			os.Exit(3)
		}
		fmt.Println(sum)
	}
}
