
"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const M = globalThis.VinDBModel;
  const paths = {
    folder:"M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v3M3 7v12a1 1 0 0 0 1 1h15l3-9H6l-3 9",
    x:"M6 6l12 12M18 6L6 18", menu:"M3 5h18M3 12h18M3 19h18",
    database:"M20 6c0 4-16 4-16 0s16-4 16 0v12c0 4-16 4-16 0V6m16 6c0 4-16 4-16 0",
    right:"m9 6 6 6-6 6",left:"m15 6-6 6 6 6",down:"m6 9 6 6 6-6",up:"m6 15 6-6 6 6",
    table:"M3 4h18v16H3zM3 9h18M3 14h18M9 4v16",bars:"M5 20V10m7 10V4m7 16v-7",
    lock:"M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3",
    code:"M9 3c-5 0 0 9-6 9 6 0 1 9 6 9m6-18c5 0 0 9 6 9-6 0-1 9-6 9",
    download:"M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5",
    search:"M17 10A7 7 0 1 1 3 10a7 7 0 0 1 14 0Zm-2 5 6 6",
    filter:"M3 5h18m-15 7h12m-9 7h6",sort:"M7 20V4L3 8m8 0L7 4m10 0v16l4-4m-8 0 4 4",
    file:"M5 3h9l5 5v13H5ZM14 3v6h5m-10 4h6m-6 4h5",
    copy:"M8 8h12v13H8zM4 16V3h11",
    box:"m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10",
    layers:"M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5",
    sound:"M3 10v4m4-8v12m5-15v18m5-15v12m4-9v6",
    star:"m12 2 2 8 8 2-8 2-2 8-2-8-8-2 8-2z",
    color:"M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0zM12 4v16",
    image:"M3 4h18v16H3zM3 17l5-5 4 4 4-6 5 6M7 8h2",
    reset:"M3 5v6h6M3 11a9 9 0 1 1 3 8",
    collection:"M4 6h16v14H4zM8 3h8M4 11h16m-9 4h2",
    hash:"M10 3 6 21M18 3l-4 18M4 8h17M3 16h17",
    text:"M5 5h14m-7 0v15m-4 0h8",
    list:"M9 5h12M9 12h12M9 19h12M4 5h1M4 12h1M4 19h1",
    check:"m4 12 5 5L20 6",
  };
  const icons = {Mesh:"box",Prefab:"layers",Material:"color",Light:"star",Audio:"sound",Texture:"image"};
  const icon = name => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
  const esc = x => String(x).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const clip = (v,n=120) => v.length>n ? v.slice(0,n)+"…" : v;
  const number = n => n.toLocaleString("en-US");
  const mobile = matchMedia("(max-width:780px)"), narrow = matchMedia("(max-width:1120px)");
  const local = location.hostname === "127.0.0.1" && location.protocol === "http:" && !document.documentElement.dataset.portable;
  const state = {collections:[],current:0,tab:"grid",fields:[],rows:[],filters:[],sort:null,page:0,size:25,selected:null,source:"",busy:false};
  const current = () => state.collections[state.current];
  const format = (value,n=120) => value===undefined?"missing":clip(JSON.stringify(value),n);
  const describe = row => {
    const idKey = current().idField || (Object.hasOwn(row,"_id")?"_id":"id");
    const first = M.own(row,idKey) ?? Object.values(row)[0];
    const name = M.own(row,"name") ?? M.own(row,"title") ?? first;
    const label = x => typeof x==="string"?clip(x,90):format(x,90);
    return {label:name===undefined?"Document":label(name), id:first!==undefined&&first!==name?label(first):""};
  };
  const on = (id,event,handler)=>$(id).addEventListener(event,handler);
  let toastTimer;
  const notify = message => {
    clearTimeout(toastTimer);
    $("toast").textContent=message;
    $("toast").hidden=false;
    toastTimer=setTimeout(()=>$("toast").hidden=true,2600);
  };
  const feedback = (message,busy=false) => {
    $("feedback").hidden=!message;
    $("feedback").classList.toggle("busy",busy);
    $("feedback").innerHTML=message ? esc(message)+(busy?"":`<button class="ghost iconbtn" id="hideError" aria-label="Dismiss error">${icon("x")}</button>`) : "";
    if ($("hideError")) $("hideError").onclick=()=>feedback("");
  };
  const pageCount = ()=> Math.max(1,Math.ceil((state.tab==="schema"?state.fields.length:state.rows.length)/state.size));
  function hidePanels() {
    const wasMenu=$("sidebar").classList.contains("visible");
    $("sidebar").classList.remove("visible");
    $("shade").hidden=true;
    if (narrow.matches || !wasMenu) {
      state.selected=null;
      $("inspector").hidden=true;
      document.querySelectorAll(".active").forEach(el=>el.classList.remove("active"));
    }
    $("main").inert=false;
    $("results").inert=false;
    for (const child of $("main").children) child.inert=false;
    $("sidebar").inert=false;
    if (wasMenu&&mobile.matches) $("menu").focus();
  }
  function setSource(collections, name="") {
    M.validate(collections);
    // Validate all the field limits before replacing a working session.
    const fieldSets=collections.map(c=>M.fields(c.records));
    state.collections=collections;
    state.fieldSets=fieldSets;
    state.source=name;
    $("dbName").textContent=$("dbCrumb").textContent=name||"Game catalog";
    $("dbInfo").textContent=name?"Local snapshot":"Sample data";
    $("sample").hidden=!name;
    $("collectionCount").textContent=collections.length;
    $("nav").innerHTML=collections.map((c,i)=>`<button class="collection" data-index="${i}" title="${esc(c.collection)}">${icon("collection")}<span>${esc(c.collection)}</span><small>${number(c.records.length)}</small></button>`).join("");
    choose(0);
  }
  function choose(index) {
    hidePanels();
    feedback("");
    state.current=index;
    state.fields=state.fieldSets[index];
    state.tab="grid";
    state.sort=null;
    state.filters=[];
    $("search").value="";
    for(const el of $("nav").children)el.setAttribute("aria-current",String(Number(el.dataset.index)===index));
    const c=current();
    $("title").textContent=$("crumb").textContent=c.collection;
    $("total").textContent=number(c.records.length)+(c.records.length===1?" document":" documents");
    $("filter").disabled=$("sort").disabled=!state.fields.length;
    refresh(true);
  }
  function refresh(show=false) {
    clearTimeout(debounce);
    hidePanels();
    state.page=0;
    state.selected=null;
    state.rows=M.select(current().records,state.filters,$("search").value,state.sort);
    if (show&&!narrow.matches&&state.rows.length)state.selected=0;
    draw();
  }
  function filterTitle(rule) {
    const op={eq:"=",ne:"≠",contains:"contains",gt:">",lt:"<",gte:"≥",lte:"≤",exists:"exists",missing:"is missing"}[rule.op];
    return rule.label+" "+op+(rule.value===undefined?"":" "+format(rule.value,80));
  }
  function draw(){
    document.querySelectorAll(".tab").forEach(el=>el.setAttribute("aria-pressed",String(el.dataset.tab===state.tab)));
    const chip=(text,key)=>`<button class="chip" data-remove="${key}" title="Remove: ${esc(text)}"><span>${esc(text)}</span>${icon("x")}</button>`;
    const chips=state.filters.map((r,i)=>chip(filterTitle(r),i));
    if(state.sort)chips.push(chip(state.sort.label+(state.sort.dir===1?" ↑":" ↓"),"sort"));
    $("pills").hidden=!chips.length;
    $("pills").innerHTML=chips.length?chips.join("")+'<button class="ghost" data-remove="all">Clear all</button>':"";
    $("export").disabled=!state.rows.length;
    $("export").title="Export "+number(state.rows.length)+" matching documents as JSON";
    const schema=state.tab==="schema";
    const length=schema ? state.fields.length : state.rows.length;
    const start=state.page*state.size;
    const end=Math.min(start+state.size,length);
    const empty=!state.rows.length||!length;
    const rows=state.rows.slice(start,end);
    $("view").scrollTo(0,0);
    if (empty) {
      const filtered=state.filters.length||$("search").value.trim();
      $("view").innerHTML=`<div class="empty">${icon(filtered?"search":"collection")}<strong>${filtered?"No matching documents":schema&&state.rows.length?"No fields":"This collection is empty"}</strong><p>${filtered?"Try a different search or remove a filter.":schema&&state.rows.length?"These documents contain no fields.":"Open another collection or data file."}</p>${filtered?'<button id="clear">Clear search and filters</button>':""}</div>`;
      if($("clear"))$("clear").onclick=clear;
    }else if(schema) {
      $("view").innerHTML=state.fields.slice(start,end).map(schemaRow).join("");
    }else if(state.tab==="json"){
      $("view").innerHTML=rows.map((r,i)=>`<article class="doc-item" data-row="${i+start}"><div class="doc-head"><span>Document ${number(i+start+1)}</span><button data-inspect="${i+start}">Inspect ${icon("right")}</button></div><div class="tree"></div></article>`).join("");
      $("view").querySelectorAll(".tree").forEach((el,i)=>tree(el,rows[i]));
    }else if(mobile.matches) {
      $("view").innerHTML=rows.map((r,i)=>{
        const d=describe(r);
        const small=[d.id,...Object.values(r).filter(v=>typeof v==="string" && v!==d.label && v!==d.id && v!==r.status).slice(0,2)];
        const symbol=typeof r.kind==="string" && Object.hasOwn(icons,r.kind)?icons[r.kind]:null;
        return `<button class="sheet-row" data-row="${i+start}">${symbol?'<span class="typeIcon">'+icon(symbol)+'</span>':""}<div class="tileText"><strong>${esc(d.label)}</strong><small>${esc(small.filter(Boolean).join(" · "))}</small></div>${status(r.status)}${icon("right")}</button>`;
      }).join("");
    }else {
      const cols=state.fields.filter(x=>x.path.length===1);
      $("view").innerHTML=`<table aria-label="Documents"><thead><tr>${cols.map((col,i)=>{
        const selected=state.sort?.path===col.path;
        const hint=({array:"list",object:"code",number:"hash",boolean:"check"})[[...col.types][0]]||"text";
        return `<th scope="col" aria-sort="${selected?(state.sort.dir===1?"ascending":"descending"):"none"}"><button class="ghost" data-col="${i}" aria-label="Sort by ${esc(col.label)}">${icon(hint)}${esc(clip(col.label,42))}${icon(selected&&state.sort.dir===1?"up":"down")}</button></th>`;
      }).join("")||"<th>Document</th>"}</tr></thead><tbody>${rows.map((row,i)=>
        `<tr tabindex="0" data-row="${start+i}" aria-label="Inspect document ${start+i+1}">${cols.map(c=>cell(row,c.path[0])).join("")||"<td>{}</td>"}</tr>`
      ).join("")}</tbody></table>`;
    }
    $("range").textContent=empty?"0 results":number(start+1)+"–"+number(end)+" of "+number(length)+(schema?" fields · "+number(state.rows.length)+" docs":"");
    $("prev").disabled=empty||state.page===0;
    $("next").disabled=empty||state.page+1>=pageCount();
    $("size").parentElement.firstChild.textContent=schema?"Fields ":"Rows ";
    displayInspector();
  }
  const status = value => ["Live","Review","Draft"].includes(value)?`<span class="badge ${value}">${value}</span>`:"";
  function cell(row,key){
    const v=M.own(row,key),kind=M.type(v);
    if (kind==="array" || kind==="object")return `<td><span class="coded">${kind==="array"?"Array ["+v.length+"]":"Object {"+Object.keys(v).length+"}"}</span></td>`;
    if (kind==="string") {
      if (key==="status" && status(v))return "<td>"+status(v)+"</td>";
      if (!v)return '<td><span class="emptyval">""</span></td>';
      const text=esc(clip(v,150));
      if (key==="name" && typeof row.kind==="string" && Object.hasOwn(icons,row.kind))
        return `<td><div class="itemName">${icon(icons[row.kind])}<span>${text}</span></div></td>`;
      return `<td>${text}</td>`;
    }
    return `<td><span class="${kind}">${kind==="missing"?"missing":esc(v)}</span></td>`;
  }
  function schemaRow(field){
    const s=M.stats(state.rows,field),total=state.rows.length;
    const label=s.counts.map(([kind,count])=>`<span><i class="pin ${kind}"></i>${kind} · ${number(count)}</span>`).join("");
    const bars=s.counts.map(([kind,count])=>`<span class="${kind}" style="flex:${count}"></span>`).join("");
    const top=s.top.filter(([,n])=>n>1).map(([k,n])=>esc(format(k,32))+" × "+number(n)).join(" · ");
    const note=[s.distinct?number(s.distinct)+" distinct scalar values":"",s.min===undefined?"":"Range "+s.min+" – "+s.max,top].filter(Boolean);
    return `<article class="schema-row"><header><h3>${esc(field.label)}</h3><span class="caption">Present in ${number(s.present)} / ${number(total)}</span></header><div class="spectrum">${bars}</div><div class="legend">${label}</div>${note.length?'<div class="caption">'+note.join(" · ")+"</div>":""}</article>`;
  }
  // Render data as inert text. Nested children only materialize when expanded.
  function tree(root,record){
    root.replaceChildren();
    function fill(parent,obj){
      const keys=Object.keys(obj);
      let cursor=0;
      function batch(){
        for(let n=0;n<60&&cursor<keys.length;n++,cursor++){
          const k=keys[cursor],v=obj[k],kind=M.type(v),comma=cursor+1===keys.length?"":",";
          const prefix=Array.isArray(obj)?"":`<span class="key">${esc(JSON.stringify(k))}</span>: `;
          if (kind==="array"||kind==="object") {
            const block=document.createElement("details"),count=Object.keys(v).length;
            const [left,right]=kind==="array"?["[","]"]:["{","}"];
            block.innerHTML=`<summary>${prefix}${left}<span class="dim folded"> ${count} ${kind==="array"?"items":"fields"} ${right}${comma}</span></summary>`;
            block.addEventListener("toggle",()=>{
              if(!block.open||block.childElementCount>1)return;
              const target=document.createElement("div");block.appendChild(target);fill(target,v);block.append(right+comma);
            });
            parent.appendChild(block);
          } else {
            const node=document.createElement("div");node.className="node";
            const literal=JSON.stringify(v);
            node.innerHTML=prefix+`<span class="${kind}">${esc(clip(literal,512))}</span>${comma}`;
            if(literal.length>512){
              const button=document.createElement("button");button.textContent="Show full value";
              button.onclick=()=>{node.querySelector("span:last-of-type").textContent=literal;button.remove();};node.appendChild(button);
            }
            parent.appendChild(node);
          }
        }
        if(cursor<keys.length){
          const button=document.createElement("button");button.textContent="Show more ("+(keys.length-cursor)+")";
          button.onclick=()=>{button.remove();batch();};parent.appendChild(button);
        }
      }
      batch();
    }
    root.append("{");fill(root,record);root.append("}");
  }
  function displayInspector(){
    const i=state.selected;
    document.querySelectorAll("[data-row]").forEach(el=>el.classList.toggle("active",Number(el.dataset.row)===i));
    const visible=i!==null&&state.rows[i]!==undefined&&state.tab!=="schema";
    $("inspector").hidden=!visible;
    if(!visible)return;
    const row=state.rows[i],d=describe(row);
    $("document").innerHTML=`<div class="doc-label">${esc(d.label)}</div><div class="doc-meta">${esc(d.id?d.id+" · ":"")}${Object.keys(row).length} fields · ${number(new TextEncoder().encode(JSON.stringify(row)).length)} JSON bytes</div><div class="tree"></div>`;
    tree($("document").querySelector(".tree"),row);
    $("document").scrollTop=0;
    $("position").textContent=number(i+1)+" of "+number(state.rows.length);
    $("up").disabled=i===0;
    $("down").disabled=i===state.rows.length-1;
    if(narrow.matches){
      $("shade").hidden=false;
      $("sidebar").inert=true;$("results").inert=true;
      for(const child of $("main").children)child.inert=child!==$("split");
      $("close").focus();
    }
  }
  function inspect(i){
    if(i<0||i>=state.rows.length)return;
    state.selected=i;
    const page=Math.floor(i/state.size);
    if(page!==state.page){state.page=page;draw();}else displayInspector();
    if(!narrow.matches)$("view").querySelector('[data-row="'+i+'"]')?.scrollIntoView({block:"nearest"});
  }
  function clear(){
    state.filters=[];state.sort=null;$("search").value="";refresh();
  }
  function page(step){
    if(state.page+step<0||state.page+step>=pageCount())return;
    state.page+=step;state.selected=null;draw();
  }
  function openDialog(mode) {
    const filter=mode==="filter";
    $("dialogTitle").textContent=filter?"Filter documents":"Sort documents";
    $("apply").textContent=filter?"Add filter":"Apply sort";
    $("problem").textContent="";
    $("fields").innerHTML=`<label>Field<select id="field">${state.fields.map((f,i)=>`<option value="${i}">${esc(f.label)}</option>`).join("")}</select></label>
      ${filter?'<label>Condition<select id="op"></select></label><label id="typeLabel">Value type<select id="type"></select></label><label id="valueLabel">Value<div id="valueSlot"></div></label>':'<label>Direction<select id="direction"><option value="1">Ascending</option><option value="-1">Descending</option></select></label>'}`;
    const field=()=>state.fields[Number($("field").value)];
    function valueControl(){
      const op=$("op").value;
      const unary=["missing","exists"].includes(op);
      $("typeLabel").hidden=unary;
      $("valueLabel").hidden=unary||$("type").value==="null";
      $("valueSlot").innerHTML=$("type").value==="boolean"?'<select id="value"><option>true</option><option>false</option></select>':'<input id="value" autocomplete="off" placeholder="Type a value">';
    }
    function typeControl(){
      const op=$("op").value;
      const types=op==="contains"?["string"]:["lt","gt","gte","lte"].includes(op)?["number"]:[...field().types].filter(t=>!["array","object"].includes(t));
      $("type").innerHTML=types.map(t=>`<option>${t}</option>`).join("");
      valueControl();
    }
    function operators(){
      const t=field().types;
      const ops=[
        ...([...t].some(x=>!["array","object"].includes(x))?[["eq","Equals"],["ne","Does not equal"]]:[]),
        ...(t.has("string")?[["contains","Contains (case insensitive)"]]:[]),
        ...(t.has("number")?[["gt","Greater than"],["gte","At least"],["lt","Less than"],["lte","At most"]]:[]),
        ["exists","Exists"],["missing","Is missing"],
      ];
      $("op").innerHTML=ops.map(([v,t])=>`<option value="${v}">${t}</option>`).join("");typeControl();
    }
    if(filter){
      $("field").onchange=operators;$("op").onchange=typeControl;$("type").onchange=valueControl;operators();
    }else if(state.sort){
      $("field").value=state.fields.findIndex(f=>f.path===state.sort.path);
      $("direction").value=state.sort.dir;
    }
    $("form").onsubmit=e=>{
      e.preventDefault();
      const {path,label}=field();
      if(filter){
        const op=$("op").value,kind=$("type").value,raw=$("value").value;
        let value;
        if(!["exists","missing"].includes(op)){
          if(kind==="number"){
            value=Number(raw);
            if(!raw.trim()||!Number.isFinite(value)||Number.isInteger(value)&&!Number.isSafeInteger(value)){
              $("problem").textContent="Enter a finite number in the safe range.";return;
            }
          }else value=kind==="boolean"?raw==="true":kind==="null"?null:raw;
        }
        state.filters.push({path,label,op,value});
      }else state.sort={path,label,dir:Number($("direction").value)};
      $("dialog").close();refresh();
    };
    $("dialog").showModal();
  }
  async function openFile(file){
    if(!file||state.busy)return;
    state.busy=true;
    hidePanels();feedback("Reading local file…",true);
    try {
      if(file.size>M.LIMIT)throw Error("Select a file up to 32 MiB.");
      const ext=file.name.split(".").pop().toLowerCase();
      let sources;
      if(ext==="json")sources=M.parseJSON(new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer()),file.name.slice(0,-5)||"Documents");
      else if(!local)throw Error("The offline viewer opens JSON. Start node explorer/server.ts for .vdon, .vindb, .sql or .vj files.");
      else if(["vdon","vindb","sql","vj"].includes(ext)){
        const response=await fetch("read."+ext,{method:"POST",body:file,headers:{"Content-Type":"application/octet-stream"}});
        sources=await response.json();
        if(!response.ok)throw Error(sources.error || "Unable to open this source.");
      }else throw Error("Choose .vdon, .vindb, .json, .sql or a .vj backup.");
      setSource(sources,file.name);
    }catch(e){feedback(e.message||"Could not open this file.");}
    finally {state.busy=false;$("pick").value="";}
  }
  function download() {
    if(!state.rows.length)return;
    const name=current().collection.replace(/[^a-zA-Z0-9_.-]+/g,"_").slice(0,70)||"documents";
    const url=URL.createObjectURL(new Blob([JSON.stringify(state.rows)],{type:"application/json"}));
    const a=document.createElement("a");a.href=url;a.download=name+"-filtered.json";a.click();
    setTimeout(()=>URL.revokeObjectURL(url),5000);
  }
  const closeInspector=()=>{
    const n=state.selected;hidePanels();
    if(n!==null)$("view").querySelector('[data-row="'+n+'"]')?.focus();
  };
  for(const node of document.querySelectorAll("[data-i]"))node.innerHTML=icon(node.dataset.i);
  on("nav","click",e=>{const button=e.target.closest("[data-index]");if(button)choose(Number(button.dataset.index));});
  on("view","click",e=>{
    const col=e.target.closest("[data-col]"),row=e.target.closest("[data-row]"),button=e.target.closest("[data-inspect]");
    if(col){
      const f=state.fields.filter(x=>x.path.length===1)[Number(col.dataset.col)];
      state.sort=state.sort?.path!==f.path?{...f,dir:1}:state.sort.dir===1?{...f,dir:-1}:null;refresh();
    }else if(button)inspect(Number(button.dataset.inspect));
    else if(row&&state.tab==="grid")inspect(Number(row.dataset.row));
  });
  on("view","keydown",e=>{
    if(e.target.tagName==="TR" && ["Enter"," "].includes(e.key)){
      e.preventDefault();inspect(Number(e.target.dataset.row));
    }
  });
  for(const button of document.querySelectorAll("[data-tab]"))button.onclick=()=>{
    state.tab=button.dataset.tab;state.selected=null;state.page=0;draw();
  };
  on("close","click",closeInspector);
  on("up","click",()=>inspect(state.selected-1));on("down","click",()=>inspect(state.selected+1));
  on("copy","click",async()=>{
    try{await navigator.clipboard.writeText(JSON.stringify(state.rows[state.selected],null,2));notify("Document copied");}
    catch {notify("Clipboard access is unavailable. Export JSON instead.");}
  });
  on("size","change",()=>{state.size=Number($("size").value);state.page=0;state.selected=null;draw();});
  on("prev","click",()=>page(-1));on("next","click",()=>page(1));
  on("pills","click",e=>{
    const key=e.target.closest("[data-remove]")?.dataset.remove;
    if(key===undefined)return;
    if(key==="sort")state.sort=null;
    else if(key==="all"){clear();return;}
    else state.filters.splice(Number(key),1);
    refresh();
  });
  on("filter","click",()=>openDialog("filter"));on("sort","click",()=>openDialog("sort"));
  for(const key of ["cancel","dismiss"])on(key,"click",()=>$("dialog").close());
  for(const key of ["open","openSmall"])on(key,"click",()=>$("pick").click());
  on("pick","change",()=>openFile($("pick").files[0]));
  on("export","click",download);on("sample","click",()=>setSource(M.example()));
  let debounce;
  on("search","input",()=>{clearTimeout(debounce);$("export").disabled=true;debounce=setTimeout(()=>refresh(),130);});
  on("menu","click",()=>{
    hidePanels();$("sidebar").classList.add("visible");$("shade").hidden=false;$("main").inert=true;$("closeNav").focus();
  });
  for(const key of ["shade","closeNav"])on(key,"click",hidePanels);
  document.addEventListener("keydown",e=>{
    if($("dialog").open)return;
    if(e.key==="Escape"){
      if($("sidebar").classList.contains("visible"))hidePanels();
      else if(!$("inspector").hidden)closeInspector();
    }
    if(e.key==="/"&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!["INPUT","SELECT","TEXTAREA"].includes(e.target.tagName)){
      e.preventDefault();hidePanels();$("search").focus();
    }
  });
  for (const watcher of [mobile,narrow])watcher.addEventListener("change",()=>{hidePanels();draw();});
  window.addEventListener("dragover",e=>{
    e.preventDefault();
    if(e.dataTransfer.types.includes("Files"))$("drop").hidden=false;
  });
  window.addEventListener("dragleave",e=>{if(!e.relatedTarget)$("drop").hidden=true;});
  window.addEventListener("drop",e=>{
    e.preventDefault();$("drop").hidden=true;
    if(!$("dialog").open)openFile(e.dataTransfer.files[0]);
  });
  if(!local){$("pick").accept=".json";$("fileHint").textContent="JSON · Offline viewer";}
  setSource(M.example());
  if(local){
    feedback("Opening local source…",true);
    fetch("source").then(r=>r.json()).then(result=>{
      if(result)setSource(result.collections,result.name);
      else feedback("");
    }).catch(e=>feedback(e.message||"Could not load the local source."));
  }
})();
