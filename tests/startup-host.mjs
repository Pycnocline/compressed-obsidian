import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp,mkdir,writeFile,copyFile,readFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE for the isolated Linux host");
const root=await mkdtemp(join(tmpdir(),"compressed-startup-")),hosts=[];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,timeout=30000)=>{
  const end=Date.now()+timeout;let last;
  while(Date.now()<end){try{last=await fn();if(last)return last;}catch(e){last=String(e);}await sleep(120);}
  throw Error(label+" timed out: "+JSON.stringify(last));
};
const port=async()=>{const s=createServer();await new Promise(r=>s.listen(0,"127.0.0.1",r));const n=s.address().port;await new Promise(r=>s.close(r));return n;};
const pid="compressed-obsidian";
const appPlugin='app.plugins.plugins["compressed-obsidian"]',store=appPlugin+".workspaceController.store";
async function launch(name,mobile,initial=true,vaultName="vault"){
  const vault=join(root,name,vaultName),config=join(root,name,"config"),dir=join(vault,".obsidian","plugins",pid);let debug=await port();
  await mkdir(dir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["manifest.json","styles.css"])await copyFile(resolve("dist",file),join(dir,file));
  const bundle=await readFile(process.env.CW_BENCH_BUNDLE||resolve("dist/main.js"),"utf8");
  // Measure a cold activation separately from the host application's startup.
  const begin="globalThis.__cwEvalStart=performance.now();\n";
  const end="\n;globalThis.__cwEvalEnd=performance.now();const cwPlugin=module.exports.default;const cwLoad=cwPlugin.prototype.onload;cwPlugin.prototype.onload=async function(){globalThis.__cwOnloadStart=performance.now();try{return await cwLoad.call(this)}finally{globalThis.__cwOnloadEnd=performance.now()}};\n";
  await writeFile(join(dir,"main.js"),begin+bundle+end);
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([]));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({alwaysUpdateLinks:true,livePreview:true}));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  // Isolated vault, with all other community plugins disabled.
  if(initial)await writeFile(join(vault,"Start.md"),"Initial shared note\n");
  for(let i=0;i<Number(process.env.CW_BENCH_NOTES||0);i++)await writeFile(join(vault,"Note-"+i+".md"),"---\ntags: [fixture]\n---\n\n# Note "+i+"\n\n[[Start]]\n");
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

  if(mobile){
    await sleep(1500);
    await ev("app.emulateMobile(true)");
  await sleep(500);
    await wait(()=>ev("typeof app!=='undefined'&&app.isMobile&&app.workspace.layoutReady",5000),name+" mobile layout ready",45000);
    await host.send("Emulation.setDeviceMetricsOverride",{width:402,height:874,screenWidth:402,screenHeight:874,deviceScaleFactor:1,mobile:true});
    await host.send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});
  }

  return host;
}
const expression=(body)=>"(async()=>{"+body+"})()";
const close=(host,path)=>host.ev("app.workspace.iterateAllLeaves(l=>{if(l.getViewState()?.state?.file==="+JSON.stringify(path)+")l.detach()})");

try{
  const h=await launch("benchmark",process.env.CW_BENCH_MOBILE==="1");
  if(process.env.CW_BENCH_EDITOR==="1"){
    await h.ev(expression("const leaf=app.workspace.getLeaf(false);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(leaf,{focus:false})"));
    await wait(()=>h.ev("!!document.querySelector('.cm-editor')"),"native editor");
  }else await close(h,"Start.md");
  await wait(()=>h.ev("app.vault.getMarkdownFiles().every(f=>!!app.metadataCache.getFileCache(f))"),"native metadata settled");
  await sleep(500);
  if(process.env.CW_BENCH_THROTTLE)await h.send("Emulation.setCPUThrottlingRate",{rate:Number(process.env.CW_BENCH_THROTTLE)});
  if(process.env.CW_BENCH_PROFILE==="1"){await h.send("Profiler.enable");await h.send("Profiler.setSamplingInterval",{interval:500});await h.send("Profiler.start");}
  const result=await h.ev(expression("window.__cwBenchStart=performance.now();const p=app.plugins;await p.enablePlugin('compressed-obsidian');const end=performance.now();return {enableMs:end-window.__cwBenchStart,evalMs:window.__cwEvalEnd-window.__cwEvalStart,onloadMs:window.__cwOnloadEnd-window.__cwOnloadStart,preEvalMs:window.__cwEvalStart-window.__cwBenchStart,evalToOnloadMs:window.__cwOnloadStart-window.__cwEvalEnd}"));
  console.log("ENABLE",JSON.stringify(result));
  await wait(()=>h.ev("!!"+appPlugin+"?.workspaceController?.store.initialized"),"index initialized");
  const state=await h.ev("JSON.stringify({indexMs:performance.now()-window.__cwBenchStart,resources:"+store+".resources.size,references:"+store+".referencesReady,editor:!!document.querySelector('.compressed-note-content'),guard:document.body.classList.contains('cw-title-initializing')})");console.log("INDEX",state);
  if(process.env.CW_BENCH_EDITOR==="1")await wait(()=>h.ev("!!document.querySelector('.compressed-note-content')&&!!document.querySelector('.compressed-editor-active')"),"rich ready");
  await wait(()=>h.ev("!document.body.classList.contains('cw-title-initializing')&&!!document.querySelector('.cw-workspace')"),"workspace ready");
  console.log("READY",await h.ev("JSON.stringify({ms:performance.now()-window.__cwBenchStart,editor:!!document.querySelector('.compressed-note-content'),resources:"+store+".resources.size})"));
  if(process.env.CW_BENCH_VERIFY==="1"){
    assert.equal(await h.ev(store+".resources.size"),1+Number(process.env.CW_BENCH_NOTES||0));
    await wait(()=>h.ev(store+".referencesReady"),"reference index ready");
    const source="*   Item\n\n```js\nconst a={x:1,y:2}\n```\n";
    await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,format:{...p.editorSettings.format,embeddedLanguageFormatting:'auto'}});const f=await app.vault.create('Format.md',"+JSON.stringify(source)+");const l=app.workspace.getLeaf(false);await l.openFile(f,{state:{mode:'source',source:false}});app.workspace.setActiveLeaf(l,{focus:false})"));
    await wait(()=>h.ev("!!document.querySelector('.compressed-editor-active')"),"format editor");
    await h.ev("app.commands.executeCommandById('compressed-obsidian:format-markdown')");
    await wait(()=>h.ev("app.workspace.activeLeaf.view.editor.getValue().includes('const a = { x: 1, y: 2 };') && app.workspace.activeLeaf.view.editor.getValue().includes('- Item')"),"packed Prettier output");
    console.log("PASS packed Markdown and embedded JS formatting");
    await h.ev(expression("const p="+appPlugin+";await p.updateSettings({...p.editorSettings,documentViewsEnabled:true,officePreviewMode:'basic'});await app.vault.create('Fixture.rtf',"+JSON.stringify("{\\rtf1\\ansi RTF original}")+");const l=app.workspace.getLeaf(false);await l.setViewState({type:'compressed-document',state:{file:'Fixture.rtf'},active:true});app.workspace.setActiveLeaf(l,{focus:false})"));
    await wait(()=>h.ev("document.querySelector('.workspace-leaf.mod-active .cdv-frame')?.srcdoc.includes('RTF original')"),"packed RTF preview");
    console.log("PASS packed RTF preview");
  }
  if(process.env.CW_BENCH_PROFILE==="1"){const {profile}=await h.send("Profiler.stop");await writeFile(process.env.CW_BENCH_PROFILE_PATH||"/tmp/cw-startup.cpuprofile",JSON.stringify(profile));}
}catch(e){console.error(e);for(const h of hosts)console.error(h.logs.join("\n").slice(-12000));process.exitCode=1;}
finally{for(const h of hosts){h.ws?.close();try{process.kill(-h.child.pid,"SIGTERM");}catch{}}await sleep(300);for(const h of hosts)try{process.kill(-h.child.pid,"SIGKILL");}catch{};await rm(root,{recursive:true,force:true});}
