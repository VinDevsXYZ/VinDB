# VDON Studio

A local, native AppKit source editor for VDON. It keeps the Explorer's original lavender stacked mark and colors comments, anchors, deltas, strings, literal values and query commands. It includes two-space indentation, auto-indent, undo, Finder **Open With**, and an output pane. **Cmd+R** interprets the current buffer, including unsaved edits. Running never saves or modifies it. Use **Cmd+O**, **Cmd+S** and **Shift+Cmd+S** for file operations.

## Try it

The app opens with a small, editable catalog. Add or change the final block:

```vdon
run:
  select Assets where item.rarity == 'rare' and item.stats.weight <= 4
  count Templates
```

The output is a readable value preview, not the on-disk format. Existing VDON files without a run block are still valid and print a preview. To make the indexed storage format, use the existing `pack` command. The interpreter is declarative; scripts cannot run shell commands, use the network, or modify files.

## Build and verify

Requires macOS 13+, Go 1.24+, and the Apple Command Line Tools. From the repository root, build into a new destination:

```sh
./macos/build-studio.sh "$HOME/Applications/VDON Studio.app"
open -a "$HOME/Applications/VDON Studio.app"
```

The build uses an ad hoc local signature, verifies the bundled interpreter, refuses to overwrite an existing app and doesn't change Finder defaults. No system install or shell profile edits. To use the interpreter in Terminal with ANSI syntax colors:

```sh
"$HOME/Applications/VDON Studio.app/Contents/MacOS/vindb" run-vdon --color examples/catalog.vdon
```

For project contributors, syntax highlighting can be tested separately:

```sh
swiftc macos/VDONHighlight.swift macos/VDONHighlightTest.swift -o /tmp/vdon-highlight-test
/tmp/vdon-highlight-test
```
