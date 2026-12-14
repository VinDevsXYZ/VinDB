# VinDB Explorer

Read local snapshots with a collection sidebar, sortable grid, a collapsible JSON inspector, and schema/type distributions. No cloud account, CDN or package install is required for the app. The included game catalog is synthetic.

## Start

From the repository root with Node 22.18+ and Go 1.24+:

    npm run build:engine
    node explorer/server.ts

Open the random **127.0.0.1** URL printed in your terminal. The server runs until Ctrl+C. Use **Open data** or drag a file into the window. To start with a specific file or **compiled generation directory**, pass it as the only command-line argument:

    node explorer/server.ts ./catalog.vdon
    node explorer/server.ts ./catalog.vindb
    node explorer/server.ts ./catalog-generation

- **JSON**: an array of documents, an object of named arrays, or a VinDB collection object with a records array. Browser-picked JSON stays in the browser. JSON follows JavaScript parsing semantics; export is a view of the parsed data, not a lossless byte backup.
- **VDON**: editable indented text including multi-collection catalogs, footnotes and deltas. The indexed data.vdon inside a compiled generation is not this format; pass its containing directory via the command line instead.
- **VinDB (.vindb)**: packed, read-only snapshot with a binary index. The local viewer verifies and decodes it in-process.
- **SQL**: a supported single-table literal dump with an id column, never executed as SQL.
- **Journal (.vj)**: point the app at an offline backup. It verifies a private temporary copy before replay and removes that copy afterwards. Incomplete backups fail rather than mutating the source.

The local server binds only to IPv4 loopback. It serves an allowlisted set of assets and the chosen snapshot under a random URL. Browser-picked VDON, VinDB, SQL and journal bytes go to that local process only; browser requests cannot specify a filesystem path. Keep the session URL private. This is a local tool for trusted snapshots, not a hosted database, authentication boundary, live data mirror or editor. Reopen to refresh. Expect in-memory browsing and a 32 MiB file/native-output limit, 100,000 documents total, 128 collections, 1,024 distinct field paths per collection, and a depth limit of 48. Filtering and schema traversal cover object fields through eight levels. Arrays are inspected in the JSON tree.

## Try it

1. Select **assets** and sort by **revision**. Click a document or press Enter to inspect it. Expand **owner** and **tags**. Escape dismisses the inspector.
2. Add **Filter → revision → At least → 10**, then **Filter → owner.verified → Equals → true**. Filters combine with AND. A null value is different from a missing field. The search box (shortcut **/**) matches text in serialized JSON, including keys.
3. Open **Schema** to see presence, types and frequent scalar values across **all matching rows**. **Export JSON** downloads the matching set in sort order, not just one page. The mobile layout uses a compact row list and full-screen inspector.

## Portable viewer and verification

For the sample and local JSON only, generate a single portable HTML file, then open it in a desktop browser. The bundled viewer works without a server. Native formats require the loopback entry point.

    node explorer/server.ts --bundle VinDB-Explorer.html
    node --test explorer/test.ts

Optional UI checks with Playwright and Chromium available on the test machine (neither is a runtime dependency):

    node explorer/browser-smoke.mjs
