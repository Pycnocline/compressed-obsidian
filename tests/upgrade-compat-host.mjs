import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";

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
const freePort = async () => {
  const s = createNetServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const n = s.address().port;
  await new Promise(r => s.close(r));
  return n;
};
const sha256Hex = buf => createHash("sha256").update(buf).digest("hex");

const pid = "compressed-obsidian";
const appPlugin = 'app.plugins.plugins["compressed-obsidian"]';
const controller = appPlugin + ".syncController";
const root = await mkdtemp(join(tmpdir(), "compressed-upgrade-host-"));

async function launchObsidian(name, vaultSetup) {
  const vault = join(root, name, "vault");
  const config = join(root, name, "config");
  const dir = join(vault, ".obsidian", "plugins", pid);
  const debug = await freePort();
  await mkdir(dir, { recursive: true });
  await mkdir(join(config, "obsidian"), { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) {
    await copyFile(resolve("dist", file), join(dir, file));
  }
  await writeFile(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([pid]));
  await writeFile(join(vault, ".obsidian", "app.json"), JSON.stringify({ alwaysUpdateLinks: true, livePreview: true }));
  await writeFile(join(config, "obsidian", "obsidian.json"), JSON.stringify({ vaults: { test: { path: vault, ts: Date.now(), open: true } } }));
  await vaultSetup(vault, dir);

  const exceptions = [];
  const consoleErrors = [];
  const logs = [];
  const child = spawn(
    "xvfb-run",
    ["-a", "-s", "-screen 0 1600x1200x24", executable, "--no-sandbox", "--disable-gpu", "--remote-debugging-port=" + debug],
    { env: { ...process.env, XDG_CONFIG_HOME: config }, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", d => {
      logs.push(String(d));
      if (logs.length > 30) logs.shift();
    });
  }
  const target = await wait(
    async () => (await (await fetch("http://127.0.0.1:" + debug + "/json/list", { signal: AbortSignal.timeout(3000) })).json())
      .find(t => t.type === "page" && t.url.startsWith("app://obsidian")),
    "Obsidian startup (" + name + ")",
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let serial = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === "Runtime.exceptionThrown") {
      exceptions.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "Unknown exception");
    } else if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
      consoleErrors.push(JSON.stringify(m.params.args?.map(a => a.value ?? a.description ?? a.type)));
    } else if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result);
    }
  };
  const send = (method, params = {}) => new Promise((r, j) => {
    const id = ++serial;
    pending.set(id, { resolve: r, reject: j });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  await send("Runtime.enable");
  await wait(() => evaluate("typeof app !== 'undefined' && app.workspace.layoutReady"), "Obsidian layout ready (" + name + ")");
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "Trust author and enable plugins")?.click(); void 0');
  try {
    await wait(() => evaluate(`Boolean(${appPlugin} && ${controller})`), "plugin ready (" + name + ")");
  } catch (err) {
    console.error("Startup diagnostics (" + name + "):", { exceptions, consoleErrors, logs });
    throw err;
  }
  const close = async () => {
    try { ws.close(); } catch {}
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    await sleep(300);
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  };
  return { vault, dir, evaluate, exceptions, consoleErrors, logs, close };
}

let legacyV2Server, futureServer, host1, host2;

try {
  // Simulated v2 server: file sync v1 works, WS probe/collab are v2.
  const v2Objects = new Map();
  const v2Key = randomBytes(32).toString("hex");
  let v2CollabAuthAttempts = 0;
  legacyV2Server = createHttpServer(async (req, res) => {
    const route = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (route === "/v1/version") {
      const body = Buffer.from(JSON.stringify({ version: "0.16.26", protocol: 1 }));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      res.end(body);
      return;
    }
    const m = /^\/vault\/legacy\/(.+)$/.exec(route);
    if (!m) { res.writeHead(404); res.end(); return; }
    const name = m[1];
    if (name === "repository-key" && req.method === "POST") {
      const body = Buffer.from(JSON.stringify({ version: 1, key: v2Key }));
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      res.end(body);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const cur = v2Objects.get(name);
      if (!cur) { res.writeHead(404); res.end(); return; }
      if (req.headers["if-none-match"] === cur.tag) { res.writeHead(304, { ETag: cur.tag }); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": cur.data.length, ETag: cur.tag });
      res.end(req.method === "HEAD" ? undefined : cur.data);
      return;
    }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const data = Buffer.concat(chunks);
      const cur = v2Objects.get(name);
      if (req.headers["if-none-match"] === "*" && cur) { res.writeHead(412); res.end(); return; }
      if (req.headers["if-match"] && cur?.tag !== req.headers["if-match"]) { res.writeHead(412); res.end(); return; }
      const tag = '"' + sha256Hex(data) + '"';
      v2Objects.set(name, { data, tag });
      res.writeHead(cur ? 204 : 201, { ETag: tag });
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      v2Objects.delete(name);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });
  const v2Wss = new WebSocketServer({ noServer: true });
  legacyV2Server.on("upgrade", (req, socket, head) => {
    if (req.url === "/vault/legacy/realtime") {
      v2Wss.handleUpgrade(req, socket, head, ws => v2Wss.emit("connection", ws));
    } else socket.destroy();
  });
  v2Wss.on("connection", ws => {
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.mode === "probe") {
        ws.send(JSON.stringify({ type: "probe-ok", version: 2 }));
        return;
      }
      if (msg.mode === "collab") {
        v2CollabAuthAttempts++;
        ws.send(JSON.stringify({ type: "error", message: "Upgrade the collaboration plugin to protocol 2" }));
        ws.close(1008, "Protocol rejected");
      }
    });
  });
  await new Promise(r => legacyV2Server.listen(0, "127.0.0.1", r));
  const v2VaultUrl = "http://127.0.0.1:" + legacyV2Server.address().port + "/vault/legacy/";

  // Simulated future server: X-CW-Server-Protocol: 2 must block ALL PUT writes.
  let futurePuts = 0;
  futureServer = createHttpServer((req, res) => {
    if (req.method === "PUT") futurePuts++;
    const body = Buffer.from(JSON.stringify({ version: 2 }));
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": body.length,
      "X-CW-Server-Version": "9.0.0",
      "X-CW-Server-Protocol": "2",
      "X-CW-Collab-Protocol": "4",
      "X-CW-Min-Collab-Protocol": "4",
    });
    res.end(body);
  });
  await new Promise(r => futureServer.listen(0, "127.0.0.1", r));
  const futureVaultUrl = "http://127.0.0.1:" + futureServer.address().port + "/vault/future/";

  // Test 1: Legacy v1 data.json + legacy v2 collaboration/ artifacts upgrade cleanly.
  const legacyHash = "b".repeat(64);
  host1 = await launchObsidian("legacy-upgrade", async (vault, dir) => {
    await writeFile(join(dir, "data.json"), JSON.stringify({
      workspaceTwoColumnWidth: 640,
      dashboardCards: [{ id: "c1", kind: "new", title: "Quick", target: "", wide: false }],
    }));
    const collabDir = join(dir, "collaboration");
    await mkdir(collabDir, { recursive: true });
    await writeFile(join(collabDir, legacyHash + ".state"), "legacy-v2-state-content");
    await writeFile(join(collabDir, "paused.json"), JSON.stringify([["Legacy.md", "Legacy.md"]]));
    await writeFile(join(vault, "Legacy.md"), "# Legacy\n\nProtected content\n");
    await writeFile(join(vault, "NoteA.md"), "# Note A\n\nSynced against v2 server\n");
    await writeFile(join(vault, "NoteB.md"), "# Note B\n\nSecond note\n");
  });

  await wait(async () => {
    const raw = await readFile(join(host1.dir, "data.json"), "utf8");
    return JSON.parse(raw).settingsVersion === 2;
  }, "data.json migration to v2");
  const migratedData = JSON.parse(await readFile(join(host1.dir, "data.json"), "utf8"));
  assert.equal(migratedData.settingsVersion, 2);
  assert.equal(migratedData.workspaceTwoColumnWidth, 640);
  assert.equal(migratedData.dashboardCards[0].title, "Quick");
  const v1Backup = JSON.parse(await readFile(join(host1.dir, "data.v1-backup.json"), "utf8"));
  assert.equal(v1Backup.settingsVersion, undefined);
  assert.equal(v1Backup.workspaceTwoColumnWidth, 640);

  await host1.evaluate(`${controller}.loadPaused().then(() => true)`);
  const archivedCache = await readFile(join(host1.dir, "collaboration", "legacy-v2", legacyHash + ".state"), "utf8");
  assert.equal(archivedCache, "legacy-v2-state-content");
  const pausedBackup = JSON.parse(await readFile(join(host1.dir, "collaboration", "legacy-v2", "paused.v2.json"), "utf8"));
  assert.deepEqual(pausedBackup, [["Legacy.md", "Legacy.md"]]);
  const migrationMarker = JSON.parse(await readFile(join(host1.dir, "collaboration", "v3", "migration.json"), "utf8"));
  assert.equal(migrationMarker.archivedV2Caches, 1);
  assert.equal(migrationMarker.legacyPausedCount, 1);
  assert.equal(await host1.evaluate(`${controller}.paused.has("Legacy.md")`), true);

  // Test 2: v3 client <-> old v2 server skew (file sync works, collab enters incompatible without retry storm).
  await host1.evaluate(`(async () => {
    const cfg = {
      ...${appPlugin}.editorSettings.sync,
      syncBackend: "selfhost",
      url: ${JSON.stringify(v2VaultUrl)},
      username: "alice",
      allowHttp: true,
      initialSyncMode: "create",
      collaborationMode: "sync",
      showCollaborationStatus: true,
    };
    await ${appPlugin}.updateSettings({ ...${appPlugin}.editorSettings, sync: cfg });
    await ${controller}.setCredentials("alice-pw", "");
  })()`);

  const syncReport = await host1.evaluate(`${controller}.sync().then(r => ({ pushed: r.pushed, errors: r.errors.length, phase: ${controller}.fileSyncStatus.phase }))`);
  assert.equal(syncReport.errors, 0);
  assert.equal(syncReport.phase, "synced");
  assert.ok(syncReport.pushed >= 1);

  await wait(() => host1.evaluate(`Boolean(${controller}.serverCapabilities?.version === "0.16.26")`), "fallback /v1/version probe");

  // Open NoteA.md to trigger real collaboration join against the v2 server.
  await host1.evaluate(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath("NoteA.md")); void 0`);
  await wait(() => host1.evaluate(`${controller}.collaborationStatus("NoteA.md").state === "incompatible"`), "incompatible status on NoteA.md");
  assert.equal(v2CollabAuthAttempts, 1, "should hit v2 collab server exactly once");
  assert.equal(await host1.evaluate(`${controller}.paused.has("NoteA.md")`), false, "NoteA.md must not stay paused");
  assert.equal(await host1.evaluate(`${controller}.autoJoinFailures.size`), 0, "no backoff retry entries");

  // Opening NoteB.md must NOT trigger a second WS attempt.
  await host1.evaluate(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath("NoteB.md")); void 0`);
  await sleep(700);
  assert.equal(v2CollabAuthAttempts, 1, "no repeated WS collab attempts on second note");

  const pillState = await host1.evaluate(`document.querySelector(".compressed-collab-indicator")?.getAttribute("data-state")`);
  assert.equal(pillState, "incompatible");

  // Test retry menu item exists when clicking the pill.
  await host1.evaluate(`document.querySelector(".compressed-collab-indicator")?.click(); void 0`);
  const hasRetryMenu = await wait(() => host1.evaluate(`Array.from(document.querySelectorAll(".menu-item-title")).some(el => /Retry compatibility check|重新检测兼容性/.test(el.textContent || ""))`), "retry menu item");
  assert.equal(hasRetryMenu, true);
  await host1.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); document.body.click(); void 0`);

  // Sync settings page displays the compatibility warning.
  await host1.evaluate(`app.commands.executeCommandById("compressed-obsidian:sync-backup"); void 0`);
  await wait(() => host1.evaluate(`Array.from((app.setting?.tabContentContainer ?? document).querySelectorAll(".compressed-sync-status .mod-warning")).some(el => /collaboration protocol|实时协作协议/i.test(el.textContent || ""))`), "sync settings compat warning");
  await host1.evaluate(`app.setting?.close(); void 0`);

  // Test 3: Future server (X-CW-Server-Protocol: 2) hard-stops sync with 0 PUTs.
  const futureErr = await host1.evaluate(`(async () => {
    const cfg = {
      ...${appPlugin}.editorSettings.sync,
      syncBackend: "selfhost",
      url: ${JSON.stringify(futureVaultUrl)},
      username: "alice",
      allowHttp: true,
      autoSync: true,
      liveSync: true,
      initialSyncMode: "merge",
      collaborationMode: "off",
    };
    await ${appPlugin}.updateSettings({ ...${appPlugin}.editorSettings, sync: cfg });
    await ${controller}.setCredentials("alice-pw", "");
    return "";
  })().catch(e => String(e))`);
  await wait(() => host1.evaluate("!" + controller + ".busy"), "idle after future server rejection");
  assert.match(futureErr, /protocol|Update the plugin/i);
  assert.equal(futurePuts, 0, "future server must receive zero PUT writes");
  assert.equal(await host1.evaluate(`${controller}.serverCompatibility.fileSyncBlocked`), true);
  assert.equal(await host1.evaluate(`Boolean(${controller}.versionWatch)`), false);

  assert.deepEqual(host1.exceptions, [], "host1 exceptions: " + host1.exceptions.join("\n"));
  assert.deepEqual(host1.consoleErrors, [], "host1 console errors: " + host1.consoleErrors.join("\n"));

  // Test 4: Future data.json (settingsVersion: 99) is backed up and preserved across updateSettings().
  host2 = await launchObsidian("future-settings", async (_vault, dir) => {
    await writeFile(join(dir, "data.json"), JSON.stringify({
      settingsVersion: 99,
      lastPluginVersion: "9.0.0",
      futureExperimental: { keep: true },
      workspaceTwoColumnWidth: 600,
    }));
  });
  await wait(async () => {
    try {
      await readFile(join(host2.dir, "data.future-v99.backup.json"), "utf8");
      return true;
    } catch { return false; }
  }, "data.future-v99.backup.json created");
  await host2.evaluate(`${appPlugin}.updateSettings({ ...${appPlugin}.editorSettings, workspaceTwoColumnWidth: 620 }); void 0`);
  await wait(async () => {
    const raw = JSON.parse(await readFile(join(host2.dir, "data.json"), "utf8"));
    return raw.workspaceTwoColumnWidth === 620;
  }, "future data.json updated");
  const preservedFuture = JSON.parse(await readFile(join(host2.dir, "data.json"), "utf8"));
  assert.equal(preservedFuture.settingsVersion, 99);
  assert.equal(preservedFuture.lastPluginVersion, "9.0.0");
  assert.deepEqual(preservedFuture.futureExperimental, { keep: true });
  assert.deepEqual(host2.exceptions, [], "host2 exceptions: " + host2.exceptions.join("\n"));
  assert.deepEqual(host2.consoleErrors, [], "host2 console errors: " + host2.consoleErrors.join("\n"));

  console.log("PASS real Obsidian 1.16.2 upgrade & version skew integration suite");
} finally {
  if (host1) await host1.close();
  if (host2) await host2.close();
  if (legacyV2Server) { legacyV2Server.closeAllConnections(); await new Promise(r => legacyV2Server.close(r)); }
  if (futureServer) { futureServer.closeAllConnections(); await new Promise(r => futureServer.close(r)); }
  await rm(root, { recursive: true, force: true });
}
