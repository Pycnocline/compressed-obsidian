import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {mkdtemp,mkdir,writeFile,copyFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";

const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE on a Linux test host");
const root=await mkdtemp(join(tmpdir(),"cw-export-ui-")),vault=join(root,"vault"),config=join(root,"config"),id="compressed-obsidian",pluginDir=join(vault,".obsidian","plugins",id);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,timeout=25000){
  const until=Date.now()+timeout;let last;
  while(Date.now()<until){try{last=await fn();if(last)return last;}catch(e){last=e.message;}await sleep(80);}
  throw Error("Timed out: "+label+"; "+JSON.stringify(last));
}
const listener=createServer();await new Promise(r=>listener.listen(0,"127.0.0.1",r));const port=listener.address().port;await new Promise(r=>listener.close(r));
let child,socket,logs="";
try{
  await mkdir(pluginDir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["manifest.json","styles.css"])await copyFile(resolve("dist",file),join(pluginDir,file));
  await copyFile(resolve("dist/main.js"),join(pluginDir,"main.js"));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([id]));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({livePreview:true,showInlineTitle:true,showViewHeader:true}));
  await writeFile(join(vault,"Start.md"),"Start\n");
  await writeFile(join(vault,"fixture.png"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC","base64"));
  const flags=["--disable-gpu","--remote-debugging-port="+port];if(process.getuid?.()===0||process.env.CI)flags.push("--no-sandbox");
  child=spawn(process.env.DISPLAY?executable:"xvfb-run",process.env.DISPLAY?flags:["-a","-s","-screen 0 1600x1200x24",executable,...flags],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  for(const s of [child.stdout,child.stderr])s.on("data",d=>logs=(logs+d).slice(-12000));
  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),"Obsidian startup",40000);
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let seq=0;const pending=new Map();
  socket.onmessage=({data})=>{const m=JSON.parse(data),p=pending.get(m.id);if(m.method==="Runtime.exceptionThrown"||m.method==="Runtime.consoleAPICalled"&&["warn","warning","error"].includes(m.params.type))logs=(logs+JSON.stringify(m.params)).slice(-12000);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},30000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
  const ev=async expression=>{const response=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(response.exceptionDetails)throw Error(response.exceptionDetails.exception?.description||response.exceptionDetails.text);return response.result.value;};
  await send("Runtime.enable");
  await wait(()=>ev("typeof app!=='undefined'&&app.workspace?.layoutReady"),"layout ready");
  assert.equal(await ev("app.vault.adapter.getBasePath()"),vault);
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev('!!app.plugins.plugins["compressed-obsidian"]?.workspaceController?.store.initialized'),"workspace store");

  const plugin='app.plugins.plugins["compressed-obsidian"]',path=await ev(`(async()=>{const s=${plugin}.workspaceController.store;await s.ready;const file=await s.createNote("Export fixture","all","# Heading\\n\\nBody marker");await s.flush();return file.path;})()`);
  const openNote=async()=>{
    await ev(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(path)}),{state:{mode:"source",source:false}})`);
    await wait(()=>ev('app.workspace.getActiveFile()?.path==='+JSON.stringify(path)+'&&!!document.querySelector(".workspace-leaf.mod-active .compressed-note-content")'),"active rich note");
  };
  const command=()=>ev('app.commands.executeCommandById("compressed-obsidian:export-note")');
  const panel=()=>ev('!!document.querySelector(".cw-export-panel select")');
  const geometry=()=>ev(`(()=>{const e=document.querySelector(".cw-export-panel");return e&&{modal:!!e.closest(".modal-container"),drawer:!!e.closest(".workspace-drawer.mod-right"),left:!!e.closest(".workspace-drawer.mod-left"),title:e.querySelector(".cw-export-name")?.textContent,options:[...e.querySelectorAll("select option")].map(x=>x.value),count:document.querySelectorAll(".cw-export-panel").length,actions:app.workspace.getLeavesOfType("compressed-action-drawer").length};})()`);
  const closePanel=async mobile=>{
    if(mobile)await ev('document.querySelector(".cw-export-panel .cw-action-back").click()');
    else await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    await wait(()=>ev('!document.querySelector(".cw-export-panel")'),"closed export panel");
    assert.equal(await ev('app.workspace.getLeavesOfType("compressed-action-drawer").length'),0,"no leaked action leaves");
  };
  const menuEntry=async()=>{
    await sleep(200);
    const id=await ev(`${plugin}.workspaceController.store.resourceFor(app.vault.getFileByPath(${JSON.stringify(path)})).id`);
    await ev(`(async()=>{const c=${plugin}.workspaceController;c.store.setView("all",{filter:"Export fixture",mode:"list",kind:"note",scroll:0});await c.openScope("all");})()`);
    if(await ev("app.isMobile"))await ev("app.workspace.leftSplit.expand()");
    const selector='[data-resource-id="'+id+'"]';
    await wait(()=>ev('!!document.querySelector('+JSON.stringify(selector)+')'),"workspace resource row");
    await sleep(250);
    await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();e.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:r.x+10,clientY:r.y+10,button:2}));})()`);
    const entry='[...document.querySelectorAll(".menu-item")].find(e=>e.textContent.trim()==="Export and share"&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0)';
    await wait(()=>ev('!!('+entry+')'),"workspace export menu");
    await sleep(250);
    await ev('('+entry+').click()');
    await sleep(250);
  };
  await send("Page.bringToFront");
  const hasSecretStorage=await ev("!!app.secretStorage?.setSecret");
  console.log("Host Secret Storage available:",hasSecretStorage);
  if(process.env.CW_EXPECT_LEGACY==="1")assert.equal(hasSecretStorage,false,"must actually run a legacy host");
  await ev('(async()=>{app.setting.open();await app.setting.openTabById("compressed-obsidian")})()');
  const row=name=>'[...app.setting.tabContentContainer.querySelectorAll(".setting-item")].find(e=>e.querySelector(".setting-item-name")?.textContent.trim()==='+JSON.stringify(name)+')';
  await wait(()=>ev('!!('+row("Agent collaboration")+')'),"agent settings");
  await ev('(()=>{const e='+row("Agent collaboration")+';(e.querySelector("button")||e).click()})()');
  await wait(()=>ev('!!('+row("Model API key")+')'),"model key settings");
  if(!hasSecretStorage){
    await ev('(()=>{const e='+row("Model API key")+';e.querySelector("input").value="fixture-not-a-real-api-key";e.querySelector("button").click()})()');
    await wait(()=>ev('[...document.querySelectorAll(".notice")].some(x=>x.textContent.includes("1.11.4"))'),"legacy secret storage warning");
    assert(!await ev('JSON.stringify('+plugin+'.editorSettings).includes("fixture-not-a-real-api-key")'),"never persist a plaintext secret");
  }
  await wait(()=>ev('!app.setting.pageStack?.length||!app.setting.activeTab?.containerEl?.isConnected'),"agent subpage settled");
  await ev('app.setting.close()');
  await wait(()=>ev('!app.setting.containerEl.isConnected&&!app.setting.activeTab'),"settings closed");
  assert(!logs.includes("TypeError: t is not a function"),"native settings render cleanup must be callable");
  const savedSettings=await ev(`(async()=>{const p=${plugin},prev=structuredClone(p.editorSettings);await p.updateSettings({...p.editorSettings,spellcheck:false,readableLineLength:false,agentEnabled:true,agent:{...p.editorSettings.agent,location:"remote",endpoint:"https://agent.example.org/",namespace:"keep-agent-ns"}});app.setting.open();await app.setting.openTabById("compressed-obsidian");return prev;})()`);
  try{
    await wait(()=>ev('!!('+row("Editor")+')'),"editor settings");
    await ev('(()=>{const e='+row("Editor")+';(e.querySelector("button")||e).click()})()');
    await wait(()=>ev('!!('+row("Reset editor settings")+')'),"reset editor settings row");
    await ev('(()=>{const e='+row("Reset editor settings")+';e.querySelector("button").click()})()');
    await wait(()=>ev(plugin+'.editorSettings.spellcheck===true&&'+plugin+'.editorSettings.readableLineLength===true'),"editor defaults restored");
    assert.deepEqual(await ev('({enabled:'+plugin+'.editorSettings.agentEnabled,agent:'+plugin+'.editorSettings.agent})'),{enabled:true,agent:{...savedSettings.agent,location:"remote",endpoint:"https://agent.example.org/",namespace:"keep-agent-ns"}});
  }finally{
    await ev(`(async()=>{await ${plugin}.updateSettings(${JSON.stringify(savedSettings)});app.setting.close();})()`);
  }
  console.log("PASS settings capability handling");
  await openNote();
  const history=await ev(`(()=>{const p=${plugin};const e=[...p.editors].find(e=>e.owner?.file?.path===${JSON.stringify(path)});if(!e)return {error:"no rich editor"};document.activeElement?.blur();const before=e.cm.state.doc.toString();const original=e.cm.dispatch;let annotation;const type=e.cm.state.update({}).constructor.addToHistory; e.cm.dispatch=(...args)=>{const tr=e.cm.state.update(...args);annotation=tr.annotation(type);return original.apply(e.cm,args);};try{const changed=e.applySyncedEdit(before,before+"\\n");return {changed,annotation};}finally{e.cm.dispatch=original;}})()`);
  assert.deepEqual(history,{changed:true,annotation:false});
  console.log("PASS host CodeMirror transaction annotation identity");
  console.log("Native PDF commands",await ev('Object.values(app.commands.commands).filter(c=>/export.*pdf/i.test(c.id+" "+c.name)).map(c=>({id:c.id,name:c.name}))'));
  await command();await wait(panel,"desktop command export");const desktop=await geometry();console.log("desktop",desktop);assert(desktop.modal&&!desktop.drawer&&desktop.count===1);
  await closePanel(false);
  await menuEntry();await wait(panel,"desktop workspace export");assert.deepEqual(await geometry(),desktop);await closePanel(false);
  const recovery=await ev(`(async()=>{const p=${plugin},store=p.workspaceController.store;const f=await app.vault.create("Recovery test.md","preserved bytes");await p.syncController.source.preserveRemoved(f);await store.flush();return {original:!!app.vault.getFileByPath("Recovery test.md"),bytes:await app.vault.adapter.read(f.path),hidden:f.path.startsWith(".compressed-workspace-recovery/sync/"),blocked:store.storageBlocked,available:store.resourceAt("Recovery test.md")?.available,visible:store.all.some(r=>r.path===f.path)};})()`);
  assert.deepEqual(recovery,{original:false,bytes:"preserved bytes",hidden:true,blocked:false,available:false,visible:false},"recoverable sync removal does not damage workspace index");
  console.log("PASS recoverable sync removal");
  await ev(`(async()=>{for(let i=0;i<50;i++)await app.vault.create("Scroll fixture "+String(i).padStart(2,"0")+".md","fixture");})()`);
  await ev("app.emulateMobile(true)");await sleep(700);
  await wait(()=>ev('app.isMobile&&app.workspace.layoutReady&&!!'+plugin),"mobile host");
  const denied=await ev(`(async()=>{try{await ${plugin}.agentWorkspace.transport.connect({location:"local",endpoint:"",apiKey:""});return ""}catch(e){return String(e)}})()`);
  assert(/Desktop CLI|桌面 CLI/.test(denied)&&/mobile|platform|移动端|平台/i.test(denied),denied);
  for(const [width,height] of [[402,874],[834,1194],[360,800]].filter(([w])=>!process.env.CW_WIDTH||Number(process.env.CW_WIDTH)===w)){
    await send("Emulation.setDeviceMetricsOverride",{width,height,screenWidth:width,screenHeight:height,deviceScaleFactor:1,mobile:true});
    await send("Emulation.setTouchEmulationEnabled",{enabled:true,maxTouchPoints:5});
    await openNote();
    await ev("app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()");
    if(width===402){
      const tapPlus=async()=>{
        const point=await wait(()=>ev('(()=>{const e=document.querySelector(".mobile-navbar-action-new-tab"),r=e?.getBoundingClientRect();if(!r||r.width<10)return false;const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:false;})()'),"visible native plus");
        await send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});await sleep(60);
        await send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      };
      await tapPlus();await wait(()=>ev('app.workspace.getMostRecentLeaf()?.getViewState().type==="empty"&&!!document.querySelector(".workspace-leaf.mod-active .cwd-dashboard")'),"plus opens native dashboard");
      const before=await ev('app.workspace.getLeavesOfType("empty").length');
      await tapPlus();await wait(()=>ev('app.workspace.getLeavesOfType("empty").length==='+String(before+1)+'&&!!document.querySelector(".workspace-leaf.mod-active .cwd-dashboard")'),"plus adds another native tab even on dashboard");
      await ev('for(const l of app.workspace.getLeavesOfType("empty"))l.detach()');
      await openNote();await ev("app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()");
      console.log("PASS native mobile plus from note and empty dashboard");
    }
    await sleep(250);
    await command();await wait(panel,"mobile command export");const expected=await geometry();console.log("mobile",width,expected);assert(expected.drawer&&!expected.left&&!expected.modal&&expected.count===1&&expected.actions===1);
    await closePanel(true);
    await menuEntry();await wait(panel,"mobile workspace export");assert.deepEqual(await geometry(),expected);
    await closePanel(true);
    assert(await ev("!app.workspace.leftSplit.collapsed"),"return to workspace on back");
    await ev(`(async()=>{const c=${plugin}.workspaceController;await c.openScope("all");c.store.setView("all",{mode:"list",filter:"Scroll fixture ",kind:"note",sort:"name",group:"none",scroll:0});app.workspace.leftSplit.expand();})()`);
    await sleep(350);
    console.log("scroll fixture",await ev(`(()=>{const c=${plugin}.workspaceController,s=document.querySelector(".cw-virtual-scroll");return {scope:c.store.scope,entries:c.store.entries("all").length,count:document.querySelector(".cw-count")?.textContent,rect:s?.getBoundingClientRect().toJSON(),collapsed:app.workspace.leftSplit.collapsed,view:c.store.view("all").filter,titles:[...document.querySelectorAll(".cw-resource-title")].slice(0,3).map(e=>e.textContent)};})()`));
    await wait(()=>ev('document.querySelector(".cw-virtual-scroll")?.getBoundingClientRect().width>100&&document.querySelector(".cw-count")?.textContent.startsWith("50 resources")'),"visible scroll fixture list");
    const bottom=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-virtual-scroll");if(!s)return false;s.scrollTop=s.scrollHeight;const t=[...s.querySelectorAll(".cw-resource-title")].find(e=>e.textContent==="Scroll fixture 49");if(!t)return false;const r=t.closest(".cw-resource").getBoundingClientRect(),b=s.getBoundingClientRect(),hit=document.elementFromPoint(r.left+Math.min(20,r.width/2),(r.top+r.bottom)/2);const gap=b.bottom-r.bottom;return gap>=30&&hit?.closest(".cw-resource")===t.closest(".cw-resource")?{gap,padding:getComputedStyle(s).paddingBottom,scrollTop:s.scrollTop}:false;})()`),"last row visible and hittable above drawer selector");
    console.log("PASS mobile workspace scroll end",width,bottom);
    if(width===402){
      const prevBody=await ev(`({hasChrome:document.body.classList.contains("has-native-chrome"),sidebarWeb:document.body.classList.contains("is-sidebar-web-view"),floatingNav:document.body.classList.contains("is-floating-nav"),android:document.body.classList.contains("is-android"),clearance:document.body.style.getPropertyValue("--native-toolbar-clearance"),safeBottom:document.body.style.getPropertyValue("--safe-area-inset-bottom"),agentEnabled:${plugin}.editorSettings.agentEnabled,prevSettings:structuredClone(${plugin}.editorSettings)})`);
      try{
        await ev(`(()=>{document.body.classList.add("has-native-chrome","is-sidebar-web-view","is-floating-nav");document.body.classList.remove("is-android");document.body.style.setProperty("--native-toolbar-clearance","88px");document.body.style.setProperty("--safe-area-inset-bottom","34px");})()`);
        const iosList=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-virtual-scroll");if(!s)return false;s.scrollTop=s.scrollHeight;const t=[...s.querySelectorAll(".cw-resource-title")].find(e=>e.textContent==="Scroll fixture 49");if(!t)return false;const r=t.closest(".cw-resource").getBoundingClientRect(),b=s.getBoundingClientRect(),hit=document.elementFromPoint(r.left+Math.min(20,r.width/2),(r.top+r.bottom)/2);const pad=parseFloat(getComputedStyle(s).paddingBottom),gap=b.bottom-r.bottom;return pad>=104&&gap>=100&&hit?.closest(".cw-resource")===t.closest(".cw-resource")?{pad,gap}:false;})()`),"iOS native-chrome workspace list clearance");
        console.log("PASS iOS native-chrome workspace list",iosList);

        await ev(`document.querySelector('.cw-list-heading button[aria-label="Back to navigation"]')?.click()`);
        const iosNav=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-nav-scroll");if(!s||s.getBoundingClientRect().height<100)return false;s.scrollTop=s.scrollHeight;const rows=[...s.querySelectorAll(".cw-nav-row,.cw-collection-open")].filter(e=>e.getBoundingClientRect().height>0);const last=rows.at(-1);if(!last)return false;const r=last.getBoundingClientRect(),b=s.getBoundingClientRect(),pad=parseFloat(getComputedStyle(s).paddingBottom),gap=b.bottom-r.bottom;return pad>=104&&gap>=100?{pad,gap}:false;})()`),"iOS native-chrome workspace nav clearance");
        console.log("PASS iOS native-chrome workspace nav",iosNav);

        await ev(`${plugin}.workspaceController.store.openSearch("Scroll fixture","title")`);
        const iosSearch=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-global-search-results");if(!s||s.getBoundingClientRect().height<100)return false;const hits=[...s.querySelectorAll(".cw-search-hit,.cw-search-more")].filter(e=>e.getBoundingClientRect().height>0);if(!hits.length)return false;s.scrollTop=s.scrollHeight;const last=hits.at(-1),r=last.getBoundingClientRect(),b=s.getBoundingClientRect(),pad=parseFloat(getComputedStyle(s).paddingBottom),gap=b.bottom-r.bottom;return pad>=104&&gap>=100?{pad,gap,hits:hits.length}:false;})()`),"iOS native-chrome search clearance");
        await ev('for(const l of app.workspace.getLeavesOfType("compressed-search"))l.detach()');
        console.log("PASS iOS native-chrome search",iosSearch);

        await openNote();
        await ev("app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()");
        await command();await wait(panel,"iOS native-chrome export drawer");
        const iosAction=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-export-panel .cw-action-content");if(!s||s.getBoundingClientRect().height<100)return false;s.scrollTop=s.scrollHeight;const btns=[...s.querySelectorAll(".cw-action-buttons button,button")].filter(e=>e.getBoundingClientRect().height>0);const last=btns.at(-1);if(!last)return false;const r=last.getBoundingClientRect(),b=s.getBoundingClientRect(),pad=parseFloat(getComputedStyle(s).paddingBottom),gap=b.bottom-r.bottom;return pad>=104&&gap>=100?{pad,gap}:false;})()`),"iOS native-chrome export action drawer clearance");
        await closePanel(true);
        console.log("PASS iOS native-chrome export drawer",iosAction);

        await ev('app.commands.executeCommandById("compressed-obsidian:toggle-gemini")');
        const iosGemini=await wait(()=>ev(`(()=>{const card=document.querySelector(".cw-gemini-mobile-card"),stage=card?.closest(".cw-gemini-stage");if(!card||!stage)return false;const cs=getComputedStyle(stage),pad=parseFloat(cs.paddingBottom);return cs.overflowY==="auto"&&pad>=104?{overflowY:cs.overflowY,pad}:false;})()`),"iOS native-chrome Gemini mobile companion clearance");
        await ev('for(const l of app.workspace.getLeavesOfType("compressed-gemini-web"))l.detach()');
        console.log("PASS iOS native-chrome Gemini companion",iosGemini);

        await ev(`(async()=>{const p=${plugin};await p.updateSettings({...p.editorSettings,agentEnabled:true});await app.commands.executeCommandById("compressed-obsidian:open-agent-workspace");})()`);
        const iosAgent=await wait(()=>ev(`(()=>{const f=document.querySelector(".cw-agent-footer");if(!f||f.getBoundingClientRect().height<20)return false;const pad=parseFloat(getComputedStyle(f).paddingBottom);return pad>=104?{pad}:false;})()`),"iOS native-chrome agent footer clearance");
        await ev('for(const l of app.workspace.getLeavesOfType("compressed-agent-workspace"))l.detach()');
        await ev(`(async()=>{const p=${plugin};await p.updateSettings({...p.editorSettings,agentEnabled:${JSON.stringify(prevBody.agentEnabled)}});})()`);
        console.log("PASS iOS native-chrome agent footer",iosAgent);

        await ev('app.workspace.getLeaf("tab").setViewState({type:"empty",active:true})');
        const iosDash=await wait(()=>ev(`(()=>{const d=document.querySelector(".workspace-leaf.mod-active .cwd-dashboard");if(!d)return false;const cs=getComputedStyle(d),pad=parseFloat(cs.paddingBottom),mb=parseFloat(cs.marginBottom);return pad>=104&&mb===0?{pad,mb}:false;})()`),"iOS native-chrome dashboard clearance");
        await ev('for(const l of app.workspace.getLeavesOfType("empty"))l.detach()');
        console.log("PASS iOS native-chrome dashboard",iosDash);

        await ev(`(()=>{document.body.classList.add("has-native-chrome","is-sidebar-web-view","is-android");document.body.classList.remove("is-floating-nav");document.body.style.removeProperty("--native-toolbar-clearance");document.body.style.setProperty("--safe-area-inset-bottom","24px");app.workspace.leftSplit?.containerEl?.classList.add("has-native-bottom-bar");})()`);
        await ev(`(async()=>{const c=${plugin}.workspaceController;await c.openScope("all");c.store.setView("all",{mode:"list",filter:"Scroll fixture ",kind:"note",sort:"name",group:"none",scroll:0});app.workspace.leftSplit.expand();})()`);
        const androidList=await wait(()=>ev(`(()=>{const s=document.querySelector(".cw-virtual-scroll");if(!s||s.getBoundingClientRect().width<100)return false;s.scrollTop=s.scrollHeight;const t=[...s.querySelectorAll(".cw-resource-title")].find(e=>e.textContent==="Scroll fixture 49");if(!t)return false;const r=t.closest(".cw-resource").getBoundingClientRect(),b=s.getBoundingClientRect(),hit=document.elementFromPoint(r.left+Math.min(20,r.width/2),(r.top+r.bottom)/2);const pad=parseFloat(getComputedStyle(s).paddingBottom),gap=b.bottom-r.bottom;return pad>=110&&gap>=108&&hit?.closest(".cw-resource")===t.closest(".cw-resource")?{pad,gap}:false;})()`),"Android native-chrome workspace list clearance");
        console.log("PASS Android native-chrome workspace list",androidList);
      }finally{
        await ev(`(async()=>{
          for(const t of ["compressed-search","compressed-gemini-web","compressed-agent-workspace","compressed-action-drawer","empty"]){
            for(const l of app.workspace.getLeavesOfType(t))l.detach();
          }
          const prev=${JSON.stringify(prevBody)};
          document.body.classList.toggle("has-native-chrome",prev.hasChrome);
          document.body.classList.toggle("is-sidebar-web-view",prev.sidebarWeb);
          document.body.classList.toggle("is-floating-nav",prev.floatingNav);
          document.body.classList.toggle("is-android",prev.android);
          app.workspace.leftSplit?.containerEl?.classList.remove("has-native-bottom-bar");
          if(prev.clearance)document.body.style.setProperty("--native-toolbar-clearance",prev.clearance);
          else document.body.style.removeProperty("--native-toolbar-clearance");
          if(prev.safeBottom)document.body.style.setProperty("--safe-area-inset-bottom",prev.safeBottom);
          else document.body.style.removeProperty("--safe-area-inset-bottom");
          const p=${plugin};
          if(p.editorSettings.agentEnabled!==prev.agentEnabled)await p.updateSettings({...p.editorSettings,agentEnabled:prev.agentEnabled});
        })()`);
      }
    }
    await ev(`(()=>{${plugin}.workspaceController.store.setView("all",{filter:"",scroll:0});app.workspace.leftSplit.collapse();})()`);
  }
  assert(!logs.includes("Attempting to load NodeJS package")&&!logs.includes("attempted to load NodeJS package"),"mobile must not probe Node-only modules");
  assert(!await ev('[...document.querySelectorAll(".notice")].some(x=>x.textContent.includes("attempted to load NodeJS package"))'),"no Node-only module notice");
  console.log("PASS unified export surface, native modal on desktop, right drawer for all mobile entries, restored workspace and no leaked leaves");
}catch(e){console.error(e);console.error(logs);process.exitCode=1;}
finally{socket?.close();if(child?.pid){try{process.kill(-child.pid,"SIGTERM");}catch{}await sleep(500);try{process.kill(-child.pid,"SIGKILL");}catch{}}await rm(root,{recursive:true,force:true,maxRetries:3});}
