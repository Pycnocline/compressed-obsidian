import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSyncServer } from "../sync-server/server.mjs";

const executable = process.env.OBSIDIAN_TEST_EXECUTABLE;
if (!executable || process.platform !== "linux") {
  throw Error("Set OBSIDIAN_TEST_EXECUTABLE for the isolated Linux host");
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = async (fn, label, timeout = 30000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = String(error);
    }
    await sleep(120);
  }
  throw Error(label + " timed out: " + JSON.stringify(last));
};
const port = async () => {
  const s = createNetServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const n = s.address().port;
  await new Promise(r => s.close(r));
  return n;
};

const pid = "compressed-obsidian";
const appPlugin = 'app.plugins.plugins["compressed-obsidian"]';
const controller = appPlugin + ".syncController";
const root = await mkdtemp(join(tmpdir(), "compressed-gemini-host-"));
const exceptions = [];
const consoleErrors = [];
let syncServer, mockGemini, host;

try {
  // 1. Real sync-server with vault/gemini-vault/
  syncServer = createSyncServer({
    root: join(root, "remote"),
    accounts: [{ username: "alice", password: "alice-gemini-fixture", vaults: ["gemini-vault"] }],
  });
  await new Promise(r => syncServer.listen(0, "127.0.0.1", r));
  const vaultUrl = "http://127.0.0.1:" + syncServer.address().port + "/vault/gemini-vault/";
  const keyRes = await fetch(vaultUrl + "repository-key", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from("alice:alice-gemini-fixture").toString("base64"),
      "X-CW-Key": "1",
      "X-CW-Create": "1",
    },
  });
  assert.equal(keyRes.status, 200);
  const { key } = await keyRes.json();

  // 2. Local mock Web Gemini page for offline Electron <webview> injection testing.
  mockGemini = createHttpServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      '<!doctype html><html><body><rich-textarea><div id="composer" contenteditable="true" role="textbox" style="min-height:40px"></div></rich-textarea></body></html>',
    );
  });
  await new Promise(r => mockGemini.listen(0, "127.0.0.1", r));
  const mockGeminiUrl = "http://127.0.0.1:" + mockGemini.address().port + "/";

  // 3. Isolated Obsidian vault.
  const vault = join(root, "desktop", "vault");
  const config = join(root, "desktop", "config");
  const dir = join(vault, ".obsidian", "plugins", pid);
  const debug = await port();
  await mkdir(dir, { recursive: true });
  await mkdir(join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) {
    await copyFile(resolve("dist", file), join(dir, file));
  }
  await writeFile(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([pid]));
  await writeFile(join(vault, ".obsidian", "app.json"), JSON.stringify({ alwaysUpdateLinks: true, livePreview: true }));
  await writeFile(join(config, "obsidian", "obsidian.json"), JSON.stringify({ vaults: { test: { path: vault, ts: Date.now(), open: true } } }));
  await writeFile(join(vault, "Plan.md"), "# Phase 2 Plan\n\nAlpha line\n\nBeta line\n");

  const child = spawn(
    "xvfb-run",
    ["-a", "-s", "-screen 0 1600x1200x24", executable, "--no-sandbox", "--disable-gpu", "--remote-debugging-port=" + debug],
    { env: { ...process.env, XDG_CONFIG_HOME: config }, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  host = { child, logs: [] };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", d => {
      host.logs.push(String(d));
      if (host.logs.length > 30) host.logs.shift();
    });
  }

  const target = await wait(
    async () => (await (await fetch("http://127.0.0.1:" + debug + "/json/list", { signal: AbortSignal.timeout(3000) })).json())
      .find(t => t.type === "page" && t.url.startsWith("app://obsidian")),
    "Obsidian startup",
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  host.ws = ws;
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let serial = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === "Runtime.exceptionThrown") {
      const desc = m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "Unknown exception";
      exceptions.push(desc);
      host.logs.push("EXCEPTION: " + desc);
    } else if (m.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(m.params?.type)) {
      const entry = JSON.stringify(m.params.args?.map(a => a.value ?? a.description ?? a.type));
      if (m.params.type === "error") consoleErrors.push(entry);
      host.logs.push("CONSOLE " + m.params.type.toUpperCase() + ": " + entry);
    }
    const t = pending.get(m.id);
    if (!t) return;
    pending.delete(m.id);
    clearTimeout(t.timer);
    m.error ? t.reject(Error(JSON.stringify(m.error))) : t.resolve(m.result);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++serial;
    const timer = setTimeout(() => { pending.delete(id); rej(Error("CDP timeout " + method)); }, 30000);
    pending.set(id, { resolve: res, reject: rej, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = async expr => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const dismissMenu = async () => {
    await ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));document.querySelector('.menu')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));document.body.click()");
    await wait(() => ev("!document.querySelector('.menu')"), "menu dismissed", 5000).catch(() => undefined);
  };
  await send("Runtime.enable");

  await wait(() => ev("typeof app!=='undefined'&&app.workspace.layoutReady"), "Obsidian layout ready");
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(() => ev("!!" + appPlugin + "&&!!" + controller), "Plugin loaded");

  // Check 1: Desktop sync status pill lifecycle, menu, and native Sync deference.
  const pill = ".status-bar .compressed-desktop-sync-pill";
  const hasNativeSync = await ev("!!app.internalPlugins.getPluginById('sync')");
  const initialNativeEnabled = await ev("!!app.internalPlugins.getEnabledPluginById('sync')");
  if (hasNativeSync && initialNativeEnabled) {
    await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&el.hidden;})()`), "desktop sync pill hidden while native Sync enabled");
    await ev("app.internalPlugins.getPluginById('sync').disable(false)");
  }
  await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&el.hidden;})()`), "desktop sync pill hidden when off");
  await ev(`(async()=>{
    const p=${appPlugin};
    await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,url:${JSON.stringify(vaultUrl)},username:"alice",allowHttp:true,syncBackend:"selfhost",autoSync:false,liveSync:false,autoBackup:false,collaborationMode:"off",collaborationName:"Alice"}});
    await ${controller}.setCredentials("alice-gemini-fixture",${JSON.stringify(key)});
  })()`);
  await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&!el.hidden&&el.dataset.syncPhase==="pending";})()`), "desktop sync pill pending");
  const syncRes = await ev(`${controller}.sync()`);
  assert.deepEqual(syncRes.errors, []);
  await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&!el.hidden&&el.dataset.syncPhase==="synced"&&el.classList.contains("mod-success");})()`), "desktop sync pill synced");
  await ev(`document.querySelector(${JSON.stringify(pill)}).click()`);
  const syncMenu = await wait(() => ev(`[...document.querySelectorAll('.menu-item-title')].map(e=>e.textContent)`), "desktop sync pill menu");
  for (const label of ["Synchronize now", "Create backup now", "Sync details", "Synchronization settings", "Open Gemini sidebar"]) {
    assert.ok(syncMenu.some(item => item.includes(label)), "Missing sync menu item: " + label + " in " + JSON.stringify(syncMenu));
  }
  await dismissMenu();
  if (hasNativeSync) {
    await ev("app.internalPlugins.getPluginById('sync').enable(false)");
    await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&el.hidden;})()`), "pill hidden when native sync enabled");
    await ev("app.internalPlugins.getPluginById('sync').disable(false)");
    await wait(() => ev(`(()=>{const el=document.querySelector(${JSON.stringify(pill)});return !!el&&!el.hidden;})()`), "pill restored when native sync disabled");
  }
  console.log("PASS desktop sync pill lifecycle, menu, and native Sync deference");

  // Check 2: Dashboard quickbar and "gemini" card.
  await ev("app.commands.executeCommandById('workspace:new-tab')");
  const dash = ".workspace-leaf.mod-active .cwd-dashboard";
  await wait(() => ev(`!!document.querySelector(${JSON.stringify(dash + " .cwd-quickbar")})`), "dashboard quickbar visible");
  const dashCheck = await ev(`(()=>{
    const root=document.querySelector(${JSON.stringify(dash)});
    const h2=root.querySelector('.cwd-header h2');
    const qb=root.querySelector('.cwd-quickbar');
    const texts=[...qb.querySelectorAll('button')].map(b=>b.textContent);
    const sync=qb.querySelector('.cwd-quick-sync');
    return {above:h2.getBoundingClientRect().bottom<=qb.getBoundingClientRect().top+1,texts,phase:sync?.dataset.syncPhase};
  })()`);
  assert.equal(dashCheck.above, true, JSON.stringify(dashCheck));
  assert.ok(dashCheck.texts.includes("New note"), JSON.stringify(dashCheck));
  assert.ok(dashCheck.texts.includes("Today's note"), JSON.stringify(dashCheck));
  assert.ok(dashCheck.texts.includes("Gemini"), JSON.stringify(dashCheck));
  assert.equal(dashCheck.phase, "synced", JSON.stringify(dashCheck));

  const clickSelector = async selector => {
    await wait(() => ev(`!!document.querySelector(${JSON.stringify(selector)})`), "selector visible " + selector);
    await ev(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'nearest'})`);
    let previous;
    const point = await wait(async () => {
      const hit = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e?.getBoundingClientRect();if(!r)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()`);
      const stable = hit && previous && Math.abs(hit.x - previous.x) < 1 && Math.abs(hit.y - previous.y) < 1;
      previous = hit;
      return stable ? hit : false;
    }, "stable hit target " + selector);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
  };

  await clickSelector(dash + ' button[aria-label="Customize"]');
  await wait(() => ev(`!document.querySelector(${JSON.stringify(dash + " .cwd-quickbar")})`), "quickbar hidden in edit mode");
  await clickSelector(dash + ' button[aria-label="Add card"]');
  await wait(() => ev("!!document.querySelector('.cw-action-page select')"), "CardEditor open", 15000).catch(async err => {
    const diag = await ev("({activeLeaf:app.workspace.activeLeaf?.getViewState().type,activeDashAddBtn:!!document.querySelector('.workspace-leaf.mod-active .cwd-dashboard button[aria-label=\"Add card\"]'),rightIsDrawer:!!app.workspace.rightSplit?.containerEl?.classList.contains('workspace-drawer'),modals:document.querySelectorAll('.modal').length,actionPages:document.querySelectorAll('.cw-action-page').length,notices:[...document.querySelectorAll('.notice')].map(n=>n.textContent)})");
    throw Error(err.message + " DIAG=" + JSON.stringify(diag));
  });
  await ev(`(()=>{
    const s=document.querySelector('.cw-action-page select');
    s.value='gemini';
    s.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await clickSelector('.cw-action-page .cw-action-buttons button.mod-cta');
  await wait(() => ev(`!document.querySelector('.cw-action-page')&&${appPlugin}.editorSettings.dashboardCards.some(c=>c.kind==='gemini')`), "gemini card persisted");
  await clickSelector(dash + ' button[aria-label="Done"]');
  await wait(() => ev(`!!document.querySelector(${JSON.stringify(dash + ' [data-card-kind="gemini"] button')})`), "gemini card rendered");
  const geminiCardText = await ev(`document.querySelector(${JSON.stringify(dash + ' [data-card-kind="gemini"] button')}).textContent`);
  assert.ok(geminiCardText.includes("Open Gemini"), geminiCardText);
  const stored = JSON.parse(await readFile(join(vault, ".obsidian", "plugins", pid, "data.json"), "utf8"));
  assert.ok(stored.dashboardCards.some(c => c.kind === "gemini"));
  console.log("PASS dashboard quickbar and gemini card");

  // Check 3: Embedded Web Gemini <webview>, live collab dot, MCP prompt injection, and zoom controls.
  await ev(`(async()=>{
    const p=${appPlugin};
    await p.updateSettings({
      ...p.editorSettings,
      sync:{...p.editorSettings.sync,collaborationMode:"sync"},
      gemini:{...p.editorSettings.gemini,enabled:true,preset:"custom",customUrl:${JSON.stringify(mockGeminiUrl)},persistSession:true,showContextBar:true,zoomFactor:1},
    });
    const leaf=app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getFileByPath("Plan.md"),{state:{mode:"source",source:false}});
    app.workspace.setActiveLeaf(leaf,{focus:true});
  })()`);
  await wait(() => ev(`${controller}.collaborationFor("Plan.md")?.status==="online"&&${controller}.collaborationFor("Plan.md")?.adopted`), "Plan.md live collaboration online", 30000);
  await ev("app.commands.executeCommandById('compressed-obsidian:toggle-gemini')");
  await wait(() => ev("!!document.querySelector('.cw-gemini-view webview.cw-gemini-webview')"), "Gemini webview mounted");
  const wvInfo = await ev(`(()=>{
    const el=document.querySelector('.cw-gemini-view webview.cw-gemini-webview');
    const dot=document.querySelector('.cw-gemini-live-dot');
    const note=document.querySelector('.cw-gemini-note-label')?.textContent||'';
    return {partition:el?.getAttribute('partition'),src:el?.getAttribute('src'),live:dot?.dataset.live,note};
  })()`);
  assert.equal(wvInfo.partition, "persist:compressed-gemini", JSON.stringify(wvInfo));
  assert.equal(wvInfo.src, mockGeminiUrl, JSON.stringify(wvInfo));
  assert.equal(wvInfo.live, "true", JSON.stringify(wvInfo));
  assert.ok(wvInfo.note.includes("Plan"), JSON.stringify(wvInfo));

  await wait(
    () => ev(`(async()=>{
      const wv=document.querySelector('.cw-gemini-view webview.cw-gemini-webview');
      if(!wv||typeof wv.executeJavaScript!=='function')return false;
      try{return Boolean(await wv.executeJavaScript("!!document.querySelector('#composer')"));}catch{return false;}
    })()`),
    "webview mock Gemini composer ready",
    20000,
  );
  await ev(`(()=>{
    const btn=[...document.querySelectorAll('.cw-gemini-context-actions button')].find(b=>b.textContent==='MCP ref');
    if(!btn)throw Error('Missing MCP ref button');
    btn.click();
  })()`);
  const injected = await wait(
    () => ev(`(async()=>{
      const wv=document.querySelector('.cw-gemini-view webview.cw-gemini-webview');
      const text=await wv.executeJavaScript("document.querySelector('#composer')?.textContent||''");
      return text.includes('Plan.md')&&text.includes('gemini-vault')&&text.includes('read_note')?text:false;
    })()`),
    "MCP ref injected into Gemini composer",
    15000,
  );
  assert.match(injected, /Plan\.md/);
  assert.match(injected, /gemini-vault/);
  assert.match(injected, /read_note/);

  await ev(`document.querySelector('.cw-gemini-zoom-group button[aria-label="Zoom in"]').click()`);
  await wait(() => ev("document.querySelector('.cw-gemini-zoom-reset')?.textContent==='110%'"), "zoom in 110%");
  await ev(`document.querySelector('.cw-gemini-zoom-reset').click()`);
  await wait(() => ev("document.querySelector('.cw-gemini-zoom-reset')?.textContent==='100%'"), "zoom reset 100%");
  console.log("PASS embedded Web Gemini webview, live collab dot, MCP ref injection, and zoom");

  // Check 4: Interactive collaboration menu.
  await dismissMenu();
  await ev(`(()=>{const leaf=app.workspace.getLeavesOfType('markdown').find(l=>l.view?.file?.path==='Plan.md');if(leaf)app.workspace.setActiveLeaf(leaf,{focus:true});})()`);
  await wait(() => ev("!!document.querySelector('.status-bar .compressed-collab-indicator:not([hidden])')"), "collab indicator visible");
  await ev("document.querySelector('.status-bar .compressed-collab-indicator').click()");
  const collabMenu = await wait(() => ev("[...document.querySelectorAll('.menu-item-title')].map(e=>e.textContent)"), "collab menu opened");
  for (const label of ["Participants:", "Pause collaboration", "Send note to Gemini (MCP)", "Sync details", "Synchronization settings"]) {
    assert.ok(collabMenu.some(item => item.includes(label)), "Missing collab menu item: " + label + " in " + JSON.stringify(collabMenu));
  }
  await dismissMenu();
  console.log("PASS interactive collaboration menu");

  // Check 5: toggle-rich-editor command.
  await ev("app.commands.executeCommandById('compressed-obsidian:toggle-rich-editor')");
  await wait(() => ev(`${appPlugin}.editorSettings.enabled===false&&!document.querySelector('.workspace-leaf.mod-active .compressed-editor-active')&&!!document.querySelector('.workspace-leaf.mod-active .cm-editor')`), "toggled to native editor");
  await ev("app.commands.executeCommandById('compressed-obsidian:toggle-rich-editor')");
  await wait(() => ev(`${appPlugin}.editorSettings.enabled===true&&!!document.querySelector('.workspace-leaf.mod-active .compressed-editor-active')`), "toggled back to rich editor");
  console.log("PASS toggle-rich-editor command");

  assert.equal(exceptions.length, 0, "Uncaught exceptions:\n" + exceptions.join("\n"));
  assert.equal(consoleErrors.length, 0, "Console errors:\n" + consoleErrors.join("\n"));
  console.log("PASS Phase 2 real Obsidian Gemini host suite (0 exceptions, 0 console errors)");
} catch (error) {
  console.error("HOST LOGS:", host?.logs?.join("\n"));
  throw error;
} finally {
  host?.ws?.close();
  try { if (host?.child?.pid) process.kill(-host.child.pid, "SIGTERM"); } catch {}
  syncServer?.closeAllConnections();
  mockGemini?.closeAllConnections();
  if (syncServer) await new Promise(r => syncServer.close(r));
  if (mockGemini) await new Promise(r => mockGemini.close(r));
  await sleep(400);
  try { if (host?.child?.pid) process.kill(-host.child.pid, "SIGKILL"); } catch {}
  await rm(root, { recursive: true, force: true });
}
