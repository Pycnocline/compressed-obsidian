import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, copyFile, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import { jsPDF } from "jspdf";
import { createSyncServer } from "../sync-server/server.mjs";
import { WebDavRepository } from "../src/sync-remote.ts";
import { sha256,textBytes } from "../src/sync-model.ts";

const executable = process.env.OBSIDIAN_TEST_EXECUTABLE;
if (!executable) throw new Error("Set OBSIDIAN_TEST_EXECUTABLE to an installed Obsidian executable.");
if (process.platform !== "linux") throw new Error("The isolated host launcher currently supports Linux.");
const root = await mkdtemp(join(tmpdir(), "compressed-host-test-"));
const vault = join(root, "vault");
const config = join(root, "config");
const id = "compressed-obsidian";
const pluginDir = join(vault, ".obsidian", "plugins", id);
const profiles = [
  { name: "Desktop", width: 1366, height: 900, mobile: false, phone: false },
  { name: "Tablet", width: 834, height: 1194, mobile: true, phone: false },
  { name: "iPhone viewport", width: 402, height: 874, mobile: true, phone: true },
  { name: "Android viewport", width: 360, height: 800, mobile: true, phone: true },
];
const formats = ["md", "txt", "html", "pdf", "docx", "rtf", "epub", "zip"];
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gM8AAAAASUVORK5CYII=", "base64");
const source = "# Heading\n\nAlpha\n\nIME\n\n* Item\n\n[[Target]]\n\n![[image.png]]\n";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, label, timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await check(); if (last) return last; } catch (error) { last = error.message; }
    await delay(100);
  }
  throw new Error(label + " timed out. Last result: " + JSON.stringify(last));
}
async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
let child, socket, syncServer;
const logs = [];
let count = 0;
async function step(name, task) {
  await task();
  console.log("PASS " + name);
  count++;
}
try {
  await mkdir(pluginDir, { recursive: true });
  await mkdir(join(vault,"Attachments"), {recursive:true});
  await mkdir(join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) await copyFile(resolve("dist", file), join(pluginDir, file));
  await writeFile(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([id]));
  await writeFile(join(vault, ".obsidian", "app.json"), JSON.stringify({ livePreview: true, showInlineTitle: true, showViewHeader: true, attachmentFolderPath: "Attachments" }));
  await writeFile(join(config, "obsidian", "obsidian.json"), JSON.stringify({ vaults: { test: { path: vault, ts: Date.now(), open: true } } }));
  for (let i = 0; i < profiles.length; i++) await writeFile(join(vault, "Note-" + i + ".md"), source);
  await writeFile(join(vault, "Target.md"), "Linked note\n");
  await writeFile(join(vault, "Short.md"), "g\n\n");
  await writeFile(join(vault,"Link tooltip.md"),"[Long external link](https://example.org/a/very/long/link/path/for/testing/the/preview)\n\nSecond paragraph\n");
  for(let i=0;i<profiles.length;i++) await writeFile(join(vault, "Insert-"+i+".md"), "Cursor before text\n\nEnd marker\n");
  const longNote=Array.from({length:80}, (_,i)=>"Paragraph "+i+" with enough text to scroll.").join("\n\n")+"\n\nLast scroll marker\n";
  for(const profile of profiles)await writeFile(join(vault,"Long "+profile.name+".md"),longNote);
  await writeFile(join(vault, "Native.md"), "> [!NOTE]\n> Native callout\n");
  await writeFile(join(vault, "image.png"), image);
  const pdf = new jsPDF();pdf.text("Embedded PDF test",20,20);await writeFile(join(vault,"preview.pdf"),Buffer.from(pdf.output("arraybuffer")));
  const wave=Buffer.alloc(44+16000);
  wave.write("RIFF",0);wave.writeUInt32LE(wave.length-8,4);wave.write("WAVE",8);wave.write("fmt ",12);wave.writeUInt32LE(16,16);
  wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(8000,24);wave.writeUInt32LE(16000,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write("data",36);wave.writeUInt32LE(16000,40);
  await writeFile(join(vault,"preview.wav"),wave);
  await writeFile(join(vault,"preview.canvas"),JSON.stringify({nodes:[{id:"a",type:"text",text:"Canvas node",x:0,y:0,width:160,height:80},{id:"b",type:"text",text:"Next node",x:220,y:90,width:160,height:80}],edges:[{id:"e",fromNode:"a",toNode:"b"}]}));
  await writeFile(join(vault,"preview.base"),"views:\n  - type: table\n    name: Table\n");
  await writeFile(join(vault,"preview.txt"),"Generic attachment");
  for(let i=0;i<profiles.length;i++){
    await writeFile(join(vault,"Blocks-"+i+".md"),Array.from({length:20},(_,j)=>"Paragraph "+j).join("\n\n")+"\n\nTable marker\n\nCode marker\n\nLast marker\n");
    await writeFile(join(vault,"Gesture-"+i+".png"),image);
    await writeFile(join(vault,"Gesture-"+i+".md"),"Before marker\n\n![[Gesture-"+i+".png|80]]\n\nMiddle marker\n\n![Original|80](Gesture-"+i+".png)\n\nAfter marker\n");
    await writeFile(join(vault,"Pictures-"+i+".md"),"![[image.png]]\n\n![Original](image.png)\n");
    await writeFile(join(vault,"Preview-"+i+".md"),"![[preview.webm]]\n\n![Audio](preview.wav)\n\n![[preview.pdf]]\n\n![[Target]]\n\n![[preview.canvas]]\n\n![[preview.base]]\n\n![[preview.txt]]\n");
  }
  const port = await reservePort();
  const flags = ["--disable-gpu", "--remote-debugging-port=" + port];
  if (process.getuid?.() === 0 || process.env.CI) flags.push("--no-sandbox");
  const display = process.env.DISPLAY;
  child = spawn(display ? executable : "xvfb-run", display ? flags : ["-a", "-s", "-screen 0 1600x1200x24", executable, ...flags], {
    env: { ...process.env, XDG_CONFIG_HOME: config }, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  child.on("error", error => logs.push(error.message));
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs.push(String(data)); if (logs.length > 80) logs.shift(); });
  const target = await waitFor(async () => (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find(t => t.type === "page" && t.url.startsWith("app://obsidian")), "Obsidian startup", 30000);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  let interceptedDrag;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if(message.method==="Input.dragIntercepted")interceptedDrag=message.params.data;
    if (!message.id) return;
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    message.error ? task.reject(new Error(JSON.stringify(message.error))) : task.resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("CDP timeout: " + method)); }, 20000);
    pending.set(id, { resolve: result => { clearTimeout(timer); resolve(result); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const ev = async expression => {
    const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }).catch(error=>{throw new Error(error.message+" evaluating "+expression.slice(0,300));});
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  await waitFor(() => ev("typeof app !== 'undefined' && !!app.workspace?.layoutReady"), "workspace");
  assert.equal(await ev("app.vault.adapter.getBasePath()"), vault, "must only test the disposable vault");
  await ev(`[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()`);
  await waitFor(() => ev(`!!app.plugins.plugins["${id}"]`), "plugin load");
  await step("Sync startup performs no backup enumeration or checkpoint initialization",async()=>{
    const state=await ev(`(async()=>{const c=app.plugins.plugins["${id}"].syncController;return {lazy:c.engine.state===undefined,storage:await app.vault.adapter.exists(c.engine.storage.root),auto:c.settings.autoSync||c.settings.autoBackup};})()`);
    assert.deepEqual(state,{lazy:true,storage:false,auto:false});
  });
  const videoBytes=await ev(`(async()=>{const c=document.createElement("canvas");c.width=160;c.height=90;const g=c.getContext("2d");g.fillStyle="#2277dd";g.fillRect(0,0,160,90);const stream=c.captureStream(10);const recorder=new MediaRecorder(stream,{mimeType:"video/webm"}),chunks=[];recorder.ondataavailable=e=>chunks.push(e.data);const done=new Promise(r=>recorder.onstop=r);recorder.start();for(let i=0;i<4;i++){g.fillRect(i*10,0,10,10);await new Promise(r=>setTimeout(r,100));}recorder.stop();await done;stream.getTracks().forEach(t=>t.stop());return Array.from(new Uint8Array(await new Blob(chunks,{type:"video/webm"}).arrayBuffer()));})()`);
  await writeFile(join(vault,"preview.webm"),Buffer.from(videoBytes));
  await waitFor(()=>ev('!!app.vault.getFileByPath("preview.webm")'),"video fixture indexed");
  const command = name => ev(`app.commands.executeCommandById(${JSON.stringify(id + ":" + name)})`);
  const open = async (name, rich = true) => {
    await ev(`app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath(${JSON.stringify(name)}),{state:{mode:"source",source:false}})`);
    await waitFor(() => ev(`app.workspace.activeLeaf?.view?.file?.path===${JSON.stringify(name)} && ${rich ? '!!document.querySelector(".workspace-leaf.mod-active .compressed-note-content")' : '!!document.querySelector(".workspace-leaf.mod-active .compressed-editor-notice:not([hidden])")'}`), "open " + name);
  };
  const value = () => ev("app.workspace.activeLeaf.view.editor.getValue()");
  const select = (text, collapse = false) => ev(`(()=>{const e=document.querySelector(".workspace-leaf.mod-active .compressed-note-content");e.focus();const walker=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);let t;while(t=walker.nextNode()){const start=t.data.indexOf(${JSON.stringify(text)});if(start>=0){getSelection().setBaseAndExtent(t,${collapse ? "start+" + text.length : "start"},t,start+${text.length});return true;}}return false;})()`);
  const size = async p => {
    await send("Emulation.setDeviceMetricsOverride", { width: p.width, height: p.height, screenWidth: p.width, screenHeight: p.height, deviceScaleFactor: 1, mobile: p.mobile });
    await send("Emulation.setTouchEmulationEnabled", { enabled: p.mobile, maxTouchPoints: 5 });
    await waitFor(() => ev(`innerWidth===${p.width} && innerHeight===${p.height} && document.body.classList.contains("is-phone")===${p.phone}`), "viewport " + p.name);
  };
  const layout = p => waitFor(() => ev(`(()=>{const t=document.querySelector(".workspace-leaf.mod-active .compressed-toolbar")||document.querySelector(".compressed-toolbar");const e=document.querySelector(".workspace-leaf.mod-active .compressed-note-content");if(!t||!e)return false;const r=t.getBoundingClientRect(),b=e.getBoundingClientRect(),s=t.closest(".compressed-toolbar-slot");return r.width>0&&r.height>0&&r.left>=0&&r.right<=innerWidth+1&&b.width>0&&b.left>=0&&b.right<=innerWidth+1&&${p.phone ? 's.parentElement.classList.contains("view-header") && (()=>{const h=s.parentElement,l=h.querySelector(".view-header-left").getBoundingClientRect(),a=h.querySelector(".view-actions").getBoundingClientRect();return r.left>=l.right-1&&r.right<=a.left+1&&Math.abs((r.top+r.bottom)/2-(l.top+l.bottom)/2)<=2&&r.width>44&&t.scrollWidth>t.clientWidth})()' : 's.parentElement.classList.contains("view-header")'}&&${p.mobile ? 't.querySelector("button").getBoundingClientRect().height>=44' : 'true'};})()`), "toolbar layout " + p.name);
  const dismissNotices = async () => {
    await ev('[...document.querySelectorAll(".notice")].forEach(n=>n.click())');
    await waitFor(() => ev('!document.querySelector(".notice")'), "dismiss previous notices");
  };
  const tapToolbar = async (name, p) => {
    let previous=null;
    const point=await waitFor(async()=>{
      const result=await ev(`(()=>{const t=document.querySelector(".compressed-toolbar"),b=[...t?.querySelectorAll("button")||[]].find(el=>el.getAttribute("aria-label")===${JSON.stringify(name)});if(!b)return null;const a=t.getBoundingClientRect(),r0=b.getBoundingClientRect();t.scrollLeft+=r0.left-a.left-(t.clientWidth-r0.width)/2;const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,matches:document.elementFromPoint(x,y)?.closest("button")===b};})()`);
      const stable=result?.matches&&previous?.matches&&Math.abs(result.x-previous.x)<1&&Math.abs(result.y-previous.y)<1;
      previous=result;return stable?{x:result.x,y:result.y}:false;
    },"stable toolbar target: "+name);
    if (p.mobile) {
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    }
  };
  const clickPoint=async (point,p)=>{
    if(p.mobile){
      await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
      await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    }else{
      await send("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",clickCount:1});
      await send("Input.dispatchMouseEvent",{type:"mouseReleased",...point,button:"left",clickCount:1});
    }
  };
  const dragBetween=async(from,to)=>{
    const point=async selector=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error("missing drag element");e.scrollIntoView({block:"nearest",inline:"nearest"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const source=await point(from),target=await point(to);
    await delay(180);
    interceptedDrag=undefined;await send("Input.setInterceptDrags",{enabled:true});
    try{
      await send("Input.dispatchMouseEvent",{type:"mouseMoved",...source});
      await send("Input.dispatchMouseEvent",{type:"mousePressed",...source,button:"left",buttons:1,clickCount:1});
      await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:source.x+12,y:source.y,button:"left",buttons:1});
      await send("Input.dispatchMouseEvent",{type:"mouseMoved",...target,button:"left",buttons:1});
      const data=await waitFor(()=>interceptedDrag,"browser native drag intercepted");
      await send("Input.dispatchDragEvent",{type:"dragEnter",...target,data});
      await send("Input.dispatchDragEvent",{type:"dragOver",...target,data});
      assert(await ev(`document.querySelector(${JSON.stringify(to)}).classList.contains("cw-tag-drop-target")`),"eligible resource highlights during drag");
      await send("Input.dispatchDragEvent",{type:"drop",...target,data});
      return data;
    }finally{
      await send("Input.dispatchMouseEvent",{type:"mouseReleased",...target,button:"left",buttons:0,clickCount:1});
      await send("Input.setInterceptDrags",{enabled:false});
    }
  };
  const clickElement=async (selector,p,index=0)=>{
    await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];if(!e)throw new Error("element not found");e.scrollIntoView({block:"nearest",inline:"nearest"});})()`);
    let previous=null;
    const point=await waitFor(async()=>{
      const hit=await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,visible:r.width>0&&r.height>0&&e.contains(document.elementFromPoint(x,y))};})()`);
      const stable=hit?.visible&&previous&&Math.abs(previous.x-hit.x)<1&&Math.abs(previous.y-hit.y)<1;
      previous=hit;
      return stable?{x:hit.x,y:hit.y}:false;
    },"stable click target "+selector).catch(async err=>{console.log("Click diagnostics",selector,await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];if(!e)return null;const r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {r:r.toJSON(),hit:hit?.outerHTML.slice(0,500),root:document.querySelector(".cw-workspace")?.className,menus:[...document.querySelectorAll(".menu")].map(e=>({class:e.className,rect:e.getBoundingClientRect().toJSON()}))};})()`));throw err;});
    await clickPoint(point,p);
  };
  const contextElement=async(selector,profile)=>{
    await waitFor(()=>ev("!!document.querySelector("+JSON.stringify(selector)+")"),"context row mounted "+selector);
    if(!profile.mobile){await ev("document.querySelector("+JSON.stringify(selector)+").dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))");return;}
    await ev("document.querySelector("+JSON.stringify(selector)+").scrollIntoView({block:'nearest',inline:'nearest'})");
    let previous=null;
    const point=await waitFor(async()=>{
      const hit=await ev("(()=>{const e=document.querySelector("+JSON.stringify(selector)+"),r=e?.getBoundingClientRect();if(!r)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()");
      const stable=hit&&previous&&Math.abs(hit.x-previous.x)<1&&Math.abs(hit.y-previous.y)<1;
      previous=hit;return stable?hit:false;
    },"stable touch hold target "+selector);
    await ev("(()=>{window.__pressTrace=[];window.__pressTraceCleanup?.();const types=['touchstart','touchend','touchcancel','contextmenu','click'];const record=e=>window.__pressTrace.push({event:e.type,target:e.target?.className?.baseVal??e.target?.className,time:Math.round(performance.now()),menu:!!document.querySelector('.cw-workspace-menu')});for(const t of types)window.addEventListener(t,record,true);window.__pressTraceCleanup=()=>{for(const t of types)window.removeEventListener(t,record,true)}})()");
    await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{...point,id:1}]});
    await delay(680);
    await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await waitFor(()=>ev('!!document.querySelector(".cw-workspace-menu")'),"long press context menu "+selector).catch(async e=>{console.log("Long press diagnostics",await ev("window.__pressTrace"));throw e;});
    await ev("window.__pressTraceCleanup?.()");
  };
  const actionGeometry=async(profile,where)=>{
    if(!profile.mobile){
      await waitFor(()=>ev('!!document.querySelector(".cw-desktop-action-modal .cw-desktop-panel")'),"desktop native modal");
      const native=await ev(`(()=>{const modal=document.querySelector(".cw-desktop-action-modal"),page=modal.querySelector(".cw-action-page"),close=modal.querySelector(".modal-header-button"),title=modal.querySelector(".modal-title"),r=close.getBoundingClientRect(),m=modal.getBoundingClientRect();return {nativeTitle:title.textContent,backHidden:page.querySelector(".cw-action-header").getBoundingClientRect().height===0,closeVisible:r.width>0&&r.height>0&&close.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),bounds:m.toJSON(),rows:[...page.querySelectorAll(".setting-item")].map(row=>({width:row.clientWidth,scrollWidth:row.scrollWidth,select:[...row.querySelectorAll("select")].map(e=>({width:e.clientWidth,text:e.selectedOptions[0]?.textContent}))}))};})()`);
      assert(native.nativeTitle&&native.backHidden&&native.closeVisible,JSON.stringify(native));
      assert(native.bounds.top>=0&&native.bounds.bottom<=profile.height+1,JSON.stringify(native));
      for(const row of native.rows)assert(row.scrollWidth<=row.width+2,JSON.stringify(row));
      return;
    }
    const m=await waitFor(()=>ev(`(()=>{const p=document.querySelector(".cw-action-page");if(!p||!p.isConnected)return false;const h=p.querySelector(".cw-action-header"),c=p.querySelector(".cw-action-content"),drawer=p.closest(".workspace-drawer"),host=p.parentElement,rect=e=>e.getBoundingClientRect().toJSON();if(!h||!c||p.getBoundingClientRect().width<100)return false;return {page:rect(p),header:rect(h),content:rect(c),host:rect(host),drawer:drawer?.className||"",background:getComputedStyle(p).backgroundColor,scrollWidth:c.scrollWidth,clientWidth:c.clientWidth,rows:[...c.querySelectorAll(".setting-item")].filter(e=>e.getBoundingClientRect().height>0).map(e=>({r:rect(e),bg:getComputedStyle(e).backgroundColor,radius:getComputedStyle(e).borderTopLeftRadius,children:[...e.querySelectorAll(".setting-item-name,.setting-item-description,.setting-item-control,input:not([type=file]),select,button,.checkbox-container")].filter(x=>x.getBoundingClientRect().width>0&&x.getBoundingClientRect().height>0).map(x=>({class:x.className,text:x.textContent.slice(0,45),r:rect(x)}))})),hit:h.querySelector("button").contains(document.elementFromPoint(rect(h.querySelector("button")).x+18,rect(h.querySelector("button")).y+18))};})()`),"action geometry");
    assert(m.page.left>=m.host.left-2&&m.page.right<=m.host.right+2&&m.page.top>=m.host.top-2&&m.page.bottom<=m.host.bottom+2,JSON.stringify(m));
    assert(m.page.top>=0&&m.page.bottom<=profile.height+2,JSON.stringify(m));
    assert(m.header.bottom<=m.content.top+1&&m.scrollWidth<=m.clientWidth+1,JSON.stringify(m));
    if(!profile.mobile)assert(await ev('!!document.querySelector(".modal-container .cw-desktop-action-modal .cw-action-page")'),"desktop native modal");
    if(profile.mobile){
      assert(m.drawer.includes(where==="editor"?"mod-right":"mod-left"),JSON.stringify(m));
      assert(m.page.top>=40,"native safe area: "+JSON.stringify(m));
      assert.equal(m.background,"rgba(0, 0, 0, 0)");
    }
    for(const row of m.rows){
      assert.equal(row.bg,"rgba(0, 0, 0, 0)","no host pill background");
      assert(parseFloat(row.radius)<=8,"no rounded row pill");
      for(const child of row.children){
        assert(child.r.left>=row.r.left-1&&child.r.right<=row.r.right+1&&child.r.top>=row.r.top-2&&child.r.bottom<=row.r.bottom+2,"form child overflow "+JSON.stringify({row,child}));
      }
    }
    await waitFor(()=>ev('(()=>{const b=document.querySelector(".cw-action-back"),r=b?.getBoundingClientRect();return r&&b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()'),"drawer back button reachable");
  };
  const swipe=async(start,end)=>{
    await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{...start,id:1}]});
    for(let i=1;i<=8;i++){await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:start.x+(end.x-start.x)*i/8,y:start.y+(end.y-start.y)*i/8,id:1}]});await delay(15);}
    await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  };
  const actionClosed=async()=>waitFor(()=>ev('!document.querySelector(".cw-action-page")&&!app.workspace.getLeavesOfType("compressed-action-drawer").length'),"action closes without orphan leaves");
  const focusText=async text=>{
    assert(await select(text,true));
    await ev(`(()=>{const s=getSelection();const e=s.anchorNode.parentElement;const scroll=e.closest(".compressed-note-scroll");const a=e.getBoundingClientRect(),b=scroll.getBoundingClientRect();scroll.scrollTop+=a.top-b.top-b.height/3;})()`);
    await delay(100);
  };
  const checkMenu=async (profile,label,option)=>{
    await tapToolbar(label,profile);
    const geometry=await waitFor(()=>ev(`(()=>{const m=document.querySelector(".compressed-choice-menu"),a=document.querySelector('[aria-expanded=true].compressed-choice');if(!m||!a)return false;const r=m.getBoundingClientRect(),b=a.getBoundingClientRect(),v=document.querySelector(".app-container").getBoundingClientRect();if(r.height<30)return false;return {r:r.toJSON(),b:b.toJSON(),v:v.toJSON(),bg:getComputedStyle(m).backgroundColor,focused:!!document.activeElement.closest(".compressed-note-content")};})()`),"anchored menu");
    const {r,b,v,bg,focused}=geometry;
    assert(r.left>=0&&r.right<=profile.width+1&&r.top>=0&&r.bottom<=v.bottom+1,JSON.stringify(geometry));
    assert(Math.abs(r.bottom-b.top)<=10||Math.abs(r.top-b.bottom)<=10,JSON.stringify(geometry));
    assert(bg!=="rgba(0, 0, 0, 0)"&&focused,"styled menu keeps editor focused");
    const index=await ev(`[...document.querySelectorAll(".compressed-choice-option")].findIndex(e=>e.textContent.trim()===${JSON.stringify(option)})`);
    assert(index>=0);
    await clickElement(".compressed-choice-option",profile,index);
    await waitFor(()=>ev('!document.querySelector(".compressed-choice-menu")'),"menu closed");
  };
  const checkToolbarAlignment=async (profile,keyboard)=>{
    const metrics=await ev(`(()=>{const t=document.querySelector(".compressed-toolbar"),r=t.getBoundingClientRect(),slot=t.closest(".compressed-toolbar-slot").getBoundingClientRect(),buttons=[...t.querySelectorAll("button")].filter(b=>b.getBoundingClientRect().left>=r.left-1&&b.getBoundingClientRect().right<=r.right+1).map(b=>({rect:b.getBoundingClientRect().toJSON(),line:getComputedStyle(b).lineHeight})),d=document.querySelector(".compressed-dismiss-keyboard").getBoundingClientRect(),s=document.querySelector(".compressed-note-scroll").getBoundingClientRect(),app=document.querySelector(".app-container").getBoundingClientRect();return {r:r.toJSON(),slot:slot.toJSON(),buttons,d:d.toJSON(),s:s.toJSON(),app:app.toJSON()};})()`);
    assert(metrics.buttons.length>0);
    for(const {rect} of metrics.buttons)assert(Math.abs((rect.top+rect.bottom-metrics.r.top-metrics.r.bottom)/2)<=2&&rect.top>=metrics.r.top-1&&rect.bottom<=metrics.r.bottom+1,JSON.stringify(metrics));
    const icons=await ev(`(()=>{const t=document.querySelector(".compressed-toolbar"),r=t.getBoundingClientRect(),slot=t.closest(".compressed-toolbar-slot");const center=e=>{const b=e.getBoundingClientRect();return(b.top+b.bottom)/2;};const svg=[...t.querySelectorAll("svg")].filter(e=>{const b=e.getBoundingClientRect();return b.width>0&&b.left>=r.left-1&&b.right<=r.right+1;});const h=slot.closest(".view-header");const side=[...h?.querySelectorAll(".view-header-left svg,.view-actions svg")||[]].filter(e=>e.getBoundingClientRect().width>0);const choice=t.querySelector(".compressed-choice-label");return {center:(r.top+r.bottom)/2,icons:svg.map(e=>({y:center(e),w:e.getBoundingClientRect().width})),side:side.map(center),choice:choice?center(choice):null,strip:r.toJSON(),dismiss:slot.querySelector(".compressed-dismiss-keyboard")?.getBoundingClientRect().toJSON(),app:document.querySelector(".app-container").getBoundingClientRect().toJSON()};})()`);
    assert(icons.icons.length>0&&icons.icons.every(x=>Math.abs(x.y-icons.center)<=1.1),"actual SVG centers "+JSON.stringify(icons));
    const labelGeometry=await ev(`(()=>{const t=document.querySelector(".compressed-toolbar"),el=t.querySelector(".compressed-choice-glyph"),probe=el.querySelector(".compressed-choice-baseline"),icon=el.closest("button").querySelector("svg").getBoundingClientRect(),r=el.getBoundingClientRect(),b=t.getBoundingClientRect(),cs=getComputedStyle(el),ctx=document.createElement("canvas").getContext("2d");ctx.font=cs.font;const m=ctx.measureText(el.textContent);const ink=probe.getBoundingClientRect().top-(m.actualBoundingBoxAscent-m.actualBoundingBoxDescent)/2;return {ink,iconCenter:(icon.top+icon.bottom)/2,offset:ink-(b.top+b.bottom)/2,font:cs.font,ascent:m.actualBoundingBoxAscent,descent:m.actualBoundingBoxDescent,label:el.textContent,shift:el.dataset.glyphOffset};})()`);
    assert(Math.abs(labelGeometry.ink-labelGeometry.iconCenter)<=1&&Math.abs(labelGeometry.offset)<=1.5,"actual glyph center "+JSON.stringify(labelGeometry));
    if(profile.phone&&!keyboard)assert(icons.side.every(y=>Math.abs(y-icons.center)<=1.1),"native and custom glyph centers "+JSON.stringify(icons));
    if(keyboard){
      assert(icons.icons.every(i=>i.w<=21),"compact keyboard icons");
      assert(Math.abs(icons.strip.left-icons.app.left)<=1&&Math.abs(icons.dismiss.right-icons.app.right)<=1,"keyboard edges aligned");
      assert(icons.app.bottom-icons.dismiss.bottom>=11,"keyboard shadow clearance");
      assert(Math.abs(icons.choice-icons.center)<=1.1,"dropdown label centered");
    }
    if(keyboard){
      assert(Math.abs((metrics.d.top+metrics.d.bottom-metrics.r.top-metrics.r.bottom)/2)<=2);
      assert(Math.abs(metrics.slot.bottom-metrics.app.bottom)<=2);
      assert(Math.abs(metrics.s.bottom-metrics.slot.top)<=2);
    }else if(profile.phone){
      assert(Math.abs(metrics.s.bottom-metrics.app.bottom)<=2,"no empty keyboard gap: "+JSON.stringify(metrics));
    }
  };
  const updateSettings = async patch => ev(`(()=>{const p=app.plugins.plugins["compressed-obsidian"];const settings=p.editorSettings;return p.updateSettings({...settings,...${JSON.stringify(patch)},format:{...settings.format,...(${JSON.stringify(patch)}.format||{})}})})()`);
  const checkSettings = async () => {
    await ev('(()=>{app.setting.open();app.setting.openTabById("compressed-obsidian");})()');
    await waitFor(() => ev('app.setting.activeTab?.id==="compressed-obsidian" && !!app.setting.tabContentContainer.querySelector(".setting-item.mod-navigable")'), "plugin settings tab");
    await ev('app.setting.tabContentContainer.querySelector(".setting-item.mod-navigable").click()');
    await waitFor(() => ev('app.setting.tabContentContainer.textContent.includes("Advanced formatting options (JSON)")'), "formatting settings page");
    assert(!/prettier/i.test(await ev('app.setting.tabContentContainer.textContent')), "settings must not expose the formatting engine name");
    assert(await ev(`(()=>{const selects=[...app.setting.tabContentContainer.querySelectorAll("select")];return selects.some(s=>[...s.options].map(o=>o.value).join(",")==="header,keyboard")})()`), "both mobile toolbar choices exposed");
    await ev('(()=>{app.setting.close();})()');
  };
  const assertMode = async (mode, sourceMode, rich) => {
    await ev(`(()=>{const leaf=app.workspace.activeLeaf,state=leaf.getViewState();return leaf.setViewState({...state,state:{...state.state,mode:${JSON.stringify(mode)},source:${sourceMode}}})})()`);
    await waitFor(() => ev(`(()=>{const l=app.workspace.activeLeaf,s=l.getViewState().state;return s.mode===${JSON.stringify(mode)}&&(${mode === "source" ? "s.source===" + sourceMode : "true"})&&!!l.containerEl.querySelector(".compressed-editor-active")===${rich}&&(${mode === "preview" ? '!!l.containerEl.querySelector(".markdown-reading-view")' : 'true'})})()`), "note mode " + mode + "/" + sourceMode);
  };
  const scrollMetrics = () => ev(`(()=>{const s=document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll"),p=s.querySelector(".compressed-note-page"),h=s.closest(".compressed-editor-host"),r=s.getBoundingClientRect();return {height:s.clientHeight,scrollHeight:s.scrollHeight,scrollTop:s.scrollTop,pageHeight:p.getBoundingClientRect().height,hostHeight:h.clientHeight,bottom:r.bottom,overscroll:getComputedStyle(s).overscrollBehaviorY}})()`);
  const checkShort = async () => {
    await waitFor(async () => { const m=await scrollMetrics();return m.height>0&&m.scrollHeight-m.height<=1; }, "short note must not have blank vertical scroll");
    await ev('document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll").scrollTop=99999');
    const m=await scrollMetrics();
    assert(m.scrollTop<=1 && m.overscroll==="none", JSON.stringify(m));
  };
  const checkScrolling = async (profile, original) => {
    await open("Short.md"); await checkShort();
    if(profile.phone){
      await ev('document.documentElement.style.setProperty("--keyboard-height","300px")');
      await waitFor(async()=> (await scrollMetrics()).bottom<=profile.height-299, "keyboard viewport inset");
      await checkShort();
      await ev('document.documentElement.style.removeProperty("--keyboard-height")');
      await checkShort();
    }
    await open("Long "+profile.name+".md");
    await waitFor(async()=>{const m=await scrollMetrics();return m.scrollHeight-m.height>100;}, "long note must be scrollable");
    if(profile.phone){
      const edge=await ev(`(()=>{const s=document.querySelector(".compressed-note-scroll"),p=document.querySelector(".compressed-note-page"),h=document.querySelector(".compressed-editor-host"),header=document.querySelector(".compressed-view-header"),nav=document.querySelector(".mobile-navbar");return {s:s.getBoundingClientRect().toJSON(),host:h.getBoundingClientRect().toJSON(),header:header.getBoundingClientRect().toJSON(),nav:nav?.getBoundingClientRect().toJSON(),top:parseFloat(getComputedStyle(p).paddingTop),bottom:parseFloat(getComputedStyle(p).paddingBottom)};})()`);
      assert(Math.abs(edge.s.top-edge.host.top)<=1&&Math.abs(edge.s.bottom-edge.host.bottom)<=1,"edge-to-edge scrolling: "+JSON.stringify(edge));
      assert(edge.s.top<edge.header.top&&edge.top>=edge.header.bottom-edge.s.top,"content starts below floating header");
      if(edge.nav?.height)assert(edge.s.bottom>edge.nav.bottom&&edge.bottom>=edge.s.bottom-edge.nav.top,"content end clears floating bottom navigation");
      await ev('document.querySelector(".compressed-note-scroll").scrollTop=300');
      assert(await ev(`(()=>{const s=document.querySelector(".compressed-note-scroll"),h=document.querySelector(".compressed-view-header").getBoundingClientRect();return [...s.querySelectorAll(".compressed-note-content p")].some(p=>{const r=p.getBoundingClientRect();return r.top<h.bottom&&r.bottom>h.top;});})()`),"document passes beneath floating header");
    }
    await ev('document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll").scrollTop=99999');
    const long=await scrollMetrics();
    assert(long.scrollTop>100&&Math.abs(long.scrollHeight-long.height-long.scrollTop)<=2,JSON.stringify(long));
    assert(await ev(`(()=>{const s=document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll"),p=[...s.querySelectorAll(".compressed-note-content p")].at(-1),r=p.getBoundingClientRect(),b=s.getBoundingClientRect();return p.textContent.includes("Last scroll marker")&&r.bottom<=b.bottom+1&&r.top>=b.top})()`),"last paragraph visible at end");
    const bottom = async () => {
      const m = await scrollMetrics();
      return m.scrollHeight - m.height - m.scrollTop <= 1;
    };
    assert(await select("Paragraph 3", true));
    await send("Input.insertText", {text:" middle"});
    await waitFor(async()=> (await value()).includes("Paragraph 3 middle"), "edit above the end");
    assert.equal(await bottom(), false, "editing earlier paragraphs should not jump to the end");
    if(profile.mobile){
      await updateSettings({mobileToolbarPosition:"keyboard"});
      await ev('document.documentElement.style.setProperty("--keyboard-height","300px")');
      await waitFor(async()=> (await scrollMetrics()).bottom<=profile.height-299,"typing viewport with keyboard");
    }
    assert(await select("Last scroll marker", true));
    await ev('document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll").scrollBy(0,-140)');
    await send("Input.insertText", {text:" edited"});
    await waitFor(async()=> (await value()).includes("Last scroll marker edited")&&await bottom(),"typing the final line reaches the scroll boundary");
    await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
    await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
    await send("Input.insertText",{text:"Continued after end"});
    await waitFor(async()=> (await value()).trimEnd().endsWith("Continued after end")&&await bottom(),"typing below the old end follows the new bottom");
    if(profile.mobile){
      await ev('document.documentElement.style.removeProperty("--keyboard-height")');
      await updateSettings({mobileToolbarPosition:"header"});
    }
    await open("Short.md"); await checkShort(); await open(original);
  };
  const sharePrepared = async () => {
    await ev(`(()=>{window.__cwShared=null;Object.defineProperty(navigator,"canShare",{configurable:true,value:data=>!!data.files?.length});Object.defineProperty(navigator,"share",{configurable:true,value:async data=>{window.__cwShared=await Promise.all(data.files.map(async f=>({name:f.name,type:f.type,bytes:Array.from(new Uint8Array(await f.arrayBuffer()))})));}});})()`);
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-export-panel button")].some(b=>b.textContent==="Share files")'),"share action");
    await ev('[...document.querySelectorAll(".cw-export-panel button")].find(b=>b.textContent==="Share files").click()');
    const result=await waitFor(()=>ev("window.__cwShared"),"captured share file");
    await waitFor(()=>ev('!document.querySelector(".cw-export-panel")'),"export page closed");
    await ev('delete navigator.share;delete navigator.canShare;delete window.__cwShared');
    return result.map(f=>({...f,bytes:Buffer.from(f.bytes)}));
  };
  const prepareExport = async (format) => {
    // Install the test-only Web Share receiver before preparation so capability
    // detection sees it. The native OS share sheet is not emulated.
    await ev(`(()=>{window.__cwShared=null;Object.defineProperty(navigator,"canShare",{configurable:true,value:data=>!!data.files?.length});Object.defineProperty(navigator,"share",{configurable:true,value:async data=>{window.__cwShared=await Promise.all(data.files.map(async f=>({name:f.name,type:f.type,bytes:Array.from(new Uint8Array(await f.arrayBuffer()))})));}});})()`);
    await command("export-note");
    await waitFor(() => ev('!!document.querySelector(".cw-export-panel select")'), "export page");
    assert.equal(await ev('!!document.querySelector(".modal-container .cw-export-panel")'),await ev('!app.isMobile'),"desktop export uses native modal; mobile uses drawer");
    await ev(`(()=>{const panel=document.querySelector(".cw-export-panel");const select=panel.querySelector("select");select.value=${JSON.stringify(format)};select.dispatchEvent(new Event("change",{bubbles:true}));[...panel.querySelectorAll("button")].find(b=>b.textContent==="Prepare export").click();})()`);
    await waitFor(()=>ev('!!document.querySelector(".cw-export-files")'),"prepared "+format,30000);
    return sharePrepared();
  };
  const exported=new Map();
  const exportFile = async (name, format) => {
    const [file]=await prepareExport(format);
    assert(file&&file.bytes.length>0);
    let bytes=file.bytes;
    assert.equal(file.name,name+"."+(format==="md"?"zip":format));
    assert(!(await readdir(vault)).includes("Exports"),"export must not create a vault folder");
    if(format==="md"){
      const zip=await JSZip.loadAsync(bytes,{checkCRC32:true});
      const md=await zip.file(name+".md").async("string");
      assert(md.includes("Heading")&&md.includes("attachments/"));
      const asset=Object.keys(zip.files).find(n=>n.startsWith("attachments/")&&n.endsWith(".png"));
      assert(Buffer.from(await zip.file(asset).async("uint8array")).equals(image));
      return;
    }
    if (["docx", "epub", "zip"].includes(format)) {
      const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
      if (format === "docx") {
        const xml = await zip.file("word/document.xml")?.async("string");
        const styles=await zip.file("word/styles.xml").async("string");
        assert(xml?.includes("Heading"), "Word body");
        assert(/<w:pStyle w:val="Title"\s*\/>/.test(xml),"semantic Title style");
        assert(/<w:pStyle w:val="Heading1"\s*\/>/.test(xml),"semantic Heading1 style");
        assert(styles.includes('w:styleId="Title"'),"Title style defined");
        assert(Object.keys(zip.files).some(path => path.startsWith("word/media/")), "Word embedded image");
      } else if (format === "epub") {
        assert.equal(await zip.file("mimetype")?.async("string"), "application/epub+zip");
        assert((await zip.file("OEBPS/note.xhtml")?.async("string"))?.includes("Heading"));
        assert(Object.keys(zip.files).some(path => path.startsWith("OEBPS/attachments/") && path.endsWith(".png")));
      } else {
        assert((await zip.file(name + ".md")?.async("string"))?.includes("Heading"));
        assert(zip.file(name + ".html") && zip.file(name + ".txt"));
        assert(Object.keys(zip.files).some(path => path.startsWith("attachments/") && path.endsWith(".png")));
      }
    } else if (format === "pdf") {
      assert(bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) && bytes.length > 1000);
    } else if (format === "rtf") {
      assert(bytes.toString().startsWith("{\\rtf1") && bytes.toString().includes("Heading"));
    } else {
      assert(bytes.toString().includes("Heading"));
      if (format === "html") assert(bytes.toString().includes("data:image/png;base64,"), "HTML embeds its attachments");
    }
    if(name==="Note-0")exported.set(format,bytes);
  };
  assert.equal(await ev('app.plugins.plugins["compressed-obsidian"].editorSettings.mobileToolbarPosition'), "keyboard");
  const storeExpr='app.plugins.plugins["compressed-obsidian"].workspaceController.store';
  await step("Default workspace replaces native explorer and restores it when disabled",async()=>{
    assert.equal(await ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceEnabled'),true);
    await waitFor(()=>ev('app.workspace.getLeavesOfType("compressed-workspace").length>0 && app.workspace.getLeavesOfType("file-explorer").length===0'),"default replacement");
    await updateSettings({workspaceEnabled:false});
    await waitFor(()=>ev('app.workspace.getLeavesOfType("file-explorer").length>0 && app.workspace.getLeavesOfType("compressed-workspace").length===0'),"native explorer restored");
  });
  await step("Enabling workspace creates left sidebar if native explorer absent, without duplicates",async()=>{
    await ev('app.workspace.getLeavesOfType("file-explorer").forEach(l=>l.detach())');
    await updateSettings({workspaceEnabled:true});
    await waitFor(()=>ev('app.workspace.getLeavesOfType("compressed-workspace").length===1'),"created workspace without native explorer");
    const leafInfo=await ev(`(()=>{const l=app.workspace.getLeavesOfType("compressed-workspace")[0];let item=l,left=false;while(item){if(item===app.workspace.leftSplit)left=true;item=item.parent;}window.__cwAutoLeaf=l;return {left,collapsed:app.workspace.leftSplit.collapsed};})()`);
    assert(leafInfo.left&&!leafInfo.collapsed,JSON.stringify(leafInfo));
    await ev('app.workspace.leftSplit.collapse()');
    await updateSettings({workspaceEnabled:true});
    await delay(200);
    assert(await ev('app.workspace.getLeavesOfType("compressed-workspace").length===1&&app.workspace.getLeavesOfType("compressed-workspace")[0]===window.__cwAutoLeaf&&app.workspace.leftSplit.collapsed'));
    await updateSettings({workspaceEnabled:false});
    await waitFor(()=>ev('!app.workspace.getLeavesOfType("compressed-workspace").length'),"disable auto-created workspace");
    // Restore the original host fixture for the rest of the editor tests.
    await ev('(async()=>{const l=app.workspace.getLeftLeaf(false);await l.setViewState({type:"file-explorer",active:false});})()');
  });
  if(!process.env.WORKSPACE_ONLY)await step("Chinese paragraph label ink aligns with adjacent icons",async()=>{
    const previous=await ev('localStorage.getItem("language")');
    try{
      await ev('localStorage.setItem("language","zh-cn")');
      await updateSettings({workspaceEnabled:false,mobileToolbarPosition:"header"});
      await size(profiles[0]);await open("Short.md");
      await waitFor(()=>ev('document.querySelector(".compressed-choice-glyph")?.textContent==="正文"'),"actual Chinese paragraph label");
      await checkToolbarAlignment(profiles[0],false);
      console.log("CJK glyph geometry",await ev(`(()=>{const el=document.querySelector(".compressed-choice-glyph"),probe=el.querySelector(".compressed-choice-baseline"),icon=el.closest("button").querySelector("svg").getBoundingClientRect(),cs=getComputedStyle(el),ctx=document.createElement("canvas").getContext("2d");ctx.font=cs.font;const m=ctx.measureText(el.textContent);return {label:el.textContent,ink:probe.getBoundingClientRect().top-(m.actualBoundingBoxAscent-m.actualBoundingBoxDescent)/2,icon:(icon.top+icon.bottom)/2,shift:el.dataset.glyphOffset,font:cs.font};})()`));
    }finally{
      await ev(`(()=>{const previous=${JSON.stringify(previous)};if(previous===null)localStorage.removeItem("language");else localStorage.setItem("language",previous);})()`);
      await open("Note-0.md");
    }
  });
  if(!process.env.WORKSPACE_ONLY)await step("Desktop hover uses unclipped tooltips and undo/redo match native navigation",async()=>{
    await updateSettings({workspaceEnabled:false,mobileToolbarPosition:"header"});
    await size(profiles[0]);await open("Short.md");await delay(250);
    const compare=await ev(`(()=>{const toolbar=document.querySelector(".compressed-toolbar"),header=toolbar.closest(".view-header"),native=header.querySelector(".view-header-nav-buttons button[aria-label='Navigate forward']"),disabled=[...toolbar.querySelectorAll("button:disabled")].filter(e=>/^(Undo|Redo)/.test(e.getAttribute("aria-label")||""));const style=e=>({opacity:getComputedStyle(e).opacity,stroke:getComputedStyle(e.querySelector("svg")).stroke,color:getComputedStyle(e.querySelector("svg")).color});return {native:style(native),disabled:disabled.map(style)};})()`);
    assert.equal(compare.disabled.length,2);for(const actual of compare.disabled)assert.deepEqual(actual,compare.native,"disabled icon styles");
    for(const label of ["Bold","Insert image","Insert attachment"]){
      const point=await ev(`(()=>{const b=[...document.querySelectorAll(".compressed-toolbar button")].find(e=>e.getAttribute("aria-label")===${JSON.stringify(label)});b.scrollIntoView({block:"nearest",inline:"nearest"});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await ev(`(()=>{window.__tipFrames=[];window.__tipObserver?.disconnect();const record=()=>{const el=document.querySelector(".compressed-toolbar-tooltip");if(!el||getComputedStyle(el).visibility!=="visible")return;const r=el.getBoundingClientRect(),cs=getComputedStyle(el);window.__tipFrames.push({x:r.x,y:r.y,w:r.width,h:r.height,font:cs.fontSize,bg:cs.backgroundColor,duplicates:[...document.querySelectorAll(".tooltip,[class*='_tooltipContent_']")].filter(x=>x.getBoundingClientRect().width>0&&getComputedStyle(x).visibility==="visible").map(x=>x.className+":"+x.textContent)});};window.__tipObserver=new MutationObserver(()=>{if(document.querySelector(".compressed-toolbar-tooltip")){record();if(window.__tipFrames.length===1){let frames=0;const tick=()=>{record();if(++frames<35)requestAnimationFrame(tick);};requestAnimationFrame(tick);}}});window.__tipObserver.observe(document.body,{childList:true,subtree:true});})()`);
      await send("Input.dispatchMouseEvent",{type:"mouseMoved",...point});
      await waitFor(()=>ev(`[...document.querySelectorAll(".compressed-toolbar-tooltip")].some(e=>e.textContent.includes(${JSON.stringify(label)})&&e.getBoundingClientRect().height>5)`),"body-level hover tooltip "+label);
      const hover=await ev(`(()=>{const tooltip=[...document.querySelectorAll(".compressed-toolbar-tooltip")].find(e=>e.textContent.includes(${JSON.stringify(label)})),r=tooltip.getBoundingClientRect();const old=[...document.querySelectorAll('.compressed-editor-host .mdxeditor-popup-container [data-radix-popper-content-wrapper]:has(>[class*="_tooltipContent_"])')];return {visible:r.top>=0&&r.bottom<=innerHeight,old:old.map(e=>getComputedStyle(e).display),tooltip:r.toJSON()};})()`);
      assert(hover.visible&&hover.old.every(d=>d==="none"),JSON.stringify(hover));
      await delay(700);
      const frames=await ev('window.__tipFrames');
      assert(frames.length>=10,"capture first tooltip paint");
      assert(frames.every(f=>f.duplicates.length===1&&["x","y","w","h","font","bg"].every(k=>f[k]===frames[0][k])),JSON.stringify(frames.filter(f=>f.duplicates.length!==1||["x","y","w","h","font","bg"].some(k=>f[k]!==frames[0][k]))));
      await ev('window.__tipObserver.disconnect()');
      await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:5,y:5});await delay(250);
    }
  });
  if(!process.env.WORKSPACE_ONLY) {
  for (const [index, profile] of profiles.entries()) {
    await dismissNotices();
    const name = "Note-" + index;
    if (index === 1) {
      await ev("app.emulateMobile(true)");
      await waitFor(() => ev(`app.isMobile===true && !!app.plugins.plugins["${id}"] && app.workspace.layoutReady && app.workspace.rootSplit?.children?.length > 0`), "Obsidian mobile workspace ready", 30000);
    }
    await updateSettings({mobileToolbarPosition:"header"});
    await size(profile);
    if (index > 1) await step(profile.name + " responsive transition", () => layout(profile));
    await open(name + ".md");
    await step(profile.name + " editor/toolbar layout and attachment", async () => {
      await layout(profile);
      assert(await ev('!!document.querySelector(".compressed-wiki-link") && !!document.querySelector(".compressed-wiki-embed")'));
      assert.equal(await value(), source);
    });
    await step(profile.name + " native reading, source and live preview modes", async () => {
      await assertMode("preview",false,false);
      await assertMode("source",true,false);
      await assertMode("source",false,true);
      await updateSettings({replaceSourceMode:true});
      await assertMode("source",true,true);
      await assertMode("preview",false,false);
      await updateSettings({replaceSourceMode:false});
      await assertMode("source",false,true);
    });
    await step(profile.name + " short/long note scroll boundaries", () => checkScrolling(profile,name+".md"));
    await step(profile.name + " settings page labels", checkSettings);
    await step(profile.name + " toolbar visibility and settings persistence", async () => {
      await updateSettings({toolbar:false});
      await waitFor(() => ev('document.querySelector(".compressed-toolbar-slot")?.hidden'), "hide toolbar");
      await updateSettings({toolbar:true});
      await layout(profile);
      const data = JSON.parse(await readFile(join(pluginDir, "data.json"), "utf8"));
      assert.equal(data.toolbar, true);
    });
    await step(profile.name + " CJK typing", async () => {
      assert(await select("Alpha", true));
      await delay(100);
      await send("Input.insertText", { text: "世界" });
      await waitFor(async () => (await value()).includes("Alpha 世界"), "CJK spacing");
    });
    await step(profile.name + " simulated IME composition", async () => {
      assert(await select("IME", true));
      await delay(100);
      await send("Input.imeSetComposition", {text:"zhong",selectionStart:5,selectionEnd:5});
      await send("Input.imeSetComposition", {text:"中",selectionStart:1,selectionEnd:1});
      await send("Input.insertText", {text:"中"});
      await waitFor(async () => (await value()).includes("IME 中"), "composition commit");
      assert(!(await value()).includes("zhong"), "no intermediate IME text in Markdown");
    });
    if (profile.phone) await step(profile.name + " keyboard-sized viewport", async () => {
      await size({...profile,height:profile.height-300});
      await layout(profile);
      await size(profile);
      await layout(profile);
    });
    await step(profile.name + " formatting toolbar click/tap", async () => {
      assert(await select("Alpha"));
      await delay(100);
      await tapToolbar("Bold", profile);
      await waitFor(async () => (await value()).includes("**Alpha**"), "bold Markdown");
    });
    await step(profile.name + " manual Markdown formatting and save", async () => {
      await command("format-markdown");
      await waitFor(async () => (await value()).includes("- Item"), "formatted list");
      await ev("app.workspace.activeLeaf.view.save()");
      const saved = await readFile(join(vault, name + ".md"), "utf8");
      assert(saved.includes("**Alpha** 世界") && saved.includes("[[Target]]") && saved.includes("![[image.png]]"));
    });
    await step(profile.name + " external file change round-trip", async () => {
      const changed = (await value()) + "\nRemote change\n";
      await ev(`app.vault.modify(app.workspace.activeLeaf.view.file,${JSON.stringify(changed)})`);
      await waitFor(() => ev('document.querySelector(".compressed-note-content")?.textContent.includes("Remote change")'), "external file update");
      assert.equal(await value(), changed);
    });
    await step(profile.name + " automatic formatting on blur", async () => {
      await updateSettings({format:{trigger:"blur",bullet:"+"}});
      assert(await select("Remote change", true));
      await delay(100);
      await send("Input.insertText", {text:"!"});
      await waitFor(async () => (await value()).includes("Remote change!"), "dirty edit");
      await ev('document.querySelector(".compressed-note-content").blur()');
      await waitFor(async () => (await value()).includes("+ Item"), "format on blur");
      await updateSettings({format:{trigger:"manual",bullet:"-"}});
    });
    await step(profile.name + " native fallback and settings-only toggle", async () => {
      assert(await ev('!app.commands.commands["compressed-obsidian:toggle-editor"] && ![...document.querySelectorAll(".compressed-toolbar button")].some(b=>b.getAttribute("aria-label")==="Use native editor")'));
      await updateSettings({enabled:false});
      await waitFor(() => ev('!document.querySelector(".workspace-leaf.mod-active .compressed-note-content") && !document.querySelector(".compressed-editor-notice:not([hidden])")'), "native toggle");
      await updateSettings({enabled:true});
      await waitFor(() => ev('!!document.querySelector(".workspace-leaf.mod-active .compressed-note-content")'), "rich toggle");
      await open("Native.md", false);
      assert.equal(await value(), "> [!NOTE]\n> Native callout\n");
      if(profile.phone) assert(await ev(`(()=>{const n=document.querySelector(".compressed-editor-notice:not([hidden])").getBoundingClientRect(),h=document.querySelector(".workspace-leaf.mod-active .view-header").getBoundingClientRect();return n.top>=h.bottom-1&&n.height>0})()`),"fallback notice below phone header");
      await open(name + ".md");
    });
    for (const format of formats) await step(profile.name + " " + format.toUpperCase() + " export", () => exportFile(name, format));
    await dismissNotices();
    if(profile.mobile) await step(profile.name+" keyboard toolbar placement and dismiss", async()=>{
      await updateSettings({mobileToolbarPosition:"keyboard"});
      await ev('document.querySelector(".compressed-note-content").blur()');
      await waitFor(()=>ev('document.querySelector(".compressed-toolbar-slot")?.hidden'),"keyboard toolbar hidden before focus");
      assert(await select("Alpha",true));
      await ev('document.documentElement.style.setProperty("--keyboard-height","300px")');
      await waitFor(()=>ev(`(()=>{const s=document.querySelector(".compressed-toolbar-keyboard"),r=s?.getBoundingClientRect(),t=s?.querySelector(".compressed-toolbar")?.getBoundingClientRect(),d=s?.querySelector(".compressed-dismiss-keyboard")?.getBoundingClientRect(),a=document.querySelector(".app-container").getBoundingClientRect();return r?.height>=44&&Math.abs(r.bottom-a.bottom)<=2&&d?.width>=44&&d.left>=t.right&&r.bottom<=innerHeight-299})()`),"keyboard toolbar above inset");
      await ev(`(()=>{const b=document.querySelector(".compressed-dismiss-keyboard");const r=b.getBoundingClientRect();window.__dismissPoint={x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      const point=await ev("window.__dismissPoint");
      await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
      await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await waitFor(()=>ev('document.querySelector(".compressed-toolbar-slot").hidden && !document.querySelector(".compressed-editor-host").classList.contains("compressed-keyboard-open")'),"dismiss keyboard");
      await ev('document.documentElement.style.removeProperty("--keyboard-height")');
      assert.equal(JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8")).mobileToolbarPosition,"keyboard");
    });
    await step(profile.name+" vault image, imported attachment and native link dialog", async()=>{
      await open("Insert-"+index+".md");
      assert(await select("Cursor",true));await delay(100);
      await tapToolbar("Insert image",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page .cw-picker-search")'),"native image modal");
      assert(await ev('document.querySelector(".cw-action-page input[type=file]").accept==="image/*"'));
      await delay(250);await actionGeometry(profile,"editor");
      assert.equal(await ev('app.workspace.activeLeaf.view.getViewType()'),"markdown");
      if(profile.mobile){
        assert(await ev('!!document.querySelector(".workspace-drawer.mod-right .cw-action-page")'));
        if(process.env.CW_CAPTURE&&profile.phone){
          await ev('document.body.classList.add("theme-dark");document.body.classList.remove("theme-light")');await delay(200);
          const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-image-"+profile.width+".png",Buffer.from(shot.data,"base64"));
        }
      }
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page .cw-picker-search")'),"vault image picker");
      await ev(`(()=>{const i=document.querySelector(".cw-action-page .cw-picker-search");i.value="image.png";i.dispatchEvent(new Event("input",{bubbles:true}))})()`);
      await waitFor(()=>ev('!![...document.querySelectorAll(".cw-action-page .cw-picker-item")].find(e=>e.textContent.includes("image.png"))'),"image suggestion");
      const imageIndex=await ev('[...document.querySelectorAll(".cw-action-page .cw-picker-item")].findIndex(e=>e.textContent.includes("image.png"))');
      assert(imageIndex>=0);await clickElement(".cw-action-page .cw-picker-item",profile,imageIndex);
      await actionClosed();
      await waitFor(async()=> (await value()).includes("Cursor![[image.png]] before text"),"vault image inserted at original cursor");
      assert(await select("End marker",true));await delay(100);
      await tapToolbar("Insert attachment",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page input[type=file]")'),"native attachment modal");
      const fileName="import-"+index+".txt";
      await ev(`(()=>{const input=document.querySelector(".cw-action-page input[type=file]"),dt=new DataTransfer();dt.items.add(new File(["test bytes"],${JSON.stringify(fileName)},{type:"text/plain"}));input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()`);
      await waitFor(async()=> {const v=await value();return /End marker!\[\[/.test(v)&&v.includes(fileName+"]]");},"imported attachment inserted at original cursor");
      const imported=await ev(`app.vault.getFiles().find(f=>f.name===${JSON.stringify(fileName)})?.path`);
      assert.equal(imported,"Attachments/"+fileName);
      assert.equal(await readFile(join(vault,imported),"utf8"),"test bytes");
      assert(await select("End marker",true));await delay(100);
      await tapToolbar("Insert image",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page input[type=file]")'),"image import modal");
      const imageName="photo-"+index+".png";
      await ev(`(()=>{const input=document.querySelector(".cw-action-page input[type=file]"),dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image.toString("base64"))}),c=>c.charCodeAt(0))],${JSON.stringify(imageName)},{type:"image/png"}));input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()`);
      await waitFor(async()=> (await value()).includes(imageName+"]]"),"imported image link");
      const savedImage=await readFile(join(vault,"Attachments",imageName));
      assert(savedImage.equals(image),"imported image bytes preserved");
      assert(await select("before text"));await delay(100);
      await tapToolbar("Insert link",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page input[type=url]")'),"native link modal");
      await ev(`(()=>{const i=document.querySelector(".cw-action-page input[type=url]");i.value="https://example.com";i.dispatchEvent(new Event("input",{bubbles:true}));[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Insert").click()})()`);
      await waitFor(async()=> (await value()).includes("[before text](https://example.com)"),"native link replaces selection");
      assert(await select("End marker",true));await delay(100);
      await tapToolbar("Insert image",profile);
      await waitFor(()=>ev('[...document.querySelectorAll(".cw-action-page button")].some(b=>b.textContent==="Enter URL")'),"network image action");
      const beforeUrl=await ev('(()=>{window.__cwOriginalAction=document.querySelector(".cw-action-page");return app.workspace.getLeavesOfType("compressed-action-drawer").length})()');
      const urlIndex=await ev('[...document.querySelectorAll(".cw-action-page button")].findIndex(b=>b.textContent==="Enter URL")');
      await clickElement(".cw-action-page button",profile,urlIndex);
      await waitFor(()=>ev('document.querySelector(".cw-url-fields input[type=url]")?.getBoundingClientRect().height>0'),"inline image URL");
      assert(await ev('window.__cwOriginalAction===document.querySelector(".cw-action-page")'));
      assert.equal(await ev('app.workspace.getLeavesOfType("compressed-action-drawer").length'),beforeUrl);
      await actionGeometry(profile,"editor");
      await clickElement(profile.mobile?".cw-action-back":".cw-desktop-action-modal .modal-header-button",profile);
      await actionClosed();
      if(profile.mobile){
        assert(await select("End marker",true));await delay(100);await tapToolbar("Insert image",profile);
        await waitFor(()=>ev('!!document.querySelector(".workspace-drawer.mod-right .cw-action-page")'),"drawer reopen");
        await ev('app.workspace.rightSplit.collapse()');await actionClosed();
      }
      await updateSettings({mobileToolbarPosition:"header"});
      await open(name+".md");
    });
    await step(profile.name+" anchored formatting menu and toolbar alignment",async()=>{
      await open("Blocks-"+index+".md");
      await focusText("Paragraph 2");
      if(profile.mobile)await ev('document.documentElement.style.setProperty("--keyboard-height","300px")');
      await checkToolbarAlignment(profile,false);
      await checkMenu(profile,"Block type","Heading 2");
      await waitFor(async()=> (await value()).includes("## Paragraph 2"),"heading selected");
      if(profile.mobile){
        await updateSettings({mobileToolbarPosition:"keyboard"});
        await focusText("Paragraph 3");
        await checkToolbarAlignment(profile,true);
        await checkMenu(profile,"Block type","Quote");
        await waitFor(async()=> (await value()).includes("> Paragraph 3"),"keyboard toolbar quote selected");
      }
    });
    await step(profile.name+" table focus and disabled toolbar touch",async()=>{
      await focusText("Table marker");
      await ev(`(()=>{const s=document.querySelector(".compressed-note-scroll");window.__scrollTrace=[s.scrollTop];s.addEventListener("scroll",()=>window.__scrollTrace.push(s.scrollTop));})()`);
      await tapToolbar("Insert Table",profile);
      await waitFor(()=>ev('!!document.activeElement.closest("table")'),"inserted table focused");
      assert(await ev(`(()=>{const a=document.activeElement.getBoundingClientRect(),s=document.querySelector(".compressed-note-scroll").getBoundingClientRect();return a.top>=s.top-1&&a.bottom<=s.bottom+1})()`),"focused cell visible");
      await send("Input.insertText",{text:"Cell text"});
      await waitFor(()=>ev('document.activeElement.textContent.includes("Cell text")'),"table input visible");
      assert(await ev('[...document.querySelectorAll(".compressed-toolbar button")].find(b=>b.getAttribute("aria-label")==="Insert Table").disabled'));
      await tapToolbar("Insert Table",profile);
      await delay(250);
      assert(await ev('!!document.activeElement.closest("table")'),"disabled table button retained focus");
      if(profile.mobile)assert(await ev('!document.querySelector(".compressed-toolbar-slot").hidden && document.querySelector(".compressed-editor-host").classList.contains("compressed-keyboard-open")'));
      const trace=await ev("window.__scrollTrace");
      console.log("Table insertion scroll trace",profile.name,JSON.stringify(trace));
      assert(!trace.some((x,i)=>i>1&&Math.abs(x-trace[i-1])>100&&Math.sign(x-trace[i-1])===-Math.sign(trace[i-1]-trace[i-2])&&Math.abs(trace[i-1]-trace[i-2])>100),"no large scroll reversal: "+JSON.stringify(trace));
      await focusText("Code marker");
      await waitFor(async()=> (await value()).includes("Cell text"),"table input saved after leaving cell");
    });
    await step(profile.name+" code block layout, language and typing",async()=>{
      await focusText("Code marker");
      await tapToolbar("Insert Code Block",profile);
      await waitFor(()=>ev('!!document.activeElement.closest(".compressed-code-body")'),"inserted code focused");
      await send("Input.insertText",{text:"echo hello"});
      await waitFor(async()=> (await value()).includes("echo hello"),"code saved");
      assert(await ev(`(()=>{const b=document.querySelector(".compressed-code-block"),h=b.querySelector(".compressed-code-header").getBoundingClientRect(),c=b.querySelector(".compressed-code-body").getBoundingClientRect(),e=b.querySelector(".cm-editor");return h.bottom<=c.top+1&&h.width<=b.clientWidth+1&&getComputedStyle(e).fontFamily===getComputedStyle(b.querySelector(".cm-content")).fontFamily})()`),"non-overlapping code toolbar and monospaced body");
      await clickElement(".compressed-code-header .compressed-choice",profile);
      await waitFor(()=>ev('!!document.querySelector(".compressed-choice-menu")'),"code language menu");
      const lang=await ev('[...document.querySelectorAll(".compressed-choice-option")].findIndex(e=>e.textContent.trim()==="Shell")');
      assert(lang>=0);await clickElement(".compressed-choice-option",profile,lang);
      await waitFor(async()=> (await value()).includes("```bash"),"language saved");
      await waitFor(()=>ev('!!document.activeElement.closest(".compressed-code-body")'),"code focus after language change").catch(async error=>{console.log("Code focus diagnostics",await ev('JSON.stringify({active:document.activeElement?.outerHTML.slice(0,300),keyboard:document.documentElement.style.getPropertyValue("--keyboard-height"),blocks:[...document.querySelectorAll(".compressed-code-block")].map(e=>e.innerText.slice(0,200)),selection:document.getSelection()?.anchorNode?.parentElement?.outerHTML.slice(0,200)})'));throw error;});
      await send("Input.insertText",{text:" focus retained"});
      await waitFor(async()=>(await value()).includes("focus retained"),"typing after changing language");
      // Repeated actual touch selection (not HTMLElement.click) catches
      // delayed compatibility events and focus loss after portal teardown.
      if(profile.mobile){
        // A short fixture keeps the header in the keyboard-resized viewport.
        const repeatName="Code-repeat-"+index+".md";
        await ev(`app.vault.create(${JSON.stringify(repeatName)},${JSON.stringify("```bash\necho repeat\n```\n")}).then(()=>true)`);
        await open(repeatName);
        await waitFor(()=>ev('!!document.querySelector(".compressed-code-body .cm-content")'),"repeated code editor");
        await clickElement(".compressed-code-body .cm-content",profile);
        for(const [label,marker] of [["JavaScript","again-one"],["Python","again-two"],["Shell","again-three"]]){
          await clickElement(".compressed-code-header .compressed-choice",profile);
          await waitFor(()=>ev('!!document.querySelector(".compressed-choice-menu")'),"repeated language menu");
          const option=await ev('[...document.querySelectorAll(".compressed-choice-option")].findIndex(e=>e.textContent.trim()==='+JSON.stringify(label)+')');
          assert(option>=0);await clickElement(".compressed-choice-option",profile,option);
          await delay(400);
          assert(await ev('!!document.activeElement.closest(".compressed-code-body")'),"focus lost after native touch event for "+label);
          await send("Input.insertText",{text:" "+marker});
          await waitFor(async()=>(await value()).includes(marker),"typing after repeated language change "+label);
        }
      }
      if(profile.mobile)await ev('document.documentElement.style.removeProperty("--keyboard-height")');
    });
    await step(profile.name+" link preview uses stable native theme and accessible actions",async()=>{
      await open("Link tooltip.md");
      await waitFor(()=>ev('!!document.querySelector(".compressed-note-content a")'),"link visible");
      await clickElement(".compressed-note-content a",profile);
      await waitFor(()=>ev('!!document.querySelector("[data-testid=link-dialog-preview]")'),"link preview");
      await delay(150);
      const preview=await ev(`(()=>{const a=document.querySelector("[data-testid=link-dialog-preview]"),p=a.parentElement,r=p.getBoundingClientRect(),cs=getComputedStyle(p),theme=document.createElement("div");theme.style.cssText="background:var(--background-primary);border-radius:var(--radius-m);font-size:var(--font-ui-small)";document.body.append(theme);const native=getComputedStyle(theme),result={rect:r.toJSON(),bg:cs.backgroundColor,native:native.backgroundColor,font:cs.fontSize,nativeFont:native.fontSize,radius:cs.borderRadius,nativeRadius:native.borderRadius,buttons:[...p.querySelectorAll("button")].map(b=>({label:b.getAttribute("aria-label"),width:b.getBoundingClientRect().width,shadow:getComputedStyle(b).boxShadow})),visible:r.width>0&&r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1};theme.remove();return result})()`);
      assert(preview.visible&&preview.bg===preview.native&&preview.font===preview.nativeFont&&preview.radius===preview.nativeRadius,JSON.stringify(preview));
      assert(preview.buttons.length>=2&&preview.buttons.every(b=>b.label&&b.width>=(profile.mobile?39:27)&&b.shadow==="none"),JSON.stringify(preview));
      await clickElement('[aria-label="Edit link URL"]',profile);
      await waitFor(()=>ev('!!document.querySelector("[class*=_linkDialogEditForm_]")'),"link edit form");
      await ev('document.querySelector(".compressed-note-content").blur()');
      await open("Short.md");
    });
    await step(profile.name+" image properties and enlarged preview round trip",async()=>{
      await open("Pictures-"+index+".md");
      await waitFor(()=>ev('document.querySelectorAll(".compressed-image-edit").length===2 && document.querySelectorAll(".compressed-note-content img").length===2'),"both image variants");
      const editImage=async(i,remark)=>{
        await clickElement(".compressed-image-edit",profile,i);
        await waitFor(()=>ev('!!document.querySelector(".compressed-image-properties")'),"image properties modal");
        await ev(`(()=>{const root=document.querySelector(".compressed-image-properties"),inputs=[...root.querySelectorAll("input")];const values=["120","70",${JSON.stringify(remark)}];inputs.forEach((e,i)=>{e.value=values[i];e.dispatchEvent(new Event("input",{bubbles:true}))});[...root.querySelectorAll("button")].find(b=>b.textContent==="Apply").click();})()`);
        await waitFor(async()=> (await value()).includes(remark+"|120x70"),"image attributes saved");
      };
      await editImage(0,"Wiki remark");await editImage(1,"Markdown remark");
      assert(await ev(`(()=>{const images=[...document.querySelectorAll(".compressed-note-content img")];return images.every(img=>{const r=img.getBoundingClientRect();return Math.abs(r.width-120)<=2&&Math.abs(r.height-70)<=2;})})()`),"rendered dimensions 120x70");
      await clickElement(".compressed-note-content img",profile,0);
      await waitFor(()=>ev('!!document.querySelector(".compressed-image-viewer-modal") && document.querySelector(".compressed-image-viewer-scale")?.textContent==="100%"'),"image viewer fit");
      await clickElement('.compressed-image-viewer-controls button[aria-label="Zoom in"]',profile);
      await waitFor(()=>ev('parseInt(document.querySelector(".compressed-image-viewer-scale")?.textContent)>100'),"zoom in touch");
      if(profile.mobile){
        await clickElement('.compressed-image-viewer-controls button[aria-label="Fit image"]',profile);
        await waitFor(()=>ev('document.querySelector(".compressed-image-viewer-scale").textContent==="100%"'),"reset zoom");
        const stage=await ev('document.querySelector(".compressed-image-viewer-stage").getBoundingClientRect().toJSON()');
        assert(stage.width>160&&stage.height>100,JSON.stringify(stage));
        const x=stage.left+stage.width/2,y=stage.top+stage.height/2;
        await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:x-25,y,id:1},{x:x+25,y,id:2}]});
        await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:x-65,y,id:1},{x:x+65,y,id:2}]});
        await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        await waitFor(()=>ev('parseInt(document.querySelector(".compressed-image-viewer-scale").textContent)>150'),"two-finger image zoom");
      }
      await clickElement('.compressed-image-viewer-controls button[aria-label="Close preview"]',profile);
      await waitFor(()=>ev('!document.querySelector(".compressed-image-viewer-modal")'),"viewer closed");
      await clickElement('.compressed-image-controls button[aria-label="Enlarge image"]',profile);
      await waitFor(()=>ev('!!document.querySelector(".compressed-image-viewer-modal")'),"Markdown image viewer");
      await clickElement('.compressed-image-viewer-controls button[aria-label="Close preview"]',profile);
      await waitFor(()=>ev('!document.querySelector(".compressed-image-viewer-modal")'),"viewer closed");
      await ev("app.workspace.activeLeaf.view.save()");
      const saved=await readFile(join(vault,"Pictures-"+index+".md"),"utf8");
      assert(saved.includes("![[image.png|Wiki remark|120x70]]")&&saved.includes("Markdown remark|120x70")&&!saved.includes("<img"),saved);
      await assertMode("preview",false,false);
      await waitFor(()=>ev('document.querySelectorAll(".markdown-preview-view img").length>=2 && [...document.querySelectorAll(".markdown-preview-view img")].every(i=>i.getAttribute("width")==="120"&&i.getAttribute("height")==="70")'),"native image attributes preserved");
      await assertMode("source",false,true);
    });
    await step(profile.name+" image resize handles, move and automatic names",async()=>{
      await updateSettings({autoImageNameFromRemark:true});
      await open("Gesture-"+index+".md");
      const wiki=".compressed-wiki-image",normal='[data-editor-block-type="image"]';
      const root=".compressed-note-content";
      const getPoint=async selector=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error("missing "+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
      const pick=async selector=>{
        await ev(`document.querySelector(${JSON.stringify(selector+" img")}).scrollIntoView({block:"center"})`);
        await delay(150);const p=await getPoint(selector+" img");
        if(profile.mobile){
          await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[p]});
          await delay(570);await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }else await send("Input.dispatchMouseEvent",{type:"mouseMoved",...p});
        await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(selector+" .compressed-image-resize-overlay:not([hidden])")})`),"selected image has visible resize handles");
        assert(await ev('!document.querySelector(".compressed-image-viewer-modal")'),"selection must not open image viewer");
      };
      const drag=async(a,b,hold=false,modifiers=0)=>{
        if(profile.mobile){
          await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[a]});
          if(hold)await delay(570);
          for(let i=1;i<=5;i++)await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:a.x+(b.x-a.x)*i/5,y:a.y+(b.y-a.y)*i/5}]});
          await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }else{
          await send("Input.dispatchMouseEvent",{type:"mouseMoved",...a});
          await send("Input.dispatchMouseEvent",{type:"mousePressed",...a,button:"left",buttons:1,clickCount:1,modifiers});
          for(let i=1;i<=5;i++)await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:a.x+(b.x-a.x)*i/5,y:a.y+(b.y-a.y)*i/5,button:"left",buttons:1,modifiers});
          await send("Input.dispatchMouseEvent",{type:"mouseReleased",...b,button:"left",buttons:0,clickCount:1,modifiers});
        }
      };
      await waitFor(()=>ev('document.querySelectorAll(".compressed-image-resize-overlay").length===2'),"gesture overlays installed");
      for(const selector of [wiki,normal]){
        await pick(selector);
        const handle=selector+' .compressed-image-resize-handle[data-corner="se"]';
        const p=await getPoint(handle);
        await drag(p,{x:p.x+28,y:p.y+28});
        await waitFor(()=>ev(`Math.abs(document.querySelector(${JSON.stringify(selector+" img")}).getBoundingClientRect().width-108)<=2`),"locked image width");
        const dims=await ev(`(()=>{const r=document.querySelector(${JSON.stringify(selector+" img")}).getBoundingClientRect();return [r.width,r.height]})()`);
        assert(Math.abs(dims[0]-dims[1])<=2,JSON.stringify(dims));
        await waitFor(async()=>(await value()).includes(selector===wiki?"|108]]":"Original|108"),"locked width saved in Markdown");
        // New image DOM may have been produced by MarkdownRenderer.
        await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(selector+" .compressed-image-resize-overlay:not([hidden])")})`),"handles retained after resize");
        await clickElement(selector+" .compressed-image-ratio-toggle",profile);
        assert(await ev(`document.querySelector(${JSON.stringify(selector+" .compressed-image-ratio-toggle")}).getAttribute("aria-pressed")==="false"`));
        const q=await getPoint(handle);
        await drag(q,{x:q.x+24,y:q.y+9});
        await waitFor(async()=>(await value()).includes(selector===wiki?"|132x117]]":"Original|132x117"),"free dimensions saved");
        const next=await ev(`(()=>{const r=document.querySelector(${JSON.stringify(selector+" img")}).getBoundingClientRect();return [r.width,r.height]})()`);
        assert(Math.abs(next[0]-132)<=2&&Math.abs(next[1]-117)<=2,JSON.stringify(next));
      }
      const editRemark=async(selector,remark)=>{
        await clickElement(selector+" .compressed-image-edit",profile);
        await waitFor(()=>ev('!!document.querySelector(".compressed-image-properties")'),"image properties");
        await ev(`(()=>{const panel=document.querySelector(".compressed-image-properties"),input=[...panel.querySelectorAll("input")].at(-1);input.value=${JSON.stringify(remark)};input.dispatchEvent(new Event("input",{bubbles:true}));[...panel.querySelectorAll("button")].find(b=>b.textContent==="Apply").click();})()`);
        await waitFor(async()=>(await value()).includes(remark),"remark saved");
      };
      const resourceName=()=>ev(`app.plugins.plugins["compressed-obsidian"].workspaceController.store.resourceAt("Gesture-"+${index}+".png")?.title`);
      await editRemark(wiki,"Gesture name "+index);
      await waitFor(async()=>await resourceName()==="Gesture name "+index,"image display name follows remark");
      assert(await ev(`!!app.vault.getFileByPath("Gesture-"+${index}+".png")`),"physical path unchanged");
      await updateSettings({autoImageNameFromRemark:false});
      await editRemark(normal,"Independent remark "+index);
      await delay(250);assert.equal(await resourceName(),"Gesture name "+index,"disabled auto naming");
      await updateSettings({autoImageNameFromRemark:true});
      const before=await value(),target=async marker=>ev(`(()=>{const e=[...document.querySelectorAll(".compressed-note-content p")].find(x=>x.textContent===${JSON.stringify(marker)});e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(e);const text=range.getBoundingClientRect();return {x:text.right-2,y:text.y+text.height/2};})()`);
      // Moving one existing node to a different text location preserves the
      // other embed and source bytes instead of reimporting the dragged image.
      const destination=await target("After marker"),from=await getPoint(wiki+" img");
      await drag(from,destination,true);
      const moved=await waitFor(async()=>{const v=await value();return v.indexOf("![[Gesture-"+index+".png")>v.indexOf("After mark")&&v;},"wiki image moved after marker");
      assert.equal(moved.split("![[Gesture-"+index+".png").length-1,1,moved);
      assert.equal(moved.split("](Gesture-"+index+".png)").length-1,1,moved);
      await waitFor(()=>ev('document.querySelectorAll(".compressed-note-content img").length===2'),"no duplicate image nodes");
      const first=await target("Before marker"),sourcePoint=await getPoint(normal+" img");
      await drag(sourcePoint,first,true);
      const movedNormal=await waitFor(async()=>{const v=await value();return v.indexOf("](Gesture-"+index+".png)")<v.indexOf("Middle marker")&&v;},"Markdown image moved to first paragraph");
      assert.equal(movedNormal.split("](Gesture-"+index+".png)").length-1,1,movedNormal);
      assert.equal(movedNormal.split("![[Gesture-"+index+".png").length-1,1,movedNormal);
      assert(!movedNormal.includes("data:image")&&movedNormal.includes("Independent remark "+index+"|132x117"),movedNormal);
      await ev("app.workspace.activeLeaf.view.save()");
      assert.equal((await readFile(join(vault,"Gesture-"+index+".png"))).compare(image),0);
      if(process.env.CW_CAPTURE){const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-image-gesture-"+index+".png",Buffer.from(shot.data,"base64"));}
    });
    await step(profile.name+" native attachment previews",async()=>{
      await open("Preview-"+index+".md");
      await waitFor(()=>ev(`(()=>{const root=document.querySelector(".compressed-note-content");return !!root.querySelector("video[controls][playsinline]")&&!!root.querySelector("audio[controls]")&&!!root.querySelector(".pdf-embed")&&!!root.querySelector(".markdown-embed-content")&&!!root.querySelector(".compressed-canvas-overview svg rect")&&!!root.querySelector(".bases-embed")&&!!root.querySelector(".file-embed.mod-generic");})()`),"all registered embed renderers",30000);
      await waitFor(()=>ev(`(()=>{const root=document.querySelector(".compressed-note-content"),v=root.querySelector("video"),a=root.querySelector("audio");return v.readyState>=1&&a.readyState>=1&&v.videoWidth===160&&a.duration>0})()`),"media metadata decoded",30000);
      await ev(`(()=>{const p=document.querySelector(".compressed-note-content .pdf-embed"),s=document.querySelector(".compressed-note-scroll");s.scrollTop+=p.getBoundingClientRect().top-s.getBoundingClientRect().top;})()`);
      await waitFor(()=>ev(`(()=>{const p=document.querySelector(".compressed-note-content .pdf-embed"),c=p?.querySelector("canvas"),r=c?.getBoundingClientRect();if(!c||!r||r.width<10||r.height<10||!c.width||!c.height)return false;const ctx=c.getContext("2d");if(!ctx)return false;const pixels=ctx.getImageData(0,0,c.width,c.height).data;let dark=0,light=0;for(let i=0;i<pixels.length;i+=4){if(pixels[i+3]===255){if(pixels[i]<80&&pixels[i+1]<80&&pixels[i+2]<80)dark++;if(pixels[i]>220&&pixels[i+1]>220&&pixels[i+2]>220)light++;}}return dark>10&&light>10;})()`),"actual PDF page pixels rendered",30000);
      assert(await ev('document.querySelectorAll(".compressed-attachment-footer button").length>=7'));
      assert((await value()).includes("![Audio](preview.wav)"));
    });
    await updateSettings({mobileToolbarPosition:"header"});
    await open(name+".md");
  }
  await size(profiles[1]);
  await step("Phone to tablet responsive transition", () => layout(profiles[1]));
  }

  // The resource workspace is tested with the real host and disposable vault.
  const workspaceCall=code=>ev(`(async()=>{const store=${storeExpr};await store.ready;${code}})()`);
  const showWorkspace=async()=>{
    await ev('app.plugins.plugins["compressed-obsidian"].workspaceController.open()');
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-workspace")].some(e=>e.getBoundingClientRect().width>100)'),"workspace revealed").catch(async error=>{console.log("Workspace reveal diagnostics",await ev('JSON.stringify({leaves:app.workspace.getLeavesOfType("compressed-workspace").map(l=>({deferred:l.isDeferred,view:l.view.constructor.name,html:l.containerEl.innerHTML.slice(0,500)})),panels:[...document.querySelectorAll(".cw-workspace")].map(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height})),active:app.workspace.activeLeaf?.view.getViewType()})'));throw error;});
    await delay(350);
  };
  const navTo=async(id)=>{
    await showWorkspace();
    await ev(`(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon")?.click();})()`);
    await waitFor(()=>ev(`!![...document.querySelectorAll(".cw-collection-row")].find(e=>e.dataset.collectionId===${JSON.stringify(id)})`),"collection row available");
    const hasHome=await workspaceCall(`return !!store.collections.get(${JSON.stringify(id)})?.home;`);
    if(hasHome){
      await ev(`[...document.querySelectorAll(".cw-collection-row")].find(e=>e.dataset.collectionId===${JSON.stringify(id)}).dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))`);
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Browse folder contents")'),"browse folder menu");
      await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Browse folder contents").closest(".menu-item").click()');
    }else await ev(`[...document.querySelectorAll(".cw-collection-row")].find(e=>e.dataset.collectionId===${JSON.stringify(id)}).querySelector(".cw-collection-open").click()`);
    await waitFor(()=>workspaceCall(`return store.scope==="collection:"+${JSON.stringify(id)};`),"collection navigated");
  };
  let workspaceProfile=profiles[0];
  const pickMenu=async(label,profile=workspaceProfile,real=false)=>{
    await waitFor(()=>ev(`[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent===${JSON.stringify(label)}&&!e.closest(".menu-item").classList.contains("is-label"))`),"native menu choice "+label);
    if(real){
      await ev(`(()=>{document.querySelectorAll("[data-cw-test-menu-choice]").forEach(e=>e.removeAttribute("data-cw-test-menu-choice"));const el=[...document.querySelectorAll(".menu-item-title")].reverse().find(e=>e.textContent===${JSON.stringify(label)}&&!e.closest(".menu-item").classList.contains("is-label"));el.closest(".menu-item").setAttribute("data-cw-test-menu-choice","true");})()`);
      await clickElement('[data-cw-test-menu-choice="true"]',profile);
    }else await ev(`[...document.querySelectorAll(".menu-item-title")].reverse().find(e=>e.textContent===${JSON.stringify(label)}&&!e.closest(".menu-item").classList.contains("is-label")).closest(".menu-item").click()`);
  };
  const headerAction=async(id,pane="list",profile=workspaceProfile,real=true)=>{
    const selector=`.cw-${pane}-pane .cw-pane-heading button[data-cw-action-id="${id}"]`;
    const external=await ev(`!!document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().width`);
    const press=async sel=>real?clickElement(sel,profile):ev(`document.querySelector(${JSON.stringify(sel)}).click()`);
    if(external){await press(selector);return;}
    await press(`.cw-pane-heading [data-cw-header-more="${pane}"]`);
    const item=`.menu .menu-item-title [data-cw-action-id="${id}"]`;
    await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(item)})`),"overflow action "+id);
    if(real){
      await ev(`(()=>{document.querySelectorAll("[data-cw-overflow-test]").forEach(e=>e.removeAttribute("data-cw-overflow-test"));document.querySelector(${JSON.stringify(item)}).closest(".menu-item").setAttribute("data-cw-overflow-test","true")})()`);
      await clickElement('[data-cw-overflow-test="true"]',profile);
    }else await ev(`document.querySelector(${JSON.stringify(item)}).closest(".menu-item").click()`);
  };
  const openViewMenu=async(real=false)=>{
    await waitFor(()=>ev('!document.querySelector(".cw-view-menu-marker")'),"previous view menu dismissed");
    await headerAction("view","list",workspaceProfile,real);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Display mode")'),"native view menu");
  };
  const changeSelect=async(label,value)=>{
    const names={"Display mode":{tree:"Tree",list:"Compact list",summary:"Summary list",cards:"Cards",gallery:"Gallery",table:"Table",board:"Board",timeline:"Timeline",canvas:"Canvas"},"Sort resources":{name:"Name",manual:"Manual ordering",modified:"Modified",created:"Created",type:"Resource type"},"Group resources":{none:"No grouping",type:"Type",date:"Date",status:"Status",tag:"Tag",folder:"Folder",property:"Property"},"Filter type":{all:"All types",note:"Notes",image:"Images",video:"Videos",audio:"Audio",pdf:"PDF",other:"Other files"}};
    const attr={"Display mode":"mode","Sort resources":"sort","Group resources":"group","Filter type":"kind"}[label];
    await openViewMenu();await pickMenu(names[label][value]);
    await waitFor(()=>ev(`document.querySelector(".cw-list-pane").dataset[${JSON.stringify(attr)}]===${JSON.stringify(value)}`),"menu "+label);
  };
  await updateSettings({workspaceEnabled:true});
  await waitFor(()=>ev('app.workspace.getLeavesOfType("compressed-workspace").length>0'),"workspace restored");
  await step("Workspace settings expose and persist calendar and responsive threshold",async()=>{
    await ev('(()=>{app.setting.open();app.setting.openTabById("compressed-obsidian");})()');
    await waitFor(()=>ev('[...app.setting.tabContentContainer.querySelectorAll(".setting-item.mod-navigable")].some(e=>e.textContent.includes("Resource workspace"))'),"workspace settings entry");
    await ev('[...app.setting.tabContentContainer.querySelectorAll(".setting-item.mod-navigable")].find(e=>e.textContent.includes("Resource workspace")).click()');
    await waitFor(()=>ev('app.setting.tabContentContainer.textContent.includes("Two-column minimum width")'),"workspace width field");
    assert(await ev('app.setting.tabContentContainer.textContent.includes("Calendar position")'));
    const tagSetting='[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent==="Drag tags onto notes")';
    assert(await ev(tagSetting+'?.querySelector(".checkbox-container").classList.contains("is-enabled")'),"tag dragging enabled by default");
    await ev(tagSetting+'.querySelector(".checkbox-container").click()');
    await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceTagDragEnabled===false'),"tag drag disabled");
    await waitFor(async()=>JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8")).workspaceTagDragEnabled===false,"tag drag preference persisted");
    await ev(tagSetting+'.querySelector(".checkbox-container").click()');
    await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceTagDragEnabled===true'),"tag drag restored");
    for(const [name,key,initial] of [["Hide empty unreferenced attachments","workspaceHideEmptyUnreferenced",true],["Hide empty shortcuts","workspaceHideEmptyShortcuts",false]]){
      const control='[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent==='+JSON.stringify(name)+').querySelector(".checkbox-container")';
      assert.equal(await ev(control+'.classList.contains("is-enabled")'),initial,name+" default");
      await ev(control+'.click()');
      await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings['+JSON.stringify(key)+']==='+!initial),name+" changed");
      await waitFor(async()=>JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8"))[key]===!initial,name+" saved");
      await ev(control+'.click()');
      await waitFor(async()=>JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8"))[key]===initial,name+" restored");
    }
    const setWidth=async value=>ev(`(()=>{const field=[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent==="Two-column minimum width").querySelector("input");field.value=${JSON.stringify(String(value))};field.dispatchEvent(new Event("change",{bubbles:true}));return field.value;})()`);
    const setCal=async value=>ev(`(()=>{const field=[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent==="Calendar position").querySelector("select");field.value=${JSON.stringify(value)};field.dispatchEvent(new Event("change",{bubbles:true}));})()`);
    assert.equal(await setWidth(100), "570");
    await setWidth(690);await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceTwoColumnWidth===690'),"width saved");
    await setCal("top");await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceCalendarPosition==="top"'),"calendar saved");
    await waitFor(async()=>{const raw=JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8"));return raw.workspaceTwoColumnWidth===690&&raw.workspaceCalendarPosition==="top";},"settings saved to disk");
    await setWidth(570);await setCal("bottom");await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceTwoColumnWidth===570&&app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceCalendarPosition==="bottom"'),"default preferences restored");
    assert(await ev('app.setting.tabContentContainer.textContent.includes("Navigation toolbar")&&app.setting.tabContentContainer.textContent.includes("Resource list toolbar")'),"toolbar settings groups");
    const calendarToggle='[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent==="Calendar").querySelector(".checkbox-container")';
    await ev(calendarToggle+'.click()');
    await waitFor(()=>ev('!app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceToolbar.nav.includes("calendar")'),"calendar unpinned in settings");
    await waitFor(async()=>!(JSON.parse(await readFile(join(pluginDir,"data.json"),"utf8"))).workspaceToolbar.nav.includes("calendar"),"toolbar settings persisted");
    await ev(calendarToggle+'.click()');
    await waitFor(()=>ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceToolbar.nav.includes("calendar")'),"calendar pin restored");
    await ev('app.setting.close()');
  });
  const fixtures=[];
  for(const [i,profile] of profiles.entries()){
    if(i===0){
      await ev("app.emulateMobile(false)");
      await waitFor(()=>ev('!app.isMobile&&app.workspace.layoutReady&&!!app.plugins.plugins["compressed-obsidian"]'),"return desktop",30000);
    }else if(i===1){
      await ev("app.emulateMobile(true)");
      await waitFor(()=>ev('app.isMobile&&app.workspace.layoutReady&&!!app.plugins.plugins["compressed-obsidian"]'),"return mobile",30000);
    }
    await size(profile);workspaceProfile=profile;
    await updateSettings({workspaceEnabled:true,mobileToolbarPosition:"header"});
    const fixture=await workspaceCall(`
      const library=store.createCollection("Library "+${i},"folder");
      const project=store.createCollection("Training "+${i},"project");
      const sub=store.createCollection("Exam "+${i},"project",project.id);
      const note=await store.createNote("Flight manual "+${i},"collection:"+library.id,"Attachment marker\\n\\nSecond marker\\n");
      const other=await store.createNote("Planning "+${i},"collection:"+project.id,"Planning body\\n");
      const id=store.resourceFor(note).id,otherId=store.resourceFor(other).id;
      store.addMembers(project.id,[id]);store.addMembers(sub.id,[id]);
      store.setHome(project.id,id);store.updateCollection(project.id,{related:[library.id]});
      await store.setProperty(note,"status","Ready");await store.setProperty(other,"status","Draft");
      const dynamic=store.createCollection("Ready "+${i},"query");
      store.updateCollection(dynamic.id,{query:{text:"Flight manual "+${i},kind:"note",tag:"",property:"status",value:"Ready"}});
      await store.flush();
      return {library:library.id,project:project.id,sub:sub.id,dynamic:dynamic.id,note:note.path,other:other.path,id,otherId};
    `);
    fixtures.push(fixture);
    await step(profile.name+" configurable toolbar, exclusive overflow and native input styles",async()=>{
      const preferences=await ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceToolbar');
      const ids=async(pane)=>ev(`[...document.querySelectorAll(".cw-${pane}-pane .cw-pane-heading>[data-cw-action-id]")].filter(e=>e.getBoundingClientRect().width>0).map(e=>e.dataset.cwActionId)`);
      const checkPartition=async(pane,expected)=>{
        const external=await ids(pane);
        const selector=`.cw-pane-heading [data-cw-header-more="${pane}"]`;
        const more=await ev(`!!document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().width`);
        let overflow=[];
        if(more){
          await clickElement(selector,profile);await delay(profile.phone?850:200);
          overflow=await ev('[...document.querySelectorAll(".menu .menu-item-title [data-cw-action-id]")].map(e=>e.dataset.cwActionId)');
          assert.equal(new Set(overflow).size,overflow.length);
          await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
          await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
          await waitFor(()=>ev('!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"overflow closed");
          await showWorkspace();
        }
        assert.equal(new Set([...external,...overflow]).size,external.length+overflow.length,"no duplicated commands");
        assert.deepEqual([...external,...overflow].sort(),[...expected].sort(),"every available command is reachable");
      };
      await navTo(fixture.project);
      await clickElement(".cw-project-heading",profile);
      const styles=await ev(`(()=>{const e=document.querySelector(".cw-project-add input"),b=document.querySelector(".cw-project-add button"),p=e.parentElement;const control=document.createElement("input"),button=document.createElement("button");control.type="text";button.className="mod-cta cw-native-action";button.disabled=true;button.textContent="Add";p.append(control,button);const keys=["fontFamily","fontSize","borderTopStyle","borderTopWidth","borderTopColor","borderTopLeftRadius","backgroundColor","boxShadow","color"];const read=e=>Object.fromEntries(keys.map(k=>[k,getComputedStyle(e)[k]]));const result={input:read(e),nativeInput:read(control),button:read(b),nativeButton:read(button)};control.remove();button.remove();return result;})()`);
      assert.deepEqual(styles.input,styles.nativeInput,"project text input uses host style");
      assert.deepEqual(styles.button,styles.nativeButton,"project action uses host style");
      await clickElement(".cw-project-heading",profile);
      await updateSettings({workspaceToolbar:{nav:[],list:[]}});
      await waitFor(async()=>!(await ids("list")).length,"all list commands moved into overflow");
      const wide=await ev('document.querySelector(".cw-workspace").classList.contains("cw-wide")');
      const expected=wide?["view","select","add","organization","previous","next"]:["layout","view","select","add","organization"];
      await checkPartition("list",expected);
      await headerAction("view","list",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-view-menu-marker")&&!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"overflow opens view menu after parent closes");
      const duplicates=await ev('[...document.querySelectorAll(".menu-item-title")].filter(e=>["Select resources","Previous location","Next location"].includes(e.textContent)).length');
      assert.equal(duplicates,0,"filter menu no longer duplicates toolbar commands");
      await pickMenu("Summary list",profile,true);
      await waitFor(()=>ev('document.querySelector(".cw-list-pane").dataset.mode==="summary"'),"view action in overflow works");
      await waitFor(()=>ev('!document.querySelector(".cw-view-menu-marker")'),"view menu dismissed");
      await headerAction("select","list",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-batch-bar")&&!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"selection in overflow works");
      await headerAction("select","list",profile);
      await waitFor(()=>ev('!document.querySelector(".cw-batch-bar")&&!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"selection toggles off");
      await headerAction("organization","list",profile);
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Icon and color")'),"organization in overflow works");
      assert.equal(await ev('[...document.querySelectorAll(".menu-item-title")].filter(e=>e.textContent==="View preferences"||e.textContent==="New subfolder or subproject").length'),0,"no duplicate folder header actions");
      await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await waitFor(()=>ev('![...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Icon and color")'),"organization menu closed");
      await showWorkspace();
      if(!wide)await ev('document.querySelector(".cw-list-heading .cw-icon").click()');
      await delay(300);
      await checkPartition("nav",["layout","reorder","calendar","newOrganization","collapse","hidden","migration"]);
      const navAlign=await ev('(()=>{const h=document.querySelector(".cw-nav-heading"),b=h.firstElementChild,r=b.getBoundingClientRect(),s=document.querySelector(".cw-shortcuts-heading .cw-tree-chevron")?.getBoundingClientRect();return {first:b.dataset.cwActionId,title:!!h.querySelector("strong"),center:s?Math.abs(r.left+r.width/2-s.left-s.width/2):null}})()');
      assert.equal(navAlign.first,"layout");assert.equal(navAlign.title,false);if(navAlign.center!==null)assert(navAlign.center<=2,JSON.stringify(navAlign));
      await headerAction("calendar","nav",profile);await waitFor(()=>ev('!!document.querySelector(".cw-calendar-wrap.is-open")&&!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"calendar in overflow");
      await headerAction("calendar","nav",profile);await waitFor(()=>ev('!document.querySelector(".cw-calendar-wrap.is-open")&&!document.querySelector(".menu .menu-item-title [data-cw-action-id]")'),"calendar closed");
      await updateSettings({workspaceToolbar:preferences});
      await delay(300);await checkPartition("nav",["layout","reorder","calendar","newOrganization","collapse","hidden","migration"]);
      await navTo(fixture.project);await delay(220);await checkPartition("list",expected);
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(fixture.project)},{mode:"list"});return true;`);
    });
    await step(profile.name+" compact native menus, measured summaries, title icons, layout and archive",async()=>{
      const f=await workspaceCall(`
        const project=store.createCollection("Layout probe "+${i},"project");
        const other=store.createCollection("Layout related "+${i},"folder");
        const n=await store.createNote("Long title that occupies two lines in a narrow panel "+${i},"collection:"+project.id,"Summary text repeated for enough lines to expose wrapping. ".repeat(40)+"\\n");
        const n2=await store.createNote("Next note "+${i},"collection:"+project.id,"Second summary. ".repeat(30)+"\\n");
        const a=store.resourceFor(n),b=store.resourceFor(n2);
        store.addMembers(other.id,[a.id]);store.setHome(project.id,b.id);store.updateCollection(project.id,{icon:"star",related:[other.id]});
        await store.addTag(a.id,"cwlayout/long-tag");await store.addTag(a.id,"cwlayout/another-long-tag");
        store.setView("collection:"+project.id,{mode:"summary",titleLines:2,previewLines:2,showImages:true,showDate:true,showTags:true});await store.flush();
        return {project:project.id,other:other.id,id:a.id,otherId:b.id,path:n.path,home:n2.path};
      `);
      await navTo(f.project);await delay(250);
      const icon=await ev('document.querySelector(".cw-list-title-icon svg")?.getAttribute("class")');
      assert(icon?.includes("star"),"custom organization icon "+icon);
      const related=await ev('document.querySelector(".cw-related button")?.innerHTML');assert(related?.includes("folder"),"related folder icon "+related);
      await openViewMenu(true);await delay(850);
      const menu=await ev(`(()=>{const t=[...document.querySelectorAll(".menu-item-title")].find(x=>x.textContent==="Summary list"),m=t.closest(".menu"),r=m.getBoundingClientRect(),item=t.closest(".menu-item");return {className:m.className,rect:r.toJSON(),item:item.outerHTML.slice(0,2500),headings:[...m.querySelectorAll(".menu-item-title")].map(e=>e.textContent),font:getComputedStyle(t).fontFamily};})()`);
      assert(menu.rect.width>50&&menu.rect.height>80&&menu.rect.left>=-1&&menu.rect.right<=profile.width+1&&menu.rect.top>=-1&&menu.rect.bottom<=profile.height+1,JSON.stringify(menu));
      for(const label of ["Display mode","Sort by","Group by","Filter by type","Manual ordering","View preferences"])assert(menu.headings.includes(label),label);
      assert(menu.item.includes("check"),"selected menu item uses native checkmark "+menu.item);
      if(process.env.CW_CAPTURE&&profile.phone){const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-menu-"+profile.width+".png",Buffer.from(shot.data,"base64"));}
      await pickMenu("Summary list",profile,true);
      const geometry=async()=>ev(`(()=>{const e=document.querySelector('.cw-resource[data-resource-id="${f.id}"]'),p=e.closest(".cw-virtual-unit"),b=e.querySelector(".cw-resource-open"),text=e.querySelector(".cw-resource-text"),r=p.getBoundingClientRect(),br=b.getBoundingClientRect(),tr=text.getBoundingClientRect();const parts=[...text.children].map(x=>({className:x.className,r:x.getBoundingClientRect().toJSON(),line:parseFloat(getComputedStyle(x).lineHeight),text:x.textContent}));return {row:r.toJSON(),button:br.toJSON(),text:tr.toJSON(),parts};})()`);
      const checkRows=async(lines)=>{
        const fits=g=>g.parts.every(x=>x.r.top>=g.button.top-1&&x.r.bottom<=g.button.bottom+1&&x.r.bottom<=g.text.bottom+1)&&g.button.top>=g.row.top-1&&g.button.bottom<=g.row.bottom+1;
        // Wait for both the font reflow and its ResizeObserver row allocation.
        // The line box can grow a frame before the virtual row is resized.
        await waitFor(async()=>{const g=await geometry();const s=g.parts.find(x=>x.className==="cw-summary");return s&&s.text.includes("Summary text")&&s.r.height>=s.line*lines-1&&fits(g);},"summary fits all configured lines").catch(async err=>{console.log("Summary geometry",await geometry());throw err;});
        const g=await geometry();
        assert(fits(g),"no vertical clipping "+JSON.stringify(g));
        return g;
      };
      await checkRows(2);
      // Increase the theme font sizes and summary line count. ResizeObserver
      // must invalidate virtual row allocation without unmounting the panel.
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(f.project)},{previewLines:5});return true;`);
      await ev('(()=>{const e=document.querySelector(".cw-workspace");e.style.setProperty("--font-ui-small","19px");e.style.setProperty("--font-ui-smaller","17px");})()');
      await checkRows(5);
      const context=await ev(`(()=>{const el=document.querySelector(".cw-list-context"),rows=[...el.children].filter(e=>e.getBoundingClientRect().height>0),gaps=rows.slice(1).map((e,i)=>e.getBoundingClientRect().top-rows[i].getBoundingClientRect().bottom),h=el.querySelector(".cw-project-heading"),title=h.children[1],status=h.querySelector(".cw-project-status");return {gaps,expected:parseFloat(getComputedStyle(el).rowGap),titleEnd:title.getBoundingClientRect().right,statusStart:status.getBoundingClientRect().left,overflow:getComputedStyle(title).textOverflow};})()`);
      assert(context.gaps.every(g=>Math.abs(g-context.expected)<1),"uniform context gaps "+JSON.stringify(context));
      assert(context.titleEnd<=context.statusStart+1&&context.overflow==="ellipsis","project header text cannot overlap "+JSON.stringify(context));
      await waitFor(()=>ev('!document.querySelector(".cw-view-menu-marker")'),"view menu fully dismissed");

      if(process.env.CW_CAPTURE&&profile.phone){await ev('document.body.classList.add("theme-dark");document.body.classList.remove("theme-light")');const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-summary-"+profile.width+".png",Buffer.from(shot.data,"base64"));}
      await ev('(()=>{const e=document.querySelector(".cw-workspace");e.style.removeProperty("--font-ui-small");e.style.removeProperty("--font-ui-smaller");})()');
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(f.project)},{previewLines:2,titleLines:1});return true;`);
      await changeSelect("Display mode","cards");await checkRows(2);
      await changeSelect("Display mode","list");
      const chooseLayout=async(mode,title)=>{
        const selector=await ev('document.querySelector(".cw-workspace").classList.contains("cw-wide")?".cw-nav-pane .cw-layout-toggle":document.querySelector(".cw-workspace").classList.contains("cw-show-list")?".cw-list-pane .cw-layout-toggle":".cw-nav-pane .cw-layout-toggle"');
        await headerAction("layout",selector.includes("cw-nav-pane")?"nav":"list",profile,true);await pickMenu(title,profile,true);
        await waitFor(()=>ev(`document.querySelector(".cw-workspace").dataset.layoutMode===${JSON.stringify(mode)}&&app.workspace.getLeavesOfType("compressed-workspace")[0].view.getState().layout===${JSON.stringify(mode)}`),"layout persisted "+mode);
      };
      await chooseLayout("double","Two columns");
      assert(await ev('document.querySelector(".cw-workspace").classList.contains("cw-wide")&&document.querySelector(".cw-list-pane").clientWidth>100&&document.querySelector(".cw-nav-pane").clientWidth>100'));
      const headers=await ev(`[...document.querySelectorAll(".cw-pane-heading")].map(h=>({width:h.clientWidth,scroll:h.scrollWidth,children:[...h.children].filter(e=>e.getBoundingClientRect().width>0).map(e=>({r:e.getBoundingClientRect().toJSON(),label:e.getAttribute("aria-label")}))}))`);
      assert(headers.every(h=>h.scroll<=h.width+2),"forced two-column header overflow "+JSON.stringify(headers));
      await chooseLayout("single","Single column");assert(await ev('!document.querySelector(".cw-workspace").classList.contains("cw-wide")'));
      await chooseLayout("auto","Automatic layout");await navTo(f.project);
      // Native text input styling, not just a native-looking placeholder.
      await clickElement(".cw-project-heading",profile);await delay(280);
      const inputStyle=await ev(`(()=>{const actual=document.querySelector(".cw-project-add input"),native=document.createElement("input");native.type="text";document.body.append(native);const style=e=>{const cs=getComputedStyle(e);return [cs.backgroundColor,cs.borderTopWidth,cs.borderTopColor,cs.borderRadius,cs.fontFamily,cs.boxShadow,cs.height]};const result={actual:style(actual),native:style(native),type:actual.getAttribute("type"),rect:actual.getBoundingClientRect().toJSON(),button:actual.nextElementSibling.getBoundingClientRect().toJSON()};native.remove();return result;})()`);
      assert.equal(inputStyle.type,"text");assert.deepEqual(inputStyle.actual,inputStyle.native,"native task input");assert(inputStyle.rect.width>20&&inputStyle.rect.right<=inputStyle.button.left+1);
      await clickElement(".cw-project-heading",profile);
      await delay(250);
      const row='.cw-resource[data-resource-id="'+f.id+'"]';
      await contextElement(row,profile);
      assert(await ev('[...document.querySelectorAll(".cw-workspace-menu .menu-item-title")].find(e=>e.textContent==="Move actual file to trash")?.closest(".menu-item").classList.contains("is-warning")'),"delete action uses native warning color");
      await pickMenu("Archive note",profile,true);
      await waitFor(()=>workspaceCall(`return store.resources.get(${JSON.stringify(f.id)}).archived&&!store.entries("all").some(r=>r.id===${JSON.stringify(f.id)})&&!store.baseResources("collection:"+${JSON.stringify(f.other)}).some(r=>r.id===${JSON.stringify(f.id)})&&store.fileFor(${JSON.stringify(f.id)})?.path===${JSON.stringify(f.path)}&&store.collections.get(${JSON.stringify(f.other)}).members.includes(${JSON.stringify(f.id)});`),"note archive non-destructive");
      await ev('(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon").click();})()');
      await delay(220);await clickElement('[data-nav-id="archived"]',profile);
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(row)})`),"archived note is discoverable");
      await contextElement(row,profile);
      await pickMenu("Restore from archive",profile,true);
      await waitFor(()=>workspaceCall(`return !store.resources.get(${JSON.stringify(f.id)}).archived&&store.baseResources("collection:"+${JSON.stringify(f.other)}).some(r=>r.id===${JSON.stringify(f.id)});`),"restore note");
      // Archive a plain folder (not just projects) from its actual context menu.
      await ev('(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon").click();})()');await delay(220);
      const folderRow='.cw-collection-row[data-collection-id="'+f.other+'"]';
      await contextElement(folderRow,profile);
      await pickMenu("Archive organization",profile,true);
      await waitFor(()=>workspaceCall(`return store.isArchived(${JSON.stringify(f.other)})&&store.scope==="archived";`),"plain folder archived");
      await waitFor(()=>ev('!!document.querySelector(".cw-archive-organizations .cw-archived-row")'),"archived organization listed");
      await ev(`[...document.querySelectorAll(".cw-archived-row")].find(e=>e.textContent==="Layout related "+${i}).setAttribute("data-archive-context","true")`);
      await contextElement('[data-archive-context="true"]',profile);
      await pickMenu("Restore organization",profile,true);
      await waitFor(()=>workspaceCall(`return !store.isArchived(${JSON.stringify(f.other)});`),"plain folder restored");
      await workspaceCall("await store.flush();return true;");
      const disk=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
      assert.equal(disk.resources.find(r=>r.id===f.id).archived,false);
      assert(disk.collections.find(c=>c.id===f.other).members.includes(f.id));
      // Exercise the actual Markdown view's native more-options menu.
      await open(f.path);await delay(300);
      const more=await ev(`(()=>{const leaf=app.workspace.activeLeaf.containerEl;const a=[...leaf.querySelectorAll(".view-actions .clickable-icon,.view-actions .view-action")];const el=a.find(e=>/more options|more actions/i.test(e.getAttribute("aria-label")||e.getAttribute("title")||""))||a.find(e=>e.querySelector("svg.lucide-ellipsis,svg.lucide-more-horizontal"));if(!el)return {actions:a.map(e=>e.outerHTML.slice(0,300))};el.setAttribute("data-cw-test-native-more","true");return {found:true};})()`);
      assert(more.found,"native note more options "+JSON.stringify(more));
      await clickElement('[data-cw-test-native-more="true"]',profile);
      await pickMenu("Archive note",profile,false);
      await waitFor(()=>workspaceCall(`return store.resources.get(${JSON.stringify(f.id)}).archived;`),"note archived from native more menu");
      await delay(350);
      await clickElement('[data-cw-test-native-more="true"]',profile);
      await pickMenu("Restore from archive",profile,false);
      await waitFor(()=>workspaceCall(`return !store.resources.get(${JSON.stringify(f.id)}).archived;`),"note restored from native more menu");
      await workspaceCall("await store.flush();return true;");

    });
    await step(profile.name+" auto-open homepage and manually reorder folders, tags and content",async()=>{
      const testData=await workspaceCall(`
        const f=store.createCollection("Order test "+${i},"folder");
        const a=store.createCollection("A","folder",f.id),b=store.createCollection("B","folder",f.id),c=store.createCollection("C","folder",f.id);
        const na=await store.createNote("A sort "+${i},"collection:"+f.id,"A"),nb=await store.createNote("B sort "+${i},"collection:"+f.id,"B"),nc=await store.createNote("C sort "+${i},"collection:"+f.id,"C");
        const ids=[na,nb,nc].map(file=>store.resourceFor(file).id);
        for(const tag of ["cworder"+${i}+"/a","cworder"+${i}+"/b","cworder"+${i}+"/c","cwother"+${i}+"/a"])await store.addTag(ids[0],tag);
        store.setHome(f.id,ids[0]);await store.flush();return {folder:f.id,folders:[a.id,b.id,c.id],ids,home:na.path,other:nb.path};`);
      await showWorkspace();
      const showNav=async()=>{await showWorkspace();await ev('(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon")?.click()})()');await delay(250);};
      await showNav();
      const folderSelector='.cw-collection-row[data-collection-id="'+testData.folder+'"] .cw-collection-open';
      await clickElement(folderSelector,profile);
      await waitFor(()=>ev(`app.workspace.getActiveFile()?.path===${JSON.stringify(testData.home)}`),"folder opens its homepage");
      await delay(450);await showWorkspace();
      await waitFor(()=>ev('!!document.querySelector(".cw-list-pane .cw-resource")'),"folder contents available after opening homepage");
      await navTo(testData.folder);
      await changeSelect("Sort resources","manual");
      const point=async(selector,fraction=.5)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error("missing "+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height*${fraction}};})()`);
      const drag=async(from,to)=>{
        await ev(`document.querySelector(${JSON.stringify(from)}).scrollIntoView({block:"nearest"})`);await delay(250);
        const start=await point(from),end=await point(to,.2);
        assert(await ev(`!!document.elementFromPoint(${start.x},${start.y})?.closest(".cw-reorder-handle")`),"handle visible "+from);
        if(profile.mobile){
          await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[start]});
          for(let k=1;k<=6;k++){await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:start.x+(end.x-start.x)*k/6,y:start.y+(end.y-start.y)*k/6}]});await delay(25);}
          await waitFor(()=>ev('!!document.querySelector(".cw-drop-before")'),"touch drop marker");
          await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }else{
          await send("Input.dispatchMouseEvent",{type:"mouseMoved",...start});
          await send("Input.dispatchMouseEvent",{type:"mousePressed",...start,button:"left",buttons:1,clickCount:1});
          for(let k=1;k<=6;k++){await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:start.x+(end.x-start.x)*k/6,y:start.y+(end.y-start.y)*k/6,buttons:1});await delay(25);}
          await waitFor(()=>ev('!!document.querySelector(".cw-drop-before")'),"mouse drop marker");
          await send("Input.dispatchMouseEvent",{type:"mouseReleased",...end,button:"left",buttons:0,clickCount:1});
        }
        await delay(250);
      };
      const row=id=>'[data-cw-reorder-id="'+id+'"]';
      const contentRows=()=>workspaceCall(`return store.entries("collection:"+${JSON.stringify(testData.folder)}).map(r=>r.id)`);
      await drag(row(testData.ids[2])+" .cw-reorder-handle",row(testData.ids[0]));
      assert.deepEqual(await contentRows(),[testData.ids[2],testData.ids[0],testData.ids[1]],"manual file order");
      await changeSelect("Sort resources","name");await changeSelect("Sort resources","manual");
      assert.deepEqual(await contentRows(),[testData.ids[2],testData.ids[0],testData.ids[1]],"manual order retained");
      await showNav();await headerAction("reorder","nav",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-nav-reorder-toggle[aria-pressed=true]")'),"navigation reorder mode");
      await ev(`document.querySelector(${JSON.stringify(row(testData.folders[2]))}).scrollIntoView({block:"center"})`);await delay(250);
      await drag(row(testData.folders[2])+" .cw-reorder-handle",row(testData.folders[0]));
      const siblings=()=>ev(`[...document.querySelectorAll(".cw-collection-row")].map(e=>e.dataset.collectionId).filter(id=>${JSON.stringify(testData.folders)}.includes(id))`);
      assert.deepEqual(await siblings(),[testData.folders[2],testData.folders[0],testData.folders[1]],"folder siblings reordered");
      const ta="tag:#cworder"+i+"/a",tc="tag:#cworder"+i+"/c";
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(row(tc))})`),"nested tags in reorder mode");
      await ev(`document.querySelector(${JSON.stringify(row(tc))}).scrollIntoView({block:"center"})`);await delay(250);
      await drag(row(tc)+" .cw-reorder-handle",row(ta));
      const tags=await ev(`[...document.querySelectorAll(".cw-nav-row[data-nav-id]")].map(e=>e.dataset.navId).filter(id=>id.startsWith("tag:#cworder"+${i}+"/"))`);
      assert.deepEqual(tags,[tc,ta,"tag:#cworder"+i+"/b"],"nested tag order");
      await clickElement('button[aria-label="Finish navigation reordering"]',profile);
      await workspaceCall('await store.flush();return true;');
      const saved=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
      assert.deepEqual(saved.collections.find(c=>c.id===testData.folder).view.order.filter(id=>testData.ids.includes(id)),[testData.ids[2],testData.ids[0],testData.ids[1]]);
      const savedNav=saved.scopes.find(c=>c.id==="all").view.navOrder;
      assert.deepEqual(savedNav.filter(id=>testData.folders.includes(id)),[testData.folders[2],testData.folders[0],testData.folders[1]]);
      assert.deepEqual(savedNav.filter(id=>id.startsWith("tag:#cworder"+i+"/")),[tc,ta,"tag:#cworder"+i+"/b"]);
      // Restore navigation state for the original broad regression suite.
      await workspaceCall(`store.setView("all",{navSections:[]});return true;`);
    });
    if(i===0)await step("Desktop tag dragging, recent history, count spacing and native divider geometry",async()=>{
      await navTo(fixture.project);
      const plugin='app.plugins.plugins["compressed-obsidian"]';
      assert(await ev(plugin+'.editorSettings.workspaceTagDragEnabled'));
      await updateSettings({workspaceTwoColumnWidth:360});
      // Widen the actual native left sidebar, rather than faking the
      // workspace's responsive width.
      await ev('app.workspace.leftSplit.setSize(700)');
      await waitFor(()=>ev('document.querySelector(".cw-workspace").classList.contains("cw-wide")'),"wide left workspace").catch(async e=>{console.log(await ev('({split:app.workspace.leftSplit.constructor.name,width:document.querySelector(".cw-workspace").clientWidth})'));throw e;});
      await workspaceCall(`await store.addTag(${JSON.stringify(fixture.id)},"cwdrag/nested");await store.addTag(${JSON.stringify(fixture.id)},"cwdisabled");await store.setProperty(store.fileFor(${JSON.stringify(fixture.otherId)}),"preserved","original");store.setView("collection:"+${JSON.stringify(fixture.project)},{mode:"list",kind:"all",filter:""});await store.flush();return true;`);
      await ev('(()=>{const section=document.querySelector(".cw-section[data-section=tags]");if(section.getAttribute("aria-expanded")!=="true")section.click();})()');
      const tag='[data-nav-id="tag:#cwdrag/nested"]',rootTag='[data-nav-id="tag:#cwdrag"]',target='.cw-resource[data-resource-id="'+fixture.otherId+'"]';
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(tag)})&&!!document.querySelector(${JSON.stringify(target)})`),"tag and target visible");
      await delay(230);
      assert.equal(await ev('document.querySelectorAll(".cw-resource .cw-item-menu").length'),0,"desktop resource rows have no ellipsis");
      assert(await ev('!document.querySelector(".cw-list-tools")&&!!document.querySelector(".cw-view-menu-button,.cw-list-pane .cw-header-more")'),"one compact menu button");
      const r=await ev(`document.querySelector(${JSON.stringify(target)}).getBoundingClientRect().toJSON()`);
      await send("Input.dispatchMouseEvent",{type:"mousePressed",button:"right",buttons:2,x:r.x+r.width/2,y:r.y+r.height/2,clickCount:1});
      await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"right",buttons:0,x:r.x+r.width/2,y:r.y+r.height/2,clickCount:1});
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Rename display name")'),"desktop resource right-click menu");
      await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      const labels=await ev(`[...document.querySelectorAll(${JSON.stringify(rootTag+","+tag)})].map(e=>({label:e.querySelector(".cw-nav-label").textContent,draggable:e.draggable}))`);
      assert.deepEqual(labels,[{label:"cwdrag",draggable:true},{label:"nested",draggable:true}]);
      const data=await dragBetween(tag,target);
      assert(data.items.some(item=>item.mimeType==="application/x-compressed-tag"&&item.data==="#cwdrag/nested"),JSON.stringify(data));
      await waitFor(()=>workspaceCall(`return store.resources.get(${JSON.stringify(fixture.otherId)}).tags.includes("#cwdrag/nested");`),"tag drag writes real note");
      const file=await workspaceCall(`return store.fileFor(${JSON.stringify(fixture.otherId)}).path;`);
      const md=await readFile(join(vault,file),"utf8");
      assert(md.includes("cwdrag/nested")&&md.includes("preserved: original")&&md.includes("Planning body"));
      // Repeat drop with a real DataTransfer and verify no duplicate tag.
      const drop=async(source,destination,mime="application/x-compressed-tag")=>ev(`(()=>{const dt=new DataTransfer(),s=document.querySelector(${JSON.stringify(source)}),t=document.querySelector(${JSON.stringify(destination)});s.dispatchEvent(new DragEvent("dragstart",{dataTransfer:dt,bubbles:true,cancelable:true}));const value=dt.getData(${JSON.stringify(mime)});const over=new DragEvent("dragover",{dataTransfer:dt,bubbles:true,cancelable:true});t.dispatchEvent(over);t.dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true}));return {value,accepted:over.defaultPrevented};})()`);
      assert((await drop(tag,target)).accepted);
      await delay(350);assert.equal((await readFile(join(vault,file),"utf8")).split("cwdrag/nested").length-1,1);
      await updateSettings({workspaceTagDragEnabled:false});
      const disabled='[data-nav-id="tag:#cwdisabled"]';
      await waitFor(()=>ev(`document.querySelector(${JSON.stringify(disabled)}).draggable===false`),"disabled source");
      assert.deepEqual(await drop(disabled,target),{value:"",accepted:false});
      const rejected=await ev(`(()=>{const dt=new DataTransfer();dt.setData("application/x-compressed-tag","#cwdisabled");const t=document.querySelector(${JSON.stringify(target)}),e=new DragEvent("dragover",{dataTransfer:dt,bubbles:true,cancelable:true});t.dispatchEvent(e);t.dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true}));return e.defaultPrevented;})()`);
      assert.equal(rejected,false,"drop rejected even when drag started before disabling");
      await delay(150);assert(!(await readFile(join(vault,file),"utf8")).includes("cwdisabled"));
      // Existing note -> tag path must still work while the new toggle is off.
      await ev(`(()=>{const dt=new DataTransfer();dt.setData("application/x-compressed-resource",${JSON.stringify(fixture.otherId)});document.querySelector(${JSON.stringify(disabled)}).dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true}));})()`);
      await waitFor(()=>workspaceCall(`return store.resources.get(${JSON.stringify(fixture.otherId)}).tags.includes("#cwdisabled");`),"reverse tag drop preserved");
      await updateSettings({workspaceTagDragEnabled:true});
      // A non-Markdown resource refuses a tag drop.
      const mediaId=await workspaceCall('const r=store.resourceAt("image.png");store.addMembers('+JSON.stringify(fixture.project)+',[r.id]);return r.id;');
      const media='.cw-resource[data-resource-id="'+mediaId+'"]';
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(media)})`),"image resource");
      assert.equal((await drop(tag,media)).accepted,false);
      await workspaceCall(`store.removeMember(${JSON.stringify(fixture.project)},${JSON.stringify(mediaId)});await store.flush();return true;`);
      // Actual native divider tokens and an independent visual 1px line,
      // including custom theme token override and keyboard resizing.
      const metrics=()=>ev(`(()=>{const e=document.querySelector(".cw-resize-nav"),cs=getComputedStyle(e),after=getComputedStyle(e,"::after"),native=document.querySelector(".workspace-leaf-resize-handle"),n=getComputedStyle(native);return {width:e.getBoundingClientRect().width,expected:parseFloat(n.getPropertyValue("--divider-width")),hover:parseFloat(after.width),expectedHover:parseFloat(n.getPropertyValue("--divider-width-hover")),color:cs.backgroundColor,nativeColor:n.getPropertyValue("--divider-color"),hit:e.querySelector(".cw-resize-nav-hit").getBoundingClientRect().width,navBorder:getComputedStyle(document.querySelector(".cw-nav-pane")).borderRightWidth};})()`);
      const line=await metrics();assert.equal(line.width,line.expected);assert.equal(line.hover,line.expectedHover);assert(line.hit>=8);assert.equal(line.navBorder,"0px");
      await ev('document.querySelector(".cw-workspace").style.setProperty("--divider-width","2px")');
      assert.equal((await metrics()).width,2);
      await ev('document.querySelector(".cw-workspace").style.removeProperty("--divider-width")');
      const spacing=await ev(`(()=>{const r=document.querySelector('.cw-collection-row[data-collection-id="'+${JSON.stringify(fixture.project)}+'"]'),count=r.querySelector(".cw-nav-count");return r.querySelector(".cw-collection-open").getBoundingClientRect().right-count.getBoundingClientRect().right;})()`);
      assert(spacing>=8&&spacing<=10,"desktop count inset "+spacing);
      // Make actual open events, then expand and collapse the history.
      await open(fixture.note);await open(fixture.other);
      await showWorkspace();await navTo(fixture.project);
      const recentToggle='.cw-recent button[aria-label="Toggle recent files"]';
      assert(await ev(`document.querySelector(${JSON.stringify(recentToggle)}).getAttribute("aria-expanded")==="false"`));
      await clickElement(recentToggle,profile);
      await waitFor(()=>ev('document.querySelectorAll(".cw-recent-row[data-recent-id]").length>=2'),"expanded recent history");
      const recent=await ev(`(()=>{const h=document.querySelector('.cw-recent [data-nav-id="recent"] .cw-custom-icon').getBoundingClientRect(),rows=[...document.querySelectorAll(".cw-recent-row[data-recent-id]")];return rows.map(e=>({id:e.dataset.recentId,indent:e.querySelector(".cw-custom-icon").getBoundingClientRect().left-h.left}));})()`);
      assert.deepEqual(recent.slice(0,2).map(r=>r.id),[fixture.otherId,fixture.id]);assert(recent.every(r=>Math.abs(r.indent-16)<=1));
      await clickElement('.cw-recent-row[data-recent-id="'+fixture.id+'"] .cw-nav-row',profile);
      await waitFor(()=>ev(`app.workspace.getActiveFile()?.path===${JSON.stringify(fixture.note)}`),"recent file opens directly");
      await waitFor(()=>ev(`document.querySelector(".cw-recent-row[data-recent-id]")?.dataset.recentId===${JSON.stringify(fixture.id)}`),"recent history reorders");
      await clickElement(recentToggle,profile);
      await waitFor(()=>ev('!document.querySelector(".cw-recent-children")'),"recent collapsed");
      await workspaceCall('await store.flush();return true;');
      const saved=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
      assert(!saved.scopes.find(c=>c.id==="all").view.navSections.includes("recent"));
      if(process.env.CW_CAPTURE){const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-tag-drag-divider.png",Buffer.from(shot.data,"base64"));}
      await updateSettings({workspaceTwoColumnWidth:570});
      await ev('app.workspace.leftSplit.setSize(300)');
      await navTo(fixture.project);
    });
    await step(profile.name+" integrated interface shortcuts, native dropdowns and resource menus",async()=>{
      await navTo(fixture.project);
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(fixture.project)},{mode:"list",kind:"all",filter:"",group:"none"});return true;`);
      const plugin='app.plugins.plugins["compressed-obsidian"]',service=plugin+'.linkService';
      const reg=await ev('app.viewRegistry.getTypeByExtension("link")');
      assert.equal(reg,"obsidian-link-shortcut");
      await headerAction("add","list",profile);
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="New interface shortcut")'),"integrated creation menu");
      await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="New interface shortcut").closest(".menu-item").click()');
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page .cw-picker-search")'),"shortcut target picker");
      assert.equal(await ev('!!document.querySelector(".modal-container .cw-action-page")'),!profile.mobile);
      await ev('[...document.querySelectorAll(".cw-action-page .cw-picker-item")].find(e=>e.textContent.includes("从 Vault 选择文件")).click()');
      await waitFor(()=>ev('document.querySelector(".cw-action-page .cw-picker-search")?.placeholder.includes("Vault 内的文件路径")'),"file target picker");
      await ev('[...document.querySelectorAll(".cw-action-page .cw-picker-item")].find(e=>e.textContent==="Target.md").click()');
      await waitFor(()=>ev('!!document.querySelector(".obsidian-link-editor")'),"shortcut form");
      const name="Interface "+i;
      await ev(`(()=>{const input=document.querySelector(".obsidian-link-editor input[type=text]");input.value=${JSON.stringify(name)};input.dispatchEvent(new Event("input",{bubbles:true}));[...document.querySelectorAll(".obsidian-link-editor button")].find(e=>e.textContent==="选择图片").click();})()`);
      await waitFor(()=>ev('!!document.querySelector(".cw-action-page .cw-picker-search")'),"cover picker");
      await ev('[...document.querySelectorAll(".cw-action-page .cw-picker-item")].find(e=>e.textContent==="image.png").click()');
      await waitFor(()=>ev('!!document.querySelector(".obsidian-link-cover-preview img")'),"cover preview");
      await ev('[...document.querySelectorAll(".obsidian-link-editor button")].find(e=>e.textContent==="保存").click()');
      const path="Compressed Workspace/links/"+name+".link";
      const rid=await waitFor(()=>workspaceCall(`const r=store.resourceAt(${JSON.stringify(path)});return r&&store.collections.get(${JSON.stringify(fixture.project)}).members.includes(r.id)&&r.id;`),"shortcut created in current collection");
      assert.deepEqual(JSON.parse(await readFile(join(vault,path),"utf8")),{format:"obsidian-link",version:1,target:{kind:"file",path:"Target.md"},cover:"image.png"});
      await actionClosed();
      await navTo(fixture.project);
      const tile='.cw-resource[data-resource-id="'+rid+'"]';
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(tile+" .cw-shortcut-thumbnail img")})`),"workspace shortcut cover");
      assert(await ev(`document.querySelector(${JSON.stringify(tile+" .cw-resource-title")}).textContent===${JSON.stringify(name)}`));
      await waitFor(()=>workspaceCall(`return store.references(store.resourceAt("image.png").id).some(r=>r.id===${JSON.stringify(rid)});`),"cover indexed as a reference");
      assert.equal(await ev(`!!document.querySelector(${JSON.stringify(tile+" .cw-item-menu")})`),false,"no per-row ellipsis");
      assert(await ev('!document.querySelector(".cw-list-tools")&&!!document.querySelector(".cw-view-menu-button,.cw-list-pane .cw-header-more")'),"compact native menu replaces selects");
      await updateSettings({hideLinkExtension:false});
      await waitFor(()=>ev(`document.querySelector(${JSON.stringify(tile+" .cw-resource-title")})?.textContent===${JSON.stringify(name+".link")}`),"show extension setting");
      await updateSettings({hideLinkExtension:true});
      await clickElement(tile+" .cw-resource-open",profile);
      await waitFor(()=>ev('app.workspace.getActiveFile()?.path==="Target.md"'),"shortcut opens target directly");
      await navTo(fixture.project);
      // Use a valid existing .link with a registered view and saved state.
      // An upstream file fixture must work without the standalone plugin.
      const viewPath="Saved-view-"+i+".link";
      await writeFile(join(vault,viewPath),JSON.stringify({format:"obsidian-link",version:1,target:{kind:"view",viewType:"markdown",state:{file:"Target.md",mode:"preview"}}}));
      await waitFor(()=>ev(`!!app.vault.getFileByPath(${JSON.stringify(viewPath)})`),"upstream shortcut indexed");
      await ev(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(viewPath)}))`);
      await waitFor(()=>ev('app.workspace.activeLeaf?.getViewState().type==="markdown"&&app.workspace.activeLeaf.getViewState().state.file==="Target.md"&&app.workspace.activeLeaf.getViewState().state.mode==="preview"'),"captured view state restored");
      // Wait for the native reveal of the deferred target to finish.
      await delay(500);
      await navTo(fixture.project);
      await contextElement(tile,profile);
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Edit interface shortcut")'),"shortcut context menu");
      await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Edit interface shortcut").closest(".menu-item").click()');
      await waitFor(()=>ev('!!document.querySelector(".obsidian-link-cover-preview img")'),"editing existing shortcut");
      await ev('[...document.querySelectorAll(".obsidian-link-editor button")].find(e=>e.textContent==="清除").click()');
      await ev('[...document.querySelectorAll(".obsidian-link-editor button")].find(e=>e.textContent==="保存").click()');
      await waitFor(async()=>!JSON.parse(await readFile(join(vault,path),"utf8")).cover,"cover removal saved");
      await actionClosed();
      await workspaceCall(`store.removeMember(${JSON.stringify(fixture.project)},${JSON.stringify(rid)});await store.flush();return true;`);
      await navTo(fixture.project);
    });
    if(i===0)await step("Desktop native collection modal follows theme and uses wide selects",async()=>{
      await showWorkspace();
      await ev('document.querySelector(".cw-workspace").classList.contains("cw-show-list")&&document.querySelector(".cw-list-heading .cw-icon")?.click()');
      await headerAction("newOrganization","nav",profile);
      await waitFor(()=>ev('!!document.querySelector(".cw-desktop-action-modal .compressed-collection-dialog")'),"native collection editor");
      await actionGeometry(profile,"workspace");
      const native=await ev(`(()=>{const modal=document.querySelector(".cw-desktop-action-modal"),c=modal.querySelector(".cw-action-content"),row=c.querySelector(".setting-item:has(select)"),select=row.querySelector("select"),name=c.querySelector("input[type=text],input:not([type])");const sample=document.createElement("select");sample.className=select.className;sample.innerHTML="<option>Native</option>";modal.append(sample);const style=e=>({bg:getComputedStyle(e).backgroundColor,border:getComputedStyle(e).borderRadius,font:getComputedStyle(e).fontFamily,shadow:getComputedStyle(e).boxShadow});const result={native:style(sample),select:style(select),width:select.clientWidth,row:row.clientWidth,name:style(name)};sample.remove();return result;})()`);
      assert.deepEqual(native.select,native.native,"select retains theme style");
      assert(native.width>=150&&native.width/native.row>=.30,JSON.stringify(native));
      if(process.env.CW_CAPTURE){const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-native-modal.png",Buffer.from(shot.data,"base64"));}
      await clickElement(".cw-desktop-action-modal .modal-header-button",profile);await actionClosed();
      // Desktop has no row ellipsis; real right-click opens its menu.
      const selector='.cw-collection-row[data-collection-id="'+fixture.project+'"]';
      assert(await ev(`!document.querySelector(${JSON.stringify(selector+" .cw-item-menu")})`));
      const r=await ev(`document.querySelector(${JSON.stringify(selector+" .cw-collection-open")}).getBoundingClientRect().toJSON()`);
      await send("Input.dispatchMouseEvent",{type:"mousePressed",button:"right",buttons:2,x:r.x+r.width/2,y:r.y+r.height/2,clickCount:1});
      await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"right",buttons:0,x:r.x+r.width/2,y:r.y+r.height/2,clickCount:1});
      await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Icon and color")'),"desktop right-click folder menu");
      await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    });
    await step(profile.name+" stable IDs, multiple memberships, projects and queries",async()=>{
      assert(/^Compressed Workspace\/notes\/[0-9a-f-]{36}\.md$/.test(fixture.note));
      assert(await workspaceCall(`return store.baseResources("collection:"+${JSON.stringify(fixture.library)}).some(r=>r.id===${JSON.stringify(fixture.id)})&&store.baseResources("collection:"+${JSON.stringify(fixture.project)}).some(r=>r.id===${JSON.stringify(fixture.id)})&&store.collections.get(${JSON.stringify(fixture.sub)}).parent===${JSON.stringify(fixture.project)};`));
      await waitFor(()=>workspaceCall(`return store.baseResources("collection:"+${JSON.stringify(fixture.dynamic)}).some(r=>r.id===${JSON.stringify(fixture.id)});`),"dynamic metadata query");
      assert(await workspaceCall(`try{store.updateCollection(${JSON.stringify(fixture.project)},{parent:${JSON.stringify(fixture.sub)}});return false}catch{return true}`));
      const source=await readFile(join(vault,fixture.note),"utf8");
      assert(source.includes("compressed-id:")&&source.includes("Flight manual "+i));
    });
    await step(profile.name+" workspace navigation and all nine display modes",async()=>{
      await navTo(fixture.project);
      await waitFor(()=>ev('document.querySelector(".cw-home")?.textContent.includes("Flight manual")'),"project homepage");
      const views=[["tree",".cw-resource-tree"],["list",".cw-resource-list"],["summary",".cw-resource-summary"],["cards",".cw-resource-cards"],["gallery",".cw-resource-gallery"],["table",".cw-table-header"],["board",".cw-board-column"],["timeline",".cw-group-heading"],["canvas",".cw-canvas-node"]];
      for(const [mode,selector] of views){
        await changeSelect("Display mode",mode);
        await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(selector)})`),"render "+mode);
      }
      await changeSelect("Display mode","list");
      const geometry=await ev(`(()=>{const root=document.querySelector(".cw-workspace"),ctx=root.querySelector(".cw-list-context"),count=root.querySelector(".cw-count"),rows=[...ctx.children].map(e=>e.getBoundingClientRect().toJSON()),gap=parseFloat(getComputedStyle(ctx).gap);return {rows,gap,count:count.getBoundingClientRect().toJSON(),context:ctx.getBoundingClientRect().toJSON(),filters:root.querySelectorAll(".cw-view-menu-button").length||Number(!!root.querySelector(".cw-list-pane .cw-header-more"))};})()`);
      assert(geometry.filters===1&&geometry.rows.length>=3&&geometry.rows.slice(1).every((r,i)=>Math.abs(r.top-geometry.rows[i].bottom-geometry.gap)<=1),"context gaps "+JSON.stringify(geometry));
      assert(geometry.context.bottom<=geometry.count.top+1,"context above count");
      const rowStyle=await ev('(()=>{const b=document.querySelector(".cw-resource-open"),s=getComputedStyle(b);return {background:s.backgroundColor,radius:s.borderTopLeftRadius,shadow:s.boxShadow}})()');
      assert(rowStyle.background==="rgba(0, 0, 0, 0)"&&parseFloat(rowStyle.radius)<=7&&rowStyle.shadow==="none",JSON.stringify(rowStyle));
      if(process.env.CW_CAPTURE&&profile.phone){
        await ev('document.body.classList.add("theme-dark");document.body.classList.remove("theme-light")');
        const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-"+profile.width+".png",Buffer.from(shot.data,"base64"));
      }
      await changeSelect("Sort resources","manual");
      await changeSelect("Group resources","type");
      await changeSelect("Filter type","note");
      await ev(`(()=>{const e=document.querySelector(".cw-search input");e.value="Planning";e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      // React controlled input uses the native setter for genuine input events.
      await ev(`(()=>{const e=document.querySelector(".cw-search input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,"Flight manual");e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      await waitFor(()=>workspaceCall(`return store.view("collection:"+${JSON.stringify(fixture.project)}).filter==="Flight manual";`),"saved search filter");
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(fixture.project)},{filter:"",kind:"all",group:"none",sort:"name"});await store.flush();return true;`);
    });
    if(profile.mobile)await step(profile.name+" drawer forms, nested indent, transition and swipe navigation",async()=>{
      await navTo(fixture.project);await delay(250);
      await ev('document.body.classList.add("theme-dark");document.body.classList.remove("theme-light")');
      const rootBg=await ev(`(()=>{const root=document.querySelector(".cw-workspace"),drawer=root.closest(".workspace-drawer");return {root:getComputedStyle(root).backgroundColor,drawer:getComputedStyle(drawer).backgroundColor,heading:getComputedStyle(root.querySelector(".cw-pane-heading")).backgroundColor};})()`);
      assert.equal(rootBg.root,"rgba(0, 0, 0, 0)");assert.equal(rootBg.heading,"rgba(0, 0, 0, 0)");assert.notEqual(rootBg.drawer,"rgba(0, 0, 0, 0)");
      await openViewMenu(true);await pickMenu("View preferences",profile,true);
      await waitFor(()=>ev('!!document.querySelector(".cw-stepper")'),"view preferences stepper");
      await delay(250);await actionGeometry(profile,"workspace");
      assert(await ev('!document.querySelector(".cw-action-page input[type=range]")'));
      let initial=await ev('Number(document.querySelector(".cw-stepper output").textContent)');
      await clickElement(initial===5?'.cw-stepper button[aria-label="Decrease preview lines"]':'.cw-stepper button[aria-label="Increase preview lines"]',profile);
      const expected=initial===5?4:initial+1;
      await waitFor(()=>workspaceCall(`return store.view("collection:"+${JSON.stringify(fixture.project)}).previewLines===${expected};`),"stepper persists");
      if(process.env.CW_CAPTURE&&profile.phone){const shot=await send("Page.captureScreenshot",{format:"png"});await writeFile(process.env.CW_CAPTURE+"-prefs-"+profile.width+".png",Buffer.from(shot.data,"base64"));}
      await clickElement(profile.mobile?".cw-action-back":".cw-desktop-action-modal .modal-header-button",profile);await actionClosed();
      await waitFor(()=>ev('!document.querySelector(".cw-workspace").classList.contains("cw-swiping")'),"gesture reset");
      const wide=await ev('document.querySelector(".cw-workspace").classList.contains("cw-wide")');
      if(!wide){
        // Real touch, not synthetic click or touchend-only dispatch.
        const r=await ev('document.querySelector(".cw-count").getBoundingClientRect().toJSON()');
        const y=r.top+r.height/2;
        // A leftward swipe must not act as back. Then verify rightward
        // displacement and actual navigation via trusted touch events.
        await swipe({x:r.right-35,y},{x:r.left+35,y});
        assert(await ev('document.querySelector(".cw-workspace").classList.contains("cw-show-list")'),"left swipe does not navigate back");
        if(await ev("app.workspace.leftSplit.collapsed"))await ev("app.workspace.leftSplit.expand()");
        await delay(350);
        const start={x:r.left+35,y},end={x:r.right-35,y};
        await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[start]});
        await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:(start.x+end.x)/2,y}]});
        await waitFor(()=>ev('parseFloat(document.querySelector(".cw-workspace").style.getPropertyValue("--cw-swipe-x"))>35'),"positive rightward swipe displacement");
        await send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[end]});
        await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        await waitFor(()=>ev('document.querySelector(".cw-workspace").classList.contains("cw-show-nav")'),"right swipe returns to navigation");
        assert(await ev('!app.workspace.leftSplit.collapsed'),"drawer remains open after back");
      }
      await waitFor(()=>ev('!document.querySelector(".cw-nav-pane").getAnimations().some(a=>a.playState==="running")'),"navigation transition settled");
      const rowSelector=id=>'.cw-collection-row[data-collection-id="'+id+'"]';
      const parent=rowSelector(fixture.project),child=rowSelector(fixture.sub);
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(child)})`),"nested row visible");
      const countGap=await ev(`(()=>{const row=document.querySelector(${JSON.stringify(parent)}),open=row.querySelector(".cw-collection-open"),count=row.querySelector(".cw-nav-count");return open.getBoundingClientRect().right-count.getBoundingClientRect().right;})()`);
      assert(countGap>=7.9,"mobile count inset "+countGap);
      const nesting=await ev(`(()=>{const a=document.querySelector(${JSON.stringify(parent)}),b=document.querySelector(${JSON.stringify(child)}),r=e=>e.getBoundingClientRect(),icon=e=>r(e.querySelector(".cw-custom-icon")).left;return {depth:[a.dataset.depth,b.dataset.depth],delta:icon(b)-icon(a),parentIcon:r(a.querySelector(".cw-custom-icon")).width,childIcon:r(b.querySelector(".cw-custom-icon")).width,labels:[a,b].map(e=>r(e.querySelector(".cw-nav-label")).width)};})()`);
      assert.deepEqual(nesting.depth,["0","1"]);assert(Math.abs(nesting.delta-16)<=1&&Math.abs(nesting.parentIcon-nesting.childIcon)<0.1&&nesting.labels.every(n=>n>20),JSON.stringify(nesting));
      await ev(`document.querySelector(${JSON.stringify(child)}).scrollIntoView({block:"center"})`);
      await delay(80);
      await ev('(()=>{window.__cwMotion=[];const original=Element.prototype.animate;window.__cwRestoreAnimate=()=>{Element.prototype.animate=original;delete window.__cwRestoreAnimate};Element.prototype.animate=function(frames,options){const a=original.call(this,frames,options);if(this.closest(".cw-nav-scroll"))window.__cwMotion.push({duration:a.effect.getTiming().duration,target:this.className,frames});return a;};})()');
      await clickElement(parent+" .cw-tree-chevron",profile);await waitFor(()=>ev(`!document.querySelector(${JSON.stringify(child)})`),"collapse subtree");
      assert(await ev('window.__cwMotion.some(a=>a.duration===180&&String(a.target).includes("cw-tree-exit-ghost"))'),"visible collapse animates");
      await waitFor(()=>ev('!document.querySelector(".cw-tree-exit-ghost")'),"exit overlays cleaned");
      await ev("window.__cwMotion=[]");
      await clickElement(parent+" .cw-tree-chevron",profile);await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(child)})`),"expand subtree");
      assert(await ev('window.__cwMotion.some(a=>a.duration===180&&String(a.target).includes("cw-collection-row"))'),"expand animates");
      await ev("window.__cwRestoreAnimate();delete window.__cwMotion");
      await clickElement(child+" .cw-collection-open",profile);
      await waitFor(()=>ev(`document.querySelector(".cw-list-heading").textContent.includes("Exam "+${i})`),"nested navigation");
      if(!wide){
        const r=await ev('document.querySelector(".cw-count").getBoundingClientRect().toJSON()'),y=r.top+r.height/2;
        await swipe({x:r.left+35,y},{x:r.right-35,y});
        await waitFor(()=>ev('document.querySelector(".cw-workspace").classList.contains("cw-show-nav")'),"right swipe returns to navigation");
        await navTo(fixture.sub);await delay(250);
        const r2=await ev('document.querySelector(".cw-view-body").getBoundingClientRect().toJSON()');
        const x=r2.left+r2.width/2,y2=r2.top+Math.min(100,r2.height/2);
        await swipe({x,y:y2},{x,y:y2+Math.min(80,r2.bottom-y2-5)});
        assert(await ev('document.querySelector(".cw-workspace").classList.contains("cw-show-list")'),"vertical swipe does not navigate");
      }
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(fixture.project)},{previewLines:${initial}});return true;`);
      await navTo(fixture.project);
    });
    await step(profile.name+" logical note title and native editor compatibility",async()=>{
      await open(fixture.note);
      await waitFor(()=>ev(`document.querySelector(".workspace-leaf.mod-active .inline-title")?.textContent===${JSON.stringify("Flight manual "+i)}`),"UUID hidden in inline title");
      const titleSelector=".workspace-leaf.mod-active .inline-title";
      const inputSelector=titleSelector+" .cw-title-input";
      const beginTitle=async()=>{
        await clickElement(titleSelector,profile);
        await waitFor(()=>ev(`document.activeElement===document.querySelector(${JSON.stringify(inputSelector)})&&!!document.querySelector(${JSON.stringify(inputSelector)})`),"inline title input focused");
        assert(await ev('!document.querySelector(".cw-action-page")&&!app.workspace.getLeavesOfType("compressed-action-drawer").length'));
        const g=await ev(`(()=>{const input=document.querySelector(${JSON.stringify(inputSelector)}),a=input.getBoundingClientRect(),b=input.parentElement.getBoundingClientRect();return {a:a.toJSON(),b:b.toJSON(),font:getComputedStyle(input).fontSize,parentFont:getComputedStyle(input.parentElement).fontSize};})()`);
        assert(g.a.width>20&&g.a.left>=g.b.left-1&&g.a.right<=g.b.right+1&&g.font===g.parentFont,JSON.stringify(g));
      };
      await beginTitle();
      await ev(`(()=>{const e=document.querySelector(${JSON.stringify(inputSelector)});e.value="Cancel this draft";e.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));})()`);
      await waitFor(()=>ev(`document.querySelector(${JSON.stringify(titleSelector)})?.textContent===${JSON.stringify("Flight manual "+i)}&&!document.querySelector(${JSON.stringify(inputSelector)})`),"escape cancels title");
      await beginTitle();
      await ev(`(()=>{const e=document.querySelector(${JSON.stringify(inputSelector)});e.value="   ";e.blur();})()`);
      await waitFor(()=>ev(`document.querySelector(${JSON.stringify(titleSelector)})?.textContent===${JSON.stringify("Flight manual "+i)}`),"blank title rejected");
      await beginTitle();
      await ev(`(()=>{const e=document.querySelector(${JSON.stringify(inputSelector)});e.value="中文组合";e.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));e.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true,cancelable:true}));e.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}));})()`);
      assert(await ev(`!!document.querySelector(${JSON.stringify(inputSelector)})`),"IME enter keeps editing");
      await ev(`(()=>{const e=document.querySelector(${JSON.stringify(inputSelector)});e.value=${JSON.stringify("Renamed manual "+i)};e.dispatchEvent(new Event("input",{bubbles:true}));if(${i}%2===0)e.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));else e.blur();})()`);
      await waitFor(()=>ev(`app.workspace.getActiveFile()?.path===${JSON.stringify(fixture.note)}&&app.workspace.activeLeaf.view.getDisplayText()===${JSON.stringify("Renamed manual "+i)}`),"logical rename without physical move");
      assert(await ev('!document.querySelector(".cw-action-page")'));
      await assertMode("preview",false,false);
      await waitFor(()=>ev(`app.workspace.activeLeaf.view.getDisplayText()===${JSON.stringify("Renamed manual "+i)}`),"reading mode display title");
      await assertMode("source",false,true);
      const source=await readFile(join(vault,fixture.note),"utf8");
      assert(source.includes("Renamed manual "+i)&&source.includes("Flight manual "+i),"old alias remains searchable");
    });
    await step(profile.name+" drop/paste attachments, content dedup and reference hierarchy",async()=>{
      await open(fixture.note);await focusText("Attachment marker");
      const payload="workspace unique data "+i;
      await ev(`(()=>{const root=document.querySelector(".compressed-note-content"),dt=new DataTransfer();dt.items.add(new File([${JSON.stringify(payload)}],"attachment-"+${i}+".txt",{type:"text/plain"}));root.dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));})()`);
      await waitFor(async()=> (await value()).includes("![[")&&/([0-9a-f]{64})\.txt/.test(await value()),"pasted file stored and referenced");
      const asset=await workspaceCall(`return store.all.find(r=>r.title==="attachment-"+${i}+".txt");`);
      assert(asset.path.startsWith("Compressed Workspace/assets/"));
      assert.equal(await readFile(join(vault,asset.path),"utf8"),payload);
      await focusText("Second marker");
      await ev(`(()=>{const root=document.querySelector(".compressed-note-content"),dt=new DataTransfer();dt.items.add(new File([${JSON.stringify(payload)}],"duplicate-"+${i}+".txt",{type:"text/plain"}));const p=[...root.querySelectorAll("p")].find(e=>e.textContent.includes("Second marker")),r=p.getBoundingClientRect();root.dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true,clientX:r.left+Math.min(r.width-2,60),clientY:r.top+r.height/2}));})()`);
      await waitFor(async()=> (await value()).split(asset.path.split("/").at(-1)).length===3,"drop reused existing attachment");
      await ev("app.workspace.activeLeaf.view.save()");
      await waitFor(()=>workspaceCall(`return store.children(${JSON.stringify(fixture.id)}).some(r=>r.id===${JSON.stringify(asset.id)})&&store.references(${JSON.stringify(asset.id)}).some(r=>r.id===${JSON.stringify(fixture.id)});`),"attachment reference indexed");
      assert(await workspaceCall(`return store.all.filter(r=>r.hash===${JSON.stringify(asset.hash)}).length===1&&store.resources.get(${JSON.stringify(asset.id)}).names.includes("duplicate-"+${i}+".txt");`));
      assert(await workspaceCall(`return store.baseResources("collection:"+${JSON.stringify(fixture.project)}).some(r=>r.id===${JSON.stringify(asset.id)});`),"implicit project attachment membership");
      fixture.asset=asset.id;fixture.assetPath=asset.path;
      await navTo(fixture.project);
      await changeSelect("Display mode","tree");
      await waitFor(()=>ev(`!![...document.querySelectorAll(".cw-resource")].find(e=>e.dataset.resourceId===${JSON.stringify(fixture.id)})?.querySelector("button[aria-label='Referenced attachments']")`),"attachment child toggle");
      await ev(`[...document.querySelectorAll(".cw-resource")].find(e=>e.dataset.resourceId===${JSON.stringify(fixture.id)}).querySelector("button[aria-label='Referenced attachments']").click()`);
      await waitFor(()=>ev(`!![...document.querySelectorAll(".cw-resource")].find(e=>e.dataset.resourceId===${JSON.stringify(asset.id)})`),"child resource displayed");
      await changeSelect("Display mode","gallery");await changeSelect("Filter type","other");
      await waitFor(()=>ev(`!![...document.querySelectorAll(".cw-resource-gallery")].find(e=>e.dataset.resourceId===${JSON.stringify(asset.id)})`),"referenced attachment available in gallery");
      await workspaceCall(`store.setView("collection:"+${JSON.stringify(fixture.project)},{kind:"all",mode:"canvas",positions:{[${JSON.stringify(fixture.id)}]:{x:45,y:60}},pinned:[${JSON.stringify(fixture.id)}],order:[${JSON.stringify(fixture.id)},${JSON.stringify(fixture.otherId)}],scroll:0});await store.flush();return true;`);
    });
    await step(profile.name+" archive keeps files and other project membership",async()=>{
      await workspaceCall(`store.updateCollection(${JSON.stringify(fixture.project)},{archived:true});await store.flush();return true;`);
      assert(await workspaceCall(`return store.isArchived(${JSON.stringify(fixture.sub)})&&!store.listCollections().some(c=>c.id===${JSON.stringify(fixture.project)})&&!!store.fileFor(${JSON.stringify(fixture.id)})&&store.baseResources("collection:"+${JSON.stringify(fixture.library)}).some(r=>r.id===${JSON.stringify(fixture.id)});`));
      await workspaceCall(`store.updateCollection(${JSON.stringify(fixture.project)},{archived:false});await store.flush();return true;`);
      assert(await workspaceCall(`return !store.isArchived(${JSON.stringify(fixture.sub)});`));
    });
  }
  await step("Workspace UI creates a project, note and logical link",async()=>{
    await showWorkspace();
    await ev(`(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon")?.click();})()`);
    await headerAction("newOrganization","nav",profiles[3]);
    await waitFor(()=>ev('!!document.querySelector(".compressed-collection-dialog")'),"collection creation dialog");
    await ev(`(()=>{const m=document.querySelector(".compressed-collection-dialog"),i=m.querySelector("input");i.value="UI project";i.dispatchEvent(new Event("input",{bubbles:true}));const s=m.querySelector("select");s.value="project";s.dispatchEvent(new Event("change",{bubbles:true}));[...m.querySelectorAll("button")].find(b=>b.textContent==="Save").click();})()`);
    await waitFor(()=>ev('document.querySelector(".cw-list-heading")?.textContent.includes("UI project")'),"project created through dialog");
    await headerAction("add","list",profiles[3]);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="New note")'),"new note menu");
    await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="New note").closest(".menu-item").click()');
    await waitFor(()=>ev('app.workspace.getActiveFile()?.path.startsWith("Compressed Workspace/notes/")&&app.workspace.activeLeaf?.view.getDisplayText().startsWith("Untitled")'),"unnamed note created immediately");
    assert(await ev('!document.querySelector(".cw-action-page,.cw-inline-field")'));
    const id=await workspaceCall('const file=app.workspace.getActiveFile(),r=store.resourceFor(file);await store.renameResource(r.id,"UI note");return r.id;');
    await waitFor(()=>ev('app.workspace.activeLeaf?.view.getDisplayText()==="UI note"'),"new note can be renamed");
    const project=await workspaceCall('return store.listCollections().find(c=>c.title==="UI project");');
    assert(project.members.includes(id));
    assert(await workspaceCall(`const f=store.fileFor(${JSON.stringify(id)});return store.link(f,"Target.md",false).endsWith("|UI note]]");`));
  });
  await step("Projects have independent goals, due dates, tasks and a reusable Markdown plan",async()=>{
    const f=fixtures[3],profile=profiles[3];await navTo(f.library);
    assert(await ev('!document.querySelector(".cw-project-overview")'));
    await navTo(f.project);await delay(250);
    await clickElement(".cw-project-heading",profile);
    await waitFor(()=>ev('document.querySelector(".cw-project-overview .cw-disclosure").classList.contains("is-open")'),"project overview expanded");
    await delay(250);
    const setField=async(selector,value)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),proto=e.tagName==="TEXTAREA"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,"value").set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));})()`);
    await clickElement('textarea[aria-label="Project goal"]',profile);
    await setField('textarea[aria-label="Project goal"]',"Pass the practical assessment");
    await ev(`document.querySelector('textarea[aria-label="Project goal"]').blur()`);
    await clickElement('button[aria-label="Project status"]',profile);await pickMenu("Active",profile,true);
    await setField('input[aria-label="Project due date"]',"2027-01-20");
    await setField('input[aria-label="New project task"]',"Review navigation");
    await waitFor(()=>ev('!document.querySelector(".cw-project-add button").disabled'),"task add enabled");
    await clickElement(".cw-project-add button",profile);
    await waitFor(()=>ev('!!document.querySelector(".cw-project-task input")'),"task added");
    await clickElement(".cw-project-task input",profile);
    await waitFor(()=>workspaceCall(`const c=store.collections.get(${JSON.stringify(f.project)});return c.project.goal==="Pass the practical assessment"&&c.project.status==="active"&&c.project.due==="2027-01-20"&&c.project.tasks[0]?.done;`),"project data saved");
    await clickElement(".cw-project-plan button",profile);
    const plan=await waitFor(()=>workspaceCall(`return store.collections.get(${JSON.stringify(f.project)}).project.plan;`),"created project plan");
    await waitFor(()=>workspaceCall(`return store.fileFor(${JSON.stringify(plan)})?.extension==="md"&&store.collections.get(${JSON.stringify(f.project)}).members.includes(${JSON.stringify(plan)});`),"plan is a shared Markdown resource");
    await workspaceCall(`const a=await store.openProjectPlan(${JSON.stringify(f.project)});if(store.resourceFor(a).id!==${JSON.stringify(plan)})throw Error("duplicate plan");await store.flush();return true;`);
    const index=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
    assert.equal(index.collections.find(c=>c.id===f.project).project.tasks[0].done,true);
  });
  await step("Removing a virtual folder preserves active context or returns to nearest parent",async()=>{
    const f=fixtures[3],profile=profiles[3];
    const ids=await workspaceCall(`const parent=store.createCollection("Removal parent","folder"),child=store.createCollection("Removal child","folder",parent.id),grand=store.createCollection("Removal grandchild","folder",child.id),other=store.createCollection("Unrelated removal","folder");store.addMembers(child.id,[${JSON.stringify(f.id)}]);store.addMembers(grand.id,[${JSON.stringify(f.id)}]);store.toggleShortcut("collection:"+child.id);await store.flush();return {parent:parent.id,child:child.id,grand:grand.id,other:other.id};`);
    await navTo(ids.child);
    await headerAction("organization","list",profile);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Remove virtual folder")'),"remove menu");
    await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Remove virtual folder").closest(".menu-item").click()');
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-action-page button")].some(e=>e.textContent==="Confirm")'),"remove confirm");
    await ev('[...document.querySelectorAll(".cw-action-page button")].find(e=>e.textContent==="Confirm").click()');
    await waitFor(()=>workspaceCall(`return store.scope==="collection:"+${JSON.stringify(ids.parent)};`),"returns to parent");
    assert(await workspaceCall(`return store.collections.get(${JSON.stringify(ids.grand)}).parent===${JSON.stringify(ids.parent)}&&!!store.fileFor(${JSON.stringify(f.id)})&&!store.view("all").shortcutIds.includes("collection:"+${JSON.stringify(ids.child)});`));
    await navTo(ids.grand);
    await workspaceCall(`store.removeCollection(${JSON.stringify(ids.other)});await store.flush();return true;`);
    assert(await workspaceCall(`return store.scope==="collection:"+${JSON.stringify(ids.grand)};`));
    await navTo(f.project);
  });
  await step("Workspace renames resources and organizations in place",async()=>{
    const f=fixtures[3];await navTo(f.project);await changeSelect("Display mode","list");await delay(250);
    const typeTitle=async(selector,title)=>{
      const field=JSON.stringify(selector);
      await ev(`(()=>{const input=document.querySelector(${field});input.focus({preventScroll:true});input.select();})()`);
      await send("Input.insertText",{text:title});
      await waitFor(()=>ev(`document.activeElement===document.querySelector(${field})&&document.activeElement?.value===${JSON.stringify(title)}`),"focused inline editor received title");
      // Mobile inline edits also commit when the field loses focus.
      await ev(`document.querySelector(${field}).blur()`);
    };
    const tile='.cw-resource[data-resource-id="'+f.otherId+'"]';
    await contextElement(tile,profiles[3]);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Rename display name")'),"rename menu");
    await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Rename display name").closest(".menu-item").click()');
    await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(tile+" .cw-inline-field input")})`),"resource row editing");
    assert(await ev('!document.querySelector(".cw-action-page")'));
    await typeTitle(tile+" .cw-inline-field input","Temporary renamed planning");
    await waitFor(()=>workspaceCall(`return store.resources.get(${JSON.stringify(f.otherId)}).title==="Temporary renamed planning";`),"row rename saved").catch(async error=>{
      console.log("Inline rename diagnostics",await ev(`JSON.stringify({selection:document.activeElement?.outerHTML.slice(0,240),editor:document.querySelector(${JSON.stringify(tile+" .cw-inline-field input")})?.value,notice:document.querySelector(".notice")?.textContent})`));
      throw error;
    });
    await workspaceCall(`await store.renameResource(${JSON.stringify(f.otherId)},"Planning 3");return true;`);
    await headerAction("organization","list",profiles[3]);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Rename organization")'),"organization rename menu");
    await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Rename organization").closest(".menu-item").click()');
    await waitFor(()=>ev('!!document.querySelector(".cw-list-heading .cw-inline-field input")'),"heading editing");
    assert(await ev('!document.querySelector(".cw-action-page")'));
    await typeTitle(".cw-list-heading .cw-inline-field input","Training renamed");
    await waitFor(()=>workspaceCall(`return store.collections.get(${JSON.stringify(f.project)}).title==="Training renamed";`),"organization rename saved");
    await workspaceCall(`store.updateCollection(${JSON.stringify(f.project)},{title:"Training 3"});store.setView("collection:"+${JSON.stringify(f.project)},{mode:"canvas"});await store.flush();return true;`);
  });
  await step("Managed image paste, internal resource drag and native editor import",async()=>{
    const f=fixtures[0];
    await open(f.note);await focusText("Attachment marker");
    await ev(`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image.toString("base64"))}),c=>c.charCodeAt(0))],"pasted-picture.png",{type:"image/png"}));document.querySelector(".compressed-note-content").dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));})()`);
    await waitFor(()=>ev('!!document.querySelector(".compressed-wiki-image img")'),"managed pasted image visible");
    const img=await workspaceCall('return store.all.find(r=>r.title==="pasted-picture.png");');
    assert(img.path.startsWith("Compressed Workspace/assets/")&&(await readFile(join(vault,img.path))).equals(image));
    await focusText("Attachment marker");
    await ev(`(()=>{const root=document.querySelector(".compressed-note-content"),dt=new DataTransfer();dt.setData("application/x-compressed-resource",${JSON.stringify(f.otherId)});const p=[...root.querySelectorAll("p")].find(e=>e.textContent.includes("Attachment marker")),r=p.getBoundingClientRect();root.dispatchEvent(new DragEvent("drop",{dataTransfer:dt,bubbles:true,cancelable:true,clientX:r.left+10,clientY:r.top+r.height/2}));})()`);
    await waitFor(async()=> (await value()).includes("|Planning 0]]"),"internal resource drag creates titled note link");
    await assertMode("source",true,false);
    await ev(`(()=>{const view=app.workspace.activeLeaf.view,dt=new DataTransfer();dt.items.add(new File(["native attachment"],"native-import.txt"));view.editor.setCursor({line:view.editor.lastLine(),ch:0});app.workspace.trigger("editor-paste",new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}),view.editor,view);})()`);
    await waitFor(()=>workspaceCall('return store.all.some(r=>r.title==="native-import.txt");'),"native editor hook import");
    const native=await workspaceCall('return store.all.find(r=>r.title==="native-import.txt");');
    await waitFor(async()=> (await value()).includes(native.path.split("/").at(-1)),"native editor reference saved");
    await assertMode("source",false,true);
    await workspaceCall(`store.captureSession("collection:"+${JSON.stringify(f.project)});await store.flush();return true;`);
    assert(await workspaceCall(`return !!store.view("collection:"+${JSON.stringify(f.project)}).sessionStates[${JSON.stringify(f.id)}];`));
  });
  await step("Workspace logical title and explicit derived resource export",async()=>{
    const f=fixtures[0];await open(f.note);
    await command("export-note");
    await waitFor(()=>ev('!!document.querySelector(".cw-export-panel") && document.querySelector(".cw-export-panel").textContent.includes("Renamed manual 0")'),"export page logical title");
    await ev(`(()=>{const m=document.querySelector(".cw-export-panel");const select=m.querySelector("select");select.value="docx";select.dispatchEvent(new Event("change",{bubbles:true}));[...m.querySelectorAll("button")].find(b=>b.textContent==="Prepare export").click();})()`);
    await waitFor(()=>ev('document.querySelector(".cw-export-files")?.textContent.includes("Renamed manual 0.docx")'),"logical export filename");
    assert(!(await readdir(vault)).includes("Exports"));
    await ev('[...document.querySelectorAll(".cw-export-panel button")].find(b=>b.textContent==="Save resources").click()');
    const derived=await waitFor(()=>workspaceCall(`return store.all.find(r=>r.title==="Renamed manual 0.docx"&&r.derivedFrom?.includes(${JSON.stringify(f.id)}));`),"saved derived resource");
    assert(derived.path.startsWith("Compressed Workspace/assets/"));
    assert(await workspaceCall(`return store.children(${JSON.stringify(f.id)}).some(r=>r.id===${JSON.stringify(derived.id)});`));
    await waitFor(()=>ev('!document.querySelector(".cw-export-panel")'),"export page closed");
  });
  await step("Workspace restart persistence, reference removal and stable legacy rename",async()=>{
    const f=fixtures.at(-1);
    console.log("Restart test: flushing metadata");
    await workspaceCall(`await store.flush();return true;`);
    const indexFile=join(vault,"Compressed Workspace","index.json");
    const disk=JSON.parse(await readFile(indexFile,"utf8"));
    assert.equal(disk.version,1);
    assert(disk.collections.some(c=>c.id===f.project&&c.view.mode==="canvas"&&c.home===f.id&&c.members.includes(f.id)));
    assert(disk.resources.some(r=>r.id===f.asset&&r.path===f.assetPath));
    // Reload the plugin rather than losing the CDP session.
    console.log("Restart test: unload plugin");
    await ev('app.plugins.disablePlugin("compressed-obsidian")');
    await waitFor(()=>ev('!app.plugins.plugins["compressed-obsidian"]'),"plugin unloaded");
    console.log("Restart test: reload plugin");
    await ev('app.plugins.enablePlugin("compressed-obsidian")');
    await waitFor(()=>ev('!!app.plugins.plugins["compressed-obsidian"]?.workspaceController?.store?.initialized'),"plugin restored");
    console.log("Restart test: check index");
    assert(await workspaceCall(`return store.collections.get(${JSON.stringify(f.project)}).view.positions[${JSON.stringify(f.id)}].x===45&&store.resourceAt(${JSON.stringify(f.note)}).id===${JSON.stringify(f.id)}&&store.resourceAt(${JSON.stringify(f.assetPath)}).id===${JSON.stringify(f.asset)};`));
    await waitFor(()=>workspaceCall(`return store.children(${JSON.stringify(f.id)}).some(r=>r.id===${JSON.stringify(f.asset)});`),"references restored");
    await ev(`app.vault.modify(app.vault.getFileByPath(${JSON.stringify(f.note)}),"No attachment references\\n")`);
    await waitFor(()=>workspaceCall(`return !store.children(${JSON.stringify(f.id)}).some(r=>r.id===${JSON.stringify(f.asset)})&&store.baseResources("unreferenced").some(r=>r.id===${JSON.stringify(f.asset)});`),"unreferenced resource detected");
    assert.equal(await readFile(join(vault,f.assetPath),"utf8"),"workspace unique data "+(profiles.length-1));
    const legacy=await workspaceCall(`const file=app.vault.getFileByPath("Target.md"),r=store.resourceFor(file);store.addMembers(${JSON.stringify(f.library)},[r.id]);await app.vault.rename(file,"Target renamed.md");await store.flush();return r.id;`);
    assert(await workspaceCall(`return store.resourceAt("Target renamed.md")?.id===${JSON.stringify(legacy)}&&store.collections.get(${JSON.stringify(f.library)}).members.includes(${JSON.stringify(legacy)});`));
  });
  await step("Edited hash-path attachments never return incorrect bytes",async()=>{
    const f=fixtures[0],old=await workspaceCall(`return store.resourceAt(${JSON.stringify(f.assetPath)});`);
    await ev(`app.vault.modifyBinary(app.vault.getFileByPath(${JSON.stringify(f.assetPath)}),new TextEncoder().encode("edited binary").buffer)`);
    const next=await workspaceCall(`const file=await store.importFile(new File(["workspace unique data 0"],"again.txt"));return {path:file.path,id:store.resourceFor(file).id};`);
    assert.notEqual(next.path,f.assetPath);assert.notEqual(next.id,old.id);
    assert.equal(await readFile(join(vault,f.assetPath),"utf8"),"edited binary");
    assert.equal(await readFile(join(vault,next.path),"utf8"),"workspace unique data 0");
  });

  await step("Workspace layout settings, calendar position, shortcut hierarchy, tags and original tree",async()=>{
    const f=fixtures[3],profile=profiles[3];await navTo(f.project);await delay(250);
    assert.equal(await ev('app.plugins.plugins["compressed-obsidian"].editorSettings.workspaceCalendarPosition'),"bottom");
    await updateSettings({workspaceTwoColumnWidth:360,workspaceCalendarPosition:"bottom"});
    const rootWidth=await ev('document.querySelector(".cw-workspace").clientWidth');
    // Width is the pane's measured width, not the device's nominal width.
    await waitFor(()=>ev(`document.querySelector(".cw-workspace").classList.contains("cw-wide")===${rootWidth>=360}`),"two-column threshold applied");
    await updateSettings({workspaceTwoColumnWidth:2000});await waitFor(()=>ev('!document.querySelector(".cw-workspace").classList.contains("cw-wide")'),"narrow override");
    await navTo(f.project);await ev('document.querySelector(".cw-list-heading .cw-icon").click()');await delay(250);
    await headerAction("calendar","nav",profile);
    const calendarPosition=()=>ev(`(()=>{const cal=document.querySelector(".cw-calendar"),nav=document.querySelector(".cw-nav-scroll");return {position:cal.className,above:cal.getBoundingClientRect().bottom<=nav.getBoundingClientRect().top+1,below:cal.getBoundingClientRect().top>=nav.getBoundingClientRect().bottom-1,month:cal.querySelector(".cw-calendar-heading strong").textContent};})()`);
    await waitFor(()=>ev('!!document.querySelector(".cw-calendar-wrap.is-open .cw-calendar-bottom")'),"calendar shown");
    await delay(230);const bottom=await calendarPosition();assert(bottom.below,JSON.stringify(bottom));
    await clickElement('.cw-calendar button[aria-label="Next month"]',profile);const next=await waitFor(async()=>{const current=await calendarPosition();return current.month!==bottom.month&&current;},"next calendar month");
    await waitFor(()=>ev('!document.querySelector(".cw-calendar-outgoing")'),"calendar transition finished");
    const grid=await ev('document.querySelector(".cw-calendar-month-viewport").getBoundingClientRect().toJSON()');
    const y=grid.top+grid.height/2;await swipe({x:grid.left+28,y},{x:grid.right-28,y});
    await waitFor(async()=>{const m=await calendarPosition();return m.month===bottom.month;},"calendar swipe previous");
    await waitFor(()=>ev('!document.querySelector(".cw-calendar-outgoing")'),"previous month slide finished");
    await swipe({x:grid.right-28,y},{x:grid.left+28,y});
    await waitFor(async()=>{const m=await calendarPosition();return m.month===next.month;},"calendar swipe next");
    await updateSettings({workspaceCalendarPosition:"top"});
    await waitFor(()=>ev('!!document.querySelector(".cw-calendar-wrap.is-open .cw-calendar-top")'),"calendar at top");
    await delay(230);const top=await calendarPosition();assert(top.above&&top.month===next.month,JSON.stringify(top));
    await updateSettings({workspaceCalendarPosition:"bottom",workspaceTwoColumnWidth:570});
    await waitFor(()=>ev('!!document.querySelector(".cw-calendar-wrap.is-open .cw-calendar-bottom")&&!document.querySelector(".cw-workspace").classList.contains("cw-wide")'),"bottom calendar restored");
    await headerAction("calendar","nav",profile);
    await workspaceCall(`const id=${JSON.stringify(f.id)},cid="collection:"+${JSON.stringify(f.project)};for(const key of ["resource:"+id,cid])if(!store.view("all").shortcutIds.includes(key))store.toggleShortcut(key);await store.addTag(id,"cwverify/child/deep");await store.setProperty(store.fileFor(id),"cwverifyProperty","child value");await store.flush();return true;`);
    await waitFor(()=>ev('document.querySelectorAll(".cw-shortcut-children .cw-shortcut-row").length>=2'),"shortcut children");
    const geom=await ev(`(()=>{const head=document.querySelector(".cw-shortcuts-heading .cw-custom-icon").getBoundingClientRect(),children=[...document.querySelectorAll(".cw-shortcut-children .cw-custom-icon")].map(e=>e.getBoundingClientRect().left-head.left);return {children,heads:document.querySelectorAll('.cw-shortcuts-heading').length}})()`);
    assert(geom.heads===1&&geom.children.every(d=>Math.abs(d-16)<=1),JSON.stringify(geom));
    await clickElement('.cw-shortcuts-heading button[aria-label="Toggle shortcuts"]',profile);await waitFor(()=>ev('!document.querySelector(".cw-shortcut-children")'),"shortcuts collapsed");
    await clickElement('.cw-shortcuts-heading button[aria-label="Toggle shortcuts"]',profile);await waitFor(()=>ev('!!document.querySelector(".cw-shortcut-children")'),"shortcuts expanded");
    const id="resource:"+f.id,remove='.cw-shortcut-row[data-shortcut-id="'+id+'"] button[aria-label="Remove shortcut"]';
    await clickElement(remove,profile);await waitFor(()=>workspaceCall(`return !store.view("all").shortcutIds.includes(${JSON.stringify(id)})&&store.collections.get(${JSON.stringify(f.project)}).members.includes(${JSON.stringify(f.id)});`),"shortcut removal preserves membership");
    for(const key of ["tags","properties"]){
      await ev(`(()=>{const h=document.querySelector('.cw-section[data-section="'+${JSON.stringify(key)}+'"]');if(h.getAttribute("aria-expanded")!=="true")h.click();})()`);
    }
    await waitFor(()=>ev(`!!document.querySelector('[data-nav-id="tag:#cwverify/child/deep"]')`),"nested tags");
    assert(await ev(`(()=>{const e=document.querySelector('[data-nav-id="tag:#cwverify"]');return e.querySelector(".cw-nav-label").textContent==="cwverify"&&!e.draggable;})()`),"mobile tag label omits the duplicate hash");
    await clickElement('.cw-recent button[aria-label="Toggle recent files"]',profile);
    await waitFor(()=>ev('!!document.querySelector(".cw-recent-children .cw-recent-row[data-recent-id]")'),"mobile recent expanded");
    await clickElement('.cw-recent button[aria-label="Toggle recent files"]',profile);
    await waitFor(()=>ev('!document.querySelector(".cw-recent-children")'),"mobile recent collapsed");
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-property-row")].some(x=>x.textContent.includes("cwverifyProperty"))'),"property key");
    await ev(`(()=>{const e=[...document.querySelectorAll(".cw-property-row")].find(x=>x.textContent.includes("cwverifyProperty"));e.querySelector(".cw-icon").click()})()`);
    await waitFor(()=>ev(`[...document.querySelectorAll("[data-nav-id]")].some(e=>e.dataset.navId==="property:cwverifyProperty\u0000child value")`),"property value");
    const indent=await ev(`(()=>{const x=e=>e.querySelector(".cw-custom-icon").getBoundingClientRect().left,find=id=>[...document.querySelectorAll("[data-nav-id]")].find(e=>e.dataset.navId===id);return {tags:[x(document.querySelector('[data-section=tags]')),x(find("tag:#cwverify")),x(find("tag:#cwverify/child")),x(find("tag:#cwverify/child/deep"))],props:[x(document.querySelector('[data-section=properties]')),x(find("property:cwverifyProperty")),x(find("property:cwverifyProperty\u0000child value"))]};})()`);
    for(const positions of Object.values(indent))for(let j=1;j<positions.length;j++)assert(Math.abs(positions[j]-positions[j-1]-16)<=1,"parent-child indent "+JSON.stringify(indent));
    await mkdir(join(vault,"Real tree","Child","Empty"),{recursive:true});await writeFile(join(vault,"Real tree","Child","Actual.md"),"# Actual\n");
    await waitFor(()=>ev('!!app.vault.getFolderByPath("Real tree/Child/Empty")&&!!app.vault.getFileByPath("Real tree/Child/Actual.md")'),"physical folders exist");
    await clickElement('[data-nav-id="physical:"]',profile);await waitFor(()=>ev('!!document.querySelector(".cw-physical-tree")'),"original directory tree");
    assert(await ev(`!!document.querySelector('.cw-physical-row[data-path="Compressed Workspace"]')&&!!document.querySelector('.cw-physical-row[data-path="Real tree"]')`));
    await clickElement('.cw-physical-row[data-path="Real tree"]',profile);
    await waitFor(()=>ev(`!!document.querySelector('.cw-physical-row[data-path="Real tree/Child"]')`),"nested physical folder");
    await clickElement('.cw-physical-row[data-path="Real tree/Child"]',profile);
    await waitFor(()=>ev(`!!document.querySelector('.cw-physical-row[data-path="Real tree/Child/Actual.md"]')`),"nested physical file");
    const real=await ev(`(()=>{const paths=["Real tree","Real tree/Child","Real tree/Child/Actual.md","Real tree/Child/Empty"];return paths.map(path=>{const e=[...document.querySelectorAll(".cw-physical-row")].find(e=>e.dataset.path===path);return {path,depth:Number(e.dataset.depth),x:e.querySelector(".cw-custom-icon").getBoundingClientRect().left,label:e.querySelector(".cw-nav-label").textContent};});})()`);
    assert.deepEqual(real.map(r=>r.depth),[0,1,2,2]);assert.equal(real[2].label,"Actual.md");assert.equal(real[3].label,"Empty");
    assert(Math.abs(real[1].x-real[0].x-16)<=1&&Math.abs(real[2].x-real[1].x-16)<=1);
    await clickElement('.cw-physical-row[data-path="Real tree/Child/Actual.md"]',profile);
    await waitFor(()=>ev('app.workspace.getActiveFile()?.path==="Real tree/Child/Actual.md"'),"open actual file");
    await navTo(f.project);
  });
  await step("Organization appearance, shortcuts and view preferences persist",async()=>{
    const f=fixtures[0];await navTo(f.project);
    await headerAction("organization","list",profiles[3],false);
    await waitFor(()=>ev('[...document.querySelectorAll(".menu-item-title")].some(e=>e.textContent==="Icon and color")'),"appearance menu");
    await ev('[...document.querySelectorAll(".menu-item-title")].find(e=>e.textContent==="Icon and color").closest(".menu-item").click()');
    await waitFor(()=>ev('!!document.querySelector(".cw-icon-grid button[aria-label=plane]")'),"icon chooser");
    await ev('document.querySelector(".cw-icon-grid button[aria-label=plane]").click();[...document.querySelectorAll(".cw-swatches button")].find(b=>b.getAttribute("aria-label")==="#3b82f6").click();[...document.querySelectorAll(".cw-swatches button")].find(b=>b.getAttribute("aria-label")==="Background #64748b").click();[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Apply").click()');
    await waitFor(()=>workspaceCall(`return store.collections.get(${JSON.stringify(f.project)}).icon==="plane"&&store.collections.get(${JSON.stringify(f.project)}).color==="#3b82f6";`),"appearance stored");
    await workspaceCall(`store.toggleShortcut("collection:"+${JSON.stringify(f.project)});store.setView("collection:"+${JSON.stringify(f.project)},{previewLines:3,titleLines:2,descendants:true});await store.flush();return true;`);
    const index=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
    assert(index.collections.find(c=>c.id===f.project).icon==="plane");
    assert.equal(index.collections.find(c=>c.id===f.project).backgroundColor,"#64748b");
    await ev('document.querySelector(".cw-workspace").classList.contains("cw-show-list")&&document.querySelector(".cw-list-heading .cw-icon").click()');
    await delay(250);
    const colors=await ev(`(()=>{const r=document.querySelector('.cw-collection-row[data-collection-id="'+${JSON.stringify(f.project)}+'"]');return {color:getComputedStyle(r.querySelector(".cw-nav-label")).color,icon:getComputedStyle(r.querySelector(".cw-custom-icon svg")).color,bg:getComputedStyle(r).backgroundColor,customBg:getComputedStyle(r).getPropertyValue("--cw-custom-background")};})()`);
    assert.equal(colors.color,"rgb(59, 130, 246)");assert.equal(colors.icon,colors.color);assert.equal(colors.customBg.trim(),"#64748b");
    await workspaceCall(`await store.resourceAppearance(${JSON.stringify(f.otherId)},{color:"#345678",backgroundColor:"#abcdef"});await store.flush();return true;`);
    const disk=JSON.parse(await readFile(join(vault,"Compressed Workspace","index.json"),"utf8"));
    assert.equal(disk.resources.find(r=>r.id===f.otherId).backgroundColor,"#abcdef");
    await navTo(f.project);
    assert(index.scopes.find(c=>c.id==="all").view.shortcutIds.includes("collection:"+f.project));
  });
  await step("Integrated shortcut executes a registered command exactly once",async()=>{
    const commandId="compressed-obsidian:host-test-shortcut";
    const path=await ev(`(async()=>{const p=app.plugins.plugins["compressed-obsidian"];window.__cwShortcutCalls=0;p.addCommand({id:"host-test-shortcut",name:"Host test shortcut",callback:()=>window.__cwShortcutCalls++});if(!p.linkService.discoverTargets().some(o=>o.target.kind==="command"&&o.target.commandId===${JSON.stringify(commandId)}))throw Error("command missing from target picker");return p.linkService.saveShortcut("Host test command","Compressed Workspace/links",{kind:"command",commandId:${JSON.stringify(commandId)}},null);})()`);
    await ev(`app.workspace.getLeaf("tab").openFile(app.vault.getFileByPath(${JSON.stringify(path)}))`);
    await waitFor(()=>ev("window.__cwShortcutCalls===1"),"shortcut command executed");
    await delay(600);
    assert.equal(await ev("window.__cwShortcutCalls"),1);
    assert.equal(JSON.parse(await readFile(join(vault,path),"utf8")).target.commandId,commandId);
  });
  await step("Existing vault migration rewrites links, deduplicates files and can restore backups",async()=>{
    const folder=join(vault,"Legacy project");await mkdir(folder,{recursive:true});await mkdir(join(folder,"Nested"),{recursive:true});
    const a='---\nrelated: "[[Legacy project/Nested/B]]"\n---\n# A\n\n[[Legacy project/Nested/B|B alias]]\n\n![[Legacy project/pic.png|100]]\n\n[Relative](Nested/B.md)\n\n![Image](pic-copy.png)\n\n`[[Keep code]]`\n';
    const b='# B\n\n[[Legacy project/A]]\n';
    const graph=JSON.stringify({nodes:[{id:"file",type:"file",file:"Legacy project/A.md",x:0,y:0,width:100,height:100}],edges:[]});
    const shortcut=JSON.stringify({format:"obsidian-link",version:1,target:{kind:"file",path:"Legacy project/A.md"},cover:"Legacy project/pic.png"});
    await writeFile(join(folder,"Launch.link"),shortcut);
    await writeFile(join(folder,"A.md"),a);await writeFile(join(folder,"Nested","B.md"),b);await writeFile(join(folder,"pic.png"),image);await writeFile(join(folder,"pic-copy.png"),image);await writeFile(join(folder,"Graph.canvas"),graph);
    await waitFor(()=>ev('app.metadataCache.getFileCache(app.vault.getFileByPath("Legacy project/A.md"))?.links?.length>0'),"legacy references indexed");
    const ids=await workspaceCall('return [store.resourceAt("Legacy project/A.md").id,store.resourceAt("Legacy project/Nested/B.md").id];');
    await command("migrate-vault");
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-action-page button")].some(b=>b.textContent==="Scan and preview")'),"migration page");
    await ev('[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Scan and preview").click()');
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-action-page button")].some(b=>b.textContent==="Start migration")'),"migration preview",30000);
    assert(await ev('document.querySelector(".cw-action-page").textContent.includes("Duplicates:")'));
    await ev('document.querySelector(".cw-action-page .checkbox-container").click()');
    await ev('[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Start migration").click()');
    await waitFor(()=>ev('!document.querySelector(".cw-action-page")'),"physical migration finished",60000).catch(async e=>{console.log("migration state",await ev('document.querySelector(".cw-action-page")?.textContent'),await ev('[...document.querySelectorAll(".notice")].map(n=>n.textContent)'));throw e;});
    const moved=await workspaceCall(`return [store.resources.get(${JSON.stringify(ids[0])}),store.resources.get(${JSON.stringify(ids[1])})];`);
    assert(moved.every(r=>r.path.startsWith("Compressed Workspace/notes/")));
    const migratedShortcut=JSON.parse(await readFile(join(folder,"Launch.link"),"utf8"));
    assert.equal(migratedShortcut.target.path,moved[0].path);
    assert(migratedShortcut.cover.startsWith("Compressed Workspace/"));
    assert((await readFile(join(vault,migratedShortcut.cover))).equals(image));
    const migrated=await readFile(join(vault,moved[0].path),"utf8");
    assert(migrated.includes("B alias")&&migrated.includes(moved[1].path.replace(/\.md$/,""))&&migrated.includes("`[[Keep code]]`")&&migrated.includes("compressed-id:"));
    assert(!(await readdir(folder)).includes("A.md"));
    const migratedFolder=await workspaceCall('return store.listCollections().find(c=>c.originalFolder==="Legacy project");');
    assert(migratedFolder.members.includes(ids[0]));
    const source=await workspaceCall(`return store.children(${JSON.stringify(ids[0])}).filter(r=>r.extension==="png");`);
    await waitFor(()=>workspaceCall(`return store.children(${JSON.stringify(ids[0])}).some(r=>r.extension==="png");`),"migrated image reference");
    const backupDir=join(vault,".compressed-workspace-recovery");
    const journals=await readdir(backupDir);const journal=JSON.parse(await readFile(join(backupDir,journals.at(-1),"journal.json"),"utf8"));
    assert.equal(journal.stage,"complete");assert(journal.entries.some(e=>e.oldPath==="Legacy project/pic-copy.png"&&e.duplicateOf));
    await command("migrate-vault");
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-action-page button")].some(b=>b.textContent==="Restore")'),"migration recovery entry");
    await ev('[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Restore").click()');
    await ev('[...document.querySelectorAll(".cw-action-page button")].find(b=>b.textContent==="Confirm rollback").click()');
    await waitFor(()=>ev('!document.querySelector(".cw-action-page")'),"migration rolled back",60000).catch(async e=>{console.log("rollback state",await ev('document.querySelector(".cw-action-page")?.textContent'),await ev('[...document.querySelectorAll(".notice")].map(n=>n.textContent)'));throw e;});
    assert.equal(await readFile(join(folder,"A.md"),"utf8"),a);assert.equal(await readFile(join(folder,"Nested","B.md"),"utf8"),b);assert.equal(await readFile(join(folder,"Graph.canvas"),"utf8"),graph);assert.equal(await readFile(join(folder,"Launch.link"),"utf8"),shortcut);assert((await readFile(join(folder,"pic-copy.png"))).equals(image));
  });
  await step("Integrated document previews and format-preserving edits",async()=>{
    await updateSettings({documentViewsEnabled:true,officePreviewMode:"basic"});
    console.log("Viewer registry",await ev('({registered:app.plugins.plugins["compressed-obsidian"].documentViews.registered,methods:Object.getOwnPropertyNames(Object.getPrototypeOf(app.viewRegistry))})'));
    const fixturesDir=join(vault,"Document tests");await mkdir(fixturesDir,{recursive:true});
    for(const [fmt,data] of exported)await writeFile(join(fixturesDir,"Example."+fmt),data);
    await writeFile(join(fixturesDir,"Example.txt"),"Plain text original");
    await writeFile(join(fixturesDir,"Example.html"),'<h1>HTML original</h1><script>parent.__unsafePreview=true</script>');
    const archive=new JSZip();archive.file("entry.txt","ZIP original");await writeFile(join(fixturesDir,"Example.zip"),await archive.generateAsync({type:"nodebuffer"}));
    const book=new JSZip();book.file("mimetype","application/epub+zip",{compression:"STORE"});book.file("META-INF/container.xml",'<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>');book.file("OEBPS/content.opf",'<package><manifest><item id="ch" href="chapter.xhtml"/></manifest><spine><itemref idref="ch"/></spine></package>');book.file("OEBPS/chapter.xhtml",'<html><body><h1>EPUB original</h1></body></html>');await writeFile(join(fixturesDir,"Example.epub"),await book.generateAsync({type:"nodebuffer"}));
    await writeFile(join(fixturesDir,"Example.rtf"),'{\\rtf1\\ansi RTF original}');
    const customPDF=new jsPDF();customPDF.text("PDF original",20,20);customPDF.addPage();customPDF.text("Second page",20,20);await writeFile(join(fixturesDir,"Example.pdf"),Buffer.from(customPDF.output("arraybuffer")));
    await waitFor(()=>ev('!!app.vault.getFileByPath("Document tests/Example.pdf")'),"document files indexed");
    const openDoc=async fmt=>{
      const path="Document tests/Example."+fmt;
      await ev(`(async()=>{const leaf=app.workspace.getLeaf(false);await leaf.setViewState({type:"compressed-document",active:true,state:{file:${JSON.stringify(path)}}});app.workspace.setActiveLeaf(leaf,{focus:false});})()`);
      await waitFor(()=>ev('!!document.querySelector(".workspace-leaf.mod-active .cdv-surface")&&!document.querySelector(".workspace-leaf.mod-active .cdv-toolbar button[aria-label=Edit]")?.disabled'),"document view "+fmt);
      await waitFor(()=>ev('document.querySelector(".workspace-leaf.mod-active .cdv-toolbar")?.hidden&&document.querySelector(".workspace-leaf.mod-active .cdv-toolbar-toggle")?.getAttribute("aria-expanded")==="false"'),"collapsed document toolbar "+fmt);
    };
    const press=label=>ev(`(()=>{const b=[...document.querySelectorAll(".workspace-leaf.mod-active .cdv-host button")].find(b=>b.getAttribute("aria-label")===${JSON.stringify(label)});if(b.closest(".cdv-toolbar")?.hidden)document.querySelector(".workspace-leaf.mod-active .cdv-toolbar-toggle").click();b.click()})()`);
    const edit=async(fmt,selector,replacement)=>{
      await openDoc(fmt);
      if(["docx","html","rtf","epub"].includes(fmt))await waitFor(()=>ev('!!document.querySelector(".workspace-leaf.mod-active .cdv-frame")'),"rendered preview "+fmt);
      assert.equal(await ev("window.__unsafePreview||false"),false);
      await press("Edit");
      await waitFor(()=>ev(`!!document.querySelector(${JSON.stringify(selector)})`),"editing control "+fmt);
      const contentEditable=await ev("document.querySelector("+JSON.stringify(selector)+").isContentEditable");
      if(contentEditable){
        await ev("(()=>{const e=document.querySelector("+JSON.stringify(selector)+");e.focus();const range=document.createRange();range.selectNodeContents(e);const selection=getSelection();selection.removeAllRanges();selection.addRange(range)})()");
        await send("Input.insertText",{text:replacement});
      }else await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(replacement)};e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
      await press("Save");
      await waitFor(()=>ev('document.querySelector(".workspace-leaf.mod-active .cdv-toolbar button[aria-label=Save]")?.disabled===true&&document.querySelector(".workspace-leaf.mod-active .cdv-toolbar button[aria-label=Edit]")?.disabled===false'),"saved "+fmt);
      await waitFor(()=>ev('!document.querySelector(".workspace-leaf.mod-active .cdv-status.cdv-error")'),"no save error "+fmt);
    };
    await edit("txt",".workspace-leaf.mod-active .cdv-source","Plain text changed");
    assert.equal(await readFile(join(fixturesDir,"Example.txt"),"utf8"),"Plain text changed");
    await edit("html",".workspace-leaf.mod-active .cdv-source","<h1>HTML changed</h1>");
    assert.equal(await readFile(join(fixturesDir,"Example.html"),"utf8"),"<h1>HTML changed</h1>");
    await edit("rtf",".workspace-leaf.mod-active .cdv-source",'{\\rtf1\\ansi RTF changed}');
    assert((await readFile(join(fixturesDir,"Example.rtf"),"utf8")).includes("RTF changed"));
    await edit("zip",".workspace-leaf.mod-active .cdv-source","ZIP changed");
    assert.equal(await (await JSZip.loadAsync(await readFile(join(fixturesDir,"Example.zip")))).file("entry.txt").async("string"),"ZIP changed");
    await edit("epub",".workspace-leaf.mod-active .cdv-source","<html><body><h1>EPUB changed</h1></body></html>");
    assert((await (await JSZip.loadAsync(await readFile(join(fixturesDir,"Example.epub")))).file("OEBPS/chapter.xhtml").async("string")).includes("EPUB changed"));
    if(exported.has("docx")){
      await edit("docx",".workspace-leaf.mod-active .cdv-word-paragraph[contenteditable=true],.workspace-leaf.mod-active .cdv-word-paragraph[contenteditable=plaintext-only],.workspace-leaf.mod-active .cdv-word-paragraph span[contenteditable]","Changed Word title");
      const docx=await JSZip.loadAsync(await readFile(join(fixturesDir,"Example.docx")));
      assert((await docx.file("word/document.xml").async("string")).includes("Changed Word title"));
      assert(docx.file("word/styles.xml")&&Object.keys(docx.files).some(n=>n.startsWith("word/media/")));
    }
    await openDoc("pdf");
    await press("Edit");await waitFor(()=>ev('document.querySelectorAll(".workspace-leaf.mod-active .cdv-page-row").length===2'),"PDF page controls");
    await press("Rotate");await press("Save");
    await waitFor(()=>ev('document.querySelector(".workspace-leaf.mod-active .cdv-toolbar button[aria-label=Save]")?.disabled===true&&document.querySelector(".workspace-leaf.mod-active .cdv-toolbar button[aria-label=Edit]")?.disabled===false'),"PDF saved");
    const {PDFDocument}=await import("pdf-lib");const doc=await PDFDocument.load(await readFile(join(fixturesDir,"Example.pdf")));assert.equal(doc.getPages()[0].getRotation().angle,90);
    await updateSettings({documentViewsEnabled:false});
    await waitFor(()=>ev('!app.workspace.getLeavesOfType("compressed-document").length&&!document.querySelector(".cdv-toolbar-toggle")'),"native handling restored without orphaned header actions");
    await updateSettings({documentViewsEnabled:true});
  });
  await step("Native sync settings, file restore, and exact workspace index recovery",async()=>{
    const p='app.plugins.plugins["compressed-obsidian"]',c=p+'.syncController';
    // Isolated remote server, with no real account credentials or user data.
    syncServer=createSyncServer({root:join(root,"sync-remote"),username:"host-test",password:"synthetic-password"});
    await new Promise(r=>syncServer.listen(0,"127.0.0.1",r));
    const url="http://127.0.0.1:"+syncServer.address().port+"/vault/test/";
    await ev(`(async()=>{const p=${p};await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,backupConfig:true,autoBackup:false,autoSync:false,url:${JSON.stringify(url)},username:"host-test",allowHttp:true}});await p.syncController.setCredentials("synthetic-password","synthetic encryption passphrase");await app.vault.create("Sync test.md","version one");await app.vault.create("Sync backlink.md","[[Sync test]]\\n\\n![[image.png]]");const store=p.workspaceController.store;const folder=store.createCollection("Backup identity","folder");store.addMembers(folder.id,[store.resourceFor(app.vault.getFileByPath("Sync test.md")).id]);await store.flush();window.__backupFolderId=folder.id;})()`);
    const initial=await ev(`${c}.backup()`);
    assert(initial.entries.some(e=>e.path==="vault/Sync test.md"));
    assert(initial.entries.some(e=>e.path==="config/app.json"));
    assert(initial.entries.every(e=>!e.path.includes("sync-store")&&!e.path.includes("workspace-mobile.json")));
    await ev(`(async()=>{const p=${p};await app.vault.modify(app.vault.getFileByPath("Sync test.md"),"version two");p.workspaceController.store.updateCollection(window.__backupFolderId,{title:"Changed identity"});await p.workspaceController.store.flush();})()`);
    assert.equal((await ev(`${c}.restore(${JSON.stringify(initial.id)},"vault/Sync test.md")`)).restored,1);
    assert.equal(await readFile(join(vault,"Sync test.md"),"utf8"),"version one");
    const restored=await ev(`${c}.restore(${JSON.stringify(initial.id)},"vault/Compressed Workspace/index.json")`);
    assert.equal(restored.restored,1,JSON.stringify(restored));
    assert.equal(await ev(`${p}.workspaceController.store.collections.get(window.__backupFolderId).title`),"Backup identity");
    const zip=await ev(`(async()=>Array.from(new Uint8Array(await ${c}.exportData(${JSON.stringify(initial.id)}))))()`);
    const archived=await JSZip.loadAsync(Uint8Array.from(zip));
    assert.equal(await archived.file("vault/Sync test.md").async("string"),"version one");
    await ev(`${c}.test()`);
    const sync=await ev(`${c}.sync()`);
    assert(sync.pushed>0&&sync.conflicts.length===0&&sync.errors.length===0,JSON.stringify(sync));
    const encrypted=await readFile(join(root,"sync-remote","test","head.json"),"utf8");
    assert(!encrypted.includes("Sync test.md")&&!encrypted.includes("version one"));
    const again=await ev(`${c}.sync()`);
    assert.equal(again.pushed,0);assert.equal(again.pulled,0);
    const versions=await ev(`${c}.remoteHistory()`);
    assert(versions.length>0);
    // Real second protocol client, real native Obsidian backlinks.
    const peer=new WebDavRepository(url,true,"host-test",{password:"synthetic-password",passphrase:"synthetic encryption passphrase"},async req=>{const r=await fetch(req.url,{method:req.method,headers:req.headers,body:req.body});return {status:r.status,headers:Object.fromEntries(r.headers),arrayBuffer:await r.arrayBuffer()};});
    await peer.check();let head=await peer.head();
    const initialEntry=head.entries.find(e=>e.path==="vault/Sync test.md");assert(initialEntry.id);
    const replace=async(path,newPath,content)=>{
      const old=head.entries.find(e=>e.path===path),data=textBytes(content),next={...old,path:newPath,hash:await sha256(data),size:data.byteLength};
      await peer.putBlob(next,data,head.salt);head.entries=head.entries.filter(e=>e.path!==path);head.entries.push(next);
      return next;
    };
    await replace("vault/Sync test.md","vault/Sync test.md","version three");
    await peer.commit(head,head.entries);const received=await ev(`${c}.sync()`);assert.equal(received.pulled,1,JSON.stringify(received));
    await waitFor(()=>ev('app.metadataCache.getFirstLinkpathDest("Sync test","Sync backlink.md")?.path==="Sync test.md"&&app.metadataCache.resolvedLinks["Sync backlink.md"]?.["Sync test.md"]>0'),"live backlink after update");
    assert.equal(await readFile(join(vault,"Sync test.md"),"utf8"),"version three");
    assert.equal(await ev('app.vault.getMarkdownFiles().filter(f=>f.basename==="Sync test").length'),1);
    assert.equal(await ev('app.vault.getMarkdownFiles().filter(f=>f.path.includes("sync-store")).length'),0);
    // Open original must defer BOTH paths, including linked-note edits.
    head=await peer.head();
    // Peer changes the actual workspace index as well. A distinct local
    // organization edit must survive the remote path update.
    const indexPath="vault/Compressed Workspace/index.json";
    const indexBefore=head.entries.find(e=>e.path===indexPath);
    const index=JSON.parse(new TextDecoder().decode(await peer.getBlob(indexBefore,head.salt)));
    const record=index.resources.find(r=>r.id===initialEntry.id);assert(record);
    record.path="Sync moved.md";record.updated+=1;
    await replace(indexPath,indexPath,JSON.stringify(index,null,2)+"\n");
    await ev(`(async()=>{const store=${p}.workspaceController.store;store.createCollection("Independent local edit","folder");await store.flush();})()`);

    await replace("vault/Sync test.md","vault/Sync moved.md","version four");
    await replace("vault/Sync backlink.md","vault/Sync backlink.md","[[Sync moved]]\n\n![[image.png]]");
    await peer.commit(head,head.entries);
    await open("Sync test.md");const deferred=await ev(`${c}.sync()`);
    assert(deferred.deferred.includes("vault/Sync test.md")&&deferred.deferred.includes("vault/Sync moved.md"),JSON.stringify(deferred));
    assert(await ev('!!app.vault.getFileByPath("Sync test.md")&&!app.vault.getFileByPath("Sync moved.md")'));
    assert.equal(await readFile(join(vault,"Sync backlink.md"),"utf8"),"[[Sync test]]\n\n![[image.png]]");
    // Close original and use native rename; no conflict copy enters cache.
    await ev('app.workspace.iterateAllLeaves(l=>{if(l.getViewState()?.state?.file==="Sync test.md")l.detach()});app.vault.setConfig("alwaysUpdateLinks",true)');
    const moved=await ev(`${c}.sync()`);assert.equal(moved.deferred.length,0,JSON.stringify(moved));assert.equal(moved.errors.length,0,JSON.stringify(moved));
    await waitFor(()=>ev('!!app.vault.getFileByPath("Sync moved.md")&&!app.vault.getFileByPath("Sync test.md")&&app.metadataCache.getFirstLinkpathDest("Sync moved","Sync backlink.md")?.path==="Sync moved.md"&&app.metadataCache.resolvedLinks["Sync backlink.md"]?.["Sync moved.md"]>0'),"native rename and backlink resolution");
    assert.equal(await readFile(join(vault,"Sync moved.md"),"utf8"),"version four");
    assert.equal(await ev(`${p}.workspaceController.store.resourceAt("Sync moved.md").id`),initialEntry.id);
    assert(await ev(`(()=>{const store=${p}.workspaceController.store,r=store.resourceAt("Sync moved.md");return store.references(r.id).some(x=>x.path==="Sync backlink.md")})()`));
    assert(await ev(`(()=>{const store=${p}.workspaceController.store;return [...store.collections.values()].some(c=>c.title==="Independent local edit")&&store.resources.get(${JSON.stringify(initialEntry.id)})?.path==="Sync moved.md";})()`),"independent workspace change and canonical resource path retained");
    // Historical restore of old name must modify live canonical file.
    const recovery=await ev(`${c}.restore(${JSON.stringify(initial.id)},"vault/Sync test.md")`);
    assert.equal(recovery.restored,1,JSON.stringify(recovery));
    assert.equal(await readFile(join(vault,"Sync moved.md"),"utf8"),"version one");
    assert(await ev('!app.vault.getFileByPath("Sync test.md")&&app.metadataCache.getFirstLinkpathDest("Sync moved","Sync backlink.md")?.path==="Sync moved.md"'));
    const imported=await ev(`(async()=>{const bytes=await ${c}.exportData(${JSON.stringify(initial.id)});return ${c}.importData(bytes)})()`);
    assert.deepEqual(imported.entries,initial.entries);
    await ev(`${c}.verify(${JSON.stringify(imported.id)})`);

    // Native settings and commands are available on the phone viewport.
    await command("sync-backup");await waitFor(()=>ev('!!document.querySelector(".compressed-sync-settings")'),"sync panel opens");
    await waitFor(()=>ev(`!${c}.busy`),"history read");
    assert(await ev('document.querySelector(".compressed-sync-settings").textContent.includes("WebDAV")'));
    const credentials=await ev('[...document.querySelectorAll(".compressed-sync-settings input[type=password]")].map(input=>({label:input.closest(".setting-item").querySelector(".setting-item-name").textContent,value:input.value}))');
    assert.equal(credentials.length,4,"sync and independent collaboration credential fields");
    assert.deepEqual(credentials.map(x=>x.label),Array.from({length:2},()=>["Password","Encryption passphrase"]).flat());
    assert(credentials.every(x=>x.value===""),"stored secrets are never rendered into settings inputs");
    await waitFor(()=>ev('(()=>{const e=document.querySelector(".compressed-sync-settings");if(!e)return false;const r=e.getBoundingClientRect();return r.width>100&&r.left>=-1&&r.right<=innerWidth+1})()'),"sync surface stable");
    const bounds=await ev(`(()=>{const e=document.querySelector(".compressed-sync-settings"),r=e.getBoundingClientRect();return {w:e.clientWidth,scroll:e.scrollWidth,left:r.left,right:r.right}})()`);
    assert(bounds.scroll<=bounds.w+2&&bounds.left>=-1&&bounds.right<=await ev("innerWidth")+1,JSON.stringify(bounds));
    assert(await ev('app.setting.tabContentContainer.contains(document.querySelector(".compressed-sync-settings")) && !document.querySelector(".compressed-sync-settings").closest(".cw-action-page")'));
    await ev("app.setting.close()");
    await waitFor(()=>ev('!document.querySelector(".compressed-sync-settings")'),"sync settings closed");
    await command("backup-settings");
    await waitFor(()=>ev('document.querySelector(".compressed-sync-settings")?.dataset.section==="backup"'),"independent backup page");
    const backupCredentials=await ev('[...document.querySelectorAll(".compressed-sync-settings input[type=password]")].map(input=>input.value)');
    assert.deepEqual(backupCredentials,["",""],"backup credential fields are independent and not populated");
    assert(!await ev('document.querySelector(".compressed-sync-settings").textContent.includes("Collaboration service")'));
    await ev("app.setting.close()");
    await waitFor(()=>ev('!document.querySelector(".compressed-sync-settings")'),"backup settings closed");
    // Reload the plugin and prove even a populated cache is not read until
    // an explicit job. Enable automatic scheduling, then disable within grace.
    await ev(`(async()=>{const p=${p};await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,autoBackup:true}});await app.plugins.disablePlugin("compressed-obsidian");await app.plugins.enablePlugin("compressed-obsidian");})()`);
    assert(await ev(`${c}.engine.state===undefined&&${c}.graceUntil>Date.now()`),"warm restart remains lazy inside grace interval");
    await ev(`(async()=>{const p=${p};await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,autoBackup:false,autoSync:false}});})()`);
    await new Promise(r=>syncServer.close(()=>r()));syncServer=undefined;
  });
  await step("Large vault list is virtualized and metadata recovery is non-destructive",async()=>{
    const folder=join(vault,"Perf");await mkdir(folder,{recursive:true});
    const t=performance.now();
    for(let i=0;i<1000;i+=100)await Promise.all(Array.from({length:100},(_,j)=>writeFile(join(folder,"Resource "+(i+j)+".md"),"# Resource "+(i+j)+"\n\nSummary text\n")));
    await waitFor(()=>workspaceCall('return store.all.filter(r=>r.path.startsWith("Perf/")).length===1000;'),"1000 real files indexed",30000);
    await showWorkspace();
    await ev(`(()=>{const root=document.querySelector(".cw-workspace");if(!root.classList.contains("cw-wide")&&root.classList.contains("cw-show-list"))root.querySelector(".cw-list-heading .cw-icon")?.click();[...root.querySelectorAll(".cw-nav-row")].find(e=>e.textContent.trim()==="All resources")?.click();})()`);
    await waitFor(()=>workspaceCall('return store.scope==="all";'),"all resources selected");
    await workspaceCall('store.setView("all",{mode:"list",filter:"Resource ",kind:"note",sort:"name",group:"none",scroll:0});return true;');
    await waitFor(()=>ev('document.querySelector(".cw-count")?.textContent.startsWith("1000 resources")&&document.querySelectorAll(".cw-resource").length>0'),"1000 result list");
    const rendered=await ev('document.querySelectorAll(".cw-resource").length');
    assert(rendered<80,"only viewport items rendered, actual "+rendered);
    await ev('document.querySelector(".cw-virtual-scroll").scrollTop=999999');
    await waitFor(()=>ev('[...document.querySelectorAll(".cw-resource-title")].some(e=>e.textContent==="Resource 999")'),"virtual list end reachable");
    console.log("Workspace real 1000-file fixture indexed and rendered in "+Math.round(performance.now()-t)+" ms; visible DOM rows "+rendered);
    await workspaceCall('await store.flush();return true;');
    const original=await ev('app.vault.read(app.vault.getFileByPath("Compressed Workspace/index.json"))');
    await ev('app.vault.modify(app.vault.getFileByPath("Compressed Workspace/index.json"),"invalid json")');
    await waitFor(()=>workspaceCall('return store.storageBlocked;'),"damaged index blocks mutations");
    assert(await workspaceCall('try{store.createCollection("Should not exist","folder");return false}catch{return true}'));
    await ev(`app.vault.modify(app.vault.getFileByPath("Compressed Workspace/index.json"),${JSON.stringify(original)})`);
    await waitFor(()=>workspaceCall('return !store.storageBlocked;'),"metadata restored");
    assert(await workspaceCall('return store.all.filter(r=>r.path.startsWith("Perf/")).length===1000;'));
  });

  console.log("PASS " + count + " real-host checks; mobile profiles use Obsidian's native emulation, not physical devices.");
} catch (error) {
  console.error(error);
  console.error(logs.slice(-10).join(""));
  process.exitCode = 1;
} finally {
  socket?.close();
  if(syncServer)await new Promise(r=>{syncServer.closeAllConnections();syncServer.close(()=>r());});
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* Already exited */ }
    await delay(500);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited */ }
  }
  if (process.env.KEEP_OBSIDIAN_TEST_VAULT === "1") console.log("Test vault retained at " + root);
  else await rm(root, { recursive: true, force: true });
}
