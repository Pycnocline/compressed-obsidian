import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp,mkdir,writeFile,copyFile,readFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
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
async function step(name,fn){await fn();console.log("PASS "+name);count++;}
async function launch(name,mobile){
  const vault=join(root,name,"vault"),config=join(root,name,"config"),dir=join(vault,".obsidian","plugins",pid),debug=await port();
  await mkdir(dir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["main.js","manifest.json","styles.css"])await copyFile(resolve("dist",file),join(dir,file));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([pid]));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({alwaysUpdateLinks:true,livePreview:true}));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  // The two clients have completely separate vaults, caches, credentials,
  // plugin state and Electron renderer processes.
  await writeFile(join(vault,"Start.md"),"Initial shared note\n");
  const child=spawn("xvfb-run",["-a","-s","-screen 0 1600x1200x24",executable,"--no-sandbox","--disable-gpu","--remote-debugging-port="+debug],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  const host={child,vault,logs:[]};hosts.push(host);
  for(const stream of [child.stdout,child.stderr])stream.on("data",d=>{host.logs.push(String(d));if(host.logs.length>20)host.logs.shift();});
  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+debug+"/json/list")).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),name+" startup");
  const ws=new WebSocket(target.webSocketDebuggerUrl);host.ws=ws;
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let serial=0;const pending=new Map();
  ws.onmessage=({data})=>{const m=JSON.parse(data),task=pending.get(m.id);if(!task)return;pending.delete(m.id);clearTimeout(task.timer);m.error?task.reject(Error(JSON.stringify(m.error))):task.resolve(m.result);};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},30000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
  const ev=host.ev=async expression=>{const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
  await wait(()=>ev("typeof app!=='undefined'&&app.workspace.layoutReady"),name+" ready");
  assert.equal(await ev("app.vault.adapter.getBasePath()"),vault);
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev("!!"+appPlugin),name+" plugin loaded");
  if(mobile){await ev("app.emulateMobile(true)");await send("Emulation.setDeviceMetricsOverride",{width:402,height:874,screenWidth:402,screenHeight:874,deviceScaleFactor:1,mobile:true});await send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});await wait(()=>ev('app.isMobile||document.body.classList.contains("is-mobile")'),name+" mobile");}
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
  server=createSyncServer({root:join(root,"remote"),accounts:[{username:"desktop",password:"desktop-fixture",vaults:["shared"]},{username:"phone",password:"phone-fixture",vaults:["shared"]}]});
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const url="http://127.0.0.1:"+server.address().port+"/vault/shared/",phrase="synthetic shared sync passphrase";
  const a=await launch("desktop",false),b=await launch("phone",true);
  for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
    await wait(()=>host.ev("!!"+controller),username+" sync controller");
    await settings(host,{url,username,allowHttp:true,autoSync:false,autoBackup:false});
    await host.ev(controller+'.setCredentials('+JSON.stringify(username+"-fixture")+','+JSON.stringify(phrase)+')');
    await close(host,"Start.md");
  }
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
    await b.ev(expression("await app.workspace.getLeaf(false).openFile(app.vault.getFileByPath('Legacy.md'),{state:{mode:'source',source:false}})"));
    await a.ev(expression("await app.fileManager.renameFile(app.vault.getFileByPath('Legacy.md'),'Renamed.md')"));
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
    await a.ev(expression("await app.plugins.plugins["+JSON.stringify(fixture)+"].saveData({value:2})"));
    assertClean(await sync(a));assertClean(await sync(b));
    assert.equal(await b.ev("app.plugins.plugins["+JSON.stringify(fixture)+"]?.loadedData?.value"),2);
    await a.ev(expression("await app.plugins.disablePluginAndSave("+JSON.stringify(fixture)+");await app.plugins.saveConfig()"));
    assertClean(await sync(a));assertClean(await sync(b));
    assert(await b.ev("!app.plugins.enabledPlugins.has("+JSON.stringify(fixture)+")&&!app.plugins.plugins["+JSON.stringify(fixture)+"]"));
    await settings(a,{profilePlugins:[],profileData:false});await settings(b,{profilePlugins:[],profileData:false});
  });
  await step("Automatic near-real-time transfer and idle remote polling in two real hosts",async()=>{
    for(const host of [a,b]){
      await host.ev(expression("const s="+controller+".source;window.__full=0;window.__delta=0;const all=s.list.bind(s),delta=s.listChanges.bind(s);s.list=(...x)=>{window.__full++;return all(...x)};s.listChanges=(...x)=>{window.__delta++;return delta(...x)}"));
      await settings(host,{autoSync:true,liveSync:true,pollSeconds:2,syncMinutes:60});
    }
    await wait(()=>Promise.all([a.ev("window.__full>0&&!"+controller+".busy"),b.ev("window.__full>0&&!"+controller+".busy")]).then(x=>x.every(Boolean)),"initial scheduled scans",45000);
    await sleep(2500);
    const before=await b.ev("({full:window.__full,delta:window.__delta})");
    await sleep(5000);
    const after=await b.ev("({full:window.__full,delta:window.__delta})");
    assert.deepEqual(after,before,"idle polling must not enumerate vault");
    await modify(a,"Start.md","automatic live change\n");
    await wait(async()=>await disk(b,"Start.md")==="automatic live change\n","automatic propagation",30000);
    assert.equal(await b.ev("window.__full"),before.full);assert(await b.ev("window.__delta")>before.delta);
    await settings(a,{autoSync:false,liveSync:false});await settings(b,{autoSync:false,liveSync:false});
  });
  console.log("PASS "+count+" two-host synchronization checks (desktop and emulated phone).");
}catch(e){console.error(e);for(const host of hosts)console.error(host.logs.join("").slice(-3000));process.exitCode=1;}
finally{
  for(const host of hosts){host.ws?.close();try{process.kill(-host.child.pid,"SIGTERM");}catch{}}
  await sleep(500);
  for(const host of hosts)try{process.kill(-host.child.pid,"SIGKILL");}catch{}
  if(server)await new Promise(r=>{server.closeAllConnections();server.close(r)});
  if(process.env.KEEP_OBSIDIAN_TEST_VAULT==="1")console.log("Retained fixture "+root);else await rm(root,{recursive:true,force:true});
}
