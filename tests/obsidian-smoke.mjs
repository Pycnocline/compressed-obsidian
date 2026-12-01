import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, copyFile, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import { jsPDF } from "jspdf";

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
let child, socket;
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
  for(let i=0;i<profiles.length;i++) await writeFile(join(vault, "Insert-"+i+".md"), "Cursor before text\n\nEnd marker\n");
  await writeFile(join(vault, "Long.md"), Array.from({length:80}, (_,i)=>"Paragraph "+i+" with enough text to scroll.").join("\n\n")+"\n\nLast scroll marker\n");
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
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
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
    const response = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  await waitFor(() => ev("typeof app !== 'undefined' && !!app.workspace?.layoutReady"), "workspace");
  assert.equal(await ev("app.vault.adapter.getBasePath()"), vault, "must only test the disposable vault");
  await ev(`[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()`);
  await waitFor(() => ev(`!!app.plugins.plugins["${id}"]`), "plugin load");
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
  const layout = p => waitFor(() => ev(`(()=>{const t=document.querySelector(".workspace-leaf.mod-active .compressed-toolbar")||document.querySelector(".compressed-toolbar");const e=document.querySelector(".workspace-leaf.mod-active .compressed-note-content");if(!t||!e)return false;const r=t.getBoundingClientRect(),b=e.getBoundingClientRect(),s=t.parentElement;return r.width>0&&r.height>0&&r.left>=0&&r.right<=innerWidth+1&&b.width>0&&b.left>=0&&b.right<=innerWidth+1&&${p.phone ? 's.parentElement.classList.contains("view-header") && (()=>{const h=s.parentElement,l=h.querySelector(".view-header-left").getBoundingClientRect(),a=h.querySelector(".view-actions").getBoundingClientRect();return r.left>=l.right-1&&r.right<=a.left+1&&Math.abs((r.top+r.bottom)/2-(l.top+l.bottom)/2)<=2&&r.width>44&&t.scrollWidth>t.clientWidth})()' : 's.parentElement.classList.contains("view-header")'}&&${p.mobile ? 't.querySelector("button").getBoundingClientRect().height>=44' : 'true'};})()`), "toolbar layout " + p.name);
  const dismissNotices = async () => {
    await ev('[...document.querySelectorAll(".notice")].forEach(n=>n.click())');
    await waitFor(() => ev('!document.querySelector(".notice")'), "dismiss previous notices");
  };
  const tapToolbar = async (name, p) => {
    const point = await ev(`(()=>{const b=[...document.querySelectorAll(".compressed-toolbar button")].find(el=>el.getAttribute("aria-label")===${JSON.stringify(name)});if(!b)throw new Error("Missing toolbar button");const t=b.closest(".compressed-toolbar");t.scrollLeft+=b.getBoundingClientRect().left-t.getBoundingClientRect().left-(t.clientWidth-b.getBoundingClientRect().width)/2;const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const hit = await ev(`(()=>{const b=document.elementFromPoint(${point.x},${point.y});const t=document.querySelector(".compressed-toolbar");const target=[...t.querySelectorAll("button")].find(e=>e.getAttribute("aria-label")===${JSON.stringify(name)});return {matches:b?.closest("button")===target,hit:b?.outerHTML.slice(0,300),target:target.getBoundingClientRect().toJSON(),toolbar:t.getBoundingClientRect().toJSON(),scroll:t.scrollLeft,header:document.querySelector(".compressed-view-header")?.getBoundingClientRect().toJSON()}})()`);
    assert(hit.matches, "toolbar target is visible: " + JSON.stringify(hit));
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
  const clickElement=async (selector,p,index=0)=>{
    await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];if(!e)throw new Error("element not found");e.scrollIntoView({block:"nearest",inline:"nearest"});})()`);
    let previous=null;
    const point=await waitFor(async()=>{
      const hit=await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(selector)})[${index}];if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,visible:r.width>0&&r.height>0&&e.contains(document.elementFromPoint(x,y))};})()`);
      const stable=hit?.visible&&previous&&Math.abs(previous.x-hit.x)<1&&Math.abs(previous.y-hit.y)<1;
      previous=hit;
      return stable?{x:hit.x,y:hit.y}:false;
    },"stable click target "+selector);
    await clickPoint(point,p);
  };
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
    const metrics=await ev(`(()=>{const t=document.querySelector(".compressed-toolbar"),r=t.getBoundingClientRect(),slot=t.parentElement.getBoundingClientRect(),buttons=[...t.querySelectorAll("button")].filter(b=>b.getBoundingClientRect().left>=r.left-1&&b.getBoundingClientRect().right<=r.right+1).map(b=>({rect:b.getBoundingClientRect().toJSON(),line:getComputedStyle(b).lineHeight})),d=document.querySelector(".compressed-dismiss-keyboard").getBoundingClientRect(),s=document.querySelector(".compressed-note-scroll").getBoundingClientRect(),app=document.querySelector(".app-container").getBoundingClientRect();return {r:r.toJSON(),slot:slot.toJSON(),buttons,d:d.toJSON(),s:s.toJSON(),app:app.toJSON()};})()`);
    assert(metrics.buttons.length>0);
    for(const {rect} of metrics.buttons)assert(Math.abs((rect.top+rect.bottom-metrics.r.top-metrics.r.bottom)/2)<=2&&rect.top>=metrics.r.top-1&&rect.bottom<=metrics.r.bottom+1,JSON.stringify(metrics));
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
    await open("Long.md");
    await waitFor(async()=>{const m=await scrollMetrics();return m.scrollHeight-m.height>100;}, "long note must be scrollable");
    await ev('document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll").scrollTop=99999');
    const long=await scrollMetrics();
    assert(long.scrollTop>100&&Math.abs(long.scrollHeight-long.height-long.scrollTop)<=2,JSON.stringify(long));
    assert(await ev(`(()=>{const s=document.querySelector(".workspace-leaf.mod-active .compressed-note-scroll"),p=[...s.querySelectorAll(".compressed-note-content p")].at(-1),r=p.getBoundingClientRect(),b=s.getBoundingClientRect();return p.textContent.includes("Last scroll marker")&&r.bottom<=b.bottom+1&&r.top>=b.top})()`),"last paragraph visible at end");
    await open("Short.md"); await checkShort(); await open(original);
  };
  const exportFile = async (name, format) => {
    await command("export-note");
    await waitFor(() => ev('!!document.querySelector(".modal select")'), "export dialog");
    await ev(`(()=>{const modal=document.querySelector(".modal");const select=modal.querySelector("select");select.value=${JSON.stringify(format)};select.dispatchEvent(new Event("change",{bubbles:true}));[...modal.querySelectorAll("button")].find(b=>b.textContent==="Export").click();})()`);
    const output = await waitFor(async () => {
      const directories = await readdir(join(vault, "Exports")).catch(() => []);
      for (const dir of directories.filter(dir => dir === name || dir.startsWith(name + " ("))) {
        const path = join(vault, "Exports", dir, name + "." + format);
        try { const bytes = await readFile(path); if (bytes.length) return { bytes, dir }; } catch { /* export is still writing */ }
      }
      const error = await ev('[...document.querySelectorAll(".notice")].find(n=>n.textContent.includes("Could not export"))?.textContent');
      if (error) throw new Error(error);
      return false;
    }, "export " + format, 30000);
    await waitFor(() => ev('!document.querySelector(".modal select")'), "export dialog close");
    const { bytes, dir } = output;
    if (["docx", "epub", "zip"].includes(format)) {
      const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
      if (format === "docx") {
        const xml = await zip.file("word/document.xml")?.async("string");
        assert(xml?.includes("Heading"), "Word body");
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
      if (format === "html" || format === "md") assert(bytes.toString().includes("attachments/"), "portable attachment link");
    }
    if (format !== "zip" && format !== "epub") {
      const names = await readdir(join(vault, "Exports", dir, "attachments"));
      assert.equal(names.length, 1);
      assert((await readFile(join(vault, "Exports", dir, "attachments", names[0]))).equals(image));
    }
  };
  assert.equal(await ev('app.plugins.plugins["compressed-obsidian"].editorSettings.mobileToolbarPosition'), "keyboard");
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
      await waitFor(()=>ev('!!document.querySelector(".modal .setting-item-name") && document.querySelector(".modal").textContent.includes("From vault")'),"native image modal");
      assert(await ev('document.querySelector(".modal input[type=file]").accept==="image/*"'));
      await ev(`[...document.querySelectorAll(".modal button")].find(b=>b.textContent==="Choose").click()`);
      await waitFor(()=>ev('!!document.querySelector(".prompt input")'),"vault image picker");
      await ev(`(()=>{const i=document.querySelector(".prompt input");i.value="image.png";i.dispatchEvent(new Event("input",{bubbles:true}))})()`);
      await waitFor(()=>ev('!![...document.querySelectorAll(".suggestion-item")].find(e=>e.textContent.includes("image.png"))'),"image suggestion");
      await ev(`[...document.querySelectorAll(".suggestion-item")].find(e=>e.textContent.includes("image.png")).click()`);
      await waitFor(async()=> (await value()).includes("Cursor![[image.png]] before text"),"vault image inserted at original cursor");
      assert(await select("End marker",true));await delay(100);
      await tapToolbar("Insert attachment",profile);
      await waitFor(()=>ev('!!document.querySelector(".modal input[type=file]")'),"native attachment modal");
      const fileName="import-"+index+".txt";
      await ev(`(()=>{const input=document.querySelector(".modal input[type=file]"),dt=new DataTransfer();dt.items.add(new File(["test bytes"],${JSON.stringify(fileName)},{type:"text/plain"}));input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()`);
      await waitFor(async()=> {const v=await value();return /End marker!\[\[/.test(v)&&v.includes(fileName+"]]");},"imported attachment inserted at original cursor");
      const imported=await ev(`app.vault.getFiles().find(f=>f.name===${JSON.stringify(fileName)})?.path`);
      assert.equal(imported,"Attachments/"+fileName);
      assert.equal(await readFile(join(vault,imported),"utf8"),"test bytes");
      assert(await select("End marker",true));await delay(100);
      await tapToolbar("Insert image",profile);
      await waitFor(()=>ev('!!document.querySelector(".modal input[type=file]")'),"image import modal");
      const imageName="photo-"+index+".png";
      await ev(`(()=>{const input=document.querySelector(".modal input[type=file]"),dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(image.toString("base64"))}),c=>c.charCodeAt(0))],${JSON.stringify(imageName)},{type:"image/png"}));input.files=dt.files;input.dispatchEvent(new Event("change",{bubbles:true}))})()`);
      await waitFor(async()=> (await value()).includes(imageName+"]]"),"imported image link");
      const savedImage=await readFile(join(vault,"Attachments",imageName));
      assert(savedImage.equals(image),"imported image bytes preserved");
      assert(await select("before text"));await delay(100);
      await tapToolbar("Insert link",profile);
      await waitFor(()=>ev('!!document.querySelector(".modal input[type=url]")'),"native link modal");
      await ev(`(()=>{const i=document.querySelector(".modal input[type=url]");i.value="https://example.com";i.dispatchEvent(new Event("input",{bubbles:true}));[...document.querySelectorAll(".modal button")].find(b=>b.textContent==="Insert").click()})()`);
      await waitFor(async()=> (await value()).includes("[before text](https://example.com)"),"native link replaces selection");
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
      await waitFor(()=>ev('!!document.activeElement.closest(".compressed-code-body")'),"code focus after language change");
      if(profile.mobile)await ev('document.documentElement.style.removeProperty("--keyboard-height")');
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
  console.log("PASS " + count + " real-host checks; mobile profiles use Obsidian's native emulation, not physical devices.");
} catch (error) {
  console.error(error);
  console.error(logs.slice(-10).join(""));
  process.exitCode = 1;
} finally {
  socket?.close();
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* Already exited */ }
    await delay(500);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited */ }
  }
  if (process.env.KEEP_OBSIDIAN_TEST_VAULT === "1") console.log("Test vault retained at " + root);
  else await rm(root, { recursive: true, force: true });
}
