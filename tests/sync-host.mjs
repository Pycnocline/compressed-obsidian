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
async function step(name,fn){if(process.env.OFFICIAL_ONLY==="1"&&!name.startsWith("Official community")||process.env.LIVE_ONLY==="1"&&!name.startsWith("Automatic near-real-time")||process.env.COLLAB_ONLY==="1"&&!name.startsWith("Rich-text")||process.env.PEER_ONLY==="1"&&!name.startsWith("Direct WebRTC"))return;await fn();console.log("PASS "+name);count++;}
async function launch(name,mobile,initial=true){
  const vault=join(root,name,"vault"),config=join(root,name,"config"),dir=join(vault,".obsidian","plugins",pid),debug=await port();
  await mkdir(dir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["main.js","manifest.json","styles.css"])await copyFile(resolve("dist",file),join(dir,file));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([pid]));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({alwaysUpdateLinks:true,livePreview:true}));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  // The two clients have completely separate vaults, caches, credentials,
  // plugin state and Electron renderer processes.
  if(initial)await writeFile(join(vault,"Start.md"),"Initial shared note\n");
  const child=spawn("xvfb-run",["-a","-s","-screen 0 1600x1200x24",executable,"--no-sandbox","--disable-gpu","--remote-debugging-port="+debug],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  const host={child,vault,logs:[]};hosts.push(host);
  for(const stream of [child.stdout,child.stderr])stream.on("data",d=>{host.logs.push(String(d));if(host.logs.length>20)host.logs.shift();});
  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+debug+"/json/list")).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),name+" startup");
  const ws=new WebSocket(target.webSocketDebuggerUrl);host.ws=ws;
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let serial=0;const pending=new Map();
  ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.method==="Runtime.exceptionThrown"||m.method==="Runtime.consoleAPICalled"&&["error","warning"].includes(m.params?.type)){host.logs.push(JSON.stringify(m.params).slice(0,5000));if(host.logs.length>40)host.logs.shift();}const task=pending.get(m.id);if(!task)return;pending.delete(m.id);clearTimeout(task.timer);m.error?task.reject(Error(JSON.stringify(m.error))):task.resolve(m.result);};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},30000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
  await send("Runtime.enable");host.send=send;const ev=host.ev=async expression=>{const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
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
  server=createSyncServer({root:join(root,"remote"),enableGc:true,turn:process.env.TURN_TEST_URL?{urls:[process.env.TURN_TEST_URL],secret:process.env.TURN_TEST_SECRET}:undefined,accounts:[{username:"desktop",password:"desktop-fixture",vaults:["shared","peer-fixture","replicated-fixture"],gc:true},{username:"phone",password:"phone-fixture",vaults:["shared","peer-fixture","replicated-fixture"]},{username:"backup",password:"backup-fixture",vaults:["archive"]}]});
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const url="http://127.0.0.1:"+server.address().port+"/vault/shared/",phrase="synthetic shared sync passphrase";
  const a=await launch("desktop",false),b=await launch("phone",true);
  for(const [host,username] of [[a,"desktop"],[b,"phone"]]){
    await wait(()=>host.ev("!!"+controller),username+" sync controller");
    await settings(host,{url,username,allowHttp:true,autoSync:false,autoBackup:false});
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
    await sleep(2500);
    const before=await b.ev("({full:window.__full,delta:window.__delta})");
    await sleep(5000);
    const after=await b.ev("({full:window.__full,delta:window.__delta})");
    assert.deepEqual(after,before,"idle polling must not enumerate vault");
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
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-note-content")';
    const session=controller+".collaborationFor('Start.md')";
    const edit=(host,code)=>host.ev(expression("const el="+rich+",editor=el.__lexicalEditor;if(!editor)throw Error('Lexical root missing');editor.update(()=>{const root=editor.getEditorState()._nodeMap.get('root'),node=root.getFirstChild().getFirstChild();"+code+"},{discrete:true})"));
    for(const [host,name] of [[a,"Desktop author"],[b,"Phone author"]]){
      await settings(host,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:name});
      await host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>host.ev(native+"?.file?.path==='Start.md'&&!!("+rich+")"),"rich editors mounted");
      await wait(()=>host.ev(session+"?.status==='online'&&("+rich+")?.isContentEditable"),"rich collaboration online",12000).catch(async e=>{console.log("Collaboration startup diagnostic",await host.ev("JSON.stringify({session:"+session+"?{status:"+session+".status,error:"+session+".error,initialized:"+session+".initialized,started:"+session+".started}:null,rich:!!("+rich+"),editable:("+rich+")?.isContentEditable,notice:[...document.querySelectorAll('.notice')].map(x=>x.textContent),state:document.querySelector('.compressed-collab-status')?.textContent})"));throw e;});
      if(host===a){
        assert.equal(await a.ev(session+".members.length"),1);
        await edit(a,"node.spliceText(node.getTextContentSize(),0,' SOLO',true)");
        await wait(()=>a.ev(session+".confirmed"),"solo CRDT batched update acknowledged");
        assert.equal(await disk(b,file),base,"ordinary file sync is suspended during collaboration");
      }
    }
    for(const host of [a,b])await wait(()=>host.ev(session+"?.members.length===2"),"two visible collaborators");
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
    await wait(()=>a.ev(session+"?.status==='online'"),"automatic reopening of a known collaboration revision");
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
    assert(!await a.ev(controller+".paused.has('Start.md')"),"no new persistent protection for a rejected join");
    await close(a,file);await settings(a,{collaborationMode:"off"});
  });
  await step("Rich-text decorator CRDT merges code, same-cell text and concurrent row/column operations",async()=>{
    const file="Decorators.md",base="Decorator document\\n\\n| alpha center omega | second |\\n| --- | --- |\\n| third | fourth |\\n\\n\`\`\`js\\nalpha center omega\\n\`\`\`\\n".replaceAll("\\n","\n");
    await a.ev(expression("await app.vault.create("+JSON.stringify(file)+","+JSON.stringify(base)+")"));
    assertClean(await sync(a));assertClean(await sync(b));
    const rich='document.querySelector(".workspace-leaf.mod-active .compressed-note-content")';
    const session=controller+".collaborationFor("+JSON.stringify(file)+")";
    for(const [host,name] of [[a,"Desktop decorator"],[b,"Phone decorator"]]){
      await settings(host,{syncBackend:"selfhost",collaborationMode:"sync",collaborationName:name});
      await host.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath("+JSON.stringify(file)+"),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:true});"));
      await wait(()=>host.ev("!!("+rich+")"),"decorator editor mounted");
      await wait(()=>host.ev(session+"?.status==='online'&&("+rich+")?.isContentEditable&&!!document.querySelector('.compressed-code-body')&&!!document.querySelector('table')"),"decorator collaboration online",20000).catch(async e=>{console.log("decorator startup",await host.ev("JSON.stringify({status:"+session+"?.status,error:"+session+"?.error,notice:[...document.querySelectorAll('.notice')].map(n=>n.textContent)})"));throw e;});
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
    const geometry=await wait(()=>a.ev(`(()=>{const t=document.querySelector(".workspace-leaf.mod-active .compressed-toolbar"),h=[...document.querySelectorAll(".cw-pane-heading")].find(e=>e.getClientRects().length);if(!t||!h)return false;const l=h.getBoundingClientRect(),r=t.getBoundingClientRect(),row=t.closest(".view-header")||t.parentElement;return {left:l.toJSON(),right:r.toJSON(),rightRow:row.getBoundingClientRect().toJSON(),font:getComputedStyle(h.querySelector("strong")).fontSize};})()`),"workspace and editor visible");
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
  console.log("PASS "+count+" real-host synchronization checks (desktop and emulated phone).");
}catch(e){console.error(e);for(const host of hosts)console.error(host.logs.join("\n").slice(-20000));process.exitCode=1;}
finally{
  for(const host of hosts){host.ws?.close();try{process.kill(-host.child.pid,"SIGTERM");}catch{}}
  await sleep(500);
  for(const host of hosts)try{process.kill(-host.child.pid,"SIGKILL");}catch{}
  if(server)await new Promise(r=>{server.closeAllConnections();server.close(r)});
  if(process.env.KEEP_OBSIDIAN_TEST_VAULT==="1")console.log("Retained fixture "+root);else await rm(root,{recursive:true,force:true});
}
