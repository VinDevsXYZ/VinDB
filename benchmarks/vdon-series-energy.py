"""Check exact VDON series and fallback on UCI Appliances Energy Prediction."""
import csv
import datetime as dt
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import time

PIN = "2820bf712ad0275cb18b85a05250926100d8e65ebb9f4d2d016ca91ea152a25d"
NUMBER = re.compile(r"-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?")
CSV_PATH = Path(sys.argv[1])
ENGINE = Path(sys.argv[2] if len(sys.argv) > 2 else "bin/vindb").resolve()
raw = CSV_PATH.read_bytes()
if hashlib.sha256(raw).hexdigest() != PIN:
    raise ValueError("Unexpected energydata_complete.csv SHA-256")

measurements, timestamps = [], []
previous = None
for record in csv.DictReader(io.StringIO(raw.decode("utf-8"), newline="")):
    # Convert the wall-clock labels on a fixed UTC grid. No timezone is
    # inferred for the original observations.
    timestamp = int(dt.datetime.fromisoformat(record.pop("date"))
                    .replace(tzinfo=dt.timezone.utc).timestamp())
    assert previous is None or timestamp - previous == 600
    previous = timestamp
    columns = {key: value.strip() for key, value in record.items()}
    assert all(NUMBER.fullmatch(value) for value in columns.values())
    timestamps.append('{"timestamp":' + str(timestamp) + '}')
    measurements.append(timestamps[-1][:-1] + ''.join(
        ',' + json.dumps(key) + ':' + value for key, value in columns.items()) + '}')
assert len(measurements) == 19_735


def catalog(name, records):
    return ('[{"collection":"' + name + '","idField":"timestamp","records":[' +
            ','.join(records) + ']}]').encode()


def exact(data):
    # Compare numeric tokens, not floats. The native CLI uses capitalized
    # catalog property names and may change object-key order.
    def number(token):
        return ("number", token)
    return [{key.lower(): value for key, value in entry.items()} for entry in
            json.loads(data, parse_int=number, parse_float=number)]


for name, records in [("Energy", measurements), ("Clock", timestamps)]:
    source = catalog(name, records)
    original = exact(source)
    modes = ("encode-catalog-positional", "encode-catalog-series")
    results = {mode: [] for mode in modes}
    hashes = set()
    for trial in range(4):
        for mode in modes if trial % 2 == 0 else reversed(modes):
            t0 = time.perf_counter()
            text = subprocess.check_output([ENGINE, mode], input=source)
            encode_ms = (time.perf_counter() - t0) * 1000
            t0 = time.perf_counter()
            decoded = subprocess.check_output([ENGINE, "decode-catalog"], input=text)
            decode_ms = (time.perf_counter() - t0) * 1000
            assert exact(decoded) == original
            digest = hashlib.sha256(text).hexdigest()
            runs = sum(line.startswith(b"  @series(") for line in text.splitlines())
            if name == "Energy":
                assert runs == 0
                hashes.add(digest)
            elif mode == "encode-catalog-series":
                assert runs > 0
            results[mode].append({"bytes": len(text), "sha256": digest, "runs": runs,
                                  "encodeMs": encode_ms, "decodeMs": decode_ms})
    if name == "Energy":
        assert len(hashes) == 1, "literal fallbacks should be byte-identical"
    print(json.dumps({"collection": name, "records": len(records), "jsonBytes": len(source),
                      "exactNumericTokens": True, "distinctFallbackHashes": len(hashes),
                      "results": results}))
