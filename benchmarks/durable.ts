import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir, platform, arch } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJournal, openJournal, verifyJournal } from "../src/api.ts";

const root=await mkdtemp(join(tmpdir(),"vindb-durable-bench-"));
const count=200;
const stats=(runs:number[])=>{
    runs.sort((a,b)=>a-b);
    return {p50_ms:runs[Math.ceil(0.50*runs.length)-1],p99_ms:runs[Math.ceil(0.99*runs.length)-1]};
};
const docs=(i:number)=>["left","right"].map(id=>({id,count:i,group:"test"}));
const v=join(root,"catalog.vj"),s=join(root,"catalog.sqlite");
try{
    const vt:number[]=[],sq:number[]=[];
    await createJournal(v,{collection:"Catalog",idField:"id",indexes:["group"]});
    const journal=await openJournal(v);
    try {
        for(let i=1;i<=count;i++){
            const a=performance.now();
            const commit=await journal.commit(i-1,docs(i).map(put=>({put})));
            vt.push(performance.now()-a);assert.equal(commit.revision,i);
        }
        assert.deepEqual((await journal.find("group","test")).records, docs(count).map(x=>({...x})));
    }finally{await journal.close();}
    assert.deepEqual(await verifyJournal(v),{revision:count,records:2});
    const sql=new DatabaseSync(s);
    try{
        sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; CREATE TABLE docs (id TEXT PRIMARY KEY, doc TEXT NOT NULL, category TEXT NOT NULL); CREATE INDEX idx ON docs(category);");
        const put=sql.prepare("INSERT INTO docs VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc, category=excluded.category");
        for(let i=1;i<=count;i++){
            const a=performance.now();
            sql.exec("BEGIN IMMEDIATE");
            for(const d of docs(i))put.run(d.id,JSON.stringify(d),d.group);
            sql.exec("COMMIT");sq.push(performance.now()-a);
        }
    }finally{sql.close();}
    const reopened=new DatabaseSync(s,{readOnly:true});
    try {
        assert.deepEqual(reopened.prepare("SELECT doc FROM docs WHERE category=? ORDER BY id").all("test").map(x=>JSON.parse(String(x.doc))),docs(count));
    }finally{reopened.close();}
    console.log(JSON.stringify({host:`${platform()}-${arch()}`,node:process.version,atomic_batches:count,documents_per_batch:2,
        durability:{vindb:"F_FULLFSYNC on macOS, fsync on Linux, before acknowledgment",sqlite:"WAL, synchronous FULL, fullfsync ON"},
        vindb:{...stats(vt),closed_file_bytes:(await stat(v)).size},sqlite:{...stats(sq),closed_file_bytes:(await stat(s)).size}},null,2));
}finally{await rm(root,{force:true,recursive:true});}
