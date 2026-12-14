import type { BuildInput, Document } from "./api.ts";

type Token = {type:"word"|"identifier"|"string"|"number"|"punct"|"json", value:string};
const namePattern=/^[A-Za-z_][A-Za-z0-9_]*$/;
const numberPattern=/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;
function* tokenize(s: string): Generator<Token> {
    const scan=/\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|[(),;]/iy;
    while (scan.lastIndex < s.length) {
        const offset=scan.lastIndex, hit=scan.exec(s)?.[0];
        if (hit===undefined) throw new Error("Unsupported SQL token at offset "+offset);
        if (hit==="/*VDON:json*/") yield {type:"json",value:hit};
        else if (/^\s/.test(hit)||hit.startsWith("--")||hit.startsWith("/*")) continue;
        else if (hit.startsWith("'")) yield {type:"string",value:hit.slice(1,-1).replaceAll("''","'")};
        else if (hit.startsWith('"')) yield {type:"identifier",value:hit.slice(1,-1).replaceAll('""','"')};
        else if (numberPattern.test(hit)) yield {type:"number",value:hit};
        else if (namePattern.test(hit)) yield {type:"word",value:hit};
        else yield {type:"punct",value:hit};
    }
}

export function fromSQL(sql:string, idField="id"):BuildInput {
    const scan=tokenize(sql);
    let t=scan.next().value as Token|undefined;
    const take=()=>{if(!t)throw Error("Unexpected end of SQL");const v=t;t=scan.next().value as Token|undefined;return v;};
    const accept=(value:string)=>{if(t&&(t.type==="word"||t.type==="punct")&&t.value.toUpperCase()===value){take();return true;}return false;};
    const expect=(value:string)=>{if(!accept(value))throw Error("Expected "+value);};
    const identifier=()=>{const v=take();if(!["word","identifier"].includes(v.type))throw Error("Expected SQL identifier");return v.value;};
    const list=()=>{expect("(");const names=[identifier()];while(accept(","))names.push(identifier());expect(")");if(new Set(names).size!==names.length)throw Error("Duplicate SQL column");return names;};
    const value=():Document[string]=>{
        const v=take();
        if(v.type==="json"){const raw=take();if(raw.type!=="string")throw Error("Expected SQL text after VDON JSON marker");return JSON.parse(raw.value);}
        if(v.type==="string")return v.value;
        if(v.type==="word"){switch(v.value.toUpperCase()){case "NULL":return null;case "TRUE":return true;case "FALSE":return false;}}
        if(v.type==="number"){
            const n=Number(v.value);
            if(!Number.isFinite(n)||(Number.isInteger(n)&&!Number.isSafeInteger(n)))throw Error("SQL number is outside the safe JSON range");
            return Object.is(n,-0)?0:n;
        }
        throw Error("Expected a supported SQL literal");
    };
    let table="", schema:string[]|undefined, transaction=false;
    const records:Document[]=[];
    while(t){
        if(accept("BEGIN")){if(transaction)throw Error("Nested SQL transaction");accept("TRANSACTION");expect(";");transaction=true;continue;}
        if(accept("COMMIT")){if(!transaction)throw Error("Unexpected SQL COMMIT");expect(";");transaction=false;continue;}
        if(accept("CREATE")){
            expect("TABLE");if(accept("IF")){expect("NOT");expect("EXISTS");}
            if(schema||records.length)throw Error("Exactly one SQL table is supported");
            table=identifier();schema=[];expect("(");
            while(true){
                if(accept("PRIMARY")){expect("KEY"); list();}
                else {
                    const col=identifier();
                    if(schema.includes(col))throw Error("Duplicate SQL schema column");
                    schema.push(col);
                    let depth=0;
                    while(t) {
                        if(t.type==="punct"){
                            if(depth===0&&[",",")"].includes(t.value))break;
                            if(t.value===";")throw Error("Unexpected SQL clause in table declaration");
                            if(t.value==="(")depth++;else if(t.value===")")depth--;
                        }
                        take();
                    }
                }
                if(accept(")"))break;expect(",");
            }
            expect(";");continue;
        }
        if(!accept("INSERT"))throw Error("Only literal CREATE TABLE and INSERT INTO data are supported");
        expect("INTO");const target=identifier();if(!table)table=target;
        if(target!==table)throw Error("Exactly one SQL table is supported");
        const cols=t?.value==="("?list():schema;
        if(!cols?.length)throw Error("INSERT needs explicit columns or a preceding CREATE TABLE");
        if(schema&&cols.some(c=>!schema!.includes(c)))throw Error("Column is not defined by CREATE TABLE");
        expect("VALUES");
        do{
            expect("(");const values=[value()];while(accept(","))values.push(value());expect(")");
            if(values.length!==cols.length)throw Error("SQL column and value counts differ");
            records.push(Object.fromEntries(cols.map((k,i)=>[k,values[i]!])));
        }while(accept(","));
        expect(";");
    }
    if(transaction||!table||!namePattern.test(table))throw Error("Missing or unsupported SQL table name, or unclosed transaction");
    if(records.some(r=>!Object.hasOwn(r,idField)))throw Error("Every SQL row needs its ID column");
    return {collection:table,idField,records};
}

export function toSQL(input:BuildInput):string {
    const {collection,idField,records}=input;
    const identifier=(s:string)=>{if(!s||s.includes("\0"))throw Error("Unsupported SQL identifier");return '"'+s.replaceAll('"','""')+'"';};
    const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
    const json=(v:Document[string])=>"/*VDON:json*/ "+quote(JSON.stringify(v));
    const literal=(v:Document[string]):string=>{
        if(v===null)return "NULL";
        if(typeof v==="boolean")return v?"TRUE":"FALSE";
        if(typeof v==="number"){
            if(!Number.isFinite(v)||(Number.isInteger(v)&&!Number.isSafeInteger(v)))throw Error("Unsupported number");
            return String(v);
        }
        if(typeof v==="string")return v.includes("\0")||/[\uD800-\uDFFF]/u.test(v)?json(v):quote(v);
        return json(v);
    };
    if(!namePattern.test(collection)||!idField||records.some(r=>!Object.hasOwn(r,idField)))throw Error("Invalid SQL export collection or missing ID");
    const keys=[idField,...[...new Set(records.flatMap(Object.keys))].filter(k=>k!==idField).sort()];
    const table=identifier(collection);
    const lines=["-- VinDB portable SQLite data dump; JSON-marked fields are stored as text.","BEGIN TRANSACTION;",
        "CREATE TABLE "+table+" ("+keys.map(k=>identifier(k)).join(", ")+", PRIMARY KEY ("+identifier(idField)+"));"];
    for(const row of records) {
        const cols=keys.filter(k=>Object.hasOwn(row,k));
        lines.push("INSERT INTO "+table+" ("+cols.map(identifier).join(", ")+") VALUES ("+cols.map(k=>literal(row[k]!)).join(", ")+");");
    }
    return [...lines,"COMMIT;",""].join("\n");
}
