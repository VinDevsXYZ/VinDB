# VDON vs reference-aware JSON on Kubernetes schemas

Source: [Kubernetes v1.34.0 Apps OpenAPI](https://github.com/kubernetes/kubernetes/blob/v1.34.0/api/openapi-spec/v3/apis__apps__v1_openapi.json), exact fixture SHA-256 `147ad5dbbda4995e97bddca19381e6cac57c3597a06d8a0b02e4c4a6936ea325`. Roots: Deployment, StatefulSet, DaemonSet, ReplicaSet. The transitive closure is 141 named schemas and 222 reference edges. No external fetch or cycles. Same normalized records and identifiers in every stored representation; scope is schema components, not the entire OpenAPI document.

## Standalone VDON format vs JSON

| Representation | JSON minified | VDON | JSON gzip | VDON gzip | JSON native Go parse p50 | VDON native Go parse p50 |
|---|---:|---:|---:|---:|---:|---:|
| Same 141-node graph, preserving standard OpenAPI references | 245,292 B | 251,127 B | 50,764 B | 51,398 B | 1.46 ms | 2.01 ms |
| Same four fully inlined root documents | 1,764,687 B | 1,833,150 B | 286,246 B | 300,872 B | 10.24 ms | 12.43 ms |

Both encodings were checked to have equal parsed schema values. Native parse runs used Go 1.24.11, 30 alternating timed warm in-process samples per codec following warmup, eagerly constructing the same Go record type. These are format decoding times, not network, disk, OpenAPI validation, or reference-resolution timings. Gzip uses level 6 for both formats. Preserved and expanded rows are distinct representations, not an apples-to-apples compression choice across rows. Plain VDON in this implementation keeps standard OpenAPI pointers, not a VDON-native graph translation.

## Indexed VinDB engine (separate test)

On the same 141-node graph, an indexed, verified VinDB P2 snapshot is 251,765 bytes. Local fresh handles on a warm filesystem, with exact results checked in all iterations:

| Operation | Load/parse JSON | Open/query VinDB P2 | P2 with request-local schema cache |
|---|---:|---:|---:|
| First raw named Deployment schema | 0.71 ms | 0.10 ms | 0.10 ms |
| Read and fully resolve Deployment and its entire schema closure | 1.45 ms | 3.91 ms | 2.21 ms |

The JSON path parses the full normalized graph and uses a map for reference resolution. The VinDB path reads the requested named record or follows the graph by indexed lookups. All return identical detached resolved values; none performs external network reference lookups. Caching only the raw schema nodes touched within one request saves repeated decoding and cut VinDB full resolution median by about 43%, but still did not beat JSON. This is a tested benchmark adapter, not an engine or public format change. Sixty measured samples per operation and engine using Node 24; no warm-cache guarantee beyond the fixture and environment.

**Takeaway:** existing JSON references already avoid most document repetition here. The current VDON authoring syntax is not a general size or parse win, and lazy indexed reads only win when the caller actually needs a subset. The most useful next engine experiment is to precompute the dependency closure for a named record, then bulk-load pages in physical order rather than fetching one schema at a time. For VDON text, test native reusable nested definitions against genuinely equivalent graph JSON before claiming a format advantage.

## Reproduce

From the VinDB standalone verified-startup candidate, build the Go CLI and use Node 24. This bundle's TypeScript scripts import the candidate's API. Run them from the VinDB repository root; the scripts live in benchmarks/. Use the pinned public Apps OpenAPI file above. Set VINDB_BINARY to the absolute CLI path if running from outside the repo.

```sh
node benchmarks/k8s-graph-compare.ts /absolute/apis__apps__v1_openapi.json /absolute/output-directory
node benchmarks/k8s-index-projection.ts /absolute/output-directory
```

From the existing engine directory, run `VDON_GRAPH_DATA=/absolute/output-directory go test -run '^TestGraphEnterpriseRead$' -count=1 -v` for native timings. This bundle contains scripts, measured output, and this report, not the source fixture.
