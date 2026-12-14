// Local read-only explorer. No request can select a path on this machine.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { openPackedBytes } from "../src/packed.ts";
import { fromSQL, type BuildInput } from "../src/api.ts";
import { execFile } from "node:child_process";
import "./model.js";

const dir = dirname(fileURLToPath(import.meta.url));
const binary = resolve(process.env.VINDB_BINARY ?? join(dir,"../bin/vindb"));
const model = (globalThis as any).VinDBModel;
const limit = model.LIMIT;
const decoder = new TextDecoder("utf-8",{fatal:true});
function parseNative(args:string[], data?:string): Promise<any> {
  return new Promise((done,fail)=>{
    const child=execFile(binary,args,{encoding:"utf8",timeout:30000,maxBuffer:limit,env:{...process.env,GOMEMLIMIT:"256MiB"}},
      (error,stdout,stderr)=>{
        if(error) {
          const missing = (error as any).code==="ENOENT";
          return fail(Error(missing?"Build the VinDB engine first: npm run build:engine":
            (stderr.trim().slice(0,240) || "VinDB could not read this source within 32 MiB and 30 seconds.")));
        }
        try { done(JSON.parse(stdout.trim().split("\n").at(-1)!)); }
        catch { fail(Error("No readable VinDB documents returned.")); }
      });
    child.stdin?.on("error",()=>{}); child.stdin?.end(data);
  });
}
const unpack = (x:any): BuildInput => ({collection:x.Collection,idField:x.IDField,records:x.Records});
export async function readSource(name:string,bytes:Buffer):Promise<BuildInput[]> {
  if (bytes.length > limit) throw Error("Select a file up to 32 MiB.");
  const type=extname(name).toLowerCase();
  let data;
  if(type===".vindb") {
    const packed=openPackedBytes(bytes);
    try { data=packed.export(); } finally { packed.close(); }
  }else if(type===".vj") {
    // Only ever give journal-serve a private *copy*. Verify before allowing replay.
    const tmp=await mkdtemp(join(tmpdir(),"vindb-explorer-"));
    try{
      const copy=join(tmp,"backup.vj");
      await writeFile(copy,bytes,{flag:"wx",mode:0o600});
      const info=await parseNative(["journal-verify",copy]);
      const out=await parseNative(["journal-serve",copy],'{"op":"export"}\n');
      if (!out.data || out.revision!==info.revision || info.records!==out.data.Records.length) throw Error("Journal verification mismatch.");
      data=[unpack(out.data)];
    }finally{await rm(tmp,{recursive:true,force:true});}
  }else{
    const text=decoder.decode(bytes);
    if(type===".json") data=model.parseJSON(text,basename(name,type)||"Documents");
    else if(type===".vdon") data=(await parseNative(["decode-catalog"],text)).map(unpack);
    else if(type===".sql") data=[fromSQL(text)];
    else throw Error("Choose .vdon, .vindb, .json, .vj or a literal .sql dump.");
  }
  return model.validate(data);
}
export async function load(path:string) {
  const s=await stat(path);
  if (s.isDirectory()) {
    for(const file of ["index","offsets","data.vdon"]){
      const part=await stat(join(path,file));
      if(!part.isFile() || part.size>limit) throw Error("Expected a compiled generation up to 32 MiB per file.");
    }
    return model.validate([unpack(await parseNative(["export",resolve(path)]))]);
  }
  if(!s.isFile()||s.size>limit)throw Error("Choose a regular file up to 32 MiB.");
  return readSource(basename(path),await readFile(path));
}

export async function serve(port=0,path?:string) {
  const source=path?{name:basename(path),collections:await load(path)}:null;
  const assets=new Map<string,[string,Buffer]>();
  for (const [name,contentType] of [["index.html","text/html"],["app.js","text/javascript"],["model.js","text/javascript"],["style.css","text/css"]]) {
    assets.set(name==="index.html"?"":name,[contentType,await readFile(join(dir,name))]);
  }
  const prefix="/"+randomBytes(24).toString("hex")+"/";
  let host="";
  function handle(req:IncomingMessage,res:ServerResponse) {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy","same-origin");
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'");
    const reply=(code:number,value:unknown)=> {
      const json=JSON.stringify(value);
      res.writeHead(code,{"Content-Type":"application/json; charset=utf-8"});res.end(json);
    };
    if(!host || req.headers.host!==host || !req.url?.startsWith(prefix) ||
       (req.headers.origin && req.headers.origin!=="http://"+host)) return reply(404,{error:"Not found"});
    const key=req.url.slice(prefix.length);
    if(req.method==="GET"&&assets.has(key)){
      const [type,data]=assets.get(key)!;
      res.writeHead(200,{"Content-Type":type+"; charset=utf-8"});res.end(data);
    }else if(req.method==="GET"&&key==="source")reply(200,source);
    else if(req.method==="POST" && req.headers.origin==="http://"+host && /^read\.(vdon|vindb|vj|sql)$/.test(key) &&
      req.headers["content-type"]==="application/octet-stream"){
      let total=0;
      const chunks:Buffer[]=[];
      req.on("data",b=>{total+=b.length;if(total<=limit)chunks.push(b);});
      req.on("end",async()=>{
        if(total>limit)return reply(413,{error:"Select a file up to 32 MiB."});
        try{reply(200,await readSource(key,Buffer.concat(chunks)));}
        catch(e){reply(422,{error:e instanceof Error?e.message:"Unreadable source."});}
      });
    }else reply(404,{error:"Not found"});
  }
  const server=createServer(handle);
  await new Promise<void>((ok,fail)=>{server.once("error",fail);server.listen(port,"127.0.0.1",ok);});
  const address=server.address();
  if(!address || typeof address==="string")throw Error("Local server failed to start.");
  host="127.0.0.1:"+address.port;
  return {server,url:"http://"+host+prefix};
}
export async function portable(){
  let text=await readFile(join(dir,"index.html"),"utf8");
  for(const file of ["model.js","app.js"]) {
    const code=await readFile(join(dir,file),"utf8");
    text=text.replace('<script defer src="'+file+'"></script>',()=>'<script>'+code+'</script>');
  }
  const css=await readFile(join(dir,"style.css"),"utf8");
  return text.replace('<link rel="stylesheet" href="style.css">',()=>'<style>'+css+'</style>')
      .replace('<html lang="en">','<html lang="en" data-portable="true">');
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const args=process.argv.slice(2);
  if(args[0]==="--bundle" && args.length===2) {
    await writeFile(args[1],await portable(),{flag:"wx",mode:0o600});
  }else{
    if(args.length>1||args[0]?.startsWith("--"))throw Error("Usage: node explorer/server.ts [FILE_OR_GENERATION] or --bundle NEW_HTML");
    const {url}=await serve(0,args[0]);
    console.log("VinDB Explorer · Local read-only session\n"+url+"\nStop with Ctrl+C.");
  }
}
