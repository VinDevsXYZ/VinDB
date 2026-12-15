// Experimental conversion only. This does not establish a public format.
import { hash } from "node:crypto";
import { verifyPages, PAGE, JUMP, LIMIT } from "../../src/packed-pages.ts";

export function withJumpTable(p2:Buffer) {
    if (p2.toString("latin1",0,8)!=="VINDBP2\n") throw Error("Expected P2");
    const { body, fences } = verifyPages(p2);
    const anchors = body.readUInt32LE(4);
    if (anchors>(body.length-8)/5) throw Error("Bad source dictionary count");
    const directory = Buffer.alloc(Math.ceil(anchors/JUMP)*4);
    let cursor=8;
    for(let i=0;i<anchors;i++){
        if(i%JUMP===0)directory.writeUInt32LE(cursor,i/JUMP*4);
        if(cursor+4>body.length)throw Error("Truncated dictionary");
        const size=body.readUInt32LE(cursor);
        if(!size || size>1024 || cursor+4+size>body.length)throw Error("Invalid dictionary range");
        cursor+=size+4;
    }
    const manifest=Buffer.alloc(24+32*Math.ceil(body.length/PAGE)+fences.length+directory.length);
    manifest.write("VINDBP4\n",0,"latin1");
    manifest.writeUInt32LE(body.length,8);
    manifest.writeUInt32LE(fences.length/4,12);
    manifest.writeUInt32LE(anchors,16);
    manifest.writeUInt32LE(cursor,20);
    p2.copy(manifest,24,16,16+32*Math.ceil(body.length/PAGE));
    fences.copy(manifest,24+32*Math.ceil(body.length/PAGE));
    directory.copy(manifest,manifest.length-directory.length);
    if(manifest.length+32+body.length>LIMIT)throw Error("Snapshot too large");
    return Buffer.concat([manifest,hash("sha256",manifest,"buffer"),body]);
}
