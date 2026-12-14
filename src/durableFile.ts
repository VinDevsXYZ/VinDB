import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function syncDirectory(dir: string) {
    const handle = await fs.open(dir, "r");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

// The containing directory must survive a crash too. The WAL can only be
// discarded after the replacement shards and their manifests are durable.
export async function durableReplace(file: string, content: string) {
    const dir = path.dirname(file);
    const created = await fs.mkdir(dir, { recursive: true });
    if (created) await syncDirectory(path.dirname(dir));
    const tmp = file + "." + randomUUID() + ".tmp";
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
        try {
            await handle.writeFile(content);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(tmp, file);
        await syncDirectory(dir);
    } catch (error) {
        await fs.unlink(tmp).catch(() => {});
        throw error;
    }
}
