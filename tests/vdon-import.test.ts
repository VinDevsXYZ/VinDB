import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.env.VINDB_BINARY ?? "bin/vindb");

test("VDON file import only publishes a complete, verified stream to a new path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vindb-vdon-import-"));
    try {
        const output = join(dir, "out"), stdin = join(dir, "in");
        await mkdir(output);
        const cli = (args: string[], input: string) => {
            // Match shell input redirection. An early destination rejection must
            // not race a separate writer trying to fill a child stdin pipe.
            writeFileSync(stdin, input);
            const fd = openSync(stdin, "r");
            try {
                const result = spawnSync(binary, args, {stdio:[fd,"pipe","pipe"], encoding:"utf8"});
                assert.ifError(result.error);
                assert.equal(result.signal, null, result.stderr);
                return result;
            } finally {closeSync(fd);}
        };
        const assertRejected = (result: ReturnType<typeof cli>, diagnostic: RegExp) => {
            assert.equal(result.status, 1, result.stderr);
            assert.equal(result.stdout, "");
            assert.match(result.stderr, diagnostic);
        };
        const path = join(output, "new rows.jsonl");
        const src = '{"id":1,"n":1.2300e-5,"s":"雪"}\n' +
            '{"id":"1","n":null}\n' +
            '{"id":1,"n":-0,"s":"last frame"}\n';
        const encoded = cli(["encode-vdon-stream", "Events", "id"], src);
        assert.equal(encoded.status, 0, encoded.stderr);
        const wire = encoded.stdout;
        assert.equal(wire.match(/^frame /gm)?.length, 2);
        assert.equal(cli(["decode-vdon-stream"], wire).stdout, src);
        const footer = wire.lastIndexOf("\nend ") + 1;
        assert.ok(footer > 0);
        const args = ["import-vdon-stream", path];
        for (const [bad, diagnostic] of [
            [wire.slice(0, footer), /missing or invalid VDON stream control line/],
            [wire.slice(0, footer - 5), /truncated VDON stream frame/],
            [wire.replace("last frame", "lost frame"), /VDON stream frame checksum mismatch/],
            [wire.slice(0, footer) + "end " + "0".repeat(64) + "\n", /VDON stream footer checksum mismatch/],
            [wire + "extra", /unexpected data after VDON stream footer/],
        ] as const) {
            assert.notEqual(bad, wire);
            assertRejected(cli(args, bad), diagnostic);
            assert.deepEqual(await readdir(output), []);
        }
        const imported = cli(args, wire);
        assert.equal(imported.status, 0, imported.stderr);
        assert.equal(imported.stdout, "");
        assert.equal(await readFile(path, "utf8"), src);
        const empty = cli(["encode-vdon-stream", "Events", "id"], "");
        assert.equal(empty.status, 0, empty.stderr);
        assertRejected(cli(args, empty.stdout), /file (?:already )?exists/i);
        assert.equal(await readFile(path, "utf8"), src);
        assert.deepEqual(await readdir(output), ["new rows.jsonl"]);

        const link = join(output, "link");
        await symlink(join(output, "missing"), link);
        assertRejected(cli(["import-vdon-stream", link], wire), /file (?:already )?exists/i);
        assert.deepEqual((await readdir(output)).sort(), ["link", "new rows.jsonl"]);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});
