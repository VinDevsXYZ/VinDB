# Run a VDON document

Build the native engine once with `npm run build:engine`. Try:

```sh
bin/vindb run-vdon --color examples/query.vdon
bin/vindb run-vdon --plain - < examples/query.vdon
bin/vindb run-vdon examples/catalog.vdon
```

A data-only catalog prints a preview of each collection with references expanded. To query instead, put a single `run:` block **after** the collections. Use two spaces before each statement.

```vdon
^2 = {'type': 'mesh', 'rarity': 'common'}

Assets(id):
  -
    id: 'harbor-crane'
    item: ^2
  -
    id: 'steel-crane'
    item: ^2_delta({'rarity': 'rare'})

run:
  count Assets
  select Assets where item.rarity == 'rare'
```

The first statement prints `Assets: 2`. The second returns just the steel crane. Change `rare` to `common` to see the harbor crane. The delta applies to the second record only.

- `print Assets` and `select Assets` display records in source order. Append `limit 5` to cap results. The default is 100, the maximum is 1,000.
- `count Assets` returns a total, with no display limit.
- All three allow one optional `where path == value` or `where path != value` before the limit. Use identifier keys separated by dots, up to 12 levels. Literals are single-quoted strings, numbers, `True`, `False` or `None`. Numeric comparison uses decimal values, not rounded floats. Missing paths match neither operator, even when comparing with `None`. There is no automatic string-to-number conversion.
- Blank lines and whole-line `#` comments are fine. Output is plain by default; `--color` adds ANSI escapes. Errors go to stderr and return a nonzero status. Parse or query failure discards all pending output.

This is a read-only query interpreter for the file named on the command line or standard input (`-`). It does not evaluate Python, call other programs, import files, change records or access the network. The data-only packer and importers do not run scripts; leave out the `run:` block when packing a catalog. Query output is for display, not a persistence format.

## Limits

For interactive use, the interpreter accepts at most 8 MiB of UTF-8 source, 64 KiB per line, 64 levels of literal nesting, 128 collections and 64 explicit statements. It caps expanded record fields at 300,000 and 32 MiB, query visits at one million rows, reference and predicate scanning at 128 MiB, and displayed output at 1 MiB. These bounds do not change the existing data-only commands.
