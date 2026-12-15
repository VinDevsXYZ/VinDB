import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.env.VINDB_BINARY ?? "bin/vindb");
const cli = (args: string[], input: string) => {
    const result = spawnSync(binary, args, {input, encoding: "utf8"});
    assert.ifError(result.error);
    return result;
};

test("VDON file import only publishes a complete, verified stream to a new path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vindb-vdon-import-"));
    try {
        const path = join(dir, "new rows.jsonl");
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
        for (const bad of [
            wire.slice(0, footer),
            wire.slice(0, footer - 5),
            wire.replace("last frame", "lost frame"),
            wire.slice(0, footer) + "end " + "0".repeat(64) + "\n",
            wire + "extra",
        ]) {
            assert.notEqual(bad, wire);
            const result = cli(args, bad);
            assert.equal(result.status, 1, result.stderr);
            assert.equal(result.stdout, "");
            assert.deepEqual(await readdir(dir), []);
        }
        const imported = cli(args, wire);
        assert.equal(imported.status, 0, imported.stderr);
        assert.equal(imported.stdout, "");
        assert.equal(await readFile(path, "utf8"), src);
        const empty = cli(["encode-vdon-stream", "Events", "id"], "");
        assert.equal(empty.status, 0, empty.stderr);
        assert.equal(cli(args, empty.stdout).status, 1);
        assert.equal(await readFile(path, "utf8"), src);
        assert.deepEqual(await readdir(dir), ["new rows.jsonl"]);

        const link = join(dir, "link");
        await symlink(join(dir, "missing"), link);
        assert.equal(cli(["import-vdon-stream", link], wire).status, 1);
        assert.deepEqual((await readdir(dir)).sort(), ["link", "new rows.jsonl"]);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
});
