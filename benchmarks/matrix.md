# Time to the first document

How long does an application wait for one complete document? Run **VinDB local database matrix** manually from Actions. The job starts disposable loopback services, builds the engine, checks every returned document and uploads a JSON report tied to the commit. No database driver is added to VinDB itself.

For embedded readers only, use Node 24 and the Go toolchain from `engine/go.mod`:

```sh
npm run build:engine
node benchmarks/matrix.ts
```

For a full local run, use a disposable machine with Docker and both indicated ports free. The test password is public and only for this temporary PostgreSQL container. Do not aim the benchmark at existing databases. In a Bash shell at the repo root, after building:

```bash
(
  set -euo pipefail
  deps="$(mktemp -d)"
  pg=""
  mongo=""
  cleanup() {
    if [[ -n "$pg" ]]; then docker rm -fv "$pg" >/dev/null; fi
    if [[ -n "$mongo" ]]; then docker rm -fv "$mongo" >/dev/null; fi
    rm -rf "$deps"
  }
  trap cleanup EXIT
  pg="$(docker run -d --rm -p 127.0.0.1:35432:5432 -e POSTGRES_USER=vindb \
    -e POSTGRES_PASSWORD=local-matrix-only -e POSTGRES_DB=vindb_bench postgres:17)"
  mongo="$(docker run -d --rm -p 127.0.0.1:37017:27017 mongo:7.0)"
  npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund pg@8.16.3 mongodb@6.20.0
  ready() {
    docker exec "$pg" pg_isready -h 127.0.0.1 -U vindb -d vindb_bench >/dev/null &&
    docker exec "$mongo" mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null
  }
  for i in {1..60}; do if ready; then break; fi; sleep 2; done
  ready
  NODE_PATH="$deps/node_modules" node benchmarks/matrix.ts --postgres --mongo
)
```

Each service requires its flag. Missing requested drivers, connection failures, bad inserts or mismatched results fail the run; omitted adapters are listed in `skipped`. The paged reader is included automatically when available. The workflow requires all five adapters. The random table and collection are dropped on normal completion or a handled run error. Terminating the process abruptly may leave those objects until the containers are discarded.

## Read the numbers

- Synthetic 54,888-row GameCatalog from the packed benchmark. The report includes a SHA-256 digest of the minified JSON fixture, plus driver and server versions. Each database stores the same records; service inserts and counts are checked before measuring.
- **openAndFirstMs**: 30 trials with fresh handles or clients. Time starts before opening and ends after decoding the first hit. Driver import, fixture construction, close and correctness checks are excluded. Servers are already running. This is **not** daemon startup, cold disk, or process launch time. No OS cache flush.
- **warmedLookupUs**: a single persistent reader per engine. Warm up 2,400 deterministic IDs, then time them five times (12,000 sequential hits per engine). Rotate adapter order each round. All paths use the same awaited interface and return decoded documents. Deep equality checks are outside the timing window. Percentiles are nearest-rank; with only 30 trials, opening p99 is the maximum.
- Packed and paged snapshots are immutable local files. SQLite uses a read-only connection, WITHOUT ROWID text primary key, prepared statement and JSON decode. PostgreSQL uses a named prepared lookup on a text primary key and JSONB. MongoDB uses the built-in `_id` index and a BSON document. Services include loopback, wire protocol and client overhead. This is application latency, **not** a server engine speed ranking; it says nothing about concurrent writers, durability or analytics.
- File sizes are logical lengths, not allocated disk blocks. PostgreSQL reports table plus indexes and TOAST via `pg_total_relation_size`. MongoDB reports `collStats.storageSize + totalIndexSize` immediately after insertion; checkpoint timing, compression and free space affect this, and dirty data may not be reflected yet. Neither includes the whole service, logs or backups. Do not compare allocated relation sizes to file lengths as equivalent storage costs.

## One observed run, not a guarantee

[matrix-linux-example.json](matrix-linux-example.json) is the unedited output from one Linux x64 virtual environment. PostgreSQL and MongoDB were fresh native loopback processes on the same host, not Docker. PostgreSQL used a new UTF-8 cluster with SCRAM authentication, MongoDB used no authentication and a 256 MiB WiredTiger cache. Different connection protocols and authentication are part of the application timings. PostgreSQL and MongoDB data directories, SQLite and snapshots were under temporary storage. The example is for an intermediate P2 build, not a claim about every release. SHA-256 identifiers of its inputs:

| Input | SHA-256 |
|---|---|
| `bin/vindb` | `44f505ceeb67164df715e940e8458fff8ad4bb18e4189b25d1d9b5cc43659303` |
| `src/packed.ts` | `ce03944c87d00cabd057e1aa7915f537d7c877e00ecf61eefad57b226c2797da` |
| `src/api.ts` | `d075d07d421df975da75ffc9e270fabe0b774ac64f205850df9805658a242833` |
| `benchmarks/matrix.ts` (measured copy had one additional final LF) | `255df75e28dde5a764955d4e8afb7b9ad9b17c7aafb036029b8b89aa2705e4ae` |
