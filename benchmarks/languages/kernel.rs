// Read-only lookup microbenchmark; accepts only run.py's synthetic fixture.
use std::io::{self, BufRead, Write};

const ROWS: usize = 54888;
const QUERIES: usize = 65536;
const SLOTS: usize = 131072;
type Entry = (u64, u64);

fn slot(k: u64) -> usize {
    ((k.wrapping_mul(2654435761) & 0xffffffff) >> 15) as usize
}
fn indexed(table: &[Entry], k: u64) -> u64 {
    let mut i = slot(k);
    while table[i].0 != 0 {
        if table[i].0 == k { return table[i].1; }
        i = (i + 1) & (SLOTS - 1);
    }
    0
}
fn ordered(rows: &[Entry], k: u64) -> u64 {
    let (mut low, mut high) = (0, rows.len());
    while low < high {
        let mid = low + (high - low) / 2;
        if rows[mid].0 < k { low = mid + 1; } else { high = mid; }
    }
    if low < rows.len() && rows[low].0 == k { rows[low].1 } else { 0 }
}
fn main() -> io::Result<()> {
    let raw = std::fs::read(std::env::args().nth(1).unwrap())?;
    assert_eq!(raw.len(), (ROWS*2 + QUERIES)*8);
    let word = |i: usize| u64::from_le_bytes(raw[i..i+8].try_into().unwrap());
    let rows: Vec<Entry> = (0..ROWS).map(|i| (word(16*i), word(16*i+8))).collect();
    let queries: Vec<u64> = (0..QUERIES).map(|i| word(16*ROWS+8*i)).collect();
    let mut table = vec![(0,0); SLOTS];
    for &(k,v) in &rows {
        let mut i = slot(k);
        while table[i].0 != 0 { i = (i+1)&(SLOTS-1); }
        table[i] = (k,v);
    }
    println!("ready {}", ordered(&rows, queries[0]));
    io::stdout().flush()?;
    for command in io::stdin().lock().lines() {
        let mut sum: u64 = 0;
        match command?.as_str() {
            "binary" => for (i,&k) in queries.iter().enumerate() {
                sum = sum.wrapping_add(ordered(&rows,k)*(i as u64 + 1));
            },
            "hash" => for (i,&k) in queries.iter().enumerate() {
                sum = sum.wrapping_add(indexed(&table,k)*(i as u64 + 1));
            },
            "ping" => (),
            _ => panic!("bad request"),
        }
        println!("{}", sum);
        io::stdout().flush()?;
    }
    Ok(())
}
