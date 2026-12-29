import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp,mkdir,writeFile,copyFile,readFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createSyncServer} from "../sync-server/server.mjs";

const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE for the isolated Linux host");

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label,timeout=30000)=>{
  const end=Date.now()+timeout;let last;
  while(Date.now()<end){
    try{last=await fn();if(last)return last;}catch(e){last=String(e);}
    await sleep(120);
  }
  throw Error(label+" timed out: "+JSON.stringify(last));
};
const port=async()=>{const s=createServer();await new Promise(r=>s.listen(0,"127.0.0.1",r));const n=s.address().port;await new Promise(r=>s.close(r));return n;};

const pid="compressed-obsidian";
const appPlugin='app.plugins.plugins["compressed-obsidian"]';
const controller=appPlugin+".syncController";
const root=await mkdtemp(join(tmpdir(),"compressed-mcp-host-"));
let server,host;

async function mcpCall(origin,token,method,params={},sessionId){
  const headers={"Content-Type":"application/json",Accept:"application/json, text/event-stream",Authorization:"Bearer "+token};
  if(sessionId)headers["Mcp-Session-Id"]=sessionId;
  const res=await fetch(origin+"/mcp",{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  assert.equal(res.status,200,method+" HTTP "+res.status);
  const json=await res.json();
  return {sessionId:res.headers.get("mcp-session-id")||sessionId,json};
}

try{
  const admin={username:"admin",password:"admin-mcp-fixture-1234"};
  const adminAuth="Basic "+Buffer.from(admin.username+":"+admin.password).toString("base64");
  server=createSyncServer({root:join(root,"remote"),admin});
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+server.address().port;
  const vaultUrl=origin+"/vault/collab/";

  const postAdmin=async(route,body)=>{
    const res=await fetch(origin+route,{method:"POST",headers:{"Content-Type":"application/json","X-CW-Admin":"1",Authorization:adminAuth},body:JSON.stringify(body)});
    assert.equal(res.status,200,route+" status "+res.status);
    return res.json();
  };
  await postAdmin("/admin/api/vault",{id:"collab",name:"Collab",enabled:true});
  await postAdmin("/admin/api/account",{username:"alice",password:"alice-fixture-1234",vaults:["collab"],enabled:true,gc:false});
  const tokenRes=await postAdmin("/admin/api/mcp-token",{name:"Gemini",vaults:["collab"],readOnly:false,enabled:true});
  const pat=tokenRes.token;
  assert.match(pat,/^cwmcp_pat_[a-f0-9]{64}$/);

  const keyRes=await fetch(vaultUrl+"repository-key",{method:"POST",headers:{Authorization:"Basic "+Buffer.from("alice:alice-fixture-1234").toString("base64"),"X-CW-Key":"1","X-CW-Create":"1"}});
  assert.equal(keyRes.status,200);
  const {key}=await keyRes.json();

  // Launch real Obsidian desktop host.
  const vault=join(root,"desktop","vault"),config=join(root,"desktop","config"),dir=join(vault,".obsidian","plugins",pid);
  const debug=await port();
  await mkdir(dir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["main.js","manifest.json","styles.css"])await copyFile(resolve("dist",file),join(dir,file));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([pid]));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({alwaysUpdateLinks:true,livePreview:true}));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  await writeFile(join(vault,"Shared.md"),"Intro paragraph\n\nSecond paragraph\n");

  const child=spawn("xvfb-run",["-a","-s","-screen 0 1600x1200x24",executable,"--no-sandbox","--disable-gpu","--remote-debugging-port="+debug],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  host={child,logs:[]};
  for(const stream of [child.stdout,child.stderr])stream.on("data",d=>{host.logs.push(String(d));if(host.logs.length>30)host.logs.shift();});

  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+debug+"/json/list",{signal:AbortSignal.timeout(3000)})).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),"Obsidian startup");
  const ws=new WebSocket(target.webSocketDebuggerUrl);host.ws=ws;
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
  let serial=0;const pending=new Map();
  ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.method==="Runtime.exceptionThrown"){host.logs.push(JSON.stringify(m.params).slice(0,2000));}const t=pending.get(m.id);if(!t)return;pending.delete(m.id);clearTimeout(t.timer);m.error?t.reject(Error(JSON.stringify(m.error))):t.resolve(m.result);};
  const send=(method,params={})=>new Promise((res,rej)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);rej(Error("CDP timeout "+method));},30000);pending.set(id,{resolve:res,reject:rej,timer});ws.send(JSON.stringify({id,method,params}));});
  const ev=async expr=>{const r=await send("Runtime.evaluate",{expression:expr,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};

  await wait(()=>ev("typeof app!=='undefined'&&app.workspace.layoutReady"),"Obsidian layout ready");
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev("!!"+appPlugin+"&&!!"+controller),"Plugin loaded");

  // Configure sync + liveSync first with collaboration off during initial sync, then enable live collaboration.
  const richSelector=".workspace-leaf.mod-active .compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content";
  await ev(`(async()=>{
    const p=${appPlugin};
    await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,url:${JSON.stringify(vaultUrl)},username:"alice",allowHttp:true,syncBackend:"selfhost",autoSync:true,liveSync:true,collaborationMode:"off",collaborationName:"Alice",autoBackup:false}});
    await ${controller}.setCredentials("alice-fixture-1234",${JSON.stringify(key)});
    const r=await ${controller}.sync();
    if(r.errors.length||r.conflicts.length)throw Error(JSON.stringify(r));
    await p.updateSettings({...p.editorSettings,sync:{...p.editorSettings.sync,collaborationMode:"sync"}});
  })()`);

  // Open Shared.md in rich-text collaboration mode.
  await ev(`(async()=>{
    const leaf=app.workspace.getLeaf(false);
    await leaf.openFile(app.vault.getFileByPath("Shared.md"),{state:{mode:"source",source:false}});
    app.workspace.setActiveLeaf(leaf,{focus:true});
  })()`);
  await wait(()=>ev(`!!document.querySelector(${JSON.stringify(richSelector)})`),"Rich editor active");
  await wait(()=>ev(`${controller}.collaborationFor("Shared.md")?.status==="online"&&${controller}.collaborationFor("Shared.md")?.adopted`),"Obsidian joined live collaboration room",30000);

  // Type a live edit inside Obsidian rich editor BEFORE head.json sync.
  await ev(`(()=>{
    const p=[...document.querySelectorAll(${JSON.stringify(richSelector+" p")})][0];
    if(!p)throw Error("Missing paragraph");
    const r=document.createRange();r.selectNodeContents(p);r.collapse(false);
    const s=window.getSelection();s.removeAllRanges();s.addRange(r);
    document.execCommand("insertText",false," [live-from-obsidian]");
  })()`);
  await sleep(600);

  // External MCP agent (Gemini) connects over Streamable HTTP!
  const init=await mcpCall(origin,pat,"initialize",{protocolVersion:"2025-11-25",clientInfo:{name:"Gemini",version:"1.0"}});
  const sid=init.sessionId;
  assert.ok(sid);

  // 1. list_collaborations sees Shared.md with Alice online.
  const collabs=await wait(async()=>{
    const r=await mcpCall(origin,pat,"tools/call",{name:"list_collaborations",arguments:{}},sid);
    const rooms=r.json.result.structuredContent.rooms;
    return rooms.some(x=>x.path==="Shared.md"&&x.participants.some(p=>p.name==="Alice"))&&rooms;
  },"MCP list_collaborations sees live room",15000);
  console.log("PASS MCP list_collaborations sees Obsidian live room:",collabs.length);

  // 2. read_note sees unsynced live edit from Obsidian.
  const liveNote=await wait(async()=>{
    const r=await mcpCall(origin,pat,"tools/call",{name:"read_note",arguments:{path:"Shared.md"}},sid);
    const md=r.json.result.structuredContent.markdown;
    return r.json.result.structuredContent.source==="live-room"&&md.includes("[live-from-obsidian]")&&md;
  },"MCP read_note sees unsynced Obsidian edit",15000);
  assert.match(liveNote,/Intro paragraph \\?\[live-from-obsidian\]/);
  console.log("PASS MCP read_note sees unsynced live edit");

  // 3. replace_text & append_note edit live room directly as Gemini!
  const rep=await mcpCall(origin,pat,"tools/call",{name:"replace_text",arguments:{path:"Shared.md",old_text:"[live-from-obsidian]",new_text:"[edited-by-gemini]",agent_name:"Gemini"}},sid);
  assert.equal(rep.json.result.structuredContent.mode,"realtime-collab");
  const appRes=await mcpCall(origin,pat,"tools/call",{name:"append_note",arguments:{path:"Shared.md",content:"Appended live by Gemini",agent_name:"Gemini"}},sid);
  assert.equal(appRes.json.result.structuredContent.mode,"realtime-collab");

  // Verify real Obsidian rich editor DOM reflects BOTH edits + Gemini presence, with zero sourceMismatch!
  await wait(()=>ev(`document.querySelector(${JSON.stringify(richSelector)})?.textContent.includes('[edited-by-gemini]')`),"Obsidian DOM shows Gemini replace",15000);
  await wait(()=>ev(`document.querySelector(${JSON.stringify(richSelector)})?.textContent.includes('Appended live by Gemini')`),"Obsidian DOM shows Gemini append",15000);
  const members=await ev(`${controller}.collaborationFor("Shared.md")?.members.map(m=>m.name)`);
  assert.ok(members.includes("Alice"),JSON.stringify(members));
  assert.ok(members.includes("Gemini"),JSON.stringify(members));
  assert.equal(await ev(`${controller}.collaborationFor("Shared.md")?.sourceMismatch`),false);
  console.log("PASS Obsidian live DOM updated + presence shows:",members);

  // 4. create_note notifies Obsidian via head-changed to pull automatically!
  const created=await mcpCall(origin,pat,"tools/call",{name:"create_note",arguments:{path:"FromGemini.md",content:"# Created via MCP\n\nLive push test."}},sid);
  assert.equal(created.json.result.isError,false);
  await wait(async()=>{
    try{return (await readFile(join(vault,"FromGemini.md"),"utf8")).includes("Created via MCP");}
    catch{return false;}
  },"Obsidian liveSync pulls FromGemini.md",20000);
  console.log("PASS Obsidian automatically pulled note created by MCP");

  // Clean up MCP session.
  await fetch(origin+"/mcp",{method:"DELETE",headers:{Authorization:"Bearer "+pat,"Mcp-Session-Id":sid}});
  console.log("PASS real Obsidian MCP live collaboration host test");
}catch(error){
  console.error("HOST LOGS:",host?.logs?.join("\n"));
  throw error;
}finally{
  host?.ws?.close();
  try{if(host?.child?.pid)process.kill(-host.child.pid,"SIGTERM");}catch{}
  server?.closeAllConnections();
  if(server)await new Promise(r=>server.close(r));
  await sleep(400);
  try{if(host?.child?.pid)process.kill(-host.child.pid,"SIGKILL");}catch{}
  await rm(root,{recursive:true,force:true});
}
