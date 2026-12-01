import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, copyFile, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import JSZip from "jszip";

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
