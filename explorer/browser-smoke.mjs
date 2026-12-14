// Optional browser checks: run from repository root with Playwright available.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { resolve,join } from "node:path";
import { mkdtemp,rm,readFile,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { serve,portable } from "./server.ts";
const { chromium } = createRequire(import.meta.url)("playwright");
const folder=await mkdtemp(join(tmpdir(),"explorer-smoke-"));
const browser=await chromium.launch({headless:true});
const {server,url}=await serve();
try{
  const desktop=await browser.newPage({viewport:{width:1440,height:900}});
  desktop.setDefaultTimeout(3500);
  const errors=[];
  desktop.on("pageerror",e=>{console.log("PAGE ERROR",e.message);errors.push(e.message);});
  const shot=async(name,page=desktop)=>{
    if(process.env.EXPLORER_SHOTS)await page.screenshot({path:join(process.env.EXPLORER_SHOTS,"VinDB-"+name+".png")});
  };
  const pick=async(name,text)=>desktop.locator("#pick").setInputFiles({
    name,mimeType:"application/octet-stream",buffer:Buffer.from(text)
  });
  await desktop.goto(url);
  await desktop.waitForSelector("#feedback",{state:"hidden"});
  await desktop.waitForSelector("tr[data-row]");
  await shot("Desktop");
  await desktop.getByRole("button",{name:"Close inspector"}).click();
  await desktop.getByRole("button",{name:"Sort by revision",exact:true}).click();
  assert.equal(await desktop.locator("tr[data-row]").first().locator("td").nth(5).innerText(),"1");
  await desktop.locator("#next").click();assert.match(await desktop.locator("#range").innerText(),/^26/);
  await desktop.locator("#filter").click();
  await desktop.locator("#field").selectOption({label:"revision"});
  await desktop.locator("#op").selectOption("gte");
  await desktop.locator("#value").fill("10");
  await desktop.locator("#apply").click();
  const [file]=await Promise.all([desktop.waitForEvent("download"),desktop.locator("#export").click()]);
  const docs=JSON.parse(await readFile(await file.path(),"utf8"));
  assert(docs.length>25 && docs.every(d=>d.revision>=10));
  await desktop.locator('[data-tab="json"]').click();
  await desktop.locator("article summary").first().click();
  await desktop.locator("article details[open] .node").first().waitFor({state:"visible",timeout:2500});
  await desktop.locator('[data-tab="schema"]').click();
  await desktop.waitForSelector(".schema-row");
  await shot("Schema");
  await desktop.locator("#nav button").last().click();
  assert.match(await desktop.locator("#view").innerText(),/empty/);
  await pick("demo.vdon","^2 = {'kind': 'Mesh', 'value': 10}\n\nAsset(id):\n  -\n    id: 12\n    item: ^2\n\nInventory(id):\n  -\n    id: 28\n    item: ^2_delta({'value': 25})\n");
  await desktop.locator("#title").getByText("Asset").waitFor();
  await desktop.locator("#nav button").last().click();await desktop.locator('[data-tab="json"]').click();
  await desktop.locator("summary").first().click();
  await desktop.locator("details[open] .node").first().waitFor({timeout:2500});
  assert.match(await desktop.locator("#view").innerText(),/25/);
  await pick("bad.vdon","Invalid");
  await desktop.waitForSelector("#feedback:not(.busy):visible");
  assert.equal(await desktop.locator("#title").innerText(),"Inventory");
  await pick("local.json",'[{"title":"<b>test</b>","id":1,"code":1},{"title":"2","id":2,"code":"1"},{"id":3,"code":null},{"id":4}]');
  await desktop.locator("#title").getByText("local").waitFor();
  assert.equal(await desktop.locator("td b").count(),0);
  await desktop.locator("#search").fill("no matches");
  await desktop.waitForSelector("#clear");await desktop.locator("#clear").click();
  await desktop.keyboard.press("/");assert.equal(await desktop.evaluate(()=>document.activeElement.id),"search");
  await desktop.locator("#filter").click();
  await desktop.locator("#field").selectOption({label:"code"});
  await desktop.locator("#type").selectOption("null");await desktop.locator("#apply").click();
  assert.equal(await desktop.locator("tbody tr").count(),1);
  await desktop.locator("#sample").click();
  for(const width of [390,320]){
    await desktop.setViewportSize({width,height:844});
    await desktop.waitForSelector(".sheet-row");
    assert.equal(await desktop.evaluate(()=>document.documentElement.scrollWidth),width);
    await shot("Mobile"+width);
    await desktop.locator(".sheet-row").first().click();
    await desktop.waitForSelector("#inspector:visible");await shot("Inspect"+width);
    await desktop.keyboard.press("Escape");
    await desktop.locator("#menu").click();await desktop.locator("#nav button").nth(1).click();
    assert.equal(await desktop.locator("#title").innerText(),"projects");
    await desktop.locator("#menu").click();await desktop.locator("#nav button").first().click();
  }
  const standalone=join(folder,"VinDB-Explorer.html");
  await writeFile(standalone,await portable());
  const network=[];
  desktop.on("request",r=>{if(r.url().startsWith("http"))network.push(r.url());});
  await desktop.goto(pathToFileURL(standalone).href);
  await desktop.waitForSelector(".sheet-row");
  await pick("example.json",'[{"message":"Works without a server."}]');
  await desktop.locator("#title").getByText("example").waitFor();
  assert.deepEqual(network,[]);
  assert.deepEqual(errors,[]);
  console.log("Explorer browser pass: grid/sort/pagination, filtered export, JSON, schema, VDON deltas, errors, typed filters, 390/320px, file:// JSON with no network.");
}finally{
  server.close();await browser.close();await rm(folder,{recursive:true,force:true});
}
