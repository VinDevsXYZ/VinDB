import {readFile,writeFile,mkdir,rm,readdir} from "node:fs/promises";
import {join} from "node:path";
import {snapshotHash,rewritePacked,rollbackPacked,protectCompact,protectJournalCompact,compactJournal,pageJournal,upgradeJournal,packVDON,packPagedVDON,packPagedJSON,packIndexedVDON,packIndexedJSON,packLargeJSONL,verifyLargePacked,packPatternJSONL,packPatternVDONStream,verifyPatternPacked,getPatternPackedRaw,exportPatternJSONL,compressPagedVDON,expandPagedVDON,unpackVDON,verifyPacked,protectFile,protectJournal,recoverFile,checkProtected,formatVDONCatalog,parseVDONCatalog,buildVDON,exportVDON,formatVDONText,fromSQL,parseVDONText,toSQL,type Document} from "./api.ts";
const [command,input,output,collection="Records",idField="id"] = process.argv.slice(2);
try {
    if(command==="snapshot-hash"){
        if(!input||process.argv.length!==4)throw Error("Usage: node src/cli.ts snapshot-hash FILE.vindb");
        console.log(JSON.stringify(await snapshotHash(input)));
    }else if(command==="rewrite"||command==="rollback"){
        if(!input||!output||process.argv.length!==6)throw Error("Usage: node src/cli.ts rewrite SOURCE.vdon TARGET.vindb EXPECTED_SHA256, or rollback TARGET.vindb EXPECTED_SHA256 BACKUP_SHA256");
        console.log(JSON.stringify(command==="rewrite"
            ?await rewritePacked(input,output,collection)
            :await rollbackPacked(input,output,collection)));
    }else if(command==="compact-journal"||command==="page-journal"){
        if(!input||!output||process.argv.length!==5)throw Error("Usage: node src/cli.ts "+command+" CLOSED_SOURCE.vj NEW.vj");
        console.log(JSON.stringify(await (command==="page-journal"?pageJournal:compactJournal)(input,output)));
    }else if(command==="upgrade-journal"){
        if(!input||!output||process.argv.length!==5)throw Error("Usage: node src/cli.ts upgrade-journal SOURCE.vj NEW.vj");
        console.log(JSON.stringify(await upgradeJournal(input,output)));
    }else if(command==="pack"||command==="pack-paged"||command==="pack-json-paged"||command==="pack-indexed"||command==="pack-json-indexed"||command==="compress-paged"||command==="expand-paged"||command==="unpack"){
        if(!input||!output||process.argv.length!==5)throw Error("Usage: node src/cli.ts pack|pack-paged|pack-json-paged|pack-indexed|pack-json-indexed|compress-paged|expand-paged|unpack INPUT NEW_FILE");
        await ({pack:packVDON,"pack-paged":packPagedVDON,"pack-json-paged":packPagedJSON,"pack-indexed":packIndexedVDON,"pack-json-indexed":packIndexedJSON,"compress-paged":compressPagedVDON,"expand-paged":expandPagedVDON,unpack:unpackVDON}[command])(input,output);
    }else if(command==="pack-large-jsonl"){
        if(!input||!output||process.argv.length>7)throw Error("Usage: node src/cli.ts pack-large-jsonl INPUT.ndjson NEW_FILE.vindb [COLLECTION] [ID_FIELD]");
        console.log(JSON.stringify(await packLargeJSONL(input,output,{collection,idField})));
    }else if(command==="pack-pattern-jsonl"||command==="pack-pattern-vdon-stream"){
        if(!input||!output||process.argv.length>7)throw Error("Usage: node src/cli.ts "+command+" INPUT NEW_FILE.vindb [COLLECTION] [ID_FIELD]");
        console.log(JSON.stringify(await (command==="pack-pattern-jsonl"?packPatternJSONL:packPatternVDONStream)(input,output,{collection,idField})));
    }else if(command==="verify-pattern-packed"){
        if(!input||process.argv.length!==4)throw Error("Usage: node src/cli.ts verify-pattern-packed FILE");
        console.log(JSON.stringify(await verifyPatternPacked(input)));
    }else if(command==="get-pattern-packed"){
        if(!input||output===undefined||process.argv.length>6)throw Error("Usage: node src/cli.ts get-pattern-packed FILE ID_JSON [FIELD]");
        process.stdout.write(await getPatternPackedRaw(input,output,process.argv[5]));
    }else if(command==="export-pattern-jsonl"){
        if(!input||!output||process.argv.length!==5)throw Error("Usage: node src/cli.ts export-pattern-jsonl FILE NEW_FILE.ndjson");
        console.log(JSON.stringify(await exportPatternJSONL(input,output)));
    }else if(command==="verify-large-packed"){
        if(!input||process.argv.length!==4)throw Error("Usage: node src/cli.ts verify-large-packed FILE");
        console.log(JSON.stringify(await verifyLargePacked(input)));
    }else if(command==="verify-packed"){
        if(!input||process.argv.length!==4)throw Error("Usage: node src/cli.ts verify-packed FILE");
        console.log(JSON.stringify(await verifyPacked(input)));
    }else if(command==="check-protected"){
        if(!input||process.argv.length!==4)throw Error("Usage: node src/cli.ts check-protected ARCHIVE");
        console.log(JSON.stringify(await checkProtected(input)));
    }else if(command==="protect"||command==="protect-journal"||command==="protect-compact"||command==="protect-journal-compact"||command==="recover"){
        if(!input||!output||process.argv.length!==5)throw Error("Usage: node src/cli.ts protect|protect-journal|protect-compact|protect-journal-compact|recover INPUT NEW_FILE");
        const action = {protect:protectFile,"protect-journal":protectJournal,"protect-compact":protectCompact,"protect-journal-compact":protectJournalCompact,recover:recoverFile}[command];
        console.log(JSON.stringify(await action(input,output)));
    }else if(!input||!output)throw Error("Usage: node src/cli.ts from-json|from-sql|from-text INPUT NEW_GENERATION [COLLECTION] [ID_FIELD], or to-json|to-sql|to-text GENERATION NEW_FILE; from-catalog FILE NEW_ROOT or to-catalog ROOT NEW_FILE");
    else if(command==="from-json"){
        const records:Document[]=JSON.parse(await readFile(input,"utf8"));
        if(!Array.isArray(records)||records.some(r=>!r||Array.isArray(r)||typeof r!=="object"))throw Error("Expected a JSON array of objects");
        await buildVDON(output,{collection,idField,records});
    }else if(command==="from-sql"){
        await buildVDON(output,fromSQL(await readFile(input,"utf8"),idField));
    }else if(command==="from-text"){
        await buildVDON(output,await parseVDONText(await readFile(input,"utf8")));
    }else if(command==="from-catalog"){
        const catalog=await parseVDONCatalog(await readFile(input,"utf8"));
        await mkdir(output,{mode:0o700});
        try{
            for(const collection of catalog) await buildVDON(join(output,collection.collection),collection);
        }catch(e){await rm(output,{recursive:true,force:true});throw e;}
    }else if(command==="to-catalog"){
        const entries=(await readdir(input,{withFileTypes:true})).filter(e=>e.isDirectory()&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name)).map(e=>e.name).sort();
        const collections=await Promise.all(entries.map(e=>exportVDON(join(input,e))));
        await writeFile(output,await formatVDONCatalog(collections),{flag:"wx"});
    }else if(command==="to-json"||command==="to-sql"||command==="to-text"){
        const data=await exportVDON(input);
        const text=command==="to-json"?JSON.stringify(data.records,null,2)+"\n":command==="to-sql"?toSQL(data):await formatVDONText(data);
        await writeFile(output,text,{flag:"wx"});
    }else throw Error("Unknown conversion command");
}catch(e){console.error(e instanceof Error?e.message:String(e));process.exitCode=1;}
