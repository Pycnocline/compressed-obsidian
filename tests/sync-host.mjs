import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp,mkdir,writeFile,copyFile,readFile,rm,stat} from "node:fs/promises";
import {createServer} from "node:net";
import {createServer as createHttpServer} from "node:http";
import {WebSocketServer,WebSocket as RelaySocket} from "ws";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import JSZip from "jszip";
import {officeFixtures} from "./office-fixtures.mjs";
import {createAgentServer} from "../agent-server/server.mjs";
import {createSyncServer} from "../sync-server/server.mjs";
const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE for the isolated Linux host");
const root=await mkdtemp(join(tmpdir(),"compressed-sync-pair-")),hosts=[];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,timeout=30000)=>{
  const end=Date.now()+timeout;let last;
  while(Date.now()<end){try{last=await fn();if(last)return last;}catch(e){last=String(e);}await sleep(120);}
  throw Error(label+" timed out: "+JSON.stringify(last));
};
const port=async()=>{const s=createServer();await new Promise(r=>s.listen(0,"127.0.0.1",r));const n=s.address().port;await new Promise(r=>s.close(r));return n;};
const pid="compressed-obsidian",fixture="compressed-sync-test-fixture";
const manifest={id:fixture,name:"Sync test fixture",version:"1.0.0",minAppVersion:"1.8.7",author:"Test fixture",description:"Isolated test only",isDesktopOnly:false};
const fixtureCode='module.exports=class extends require("obsidian").Plugin{async onload(){this.loadedData=await this.loadData()}}';
const appPlugin='app.plugins.plugins["compressed-obsidian"]',controller=appPlugin+".syncController",store=appPlugin+".workspaceController.store";
let server,count=0;
async function step(name,fn){if(process.env.DISABLE_ONLY==="1"&&!name.startsWith("Disabling synchronization")||process.env.TOOLBAR_ONLY==="1"&&!name.startsWith("Registered toolbar commands")||process.env.MOBILE_SEARCH_ONLY==="1"&&!name.startsWith("Logical search and mobile tags")||process.env.WORKSPACE_HIERARCHY_ONLY==="1"&&!name.startsWith("Workspace hierarchy")||process.env.WORKSPACE_FIX_ONLY==="1"&&!name.startsWith("Workspace migration and IME")||process.env.AGENT_ONLY==="1"&&!name.startsWith("Agent collaboration")||process.env.OFFICE_RENDER_ONLY==="1"&&!name.startsWith("Continuous document reader")||process.env.ONBOARDING_ONLY==="1"&&!name.startsWith("First connection")||process.env.THEME_ONLY==="1"&&!name.startsWith("Theme compatibility")||process.env.ISSUES_ONLY==="1"&&!name.startsWith("Synchronization issues")||process.env.DRAFT_ONLY==="1"&&!name.startsWith("Early local edits")||process.env.EDITOR_RECOVERY_ONLY==="1"&&!name.startsWith("Mobile editor recovery")||process.env.FEATURE_ONLY==="1"&&!name.startsWith("Custom new tab")||process.env.PHYSICAL_ONLY==="1"&&!name.startsWith("Original directory")||process.env.DOCUMENT_ONLY==="1"&&!name.startsWith("Local Office")||process.env.OFFICIAL_ONLY==="1"&&!name.startsWith("Official community")||process.env.LIVE_ONLY==="1"&&!name.startsWith("Automatic near-real-time")||process.env.COLLAB_ONLY==="1"&&!name.startsWith("Rich-text")||process.env.PEER_ONLY==="1"&&!name.startsWith("Direct WebRTC"))return;await fn();console.log("PASS "+name);count++;}
async function launch(name,mobile,initial=true,vaultName="vault"){
  const vault=join(root,name,vaultName),config=join(root,name,"config"),dir=join(vault,".obsidian","plugins",pid);let debug=await port();
  await mkdir(dir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["main.js","manifest.json","styles.css"])await copyFile(resolve("dist",file),join(dir,file));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([pid]));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({alwaysUpdateLinks:true,livePreview:true}));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  // The two clients have completely separate vaults, caches, credentials,
  // plugin state and Electron renderer processes.
  if(initial)await writeFile(join(vault,"Start.md"),"Initial shared note\n");
  const start=()=>spawn("xvfb-run",["-a","-s","-screen 0 1600x1200x24",executable,"--no-sandbox","--disable-gpu","--remote-debugging-port="+debug],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  const host={child:start(),vault,logs:[]};hosts.push(host);
  const logChild=()=>{for(const stream of [host.child.stdout,host.child.stderr])stream.on("data",d=>{host.logs.push(String(d));if(host.logs.length>20)host.logs.shift();});};
  logChild();
  const connect=async()=>{
    host.ws?.close();
    const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+debug+"/json/list",{signal:AbortSignal.timeout(3000)})).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),name+" startup");
    const ws=new WebSocket(target.webSocketDebuggerUrl);host.ws=ws;
    await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
    let serial=0;const pending=new Map();
    ws.onclose=()=>{for(const task of pending.values()){clearTimeout(task.timer);task.reject(Error("CDP closed"));}pending.clear();};
    ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.method==="Runtime.exceptionThrown"||m.method==="Runtime.consoleAPICalled"&&["error","warning"].includes(m.params?.type)){host.logs.push(JSON.stringify(m.params).slice(0,5000));if(host.logs.length>40)host.logs.shift();}const task=pending.get(m.id);if(!task)return;pending.delete(m.id);clearTimeout(task.timer);m.error?task.reject(Error(JSON.stringify(m.error))):task.resolve(m.result);};
    const send=(method,params={},timeout=30000)=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},timeout);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
    host.send=send;
    host.ev=async(expression,timeout=30000)=>{const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true},timeout);if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
  };
  await connect();
  const ev=(...args)=>host.ev(...args);
  await wait(()=>ev("typeof app!=='undefined'&&app.workspace.layoutReady"),name+" ready");
  assert.equal(await ev("app.vault.adapter.getBasePath()"),vault);
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev("!!"+appPlugin),name+" plugin loaded");
  if(mobile){
    await sleep(1500);
    await ev("app.emulateMobile(true)");
    await sleep(500);
    await wait(()=>ev("typeof app!=='undefined'&&app.isMobile&&app.workspace.layoutReady&&!!"+appPlugin,5000),name+" mobile layout ready",45000);
    await host.send("Emulation.setDeviceMetricsOverride",{width:402,height:874,screenWidth:402,screenHeight:874,deviceScaleFactor:1,mobile:true});
    await host.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});
  }
  await wait(()=>ev("!!"+controller+"&&app.workspace.layoutReady"),name+" controller after layout");
  return host;
}
const expression=(body)=>"(async()=>{"+body+"})()";
const settings=(host,patch)=>host.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,..."+JSON.stringify(patch)+"}});"));
const sync=async host=>{
  const r=await host.ev(controller+".sync()");assert.deepEqual(r.errors,[],JSON.stringify(r));return r;
};
const modify=(host,path,text)=>host.ev(expression("await app.vault.modify(app.vault.getFileByPath("+JSON.stringify(path)+"),"+JSON.stringify(text)+");"));
const disk=(host,path)=>readFile(join(host.vault,path),"utf8");
const close=(host,path)=>host.ev("app.workspace.iterateAllLeaves(l=>{if(l.getViewState()?.state?.file==="+JSON.stringify(path)+")l.detach()})");
const assertClean=r=>{assert.deepEqual(r.conflicts,[],JSON.stringify(r));assert.deepEqual(r.deferred,[],JSON.stringify(r));};
try{
  server=createSyncServer({root:join(root,"remote"),enableGc:true,turn:process.env.TURN_TEST_URL?{urls:[process.env.TURN_TEST_URL],secret:process.env.TURN_TEST_SECRET}:undefined,accounts:[{username:"desktop",password:"desktop-fixture",vaults:["shared","peer-fixture","replicated-fixture","onboard-fixture","onboard-empty","agent-fixture"],gc:true},{username:"phone",password:"phone-fixture",vaults:["shared","peer-fixture","replicated-fixture","onboard-fixture","onboard-empty","agent-fixture"]},{username:"backup",password:"backup-fixture",vaults:["archive"]}]});
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const url="http://127.0.0.1:"+server.address().port+"/vault/shared/";
  const keyResponse=await fetch(url+"repository-key",{method:"POST",headers:{Authorization:"Basic "+Buffer.from("desktop:desktop-fixture").toString("base64"),"X-CW-Key":"1","X-CW-Create":"1"}});assert.equal(keyResponse.status,200);const phrase=(await keyResponse.json()).key;assert.match(phrase,/^[a-f0-9]{64}$/);
  const a=await launch("desktop",false),b=await launch("phone",true);
  for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
    await wait(()=>host.ev("!!"+controller),username+" sync controller");
    await settings(host,{url,username,allowHttp:true,syncBackend:"selfhost",autoSync:false,autoBackup:false});
    await host.ev(controller+'.setCredentials('+JSON.stringify(username+"-fixture")+','+JSON.stringify(phrase)+')');
    await close(host,"Start.md");
  }
  if(process.env.OFFICIAL_ONLY==="1")await step("Official community plugin is installed from a real versioned release on the receiving device",async()=>{
    const id="obsidian-show-file-path",version="0.5.2";
    // Obsidian strips the inline source map and appends /* nosourcemap */.
    const expectedSha="36ed4e9ed126cd088b3930883d579c838e7b9dea898c120b6dc7a2295ad65793";
    await a.ev(expression("const p="+controller+".source.profiles,release=await p.official("+JSON.stringify(id)+","+JSON.stringify(version)+");if(!await app.plugins.installPlugin(release.repo,"+JSON.stringify(version)+",release.manifest))throw Error('Native installation failed');if(app.plugins.enabledPlugins.has("+JSON.stringify(id)+"))await app.plugins.disablePluginAndSave("+JSON.stringify(id)+")"));
    await settings(a,{profilePlugins:[id],profileData:false});
    assertClean(await sync(a));assertClean(await sync(b));
    assert(!await b.ev("!!app.plugins.getPluginManifest("+JSON.stringify(id)+")"));
    await settings(b,{profilePlugins:[id],profileData:false});
    assertClean(await sync(b));
    for(const host of [a,b]){
      const pluginDir=join(host.vault,".obsidian","plugins",id);
      const bytes=await readFile(join(pluginDir,"main.js")),digest=Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex");
      assert.equal(digest,expectedSha);
      assert.equal(JSON.parse(await readFile(join(pluginDir,"manifest.json"),"utf8")).version,version);
      assert(!await host.ev("app.plugins.enabledPlugins.has("+JSON.stringify(id)+")"));
    }
  });
  await step("Two actual Obsidian processes sync a new managed note, attachment, and workspace collection",async()=>{
    await a.ev(expression("const s="+store+";await s.ready;const c=s.createCollection('Shared organization','folder');const f=await s.createNote('Canonical note','collection:'+c.id,'first\\nsecond\\nthird\\n');window.__note=f.path;window.__id=s.resourceFor(f).id;s.addMembers(c.id,[window.__id]);await app.vault.create('Legacy.md','legacy body\\n');await app.vault.create('Reference.md','[[Legacy]]\\n\\n[['+f.path+'|Canonical note]]');await app.vault.createBinary('Test.bin',new Uint8Array([1,2,3,4]).buffer);await s.flush()"));
    assertClean(await sync(a));
    const received=await sync(b);assertClean(received);assert(received.pulled>=4);
    const path=await a.ev("window.__note"),id=await a.ev("window.__id");
    await wait(()=>b.ev("!!app.vault.getFileByPath("+JSON.stringify(path)+")&&"+store+".resourceAt("+JSON.stringify(path)+")?.id==="+JSON.stringify(id)),"canonical resource on phone");
    assert.equal(await disk(b,path),await disk(a,path));
    assert.deepEqual([...await readFile(join(b.vault,"Test.bin"))],[1,2,3,4]);
    assert(await b.ev("[..."+store+".collections.values()].some(c=>c.title==='Shared organization'&&c.members.includes("+JSON.stringify(id)+"))"));
    await wait(()=>b.ev('app.metadataCache.getFirstLinkpathDest("Legacy","Reference.md")?.path==="Legacy.md"'),"initial backlink");
    assertClean(await sync(b));assertClean(await sync(a));
  });
  await step("Independent edits of one live note converge without creating conflict files",async()=>{
    const path=await a.ev("window.__note"),original=await disk(a,path);
    await modify(a,path,original.replace("first","FIRST"));
    await modify(b,path,original.replace("third","THIRD"));
    assertClean(await sync(a));const result=await sync(b);assertClean(result);assert.equal(result.merged,1);
    assertClean(await sync(a));
    assert.equal(await disk(a,path),await disk(b,path));assert((await disk(b,path)).includes("FIRST\nsecond\nTHIRD"));
    assert(await b.ev("app.vault.getMarkdownFiles().filter(f=>f.path==="+JSON.stringify(path)+").length===1&&app.vault.getMarkdownFiles().every(f=>!f.path.includes('sync-store'))"));
  });
  await step("Native rename defers both paths while open and keeps backlinks on the current identity",async()=>{
    await b.ev(expression("await app.vault.create('LocalReference.md','[[Legacy]]')"));
    await wait(()=>b.ev('app.metadataCache.getFirstLinkpathDest("Legacy","LocalReference.md")?.path==="Legacy.md"'),"local unsynchronized backlink");
    const historical=await b.ev(controller+".backup()");
    await b.ev(expression("await app.workspace.getLeaf(false).openFile(app.vault.getFileByPath('Legacy.md'),{state:{mode:'source',source:false}})"));
    await a.ev(expression("await app.fileManager.renameFile(app.vault.getFileByPath('Legacy.md'),'Renamed.md')"));
    await modify(a,"Renamed.md","changed after native rename\n");
    assertClean(await sync(a));
    const deferred=await sync(b);assert(deferred.deferred.includes("vault/Legacy.md")&&deferred.deferred.includes("vault/Renamed.md"),JSON.stringify(deferred));
    assert(await b.ev('!!app.vault.getFileByPath("Legacy.md")&&!app.vault.getFileByPath("Renamed.md")'));
    assert.equal(deferred.pushed,0,"do not publish links to a remote path whose rename has not applied locally");
    await close(b,"Legacy.md");
    const received=await sync(b);assertClean(received);
    await wait(()=>b.ev('!!app.vault.getFileByPath("Renamed.md")&&!app.vault.getFileByPath("Legacy.md")&&app.metadataCache.getFirstLinkpathDest("Renamed","Reference.md")?.path==="Renamed.md"'),"moved backlink");
    assert((await disk(b,"Reference.md")).includes("[[Renamed]]"));
    assertClean(await sync(a));
    assert((await disk(a,"LocalReference.md")).includes("[[Renamed]]"));
    assert(!await a.ev('!!app.vault.getFileByPath("Legacy.md")'));
    assert.equal(await disk(b,"Renamed.md"),"changed after native rename\n");
    const restored=await b.ev(controller+".restore("+JSON.stringify(historical.id)+", 'vault/Legacy.md')");
    assert.equal(restored.restored,1,JSON.stringify(restored));
    assert.equal(await disk(b,"Renamed.md"),"legacy body\n");
    assert(!await b.ev('!!app.vault.getFileByPath("Legacy.md")'));
    assert(await b.ev('app.metadataCache.getFirstLinkpathDest("Renamed","Reference.md")?.path==="Renamed.md"'));
    assertClean(await sync(b));assertClean(await sync(a));
  });
  await step("Synchronization issues remain actionable on mobile and unrelated managed notes download",async()=>{
    const old="Issue-protected.md",next="Issue-renamed.md",fresh="Issue-independent.md";
    for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
      await settings(host,{url,username,syncBackend:"selfhost",collaborationMode:"off",autoSync:false,liveSync:false,mergeNotes:false});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
    }
    const create=(host,path,body)=>host.ev(expression("await app.vault.create("+JSON.stringify(path)+","+JSON.stringify(body)+")"));
    await create(a,old,"protected original\n");
    assertClean(await sync(a));assertClean(await sync(b));
    // Model a persisted interrupted session, not a fabricated conflict.
    await b.ev(expression("const c="+controller+";await c.loadPaused();await c.engine.protectNote("+JSON.stringify("vault/"+old)+");c.paused.set("+JSON.stringify(old)+","+JSON.stringify(old)+");await c.persistPaused()"));
    await a.ev(expression("await app.fileManager.renameFile(app.vault.getFileByPath("+JSON.stringify(old)+"),"+JSON.stringify(next)+")"));
    const managed=await a.ev(expression("const s="+store+";await s.ready;const f=await s.createNote('Issue-independent managed', 'all', 'independent body\\n');await s.flush();return f.path"));
    assertClean(await sync(a));
    const deferred=await sync(b);
    assert(deferred.deferred.includes("vault/"+old)&&deferred.deferred.includes("vault/"+next),JSON.stringify(deferred));
    assert.equal(deferred.deferredDetails.find(d=>d.path==="vault/"+old)?.reason,"collaboration");
    assert.equal(deferred.deferredDetails.find(d=>d.path==="vault/"+next)?.related,"vault/"+old);
    assert(await b.ev("!!app.vault.getFileByPath("+JSON.stringify(managed)+")"),"independent managed note is present even while a rename is protected");
    assert((await disk(b,managed)).includes("independent body"));
    assert.equal(deferred.conflicts.length,0,JSON.stringify(deferred));
    assert.equal(await b.ev(controller+".fileSyncStatus.phase"),"pending");
    const page="document.querySelector('.compressed-sync-settings[data-section=issues]')";
    await b.ev("app.commands.executeCommandById('compressed-obsidian:sync-issues')");
    await wait(()=>b.ev("!!"+page),"dedicated mobile issues settings page");
    await wait(()=>b.ev(page+".textContent.includes('Pending changes')&&"+page+".textContent.includes('collaboration')&&"+page+".textContent.includes('Issue-protected.md')"),"specific protected reason and path");
    const click=(title,root=page)=>b.ev("(()=>{const e=[...("+root+").querySelectorAll('button')].find(e=>e.textContent==="+JSON.stringify(title)+");if(!e||e.disabled)return false;e.click();return true})()");
    assert(await b.ev("(()=>{const row=[...("+page+").querySelectorAll('.setting-item')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Workspace index');return row?.textContent.includes('Automatically follows the related note')&&[...row.querySelectorAll('button')].some(b=>b.textContent==='Back up and sync')})()"),"dependent index explains and offers the same recovery action");
    assert(await click("Back up and sync"));
    await wait(()=>b.ev("!![...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"),"release confirmation");
    assert(await click("Confirm","[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"));
    await wait(()=>b.ev("!!app.vault.getFileByPath("+JSON.stringify(next)+")&&!app.vault.getFileByPath("+JSON.stringify(old)+")&&!"+controller+".busy"),"release and rename applied",30000);
    const postRelease=await b.ev(controller+".report");console.log("Post release",JSON.stringify(postRelease));assert.equal(postRelease.deferred.length,0,JSON.stringify(postRelease));
    await wait(()=>b.ev(page+".textContent.includes('No unresolved synchronization issues')"),"issues list cleared");
    for(const keep of ["local","cloud"]){
      const path=JSON.stringify(next);
      await modify(b,next,"local candidate "+keep+"\n");
      await b.ev(expression("const c="+controller+";c.paused.set("+path+","+path+");await c.persistPaused()"));
      await modify(a,next,"cloud candidate "+keep+"\n");assertClean(await sync(a));
      await sync(b);
      const label=keep==="local"?"Replace cloud with local":"Replace local with cloud";
      await wait(()=>b.ev(page+".textContent.includes("+JSON.stringify(label)+")"),"explicit replacement controls");
      assert(await click(label));
      const modal="[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))";
      await wait(()=>b.ev("!!"+modal),"replacement confirmation");
      assert(await click("Confirm",modal));
      await wait(()=>b.ev("!"+controller+".busy&&!"+controller+".paused.has("+path+")&&"+controller+".report.deferred.length===0"),"replacement acknowledged");
      assertClean(await sync(a));assertClean(await sync(b));
      for(const host of [a,b])assert.equal(await disk(host,next),keep+" candidate "+keep+"\n");
    }
    // Create a true overlapping ordinary-sync conflict and resolve it via
    // the visible version-review and keep-remote controls.
    await modify(a,next,"remote conflicting replacement\n");await modify(b,next,"local conflicting replacement\n");
    assertClean(await sync(a));
    const conflict=await sync(b);assert(conflict.conflicts.some(c=>c.path==="vault/"+next),JSON.stringify(conflict));
    assert.equal(await b.ev(controller+".fileSyncStatus.phase"),"conflict");
    await wait(()=>b.ev(page+".textContent.includes('Conflicts (1)')"),"real conflict appears on the issues page");
    assert(await click("View versions"));
    await wait(()=>b.ev("!!document.querySelector('.compressed-conflict-preview')&&document.querySelector('.compressed-conflict-preview').textContent.includes('remote conflicting replacement')&&document.querySelector('.compressed-conflict-preview').textContent.includes('local conflicting replacement')"),"both real file versions shown");
    assert(await click("Keep remote"));
    await wait(()=>b.ev("!![...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"),"resolution confirmation");
    assert(await click("Confirm","[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"));
    await wait(async()=> (await disk(b,next))==="remote conflicting replacement\n"&&await b.ev("!"+controller+".busy&&"+controller+".report.conflicts.length===0"),"keep remote action completes",30000);
    assert(await b.ev(expression("return (await "+controller+".list()).some(s=>s.reason==='before-sync')")),"safety backup retained");
    // Resolve structural conflicts through the same user-visible controls.
    await modify(b,next,"local edit during rename\n");
    const moved="Issue-renamed-again.md";
    await a.ev(expression("await app.fileManager.renameFile(app.vault.getFileByPath("+JSON.stringify(next)+"),"+JSON.stringify(moved)+")"));
    await modify(a,moved,"remote renamed body\n");
    assertClean(await sync(a));
    let grouped=await sync(b);
    assert(grouped.conflicts.some(c=>c.group&&c.path==="vault/"+next)&&grouped.conflicts.some(c=>c.group&&c.path==="vault/"+moved),JSON.stringify(grouped));
    await wait(()=>b.ev(page+".textContent.includes('Related path conflict')"),"group displayed");
    assert(await click("Keep remote group"));
    await wait(()=>b.ev("!![...document.querySelectorAll('.modal-container .modal button')].find(e=>e.textContent==='Confirm')"),"group confirmation");
    assert(await click("Confirm","[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"));
    await wait(()=>b.ev("!"+controller+".busy&&!!app.vault.getFileByPath("+JSON.stringify(moved)+")&&!app.vault.getFileByPath("+JSON.stringify(next)+")"),"native group move",30000);
    assert.equal(await disk(b,moved),"remote renamed body\n");
    assertClean(await sync(b));assertClean(await sync(a));
    assert(await b.ev(expression("const rows=await "+controller+".list();return rows.some(s=>s.reason==='conflict-local')&&rows.some(s=>s.reason==='conflict-remote')")),"both conflict snapshots retained");
    const collision="Issue-folder-collision";
    await a.ev(expression("await app.vault.create("+JSON.stringify(collision)+",'remote flat file')"));
    await b.ev(expression("await app.vault.createFolder("+JSON.stringify(collision)+");await app.vault.create("+JSON.stringify(collision+"/child.txt")+",'local child')"));
    assertClean(await sync(a));
    grouped=await sync(b);
    assert(grouped.conflicts.some(c=>c.group&&c.path==="vault/"+collision)&&grouped.conflicts.some(c=>c.group&&c.path==="vault/"+collision+"/child.txt"),JSON.stringify(grouped));
    await wait(()=>b.ev(page+".textContent.includes('Related path conflict')"),"folder conflict displayed");
    assert(await click("Keep remote group"));
    await wait(()=>b.ev("!![...document.querySelectorAll('.modal-container .modal button')].find(e=>e.textContent==='Confirm')"),"folder confirmation");
    assert(await click("Confirm","[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"));
    await wait(()=>b.ev("!"+controller+".busy"),"folder resolution job",30000);
    const folderReport=await b.ev(controller+".report");assert.deepEqual(folderReport.errors,[],JSON.stringify(folderReport));assert.deepEqual(folderReport.deferred,[],JSON.stringify(folderReport));
    assert.equal(await disk(b,collision),"remote flat file");
    assertClean(await sync(b));assertClean(await sync(a));
    console.log("PASS grouped rename and file/folder collision resolved through mobile issue controls");
    // Restore a missing protected file from remote without publishing a deletion.
    await create(a,fresh,"recover missing file\n");assertClean(await sync(a));assertClean(await sync(b));
    await b.ev(expression("const c="+controller+";await c.engine.protectNote("+JSON.stringify("vault/"+fresh)+");c.paused.set("+JSON.stringify(fresh)+","+JSON.stringify(fresh)+");await c.persistPaused();await app.vault.trash(app.vault.getFileByPath("+JSON.stringify(fresh)+"),false)"));
    const missing=await sync(b);assert(missing.deferred.includes("vault/"+fresh));
    await wait(()=>b.ev(page+".textContent.includes('Recover missing file')"),"missing file recovery button");
    assert(await click("Recover missing file"));
    await wait(()=>b.ev("!![...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"),"missing file confirmation");
    assert(await click("Confirm","[...document.querySelectorAll('.modal-container .modal')].find(e=>[...e.querySelectorAll('button')].some(b=>b.textContent==='Confirm'))"));
    await wait(async()=>await b.ev("!!app.vault.getFileByPath("+JSON.stringify(fresh)+")&&!"+controller+".busy")&&(await disk(b,fresh))==="recover missing file\n","verified missing file recovered",30000);
    assert.equal(await disk(a,fresh),await disk(b,fresh));
    assert((await b.ev(expression("return (await (await "+controller+".remote()).head()).entries.some(e=>e.path==="+JSON.stringify("vault/"+fresh)+")"))),"remote file not deleted");
    await b.ev("app.setting.close()");
    // A brand-new note joins a room before its initial file synchronization.
    // Other devices must be able to discover it without ending the room.
    const newRoom=await a.ev(expression("const s="+store+";const f=await s.createNote('New active collaboration', 'all', 'first room body\\n');await s.flush();return f.path"));
    const room=controller+".collaborationFor("+JSON.stringify(newRoom)+")";
    const open=(host,mode="source")=>host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+JSON.stringify(newRoom)+"),{state:{mode:"+JSON.stringify(mode)+",source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});"));
    await settings(a,{collaborationMode:"sync"});await open(a);
    await wait(()=>a.ev(room+"?.adopted&&"+room+"?.confirmed"),"new unsynced room ready");
    assert(await a.ev(controller+".paused.has("+JSON.stringify(newRoom)+")"),"room protection active");
    assertClean(await sync(a));assertClean(await sync(b));
    assert((await disk(b,newRoom)).includes("first room body"));
    assert(await a.ev(room+"?.adopted"),"initial file publication must not end the room");
    await settings(b,{collaborationMode:"sync"});
    await open(b,"preview");
    await wait(()=>b.ev("document.querySelector('.compressed-collab-indicator-phone:not([hidden])')?.textContent.includes('reading')"),"reading mode explains how to join");
    const readingWidth=await b.ev("document.querySelector('.compressed-collab-indicator-phone').getBoundingClientRect().width");
    await b.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'header'});"));
    await open(b);
    await wait(()=>b.ev(room+"?.adopted&&"+room+"?.members.length===2"),"new room discovered and joined");
    await wait(()=>b.ev("(()=>{const e=document.querySelector('.compressed-collab-indicator-phone:not([hidden])');return e?.dataset.state==='online'&&e.textContent.includes('2 online')&&e.getBoundingClientRect().width>0})()"),"top-toolbar mode still shows collaboration status");
    await b.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'keyboard'});"));
    await wait(()=>b.ev("document.querySelector('.compressed-collab-indicator-phone:not([hidden])')?.dataset.state==='online'"),"keyboard-toolbar mode shows status");
    await sleep(200);
    const editingWidth=await b.ev("document.querySelector('.compressed-collab-indicator-phone').getBoundingClientRect().width");
    assert(Math.abs(readingWidth-editingWidth)<=2,"actual collaboration width changed between reading and editing: "+readingWidth+" -> "+editingWidth);
    for(const host of [a,b])await host.ev("window.titleRoom="+room);
    await a.ev(expression("const title=document.querySelector('.workspace-leaf.mod-active .inline-title.cw-logical-title');title.click();const field=title.querySelector('.cw-title-input');field.value='Renamed live title';field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))"));
    await wait(async()=>[await disk(a,newRoom),await disk(b,newRoom)].every(md=>md.includes("Renamed live title")&&md.includes("first room body")&&md.includes("New active collaboration")),"live title and aliases reach both hosts",10000);
    for(const host of [a,b])assert(await host.ev(room+"===window.titleRoom&&window.titleRoom.adopted&&window.titleRoom.members.length===2"),"same collaboration session after title change");
    for(const host of [a,b]){
      await close(host,newRoom);
      await wait(()=>host.ev("!"+room+"&&!"+controller+".paused.has("+JSON.stringify(newRoom)+")"),"new room safely closed");
      await settings(host,{collaborationMode:"off",mergeNotes:true});
    }
    assertClean(await sync(a));assertClean(await sync(b));
  });
  await step("Unapproved plugin profile is inert; approved installation and config reload use native host methods",async()=>{
    const createFixture=expression("const dir=app.vault.configDir+'/plugins/"+fixture+"',a=app.vault.adapter;await a.mkdir(dir);await a.write(dir+'/manifest.json',"+JSON.stringify(JSON.stringify(manifest))+");await a.write(dir+'/main.js',"+JSON.stringify(fixtureCode)+");await a.write(dir+'/data.json','{\"value\":1}');await app.plugins.loadManifest(dir);await app.plugins.enablePluginAndSave("+JSON.stringify(fixture)+");await app.plugins.saveConfig()");
    await a.ev(createFixture);
    await settings(a,{profilePlugins:[fixture],profileData:true});
    assertClean(await sync(a));assertClean(await sync(b));
    assert(await b.ev("!app.plugins.getPluginManifest("+JSON.stringify(fixture)+")&&!app.plugins.enabledPlugins.has("+JSON.stringify(fixture)+")"));
    const available=await b.ev(controller+".remotePlugins()");assert(available.includes(fixture));
    // Replace only external release retrieval with a synthetic fixture.
    // Actual Obsidian manifest load, enable, disable, config persistence and
    // plugin reloading are exercised; no third-party code is executed.
    await b.ev(expression("const m="+JSON.stringify(manifest)+",id="+JSON.stringify(fixture)+",host=app.plugins,original=host.installPlugin.bind(host);"+controller+".source.profiles.official=async(i,v)=>{if(i!==id||v!==m.version)throw Error('unexpected release');return {repo:'test/fixture',manifest:m}};host.installPlugin=async(repo,v,manifest)=>{if(manifest.id!==id)return original(repo,v,manifest);const dir=app.vault.configDir+'/plugins/'+id,a=app.vault.adapter;if(!await a.exists(dir))await a.mkdir(dir);await a.write(dir+'/manifest.json',JSON.stringify(m));await a.write(dir+'/main.js',"+JSON.stringify(fixtureCode)+");await host.loadManifest(dir);return true}"));
    await settings(b,{profilePlugins:[fixture],profileData:true});
    assertClean(await sync(b));
    assert(await b.ev("app.plugins.enabledPlugins.has("+JSON.stringify(fixture)+")&&app.plugins.plugins["+JSON.stringify(fixture)+"]?.loadedData?.value===1"));
    for(const host of [a,b])await settings(host,{autoSync:true,liveSync:true,pollSeconds:2,syncMinutes:60});
    await wait(()=>Promise.all([a,b].map(host=>host.ev(controller+".pluginFingerprint!==undefined&&!"+controller+".busy"))).then(x=>x.every(Boolean)),"plugin metadata polling ready",45000);
    await a.ev(expression("await app.plugins.plugins["+JSON.stringify(fixture)+"].saveData({value:2})"));
    await wait(()=>b.ev("app.plugins.plugins["+JSON.stringify(fixture)+"]?.loadedData?.value===2"),"automatic plugin configuration synchronization",30000);
    await a.ev(expression("await app.plugins.disablePluginAndSave("+JSON.stringify(fixture)+");await app.plugins.saveConfig()"));
    await wait(()=>b.ev("!app.plugins.enabledPlugins.has("+JSON.stringify(fixture)+")&&!app.plugins.plugins["+JSON.stringify(fixture)+"]"),"automatic plugin disable synchronization",30000);
    await a.ev(expression("await app.plugins.enablePluginAndSave("+JSON.stringify(fixture)+");await app.plugins.saveConfig()"));
    await wait(()=>b.ev("app.plugins.enabledPlugins.has("+JSON.stringify(fixture)+")&&app.plugins.plugins["+JSON.stringify(fixture)+"]?.loadedData?.value===2"),"automatic plugin enable synchronization",30000);
    for(const host of [a,b])await settings(host,{autoSync:false,liveSync:false});
    await settings(a,{profilePlugins:[],profileData:false});await settings(b,{profilePlugins:[],profileData:false});
  });
  await step("Automatic near-real-time transfer and idle remote polling in two real hosts",async()=>{
    if(process.env.LIVE_ONLY==="1"){assertClean(await sync(a));assertClean(await sync(b));}

    for(const host of [a,b]){
      await host.ev(expression("const s="+controller+".source;window.__full=0;window.__delta=0;const all=s.list.bind(s),delta=s.listChanges.bind(s);s.list=(...x)=>{window.__full++;return all(...x)};s.listChanges=(...x)=>{window.__delta++;return delta(...x)}"));
      await settings(host,{autoSync:false,liveSync:false,pollSeconds:2,syncMinutes:60});
      // Change and save the actual settings page. Selecting a mode alone
      // must never be mistaken for a persisted automatic-sync setting.
      await host.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
      const entry="[...app.setting.tabContentContainer.querySelectorAll('.setting-item.mod-navigable')].find(e=>['Synchronization','同步'].includes(e.querySelector('.setting-item-name')?.textContent))";
      await wait(()=>host.ev("!!("+entry+")"),"sync settings navigation entry");
      await host.ev("("+entry+").click()");
      await wait(()=>host.ev("!!app.setting.tabContentContainer.querySelector('.compressed-sync-settings')"),"sync settings page",6000).catch(async e=>{
        console.log("settings diagnostic",host===a?"desktop":"phone",await host.ev("JSON.stringify({active:app.setting.activeTab?.id,content:app.setting.tabContentContainer?.innerText?.slice(0,2500),pages:[...app.setting.tabContentContainer.querySelectorAll('.setting-page')].map(p=>p.innerText?.slice(0,500)),modals:[...app.setting.tabContentContainer.querySelectorAll('.modal')].map(p=>p.innerText?.slice(0,500))})"));
        throw e;
      });
      await wait(()=>host.ev("!"+controller+".busy"),"sync settings idle");
      await host.ev("(()=>{const row=[...app.setting.tabContentContainer.querySelectorAll('.compressed-sync-settings .setting-item')].find(e=>['When to sync','同步时机'].includes(e.querySelector('.setting-item-name')?.textContent));const select=row?.querySelector('select');if(!select)throw Error('sync mode selector missing');select.value='live';select.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
      assert.equal(await host.ev(controller+".settings.autoSync"),false,"editing draft must not silently activate auto sync");
      await host.ev("(()=>{const button=[...app.setting.tabContentContainer.querySelectorAll('.compressed-sync-configuration button')].find(b=>['Save','保存'].includes(b.textContent.trim()));if(!button||button.disabled)throw Error('save button unavailable');button.click();return true})()");
      await wait(()=>host.ev(controller+".settings.autoSync&&"+controller+".settings.liveSync&&!app.setting.tabContentContainer.querySelector('.compressed-sync-configuration')?.inert&&!"+controller+".busy"),"saved near-real-time settings");
      await wait(()=>host.ev("app.setting.tabContentContainer.querySelector('.compressed-sync-status')?.textContent.match(/Saved sync mode: Near real time|已生效的同步方式：近实时/)"),"visible saved sync mode");
      await host.ev("app.setting.close()");
    }
    await wait(()=>Promise.all([a.ev("window.__full>0&&!"+controller+".busy"),b.ev("window.__full>0&&!"+controller+".busy")]).then(x=>x.every(Boolean)),"initial scheduled scans",45000);
    await wait(()=>Promise.all([a,b].map(host=>host.ev(controller+".versionWatch?.ready&&!"+controller+".busy"))).then(x=>x.every(Boolean)),"self-host version notifications connected");
    await sleep(2500);
    const before=await b.ev("({full:window.__full,delta:window.__delta})");
    let headRequests=0;
    const countHead=req=>{if(/\/head\.json$/.test(req.url??"")&&["HEAD","GET"].includes(req.method))headRequests++;};
    server.prependListener("request",countHead);
    try{await sleep(7500);}finally{server.removeListener("request",countHead);}
    const after=await b.ev("({full:window.__full,delta:window.__delta})");
    assert.deepEqual(after,before,"idle polling must not enumerate vault");
    assert(headRequests<=1,"both connected idle hosts must avoid repeated head requests, observed "+headRequests);
    console.log("PASS idle self-host version watch HTTP checks:",headRequests,"in 7.5 seconds across two hosts");
    await modify(a,"Start.md","automatic live change\n");
    await wait(async()=>await disk(b,"Start.md")==="automatic live change\n","automatic propagation",30000);
    assert.equal(await b.ev("window.__full"),before.full);assert(await b.ev("window.__delta")>before.delta);
    const note="Start.md",rich='document.querySelector(".workspace-leaf.mod-active .compressed-note-content")';
    const open=async mode=>{
      await b.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:"+JSON.stringify(mode)+",source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur()"));
    };
    await open("source");
    await wait(()=>b.ev("!!("+rich+")"),"opened rich editor ready");
    await b.ev("document.activeElement?.blur()");
    assert.equal(await b.ev(controller+".source.noteViews('Start.md').unknown"),false,"native sidebars must not fence open notes");
    await modify(a,note,"automatic open rich refresh\n");
    await wait(async()=> (await disk(b,note)).includes("automatic open rich refresh")&&await b.ev("("+rich+")?.textContent.includes('automatic open rich refresh')"),"open rich note receives remote edit without closing",20000).catch(async e=>{
      console.log("open note diagnostic",await b.ev("JSON.stringify({report:"+controller+".report,focus:document.activeElement?.outerHTML?.slice(0,180),view:[...app.workspace.getLeavesOfType('markdown')].map(l=>({file:l.view.file?.path,mode:l.view.getMode(),state:l.getViewState()})),views:"+controller+".source.noteViews(\"Start.md\").unknown,leaves:(()=>{const r=[];app.workspace.iterateAllLeaves(l=>{if(l.getViewState()?.state?.file===\"Start.md\")r.push({type:l.view.getViewType(),deferred:l.isDeferred,file:l.view.file?.path})});return r})(),checked:"+controller+".lastRemoteCheck,doc:app.workspace.activeLeaf?.view?.editor?.getValue(),rich:("+rich+")?.textContent,editors:[..."+appPlugin+".editors].map(n=>({file:n.owner?.file?.path,rich:n.richActive,engaged:n.editorEngaged(),composing:n.cm.composing,compositionStarted:n.cm.compositionStarted,readOnly:n.cm.state.readOnly,doc:n.cm.state.doc.toString()}))})"));
      throw e;
    });
    assert(await b.ev("app.workspace.getActiveFile()?.path==='Start.md'"));
    await b.ev("("+rich+").focus()");
    await wait(()=>b.ev("("+rich+").contains(document.activeElement)"),"editor focused");
    await modify(a,note,"protected while editing\n");
    await wait(()=>b.ev(controller+".report?.deferred.includes('vault/Start.md')"),"focused rich editor defers incoming content",20000);
    assert((await disk(b,note)).includes("automatic open rich refresh"));
    await b.ev("document.activeElement?.blur()");
    await wait(async()=> (await disk(b,note)).includes("protected while editing")&&await b.ev("("+rich+")?.textContent.includes('protected while editing')"),"deferred note automatically refreshes on blur",20000);
    await open("preview");
    await wait(()=>b.ev("app.workspace.activeLeaf.view.getMode()==='preview'"),"native reading view ready");
    await modify(a,note,"automatic reading view refresh\n");
    await wait(async()=> (await disk(b,note)).includes("automatic reading view refresh")&&await b.ev("document.querySelector('.workspace-leaf.mod-active .markdown-preview-view')?.textContent.includes('automatic reading view refresh')"),"open reading view refresh",20000);
    await close(b,note);
    console.log("PASS open rich note refresh, focused edit protection, blur retry and reading view refresh");

  });
  await step("Rich-text CRDT collaboration converges concurrent character edits, formatting and presence",async()=>{
    const file="Start.md",base="alpha center omega 😀\n";
    if(process.env.COLLAB_ONLY==="1"){assertClean(await sync(a));assertClean(await sync(b));}
    await modify(a,file,base);
    if(process.env.COLLAB_ONLY==="1"){assertClean(await sync(a));assertClean(await sync(b));}
    await wait(async()=>await disk(b,file)===base,"coediting base propagation");
    const native="app.workspace.activeLeaf.view";
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    const session=controller+".collaborationFor('Start.md')";
    const edit=(host,code)=>host.ev(expression("const el="+rich+",editor=el.__lexicalEditor;if(!editor)throw Error('Lexical root missing');editor.update(()=>{const root=editor.getEditorState()._nodeMap.get('root'),node=root.getFirstChild().getFirstChild();"+code+"},{discrete:true})"));
    for(const [host,name] of [[a,"Desktop author"],[b,"Phone author"]]){
      await settings(host,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:name});
      await host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>host.ev(native+"?.file?.path==='Start.md'&&!!("+rich+")"),"rich editors mounted");
      await wait(()=>host.ev(session+"?.adopted&&"+session+"?.status==='online'&&("+rich+")?.isContentEditable"),"rich collaboration online",12000).catch(async e=>{console.log("Collaboration startup diagnostic",await host.ev("JSON.stringify({session:"+session+"?{status:"+session+".status,error:"+session+".error,initialized:"+session+".initialized,started:"+session+".started}:null,rich:!!("+rich+"),editable:("+rich+")?.isContentEditable,notice:[...document.querySelectorAll('.notice')].map(x=>x.textContent),state:document.querySelector('.compressed-collab-status')?.textContent})"));throw e;});
      if(host===a){
        assert.equal(await a.ev(session+".members.length"),1);
        await wait(()=>a.ev("document.querySelector('.status-bar .compressed-collab-indicator:not([hidden])')?.dataset.state==='online'&&document.querySelector('.status-bar .compressed-collab-indicator').textContent.includes('1 online')"),"solo collaboration explicitly shows online state");
        await edit(a,"node.spliceText(node.getTextContentSize(),0,' SOLO',true)");
        await wait(()=>a.ev(session+".confirmed"),"solo CRDT batched update acknowledged");
        assert.equal(await disk(b,file),base,"ordinary file sync is suspended during collaboration");
      }
    }
    for(const host of [a,b])await wait(()=>host.ev(session+"?.members.length===2"),"two visible collaborators");
    await wait(()=>a.ev("!!document.querySelector('.status-bar .compressed-collab-indicator:not([hidden])')"),"desktop native status bar");
    await wait(()=>b.ev("!!document.querySelector('.workspace-leaf.mod-active .view-header .compressed-collab-indicator-phone:not([hidden])')"),"phone top header status");
    assert(await b.ev("!document.querySelector('.compressed-collab-status')"));
    const chrome=await b.ev("(()=>{const el=document.querySelector('.compressed-collab-indicator-phone'),r=el.getBoundingClientRect(),h=el.parentElement,l=h.querySelector('.view-header-left').getBoundingClientRect(),a=h.querySelector('.view-actions').getBoundingClientRect();return {visible:r.width>0&&r.height>0,between:r.left>=l.right-1&&r.right<=a.left+1,center:Math.abs((r.top+r.bottom-l.top-l.bottom)/2)<=3}})()");
    assert(chrome.visible&&chrome.between&&chrome.center,JSON.stringify(chrome));
    await b.ev(expression("const p="+appPlugin+";window.__sessionIdentity="+session+";await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,showCollaborationStatus:false}})"));
    await wait(()=>b.ev("!document.querySelector('.compressed-collab-indicator-phone')"),"optional indicator disabled");
    assert(await b.ev("window.__sessionIdentity==="+session));
    await b.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,showCollaborationStatus:true}})"));
    await wait(()=>b.ev("!!document.querySelector('.compressed-collab-indicator-phone:not([hidden])')"),"optional indicator reenabled");
    const focusPhone=()=>b.ev(expression("const el="+rich+";el.focus();window.__focusedRich=el;const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const t=walker.nextNode();if(!t)throw Error('Missing text');getSelection().setBaseAndExtent(t,t.length,t,t.length);document.documentElement.style.setProperty('--keyboard-height','280px');"));
    await focusPhone();
    await wait(()=>b.ev("document.activeElement===window.__focusedRich&&!!document.querySelector('.compressed-editor-active.compressed-keyboard-open')"),"mobile keyboard before status changes");
    await b.send("Input.insertText",{text:" PHONE-Focus "});
    await wait(async()=> (await disk(a,file)).includes("PHONE-Focus"),"actual keyboard input reaches peer");
    await a.ev(session+".socket.close(4000,'presence focus fixture')");
    await wait(()=>b.ev(session+".members.length===1&&document.querySelector('.compressed-collab-indicator-phone:not([hidden])')?.textContent.includes('1 online')"),"peer left, solo online status retained");
    assert(await b.ev("document.activeElement===window.__focusedRich&&window.__focusedRich===("+rich+")&&!!document.querySelector('.compressed-keyboard-open')"),"presence change must keep mobile keyboard and DOM");
    await b.send("Input.insertText",{text:" STILL-TYPING "});
    await wait(()=>b.ev(session+".members.length===2&&!!document.querySelector('.compressed-collab-indicator-phone:not([hidden])')"),"peer rejoined without remount");
    assert(await b.ev("document.activeElement===window.__focusedRich&&window.__focusedRich===("+rich+")&&!!document.querySelector('.compressed-keyboard-open')"),"peer join must preserve focus");
    await wait(async()=> (await disk(a,file)).includes("STILL-TYPING")&&(await disk(b,file)).includes("STILL-TYPING"),"input during status transition converges");
    await b.ev("document.documentElement.style.removeProperty('--keyboard-height');delete window.__focusedRich;delete window.__sessionIdentity");

    await wait(async()=> (await disk(a,file)).includes("SOLO")&&(await disk(b,file)).includes("SOLO"),"late joiner receives solo edits from recognized source");
    // Disconnect both clients, then edit the same location concurrently. Both
    // updates must survive reconnection; no line-based conflict resolution.
    await Promise.all([a.ev(session+".socket.close(4000,'fixture reconnect')"),b.ev(session+".socket.close(4000,'fixture reconnect')")]);
    await Promise.all([a,b].map(host=>wait(()=>host.ev(session+"?.status==='offline'"),"offline state")));
    await Promise.all([edit(a,"node.spliceText(6,0,'LEFT ',true)"),edit(b,"node.spliceText(6,0,'RIGHT ',true)")]);
    await wait(async()=>{const x=await disk(a,file),y=await disk(b,file);return x===y&&x.includes("LEFT ")&&x.includes("RIGHT ");},"concurrent offline character convergence",30000);
    await edit(a,"node.toggleFormat('bold')");
    await wait(async()=>{const x=await disk(a,file),y=await disk(b,file);return x===y&&x.includes('**');},"rich formatting convergence",30000);
    await a.ev(expression("const el="+rich+",editor=el.__lexicalEditor;el.focus();editor.update(()=>{editor.getEditorState()._nodeMap.get('root').getFirstChild().getFirstChild().select(2,2)},{discrete:true})"));
    await wait(()=>b.ev(session+".members.length===2&&[..."+session+".awareness.getStates().values()].some(s=>s.name==='Desktop author'&&s.anchorPos!==null)"),"remote relative cursor position");
    await wait(()=>b.ev("document.querySelector('.compressed-collab-cursors')?.childElementCount>0"),"rendered remote cursor");
    const before=await disk(a,file);assert.equal(before,await disk(b,file));
    for(const host of [a,b]){
      await close(host,file);
      await wait(()=>host.ev("!"+controller+".isCollaborating('Start.md')"),"automatic exit on closing note");
    }
    await settings(a,{autoSync:false,liveSync:false,collaborationMode:"off"});await settings(b,{autoSync:false,liveSync:false,collaborationMode:"off"});
    assertClean(await sync(a));assertClean(await sync(b));assert.equal(await disk(a,file),await disk(b,file));
    // An already closed room must reopen automatically using the saved
    // projection, rather than creating a second room or resetting the note.
    await settings(a,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:"Desktop author"});
    await a.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true})"));
    await wait(()=>a.ev(session+"?.adopted&&"+session+"?.status==='online'"),"automatic reopening of a known collaboration revision");
    assert.equal(await disk(a,file),before);
    // Close immediately after an edit: the detach path must drain the
    // solo batch and record the last Markdown projection.
    await edit(a,"node.spliceText(node.getTextContentSize(),0,' CLOSE',true)");
    await close(a,file);
    await wait(()=>a.ev("!"+controller+".isCollaborating('Start.md')&&!"+controller+".paused.has('Start.md')"),"close drains pending CRDT edits");
    assert((await disk(a,file)).includes("CLOSE"));
    await settings(a,{collaborationMode:"off"});
    assertClean(await sync(a));assertClean(await sync(b));
    const external="Ordinary modification outside the collaboration room\\n".replaceAll("\\n","\n");
    await modify(a,file,external);assertClean(await sync(a));assertClean(await sync(b));
    await settings(a,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:"Desktop author"});
    await a.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true})"));
    await wait(()=>a.ev(controller+".suspended.has('Start.md')&&!"+controller+".isCollaborating('Start.md')"),"unrecognized ordinary edit safely suspends automatic collaboration",15000);
    assert.equal(await disk(a,file),external);
    await wait(()=>a.ev("("+rich+")?.textContent.includes('Ordinary modification outside')"),"original rich editor restored without overwriting local note");
    assert(await a.ev(controller+".paused.has('Start.md')"),"rejected ordinary edit stays available for explicit recovery");
    assert(await a.ev(expression("return (await "+controller+".list()).some(s=>s.reason==='collaboration-room')")),"retain a separate copy of the unmatched room");
    const mismatch=await sync(a);
    assert(mismatch.deferredDetails.some(d=>d.path==="vault/Start.md"&&d.choice),"even matching files can recover from a stale room");
    await a.ev(expression("const c="+controller+";await c.replaceProtectedNote(c.report.deferredDetails.find(d=>d.path==='vault/Start.md').choice,'local')"));
    assertClean(await sync(b));
    for(const host of [a,b]){
      await settings(host,{collaborationMode:"sync"});
      await host.ev(expression("const l=app.workspace.getLeaf(false);await l.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false})"));
      await wait(()=>host.ev(session+"?.adopted&&"+session+"?.status==='online'"),"join after explicit replacement");
    }
    await wait(()=>a.ev(session+".members.length===2"),"both clients use the recovered room");
    for(const host of [a,b])assert.equal((await disk(host,file)).trim(),external.trim());
    await close(b,file);await settings(b,{collaborationMode:"off"});
    await close(a,file);await settings(a,{collaborationMode:"off"});
  });
  await step("Rich-text decorator CRDT merges code, same-cell text and concurrent row/column operations",async()=>{
    const file="Decorators.md",base="Decorator document\\n\\n| alpha center omega | second |\\n| --- | --- |\\n| third | fourth |\\n\\n\`\`\`js\\nalpha center omega\\n\`\`\`\\n".replaceAll("\\n","\n");
    await a.ev(expression("await app.vault.create("+JSON.stringify(file)+","+JSON.stringify(base)+")"));
    assertClean(await sync(a));assertClean(await sync(b));
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    const session=controller+".collaborationFor("+JSON.stringify(file)+")";
    for(const [host,name] of [[a,"Desktop decorator"],[b,"Phone decorator"]]){
      await settings(host,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:name});
      await host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+JSON.stringify(file)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>host.ev("!!("+rich+")"),"decorator editor mounted");
      await wait(()=>host.ev(session+"?.adopted&&"+session+"?.status==='online'&&("+rich+")?.isContentEditable&&!!document.querySelector('.compressed-code-body')&&!!document.querySelector('table')"),"decorator collaboration online",20000).catch(async e=>{console.log("decorator startup",await host.ev("JSON.stringify({status:"+session+"?.status,error:"+session+"?.error,notice:[...document.querySelectorAll('.notice')].map(n=>n.textContent)})"));throw e;});
    }
    const cellSelector=".compressed-note-content table tbody tr:first-child > :not([data-tool-cell]) [contenteditable=true]";
    await wait(()=>a.ev("!!document.querySelector("+JSON.stringify(cellSelector)+")?.__lexicalEditor"),"nested table editor ready");
    await a.ev(expression("const el=document.querySelector("+JSON.stringify(cellSelector)+");const editor=el.__lexicalEditor;el.focus();editor.update(()=>{const n=editor.getEditorState()._nodeMap.get('root').getFirstChild().getFirstChild();n.selectEnd();n.spliceText(n.getTextContentSize(),0,' LIVE-CELL',true)},{discrete:true})"));
    await wait(async()=> (await disk(b,file)).includes("LIVE-CELL"),"cell updates broadcast without blur",12000);
    assert(await a.ev("!!document.activeElement.closest('table')"),"nested editor retains focus");
    await a.ev("document.querySelector('.compressed-code-body .cm-content').focus()");
    await a.send("Input.insertText",{text:" LIVE-CODE"});
    await wait(async()=> (await disk(b,file)).includes("LIVE-CODE"),"code updates broadcast without blur",12000);
    const update=(host,code)=>host.ev(expression("const editor=("+rich+").__lexicalEditor;editor.update(()=>{const nodes=editor.getEditorState()._nodeMap;const table=[...nodes.values()].find(n=>n.getType()==='table'),block=[...nodes.values()].find(n=>n.getType()==='codeblock');"+code+"},{discrete:true})"));
    const deltaSizes=await a.ev(expression("const editor=("+rich+").__lexicalEditor,doc="+session+".doc,sizes=[],measure=data=>sizes.push(data.byteLength);doc.on('update',measure);try{for(let i=0;i<360;i++)editor.update(()=>{const table=[...editor.getEditorState()._nodeMap.values()].find(n=>n.getType()==='table');table.updateCellContents(1,1,[{type:'text',value:i%2?'last cell B':'last cell A'}]);},{discrete:true});}finally{doc.off('update',measure)}return sizes"));
    assert(deltaSizes.length>=350&&deltaSizes.slice(-12).filter(bytes=>bytes<400).length>=11,JSON.stringify(deltaSizes.slice(-12)));
    await wait(async()=> (await disk(b,file)).includes("last cell B"),"late cell edits reach peer after field checkpoint");
    await Promise.all([a,b].map(host=>host.ev(session+".socket.close(4000,'offline decorator edits')")));
    await Promise.all([a,b].map(host=>wait(()=>host.ev(session+"?.status==='offline'"),"decorator offline")));
    await Promise.all([
      update(a,"block.setCode('alpha LEFT center omega');table.updateCellContents(0,0,[{type:'text',value:'alpha LEFT center omega'}]);table.insertRowAt(1)"),
      update(b,"block.setCode('alpha RIGHT center omega');table.updateCellContents(0,0,[{type:'text',value:'alpha RIGHT center omega'}]);table.insertColumnAt(1)")
    ]);
    await wait(async()=>{const x=await disk(a,file),y=await disk(b,file);return x===y&&x.match(/LEFT/g)?.length===2&&x.match(/RIGHT/g)?.length===2;},"decorator character convergence",30000);
    for(const host of [a,b])assert(await host.ev("(()=>{const editor=("+rich+").__lexicalEditor;return editor.getEditorState().read(()=>{const table=[...editor.getEditorState()._nodeMap.values()].find(n=>n.getType()==='table');return table.getRowCount()===3&&table.getColCount()===3})})()"));
    for(const host of [a,b]){
      await close(host,file);await wait(()=>host.ev("!"+controller+".isCollaborating("+JSON.stringify(file)+")"),"automatic exit on closing decorator note");
      await settings(host,{collaborationMode:"off"});
    }
    assertClean(await sync(a));assertClean(await sync(b));assert.equal(await disk(a,file),await disk(b,file));
  });

  await step("Rich-text concurrent list moves retain the shifted items exactly once",async()=>{
    const file="Concurrent list moves.md",name=JSON.stringify(file);
    const base=Array.from({length:120},(_,i)=>"- Item "+i+" with **bold** text and 中文 text.").join("\n")+"\n";
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    const session=controller+".collaborationFor("+name+")";
    for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
      await settings(host,{collaborationMode:"server",collaborationUrl:url,collaborationUsername:username,allowHttp:true,autoSync:false,liveSync:false});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+",'collaboration')");
      await host.ev(expression("const file=await app.vault.create("+name+","+JSON.stringify(base)+");const leaf=app.workspace.getLeaf(false);await leaf.openFile(file,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur()"));
      await wait(()=>host.ev(session+"?.adopted&&"+session+".confirmed"),"list room adopted");
    }
    const move=(host,firstToLast)=>host.ev(expression(
      "const editor=("+rich+").__lexicalEditor;editor.update(()=>{const list=editor.getEditorState()._nodeMap.get('root').getFirstChild(),first=list.getFirstChild(),last=list.getLastChild();"+
      (firstToLast?"last.insertAfter(first)":"first.insertBefore(last)")+";},{discrete:true})"));
    const liveItemCount=host=>host.ev(expression(
      "const list="+session+".doc.share.get('root').toDelta().find(p=>p.insert?.getAttribute?.('__type')==='list').insert;return list.toDelta().filter(p=>p.insert?.getAttribute?.('__type')==='listitem').length"));
    try{
      for(let i=0;i<3;i++){
        await Promise.all([a,b].map(host=>host.ev(session+".socket.close(4000,'offline list move fixture')")));
        await Promise.all([a,b].map(host=>wait(()=>host.ev(session+"?.status==='offline'"),"list client offline")));
        await Promise.all([move(a,false),move(b,true)]);
        await Promise.all([a,b].map(host=>wait(()=>host.ev(session+"?.confirmed"),"list moves acknowledged")));
        const vector=host=>host.ev(expression("return JSON.stringify([..."+session+".doc.store.clients].map(([id,items])=>[id,items.at(-1).id.clock+items.at(-1).length]).sort((a,b)=>a[0]-b[0]))"));
        await wait(async()=>await vector(a)===await vector(b),"both list moves replayed");
        for(const host of [a,b])assert.equal(await liveItemCount(host),120,"the shared list must not duplicate shifted items");
        await wait(async()=>{
          const x=await disk(a,file),y=await disk(b,file);
          return x===y&&new Set([...x.matchAll(/- Item (\d+)\b/g)].map(match=>match[1])).size===120&&x.length===base.length;
        },"both Markdown projections retain every original item exactly once");
      }
      await sleep(550);
      const marker="NEW-LIST-EDIT";
      await a.ev(expression("const editor=("+rich+").__lexicalEditor;editor.update(()=>{const n=editor.getEditorState()._nodeMap.get('root').getFirstChild().getAllTextNodes()[0];n.spliceText(n.getTextContentSize(),0,"+JSON.stringify(marker)+",false);},{discrete:true})"));
      const hasMarker=async host=>(await disk(host,file)).includes(marker);
      await wait(()=>hasMarker(b),"list edit reaches peer");
      const historyButton=label=>"document.querySelector('.workspace-leaf.mod-active .compressed-toolbar button[aria-label^="+JSON.stringify(label+" ")+"]')";
      for(const [label,visible] of [["Undo",false],["Redo",true]]){
        const button=historyButton(label);
        await wait(()=>a.ev(button+"&&!"+button+".disabled"),"collaboration "+label+" available");
        await a.ev(button+".click()");
        await wait(async()=>await hasMarker(a)===visible&&await hasMarker(b)===visible,"collaboration "+label+" reaches peer");
      }
    }finally{
      for(const host of [a,b]){
        await close(host,file);
        await wait(()=>host.ev("!"+controller+".isCollaborating("+name+")"),"closed list room");
        await settings(host,{collaborationMode:"off"});
      }
    }
  });
  await step("Rich-text collaboration joins promptly and stays responsive while near-real-time liveSync is enabled",async()=>{
    const file="Live collab fixture.md",passive="Passive nav fixture.md",base="Live sync collaboration body.\n";
    const name=JSON.stringify(file),passiveName=JSON.stringify(passive);
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    const session=controller+".collaborationFor("+name+")";
    const headEtag=async()=>{
      const res=await fetch(url+"head.json",{method:"HEAD",headers:{Authorization:"Basic "+Buffer.from("desktop:desktop-fixture").toString("base64")}});
      return res.status===200?res.headers.get("etag"):String(res.status);
    };
    const indexStamp=async host=>{
      const full=join(host.vault,"Compressed Workspace/index.json");
      try{const s=await stat(full);return s.mtimeMs+":"+s.size;}catch{return "missing";}
    };
    try{
      await settings(a,{collaborationMode:"off",autoSync:false,liveSync:false});
      await settings(b,{collaborationMode:"off",autoSync:false,liveSync:false});
      await a.ev(expression("for(const [p,t] of [["+name+","+JSON.stringify(base)+"],["+passiveName+",'Passive note.\\n']]){if(!app.vault.getFileByPath(p))await app.vault.create(p,t);}"));
      assertClean(await sync(a));assertClean(await sync(b));
      for(const [host,display] of [[a,"Live Desktop"],[b,"Live Phone"]]){
        await settings(host,{syncBackend:"selfhost",autoSync:true,liveSync:true,pollSeconds:2,syncMinutes:60,collaborationMode:"sync",collaborationName:display});
      }
      // Also trigger active sync ticks concurrently while opening the collaborative note.
      await Promise.all([a,b].map(host=>host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+name+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});"))));
      await Promise.all([a,b].map(host=>wait(()=>host.ev(session+"?.adopted&&"+session+"?.status==='online'&&"+session+"?.members?.length===2"),"liveSync collaboration online with 2 peers",15000)));
      const beforeEtag=await headEtag(),beforeA=await indexStamp(a),beforeB=await indexStamp(b);
      // Passive navigation and workspace scrolling must not rewrite index.json or ping-pong head.json.
      await a.ev(expression("const tab=app.workspace.getLeaf('tab');await tab.openFile(app.vault.getFileByPath("+passiveName+"),{state:{mode:'source',source:false}});const s="+store+";s.setView('all',{scroll:240});s.setView('all',{scroll:480});s.recordOpen('all',s.resourceFor(app.vault.getFileByPath("+passiveName+")).id);"));
      await sleep(2500);
      assert.equal(await indexStamp(a),beforeA,"desktop index.json must stay untouched after passive navigation and scroll");
      assert.equal(await indexStamp(b),beforeB,"phone index.json must stay untouched after desktop passive navigation and scroll");
      assert.equal(await headEtag(),beforeEtag,"server head.json ETag must stay unchanged after passive navigation and scroll");
      // Return to the collaborative note and verify concurrent edits converge while liveSync remains enabled.
      await a.ev(expression("const leaf=app.workspace.getLeavesOfType('markdown').find(l=>l.view?.file?.path==="+name+");if(leaf)app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>a.ev("!!("+rich+")?.__lexicalEditor"),"desktop live rich editor active");
      await a.ev(expression("const editor=("+rich+").__lexicalEditor;editor.update(()=>{const n=editor.getEditorState()._nodeMap.get('root').getFirstChild().getFirstChild();n.spliceText(n.getTextContentSize(),0,' LIVE-A',true);},{discrete:true})"));
      await b.ev(expression("const leaf=app.workspace.getLeavesOfType('markdown').find(l=>l.view?.file?.path==="+name+");if(leaf)app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>b.ev("!!("+rich+")?.__lexicalEditor"),"phone live rich editor active");
      await b.ev(expression("const editor=("+rich+").__lexicalEditor;editor.update(()=>{const n=editor.getEditorState()._nodeMap.get('root').getFirstChild().getFirstChild();n.spliceText(n.getTextContentSize(),0,' LIVE-B',true);},{discrete:true})"));
      await wait(async()=>{const x=await disk(a,file),y=await disk(b,file);return x===y&&x.includes("LIVE-A")&&x.includes("LIVE-B");},"liveSync collaboration edits converge",20000);
    }finally{
      for(const host of [a,b]){
        await close(host,file);await close(host,passive);
        await settings(host,{collaborationMode:"off",autoSync:false,liveSync:false});
      }
    }
  });
  await step("Rich-text collaboration recovers after sync cancel, works in server mode with initialSyncPending, and adopts on blur",async()=>{
    const cancelFile="After cancel collab.md",serverFile="Server mode pending.md";
    const cancelName=JSON.stringify(cancelFile),serverName=JSON.stringify(serverFile);
    const cancelSession=controller+".collaborationFor("+cancelName+")";
    const serverSession=controller+".collaborationFor("+serverName+")";
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    try{
      // 1) Sync job cancellation must reset cancelled and allow subsequent collab joins.
      await settings(a,{syncBackend:"selfhost",url,allowHttp:true,username:"desktop",autoSync:false,liveSync:false,collaborationMode:"sync",collaborationName:"Cancel Recovery"});
      await a.ev(expression("const p="+controller+".sync().catch(()=>'cancelled');"+controller+".cancel();await p;if(!app.vault.getFileByPath("+cancelName+"))await app.vault.create("+cancelName+",'After cancel body.\\n');const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+cancelName+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>a.ev(cancelSession+"?.editable"),"collab editable after sync cancel",20000);
      assert.equal(await a.ev("!!"+controller+".cancelled"),false,"cancelled flag must reset after job finishes");
      // Blur must adopt an already-reconciled staged surface cleanly.
      await a.ev(expression("document.activeElement?.blur();"));
      await wait(()=>a.ev(cancelSession+"?.adopted&&"+cancelSession+"?.status==='online'"),"staged collab adopted on blur",15000);
      assert(await a.ev("!!("+rich+")?.isContentEditable"),"adopted editor is editable");
      await close(a,cancelFile);
      // 2) Independent collaborationMode:"server" must join even when sync URL has initialSyncPending===true.
      await settings(a,{syncBackend:"selfhost",url:"http://127.0.0.1:1/vault/uninitialized/",initialSyncMode:"join",autoSync:false,liveSync:false,collaborationMode:"server",collaborationUrl:url,collaborationUsername:"desktop",allowHttp:true,collaborationName:"Server Mode"});
      await a.ev(controller+".setCredentials('desktop-fixture',"+JSON.stringify(phrase)+",'collaboration')");
      assert.equal(await a.ev(controller+".initialSyncPending"),true,"sync endpoint should still be initialSyncPending");
      assert.equal(await a.ev(controller+".canCollaborate("+serverName+")"),true,"server collaboration mode must ignore sync initialSyncPending");
      await a.ev(expression("if(!app.vault.getFileByPath("+serverName+"))await app.vault.create("+serverName+",'Server mode body.\\n');const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+serverName+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur();"));
      await wait(()=>a.ev(serverSession+"?.adopted&&"+serverSession+"?.status==='online'"),"server mode collab online despite initialSyncPending",20000);
      await close(a,serverFile);
    }finally{
      await close(a,cancelFile);await close(a,serverFile);
      await settings(a,{url,initialSyncMode:"merge",collaborationMode:"off",autoSync:false,liveSync:false});
    }
  });
  await step("Encrypted off-device backup can be downloaded and restored independently of synchronized content",async()=>{
    const archiveUrl="http://127.0.0.1:"+server.address().port+"/vault/archive/";
    for(const host of [a,b]){
      await settings(host,{backupUrl:archiveUrl,backupUsername:"backup"});
      await host.ev(controller+".setCredentials('backup-fixture','distinct off-device archive phrase','backup')");
    }
    const content="Recovered off device\n";
    await a.ev(expression("await app.vault.create('Archive-only.md',"+JSON.stringify(content)+")"));
    await settings(a,{autoBackup:true,archiveScheduled:true,backupMinutes:1,backupKeep:1});
    const scheduled=await wait(async()=>(await b.ev(controller+".archiveList()"))[0],"automatic off-device upload");
    const snapshot=await a.ev(controller+".backup()");
    assert.notEqual(snapshot.id,scheduled.id);
    assert.equal(await a.ev(controller+".archive("+JSON.stringify(snapshot.id)+")"),snapshot.id);
    assert.deepEqual(new Set((await b.ev(controller+".archiveList()")).map(row=>row.id)),new Set([scheduled.id,snapshot.id]));
    assert(!await b.ev("!!app.vault.getFileByPath('Archive-only.md')"));
    const imported=await b.ev(controller+".downloadArchive("+JSON.stringify(snapshot.id)+")");
    assert.equal(imported.reason,"remote-backup");
    const result=await b.ev(controller+".restore("+JSON.stringify(imported.id)+",'vault/Archive-only.md')");
    assert.equal(result.restored,1,JSON.stringify(result));
    assert.equal(await disk(b,"Archive-only.md"),content);
    await settings(a,{autoBackup:false});
  });
  await step("Independent native synchronization and backup settings expose only supported operations",async()=>{
    const page='app.setting.tabContentContainer.querySelector(".compressed-sync-settings")';
    const button=(text)=>'[...('+page+').querySelectorAll("button")].find(button=>button.textContent==='+JSON.stringify(text)+')';
    const row=(name)=>'[...('+page+').querySelectorAll(".setting-item")].find(row=>row.querySelector(".setting-item-name")?.textContent==='+JSON.stringify(name)+')';
    for(const host of [a,b]){
      const before=await host.ev(controller+".listeners.size");
      const openPage=async(title,section)=>{
        const entry='[...app.setting.tabContentContainer.querySelectorAll(".setting-item.mod-navigable")].find(row=>row.querySelector(".setting-item-name")?.textContent==='+JSON.stringify(title)+')';
        await host.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
        await wait(()=>host.ev("!!("+entry+")"),"native "+title+" entry");
        await host.ev("("+entry+").click()");
        await wait(()=>host.ev("("+page+")?.dataset.section==="+JSON.stringify(section)+"&&!"+controller+".busy"),"native "+section+" page");
        assert.equal(await host.ev(controller+".listeners.size"),before+1);
      };
      const closePage=async()=>{
        await host.ev("app.setting.close()");
        await wait(()=>host.ev("!app.setting.tabContentContainer.querySelector('.compressed-sync-settings')&&"+controller+".listeners.size==="+before),"settings listener released");
      };
      const change=(name,value)=>host.ev(expression("const input=("+row(name)+").querySelector('select');input.value="+JSON.stringify(value)+";input.dispatchEvent(new Event('change',{bubbles:true}))"));
      const visible=name=>host.ev("!!("+row(name)+")?.getClientRects().length");
      const choices=name=>host.ev("[...("+row(name)+").querySelector('select').options].map(o=>o.value)");
      await openPage("Synchronization","sync");
      assert.equal(await host.ev("("+page+").querySelectorAll('input[type=password]').length"),4);
      assert(!await host.ev("!!("+row("Backup destination")+")"));
      assert(!await host.ev("!!("+button("Backup now")+")"));
      assert(await visible("Approved plugin IDs"));
      assert(await visible("Synchronize approved plugin settings"));
      assert(await host.ev("(()=>{const e=("+page+").querySelector('.compressed-sync-status'),s=getComputedStyle(e);return s.display==='flex'&&parseFloat(s.borderTopWidth)>0&&e.querySelector('.compressed-sync-status-line')&&e.getBoundingClientRect().width>100})()"));
      await change("Synchronization method","off");
      assert(!await visible("When to sync"));
      for(const mode of ["selfhost","webdav","s3","p2p","onedrive","gdrive"]){
        await change("Synchronization method",mode);
        assert(await visible("When to sync"));
        assert.deepEqual(await choices("When to sync"),mode==="onedrive"||mode==="gdrive"?["manual","scheduled"]:["manual","scheduled","live"]);
        assert.deepEqual(await choices("Collaboration service"),mode==="selfhost"||mode==="p2p"?["off","sync","server"]:["off","server"]);
        assert.equal(await visible("S3 region"),mode==="s3");
        assert.equal(await visible("Device role"),mode==="p2p");
        assert.equal(await visible("Pointer ID"),mode==="onedrive"||mode==="gdrive");
        assert.equal(await visible("OAuth credentials"),mode==="onedrive"||mode==="gdrive");
      }
      await change("Synchronization method","selfhost");
      await change("Collaboration service","server");
      assert(await visible("Service URL"));
      await change("Collaboration service","off");
      assert(!await visible("Service URL"));
      await closePage();
      const savedSync=await host.ev(controller+".settings");
      await openPage("Backup and recovery","backup");
      assert.equal(await host.ev("("+page+").querySelectorAll('input[type=password]').length"),2);
      assert(!await host.ev("!!("+row("Synchronization method")+")"));
      assert(!await host.ev("!!("+button("Sync now")+")"));
      assert(!await host.ev("!!("+row("Collaboration service")+")"));
      await change("When to back up","scheduled");
      assert(await visible("Backup interval (minutes)"));
      await host.ev(expression("const input=("+row("Backup interval (minutes)") +").querySelector('input');input.value='73';input.dispatchEvent(new Event('input',{bubbles:true}));("+button("Save")+").click()"));
      await wait(()=>host.ev(controller+".settings.backupMinutes===73&&!"+controller+".busy"),"saved backup configuration");
      const now=await host.ev(controller+".settings");
      for(const key of ["url","syncBackend","autoSync","liveSync","collaborationMode","profilePlugins","profileData"])assert.deepEqual(now[key],savedSync[key],key+" unchanged by backup settings");
      const restoreButtons='[...('+page+').querySelectorAll("button")].filter(button=>button.textContent==="Browse / restore").length';
      await wait(()=>host.ev("!("+button("Backup now")+").disabled"),"backup action ready");
      const backups=await host.ev(restoreButtons);
      await host.ev("("+button("Backup now")+").click()");
      await wait(()=>host.ev(restoreButtons+">"+backups),"new local backup appears in history");
      await closePage();
      await settings(host,{autoBackup:false});
    }
  });
  await step("Self-hosted retention is applied on a successful sync and both clients still converge",async()=>{
    await settings(a,{syncBackend:"selfhost",remoteHistoryKeep:2});
    await a.ev(controller+".backup()");
    assertClean(await sync(a));
    assert.equal((await a.ev(controller+".remoteHistory()")).length,2);
    const result=await a.ev(controller+".garbageCollect()");
    assert.equal(result.retained,2);
    assertClean(await sync(b));
    await modify(b,"Start.md","After history collection\n");
    assertClean(await sync(b));assertClean(await sync(a));
    assert.equal(await disk(a,"Start.md"),"After history collection\n");
  });
  await step("Desktop workspace and editor toolbar centers and row heights are aligned",async()=>{
    await a.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});await "+appPlugin+".workspaceController.open();app.workspace.setActiveLeaf(leaf,{focus:false})"));
    const geometry=await wait(()=>a.ev(`(()=>{const t=document.querySelector(".workspace-leaf.mod-active .compressed-toolbar"),h=[...document.querySelectorAll(".cw-pane-heading")].find(e=>e.getClientRects().length);if(!t||!h)return false;const l=h.getBoundingClientRect(),r=t.getBoundingClientRect(),row=t.closest(".view-header")||t.parentElement;return {left:l.toJSON(),right:r.toJSON(),rightRow:row.getBoundingClientRect().toJSON(),font:getComputedStyle(h).fontSize};})()`),"workspace and editor visible");
    console.log("Workspace toolbar geometry",JSON.stringify(geometry));
    assert(Math.abs((geometry.left.top+geometry.left.bottom)/2-(geometry.right.top+geometry.right.bottom)/2)<=2,JSON.stringify(geometry));
    assert(Math.abs(geometry.left.height-geometry.rightRow.height)<=2,JSON.stringify(geometry));
  });
  await step("Direct WebRTC peer synchronization uses the device host, not server object storage",async()=>{
    await close(a,"Start.md");await close(b,"Start.md");
    const peerUrl="http://127.0.0.1:"+server.address().port+"/vault/peer-fixture/";
    for(const [host,username,role] of [[a,"desktop","host"],[b,"phone","client"]]){
      await settings(host,{url:peerUrl,username,syncBackend:"p2p",p2pRole:role,p2pStun:"",p2pRelayOnly:!!process.env.TURN_TEST_URL,autoSync:false,autoBackup:false,collaborationMode:"off",remoteHistoryKeep:0});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
    }
    await a.ev(expression("await app.vault.create('Peer-only.md','Initial peer note');await app.vault.createBinary('Peer-data.bin',Uint8Array.from({length:100000},(_,i)=>i%251).buffer)"));
    assertClean(await sync(a));assertClean(await sync(b));
    assert.equal(await disk(b,"Peer-only.md"),"Initial peer note");
    assert.deepEqual(await readFile(join(a.vault,"Peer-data.bin")),await readFile(join(b.vault,"Peer-data.bin")));
    if(process.env.TURN_TEST_URL){
      const types=await b.ev(expression("const link="+controller+".peers.get('sync').link,stats=await [...link.conns.values()][0].pc.getStats();return [...stats.values()].filter(s=>s.type==='candidate-pair'&&s.state==='succeeded'&&s.nominated).map(s=>stats.get(s.localCandidateId)?.candidateType)"));
      assert(types.includes("relay"),JSON.stringify(types));
      console.log("PASS actual TURN relayed data channel");
    }
    await modify(b,"Peer-only.md","Changed from peer");
    assertClean(await sync(b));assertClean(await sync(a));
    assert.equal(await disk(a,"Peer-only.md"),"Changed from peer");
    for(const host of [a,b])await settings(host,{autoSync:true,liveSync:true,pollSeconds:2});
    await modify(b,"Peer-only.md","Automatic peer update");
    await wait(async()=>await disk(a,"Peer-only.md")==="Automatic peer update","automatic P2P change propagation",45000);
    for(const host of [a,b])await settings(host,{autoSync:false,liveSync:false});
    await assert.rejects(readFile(join(root,"remote","peer-fixture","head.json")));
    await settings(a,{remoteHistoryKeep:1});
    assert.equal((await a.ev(controller+".garbageCollect()")).retained,1);
    assertClean(await sync(b));
  });
  await step("Direct WebRTC replicated storage fails over and repairs before publishing new versions",async()=>{
    const peerUrl="http://127.0.0.1:"+server.address().port+"/vault/replicated-fixture/";
    const c=await launch("replica-third",false,false),reader=await launch("replica-reader",false,false);
    const setup=async(host,username,role)=>{
      await close(host,"Start.md");await settings(host,{url:peerUrl,username,allowHttp:true,syncBackend:"p2p",p2pTopology:"replicated",p2pRole:role,p2pStun:"",p2pRelayOnly:!!process.env.TURN_TEST_URL,autoSync:false,autoBackup:false,collaborationMode:"off",remoteHistoryKeep:0});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
    };
    await setup(a,"desktop","host");await setup(b,"phone","host");await setup(reader,"phone","client");
    await a.ev(expression("await app.vault.create('Replicated-only.md','replicated initial');await app.vault.createBinary('Replicated-data.bin',Uint8Array.from({length:50000},(_,i)=>i%223).buffer)"));
    assertClean(await sync(a));assertClean(await sync(reader));
    assert.equal(await disk(reader,"Replicated-only.md"),"replicated initial");
    assert.deepEqual(await readFile(join(reader.vault,"Replicated-data.bin")),await readFile(join(a.vault,"Replicated-data.bin")));
    // Disabling the first storage device closes its signaling and data channels.
    await settings(a,{url:"",syncBackend:"webdav"});
    // A fresh third replica joins while only the second original replica
    // survives. Its first pull must automatically select the surviving copy.
    await setup(c,"desktop","host");
    assertClean(await sync(c));
    assert.equal(await disk(c,"Replicated-only.md"),"replicated initial");
    assert.deepEqual(await readFile(join(c.vault,"Replicated-data.bin")),await readFile(join(a.vault,"Replicated-data.bin")));
    await modify(c,"Replicated-only.md","after first host failure");
    assertClean(await sync(c));
    assertClean(await sync(reader));
    assert.equal(await disk(reader,"Replicated-only.md"),"after first host failure");
    // Drop the last original replica: the newly repaired replica now serves
    // objects committed before it joined, and the newer version.
    await settings(b,{url:"",syncBackend:"webdav"});
    const remote=await reader.ev(expression("return (await "+controller+".remote()).head()"));
    assert(remote.entries.some(e=>e.path==="vault/Replicated-data.bin"));
    const size=await reader.ev(expression("const r=await "+controller+".remote();const h=await r.head();const e=h.entries.find(x=>x.path==='vault/Replicated-data.bin');return (await r.getBlob(e,h.salt)).byteLength"));
    assert.equal(size,50000);
    const headFile=join(root,"remote","replicated-fixture",".peer-meta","head.json"),before=await readFile(headFile);
    await modify(c,"Replicated-only.md","must not publish with one copy");
    const blocked=await c.ev(controller+".sync().then(r=>({errors:r.errors})).catch(e=>({errors:[String(e)]}))");
    assert(blocked.errors.length,JSON.stringify(blocked));assert.deepEqual(await readFile(headFile),before);
    // The coordinator stores only compact markers, never the blob bytes.
    const names=await import("node:fs/promises").then(m=>m.readdir(join(root,"remote","replicated-fixture",".peer-meta")));
    const markers=names.filter(n=>n.startsWith("b-"));assert(markers.length);
    for(const marker of markers)assert((await readFile(join(root,"remote","replicated-fixture",".peer-meta",marker))).byteLength<=256);
    await setup(b,"phone","host");assertClean(await sync(c));assertClean(await sync(reader));
    assert.equal(await disk(reader,"Replicated-only.md"),"must not publish with one copy");
    await settings(c,{remoteHistoryKeep:1});assert.equal((await c.ev(controller+".garbageCollect()")).retained,1);
  });
  await step("Local Office preview, editing and original-format saving on desktop and phone",async()=>{
    for(const host of [a,b])await host.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,officePreviewMode:'basic'})"));
    const fixtures=await officeFixtures(),base=".workspace-leaf.mod-active .cdv-host";
    for(const [host,mobile] of [[a,false],[b,true]]){
      for(const [name,bytes] of fixtures)await writeFile(join(host.vault,name),bytes);
      await wait(()=>host.ev("!!app.vault.getFileByPath('Workbook.xlsx')&&!!app.vault.getFileByPath('Long.json')"),"office files indexed");
      const select=(selector)=>"document.querySelector("+JSON.stringify(base+" "+selector)+")";
      const toggle="document.querySelector('.workspace-leaf.mod-active .view-header .view-actions .cdv-toolbar-toggle')";
      const toolbar=select(".cdv-toolbar");
      const collapsed=()=>host.ev("!!"+toggle+"&&"+toggle+".getAttribute('aria-expanded')==='false'&&"+toolbar+".hidden&&"+toolbar+".getBoundingClientRect().height===0");
      const expanded=()=>host.ev("!!"+toggle+"&&"+toggle+".getAttribute('aria-expanded')==='true'&&!"+toolbar+".hidden&&"+toolbar+".getBoundingClientRect().height>0");
      const toggleByPointer=async()=>{
        const measure=()=>host.ev("(()=>{const e="+toggle+",r=e.getBoundingClientRect();const x=r.left+r.width/2,y=r.top+r.height/2,target=document.elementFromPoint(x,y);return {x,y,hit:e.contains(target),width:r.width,height:r.height,target:target?.outerHTML.slice(0,400)};})()");
        const position=await wait(async()=>{const p=await measure();return p.hit&&p.width>0&&p.height>0?p:false;},"visible right header toggle",12000).catch(async error=>{console.log("Header toggle hit diagnostic",await measure());throw error;});
        const {x,y}=position;
        if(mobile){
          await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]});
          await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }else{
          await host.send("Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"left",clickCount:1});
          await host.send("Input.dispatchMouseEvent",{type:"mouseReleased",x,y,button:"left",clickCount:1});
        }
      };
      const open=async name=>{
        // Exercise the actual extension dispatch, not setViewState with
        // a hard-coded custom view type.
        await host.ev(expression("const f=app.vault.getFileByPath("+JSON.stringify(name)+"),leaf=app.workspace.getLeaf(false);await leaf.openFile(f);app.workspace.setActiveLeaf(leaf,{focus:false})"));
        await wait(()=>host.ev("app.workspace.getActiveFile()?.path==="+JSON.stringify(name)+"&&!!"+select(".cdv-surface")+"&&!"+select("button[aria-label=Edit]")+"?.disabled"),"open "+name);
        assert(await host.ev("app.workspace.activeLeaf.getViewState().type==='compressed-document'"),"native registered extension");
        await wait(collapsed,"new document toolbar collapsed without consuming vertical space");
      };
      const press=async label=>{
        if(await collapsed()){await toggleByPointer();await wait(expanded,"document toolbar opened by native header action");}
        await host.ev(select("button[aria-label="+JSON.stringify(label)+"]")+".click()");
      };
      const save=async()=>{
        await press("Save");
        await wait(()=>host.ev(select("button[aria-label=Save]")+"?.disabled===true&&"+select("button[aria-label=Edit]")+"?.disabled===false&&!"+select(".cdv-status.cdv-error")),"document save completed");
      };
      const enter=async(selector,value)=>{
        const el=select(selector);
        await host.ev("(()=>{const e="+el+";e.scrollIntoView({block:'nearest'});e.focus();if(e.isContentEditable){const r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r);}else e.select();})()");
        await host.send("Input.insertText",{text:value});
      };
      await open("Document.docx");
      await wait(()=>host.ev("!!"+select(".cdv-frame")),"Word layout preview");
      assert(await host.ev(select(".cdv-surface")+".dataset.officeEngine==='basic'&&!"+select(".cdv-office-state")),"no permanent preview notice");
      const height=await host.ev(select(".cdv-body")+".getBoundingClientRect().height");
      await toggleByPointer();await wait(expanded,"Word toolbar expands");
      assert(await host.ev(select(".cdv-body")+".getBoundingClientRect().height")<height,"expanded toolbar takes its own row");
      await toggleByPointer();await wait(collapsed,"Word toolbar collapses");
      assert.equal(await host.ev(select(".cdv-body")+".getBoundingClientRect().height"),height,"collapsed toolbar returns space");
      assert(await host.ev(toggle+".getAttribute('aria-controls')==="+toolbar+".id"),"native toggle links to its own toolbar");
      // Hiding the native header in a theme must not make editing inaccessible.
      await host.ev("app.workspace.activeLeaf.view.containerEl.querySelector('.view-header').style.display='none'");
      await wait(expanded,"hidden header leaves actions accessible");
      await host.ev("app.workspace.activeLeaf.view.containerEl.querySelector('.view-header').style.removeProperty('display')");
      await wait(collapsed,"restored header respects collapsed preference");
      console.log("PASS compact document toolbar and header toggle",mobile?"phone":"desktop");

      await host.ev("(()=>{window.__externalCalls=[];window.__originalExternal=app.openWithDefaultApp;app.openWithDefaultApp=(path,force)=>{window.__externalCalls.push({path,force});};})()");
      await press("Open in external app");
      await wait(()=>host.ev("window.__externalCalls.length===1"),"native external open called");
      assert.deepEqual(await host.ev("window.__externalCalls"),[{path:"Document.docx",force:true}]);

      await press("Edit");
      await wait(()=>host.ev("!!"+select(".cdv-word-paragraph[contenteditable]")),"native Word editor");
      await enter(".cdv-word-paragraph[contenteditable]","Styled revised");
      await wait(()=>host.ev("!"+select("button[aria-label=Save]")+".disabled"),"Word modified");
      await toggleByPointer();await wait(collapsed,"collapse while editing unsaved document");
      assert(await host.ev(toggle+".classList.contains('cdv-toolbar-dirty')"),"unsaved changes visible on collapsed header");
      assert(await host.ev("!!"+select(".cdv-word-paragraph[contenteditable]")),"collapsing preserves edit mode");
      await press("Open in external app");
      assert.equal(await host.ev("window.__externalCalls.length"),1,"unsaved edit cannot open stale original");
      // The native warning overlaps the top-right action until dismissed.
      await wait(()=>host.ev("[...document.querySelectorAll('.notice')].some(e=>e.textContent.includes('Save or discard document changes'))"),"unsaved warning");
      await host.ev("[...document.querySelectorAll('.notice')].find(e=>e.textContent.includes('Save or discard document changes'))?.click()");
      await host.ev("app.openWithDefaultApp=window.__originalExternal;delete window.__originalExternal;delete window.__externalCalls");

      await enter(".cdv-word-table .cdv-word-paragraph[contenteditable]","New table value");
      await save();
      let saved=await JSZip.loadAsync(await readFile(join(host.vault,"Document.docx"))),original=await JSZip.loadAsync(fixtures.get("Document.docx"));
      const doc=await saved.file("word/document.xml").async("string");
      assert(doc.includes("revised")&&doc.includes("New table value")&&doc.includes("w:b")&&doc.includes("w:i"));
      assert.equal(await saved.file("word/styles.xml").async("string"),await original.file("word/styles.xml").async("string"));
      await open("Workbook.xlsx");
      await wait(()=>host.ev(select('[data-cell="A1"]')+"?.textContent==='Original string'&&"+select('[data-cell="C1"]')+"?.textContent==='4'"),"spreadsheet shared strings and cached formula");
      await press("Edit");
      await wait(()=>host.ev("!!"+select(".cdv-cell-formula")+ "&&!"+select(".cdv-cell-formula")+".readOnly"),"spreadsheet editable grid");
      await host.ev(select('[data-cell="B1"]')+".click()");
      await enter(".cdv-cell-formula","7");
      await wait(()=>host.ev(select('[data-cell="C1"]')+".textContent==='14'"),"live spreadsheet recalculation");
      await host.ev(select('[data-cell="A2"]')+".click()");
      await enter(".cdv-cell-formula","=SUM(B1:C1)");
      await wait(()=>host.ev(select('[data-cell="A2"]')+".textContent==='21'"),"new formula cell");
      await host.ev("(()=>{const e="+select('select[aria-label="Worksheet"]')+";e.value='1';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
      await wait(()=>host.ev(select('[data-cell="A1"]')+".textContent==='8'"),"cross-sheet formula recalculated");
      await save();
      saved=await JSZip.loadAsync(await readFile(join(host.vault,"Workbook.xlsx")));original=await JSZip.loadAsync(fixtures.get("Workbook.xlsx"));
      const sheet=await saved.file("xl/worksheets/sheet7.xml").async("string"),second=await saved.file("xl/worksheets/sheet2.xml").async("string");
      assert(/<c r="B1"[^>]*>\s*<v>7<\/v>/.test(sheet),sheet);
      assert(sheet.includes("<f>SUM(B1:C1)</f>")&&sheet.includes("<v>21</v>")&&sheet.includes("<v>14</v>")&&sheet.includes('ref="A3:B3"'));
      assert(second.includes("<f>First!B1+1</f>")&&second.includes("<v>8</v>"));
      assert.equal(await saved.file("xl/styles.xml").async("string"),await original.file("xl/styles.xml").async("string"));
      assert.equal(await saved.file("xl/sharedStrings.xml").async("string"),await original.file("xl/sharedStrings.xml").async("string"));
      await open("Slides.pptx");
      await wait(()=>host.ev(select(".cdv-slide")+"?.textContent.includes('First slide')&&!!"+select(".cdv-slide img")),"first slide, local image and relationship order");
      await host.ev("(()=>{const e="+select('select[aria-label="Slide"]')+";e.value='1';e.dispatchEvent(new Event('change',{bubbles:true}));})()");
      await wait(()=>host.ev(select(".cdv-slide")+"?.textContent.includes('Second slide')"),"second slide");
      await press("Edit");
      await wait(()=>host.ev("!!"+select(".cdv-slide-paragraph[contenteditable]")),"slide text editable");
      await enter(".cdv-slide-paragraph[contenteditable]","Updated second slide");
      await save();
      saved=await JSZip.loadAsync(await readFile(join(host.vault,"Slides.pptx")));original=await JSZip.loadAsync(fixtures.get("Slides.pptx"));
      assert((await saved.file("ppt/slides/slide3.xml").async("string")).includes("Updated second slide"));
      assert.equal(await saved.file("ppt/slides/slide9.xml").async("string"),await original.file("ppt/slides/slide9.xml").async("string"));
      assert.deepEqual(await saved.file("ppt/media/image.png").async("nodebuffer"),await original.file("ppt/media/image.png").async("nodebuffer"));
      for(const name of ["Delimited.csv","Delimited.tsv"]){
        await open(name);await wait(()=>host.ev("!!"+select('[data-cell="B2"]')),"delimited grid");
        await press("Edit");await wait(()=>host.ev("!!"+select(".cdv-cell-formula")+"&&!"+select(".cdv-cell-formula")+".readOnly"),"delimited edit");
        await host.ev(select('[data-cell="B2"]')+".click()");await enter(".cdv-cell-formula",'New, "value"');await save();
        const text=await disk(host,name);assert(text.includes('New, ""value""'));
        if(name.endsWith(".csv"))assert(text.startsWith("\ufeff")&&text.endsWith("\r\n"));
      }
      await open("Long.json");
      if(mobile){
        const info=await host.ev("(()=>{const body="+select(".cdv-body")+",pre="+select(".cdv-text")+";body.scrollTop=body.scrollHeight;const t=pre.firstChild,r=document.createRange();r.setStart(t,t.length-4);r.setEnd(t,t.length-1);const end=r.getBoundingClientRect(),viewport=body.getBoundingClientRect(),s=getComputedStyle(body);return {end:end.bottom,viewport:viewport.bottom,padding:parseFloat(s.paddingBottom),body:document.body.className,bottom:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--view-bottom-spacing'))||0,navbar:[...document.querySelectorAll('.mobile-navbar,.mobile-toolbar')].map(e=>({top:e.getBoundingClientRect().top,height:e.getBoundingClientRect().height}))}})()");
        assert(info.end<=info.viewport+1,JSON.stringify(info));
        if(/is-floating-nav|auto-full-screen/.test(info.body))assert(info.padding>=10+info.bottom-1,JSON.stringify(info));
        for(const nav of info.navbar.filter(n=>n.height>0&&n.top>info.viewport-130&&n.top<info.viewport))assert(info.end<=nav.top+2,JSON.stringify(info));
      }
      await close(host,"Long.json");
      for(const name of fixtures.keys()){await close(host,name);await host.ev(expression("const f=app.vault.getFileByPath("+JSON.stringify(name)+");if(f)await app.vault.delete(f)"));}
      console.log("PASS local Office file round trips and "+(mobile?"phone":"desktop")+" document interaction");
    }
  });
  await step("Original directory physical operations, touch menus and external open",async()=>{
    for(const [host,mobile] of [[a,false],[b,true]]){
      const tree="Physical test",src=tree+"/Source",dst=tree+"/Target";
      await host.ev(expression("await app.vault.createFolder("+JSON.stringify(tree)+");await app.vault.createFolder("+JSON.stringify(src)+");await app.vault.createFolder("+JSON.stringify(dst)+");await app.vault.create("+JSON.stringify(src+"/Original.md")+",'# Physical fixture\\n')"));
      const query=sel=>"document.querySelector("+JSON.stringify(sel)+")";
      const row=path=>".cw-physical-row[data-path="+JSON.stringify(path)+"]";
      const openWorkspace=async()=>{
        await host.ev(appPlugin+".workspaceController.open()");
        await wait(()=>host.ev("!!document.querySelector('.cw-workspace')&&document.querySelector('.cw-workspace').getBoundingClientRect().width>80"),"workspace visible");
      };
      await openWorkspace();
      await host.ev("(()=>{const root=document.querySelector('.cw-workspace');if(!root.classList.contains('cw-wide')&&root.classList.contains('cw-show-list'))root.querySelector('.cw-list-heading .cw-icon')?.click();})()");
      await wait(()=>host.ev("!!"+query('[data-nav-id="physical:"]')),"original tree navigation");
      await host.ev(query('[data-nav-id="physical:"]')+".click()");
      await wait(()=>host.ev("!!"+query(".cw-physical-tree")),"original directory");
      const expand=async path=>{
        await wait(()=>host.ev("!!"+query(row(path))),"directory row "+path);
        await host.ev("(()=>{const e="+query(row(path))+";if(e.getAttribute('aria-expanded')==='false')e.click()})()");
      };
      await expand(tree);await expand(src);
      const menu=async selector=>{
        await wait(()=>host.ev("!document.querySelector('.cw-workspace-menu')"),"prior context dismissed");
        await wait(()=>host.ev("!!"+query(selector)),"mounted physical menu target "+selector);
        if(!mobile)await host.ev(query(selector)+".dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))");
        else{
          await host.ev(query(selector)+".scrollIntoView({block:'nearest'})");await sleep(230);
          const point=await wait(()=>host.ev("(()=>{const e="+query(selector)+",r=e?.getBoundingClientRect();if(!r)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()"),"touch target "+selector);
          await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{...point,id:1}]});await sleep(680);
          await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }
        await wait(()=>host.ev("!!document.querySelector('.cw-workspace-menu')"),"physical context menu "+selector);
      };
      const choice=label=>"[...document.querySelectorAll('.cw-workspace-menu .menu-item-title')].find(e=>e.textContent==="+JSON.stringify(label)+")?.closest('.menu-item')";
      const choose=async label=>{
        await wait(()=>host.ev("!!("+choice(label)+")"),"physical menu choice "+label);
        assert(!await host.ev("("+choice(label)+").classList.contains('is-disabled')"),"enabled action "+label);
        await host.ev("("+choice(label)+").scrollIntoView({block:'nearest'})");
        await sleep(180);
        let previous;
        const point=await wait(async()=>{
          const hit=await host.ev("(()=>{const e=("+choice(label)+"),r=e?.getBoundingClientRect();if(!r)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()");
          const stable=hit&&previous&&Math.abs(hit.x-previous.x)<1&&Math.abs(hit.y-previous.y)<1;
          previous=hit;return stable?hit:false;
        },"stable visible menu choice "+label);
        if(mobile){
          await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{...point,id:1}]});await sleep(80);await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        }else{
          await host.send("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",clickCount:1});
          await host.send("Input.dispatchMouseEvent",{type:"mouseReleased",...point,button:"left",clickCount:1});
        }
        await wait(()=>host.ev("!document.querySelector('.cw-workspace-menu')"),"selected menu dismissed "+label);
        await sleep(100);
      };
      const prompt=async(name,heading)=>{
        await wait(()=>host.ev("!!document.querySelector('.cw-action-page input[type=text]')"),"physical name prompt",10000).catch(async e=>{console.log("Physical prompt diagnostics",mobile,await host.ev("JSON.stringify({notices:[...document.querySelectorAll('.notice')].map(e=>e.textContent),panels:[...document.querySelectorAll('.cw-action-page,.modal')].map(e=>e.textContent.slice(0,500)),menus:[...document.querySelectorAll('.cw-workspace-menu')].map(e=>e.textContent.slice(0,200)),body:document.body.className,scope:"+store+".scope})"));throw e;});
        assert.equal(await host.ev("document.querySelector('.cw-action-page .cw-action-header h3').textContent"),heading,"selected correct physical action");
        await host.ev("(()=>{const e=document.querySelector('.cw-action-page input[type=text]');e.value="+JSON.stringify(name)+";e.dispatchEvent(new Event('input',{bubbles:true}));[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==='Apply').click()})()");
        await wait(()=>host.ev("!document.querySelector('.cw-action-page')"),"name prompt closed");
      };
      const picker=async path=>{
        const match="[...document.querySelectorAll('.cw-picker-item')].find(b=>b.textContent.trim()==="+JSON.stringify(path)+")";
        await wait(()=>host.ev("!!("+match+")"),"destination "+path);
        await host.ev("("+match+").click()");
        await wait(()=>host.ev("!document.querySelector('.cw-action-page')"),"destination chosen");
      };
      const exists=(path,yes=true)=>wait(()=>host.ev("!!app.vault.getAbstractFileByPath("+JSON.stringify(path)+")==="+yes),(yes?"created ":"removed ")+path);
      const original=src+"/Original.md",renamed=src+"/Renamed.md";
      console.log("Physical directory fixture ready",mobile?"phone":"desktop");
      const id=await host.ev(store+".resourceFor(app.vault.getFileByPath("+JSON.stringify(original)+")).id");
      await menu(row(original));
      assert(await host.ev("("+choice("Move actual file to trash")+").classList.contains('is-warning')"),"danger action red");
      await host.ev("window.__nativeExternal=app.openWithDefaultApp;window.__physicalOpen=[];app.openWithDefaultApp=(path,force)=>window.__physicalOpen.push({path,force})");
      await choose("Open in external app");
      await wait(()=>host.ev("window.__physicalOpen.length===1"),"workspace external action");
      assert.deepEqual(await host.ev("window.__physicalOpen"),[{path:original,force:true}]);
      await host.ev("app.openWithDefaultApp=window.__nativeExternal;delete window.__nativeExternal;delete window.__physicalOpen");
      await menu(row(original));await choose("Rename actual file or folder");await prompt("Renamed.md","Rename actual file or folder");
      await exists(renamed);await exists(original,false);
      assert.equal(await host.ev(store+".resourceFor(app.vault.getFileByPath("+JSON.stringify(renamed)+")).id"),id);
      await menu(row(renamed));await choose("Duplicate actual file or folder");
      const duplicate=src+"/Renamed copy.md";await exists(duplicate);
      await menu(row(duplicate));await choose("Move to original folder");await picker(dst);
      const moved=dst+"/Renamed copy.md";await exists(moved);await exists(duplicate,false);await expand(dst);
      await menu(row(moved));await choose("Copy to original folder");await picker(src);await exists(duplicate);
      assert.equal(await disk(host,duplicate),"# Physical fixture\n");
      await menu(row(duplicate));await choose("Move actual file to trash");
      await wait(()=>host.ev("[...document.querySelectorAll('.cw-action-page button')].some(b=>b.textContent==='Confirm')"),"trash confirmation");
      await host.ev("[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==='Confirm').click()");
      await exists(duplicate,false);
      await menu(row(src));await choose("New physical folder");await prompt("Nested","New physical folder");
      await exists(src+"/Nested");await expand(src+"/Nested");
      await menu(row(src+"/Nested"));await choose("New file here");await prompt("New.xlsx","New file");
      await exists(src+"/Nested/New.xlsx");
      const newBook=await JSZip.loadAsync(await readFile(join(host.vault,src,"Nested","New.xlsx")));
      assert(newBook.file("xl/workbook.xml")&&newBook.file("xl/worksheets/sheet1.xml"));
      await openWorkspace();await wait(()=>host.ev("!!"+query(".cw-physical-tree")),"return to physical tree");
      await expand(tree);await expand(src);await expand(src+"/Nested");
      await menu(row(src+"/Nested"));await choose("Copy to original folder");await picker(dst);
      await exists(dst+"/Nested/New.xlsx");
      await menu(row(src+"/Nested"));await choose("Move actual file to trash");
      await wait(()=>host.ev("[...document.querySelectorAll('.cw-action-page button')].some(b=>b.textContent==='Confirm')"),"folder trash confirmation");
      await host.ev("[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==='Confirm').click()");
      await exists(src+"/Nested",false);
      await expand("Compressed Workspace");
      await menu(row("Compressed Workspace/index.json"));
      assert(await host.ev("("+choice("Move actual file to trash")+").classList.contains('is-disabled')"),"metadata protected");
      await host.ev("document.body.click()");
      await wait(()=>host.ev("!document.querySelector('.cw-workspace-menu')"),"context dismissed");
      console.log("PASS physical directory operations on "+(mobile?"phone":"desktop"));
    }
  });
  await step("Early local edits merge into a delayed room while the phone keeps typing",async()=>{
    const file="Delayed room.md",name=JSON.stringify(file),base="## Shared heading\n\nAlpha phone paragraph.\n\nBeta desktop paragraph.\n\n| One | Two |\n| --- | --- |\n| three | four |\n";
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")',session=controller+".collaborationFor("+name+")";
    for(const [host,display,username] of [[a,"Desktop draft test","desktop"],[b,"Phone draft test","phone"]]){
      // Earlier replica failover cases deliberately clear the service URL.
      await settings(host,{syncBackend:"selfhost",url,username,allowHttp:true,collaborationMode:"off",autoSync:false,liveSync:false,collaborationName:display,showCollaborationStatus:true});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
      await host.ev(expression("await app.vault.create("+name+","+JSON.stringify(base)+")"));
    }
    const open=host=>host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+name+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur()"));
    const editDesktop=(index,added)=>a.ev(expression("const e="+rich+",editor=e.__lexicalEditor;editor.update(()=>{const node=editor.getEditorState()._nodeMap.get('root').getChildAtIndex("+index+").getFirstChild();node.spliceText(node.getTextContentSize(),0,"+JSON.stringify(added)+",false);},{discrete:true})"));
    const relay=new WebSocketServer({host:"127.0.0.1",port:0}),upstreams=new Set();
    await new Promise((resolve,reject)=>{relay.once("listening",resolve);relay.once("error",reject);});
    let readySeen=false,readyCount=0,released=false,flush=()=>{};
    relay.on("connection",client=>{
      const upstream=new RelaySocket(url.replace(/^http/,"ws")+"realtime"),outgoing=[],incoming=[];
      upstreams.add(upstream);let holding=false;
      client.on("message",data=>{if(upstream.readyState===1)upstream.send(data.toString());else outgoing.push(data.toString());});
      upstream.on("open",()=>{for(const data of outgoing)upstream.send(data);outgoing.length=0;});
      upstream.on("message",data=>{
        const raw=data.toString(),message=JSON.parse(raw);
        if(message.type==="ready"){readySeen=true;readyCount++;holding=!released;}
        if(holding&&!released)incoming.push(raw);else if(client.readyState===1)client.send(raw);
      });
      flush=()=>{released=true;holding=false;for(const raw of incoming)if(client.readyState===1)client.send(raw);incoming.length=0;};
      upstream.on("error",()=>client.close());upstream.on("close",()=>{upstreams.delete(upstream);if(client.readyState===1)client.close();});client.on("close",()=>upstream.close());
    });
    try{
      await settings(a,{syncBackend:"selfhost",collaborationMode:"sync"});
      await open(a);
      await wait(()=>a.ev(session+"?.adopted&&"+session+"?.confirmed"),"desktop room ready");
      const tableKey=await a.ev("(()=>{const state=("+rich+").__lexicalEditor.getEditorState();return state.read(()=>state._nodeMap.get('root').getChildren().find(n=>n.getType()==='table').getKey())})()");
      await b.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'keyboard'})"));
      await settings(b,{collaborationMode:"server",collaborationUrl:"http://127.0.0.1:"+relay.address().port+"/vault/shared/",collaborationUsername:"phone"});
      await b.ev(controller+".setCredentials('phone-fixture',"+JSON.stringify(phrase)+",'collaboration')");
      await open(b);
      await wait(()=>readySeen,"delay actual ready message");
      const point=await wait(()=>b.ev("(()=>{const e="+rich+",p=[...e.querySelectorAll('p')].find(p=>p.textContent.includes('Alpha phone'));const r=p.getBoundingClientRect();const x=r.left+12,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()"),"phone tap on visible local body");
      await b.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});await sleep(65);await b.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await wait(()=>b.ev("document.activeElement===("+rich+")"),"local phone focus before room ready");
      await b.ev("(window.__draftLocal="+rich+",true)");
      await b.send("Input.insertText",{text:" EARLY-PHONE "});
      await wait(async()=> (await disk(b,file)).includes("EARLY-PHONE"),"local edit saved before ready");
      assert(await b.ev(session+"&&!"+session+".editable&&!"+controller+".suspended.has("+name+")"),"early typing keeps original connection alive");
      await editDesktop(2," REMOTE-BEFORE-READY ");
      await wait(async()=> (await disk(a,file)).includes("REMOTE-BEFORE-READY"),"desktop concurrent edit");
      await b.ev("window.__slowSession="+session+";true");
      for(const client of relay.clients)client.close(4000,"fixture disconnect before ready");
      await wait(()=>readyCount>=2,"actual socket reconnect before ready",20000);
      assert(await b.ev("window.__slowSession==="+session+"&&"+session+".connectionFailure!==undefined"),"transport retry keeps the same candidate");
      // Deliberately exceed the former 12-second editor-level total
      // deadline while the encrypted replay/ready response is delayed.
      await sleep(14000);
      assert(await b.ev("window.__slowSession==="+session+"&&window.__draftLocal===( "+rich+")&&document.activeElement===window.__draftLocal&&!"+session+".editable"),"slow connection retains the same session and focused draft");
      assert(await b.ev("![...document.querySelectorAll('.notice')].some(e=>e.textContent.includes('did not become ready'))"),"old timeout must not abort a progressing room");
      flush();
      await wait(async()=> (await disk(a,file)).includes("EARLY-PHONE")&&(await disk(b,file)).includes("REMOTE-BEFORE-READY")&&await b.ev(session+"?.draftConnected&&"+session+".members.length===2"),"draft merged both ways without blur",20000);
      assert(await b.ev("window.__draftLocal===("+rich+")&&document.activeElement===window.__draftLocal&&!"+session+".adopted"),"actual focused mobile root survives merge");
      await wait(()=>b.ev("!!document.querySelector('.compressed-collab-indicator-phone:not([hidden])')"),"phone room information appears while editor is focused");
      await b.ev("app.commands.executeCommandById('compressed-obsidian:collaboration-status')");
      await wait(()=>b.ev("[...document.querySelectorAll('.notice')].some(e=>e.textContent.includes('Desktop draft test')&&e.textContent.includes('Phone draft test'))"),"explicit room information includes both names");
      await b.send("Input.insertText",{text:" CONTINUED-PHONE "});
      await wait(async()=> (await disk(a,file)).includes("CONTINUED-PHONE"),"continued typing sends to real peer");
      await editDesktop(2," REMOTE-AFTER-READY ");
      await wait(async()=> (await disk(b,file)).includes("REMOTE-AFTER-READY"),"continued peer update reaches focused local editor");
      assert(await b.ev("window.__draftLocal===("+rich+")&&document.activeElement===window.__draftLocal"),"no keyboard focus change while bridging");
      await wait(async()=> (await disk(a,file))===(await disk(b,file)),"identical canonical Markdown saved by both clients");
      const left=await disk(a,file),right=await disk(b,file);
      assert.equal(left,right);assert(left.includes("Shared heading")&&left.includes("three")&&left.includes("four"));
      const retained=await a.ev("(()=>{const state=("+rich+").__lexicalEditor.getEditorState();return state.read(()=>state._nodeMap.get('root').getChildren().find(n=>n.getType()==='table').getKey())})()");
      assert.equal(retained,tableKey,"unrelated table retains its shared node identity");
      assert.equal(left.split("EARLY-PHONE").length,2);assert.equal(left.split("CONTINUED-PHONE").length,2);
      await b.ev("document.activeElement.blur()");
      await wait(()=>b.ev(session+"?.adopted&&"+session+"?.confirmed"),"safe adoption when the user leaves the editor");
      assert.equal((await disk(b,file)).trimEnd(),(await disk(a,file)).trimEnd());
      await close(b,file);await wait(()=>b.ev("!"+controller+".isCollaborating("+name+")"),"draft room drains and closes");
      await open(b);await wait(()=>b.ev(session+"?.adopted&&"+session+"?.confirmed"),"merged revision reopens without source mismatch");
      assert.equal((await disk(b,file)).trimEnd(),(await disk(a,file)).trimEnd());
      console.log("PASS delayed room local/remote merge, real typing, room presence, focus, and reopening");
    }finally{
      for(const host of [a,b]){await close(host,file);await settings(host,{collaborationMode:"off"});}
      for(const c of relay.clients)c.terminate();for(const c of upstreams)c.terminate();
      await new Promise(resolve=>relay.close(resolve));
    }
  });
  await step("Early local edits with nested, numbered and task lists keep both collaborators connected",async()=>{
    const file="Projection.md",name=JSON.stringify(file),base="Alpha beta gamma.\n\n**bold** normal *italic* end.\n\n- Item one\n  - Nested one\n  - Nested two\n- Item two\n\n3. Numbered one\n4. Numbered two\n\n- [ ] Task one\n- [x] Task two\n\n## Heading\n\n| One | Two |\n| --- | --- |\n| three | four |\n";
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")',session=controller+".collaborationFor("+name+")";
    for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
      await settings(host,{syncBackend:"selfhost",url,username,allowHttp:true,collaborationMode:"off",autoSync:false,liveSync:false,collaborationName:username});
      await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
      await host.ev(expression("await app.vault.create("+name+","+JSON.stringify(base)+")"));
      await host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+name+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur()"));
      await wait(()=>host.ev("!!("+rich+")?.__lexicalEditor"),"local editor");
      await host.ev("("+rich+").focus()");
      await host.ev(expression("const e=("+rich+").__lexicalEditor;e.update(()=>{e.getEditorState()._nodeMap.get('root').getFirstChild().getFirstChild().selectEnd()},{discrete:true})"));
      await settings(host,{collaborationMode:"sync"});
      await wait(()=>host.ev(session+"?.editable&&"+session+"?.draftConnected"),"connected draft");
      assert(await host.ev("!"+session+".adopted&&document.activeElement===("+rich+")"),"focus retains the local draft bridge");
      await host.ev("window.__projectionSession="+session+";window.__projectionRoot="+rich+";true");
    }
    const debug=async()=>{for(const host of [a,b])console.log("DIAG",await host.ev("JSON.stringify({status:"+session+"?.status,error:"+session+"?.error,paused:"+controller+".paused.has("+name+"),suspended:"+controller+".suspended.has("+name+"),notice:[...document.querySelectorAll('.notice')].map(x=>x.textContent),active:("+rich+")?.textContent,staged:document.querySelector('.compressed-editor-staging .compressed-note-content')?.textContent})"),host.logs.slice(-8));};
    const select=async(host,index,which="end")=>host.ev(expression("const e=("+rich+").__lexicalEditor;("+rich+").focus();e.update(()=>{const n=e.getEditorState()._nodeMap.get('root').getChildAtIndex("+index+").getAllTextNodes().at("+ (which==="end"?"-1":"0")+");"+(which==="end"?"n.selectEnd()":"n.selectStart()")+"},{discrete:true})"));
    const connected=host=>host.ev(session+"?.editable&&"+session+"?.draftConnected&&"+session+".status==='online'&&"+session+"===window.__projectionSession&&("+rich+")===window.__projectionRoot&&!"+controller+".suspended.has("+name+")");
    const settle=async(token)=>wait(async()=>{const x=await disk(a,file),y=await disk(b,file);return x===y&&x.includes(token)&&await connected(a)&&await connected(b);},"converged "+token,15000).catch(async e=>{await debug();throw e;});
    try{
      await select(a,0);await a.send("Input.insertText",{text:" 中文A "});await settle("中文");
      await select(b,1);await b.send("Input.insertText",{text:" PHONE1 "});await settle("PHONE1");
      await select(a,1,"start");await a.send("Input.insertText",{text:" START "});await settle("START");
      await select(b,0);await b.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});await b.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});await b.send("Input.insertText",{text:" NEW-PARAGRAPH "});await settle("NEW-PARAGRAPH");
      await select(a,3);await a.send("Input.insertText",{text:" NEXT "});await settle("NEXT");
      // Each side has edited both while still using its focused local draft.
      // Nested hierarchy, numbering, task status and formatting must survive
      // mirroring unrelated text, not merely avoid the former exception.
      const result=await disk(a,file);
      assert.match(result,/- Item one\n  - Nested one\n  - Nested two\n- Item two/);
      assert.match(result,/3\. Numbered one\n4\. Numbered two/);
      assert.match(result,/- \[ \] Task one\n- \[x\] Task two/);
      assert.match(result,/\*\*bold\*\*/);
      assert.match(result,/\*italic\*/);
      assert(result.includes("## Heading")&&result.includes("three")&&result.includes("four"));
      for(const token of ["PHONE1","START","NEW-PARAGRAPH","NEXT"])assert.equal(result.split(token).length,2,token+" retained exactly once");
      for(const host of [a,b]){
        await host.ev("document.activeElement?.blur()");
        await wait(()=>host.ev(session+"?.adopted&&"+session+"?.confirmed&&"+session+"===window.__projectionSession"),"adopts same session after blur");
      }
      // Continue editing the adopted CRDT, then reconnect without replacing
      // either session. The saved Markdown must remain identical.
      await select(b,0);await b.send("Input.insertText",{text:" ADOPTED-PHONE "});
      await wait(async()=>{const x=await disk(a,file);return x===(await disk(b,file))&&x.includes("ADOPTED-PHONE");},"adopted edit converges");
      await a.ev(session+".socket.close(4000,'projection regression reconnect')");
      await wait(()=>a.ev(session+"?.status==='offline'"),"client temporarily offline");
      await select(a,0);await a.send("Input.insertText",{text:" RECONNECTED-DESKTOP "});
      await wait(async()=>{const x=await disk(a,file);return x===(await disk(b,file))&&x.includes("RECONNECTED-DESKTOP")&&await a.ev(session+"?.status==='online'&&"+session+"===window.__projectionSession")&&await b.ev(session+"?.status==='online'&&"+session+"===window.__projectionSession");},"same room converges after reconnect",30000);
      console.log("PASS nested lists, two focused editors, ordinary input, adoption and reconnect");
    }finally{for(const host of [a,b]){await close(host,file);await settings(host,{collaborationMode:"off"});}}
  });
  await step("Mobile editor recovery preserves the body, focus and toolbar through delayed and failed collaboration",async()=>{
    const host=b,file="Editor recovery fixture.md",original="Keep this original body visible.\n\nSecond paragraph.\n";
    const activeSurface=".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging)";
    const rich="document.querySelector("+JSON.stringify(activeSurface+" .compressed-note-content")+")";
    const activeToolbar="document.querySelector('.workspace-leaf.mod-active .compressed-toolbar-slot')";
    const session=controller+".collaborationFor("+JSON.stringify(file)+")";
    const staged="!!document.querySelector('.workspace-leaf.mod-active .compressed-editor-staging')";
    const state=()=>host.ev("(()=>{const r="+rich+",t="+activeToolbar+";return {text:r?.textContent,editable:r?.isContentEditable,visible:!!r&&r.getBoundingClientRect().height>0&&getComputedStyle(r).visibility==='visible',focused:document.activeElement===r,toolbar:!!t&&!t.hidden&&t.getBoundingClientRect().height>0,staged:"+staged+",session:"+session+"?.status}})()");
    const open=()=>host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+JSON.stringify(file)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});document.activeElement?.blur()"));
    const mode=async value=>{
      await host.ev(expression("const leaf=app.workspace.activeLeaf,s=leaf.getViewState();await leaf.setViewState({...s,state:{...s.state,mode:"+JSON.stringify(value)+",source:false}})"));
      if(value==="source")await wait(async()=>{const x=await state();return x.visible&&x.editable&&x.text.includes("Second paragraph.")&&x.text.includes("RECOVERY-INPUT");},"editable body after mode switch");
      else await wait(()=>host.ev("!!document.querySelector('.workspace-leaf.mod-active .markdown-reading-view')"),"native reading mode");
    };
    const tapBody=async()=>{
      const point=await wait(()=>host.ev("(()=>{const e="+rich+",p=e?.querySelector('p'),r=p?.getBoundingClientRect();if(!r)return false;const x=r.left+Math.min(20,r.width/2),y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()"),"visible paragraph");
      await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
      await sleep(70);await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await wait(async()=>{const x=await state();return x.focused&&x.editable&&x.toolbar&&x.visible;},"actual touch focuses the visible editor without a keyboard inset");
    };
    const fixture=new WebSocketServer({host:"127.0.0.1",port:0});
    await new Promise((resolve,reject)=>{fixture.once("listening",resolve);fixture.once("error",reject);});
    let behavior="stall",connections=0;
    fixture.on("connection",ws=>{
      connections++;
      ws.on("message",()=>{if(behavior==="reject"&&ws.readyState===1)ws.send(JSON.stringify({type:"error",message:"Fixture rejects collaboration"}));});
    });
    try{
      await settings(host,{collaborationMode:"off",autoSync:false,liveSync:false});
      await host.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'keyboard'});await app.vault.create("+JSON.stringify(file)+","+JSON.stringify(original)+")"));
      await open();
      await wait(async()=>{const x=await state();return x.visible&&x.editable&&x.text.includes("Keep this original body");},"initial visible local body");
      const endpoint="http://127.0.0.1:"+fixture.address().port+"/vault/editor-recovery/";
      await settings(host,{syncBackend:"selfhost",collaborationMode:"server",collaborationUrl:endpoint,collaborationUsername:"phone",collaborationName:"Recovery fixture",allowHttp:true});
      await host.ev(controller+".setCredentials('phone-fixture',"+JSON.stringify(phrase)+",'collaboration')");
      // A real stalled socket formerly replaced the entire note with a
      // permanently blank, read-only editor. Observe every sample, not just
      // eventual recovery. The native CM buffer and file remain untouched.
      await wait(()=>host.ev(staged),"stalled collaboration candidate");
      await wait(()=>connections>0,"fixture receives socket connection");
      await host.ev("window.__stalledSession="+session+";true");
      const deadline=Date.now()+14000;
      while(Date.now()<deadline){
        const x=await state();
        assert(x.visible&&x.editable&&x.text.includes("Keep this original body"),JSON.stringify(x));
        await sleep(150);
      }
      assert.equal(await disk(host,file),original);
      assert(await host.ev("window.__stalledSession==="+session+"&&"+staged),"past the old total deadline the same candidate remains");
      await wait(()=>host.ev(session+"?.connectionFailure==='authenticate'"),"stalled authentication identified",25000);
      await wait(()=>connections>=2,"transport reconnects after missing authentication");
      assert(await host.ev("window.__stalledSession==="+session+"&&"+staged+"&&!"+controller+".autoJoinFailures.has("+JSON.stringify(file)+")"),"retry must keep the same local draft and collaboration session");
      await wait(()=>host.ev("document.querySelector('.compressed-collab-indicator-phone')?.dataset.state==='offline'"),"network retry appears in the phone header");
      await tapBody();
      await host.ev("document.documentElement.style.setProperty('--keyboard-height','280px')");
      await sleep(100);
      await host.ev("document.documentElement.style.setProperty('--keyboard-height','0px')");
      await sleep(550);
      const afterInset=await state();assert(afterInset.focused&&afterInset.toolbar&&afterInset.editable,JSON.stringify(afterInset));
      await host.send("Input.insertText",{text:" RECOVERY-INPUT "});
      await wait(async()=> (await disk(host,file)).includes("RECOVERY-INPUT"),"typing saved after transient zero keyboard inset");
      assert((await disk(host,file)).includes("Second paragraph."));
      assert(await host.ev("!"+controller+".suspended.has("+JSON.stringify(file)+")"),"local typing must never suspend room preparation");
      assert(await host.ev("![...document.querySelectorAll('.notice')].some(e=>e.textContent.includes('Local editing continued'))"),"no erroneous suspension toast");
      await host.ev("document.documentElement.style.removeProperty('--keyboard-height');document.activeElement?.blur()");
      // Repeat the user's double mode switch while the service rejects
      // authentication. Old React cleanup must not erase a new editor.
      behavior="reject";
      await settings(host,{collaborationMode:"off"});
      await settings(host,{collaborationMode:"server",collaborationUrl:endpoint});
      for(let i=0;i<3;i++){await mode("preview");await mode("source");}
      await wait(()=>host.ev(controller+".autoJoinFailures.has("+JSON.stringify(file)+")||"+controller+".suspended.has("+JSON.stringify(file)+")"),"failed join is tracked");
      for(let i=0;i<15;i++){const x=await state();assert(x.visible&&x.editable&&x.text.includes("Second paragraph."),JSON.stringify(x));await sleep(150);}
      await tapBody();
      await host.send("Input.insertText",{text:" RETRY-INPUT "});
      await wait(async()=> (await disk(host,file)).includes("RETRY-INPUT"),"editing remains available after rejected connection");
      // Enable the real service again. Its verified candidate may become
      // ready while the local editor is focused, but it cannot replace it.
      await settings(host,{collaborationMode:"off"});
      await host.ev("document.activeElement?.blur()");
      await close(host,file);await open();
      await wait(()=>host.ev("!!"+rich+"&&("+rich+").isContentEditable"),"local editor reopened");
      await tapBody();
      const localIdentity=rich;
      await host.ev("(window.__recoveryLocal="+localIdentity+",true)");
      await settings(host,{syncBackend:"selfhost",url,collaborationMode:"sync",collaborationName:"Recovery fixture"});
      await wait(()=>host.ev(session+"?.editable&&"+staged),"real session verified while local input is focused");
      assert(await host.ev("window.__recoveryLocal===("+rich+")&&document.activeElement===window.__recoveryLocal&&!"+session+".adopted"),"verified connection does not replace a focused editor");
      await host.ev("document.activeElement?.blur()");
      await wait(()=>host.ev(session+"?.adopted&&("+rich+").isContentEditable&&!"+staged),"ready room adopted only after focus leaves");
      const final=await state();assert(final.visible&&final.editable&&final.text.includes("RECOVERY-INPUT")&&final.text.includes("RETRY-INPUT"),JSON.stringify(final));
      await tapBody();await host.send("Input.insertText",{text:" ROOM-INPUT "});
      await wait(async()=> (await disk(host,file)).includes("ROOM-INPUT")&&await host.ev(session+".confirmed"),"typing in the recovered collaborative editor");
      await close(host,file);
      await wait(()=>host.ev("!"+controller+".isCollaborating("+JSON.stringify(file)+")"),"recovered room closes cleanly");
    }finally{
      await settings(host,{collaborationMode:"off"});
      for(const client of fixture.clients)client.terminate();
      await new Promise(resolve=>fixture.close(resolve));
    }
  });
  await step("Custom new tab, native note creation, daily placement, mobile focus and file sync status",async()=>{
    for(const [host,mobile] of [[a,false],[b,true]]){
      console.log("Feature fixture "+(mobile?"phone":"desktop"));
      await settings(host,{collaborationMode:"off",autoSync:false,liveSync:false});
      const patch=async p=>host.ev(expression("const plugin="+appPlugin+";await plugin.updateSettings({...plugin.editorSettings,..."+JSON.stringify(p)+"})"));
      const waitUI=(code,label)=>wait(()=>host.ev(code),label);
      const scope=await host.ev(expression("const s="+store+";const c=s.createCollection('Dashboard fixture','folder');await s.flush();s.setScope('collection:'+c.id);return 'collection:'+c.id"));
      await patch({dailyNoteScope:scope,dashboardEnabled:true});
      // Native command retains destination, but now creates a stable
      // managed note immediately, without an intermediate name prompt.
      const previous=await host.ev("app.workspace.getActiveFile()?.path??''");
      await host.ev("app.commands.executeCommandById('file-explorer:new-file-in-current-tab')");
      await waitUI("app.workspace.getActiveFile()?.path.startsWith('Compressed Workspace/notes/')&&app.workspace.getActiveFile()?.path!=="+JSON.stringify(previous)+"&&app.workspace.activeLeaf.view.getDisplayText().startsWith('Untitled')","native unnamed note");
      const note=await host.ev("app.workspace.getActiveFile().path");
      assert(await host.ev("!document.querySelector('.cw-action-page,.cw-inline-field')"));
      assert(await host.ev(store+".collection("+JSON.stringify(scope)+").members.includes("+store+".resourceFor(app.workspace.getActiveFile()).id)"),"native creation membership");
      await waitUI("!!document.querySelector('.workspace-leaf.mod-active .compressed-note-content[contenteditable=true]')","new note rich editor");
      if(mobile){
        await host.ev("document.activeElement?.blur()");
        await patch({mobileToolbarPosition:"keyboard"});
        await waitUI("document.querySelector('.workspace-leaf.mod-active .compressed-toolbar-slot').hidden","no keyboard toolbar before tap");
        const target=await wait(()=>host.ev("(()=>{const el=document.querySelector('.workspace-leaf.mod-active .compressed-note-content');const p=[...el?.querySelectorAll('p')??[]].find(p=>!p.closest('[contenteditable=false]'));const r=(p??el)?.getBoundingClientRect();if(!r)return false;const x=r.left+Math.min(12,r.width/2),y=r.top+Math.min(10,r.height/2),hit=document.elementFromPoint(x,y);return el.contains(hit)&&!hit.closest('[contenteditable=false]')?{x,y}:false})()"),"visible body tap");
        // Record whether focus happens inside the trusted touchend, before
        // synthetic clicks or asynchronous framework updates.
        await host.ev("(()=>{const el=document.querySelector('.workspace-leaf.mod-active .compressed-note-content');window.__tapSynchronous=false;window.__tapPhase=false;const on=e=>{window.__tapPhase=e.isTrusted;if(document.activeElement===el)el.blur();};window.addEventListener('touchend',on,true);const f=el.focus;el.focus=function(...args){if(window.__tapPhase)window.__tapSynchronous=true;return f.apply(this,args)};window.__tapClean=()=>{el.focus=f;window.removeEventListener('touchend',on,true)}})()");
        await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[target]});await sleep(60);await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        await waitUI("window.__tapSynchronous&&document.activeElement===document.querySelector('.workspace-leaf.mod-active .compressed-note-content')","trusted touchend focuses editable synchronously");
        await host.ev("window.__tapClean();document.documentElement.style.setProperty('--keyboard-height','280px')");
        await host.send("Input.insertText",{text:"Body touch input"});
        await wait(async()=> (await disk(host,note)).includes("Body touch input"),"keyboard input saved");
        await host.ev("document.documentElement.style.removeProperty('--keyboard-height');document.activeElement?.blur()");
        await waitUI("document.querySelector('.workspace-leaf.mod-active .compressed-toolbar-slot').hidden","toolbar hides after blur");
      }
      // Native empty view remains the actual leaf, while its contents are
      // replaced with configurable cards.
      await host.ev("app.commands.executeCommandById('workspace:new-tab')");
      await waitUI("app.workspace.activeLeaf?.getViewState().type==='empty'&&!!document.querySelector('.workspace-leaf.mod-active .cwd-dashboard')","native new tab dashboard");
      const root=".workspace-leaf.mod-active .cwd-dashboard";
      const query=sel=>"document.querySelector("+JSON.stringify(root+" "+sel)+")";
      const click=async(sel,withinDashboard=true)=>{
        const query=sel=>"document.querySelector("+JSON.stringify((withinDashboard?root+" ":"")+sel)+")";
        await waitUI("!!"+query(sel),"dashboard control "+sel);
        await host.ev(query(sel)+".scrollIntoView({block:'nearest'})");
        let previous;
        const point=await wait(async()=>{
          const hit=await host.ev("(()=>{const e="+query(sel)+",r=e?.getBoundingClientRect();if(!r)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false})()");
          const stable=hit&&previous&&Math.abs(hit.x-previous.x)<1&&Math.abs(hit.y-previous.y)<1;previous=hit;return stable?hit:false;
        },"visible dashboard control "+sel);
        if(mobile){await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});await sleep(60);await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});}
        else{await host.send("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",clickCount:1});await host.send("Input.dispatchMouseEvent",{type:"mouseReleased",...point,button:"left",clickCount:1});}
      };
      await click('button[aria-label="Customize"]');
      await waitUI("!!"+query('button[aria-label="Add card"]'),"dashboard edit mode");
      await click('button[aria-label="Add card"]');
      await waitUI("!!document.querySelector('.cw-action-page select')","add card configuration");
      const header=await host.ev("document.querySelector('.cw-action-page .cw-action-header h3').textContent");assert.equal(header,"Customize card");
      await waitUI("!!document.querySelector('.cw-action-buttons .modal-button-container button.mod-cta')","native modal action buttons");
      if(mobile){
        const geometry=await host.ev("(()=>{const g=document.querySelector('.cw-action-buttons .modal-button-container'),b=g.querySelector('button.mod-cta'),c=g.querySelector('button.mod-cancel'),r=g.getBoundingClientRect(),q=b.getBoundingClientRect();return {direction:getComputedStyle(g).flexDirection,width:r.width,button:q.width,height:q.height,cancel:!!c}})()");
        assert(geometry.direction==="column-reverse"&&geometry.cancel&&Math.abs(geometry.width-geometry.button)<2&&geometry.height>=40,JSON.stringify(geometry));
      }
      await host.ev("(()=>{const s=document.querySelector('.cw-action-page select');s.value='command';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
      await waitUI("!!document.querySelector('.cwd-target-search')","command card target picker");
      await host.ev("(()=>{const e=document.querySelector('.cwd-target-search');e.value='file-explorer:new-file-in-current-tab';e.dispatchEvent(new Event('input',{bubbles:true}));const s=[...document.querySelectorAll('.cw-action-page .setting-item')].find(r=>r.querySelector('.setting-item-name')?.textContent==='Target').querySelector('select.dropdown');s.value='file-explorer:new-file-in-current-tab';s.dispatchEvent(new Event('change',{bubbles:true}));const t=document.querySelector('.cw-action-page input[type=text]');t.value='Custom create';t.dispatchEvent(new Event('input',{bubbles:true}));})()");
      const values=await host.ev("(()=>{const p=document.querySelector('.cw-action-page');return {selects:[...p.querySelectorAll('select')].map(e=>({value:e.value,selected:e.selectedOptions[0]?.textContent})),inputs:[...p.querySelectorAll('input')].map(e=>({type:e.type,value:e.value})),buttons:[...p.querySelectorAll('button')].map(e=>e.textContent)}})()");
      assert(values.selects.some(e=>e.value==="file-explorer:new-file-in-current-tab"));
      await click(".cw-action-page .cw-action-buttons button.mod-cta",false);
      await waitUI("!document.querySelector('.cw-action-page')&&"+appPlugin+".editorSettings.dashboardCards.some(c=>c.title==='Custom create'&&c.target==='file-explorer:new-file-in-current-tab')","custom card persisted");
      const card=await host.ev(appPlugin+".editorSettings.dashboardCards.find(c=>c.title==='Custom create')");
      await waitUI("!!"+query('[data-card-id='+JSON.stringify(card.id)+']'),"card rendered");
      await click('[data-card-id='+JSON.stringify(card.id)+'] button[aria-label="Move up"]');
      await waitUI(appPlugin+".editorSettings.dashboardCards.at(-2)?.id==="+JSON.stringify(card.id),"card reorder saved");
      const stored=JSON.parse(await readFile(join(host.vault,".obsidian","plugins",pid,"data.json"),"utf8"));
      assert(stored.dashboardCards.some(c=>c.id===card.id&&c.title==="Custom create"));
      await click('button[aria-label="Done"]');
      await patch({dashboardEnabled:false});
      await waitUI("!document.querySelector('.cwd-dashboard')&&!!document.querySelector('.workspace-leaf.mod-active .empty-state-container:not(.cwd-native-hidden) .empty-state-action')","native empty page restored");
      await patch({dashboardEnabled:true});
      await waitUI("!!"+query('[data-card-id='+JSON.stringify(card.id)+'] button[aria-label="Run command"]'),"custom cards restored");
      await click('[data-card-id='+JSON.stringify(card.id)+'] button[aria-label="Run command"]');
      await waitUI("app.workspace.getActiveFile()?.path.startsWith('Compressed Workspace/notes/')&&app.workspace.getActiveFile()?.path!=="+JSON.stringify(note),"command card creates a second note");
      assert(await host.ev(store+".collection("+JSON.stringify(scope)+").members.includes("+store+".resourceFor(app.workspace.getActiveFile()).id)"));
      // Native Daily notes remains responsible for the physical format,
      // path, and template. The selected virtual organization is applied
      // on creation only, not by moving existing daily notes.
      const daily=await host.ev(expression("const p="+appPlugin+",v=app.vault;await v.createFolder('Journal');await v.create('Journal template.md','Daily template content');const d=app.internalPlugins.getEnabledPluginById('daily-notes');if(d)d.options={...d.options,folder:'Journal',format:'YYYY-MM-DD',template:'Journal template.md'};const day=new Date(2041,0,2);const file=await p.noteCreation.getDaily(day);return {path:file.path,id:p.workspaceController.store.resourceFor(file).id,native:!!d}"));
      assert(await host.ev(store+".collection("+JSON.stringify(scope)+").members.includes("+JSON.stringify(daily.id)+")"),"daily note selected virtual collection");
      if(daily.native){assert.equal(daily.path,"Journal/2041-01-02.md");assert((await disk(host,daily.path)).includes("Daily template content"));}
      const second=await host.ev(expression("return (await "+appPlugin+".noteCreation.getDaily(new Date(2041,0,2))).path"));
      assert.equal(second,daily.path);
      await patch({dailyNoteScope:"all"});
      assert.equal(await host.ev(expression("return (await "+appPlugin+".noteCreation.getDaily(new Date(2041,0,2))).path")),daily.path);
      assert(await host.ev(store+".collection("+JSON.stringify(scope)+").members.includes("+JSON.stringify(daily.id)+")"),"existing daily membership not moved");
      if(mobile){
        const core=await host.ev("!!app.internalPlugins.getEnabledPluginById('sync')");
        if(core)await host.ev(expression("await app.internalPlugins.getPluginById('sync').disable(false)"));
        await waitUI("!!document.querySelector('.workspace-drawer.mod-right .compressed-file-sync-indicator')||!!app.workspace.rightSplit.containerEl.querySelector('.compressed-file-sync-indicator')","native right-drawer sync indicator");
        const status="app.workspace.rightSplit.containerEl.querySelector('.compressed-file-sync-indicator')";
        assert(await host.ev(status+".classList.contains('workspace-drawer-header-icon')&&"+status+".classList.contains('mod-raised')&&"+status+".classList.contains('sync-status-icon')"));
        await settings(host,{url:""});
        await waitUI(status+".dataset.syncPhase==='off'","unconfigured sync icon");
        await settings(host,{url,username:"phone",allowHttp:true,syncBackend:"selfhost"});
        await waitUI(status+".dataset.syncPhase==='pending'","configured pending state");
        await sync(host);
        await sync(host);
        await waitUI(status+".dataset.syncPhase==="+controller+".fileSyncStatus.phase&&['synced','pending','conflict'].includes("+status+".dataset.syncPhase)","honest file synchronization status");
        await host.ev("app.workspace.rightSplit.expand()");
        await waitUI(status+".getBoundingClientRect().width>0","right drawer visible");
        await host.ev(status+".click()");
        await waitUI("[...document.querySelectorAll('.menu-item-title')].some(e=>e.textContent==='Synchronize now')&&[...document.querySelectorAll('.menu-item-title')].some(e=>e.textContent==='Synchronization settings')","native sync menu");
        await host.ev("document.body.click()");
        await host.ev(expression("await app.internalPlugins.getPluginById('sync').enable(false)"));
        await waitUI("!!app.internalPlugins.getEnabledPluginById('sync')&&!document.querySelector('.compressed-file-sync-indicator')","native Sync enabled removes replacement");
        await host.ev(expression("await app.internalPlugins.getPluginById('sync').disable(false)"));
        await waitUI("!!"+status,"native Sync disabled restores replacement");
      }
      console.log("PASS new tab, note and daily placement "+(mobile?"phone":"desktop"));
    }
  });
  await step("First connection creates once, then a clean mobile vault joins using the settings page",async()=>{
    const origin=await launch("onboard-origin",false,false),receiver=await launch("onboard-receiver",true,false,"JoinedVault");
    const address="http://127.0.0.1:"+server.address().port+"/vault/onboard-fixture/";
    const page="app.setting.tabContentContainer.querySelector('.compressed-sync-settings[data-section=sync]')";
    const row=name=>"[...("+page+").querySelectorAll('.setting-item')].find(e=>e.querySelector('.setting-item-name')?.textContent==="+JSON.stringify(name)+")";
    const input=(host,name,value,selector="input")=>host.ev(expression("const e=("+row(name)+").querySelector("+JSON.stringify(selector)+");if(!e)throw Error('Missing setting "+name+"');e.value="+JSON.stringify(value)+";e.dispatchEvent(new Event("+JSON.stringify(selector==="select"?"change":"input")+",{bubbles:true}));"));
    const button=name=>"[...("+page+").querySelectorAll('button')].find(e=>e.textContent==="+JSON.stringify(name)+")";
    const setup=async(host,username,mode,where=address)=>{
      await host.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
      const entry="[...app.setting.tabContentContainer.querySelectorAll('.setting-item.mod-navigable')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Synchronization')";
      await wait(()=>host.ev("!!("+entry+")"),"new-device sync settings entry");
      await host.ev("("+entry+").click()");
      await wait(()=>host.ev("!!"+page),"new-device settings",6000).catch(async e=>{console.log("ONBOARD UI",await host.ev("JSON.stringify({content:app.setting.tabContentContainer?.innerText?.slice(0,5000),body:document.body.innerText.slice(0,1000),pages:[...document.querySelectorAll('.compressed-sync-settings')].map(x=>x.outerHTML.slice(0,600)),active:app.setting.activeTab?.id})"));throw e;});
      await input(host,"Synchronization method","selfhost","select");
      assert.equal(await host.ev("("+row("First connection")+").querySelector('select').value"),"join","new-device default is safe download");
      await input(host,"First connection",mode,"select");
      await input(host,"Repository URL",where);
      await input(host,"Username",username);
      await input(host,"Password",username+"-fixture");
      assert(await host.ev("("+row("Encryption passphrase")+").closest('div[hidden]')!==null"),"selfhost does not request a passphrase");
      await input(host,"When to sync","manual","select");
      await input(host,"Collaboration service","sync","select");
      await host.ev(expression("const e=("+row("Allow insecure HTTP")+").querySelector('.checkbox-container');if(!e.classList.contains('is-enabled'))e.click()"));
    };
    const save=host=>host.ev("("+button("Save")+").click()");
    const finished=host=>wait(()=>host.ev("!!"+controller+".settings.url&&!"+controller+".initialSyncPending&&!!"+controller+".lastCompletedSync&&!"+controller+".busy"),"first sync completed from settings",45000);
    try{
      const made=await origin.ev(expression("const s="+store+";await s.ready;const c=s.createCollection('Onboarding collection','folder');const f=await s.createNote('First connection note','collection:'+c.id,'Initial body\\n');s.addMembers(c.id,[s.resourceFor(f).id]);await app.vault.createBinary('Onboarding.bin',new Uint8Array([7,11,19]).buffer);await s.flush();return {path:f.path,id:s.resourceFor(f).id}"));
      await setup(origin,"desktop","create");await save(origin);await finished(origin);
      assert.equal(await origin.ev(controller+".report.pushed"),3);
      assert(await origin.ev(expression("const c="+controller+";return /^[a-f0-9]{64}$/.test((await c.credentials(c.settings,'sync')).passphrase)")));
      assert.equal(await origin.ev(controller+".settings.initialSyncMode"),"create");
      await origin.ev("app.setting.close()");
      const initialHead=await origin.ev(expression("return (await (await "+controller+".remote()).head()).etag"));
      // An additional device should not initialize a misspelled/empty collection.
      await setup(receiver,"phone","join",address.replace("onboard-fixture","onboard-empty"));
      await save(receiver);
      await wait(()=>receiver.ev("!"+controller+".busy&&"+controller+".error.includes('No existing remote repository')"),"wrong empty endpoint rejected");
      assert.equal(await receiver.ev(controller+".settings.url"),"");
      await input(receiver,"Repository URL",address);
      // Validate that create mode refuses to use an existing repository.
      await input(receiver,"First connection","create","select");await save(receiver);
      await wait(()=>receiver.ev("!"+controller+".busy&&"+controller+".error.includes('already exists')"),"existing repository cannot be recreated");
      assert.equal(await receiver.ev(controller+".settings.url"),"");
      await input(receiver,"First connection","join","select");await save(receiver);await finished(receiver);
      assert.equal(await receiver.ev(controller+".report.pushed"),0);
      assert.equal(await receiver.ev(controller+".settings.initialSyncMode"),"join");
      assert.equal(await disk(receiver,made.path),await disk(origin,made.path));
      assert.deepEqual([...await readFile(join(receiver.vault,"Onboarding.bin"))],[7,11,19]);
      assert.equal(await receiver.ev(store+".resourceAt("+JSON.stringify(made.path)+")?.id"),made.id);
      assert(await receiver.ev("[..."+store+".collections.values()].some(c=>c.title==='Onboarding collection'&&c.members.includes("+JSON.stringify(made.id)+"))"));
      assert.equal(await origin.ev(expression("return (await (await "+controller+".remote()).head()).etag")),initialHead);
      await receiver.ev("app.setting.close()");
      // Same resource, different local vault names: both clients join the
      // exact same logical room after completing first sync.
      const room=controller+".collaborationFor("+JSON.stringify(made.path)+")";
      for(const host of [origin,receiver]){
        await host.ev(expression("const l=app.workspace.getLeaf(false);await l.openFile(app.vault.getFileByPath("+JSON.stringify(made.path)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});"));
        await wait(()=>host.ev(room+"?.adopted&&"+room+"?.confirmed"),"new device enters collaboration");
      }
      for(const host of [origin,receiver])await wait(()=>host.ev(room+"?.members.length===2"),"two initial-device room members");
      const rich="document.querySelector('.workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content')";
      await receiver.ev(expression("const ed=("+rich+").__lexicalEditor;ed.update(()=>{const n=ed.getEditorState()._nodeMap.get('root').getLastChild().getLastChild();n.spliceText(n.getTextContentSize(),0,' JOINED-PHONE',true);},{discrete:true})"));
      await wait(async()=> (await disk(origin,made.path)).includes("JOINED-PHONE")&&(await disk(origin,made.path))===(await disk(receiver,made.path)),"new device live edit converges");
      for(const host of [origin,receiver]){
        await close(host,made.path);
        await wait(()=>host.ev("!"+room),"new-device room closed");
        await settings(host,{collaborationMode:"off"});
      }
      assertClean(await sync(receiver));assertClean(await sync(origin));
      console.log("PASS first connection settings, empty address rejection, exact index and attachment transfer, initial head unchanged, new-device room");
    }finally{
      for(const host of [origin,receiver]){host.ws?.close();try{process.kill(-host.child.pid,"SIGTERM");}catch{}}
    }
  });
  await step("Logical search and mobile tags preserve titles and metadata",async()=>{
    for(const mobile of [false,true]){
      const h=await launch(mobile?"logical-phone":"logical-desktop",mobile,false);
      const q=s=>"document.querySelector("+JSON.stringify(s)+")";
      try{
        const fixture=await h.ev(expression("const s="+store+";await s.ready;const c=s.createCollection('Virtual Research','folder');const f=await s.createNote('航空训练记录','collection:'+c.id,'独特全文标记 Flight training marker');const g=await s.createNote('Other note','all','Different body');await s.flush();const l=app.workspace.getLeaf(false);await l.openFile(f,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});return {path:f.path,base:f.basename,id:s.resourceFor(f).id,other:g.path};"));
        const rich=q(".workspace-leaf.mod-active .compressed-editor-active .compressed-note-content"),tagButton=q(".workspace-leaf.mod-active .cw-note-tags-button");
        await wait(()=>h.ev("!!"+rich),"rich editor ready");
        await wait(()=>h.ev("!!"+tagButton),"visible note tag button");
        assert(await h.ev("document.querySelector('.workspace-leaf.mod-active .compressed-title-slot .inline-title').textContent==='航空训练记录'"));
        if(mobile){
          await h.ev("app.workspace.rightSplit.expand()");
          await wait(()=>h.ev("document.querySelector('.workspace-drawer.mod-right .workspace-drawer-header-name-text')?.textContent==='航空训练记录'"),"logical right drawer title");
          await h.ev("app.workspace.rightSplit.collapse();app.workspace.leftSplit.expand()");
          await wait(()=>h.ev("document.querySelector('.workspace-drawer.mod-left .workspace-drawer-header-name-text')?.textContent===app.vault.getName()"),"left drawer retains vault name");
          await h.ev("app.workspace.leftSplit.collapse()");
          await h.ev(expression("await app.plugins.disablePluginAndSave('compressed-obsidian')"));
          const frames=await h.ev(expression(`const read=app.vault.read,adapterRead=app.vault.adapter.read;const delay=()=>new Promise(r=>setTimeout(r,650));
            app.vault.read=async function(f){if(f.path==='Compressed Workspace/index.json')await delay();return read.call(this,f)};
            app.vault.adapter.read=async function(p){if(p==='Compressed Workspace/index.json')await delay();return adapterRead.call(this,p)};
            const frames=[];let done=false;const sample=()=>{const guard=document.body.classList.contains('cw-title-initializing');const visible=e=>e.getBoundingClientRect().height>0&&getComputedStyle(e).visibility==='visible';if(guard||app.plugins.plugins['compressed-obsidian']?.workspaceController?.store?.initialized){frames.push({guard,titles:[...document.querySelectorAll('.workspace-leaf.mod-active .inline-title,.workspace-leaf.mod-active .view-header-title,.workspace-drawer-header-name-text')].filter(visible).map(e=>e.textContent),metadata:[...document.querySelectorAll('.markdown-source-view .metadata-container')].filter(visible).length});}if(!done)requestAnimationFrame(sample)};
            try{sample();await app.plugins.enablePluginAndSave('compressed-obsidian');await ${store}.ready;await new Promise(r=>setTimeout(r,350));return frames;}finally{done=true;app.vault.read=read;app.vault.adapter.read=adapterRead;}`));
          assert(frames.some(f=>f.guard),"delayed startup sampled");assert(!frames.some(f=>f.titles.some(t=>t.includes(fixture.base))||f.metadata>0),JSON.stringify(frames.filter(f=>f.titles.some(t=>t.includes(fixture.base))||f.metadata>0).slice(0,5)));
          await wait(()=>h.ev("!!"+rich+"&&!!"+tagButton),"rich editor and tags restored after reload");
          console.log("PASS mobile delayed-index startup: no visible physical title or native metadata");
        }
        await settings(h,{url,allowHttp:true,autoSync:false,autoBackup:false,collaborationMode:"off",showCollaborationStatus:true});
        const setMode=mode=>h.ev(expression("const l=app.workspace.getLeaf(false),s=l.getViewState();await l.setViewState({...s,state:{...s.state,mode:"+JSON.stringify(mode)+",source:false}});"));
        const toolbar=position=>h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:"+JSON.stringify(position)+"});"));
        const width=()=>h.ev("document.querySelector('.compressed-collab-indicator-phone:not([hidden])')?.getBoundingClientRect().width||0");
        const statusGeometry=()=>h.ev("(()=>{const e=document.querySelector('.compressed-collab-indicator-phone:not([hidden])');if(!e)return null;const h=e.parentElement,l=h.querySelector('.view-header-left'),r=h.querySelector('.view-actions'),t=h.querySelector('.compressed-toolbar-slot:not([hidden])'),v=[...e.children].find(x=>getComputedStyle(x).display!=='none');const a=e.getBoundingClientRect(),b=l.getBoundingClientRect(),c=r.getBoundingClientRect();return {w:a.width,available:c.left-b.right,gap:parseFloat(getComputedStyle(h).columnGap)||0,full:!!v&&v.scrollWidth<=v.clientWidth+1,inside:a.left>=b.right-1&&a.right<=c.left+1,toolbar:!!t}})()");
        const checkStatus=async()=>{const g=await statusGeometry();assert(g?.inside&&g.full,JSON.stringify(g));if(!g.toolbar)assert(g.w>=g.available-2*g.gap-2,JSON.stringify(g));return g;};
        if(mobile){
          await toolbar("keyboard");
          await wait(async()=>{const g=await statusGeometry();return g&&!g.toolbar&&g.full;},"keyboard layout settled");
          const immediate=await h.ev(expression(`const c=${controller},indicator=${appPlugin}.collaborationIndicator,original=c.collaborationStatus;
            c.collaborationStatus=()=>({state:"connecting",label:"Waiting for collaboration",detail:"fixture"});
            indicator.refresh();
            const phone=document.querySelector(".compressed-collab-indicator-phone"),header=phone.parentElement,actions=header.querySelector(".view-actions");
            const slot=document.createElement("div");slot.className="compressed-toolbar-slot";
            const sample=()=>{const child=[...phone.children].find(e=>getComputedStyle(e).display!=="none");return {compact:phone.classList.contains("compressed-collab-short"),fits:!!child&&child.scrollWidth<=child.clientWidth+1,width:phone.clientWidth};};
            const flush=async()=>{await Promise.resolve();await Promise.resolve();};
            try{
              const wide=sample();actions.before(slot);await flush();const narrow=sample();
              slot.hidden=true;await flush();const hidden=sample();
              slot.hidden=false;await flush();const shown=sample();
              slot.remove();await flush();const removed=sample();
              return {wide,narrow,hidden,shown,removed};
            }finally{slot.remove();c.collaborationStatus=original;indicator.refresh();}
          `));
          assert(immediate.wide.fits&&!immediate.wide.compact,JSON.stringify(immediate));
          for(const key of ["narrow","shown"])assert(immediate[key].compact&&immediate[key].fits,JSON.stringify(immediate));
          for(const key of ["hidden","removed"])assert(immediate[key].fits&&!immediate[key].compact&&immediate[key].width===immediate.wide.width,JSON.stringify(immediate));
          console.log("PASS collaboration label fits synchronously on header toolbar mount, hide, show and removal");
        }
        for(const position of mobile?["keyboard","header"]:["header"]){
          await toolbar(position);
          await wait(()=>h.ev("!!"+tagButton+"&&!!"+tagButton+".closest('.compressed-toolbar')"),"tag belongs to editor toolbar");
          if(mobile)await wait(async()=>await width()>30,"collaboration indicator in source mode");
          const before=mobile?await checkStatus():null;
          await setMode("preview");
          await wait(()=>h.ev("!!document.querySelector('.workspace-leaf.mod-active .markdown-reading-view')&&![...document.querySelectorAll('.cw-note-tags-button')].some(b=>b.getBoundingClientRect().width>0&&b.getBoundingClientRect().height>0)"),"no tag button in reading mode");
          if(mobile){await wait(async()=>await width()>30,"collaboration indicator in reading mode");await sleep(150);const after=await checkStatus();if(!before.toolbar)assert(Math.abs(after.w-before.w)<=2,"reading mode changed collaboration width: "+JSON.stringify({before,after}));}
          await setMode("source");
          await wait(()=>h.ev("!!"+rich+"&&!!"+tagButton+"&&!!"+tagButton+".closest('.compressed-toolbar')"),"editor toolbar returns");
          if(mobile){await wait(async()=>await width()>30,"collaboration indicator restored");await sleep(150);const after=await checkStatus();assert(Math.abs(after.w-before.w)<=2,"source mode changed collaboration width: "+JSON.stringify({before,after}));}
        }
        if(mobile){
          // Exercise the exact long connection-failure label from the mobile report.
          const label="协作连接失败，点击查看详细信息";
          await toolbar("keyboard");
          await h.ev(expression("const c="+controller+";window.__statusOriginal=c.collaborationStatus;c.collaborationStatus=()=>({state:'error',label:"+JSON.stringify(label)+",detail:'fixture'});"+appPlugin+".collaborationIndicator.refresh()"));
          try{
            for(const pixels of [402,360,320]){
              await h.send("Emulation.setDeviceMetricsOverride",{width:pixels,height:874,screenWidth:pixels,screenHeight:874,deviceScaleFactor:1,mobile:true});
              await sleep(150);await checkStatus();
              await setMode("preview");await sleep(150);await checkStatus();
              assert(await h.ev("document.querySelector('.compressed-collab-indicator-phone').getAttribute('aria-label').includes("+JSON.stringify(label)+")"),"full failure diagnostic retained");
              await setMode("source");await wait(()=>h.ev("!!"+rich),"editor returns after failure label check");await sleep(120);
            }
          }finally{
            await h.send("Emulation.setDeviceMetricsOverride",{width:402,height:874,screenWidth:402,screenHeight:874,deviceScaleFactor:1,mobile:true});
            await h.ev(expression("const c="+controller+";c.collaborationStatus=window.__statusOriginal;delete window.__statusOriginal;"+appPlugin+".collaborationIndicator.refresh()"));
            await toolbar("header");
          }
        }
        console.log("PASS editor-only tags and stable collaboration width",mobile?"phone":"desktop");
        await h.send("Page.bringToFront");await h.ev("window.focus();"+tagButton+".focus()");await sleep(150);
        await h.ev(tagButton+".click()");
        await wait(()=>h.ev("!!document.querySelector('.cw-action-page input[aria-label=\"New tag\"]')"),"tags action page");
        const field=q(".cw-action-page input[aria-label='New tag']");
        await h.ev(field+".focus()");
        await h.send("Input.imeSetComposition",{text:"feixing",selectionStart:7,selectionEnd:7});
        await h.send("Input.insertText",{text:"飞行/训练"});
        const add="[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==='Add')";
        await h.ev("("+add+").click()");
        await wait(async()=> (await disk(h,fixture.path)).includes("飞行/训练"),"tag persisted",20000).catch(async e=>{console.log("TAG DIAGNOSTIC",await h.ev("({notices:[...document.querySelectorAll('.notice')].map(n=>n.textContent),active:document.activeElement?.outerHTML?.slice(0,500),page:document.querySelector('.cw-action-page')?.innerText})"));throw e;});
        const chip=q(".cw-note-tag-chip button[aria-label='Remove tag #飞行/训练']");
        await wait(()=>h.ev("!!"+chip+"&&!"+chip+".disabled"),"tag chip after metadata change");
        assert((await disk(h,fixture.path)).includes("独特全文标记 Flight training marker"));
        await h.ev(chip+".focus();"+chip+".click()");
        await wait(async()=> !(await disk(h,fixture.path)).includes("飞行/训练"),"tag removed",15000).catch(async e=>{console.log("TAG REMOVE DIAGNOSTIC",await h.ev("({notices:[...document.querySelectorAll('.notice')].map(n=>n.textContent),panel:document.querySelector('.cw-action-page')?.innerText})"),JSON.stringify(await disk(h,fixture.path)));throw e;});
        await wait(()=>h.ev("!!("+add+")&&!"+add+".disabled"),"tag add enabled");await h.ev("("+field+").value='flight/training';("+add+").click()");
        await wait(async()=> (await disk(h,fixture.path)).includes("flight/training"),"second tag persisted");
        await h.ev("document.querySelector('.cw-action-page .cw-action-back')?.click()");
        if(await h.ev("!!document.querySelector('.cw-desktop-action-modal')")){
          await h.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});await h.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
        }
        await wait(()=>h.ev("!document.querySelector('.cw-action-page')"),"tag panel closed");
        // The original core search command opens the replacement, even when
        // no native search tab was previously visible.
        await h.ev("app.commands.executeCommandById('global-search:open')");
        await wait(()=>h.ev("!!document.querySelector('.cw-global-search input')"),"core command replaced by logical search");
        const input=q(".cw-global-search input");
        await h.ev("app.commands.executeCommandById('switcher:open')");
        await wait(()=>h.ev("!!"+input+"&&app.internalPlugins.plugins.switcher.instance.activeModal==null"),"quick switcher command uses logical search");
        await h.ev("document.querySelector('.side-dock-ribbon-action:has(svg.lucide-file-search)').click()");
        await wait(()=>h.ev("!!"+input+"&&app.internalPlugins.plugins.switcher.instance.activeModal==null&&app.workspace.getLeavesOfType('search').length===0"),"native ribbon uses logical search");
        await h.ev(input+".focus()");
        await h.send("Input.imeSetComposition",{text:"hangkong",selectionStart:8,selectionEnd:8});
        await sleep(300);
        assert.equal(await h.ev("app.workspace.getLeavesOfType('compressed-search')[0].view.getQuery()"),"");
        await h.send("Input.insertText",{text:"航空"});
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-title')?.textContent.includes('航空训练记录')"),"logical title result");
        const getResults=()=>h.ev("[...document.querySelectorAll('.cw-search-hit')].map(e=>({id:e.dataset.resourceId,text:e.innerText}))");
        assert.equal((await getResults()).length,1);
        const search=async query=>{await h.ev(input+".focus();"+input+".select()");await h.send("Input.insertText",{text:query});};
        await h.ev("document.querySelector('.cw-search-modes [data-mode=content]').click()");
        await search("独特全文标记");
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-snippet')?.textContent.includes('独特全文标记')"),"plain text in full-text mode");
        await search("航空训练记录");
        await wait(()=>h.ev("document.querySelector('.cw-global-search-status')?.textContent==='0 results'"),"full-text mode excludes title-only matches");
        await h.ev("document.querySelector('.cw-search-modes [data-mode=all]').click()");
        await search("content:独特全文标记");
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-snippet')?.textContent.includes('独特全文标记')"),"full body result");
        assert(!(await getResults())[0].text.includes(fixture.base));
        await search("tag:flight/training");
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-tags')?.textContent.includes('#flight/training')"),"tag search");
        await search("folder:\"Virtual Research\"");
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-folder')?.textContent.includes('Virtual Research')"),"virtual folder result");
        await search(fixture.base);
        await wait(()=>h.ev("document.querySelector('.cw-global-search-status')?.textContent==='0 results'"),"physical UUID not searchable");
        await search("content:marker");
        await wait(()=>h.ev("!!document.querySelector('.cw-search-hit')"),"body matches");
        await modify(h,fixture.path,(await disk(h,fixture.path)).replace("独特全文标记 Flight training marker","Changed text fresh marker"));
        await search("content:fresh");
        await wait(()=>h.ev("document.querySelector('.cw-search-hit-snippet')?.textContent.includes('fresh marker')"),"search refreshes after modify");
        await h.ev("document.querySelector('.cw-search-hit').click()");
        await wait(()=>h.ev("app.workspace.getActiveFile()?.path==="+JSON.stringify(fixture.path)),"open correct physical file from logical result");
        await h.ev(expression("await "+appPlugin+".workspaceController.openScope('all');"));
        await wait(()=>h.ev("!!document.querySelector('.cw-search input')&&!!document.querySelector('.cw-full-search')"),"workspace full text entry");
        const filter=q(".cw-search input");
        await h.ev(filter+".focus();"+filter+".select()");
        await h.send("Input.insertText",{text:"fresh"});
        await h.ev("document.querySelector('.cw-full-search').click()");
        await wait(()=>h.ev("document.querySelector('.cw-search-modes [data-mode=content]')?.getAttribute('aria-pressed')==='true'&&document.querySelector('.cw-global-search input')?.value==='fresh'&&document.querySelector('.cw-search-hit-snippet')?.textContent.includes('fresh marker')"),"workspace full text entry carries query");
        // Toggle replacement off and on; core command and view lifecycle
        // must restore without losing other host tabs.
        await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,workspaceEnabled:false});"));
        await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-search').length===0"),"search replacement removed");
        await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,workspaceEnabled:true});"));
        await h.ev("app.commands.executeCommandById('global-search:open')");
        await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-search').length===1"),"search replacement restored");
        console.log("PASS logical title/body/tag/folder search, IME, UUID exclusion, update/open and note tags",mobile?"phone":"desktop");
      }finally{h.ws?.close();try{process.kill(-h.child.pid,"SIGTERM");}catch{}}
    }
  });
  await step("Theme compatibility preserves native palette and editor geometry on desktop and phone",async()=>{
    const fixtures=[{name:"Default",css:""},{name:"Geometry stress fixture",css:
      "body.theme-dark{--background-primary:#203040;--background-primary-alt:#263648;--background-secondary:#182838;--text-normal:#e5edf5;--font-text-size:19px;--line-height-normal:1.7;--background-modifier-border:#657585;--table-border-color:#657585;--file-line-width:620px;}"+
      "body.theme-light{--background-primary:#f3e8da;--background-secondary:#e8dccd;--text-normal:#352b24;--font-text-size:19px;--line-height-normal:1.7;--background-modifier-border:#ad9785;--table-border-color:#ad9785;}"+
      "body .markdown-rendered{max-width:46ch;padding:18px;min-width:260px;}body .view-header button{min-height:56px;margin:5px;transform:translateY(2px);}body .markdown-rendered table{width:max-content;min-width:600px;}body .markdown-rendered button{min-height:48px;margin:5px;}"}];
    if(process.env.CW_THEME_DIR)for(const name of ["Minimal","AnuPpuccin"]){
      const dir=join(process.env.CW_THEME_DIR,name),manifest=JSON.parse(await readFile(join(dir,"manifest.json"),"utf8"));
      fixtures.push({name:manifest.name+" "+manifest.version,css:await readFile(join(dir,"theme.css"),"utf8"),manifest});
    }
    for(const [host,mobile] of [[a,false],[b,true]]){
      await settings(host,{collaborationMode:"off"});
      await host.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'header'});"));
      const note="Theme compatibility.md",source="# Theme heading\n\nTheme paragraph with **bold** and [link](https://example.com).\n\n- List entry\n\n| First | Second | Third | Fourth | Fifth |\n| --- | --- | --- | --- | --- |\n| A | B | C | D | E |\n\n```javascript\nconst longLine = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz';\n```\n\nLast visible paragraph\n";
      await host.ev(expression("await app.vault.create("+JSON.stringify(note)+","+JSON.stringify(source)+");const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+JSON.stringify(note)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});"));
      const root="document.querySelector('.workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content')";
      await wait(()=>host.ev("("+root+")?.isContentEditable&&!!("+root+").querySelector('table[class*=_tableEditor_]')&&!!("+root+").querySelector('.compressed-code-block')"),"theme fixture rich body");
      const initial=await host.ev("({theme:document.body.classList.contains('theme-dark')?'dark':'light',customCss:app.customCss?.theme})");
      try{
        for(const fixture of fixtures){
          await host.ev(expression("document.getElementById('cw-theme-fixture')?.remove();const style=document.createElement('style');style.id='cw-theme-fixture';style.textContent="+JSON.stringify(fixture.css)+";document.head.append(style);"));
          for(const mode of ["light","dark"]){
            await host.ev("document.body.classList.toggle('theme-light',"+(mode==="light")+");document.body.classList.toggle('theme-dark',"+(mode==="dark")+");");
            await sleep(250);
            const metrics=await host.ev(`(()=>{const e=(${root}),p=e.closest('.compressed-note-page'),s=e.closest('.compressed-note-scroll'),t=document.querySelector('.workspace-leaf.mod-active .compressed-toolbar-slot:not([hidden]) .compressed-toolbar'),button=t?.querySelector('button'),table=e.querySelector('table[class*=_tableEditor_]'),cell=table.querySelector('td:not([data-tool-cell])'),nested=e.querySelector('[class*=_nestedEditor_]'),code=e.querySelector('.compressed-code-block'),h=e.querySelector('h1'),last=[...e.querySelectorAll('p')].find(p=>p.textContent.includes('Last visible paragraph'));const r=x=>x?.getBoundingClientRect(),c=x=>getComputedStyle(x);const probe=document.createElement('span');probe.style.cssText='position:absolute;visibility:hidden;color:var(--text-normal);background:var(--background-primary);font-size:var(--font-text-size);border:1px solid var(--table-border-color,var(--background-modifier-border))';e.append(probe);const expected={color:c(probe).color,bg:c(probe).backgroundColor,size:c(probe).fontSize,border:c(probe).borderTopColor};probe.remove();const palette=document.createElement('span');palette.style.cssText='position:absolute;visibility:hidden;background:var(--basePageBg);';e.append(palette);const pageColor=c(palette).backgroundColor;palette.remove();return {visible:e.isContentEditable&&r(e).width>0&&r(e).height>0,body:{w:r(e).width,scroll:e.scrollWidth,client:e.clientWidth,pad:c(e).padding,color:c(e).color,size:c(e).fontSize,display:c(e).display,max:c(e).maxWidth},page:{w:r(p).width,scroll:s.scrollWidth,client:s.clientWidth},expected,pageColor,heading:c(h).fontSize,table:{width:r(table).width,display:c(table).display,layout:c(table).tableLayout,border:cell?c(cell).borderTopColor:null},code:{width:r(code).width,bg:c(code).backgroundColor},toolbar:t&&{width:r(t).width,height:r(t).height,buttonHeight:r(button).height,buttonMin:c(button).minHeight,margin:c(button).margin,transform:c(button).transform,scroll:t.scrollWidth,client:t.clientWidth},last:!!last};})()`);
            console.log("THEME",fixture.name,mode,mobile?"phone":"desktop",JSON.stringify(metrics));
            assert.equal(metrics.table.border,metrics.expected.border,"table border uses theme token");
            assert(metrics.visible&&metrics.last,"note visible under "+fixture.name);
            assert.equal(metrics.body.color,metrics.expected.color,"native theme text color");
            assert.equal(metrics.body.size,metrics.expected.size,"native theme font size");
            assert.equal(metrics.pageColor,metrics.expected.bg,"nested editor and popover background follows native theme");
            assert.equal(metrics.body.pad,"0px","theme must not add a second layer of editor padding");
            assert(metrics.page.scroll<=metrics.page.client+3,"theme must not widen the document scrollport");
            assert(metrics.table.width<=metrics.body.w+3,"editable table stays inside the note");
            assert(metrics.code.width<=metrics.body.w+3,"code block stays inside the note");
            assert(metrics.toolbar&&metrics.toolbar.width>0&&metrics.toolbar.height>0,"toolbar visible");
            assert(metrics.toolbar.buttonHeight>=(mobile?40:16)&&metrics.toolbar.buttonHeight<=(mobile?52:40),"toolbar button geometry");
            assert.equal(metrics.toolbar.margin,"0px");
            assert.equal(metrics.toolbar.transform,"none");
            const controls=await host.ev(`(()=>{const t=(${root}).querySelector('table[class*=_tableEditor_]');return [...t.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect(),c=getComputedStyle(b);return {w:r.width,h:r.height,radius:c.borderTopLeftRadius,shadow:c.boxShadow}})})()`);
            assert(controls.length>=4);for(const c of controls)assert(Math.abs(c.w-(mobile?32:28))<1&&Math.abs(c.h-(mobile?32:28))<1&&parseFloat(c.radius)<=6&&c.shadow==="none","table control "+JSON.stringify(c));

          }
        }
      }finally{
        await host.ev("document.getElementById('cw-theme-fixture')?.remove();document.body.classList.toggle('theme-dark',"+(initial.theme==="dark")+");document.body.classList.toggle('theme-light',"+(initial.theme==="light")+");");
      }
      await close(host,note);
    }
  });
  await step("Continuous document reader and virtual document paths on desktop and phone",async()=>{
    const {PDFDocument,StandardFonts,PDFName}=await import("pdf-lib");
    const {Document:Word,Paragraph,TextRun,Table,TableRow,TableCell,Header,Footer,PageOrientation,SectionType,Packer}=await import("docx");
    const doc=await PDFDocument.create(),font=await doc.embedFont(StandardFonts.Helvetica);
    const large=process.env.CW_LARGE_PDF==="1",pages=120,padding=large?1024*1024:256*1024;
    for(let i=1;i<=pages;i++){
      const page=doc.addPage(i%10===0?[842,595]:[595,842]);
      page.drawText("Continuous PDF page "+i,{x:50,y:page.getHeight()-75,size:22,font});
      // Valid opaque streams exercise byte-range loading without using
      // hundreds of megabytes of decoded image memory in the test generator.
      const stream=doc.context.register(doc.context.stream(new Uint8Array(padding)));
      page.node.set(PDFName.of("CWFixtureData"),stream);
    }
    const pdf=Buffer.from(await doc.save({useObjectStreams:false}));
    assert(pdf.length>(large?100:5)*1024*1024);
    const word=await Packer.toBuffer(new Word({sections:[
      {properties:{page:{size:{width:11906,height:16838},margin:{top:1000,bottom:1000,left:1000,right:1000}}},headers:{default:new Header({children:[new Paragraph("Header fidelity marker")]})},footers:{default:new Footer({children:[new Paragraph("Footer fidelity marker")]})},children:[new Paragraph({children:[new TextRun({text:"Portrait preview marker",bold:true,size:32})]}),new Table({rows:[new TableRow({children:[new TableCell({columnSpan:2,children:[new Paragraph("Merged table marker")]})]})]}),new Paragraph("Original edit marker")]},
      {properties:{type:SectionType.NEXT_PAGE,page:{size:{width:11906,height:16838,orientation:PageOrientation.LANDSCAPE}}},children:[new Paragraph("Landscape preview marker")]}
    ]}));
    const serverUrl=process.env.CW_OFFICE_SERVER;
    const serverAuth=process.env.CW_OFFICE_AUTH;
    const officeFiles=await officeFixtures();
    // Give the spreadsheet explicit print-friendly column widths: an Office
    // layout engine correctly clips overflowing text next to a populated cell.
    const printWorkbook=await JSZip.loadAsync(officeFiles.get("Workbook.xlsx"));
    for(const sheet of ["xl/worksheets/sheet7.xml","xl/worksheets/sheet2.xml"]){
      const xml=await printWorkbook.file(sheet).async("string");
      printWorkbook.file(sheet,xml.replace("<sheetData>",'<cols><col min="1" max="3" width="20" customWidth="1"/></cols><sheetData>'));
    }
    officeFiles.set("Workbook.xlsx",await printWorkbook.generateAsync({type:"nodebuffer"}));
    const localOffice=process.env.CW_LOCAL_OFFICE==="1";
    for(const [host,mobile] of [[a,false],[b,true]]){
      await settings(host,{collaborationMode:"off"});
      const base=".workspace-leaf.mod-active",q=s=>"document.querySelector("+JSON.stringify(base+" "+s)+")";
      const active="app.workspace.activeLeaf.view";
      const update=patch=>host.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,..."+JSON.stringify(patch)+"})"));
      await update({documentViewsEnabled:true,officePreviewMode:"basic"});
      await host.ev(expression("const l=app.workspace.getLeaf(false);await l.setViewState({type:'empty',state:{},active:true});app.workspace.setActiveLeaf(l,{focus:false})"));
      await wait(()=>host.ev("!!"+q(".cwd-dashboard")),"new tab dashboard");
      await wait(()=>host.ev("(()=>{const h="+q(".view-header")+",d="+q(".cwd-dashboard")+",t="+q(".cwd-header h2")+";return h&&d&&t&&t.getBoundingClientRect().height>0&&d.getBoundingClientRect().top>=h.getBoundingClientRect().bottom-1&&t.getBoundingClientRect().top>=h.getBoundingClientRect().bottom;})()"),"dashboard title below native header");
      const dir="Private physical storage";
      await mkdir(join(host.vault,dir),{recursive:true});
      await writeFile(join(host.vault,dir,"Continuous.pdf"),pdf);
      await writeFile(join(host.vault,dir,"Layout.docx"),word);
      const paths=[dir+"/Continuous.pdf",dir+"/Layout.docx"];
      await wait(()=>host.ev(paths.map(p=>"!!app.vault.getFileByPath("+JSON.stringify(p)+")").join("&&")),"document fixtures indexed");
      const ids=await host.ev(expression("const s="+store+";await s.ready;const c=s.createCollection('Project for documents','folder'),d=s.createCollection('Virtual subfolder','folder',c.id),other=s.createCollection('Other virtual location','folder');const ids="+JSON.stringify(paths)+".map(p=>s.resourceFor(app.vault.getFileByPath(p)).id);s.addMembers(d.id,ids);s.addMembers(other.id,ids);await s.flush();return {scope:'collection:'+d.id,other:'collection:'+other.id};"));
      const open=async(name,scope=ids.scope)=>{
        await host.ev(expression("const l=app.workspace.getLeaf(false);await l.setViewState({type:'compressed-document',state:{file:"+JSON.stringify(dir+"/"+name)+",virtualScope:"+JSON.stringify(scope)+"},active:true});app.workspace.setActiveLeaf(l,{focus:false})"));
      };
      const geometry=()=>host.ev(`(()=>{const h=${q(".view-header")},t=${q(".cdv-toolbar")},c=${q(".cdv-pdf-controls")},s=${q(".cdv-pdf-scroll")};if(!h||!t||!c||!s)return null;const r=e=>e.getBoundingClientRect();return {header:r(h).bottom,collapsed:t.hidden,toolbarHeight:r(t).height,toolbarTop:r(t).top,toolbarBottom:r(t).bottom,controlTop:r(c).top,controlBottom:r(c).bottom,scrollTop:r(s).top,scrollHeight:r(s).height,scrollWidth:s.scrollWidth,clientWidth:s.clientWidth};})()`);
      const verifyGeometry=async()=>{const m=await geometry();assert(m&&(m.collapsed?m.toolbarHeight===0&&m.controlTop>=m.header-1:m.toolbarTop>=m.header-1&&m.controlTop>=m.toolbarBottom-1)&&m.scrollTop>=m.controlBottom-1&&m.scrollHeight>50,JSON.stringify(m));};
      const waitPage=async(n,text)=>wait(()=>host.ev("(()=>{const p="+q(".cdv-pdf-page[data-page='"+n+"']")+";return p&&!!p.querySelector('canvas')&&p.querySelector('.cdv-pdf-text-layer')?.textContent.includes("+JSON.stringify(text)+")})()"),"rendered page "+n,45000);
      const press=async label=>{
        const target=q("button[aria-label="+JSON.stringify(label)+"]");
        await host.ev("(()=>{const b="+target+";if(b.closest('.cdv-toolbar')?.hidden)"+q(".cdv-toolbar-toggle")+".click();b.click()})()");
      };
      const jump=async(n)=>host.ev(expression("const e="+q(".cdv-pdf-controls input")+";e.value="+JSON.stringify(String(n))+";e.dispatchEvent(new Event('change',{bubbles:true}))"));
      await open("Continuous.pdf");
      await waitPage(1,"Continuous PDF page 1");
      await wait(()=>host.ev(q(".cw-virtual-path")+"?.textContent==='Project for documents / Virtual subfolder /'"),"virtual breadcrumb");
      assert.equal(await host.ev("getComputedStyle("+q(".view-header-title-parent")+").display"),"none");
      const initial=await host.ev("({pages:"+active+".reader?.document?.numPages,bytes:"+active+".bytes?.byteLength||0,range:"+active+".reader?.rangeRead||0,requests:"+active+".reader?.rangeRequests||0,canvases:"+q(".cdv-pdf-pages")+".querySelectorAll('canvas').length})");
      console.log("PDF initial range metrics",mobile?"phone":"desktop",{size:pdf.length,...initial});
      assert.equal(initial.pages,pages);assert.equal(initial.bytes,0,"preview must not read/hash entire file");
      assert(initial.range>0&&initial.range<pdf.length/2&&initial.requests>=2,"uses verified native byte ranges");
      assert(initial.canvases<=5);
      if(large)assert(await host.ev(q("button[aria-label=Edit]")+".disabled"),"large PDF is previewable but not editable");
      await verifyGeometry();
      const rect=await host.ev("(()=>{const r="+q(".cdv-pdf-scroll")+".getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()");
      await host.send("Input.dispatchMouseEvent",{type:"mouseWheel",...rect,deltaX:0,deltaY:950});
      await wait(()=>host.ev(q(".cdv-pdf-scroll")+".scrollTop>200"),"wheel scroll across document");
      await jump(90);await waitPage(90,"Continuous PDF page 90");
      const later=await host.ev("({range:"+active+".reader?.rangeRead,canvases:"+q(".cdv-pdf-pages")+".querySelectorAll('canvas').length,old:!!"+q(".cdv-pdf-page[data-page='1'] canvas")+"})");
      console.log("PDF distant range metrics",mobile?"phone":"desktop",later);
      assert(later.canvases<=5&&!later.old&&later.range<pdf.length/2);
      await press("Zoom in");await waitPage(90,"Continuous PDF page 90");await press("Fit width");await waitPage(90,"Continuous PDF page 90");
      await open("Continuous.pdf",ids.other);await wait(()=>host.ev(q(".cw-virtual-path")+"?.textContent==='Other virtual location /'"),"same resource opened in other virtual folder");
      await close(host,dir+"/Continuous.pdf");
      if(serverUrl||localOffice&&!mobile){
        const mode=localOffice&&!mobile?"auto":"server";
        await update({officePreviewMode:mode,officePreviewServer:serverUrl||""});
        if(mode==="server"&&serverAuth){
          const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(serverUrl.replace(/\/+$/,"")+"/"));
          const key="cw-office-auth-"+Buffer.from(digest).toString("hex").slice(0,32);
          await host.ev(expression("app.secretStorage.setSecret("+JSON.stringify(key)+","+JSON.stringify(serverAuth)+")"));
        }
        await open("Layout.docx");
        await waitPage(1,"Portrait preview marker");
        await wait(()=>host.ev(q(".cdv-surface")+".dataset.officeEngine==="+JSON.stringify(mode==="auto"?"local":"server")+"&&!"+q(".cdv-office-state")),"actual office engine without permanent status row");
        assert.equal(await host.ev(active+".reader?.document?.numPages"),2,"word section pagination");
        await verifyGeometry();
        assert(await host.ev(q(".cdv-pdf-page[data-page='1'] .cdv-pdf-text-layer")+".textContent.includes('Merged table marker')"));
        const p1=await host.ev(q(".cdv-pdf-page[data-page='1']")+".getBoundingClientRect().height/"+q(".cdv-pdf-page[data-page='1']")+".getBoundingClientRect().width");
        await jump(2);await waitPage(2,"Landscape preview marker");
        const p2=await host.ev(q(".cdv-pdf-page[data-page='2']")+".getBoundingClientRect().height/"+q(".cdv-pdf-page[data-page='2']")+".getBoundingClientRect().width");
        assert(p1>1.3&&p2<.8,"preserve mixed page orientation: "+p1+" / "+p2);
        await press("Edit");
        const field=q(".cdv-word-paragraph[contenteditable]");
        await wait(()=>host.ev("!!"+field),"word quick editor");
        await host.ev(expression("const e=[...("+active+".contentEl).querySelectorAll('.cdv-word-paragraph[contenteditable]')].find(x=>x.textContent.includes('Original edit marker'));if(!e)throw Error('missing edit marker');e.scrollIntoView({block:'center'});e.focus();const r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r);"));
        await host.send("Input.insertText",{text:"Revised layout marker"});
        await wait(()=>host.ev("!"+q("button[aria-label=Save]")+".disabled"),"word modified");
        await press("Save");
        await wait(()=>host.ev(q("button[aria-label=Save]")+"?.disabled&&!"+q("button[aria-label=Preview]")+"?.disabled"),"word saved");
        const result=await JSZip.loadAsync(await readFile(join(host.vault,dir,"Layout.docx"))),original=await JSZip.loadAsync(word);
        assert((await result.file("word/document.xml").async("string")).includes("Revised layout marker"));
        for(const name of Object.keys(original.files).filter(n=>!original.files[n].dir&&n!=="word/document.xml"))assert.deepEqual(await result.file(name).async("nodebuffer"),await original.file(name).async("nodebuffer"),"untouched part "+name);
        await press("Preview");await waitPage(1,"Revised layout marker");await jump(2);await waitPage(2,"Landscape preview marker");
        assert.equal(await host.ev(active+".reader?.document?.numPages"),2);
        console.log("PASS actual LibreOffice pagination, orientation, table, original-format edit and re-render",mobile?"phone":mode);
        for(const [name,first,second] of [["Workbook.xlsx","Original string","Second worksheet"],["Slides.pptx","First slide","Second slide"]]){
          const path=dir+"/"+name;
          await writeFile(join(host.vault,dir,name),officeFiles.get(name));
          await wait(()=>host.ev("!!app.vault.getFileByPath("+JSON.stringify(path)+")"),name+" indexed");
          await open(name);
          try{await waitPage(1,first);}catch(e){console.log("Office page diagnostic",name,await host.ev("({state:"+q(".cdv-surface")+"?.dataset.officeEngine,body:"+q(".cdv-body")+"?.textContent.slice(0,1000),pages:"+active+".reader?.document?.numPages})"));throw e;}
          await verifyGeometry();
          assert.equal(await host.ev(active+".reader?.document?.numPages"),2);
          await jump(2);await waitPage(2,second);
          await close(host,path);
        }
        console.log("PASS actual LibreOffice spreadsheet and presentation pages",mobile?"phone":mode);
      }
      await close(host,dir+"/Layout.docx");await update({officePreviewMode:"basic",officePreviewServer:""});
    }
  });
  await step("Registered toolbar commands use the native registry and rich-text selection",async()=>{
    const fixtureId="cw-toolbar-fixture",manifest={id:fixtureId,name:"Toolbar fixture",version:"1.0.0",minAppVersion:"1.8.7",author:"Test",description:"Host-only fixture",isDesktopOnly:false};
    const fixtureCode='module.exports=class extends require("obsidian").Plugin{onload(){this.addCommand({id:"global",name:"Global test",icon:"star",callback:()=>window.__cwGlobal=(window.__cwGlobal||0)+1});this.addCommand({id:"replace",name:"Replace selection",icon:"pencil",editorCallback:(editor,view)=>{window.__cwSelection={value:editor.getSelection(),cursor:editor.getCursor("from"),ctx:view.editor===editor,file:view.file.path};editor.replaceSelection("REPLACED");}});this.addCommand({id:"checked",name:"Checked command",icon:"check",editorCheckCallback:(checking,editor)=>{if(!editor.somethingSelected())return false;if(!checking)editor.replaceSelection("CHECKED");return true;}});this.addCommand({id:"async",name:"Async command",icon:"clock",editorCallback:async editor=>{await new Promise(r=>setTimeout(r,80));editor.replaceSelection("ASYNC");}});}}';
    const ids=["global","replace","checked","async"].map(x=>fixtureId+":"+x);
    for(const [h,mobile] of [[a,false],[b,true]]){
      const path="Toolbar fixture.md",file=JSON.stringify(path),body="Alpha beta gamma.\n\n**bold** and beta again.\n";
      await h.ev(expression("const dir=app.vault.configDir+'/plugins/"+fixtureId+"',a=app.vault.adapter;await a.mkdir(dir);await a.write(dir+'/manifest.json',"+JSON.stringify(JSON.stringify(manifest))+");await a.write(dir+'/main.js',"+JSON.stringify(fixtureCode)+");await app.plugins.loadManifest(dir);await app.plugins.enablePluginAndSave("+JSON.stringify(fixtureId)+");window.__cwOldToolbar=app.vault.getConfig('mobileToolbarCommands');app.vault.setConfig('mobileToolbarCommands',[...window.__cwOldToolbar,..."+JSON.stringify(ids)+"]);const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'header'});await app.vault.create("+file+","+JSON.stringify(body)+");const l=app.workspace.getLeaf(false);await l.openFile(app.vault.getFileByPath("+file+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false})"));
      const rich="document.querySelector('.workspace-leaf.mod-active .compressed-note-content')";
      const btn=id=>"document.querySelector('.workspace-leaf.mod-active [data-cw-command-id=\""+fixtureId+":"+id+"\"]')";
      // On some phone layouts the toolbar lives in the native view header,
      // not the editor's root; both locations are within the active leaf.
      await wait(()=>h.ev("!!"+rich+"?.__lexicalEditor&&!!"+btn("global")),"third-party command rendered");
      assert(await h.ev(btn("global")+".querySelector('svg').classList.contains('lucide-star')"));
      await h.ev(btn("global")+".click()");assert.equal(await h.ev("window.__cwGlobal"),1);
      const select=async(index,from,to)=>{
        await h.ev(expression("const root="+rich+",e=root.__lexicalEditor;root.focus();e.update(()=>{const t=e.getEditorState()._nodeMap.get('root').getAllTextNodes()["+index+"];t.select("+from+","+to+")},{discrete:true})"));
      };
      await select(0,6,10);
      await h.ev(btn("replace")+".click()");
      await wait(async()=> (await disk(h,path)).includes("Alpha REPLACED gamma."),"replace selected first occurrence").catch(async e=>{console.log("toolbar diagnostics",await h.ev("JSON.stringify({selection:window.__cwSelection,notice:[...document.querySelectorAll('.notice')].map(x=>x.textContent),body:"+rich+"?.textContent})"));throw e;});
      assert.deepEqual(await h.ev("window.__cwSelection"),{value:"beta",cursor:{line:0,ch:6},ctx:true,file:path});
      assert((await disk(h,path)).includes("**bold** and beta again."));
      // Native editorCheckCallback and awaited callbacks use the same bridge.
      await select(0,6,14);await h.ev(btn("checked")+".click()");
      await wait(async()=> (await disk(h,path)).includes("Alpha CHECKED gamma."),"editor check callback");
      await select(0,6,13);await h.ev(btn("async")+".click()");
      await wait(async()=> (await disk(h,path)).includes("Alpha ASYNC gamma."),"async callback");
      // Read-mode transition does not leak or duplicate the replacement strip.
      await h.ev(expression("const l=app.workspace.activeLeaf,s=l.getViewState();await l.setViewState({...s,state:{...s.state,mode:'preview'}})"));
      await wait(()=>h.ev("!"+btn("global")),"read mode retains native chrome");
      await h.ev(expression("const l=app.workspace.activeLeaf,s=l.getViewState();await l.setViewState({...s,state:{...s.state,mode:'source',source:false}})"));
      await wait(()=>h.ev("!!"+btn("global")),"returns to rich toolbar");
      if(mobile){
        await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'keyboard'})"));
        await h.ev(rich+".focus()");
        await wait(()=>h.ev("!!"+btn("global")+"?.closest('.compressed-toolbar-keyboard')"),"registered commands in keyboard toolbar");
      }
      // Commands disappear when removed from the native configuration or unloaded.
      await h.ev("app.vault.setConfig('mobileToolbarCommands',app.vault.getConfig('mobileToolbarCommands').filter(id=>id!=="+JSON.stringify(ids[0])+"))");
      await wait(()=>h.ev("!"+btn("global")),"native configuration removal reflected");
      await h.ev(expression("await app.plugins.disablePluginAndSave("+JSON.stringify(fixtureId)+");app.vault.setConfig('mobileToolbarCommands',window.__cwOldToolbar)"));
      await wait(()=>h.ev("!"+btn("replace")),"unloaded plugin command disappears");
      await close(h,path);
    }
    // The command adapter must write to the adopted Lexical/Yjs room, not
    // just the local Markdown mirror.
    const path="Toolbar collaboration fixture.md",name=JSON.stringify(path),body="Alpha beta gamma.\n\n**bold** and beta again.\n";
    const rich="document.querySelector('.workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content')";
    const session=controller+".collaborationFor("+name+")";
    const btn=id=>"document.querySelector('.workspace-leaf.mod-active [data-cw-command-id=\\\""+fixtureId+":"+id+"\\\"]')";
    try{
      for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
        await settings(host,{syncBackend:"selfhost",url,username,allowHttp:true,collaborationMode:"off",autoSync:false,liveSync:false,collaborationName:"Toolbar "+username});
        await host.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
        await host.ev(expression("await app.plugins.enablePluginAndSave("+JSON.stringify(fixtureId)+");app.vault.setConfig('mobileToolbarCommands',[...window.__cwOldToolbar,..."+JSON.stringify(ids)+"]);const p="+appPlugin+";await p.updateSettings({...p.editorSettings,mobileToolbarPosition:'header'});await app.vault.create("+name+","+JSON.stringify(body)+")"));
        await settings(host,{collaborationMode:"sync"});
        await host.ev(expression("const l=app.workspace.getLeaf(false);await l.openFile(app.vault.getFileByPath("+name+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});document.activeElement?.blur()"));
        await wait(()=>host.ev(session+"?.adopted&&"+session+"?.confirmed&&!!"+btn("replace")),"toolbar room adopted "+username);
        await host.ev("window.__cwToolbarSession="+session+";true");
      }
      await a.ev(expression("const root="+rich+",e=root.__lexicalEditor;root.focus();e.update(()=>e.getEditorState()._nodeMap.get('root').getAllTextNodes()[0].select(6,10),{discrete:true})"));
      await a.ev(btn("replace")+".click()");
      await wait(async()=>{const x=await disk(a,path),y=await disk(b,path);return x===y&&x.includes("Alpha REPLACED gamma.")&&x.includes("**bold** and beta again.");},"toolbar CRDT propagation",20000);
      for(const host of [a,b])assert(await host.ev("window.__cwToolbarSession==="+session+"&&"+session+"?.editable"),"command keeps adopted room");
    }finally{
      for(const host of [a,b]){
        await close(host,path);await settings(host,{collaborationMode:"off"});
        await host.ev(expression("await app.plugins.disablePluginAndSave("+JSON.stringify(fixtureId)+");app.vault.setConfig('mobileToolbarCommands',window.__cwOldToolbar)"));
      }
    }
  });
  await step("Workspace hierarchy, keyboard, compact list, tags and hard breaks",async()=>{
    for(const mobile of [false,true]){
      const h=await launch(mobile?"hierarchy-phone":"hierarchy-desktop",mobile,false);
      try{
        const fixture=await h.ev(expression(`const s=${store};await s.ready;const top=s.createCollection('Hierarchy parent','folder'),child=s.createCollection('Hierarchy child','folder',top.id),grand=s.createCollection('Hierarchy grandchild','folder',child.id),other=s.createCollection('Hierarchy other','folder'),empty=s.createCollection('Hierarchy empty','folder');const plain=await s.createNote('Plain note','collection:'+other.id,'Plain body'),attached=await s.createNote('Attached note','collection:'+other.id,'Attachment body');const f=await app.vault.create('Attached.txt','attachment');await app.vault.modify(attached,'Attachment body\\n\\n![[Attached.txt]]\\n');const tag=await app.vault.create('Tags.md','---\\ntags: existing nested/child\\ntag: legacy\\n---\\n\\n#inline\\n\\nBody #bodytag\\n');const hard=await app.vault.create('Breaks.md','First  \\nSecond\\\\\\nThird\\n\\n#tagline\\n');const id=s.resourceFor(plain).id,aid=s.resourceFor(attached).id;const obsolete=await app.vault.create('Obsolete.md','Old');const oid=s.resourceFor(obsolete).id;s.addMembers(empty.id,[oid]);await app.vault.delete(obsolete);s.addMembers(grand.id,[id]);s.toggleShortcut('collection:'+grand.id);await s.flush();await ${appPlugin}.workspaceController.open();app.workspace.getLeavesOfType('compressed-workspace')[0].view.navigateTo('collection:'+other.id);return {top:top.id,child:child.id,grand:grand.id,other:other.id,empty:empty.id,id,aid,hard:hard.path,tag:tag.path};`));
        const q=s=>"document.querySelector("+JSON.stringify(s)+")",root=q(".cw-workspace");
        const button=text=>"[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==="+JSON.stringify(text)+")";
        const nav=async()=>{await h.ev(expression("await "+appPlugin+".workspaceController.open()"));await wait(()=>h.ev("!!"+root),"workspace visible");await h.ev("(()=>{const r="+root+";if(!r.classList.contains('cw-wide')&&r.classList.contains('cw-show-list'))r.querySelector('.cw-list-heading .cw-icon').click()})()");await sleep(250);};
        const navigate=async id=>{await h.ev(expression("await "+appPlugin+".workspaceController.open();app.workspace.getLeavesOfType('compressed-workspace')[0].view.navigateTo('collection:'+"+JSON.stringify(id)+")"));};
        const row=id=>'.cw-collection-row[data-collection-id="'+id+'"]',res=id=>'.cw-resource[data-resource-id="'+id+'"]';
        await wait(()=>h.ev(store+".children("+JSON.stringify(fixture.aid)+").length===1"),"attachment indexed");
        await wait(()=>h.ev("!!"+q(res(fixture.id))+"&&!!"+q(res(fixture.aid))),"compact notes rendered");
        const dims=await h.ev("(()=>{const a="+q(res(fixture.id))+",b="+q(res(fixture.aid))+";return {a:a.getBoundingClientRect().height,b:b.getBoundingClientRect().height,marker:!!b.querySelector('.cw-attachment-marker'),toggle:!!b.querySelector('[aria-label=\"Referenced attachments\"]')}})()");
        assert.equal(dims.a,dims.b);assert(dims.marker&&!dims.toggle,JSON.stringify(dims));
        assert(await h.ev("!document.querySelector('.cw-resource-list[data-resource-kind=other]')"),"compact list does not duplicate referenced attachments");
        const marker=res(fixture.aid)+" .cw-attachment-marker";
        assert(await h.ev("(()=>{const m="+q(marker)+";return m.getAttribute('aria-label')==='1 attachment\\nAttached.txt'&&!m.closest('[title]')&&!m.querySelector('[title]')&&m.parentElement.querySelector('.cw-resource-title').title==='Attached note'})()"),"attachment has exactly one tooltip source and title is limited to the note text");
        if(!mobile){
          await h.send("Page.bringToFront");await h.ev(q(marker)+".scrollIntoView({block:'center'})");
          await sleep(250);
          const point=await h.ev("(()=>{const e="+q(marker)+",r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})()");
          assert(point.hit,JSON.stringify(point));
          await h.ev("window.focus()");
          await h.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:5,y:5});
          await sleep(150);
          await h.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:point.x,y:point.y});
          const tips=()=>h.ev("[...document.querySelectorAll('.tooltip')].filter(e=>e.getBoundingClientRect().width>0&&getComputedStyle(e).visibility==='visible'&&getComputedStyle(e).opacity!=='0').map(e=>e.textContent.trim())");
          await wait(async()=>JSON.stringify(await tips())===JSON.stringify(["1 attachment\nAttached.txt"]),"single attachment tooltip",8000);
          await sleep(700);assert.deepEqual(await tips(),["1 attachment\nAttached.txt"]);
          await h.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:5,y:5});
        }
        await nav();
        const unref=q('[data-nav-id="unreferenced"]'),shortcuts=q('.cw-shortcuts');
        const pref=patch=>h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,..."+JSON.stringify(patch)+"})"));
        const shown=async(expr,expected,label)=>wait(()=>h.ev("!!"+expr+"==="+expected),label);
        await wait(()=>h.ev(store+".referencesReady&&!"+store+".hasUnreferencedAttachments()"),"all attachments referenced");
        assert(await h.ev(appPlugin+".editorSettings.workspaceHideEmptyUnreferenced&&!"+appPlugin+".editorSettings.workspaceHideEmptyShortcuts"),"defaults");
        await shown(unref,false,"empty unreferenced hidden by default");
        await pref({workspaceHideEmptyUnreferenced:false});
        await shown(unref,true,"unreferenced always visible when disabled");
        await pref({workspaceHideEmptyUnreferenced:true});
        await shown(unref,false,"empty unreferenced hidden again");
        const attachment="Nav visibility fixture.txt";
        await h.ev(expression("await app.vault.create("+JSON.stringify(attachment)+",'test attachment')"));
        await shown(unref,true,"new unreferenced attachment reveals entry");
        const note=await h.ev(store+".fileFor("+JSON.stringify(fixture.aid)+").path");
        await modify(h,note,"Attachment body\n\n![[Attached.txt]]\n![[Nav visibility fixture.txt]]\n");
        await shown(unref,false,"referencing last unattached file hides entry");
        await modify(h,note,"Attachment body\n\n![[Attached.txt]]\n");
        await shown(unref,true,"removing reference reveals entry again");
        await h.ev(expression("await app.vault.delete(app.vault.getFileByPath("+JSON.stringify(attachment)+"))"));
        await shown(unref,false,"deleting last unreferenced attachment hides entry");
        const collectionShortcut="collection:"+fixture.grand,noteShortcut="resource:"+fixture.id;
        const toggle=id=>h.ev(store+".toggleShortcut("+JSON.stringify(id)+")");
        await toggle(collectionShortcut);
        await shown(shortcuts,true,"empty shortcuts visible by default");
        await pref({workspaceHideEmptyShortcuts:true});
        await shown(shortcuts,false,"empty shortcuts hidden when enabled");
        await toggle(collectionShortcut);
        await shown(shortcuts,true,"collection-only shortcut reveals entry");
        await toggle(collectionShortcut);
        await shown(shortcuts,false,"removing last collection shortcut hides entry");
        await toggle(noteShortcut);
        await shown(shortcuts,true,"resource shortcut reveals entry");
        await toggle(noteShortcut);
        await shown(shortcuts,false,"removing last resource shortcut hides entry");
        await toggle("resource:nonexistent-fixture");
        await shown(shortcuts,false,"stale shortcut is not visible content");
        await toggle("resource:nonexistent-fixture");
        await pref({workspaceHideEmptyShortcuts:false});
        await shown(shortcuts,true,"disabling empty-shortcuts hide restores entry");
        await toggle(collectionShortcut);
        await navigate(fixture.other);
        await wait(()=>h.ev("!!"+q(res(fixture.aid))),"restored compact list");

        await h.ev(store+".setView('collection:'+"+JSON.stringify(fixture.other)+",{mode:'tree'})");
        const expand=q(res(fixture.aid)+" button[aria-label='Referenced attachments']");
        await wait(()=>h.ev("!!"+expand),"tree disclosure");await h.ev(expand+".click()");
        await wait(()=>h.ev("!!document.querySelector('.cw-resource-tree[data-resource-kind=other]')"),"tree shows nested attachment");
        await h.ev(store+".setView('collection:'+"+JSON.stringify(fixture.other)+",{mode:'list'})");
        if(!mobile){
          // Moving an explicit membership removes only its origin; the
          // same resource in a second collection remains untouched.
          const moveResource=async(origin,target,copy)=>{
            await navigate(origin);
            await wait(()=>h.ev("!!"+q(res(fixture.id))),"membership drag source");
            await h.ev(`(()=>{const a=${q(res(fixture.id))},b=${q(row(target))},dt=new DataTransfer();a.dispatchEvent(new DragEvent('dragstart',{dataTransfer:dt,bubbles:true,cancelable:true}));b.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true,ctrlKey:${copy}}));})()`);
          };
          await moveResource(fixture.other,fixture.top,false);
          assert(await h.ev(store+".collections.get("+JSON.stringify(fixture.top)+").members.includes("+JSON.stringify(fixture.id)+")&&!"+store+".collections.get("+JSON.stringify(fixture.other)+").members.includes("+JSON.stringify(fixture.id)+")&&"+store+".collections.get("+JSON.stringify(fixture.grand)+").members.includes("+JSON.stringify(fixture.id)+")"));
          await moveResource(fixture.top,fixture.other,true);
          assert(await h.ev(store+".collections.get("+JSON.stringify(fixture.top)+").members.includes("+JSON.stringify(fixture.id)+")&&"+store+".collections.get("+JSON.stringify(fixture.other)+").members.includes("+JSON.stringify(fixture.id)+")"));
          await h.ev(store+".removeMember("+JSON.stringify(fixture.top)+","+JSON.stringify(fixture.id)+")");
          await navigate(fixture.other);
        }
        await nav();
        assert.equal(await h.ev(q(row(fixture.empty)+" .cw-nav-count")+".textContent"),"","deleted member not counted");
        const dragFolder=async(from,to,position=.5)=>{
          const selector=row(from),target=to?row(to):".cw-organization-root";
          if(!mobile){
            await h.ev(`(()=>{const a=document.querySelector(${JSON.stringify(selector)}),b=document.querySelector(${JSON.stringify(target)}),dt=new DataTransfer(),r=b.getBoundingClientRect();a.dispatchEvent(new DragEvent('dragstart',{dataTransfer:dt,bubbles:true,cancelable:true}));for(const type of ['dragover','drop'])b.dispatchEvent(new DragEvent(type,{dataTransfer:dt,bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+r.height*${position}}));a.dispatchEvent(new DragEvent('dragend',{dataTransfer:dt,bubbles:true}));})()`);
          }else{
            const handle=q(selector+" .cw-reorder-handle");
            await h.ev(handle+".scrollIntoView({block:'center'})");await sleep(200);
            const points=await h.ev(`(()=>{const a=${handle}.getBoundingClientRect(),b=${q(target)}.getBoundingClientRect();return {a:{x:a.left+a.width/2,y:a.top+a.height/2},b:{x:b.left+b.width/2,y:b.top+b.height*${position}}}})()`);
            const {a,b}=points;
            await h.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[a]});
            for(let k=1;k<=8;k++){await h.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:a.x+(b.x-a.x)*k/8,y:a.y+(b.y-a.y)*k/8}]});await sleep(25);}
            await h.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
          }
          await sleep(200);
        };
        if(mobile){
          const ext=q(".cw-nav-pane button[data-cw-action-id=reorder]");
          if(await h.ev("!!"+ext+"?.getBoundingClientRect().width"))await h.ev(ext+".click()");
          else{await h.ev("document.querySelector('[data-cw-header-more=nav]').click()");await wait(()=>h.ev("!!document.querySelector('.menu [data-cw-action-id=reorder]')"),"reorder overflow");await h.ev("document.querySelector('.menu [data-cw-action-id=reorder]').closest('.menu-item').click()");}
          await wait(()=>h.ev("!!"+q(row(fixture.child)+" .cw-reorder-handle")),"mobile reorder handle");
        }
        await dragFolder(fixture.child,fixture.other);
        await wait(()=>h.ev(store+".collections.get("+JSON.stringify(fixture.child)+").parent==="+JSON.stringify(fixture.other)),"reparented child");
        assert.equal(await h.ev(store+".collections.get("+JSON.stringify(fixture.grand)+").parent"),fixture.child);
        if(!mobile){
          await dragFolder(fixture.other,fixture.grand);
          assert.equal(await h.ev(store+".collections.get("+JSON.stringify(fixture.other)+").parent"),undefined,"cycle blocked");
          await dragFolder(fixture.child,undefined);
          assert.equal(await h.ev(store+".collections.get("+JSON.stringify(fixture.child)+").parent"),undefined);
          await dragFolder(fixture.child,fixture.other);
          await wait(()=>h.ev(store+".collections.get("+JSON.stringify(fixture.child)+").parent==="+JSON.stringify(fixture.other)),"child nested again");
        }
        await h.ev(store+".flush()");
        await nav();
        const folderButton=q(row(fixture.child)+" .cw-collection-open");
        await h.ev(folderButton+".focus()");
        await h.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Delete",code:"Delete",windowsVirtualKeyCode:46,modifiers:8});
        await h.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Delete",code:"Delete",windowsVirtualKeyCode:46,modifiers:8});
        await wait(()=>h.ev("!!("+button("Confirm")+")"),"recursive keyboard confirmation");
        await h.ev("("+button("Confirm")+")"+".click()");
        await wait(()=>h.ev(store+".collections.get("+JSON.stringify(fixture.child)+").deleted&&"+store+".collections.get("+JSON.stringify(fixture.grand)+").deleted"),"recursive tombstones");
        assert(await h.ev("!!"+store+".fileFor("+JSON.stringify(fixture.id)+")&&"+store+".collections.get("+JSON.stringify(fixture.other)+").members.includes("+JSON.stringify(fixture.id)+")"));
        assert(await h.ev("!"+store+".view('all').shortcutIds.includes('collection:'+"+JSON.stringify(fixture.grand)+")"));
        await navigate(fixture.other);
        await wait(()=>h.ev("!!"+q(res(fixture.id)+" .cw-resource-open")),"resource for delete");
        await h.ev(q(res(fixture.id)+" .cw-resource-open")+".focus()");
        await h.send("Input.dispatchKeyEvent",{type:"keyDown",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
        await h.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
        await wait(()=>h.ev("!!("+button("Confirm")+")"),"resource delete confirmation");
        await h.ev("("+button("Confirm")+")"+".click()");
        await wait(()=>h.ev("!"+store+".collections.get("+JSON.stringify(fixture.other)+").members.includes("+JSON.stringify(fixture.id)+")"),"virtual resource membership removed");
        assert(await h.ev("!!"+store+".fileFor("+JSON.stringify(fixture.id)+")"));
        console.log("PASS hierarchy, cycle guard, recursive deletion, keyboard membership removal, counts and list/tree",mobile?"phone":"desktop");
        // Both CommonMark hard-break spellings survive actual rich editing.
        await h.ev(expression("const f=app.vault.getFileByPath("+JSON.stringify(fixture.hard)+");const l=app.workspace.getLeaf(false);await l.openFile(f,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});"));
        const rich=q(".workspace-leaf.mod-active .compressed-editor-active .compressed-note-content");
        await wait(()=>h.ev("!!"+rich),"hard-break rich editor");
        assert(await h.ev(rich+".querySelectorAll('p br').length>=2"),"two explicit breaks rendered");
        await h.ev("(()=>{const e="+rich+",w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(n.textContent.includes('Second')){e.focus();const r=document.createRange();r.setStart(n,n.textContent.length);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);break}}})()");
        await h.send("Input.insertText",{text:" edited"});
        await wait(async()=> (await disk(h,fixture.hard)).includes("Second edited"),"hard break edit persisted").catch(async e=>{console.log("hardbreak disk",await disk(h,fixture.hard));throw e;});
        const markdown=await disk(h,fixture.hard);assert.match(markdown,/First(?: {2,}|\\)\nSecond edited(?: {2,}|\\)\nThird/);assert(markdown.includes("#tagline"),markdown);
        console.log("PASS explicit Markdown breaks roundtrip",mobile?"phone":"desktop",JSON.stringify(markdown));
        // Tag migration in a real host; reuse the working migration UI.
        if(!mobile){
          await nav();
          await h.ev("app.commands.executeCommandById('compressed-obsidian:migrate-vault')");
          await wait(()=>h.ev("!!("+button("Scan and preview")+")"),"tag migration panel");
          await h.ev("("+button("Scan and preview")+")"+".click()");
          await wait(()=>h.ev("!!("+button("Start migration")+")"),"tag migration preview");
          await h.ev("document.querySelector('.cw-action-page .checkbox-container').click()");await h.ev("("+button("Start migration")+")"+".click()");
          await wait(()=>h.ev("!document.querySelector('.cw-action-page')"),"tag migration complete",60000);
          const path=await h.ev(store+".resources.get('legacy:Tags.md').path");
          const tagSource=await disk(h,path);
          for(const tag of ["existing","nested/child","legacy","#inline","#bodytag"])assert(tagSource.includes(tag),tagSource);
          await wait(()=>h.ev("['#existing','#nested/child','#legacy','#inline','#bodytag'].every(t=>"+store+".resourceAt("+JSON.stringify(path)+").tags.includes(t))"),"all tags retained after migration");
          assert(await h.ev(store+".view('all').navSections.includes('tags')"));
          console.log("PASS migrated tags on disk and in metadata index");
          // Simulate a previously migrated note that lost both inline and
          // YAML tags and has acquired new content. Recover tags only.
          await h.ev(expression("const f=app.vault.getFileByPath("+JSON.stringify(path)+");await app.vault.modify(f,'---\\ntags: [newtag]\\n---\\n\\nCurrent edit after migration\\n');"));
          await wait(()=>h.ev(store+".resourceAt("+JSON.stringify(path)+").tags.includes('#newtag')"),"current tag indexed");
          await h.ev("app.commands.executeCommandById('compressed-obsidian:migrate-vault')");
          await wait(()=>h.ev("!!("+button("Recover tags")+")"),"tag recovery button");
          await h.ev("("+button("Recover tags")+")"+".click()");
          await wait(()=>h.ev("!!("+button("Restore missing tags")+")&&!"+button("Restore missing tags")+".disabled"),"tag recovery preview");
          await h.ev("("+button("Restore missing tags")+")"+".click()");
          await wait(()=>h.ev("!document.querySelector('.cw-action-page')"),"tags restored");
          const recovered=await disk(h,path);assert(recovered.includes("Current edit after migration")&&recovered.includes("newtag")&&recovered.includes("existing")&&recovered.includes("nested/child")&&recovered.includes("inline")&&recovered.includes("bodytag"),recovered);
          await wait(()=>h.ev("['#newtag','#existing','#nested/child','#legacy','#inline','#bodytag'].every(t=>"+store+".resourceAt("+JSON.stringify(path)+").tags.includes(t))"),"recovered tags indexed");
          console.log("PASS backup tag recovery without reverting current body");

        }
      }finally{h.ws?.close();try{process.kill(-h.child.pid,"SIGTERM");}catch{}}
    }
  });
  await step("Workspace migration and IME preserve Canvas files, composition and caret",async()=>{
    for(const mobile of [false,true]){
      const h=await launch(mobile?"ime-phone":"ime-desktop",mobile,false);
      try{
        await h.ev(expression("const s="+store+";await s.ready;const project=s.createCollection('IME project','folder');window.__imeScope='collection:'+project.id;await s.createNote('中文搜索',window.__imeScope,'Chinese note');await s.createNote('ABCD',window.__imeScope,'Latin note');await s.flush();await "+appPlugin+".workspaceController.open();app.workspace.getLeavesOfType('compressed-workspace')[0].view.navigateTo(window.__imeScope);"));
        const search="document.querySelector('.cw-search input')";
        await wait(()=>h.ev("!!"+search),"workspace search input");
        await h.ev("(()=>{const s="+store+",original=s.setView.bind(s);window.__imeWrites=[];s.setView=(scope,patch)=>{if(Object.hasOwn(patch,'filter'))window.__imeWrites.push(patch.filter);return original(scope,patch)};window.__imeInput="+search+";window.__imeInput.focus()})()");
        // CDP's composition path exercises Chromium native IME behavior
        // rather than manually assigning a React controlled input value.
        await h.send("Input.imeSetComposition",{text:"zhong",selectionStart:5,selectionEnd:5});
        await sleep(200);
        assert.equal(await h.ev(store+".view(window.__imeScope).filter"),"","interim pinyin must not filter");
        await h.send("Input.imeSetComposition",{text:"zhongwen",selectionStart:8,selectionEnd:8});
        await sleep(200);
        assert.deepEqual(await h.ev("window.__imeWrites"),[]);
        await h.send("Input.insertText",{text:"中文"});
        await wait(()=>h.ev(store+".view(window.__imeScope).filter==='中文'"),"Chinese composition committed");
        assert.deepEqual(await h.ev("window.__imeWrites"),["中文"],"commit once");
        assert(await h.ev(search+"===window.__imeInput&&"+search+".value==='中文'"));
        // The host can also emit an input immediately after compositionend.
        await h.ev(search+".dispatchEvent(new InputEvent('input',{bubbles:true,data:'中文',isComposing:false}))");
        assert.deepEqual(await h.ev("window.__imeWrites"),["中文"]);
        await h.ev(search+".select()");
        await h.send("Input.insertText",{text:"ABCD"});
        await wait(()=>h.ev(store+".view(window.__imeScope).filter==='ABCD'"),"Latin search");
        await h.ev(search+".setSelectionRange(2,2)");
        await h.send("Input.insertText",{text:"X"});
        await wait(()=>h.ev(store+".view(window.__imeScope).filter==='ABXCD'"),"middle insertion");
        await sleep(800);
        assert.deepEqual(await h.ev("["+search+".value,"+search+".selectionStart,"+search+".selectionEnd,"+search+"===window.__imeInput]"),["ABXCD",3,3,true]);
        await h.ev(search+".setSelectionRange(1,3)");
        await h.send("Input.insertText",{text:"Y"});
        await wait(()=>h.ev(store+".view(window.__imeScope).filter==='AYCD'"),"middle replacement");
        await sleep(500);
        assert.equal(await h.ev(search+".selectionStart"),2);
        await h.ev("document.querySelector('.cw-search button[aria-label=\"Clear search\"]').click()");
        await wait(()=>h.ev(store+".view(window.__imeScope).filter===''&&"+search+".value===''"),"clear search");
        console.log("PASS native IME composition and middle caret",mobile?"phone":"desktop");
        if(mobile)continue;
        const empty="",legacy="{}",broken='{"nodes":[{"type":"file","file":"Legacy/Guarded.md"}',unknown=JSON.stringify({nodes:[{type:"custom",file:"Legacy/Guarded.md"}],edges:[]});
        const graph=JSON.stringify({nodes:[{id:"f",type:"file",file:"Legacy/Move.md",x:0,y:0,width:120,height:100},{id:"g",type:"group",background:"Legacy/Background.png",x:0,y:0,width:400,height:200},{id:"t",type:"text",text:"[[Legacy/Move]]",x:0,y:0,width:100,height:100}],edges:[],extra:"preserved"});
        const fixtures={"Empty.canvas":empty,"Legacy.canvas":legacy,"Broken.canvas":broken,"Unknown.canvas":unknown,"Graph.canvas":graph,"Move.md":"Move body\n","Guarded.md":"Guarded body\n"};
        await h.ev(expression("await app.vault.createFolder('Legacy');for(const [name,content] of Object.entries("+JSON.stringify(fixtures)+"))await app.vault.create('Legacy/'+name,content);await app.vault.createBinary('Legacy/Background.png',new Uint8Array([137,80,78,71,13,10,26,10]).buffer);"));
        await wait(()=>h.ev("app.metadataCache.getFileCache(app.vault.getFileByPath('Legacy/Move.md'))!==null"),"legacy cache");
        const ids=await h.ev("['Move.md','Graph.canvas','Background.png'].map(p=>"+store+".resourceAt('Legacy/'+p).id)");
        await h.ev("app.commands.executeCommandById('compressed-obsidian:migrate-vault')");
        const button=text=>"[...document.querySelectorAll('.cw-action-page button')].find(b=>b.textContent==="+JSON.stringify(text)+")";
        await wait(()=>h.ev("!!("+button("Scan and preview")+")"),"migration page");
        await h.ev("("+button("Scan and preview")+")"+".click()");
        await wait(()=>h.ev("!!("+button("Start migration")+")"),"Canvas migration preview").catch(async e=>{console.log("migration diagnostic",await h.ev("document.querySelector('.cw-action-page')?.textContent"),await h.ev("[...document.querySelectorAll('.notice')].map(n=>n.textContent)"));throw e;});
        assert(await h.ev("document.querySelector('.cw-action-page').textContent.includes('Canvas files retained without modification: 4')"));
        await h.ev("document.querySelector('.cw-action-page .checkbox-container').click()");
        await h.ev("("+button("Start migration")+")"+".click()");
        await wait(()=>h.ev("!document.querySelector('.cw-action-page')"),"migration complete",60000);
        const paths=await h.ev(JSON.stringify(ids)+".map(id=>"+store+".resources.get(id).path)");
        assert(paths.every(p=>p.startsWith("Compressed Workspace/")));
        const migrated=JSON.parse(await disk(h,paths[1]));
        assert.equal(migrated.nodes[0].file,paths[0]);assert.equal(migrated.nodes[1].background,paths[2]);assert(migrated.nodes[2].text.includes(paths[0].replace(/\.md$/,"")));assert.equal(migrated.extra,"preserved");
        for(const name of ["Empty.canvas","Legacy.canvas","Broken.canvas","Unknown.canvas","Guarded.md"])assert.equal(await disk(h,"Legacy/"+name),fixtures[name]);
        await h.ev("app.commands.executeCommandById('compressed-obsidian:migrate-vault')");
        await wait(()=>h.ev("!!("+button("Restore")+")"),"migration restore");
        await h.ev("("+button("Restore")+")"+".click()");
        await h.ev("("+button("Confirm rollback")+")"+".click()");
        await wait(()=>h.ev("!document.querySelector('.cw-action-page')"),"Canvas rollback",60000);
        for(const [name,content] of Object.entries(fixtures))assert.equal(await disk(h,"Legacy/"+name),content);
        console.log("PASS Canvas empty, legacy, malformed, custom, normal references and rollback");
      }finally{h.ws?.close();try{process.kill(-h.child.pid,"SIGTERM");}catch{}}
    }
  });
  await step("Agent collaboration disabled by default, native counts and layout persistence",async()=>{
    for(const mobile of [false,true]){
      const h=await launch(mobile?"preferences-phone":"preferences-desktop",mobile,false),hub=appPlugin+".agentWorkspace";
      const agentEnabled=enabled=>h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,agentEnabled:"+enabled+"})"));
      assert(await h.ev("!"+appPlugin+".editorSettings.agentEnabled&&app.workspace.getLeavesOfType('compressed-agent-workspace').length===0"));
      await agentEnabled(true);
      await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===1"),"agent enabled");
      await h.ev(expression("await app.plugins.disablePluginAndSave('compressed-obsidian');await app.plugins.enablePluginAndSave('compressed-obsidian')"));
      await wait(()=>h.ev(appPlugin+".editorSettings.agentEnabled&&app.workspace.getLeavesOfType('compressed-agent-workspace').length===1"),"explicit enable persisted");
      await agentEnabled(false);
      await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===0&&!"+hub+".connected"),"agent disabled");
      assert(await h.ev("!document.querySelector('.cw-agent-root')"));
      // A stale saved layout from 0.16.0 can explicitly restore a view.
      await h.ev(expression("const l=app.workspace.getRightLeaf(false);await l.setViewState({type:'compressed-agent-workspace',active:false});"));
      await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===0&&!document.querySelector('.cw-agent-root')"),"disabled legacy agent leaf cleaned");
      // Select each layout via its actual menu, hot-reload the plugin and
      // ensure the restored leaf uses the durable device-local preference.
      const layout="document.querySelector('.cw-workspace')";
      for(const [mode,label] of [["double","Two columns"],["single","Single column"],["auto","Automatic layout"]]){
        await h.ev(expression("await "+appPlugin+".workspaceController.open()"));
        await wait(()=>h.ev("!!"+layout),"workspace view");
        const pane=await h.ev("document.querySelector('.cw-workspace').classList.contains('cw-wide')||!document.querySelector('.cw-workspace').classList.contains('cw-show-list')?'nav':'list'");
        const selector=".cw-"+pane+"-pane .cw-pane-heading button[data-cw-action-id=layout]";
        if(await h.ev("!!document.querySelector("+JSON.stringify(selector)+")?.getBoundingClientRect().width"))await h.ev("document.querySelector("+JSON.stringify(selector)+").click()");
        else{
          await h.ev("document.querySelector('[data-cw-header-more="+pane+"]').click()");
          const item="document.querySelector('.menu .menu-item-title [data-cw-action-id=layout]')";
          await wait(()=>h.ev("!!"+item),"layout overflow item");await h.ev(item+".closest('.menu-item').click()");
        }
        const option="[...document.querySelectorAll('.menu-item-title')].find(e=>e.textContent==="+JSON.stringify(label)+")";
        await wait(()=>h.ev("!!("+option+")"),"layout menu "+mode);
        await h.ev("("+option+").click()");
        await wait(()=>h.ev(layout+".dataset.layoutMode==="+JSON.stringify(mode)+"&&app.loadLocalStorage('compressed-workspace-layout')==="+JSON.stringify(mode)),"layout saved "+mode);
        await h.ev(expression("await app.plugins.disablePluginAndSave('compressed-obsidian');await app.plugins.enablePluginAndSave('compressed-obsidian')"));
        await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-workspace').length===1&&"+layout+"?.dataset.layoutMode==="+JSON.stringify(mode)),"layout restored "+mode);
        assert(await h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===0"));
      }
      const markdown="---\ntitle: Metadata\n---\n\n**Hello** world\n\n你好世界 👨‍👩‍👧‍👦 e\u0301\n";
      await h.ev(expression("const f=await app.vault.create('Count.md',"+JSON.stringify(markdown)+");const l=app.workspace.getLeaf(false);await l.openFile(f,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});"));
      const rich="document.querySelector('.compressed-editor-active .compressed-note-content')",counter="app.internalPlugins.plugins['word-count'].instance";
      await wait(()=>h.ev("!!"+rich),"count rich editor");
      await wait(()=>h.ev(counter+".charCount===19"),"rich count uses visible graphemes, excludes formatting and newlines").catch(async e=>{console.log("Count diagnostics",await h.ev("JSON.stringify({count:"+counter+".charCount,rich:"+rich+"?.innerText,markdown:"+appPlugin+".editors.values().next().value?.countMarkdown})"));throw e;});
      await h.ev("(()=>{const e="+rich+",w=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(n.textContent.includes('Hello')){e.focus();const r=document.createRange();r.setStart(n,0);r.setEnd(n,5);getSelection().removeAllRanges();getSelection().addRange(r);break;}}})()");
      await wait(()=>h.ev(counter+".charCount===5&&"+counter+".wordCount===1"),"rich selection counted");
      await h.ev("getSelection().removeAllRanges()");
      await wait(()=>h.ev(counter+".charCount===19"),"selection cleared");
      await h.ev(expression("const e="+rich+",ed=e.__lexicalEditor;ed.update(()=>{const r=ed.getEditorState()._nodeMap.get('root');r.getChildren().forEach(n=>n.remove());},{discrete:true})"));
      await wait(()=>h.ev(counter+".charCount===0&&"+counter+".wordCount===0"),"empty note counts zero");
      console.log("PASS default-disabled agent, layout reload and real rich-editor counts",mobile?"phone":"desktop");
    }
  });
  await step("Agent collaboration native execution and startup workspace regression",async()=>{
    const token="fixture-model-key-not-a-real-secret",seen=[];
    const repos=await a.ev(controller+".listSelfHostRepositories("+controller+".settings,'sync')");
    assert(repos.some(r=>r.id==="shared"&&r.url.endsWith("/vault/shared/")));
    assert(!repos.some(r=>r.id==="archive"),"authorized repository discovery");
    const model=createHttpServer(async(req,res)=>{
      try{
        assert.equal(req.url,"/v1/chat/completions");assert.equal(req.headers.authorization,"Bearer "+token);
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        const payload=JSON.parse(Buffer.concat(chunks).toString());assert.equal(payload.model,"fixture-native");
        const results=payload.messages.filter(m=>m.role==="tool"),call=(name,args)=>({id:"call-"+results.length,type:"function",function:{name,arguments:JSON.stringify(args)}});
        let message;
        if(results.length===0)message={content:null,tool_calls:[call("list_notes",{query:""})]};
        else if(results.length===1){
          const listed=JSON.parse(results[0].content);
          assert(listed.notes.some(n=>n.title==="Native current"));assert(!listed.notes.some(n=>n.title==="Private outside scope"));
          const related=listed.notes.find(n=>n.title==="Native related");assert(related);seen.push(related.path);
          message={content:null,tool_calls:[call("read_note",{path:related.path})]};
        }else if(results.length===2){
          const content=JSON.parse(results[1].content);assert(content.text.includes("Related baseline"));
          message={content:null,tool_calls:[call("replace_text",{path:content.path,old_text:"Related baseline",new_text:"Native agent revised"})]};
        }else{assert(results.at(-1).content.includes("Proposed change"));message={content:"Ready for review.",tool_calls:[]};}
        res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify({choices:[{message:{role:"assistant",...message}}]}));
      }catch(e){res.writeHead(500);res.end(String(e));}
    });
    await new Promise(r=>model.listen(0,"127.0.0.1",r));
    const endpoint="http://127.0.0.1:"+model.address().port+"/v1/";
    const key="cw-model-"+Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(endpoint))).toString("hex").slice(0,32)+"-openai";
    try{
      for(const mobile of [false,true]){
        const h=await launch(mobile?"native-agent-phone":"native-agent-desktop",mobile,false),hub=appPlugin+".agentWorkspace";
        const q=s=>"document.querySelector("+JSON.stringify(".cw-agent-root "+s)+")";
        const click=async(label,scope="")=>{const b=q(scope+"button[aria-label="+JSON.stringify(label)+"]");await wait(()=>h.ev(b+"&&!"+b+".disabled"),label);await h.ev(b+".click()");};
        await h.ev(expression("const s="+store+";await s.ready;const p=s.createCollection('Native project','project');window.__nativeScope='collection:'+p.id;const f=await s.createNote('Native current',window.__nativeScope,'Current baseline');const r=await s.createNote('Native related',window.__nativeScope,'Related baseline');await s.createNote('Private outside scope','all','Private content');window.__nativeCurrent=f.path;window.__nativeRelated=r.path;await s.flush();const leaf=app.workspace.getLeaf(false);await leaf.openFile(f,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});s.setScope(window.__nativeScope);"));
        // Simulate the old unregistered view leaving empty tabs on the left.
        // Reload with the actual managed note still opened and intentionally
        // delay index loading to observe the startup title protection.
        const before=await h.ev("(()=>{const a=[];app.workspace.iterateAllLeaves(l=>{let p=l;while(p&&p!==app.workspace.leftSplit)p=p.parent;if(p&&l.getViewState().type!=='compressed-workspace'&&l.getViewState().type!=='empty')a.push(l.getViewState().type)});return a.sort()})()");
        await h.ev(expression("const l=app.workspace.getLeftLeaf(false);await l.setViewState({type:'empty',active:false});const m=app.workspace.getLeftLeaf(false);await m.setViewState({type:'empty',active:false});await app.plugins.disablePluginAndSave('compressed-obsidian');"));
        const titleFrames=await h.ev(expression(`const original=app.vault.read.bind(app.vault),adapterRead=app.vault.adapter.read.bind(app.vault.adapter);
          app.vault.read=async f=>{if(f.path==='Compressed Workspace/index.json')await new Promise(r=>setTimeout(r,600));return original(f)};
          app.vault.adapter.read=async p=>{if(p==='Compressed Workspace/index.json')await new Promise(r=>setTimeout(r,600));return adapterRead(p)};
          const frames=[];let done=false;const sample=()=>{const el=document.querySelector('.workspace-leaf.mod-active .inline-title');const guard=document.body.classList.contains('cw-title-initializing');if(el)frames.push({guard,text:el.textContent,visibility:getComputedStyle(el).visibility});if(!done)requestAnimationFrame(sample)};
          const enabling=app.plugins.enablePluginAndSave('compressed-obsidian');sample();await enabling;await ${store}.ready;await new Promise(r=>setTimeout(r,500));done=true;app.vault.read=original;app.vault.adapter.read=adapterRead;return frames;`));
        await wait(()=>h.ev("app.workspace.getLeavesOfType('compressed-workspace').length===1"),"one restored workspace");
        const left=await h.ev("(()=>{const a=[];app.workspace.iterateAllLeaves(l=>{let p=l;while(p&&p!==app.workspace.leftSplit)p=p.parent;if(p)a.push(l.getViewState().type)});return a.sort()})()");
        assert(!left.includes("empty"),JSON.stringify(left));assert.deepEqual(left.filter(x=>x!=="compressed-workspace"),before);
        assert(!titleFrames.some(f=>f.guard&&f.visibility!=="hidden"&&/[a-f0-9-]{36}/i.test(f.text)),JSON.stringify(titleFrames.filter(f=>f.guard).slice(0,10)));
        await wait(()=>h.ev("app.workspace.getLeavesOfType('markdown').some(l=>l.view.file?.path===window.__nativeCurrent&&l.view.getDisplayText()==='Native current')"),"logical title after index ready");
        await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,agentEnabled:true,agent:{location:'native',endpoint:'',namespace:'',native:{provider:'openai',endpoint:"+JSON.stringify(endpoint)+",model:'fixture-native'}}});app.secretStorage.setSecret("+JSON.stringify(key)+","+JSON.stringify(token)+");const s="+store+";s.setScope(window.__nativeScope);const l=app.workspace.getLeavesOfType('markdown').find(l=>l.view.file?.path===window.__nativeCurrent);app.workspace.setActiveLeaf(l,{focus:false});app.commands.executeCommandById('compressed-obsidian:open-agent-workspace');"));
        await wait(()=>h.ev("!!"+q("textarea")),"native agent right sidebar");
        await click("Connect");
        await wait(()=>h.ev(hub+".transport.inProcess&&"+hub+".state?.status==='ready'"),"native runtime automatic session");
        assert(await h.ev(hub+".currentCollection?.title==='Native project'"),"inferred project");
        await h.ev(expression("const p="+q("textarea")+";p.value='Update the related project note';p.dispatchEvent(new Event('input',{bubbles:true}))"));
        await click("Send");
        await wait(()=>h.ev(hub+".state?.status==='ready'&&"+hub+".state.changes.length===1"),"native note proposal",20000).catch(async e=>{console.log("Native state",await h.ev("JSON.stringify({state:"+hub+".state,error:"+hub+".error})"));throw e;});
        const related=await h.ev("window.__nativeRelated");
        assert((await disk(h,related)).includes("Related baseline"));
        await h.ev(q(".cw-agent-change")+".open=true");await click("Apply",".cw-agent-change ");
        await wait(async()=> (await disk(h,related)).includes("Native agent revised"),"native approved change applied");
        await wait(()=>h.ev(hub+".state?.changes.length===0"),"native review acknowledged");
        assert(!(await readFile(join(h.vault,".obsidian","plugins",pid,"data.json"),"utf8")).includes(token));
        const themes=[{name:"Default",css:""}];
        if(process.env.CW_AGENT_THEME_DIR)for(const name of ["Minimal","AnuPpuccin"])themes.push({name,css:await readFile(join(process.env.CW_AGENT_THEME_DIR,name,"theme.css"),"utf8")});
        for(const theme of themes)for(const dark of [false,true]){
          await h.ev(expression("document.getElementById('cw-agent-test-theme')?.remove();const style=document.createElement('style');style.id='cw-agent-test-theme';style.textContent="+JSON.stringify(theme.css)+";document.head.append(style);"));
          await h.ev("document.body.classList.toggle('theme-dark',"+dark+");document.body.classList.toggle('theme-light',"+(!dark)+")");
          await sleep(180);
          const m=await h.ev("(()=>{const root=document.querySelector('.cw-agent-root'),h=root.closest('.view-content'),header=h.parentElement.querySelector('.view-header'),p=root.querySelector('textarea'),r=e=>e.getBoundingClientRect(),button=root.querySelector('button.mod-cta');return {root:r(root).toJSON(),prompt:r(p).toJSON(),header:header?r(header).toJSON():null,button:!!button,send:button?r(button).toJSON():null,status:document.querySelector('.status-bar')?r(document.querySelector('.status-bar')).toJSON():null,dropdown:!!root.querySelector('select.dropdown'),overflow:root.scrollWidth-root.clientWidth}})()");
          assert(m.root.height>0&&m.prompt.height>0&&m.prompt.bottom<=m.root.bottom+2&&m.button&&m.dropdown&&m.overflow<=2,JSON.stringify(m));
          if(m.header&&m.header.height>0)assert(m.root.top>=m.header.bottom-2,JSON.stringify(m));
          if(!mobile&&m.status?.height&&m.send?.right>m.status.left)assert(m.send.bottom<=m.status.top+1,"status bar covers agent send: "+JSON.stringify(m));
          console.log("PASS native agent theme",theme.name,dark?"dark":"light",mobile?"phone":"desktop");
        }
        console.log("PASS native model tool loop, inferred project, scoped reads, reviewed edits, title guard, left-tab cleanup and native controls",mobile?"phone":"desktop");
      }
      assert.equal(seen.length,2);
    }finally{model.closeAllConnections();await new Promise(r=>model.close(r));}
  });
  await step("Agent collaboration right sidebar applies reviewed changes into the active CRDT room",async()=>{
    // Previous tests intentionally diverge their physical fixtures. Use independent
    // vaults and a repository namespace for the agent collaboration integration.
    const a=await launch("agent-desktop",false,false),b=await launch("agent-phone",true,false);
    const rightPanel="(()=>{const leaves=app.workspace.getLeavesOfType('compressed-agent-workspace');if(leaves.length!==1)return false;let item=leaves[0];while(item&&item!==app.workspace.rightSplit)item=item.parent;return !!item;})()";
    const visiblePanel="("+rightPanel+")&&!app.workspace.rightSplit.collapsed&&!!document.querySelector('.cw-agent-root textarea')";
    const command="compressed-obsidian:open-agent-workspace";
    for(const h of [a,b]){
      assert(await h.ev("!"+appPlugin+".editorSettings.agentEnabled&&app.workspace.getLeavesOfType('compressed-agent-workspace').length===0"),"agent default disabled");
      // A disabled command cannot open a sidebar.
      await h.ev(expression("app.commands.executeCommandById("+JSON.stringify(command)+")"));
      assert(await h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===0"));
      await h.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
      const category="[...app.setting.tabContentContainer.querySelectorAll('.setting-item.mod-navigable')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Agent collaboration')";
      await wait(()=>h.ev("!!("+category+")"),"agent category");
      await h.ev("("+category+").click()");
      const toggle="[...app.setting.tabContentContainer.querySelectorAll('.setting-item')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Enable agent collaboration')?.querySelector('.checkbox-container')";
      await wait(()=>h.ev("!!("+toggle+")"),"agent enable toggle");
      await h.ev("("+toggle+").click()");
      await wait(()=>h.ev(appPlugin+".editorSettings.agentEnabled"),"enable saved");
      await wait(()=>h.ev("!app.setting.pageStack?.length||!app.setting.activeTab?.containerEl?.isConnected"),"agent subpage settled");
      await h.ev("app.setting.close()");
      await wait(()=>h.ev("!app.setting.containerEl.isConnected&&!app.setting.activeTab"),"agent settings closed");
      await wait(()=>h.ev(rightPanel),"automatically created right sidebar "+(h===a?"desktop":"phone"));
      if(h===a)await wait(()=>h.ev(visiblePanel),"desktop sidebar automatically revealed");
      assert(await h.ev("!!app.commands.commands["+JSON.stringify(command)+"]"),"command registered without runner, note or settings");
      await h.ev("app.workspace.rightSplit.collapse()");
      await h.ev(expression("app.commands.executeCommandById('command-palette:open')"));
      // The headless desktop host can attach native modals to another
      // focused window document. Inspect the actual native palette elements.
      const palette="app.internalPlugins.plugins['command-palette'].instance.modal";
      await wait(()=>h.ev(palette+".isOpen&&"+palette+".inputEl.isConnected"),"real command palette");
      await h.ev(expression("const input="+palette+".inputEl;input.value='Codex';input.dispatchEvent(new input.ownerDocument.defaultView.Event('input',{bubbles:true}))"));
      const result="[..."+palette+".resultContainerEl.querySelectorAll('.suggestion-item')].find(e=>e.textContent.includes('Claude Code / Codex'))";
      await wait(()=>h.ev("!!("+result+")"),"command searchable by Codex");
      await h.ev("("+result+").click()");
      await wait(()=>h.ev(visiblePanel),"command palette reveals right sidebar");
      await h.ev("app.workspace.rightSplit.collapse()");
      await h.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
      await wait(()=>h.ev("!!("+category+")"),"agent settings navigation");
      await h.ev("("+category+").click()");
      const entry="[...app.setting.tabContentContainer.querySelectorAll('.setting-item')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Open agent collaboration')";
      await wait(()=>h.ev("!!("+entry+")?.querySelector('button')"),"agent settings open button");
      await wait(()=>h.ev("!app.setting.pageStack?.length||!app.setting.activeTab?.containerEl?.isConnected"),"agent open subpage settled");
      await h.ev("("+entry+").querySelector('button').click()");
      await wait(()=>h.ev(visiblePanel),"settings button reveals right sidebar");
      await h.ev("app.workspace.rightSplit.collapse()");
      assert(await h.ev(rightPanel),"no duplicate views");
      assert(await h.ev(appPlugin+".agentWorkspace.connected===false"),"startup must not start a runner");
    }
    console.log("PASS automatic right sidebar, searchable command palette and settings button on desktop and phone");

    const url="http://127.0.0.1:"+server.address().port+"/vault/agent-fixture/";
    const token="fixture-agent-secret-"+ "x".repeat(32),namespace="agent-fixture";
    const {server:runner,close:closeRunner}=createAgentServer({token,root:join(root,"agent-runner"),profiles:{fixture:{name:"Fixture ACP",command:process.execPath,args:[resolve("tests/acp-fixture.mjs")]}}});
    await new Promise(r=>runner.listen(0,"127.0.0.1",r));
    const endpoint="http://127.0.0.1:"+runner.address().port+"/";
    const key="cw-agent-"+Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(endpoint))).toString("hex").slice(0,32);
    const hub=appPlugin+".agentWorkspace",note="Agent collaboration.md",base="Agent collaboration base\n\nHuman paragraph\n",room=controller+".collaborationFor("+JSON.stringify(note)+")";
    const rich='document.querySelector(".compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content")';
    const q=s=>"document.querySelector("+JSON.stringify(".cw-agent-root "+s)+")";
    const click=async(host,label,scope="")=>{const b=q(scope+"button[aria-label="+JSON.stringify(label)+"]");await wait(()=>host.ev(b+"&&!"+b+".disabled"),label);await host.ev(b+".click()");};
    const openNote=host=>host.ev(expression("const l=app.workspace.getLeaf(false);await l.openFile(app.vault.getFileByPath("+JSON.stringify(note)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false});document.activeElement?.blur()"));
    const openPanel=host=>host.ev(expression("app.commands.executeCommandById('compressed-obsidian:open-agent-workspace')"));
    const edit=(host,find,replacement)=>host.ev(expression("const el="+rich+",ed=el.__lexicalEditor;ed.update(()=>{const root=ed.getEditorState()._nodeMap.get('root'),n=root.getChildren().flatMap(p=>p.getChildren?.()||[]).find(n=>n.getTextContent().includes("+JSON.stringify(find)+"));if(!n)throw Error('No target');n.setTextContent(n.getTextContent().replace("+JSON.stringify(find)+","+JSON.stringify(replacement)+"));},{discrete:true})"));
    const prompt=async(host,value)=>{await host.ev(expression("const p="+q("textarea")+";p.value="+JSON.stringify(value)+";p.dispatchEvent(new Event('input',{bubbles:true}))"));await click(host,"Send");};
    const ready=host=>wait(()=>host.ev(hub+".state?.status==='ready'&&!"+hub+".busy"),"agent ready");
    const proposal=host=>wait(()=>host.ev(hub+".state?.changes.some(c=>c.stable&&!c.claimed)"),"stable proposal");
    const review=async(host,label)=>{await host.ev(expression("const c="+q(".cw-agent-change")+";c.open=true;document.activeElement?.blur()"));await click(host,label,".cw-agent-change ");};
    try{
      for(const h of [a,b]){
        const username=h===a?"desktop":"phone";
        await settings(h,{url,username,allowHttp:true,syncBackend:"selfhost",collaborationMode:"off",autoSync:false,liveSync:false,initialSyncMode:"merge"});
        await h.ev(controller+".setCredentials("+JSON.stringify(username+"-fixture")+","+JSON.stringify(phrase)+")");
        await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,agent:{location:'remote',endpoint:"+JSON.stringify(endpoint)+",namespace:"+JSON.stringify(namespace)+"}});app.secretStorage.setSecret("+JSON.stringify(key)+","+JSON.stringify(token)+")"));
      }
      await a.ev(expression("await app.vault.create("+JSON.stringify(note)+","+JSON.stringify(base)+");await "+store+".flush()"));
      assertClean(await sync(a));assertClean(await sync(b));
      await wait(async()=>await disk(b,note)===base,"agent note synchronized");
      for(const h of [a,b]){
        await settings(h,{collaborationMode:"sync",collaborationName:h===a?"Agent desktop":"Agent phone"});
        await openNote(h);
        await wait(()=>h.ev(room+"?.adopted&&"+room+"?.confirmed"),"agent CRDT ready",30000);
      }
      await wait(()=>a.ev(room+".members.length===2"),"two collaborators");
      await a.ev("window.__agentRoom="+room);
      await openPanel(a);
      await wait(()=>a.ev("!!"+q(".cw-agent-connection")),"right sidebar");
      assert(await a.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').length===1&&"+q("textarea")+".getBoundingClientRect().height>0"));
      await click(a,"Connect");await click(a,"New session");await ready(a);
      await a.ev(expression("const e="+q("select[aria-label=Model]")+";e.value='fixture-deep';e.dispatchEvent(new Event('change',{bubbles:true}))"));
      await wait(()=>a.ev(hub+".state.configs.some(c=>c.currentValue==='fixture-deep')"),"model selection");
      await click(a,"Attach current note");
      await wait(()=>a.ev(hub+".attached.size===1"),"explicit note attachment");
      await prompt(a,"edit live-long");
      await wait(()=>a.ev(hub+".state?.permissions.length===1"),"live tool permission");
      await openPanel(b);await wait(()=>b.ev("!!"+q("textarea")),"mobile agent sidebar");
      await click(b,"Connect");
      await wait(()=>b.ev(hub+".state?.permissions.length===1"),"phone received same permission");
      assert.equal(await a.ev(hub+".selected"),await b.ev(hub+".selected"));
      await click(b,"Allow once",".cw-agent-permission ");
      await proposal(a);
      await openNote(b);await wait(()=>b.ev(room+"?.adopted&&"+room+"?.confirmed"),"phone editor resumed");
      await edit(b,"Human paragraph","Human paragraph from phone");
      await wait(async()=> (await disk(a,note)).includes("Human paragraph from phone"),"human CRDT change reaches desktop");
      assert.equal(await a.ev(hub+".state.status"),"running");
      await review(a,"Apply");
      await wait(async()=>{const x=await disk(a,note),y=await disk(b,note);return x===y&&x.includes("Agent collaboration revised")&&x.includes("Human paragraph from phone");},"agent and human concurrent edits merged through Yjs",15000).catch(async e=>{console.log("Agent apply diagnostic",await a.ev("JSON.stringify({error:"+hub+".error,state:"+hub+".state,room:"+room+"?.status})"));throw e;});
      assert(await a.ev("window.__agentRoom==="+room+"&&"+room+".members.length===2"));
      await wait(()=>a.ev("!"+hub+".busy&&"+hub+".state?.changes.length===0"),"proposal acknowledged");
      await click(a,"Stop");await ready(a);
      await prompt(a,"overlap");
      await click(a,"Allow once",".cw-agent-permission ");await proposal(a);await ready(a);
      await edit(b,"Agent collaboration revised","Human conflict version");
      await wait(async()=> (await disk(a,note)).includes("Human conflict version"),"overlapping human edit");
      await review(a,"Apply");
      await wait(()=>a.ev(hub+".error.includes('overlapping changes')"),"overlap is not overwritten");
      assert((await disk(a,note)).includes("Human conflict version"));
      assert(await a.ev(hub+".state.changes.length===1"));
      await review(a,"Reject");await wait(()=>a.ev(hub+".state?.changes.length===0"),"rejected proposal");
      await prompt(a,"new-note");await click(a,"Allow once",".cw-agent-permission ");await ready(a);await proposal(a);
      assert.equal(await a.ev("!!app.vault.getFileByPath('Agent-created.md')"),false);
      await review(a,"Apply");
      await wait(async()=>await disk(a,"Agent-created.md")==="Created by agent.\n","approved new note created");
      await wait(()=>a.ev("!"+hub+".busy"),"new note acknowledgement");
      assert(!(await readFile(join(a.vault,".obsidian","plugins",pid,"data.json"),"utf8")).includes(token));
      await a.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').forEach(l=>l.detach())");
      await openPanel(a);await wait(()=>a.ev(hub+".state?.status==='ready'&&!!"+q("textarea")),"same session survives closing sidebar");
      assert(await a.ev(hub+".state.messages.some(m=>m.text.includes('new-note'))"));
      console.log("PASS agent approval on phone, live CRDT merge, overlapping edit protection, new note, session continuity, secret storage");
      for(const h of [a,b]){await close(h,note);await settings(h,{collaborationMode:"off"});}
      await a.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,agent:{...p.editorSettings.agent,location:'local'}})"));
      await click(a,"Connect");
      await wait(()=>a.ev(hub+".connected&&"+hub+".providers.some(p=>p.id==='claude')&&"+hub+".providers.some(p=>p.id==='codex')"),"local embedded runner health",20000);
      console.log("PASS embedded desktop runner starts on demand");
    }finally{
      for(const h of [a,b])await h.ev("app.workspace.getLeavesOfType('compressed-agent-workspace').forEach(l=>l.detach())").catch(()=>{});
      await closeRunner();
    }
  });
  await step("Disabling synchronization while busy or with unreachable separate collaboration saves immediately",async()=>{
    const stallSockets=new Set();
    const stall=createHttpServer((_req,res)=>{res.writeHead(200,{"Content-Type":"application/json"});});
    stall.on("connection",sock=>{stallSockets.add(sock);sock.on("close",()=>stallSockets.delete(sock));});
    await new Promise(r=>stall.listen(0,"127.0.0.1",r));
    const stallPort=stall.address().port,deadPort=await port();
    const stallUrl="http://127.0.0.1:"+stallPort+"/vault/slow/";
    const deadCollabUrl="http://127.0.0.1:"+deadPort+"/vault/collab/";
    const page="app.setting.tabContentContainer.querySelector('.compressed-sync-settings[data-section=sync]')";
    const row=name=>"[...("+page+").querySelectorAll('.setting-item')].find(e=>e.querySelector('.setting-item-name')?.textContent==="+JSON.stringify(name)+")";
    const button=name=>"[...("+page+").querySelectorAll('button')].find(e=>e.textContent==="+JSON.stringify(name)+")";
    const openSync=async host=>{
      await host.ev(expression("app.setting.open();await app.setting.openTabById('compressed-obsidian')"));
      const entry="[...app.setting.tabContentContainer.querySelectorAll('.setting-item.mod-navigable')].find(e=>e.querySelector('.setting-item-name')?.textContent==='Synchronization')";
      await wait(()=>host.ev("!!("+entry+")"),"disable-sync settings entry",15000);
      await host.ev("("+entry+").click()");
      await wait(()=>host.ev("!!"+page),"disable-sync settings page",15000);
    };
    const chooseOff=async host=>{
      await host.ev(expression("const select=("+row("Synchronization method")+").querySelector('select');if(!select)throw Error('method selector missing');select.value='off';select.dispatchEvent(new Event('change',{bubbles:true}));"));
    };
    try{
      const busyHost=await launch("disable-busy",false,false,"DisableBusy");
      await settings(busyHost,{url:stallUrl,username:"desktop",syncBackend:"webdav",allowHttp:true,autoSync:true,liveSync:true,collaborationMode:"off"});
      await busyHost.ev(expression("await "+controller+".setCredentials('secret-123456','secret-passphrase-123456','sync')"));
      // Trigger a hung sync directly so controller.busy is true while the HTTP request stalls.
      await busyHost.ev(expression("void "+controller+".sync().catch(()=>{});return true"));
      await wait(()=>busyHost.ev(controller+".busy===true"),"sync enters busy state against stalled server");
      await openSync(busyHost);
      await chooseOff(busyHost);
      await wait(()=>busyHost.ev("("+button("Save")+")?.disabled===false"),"Save stays enabled while sync is busy after selecting off");
      assert.equal(await busyHost.ev("("+page+").innerText.includes('5. Save settings')"),true,"Save heading updates for disabling sync");
      await busyHost.ev("("+button("Save")+").click()");
      await wait(()=>busyHost.ev(controller+".settings.url===''&&!"+controller+".busy&&!"+controller+".error&&!"+controller+".fileSyncError"),"Save cancels stalled sync and clears state",10000);
      const savedBusy=JSON.parse(await readFile(join(busyHost.vault,".obsidian","plugins",pid,"data.json"),"utf8"));
      assert.equal(savedBusy.sync.url,"","url cleared on disk after disabling while busy");
      assert.equal(savedBusy.sync.autoSync,false,"autoSync disabled on disk");
      assert.equal(savedBusy.sync.liveSync,false,"liveSync disabled on disk");
      assert.equal(savedBusy.sync.collaborationMode,"off","collaboration stays off");
      await busyHost.ev("app.setting.close()");

      // Switching from live to manual while initialSyncMode==='join' and initialSyncPending===true
      // must save without running validation or launching initial sync.
      const validUrl="http://127.0.0.1:"+server.address().port+"/vault/disable-collab/";
      await settings(busyHost,{url:validUrl,username:"desktop",syncBackend:"selfhost",allowHttp:true,autoSync:true,liveSync:true,initialSyncMode:"join",collaborationMode:"off"});
      assert.equal(await busyHost.ev(controller+".initialSyncPending"),true,"fixture has initialSyncPending");
      await openSync(busyHost);
      await busyHost.ev(expression("const select=("+row("When to sync")+").querySelector('select');if(!select)throw Error('schedule selector missing');select.value='manual';select.dispatchEvent(new Event('change',{bubbles:true}));"));
      await busyHost.ev("("+button("Save")+").click()");
      await wait(()=>busyHost.ev(controller+".settings.autoSync===false&&"+controller+".settings.liveSync===false&&!"+controller+".busy"),"Save switches live to manual without running initial sync",5000);
      assert.equal(await busyHost.ev(controller+".settings.url"),validUrl,"url preserved when switching to manual");
      assert.equal(await busyHost.ev(controller+".lastCompletedSync"),0,"initial sync did not run");
      assert.equal(await busyHost.ev(controller+".error"),"","no error when switching to manual");
      await busyHost.ev("app.setting.close()");

      // Disabling sync while independent server collaboration points at an unreachable port
      // must save immediately without calling testCollaboration or sync.
      await settings(busyHost,{url:validUrl,username:"desktop",syncBackend:"selfhost",allowHttp:true,autoSync:false,liveSync:false,collaborationMode:"server",collaborationUrl:deadCollabUrl,collaborationUsername:"desktop"});
      await openSync(busyHost);
      await chooseOff(busyHost);
      await wait(()=>busyHost.ev("("+page+").innerText.includes('Independent collaboration remains enabled')"),"copy notes independent collaboration remains enabled");
      await busyHost.ev("("+button("Save")+").click()");
      await wait(()=>busyHost.ev(controller+".settings.url===''&&!"+controller+".busy"),"Save disables sync without testing unreachable separate collab server",5000);
      assert.equal(await busyHost.ev(controller+".error"),"","no validation error when disabling sync with separate collab server");
      const savedCollab=JSON.parse(await readFile(join(busyHost.vault,".obsidian","plugins",pid,"data.json"),"utf8"));
      assert.equal(savedCollab.sync.url,"","url cleared on disk");
      assert.equal(savedCollab.sync.collaborationMode,"server","separate collaboration mode preserved");
      await busyHost.ev("app.setting.close()");
    }finally{
      for(const sock of stallSockets)sock.destroy();
      await new Promise(r=>stall.close(r));
    }
  });
  console.log("PASS "+count+" real-host synchronization checks (desktop and emulated phone).");
}catch(e){console.error(e);for(const host of hosts)console.error(host.logs.join("\n").slice(-20000));process.exitCode=1;}
finally{
  for(const host of hosts){host.ws?.close();try{process.kill(-host.child.pid,"SIGTERM");}catch{}}
  await sleep(500);
  for(const host of hosts)try{process.kill(-host.child.pid,"SIGKILL");}catch{}
  if(server)await new Promise(r=>{server.closeAllConnections();server.close(r)});
  if(process.env.KEEP_OBSIDIAN_TEST_VAULT==="1")console.log("Retained fixture "+root);else await rm(root,{recursive:true,force:true});
}
