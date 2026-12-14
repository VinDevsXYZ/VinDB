// Pure functions shared by the portable build, local server and tests.
"use strict";
globalThis.VinDBModel = (() => {
  const LIMIT = 32 * 1024 * 1024;
  const MAX_ROWS = 100000;
  const type = v => v === undefined ? "missing" : v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  const own = (r,k) => r != null && Object.hasOwn(r, k) ? r[k] : undefined;
  const at = (r,path) => path.reduce(own, r);

  // Never render unsafe integral JSON values as though they survived a round trip.
  function inspect(value, depth = 0) {
    if (depth > 48) throw Error("Documents can be at most 48 levels deep.");
    if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      throw Error("A number is outside the safe JSON range. Encode large IDs as strings.");
    }
    if (value && typeof value === "object") {
      for (const key in value) if (Object.hasOwn(value,key)) inspect(value[key], depth + 1);
    }
  }
  function validate(collections) {
    if (!Array.isArray(collections) || !collections.length || collections.length > 128) throw Error("Open a source with 1–128 collections.");
    let count = 0;
    const names = new Set();
    for (const c of collections) {
      if (!c || typeof c.collection !== "string" || !c.collection.trim() || names.has(c.collection)) throw Error("Every collection needs a distinct name.");
      names.add(c.collection);
      if (!Array.isArray(c.records)) throw Error("Expected a JSON array of documents.");
      if ((count += c.records.length) > MAX_ROWS) throw Error("Open up to 100,000 documents at a time.");
      for (const row of c.records) {
        if (type(row) !== "object") throw Error("Each document must be a JSON object.");
        inspect(row);
      }
    }
    return collections;
  }
  function parseJSON(text, name = "Documents") {
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, "")); }
    catch { throw Error("Invalid JSON. Check quotes, commas and brackets."); }
    let collections;
    if (Array.isArray(data)) collections = [{collection: name, records: data}];
    else if (type(data) === "object" && typeof data.collection === "string" && Array.isArray(data.records))
      collections = [data];
    else if (type(data) === "object")
      collections = Object.entries(data).map(([collection, records]) => ({collection, records}));
    else throw Error("Expected a document array or an object of named document arrays.");
    return validate(collections);
  }
  function fields(records) {
    const all = new Map();
    const visit = (obj, prefix) => {
      for (const field of Object.keys(obj)) {
        const path = [...prefix,field];
        const key = JSON.stringify(path);
        if (all.size >= 1024 && !all.has(key)) throw Error("Select a smaller source with up to 1,024 field paths.");
        if (!all.has(key)) all.set(key,{path, label:path.map(p=>p.includes('.')||!p ? JSON.stringify(p) : p).join("."), types:new Set()});
        const kind = type(obj[field]);
        all.get(key).types.add(kind);
        if (kind === "object" && path.length < 8) visit(obj[field],path);
      }
    };
    for (const record of records) visit(record,[]);
    return [...all.values()].sort((a,b) => a.path.length-b.path.length);
  }
  function match(record, rule) {
    const item = at(record, rule.path);
    switch (rule.op) {
      case "missing": return item === undefined;
      case "exists": return item !== undefined;
      case "contains": return typeof item === "string" && item.toLowerCase().includes(rule.value.toLowerCase());
      case "eq": return item === rule.value;
      case "ne": return item !== undefined && item !== rule.value;
      case "gt": return typeof item === "number" && item > rule.value;
      case "lt": return typeof item === "number" && item < rule.value;
      case "gte": return typeof item === "number" && item >= rule.value;
      case "lte": return typeof item === "number" && item <= rule.value;
      default: return false;
    }
  }
  const collator = new Intl.Collator("en",{numeric:true});
  const ranks = {number:0,string:1,boolean:2,array:3,object:4,null:5,missing:6};
  function compare(a,b) {
    const ka = type(a),kb = type(b);
    if (ka !== kb) return ranks[ka]-ranks[kb];
    if (ka === "string") return collator.compare(a,b);
    if (ka === "array" || ka === "object") return collator.compare(JSON.stringify(a),JSON.stringify(b));
    return a < b ? -1 : a > b ? 1 : 0;
  }
  function select(records, filters, query, sort) {
    const term = query.trim().toLowerCase();
    const rows = records.filter(r => filters.every(rule=>match(r,rule)) && (!term || JSON.stringify(r).toLowerCase().includes(term)));
    if (sort) rows.sort((a,b) => compare(at(a,sort.path),at(b,sort.path))*sort.dir);
    return rows;
  }
  function stats(records,field) {
    const counts = new Map(), frequency = new Map();
    let min, max;
    for (const row of records) {
      const v = at(row, field.path), kind = type(v);
      counts.set(kind,(counts.get(kind) || 0) + 1);
      if (kind === "number") {
        min = min===undefined ? v : Math.min(min,v);
        max = max===undefined ? v : Math.max(max,v);
      }
      if (kind==="string" || kind==="boolean" || kind==="number") frequency.set(v,(frequency.get(v)||0)+1);
    }
    return {counts:[...counts].sort((a,b)=>b[1]-a[1]),present:records.length-(counts.get("missing")||0),min,max,
            top:[...frequency].sort((a,b)=>b[1]-a[1]).slice(0,3),distinct:frequency.size};
  }
  function example() {
    const nouns = ["Signal tower","Transit arch","Quartz outcrop","Studio key light","Ambient rain","Cedar canopy","Cargo rover","Crystal garden","Copper basin","Observatory","Tide pool","Harbor crane"];
    const kits = ["Harbor","Ridge","Aurora","Coast","Atlas","Vista","Solstice","Luma","Boreal","Marsh","Terra","Aster"];
    const projects = kits.map((name,i)=>({id:"P-"+(100+i),name,engine:["Godot","Unreal","Unity"][i%3],published:i%4!==0,contributors:2+i%7}));
    const teams = ["Northline","Vector & Co","Small World","Jetty","Lantern","Dovetail","Afterlight","Milkglass"];
    const studios = teams.map((name,i)=>({id:"ST-"+(20+i),name,teamSize:3+i*2,services:i%2?["Tools","Audio"]:["Art","Design"],verified:i%3!==0}));
    const assets = Array.from({length:144},(_,i)=>{
      const p = projects[(i*5+Math.floor(i/12))%12], studio = studios[(i*3)%8];
      return {id:"A-"+(1201+i),name:nouns[i%12]+" "+String(1+Math.floor(i/12)).padStart(2,"0"),
        kind:["Mesh","Prefab","Material","Light","Audio","Texture"][i%6],status:["Live","Live","Review","Draft","Live","Review","Live"][i%7],
        project:p.name,revision:1+(i*3)%11,
        tags:[p.engine, i%3===0?"environment":"gameplay"],owner:{studio:studio.name,verified:studio.verified},
        ...(i%4===0?{notes:i%8===0?null:"Check before export"}:{})};
    });
    return [{collection:"assets",records:assets},{collection:"projects",records:projects},{collection:"studios",records:studios},{collection:"archive",records:[]}];
  }
  return Object.freeze({LIMIT, MAX_ROWS, type, own, at, parseJSON, validate, fields, select, stats, example});
})();
