import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatVDONPositionalCatalog, formatVDONSeriesCatalog, openPagedSync, packPagedVDON, parseVDONCatalog, verifyPacked } from "../src/api.ts";

test("exact VDON arithmetic runs expand through the public text and packed interfaces", async () => {
    const root = await mkdtemp(join(tmpdir(), "vindb-vdon-series-"));
    try {
        const n = 1024, records = Array.from({length:n*2}, (_, id) => ({
            id, y: id < n ? 5 * id * id - 173 : (id % 2 ? id : null),
        }));
        const original = [{collection:"Points", idField:"id", records}];
        const plain = await formatVDONPositionalCatalog(original);
        const text = await formatVDONSeriesCatalog(original);
        assert.match(text, /@series\(1024,\(0,1,0\),\(-173,5,10\)\)/);
        assert.doesNotMatch(plain, /@series/);
        assert.equal((text.match(/@series/g) ?? []).length, 1);
        assert.deepEqual(await parseVDONCatalog(text), original);

        const source = join(root, "series.vdon"), base = join(root, "plain.vdon");
        const out = join(root, "series.vindb"), plainOut = join(root, "plain.vindb");
        await writeFile(source, text);
        await writeFile(base, plain);
        await packPagedVDON(source, out);
        await packPagedVDON(base, plainOut);
        await verifyPacked(out);
        assert.deepEqual(await readFile(out), await readFile(plainOut));
        const reader = openPagedSync(out);
        try {
            const ids = [1024, 1023, 0, 1857, 1777, 999, 2050];
            assert.deepEqual(reader.collection("Points").findMany(ids), ids.map(id => records[id] ?? null));
        } finally { reader.close(); }
    } finally { await rm(root, {recursive:true, force:true}); }
});
