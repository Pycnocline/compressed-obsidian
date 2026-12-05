// Real Obsidian desktop host. CDP composition events exercise xterm's
// composition/input path; this is not physical Windows IME validation.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {mkdtemp,mkdir,writeFile,copyFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";

const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE on a Linux Obsidian test host");
const root=await mkdtemp(join(tmpdir(),"cw-terminal-ui-")),vault=join(root,"vault"),config=join(root,"config"),id="compressed-obsidian",pluginDir=join(vault,".obsidian","plugins",id);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,timeout=20000){
  const until=Date.now()+timeout;let last;
  while(Date.now()<until){try{last=await fn();if(last)return last;}catch(e){last=e.message;}await sleep(100);}
  throw Error("Timed out: "+label+"; "+JSON.stringify(last));
}
const listener=createServer();await new Promise(r=>listener.listen(0,"127.0.0.1",r));const port=listener.address().port;await new Promise(r=>listener.close(r));
let child,socket,logs="";
try{
  await mkdir(pluginDir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["main.js","manifest.json","styles.css"])await copyFile(resolve("dist",file),join(pluginDir,file));
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([id]));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  await writeFile(join(vault,"Note.md"),"# Terminal host test\n");
  await writeFile(join(vault,"fixture.cjs"),`
process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');process.stdin.resume();
process.stdout.write('CW_FIXTURE_READY\\r\\n');
let input='';
process.stdin.on('data',s=>{input+=s;if(input.includes(String.fromCodePoint(0x4e2d,0x6587,0x8f93,0x5165))){process.stdout.write('CW_IME_OK\\r\\n');input='';}if(s.includes('\\x03')){process.stdout.write('CW_INTERRUPT_OK\\r\\n');process.exit(0);}});
`);
  const flags=["--disable-gpu","--remote-debugging-port="+port];if(process.getuid?.()===0||process.env.CI)flags.push("--no-sandbox");
  child=spawn(process.env.DISPLAY?executable:"xvfb-run",process.env.DISPLAY?flags:["-a","-s","-screen 0 1600x1200x24",executable,...flags],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  for(const s of [child.stdout,child.stderr])s.on("data",d=>logs=(logs+d).slice(-12000));
  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),"Obsidian startup",40000);
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let seq=0;const pending=new Map();
  socket.onmessage=({data})=>{const m=JSON.parse(data),p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},15000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
  const ev=async expression=>{const response=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(response.exceptionDetails)throw Error(response.exceptionDetails.exception?.description||response.exceptionDetails.text);return response.result.value;};
  await wait(()=>ev("typeof app!=='undefined'&&app.workspace?.layoutReady"),"layout ready");
  assert.equal(await ev("app.vault.adapter.getBasePath()"),vault);
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev('!!app.plugins.plugins["compressed-obsidian"]'),"plugin load");
  await ev('app.commands.executeCommandById("compressed-obsidian:open-terminal")');
  const view='app.workspace.getLeavesOfType("compressed-terminal")[0].view';
  const tab=view+'.tabs.get('+view+'.active)';
  await wait(()=>ev('!!document.querySelector(".cw-terminal .cw-terminal-details")'),"terminal sidebar");
  assert.equal(await ev(view+'.runner===undefined&&'+view+'.transport===undefined'),true,"opening sidebar must not start helper");
  assert.equal(await ev('app.workspace.getLeavesOfType("compressed-agent-workspace").length'),0);
  await ev(view+'.localButton.click()');
  await wait(()=>ev(view+'.health?.pty||false'),"local helper health");
  await ev(view+'.profile.value="bash";'+view+'.startButton.click()');
  await wait(()=>ev('!!'+tab+'&&'+tab+'.host.clientWidth>0&&'+tab+'.term.cols>2'),"xterm mounted");
  const buffer='(()=>{const b='+tab+'.term.buffer.active;return Array.from({length:b.length},(_,i)=>b.getLine(i)?.translateToString(true)||"").join("\\n")})()';
  const enter=async()=>{await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});};
  await ev(tab+'.term.focus()');
  await send("Input.insertText",{text:"node fixture.cjs"});
  await enter();
  await wait(async()=> (await ev(buffer)).includes("CW_FIXTURE_READY"),"interactive PTY program");
  await send("Input.imeSetComposition",{text:"zhong",selectionStart:5,selectionEnd:5});
  await send("Input.imeSetComposition",{text:"中文输入",selectionStart:4,selectionEnd:4});
  await send("Input.insertText",{text:"中文输入"});
  await wait(async()=> (await ev(buffer)).includes("CW_IME_OK"),"Chinese composition");
  assert.equal((await ev(buffer)).split("CW_IME_OK").length-1,1,"IME commit must not duplicate");
  const size=await ev(tab+'.term.options.fontSize'),oldCols=await ev(tab+'.term.cols');
  await ev('[...document.querySelectorAll(".cw-terminal button")].find(b=>b.textContent==="A+").click()');
  await wait(()=>ev(tab+'.term.options.fontSize==='+ (size+1)+'&&'+tab+'.sent.cols==='+tab+'.term.cols'),"zoom and resize");
  assert(await ev(tab+'.term.cols')<=oldCols);
  await ev(tab+'.term.focus()');
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"c",code:"KeyC",modifiers:2,windowsVirtualKeyCode:67,nativeVirtualKeyCode:67});
  await send("Input.dispatchKeyEvent",{type:"keyUp",key:"c",code:"KeyC",modifiers:2,windowsVirtualKeyCode:67,nativeVirtualKeyCode:67});
  await wait(async()=> (await ev(buffer)).includes("CW_INTERRUPT_OK"),"Ctrl+C keyboard");
  const first=await ev(view+'.active');
  await ev(view+'.startButton.click()');
  await wait(()=>ev(view+'.tabs.size===2'),"second PTY session");
  await ev(view+'.sessions.value='+JSON.stringify(first)+';'+view+'.sessions.dispatchEvent(new Event("change"))');
  assert.equal(await ev(view+'.active'),first);
  await ev(view+'.closeButton.click()');
  await wait(()=>ev(view+'.tabs.size===1'),"explicit session close");
  const pid=await ev(view+'.runner.child.pid');
  await ev('app.workspace.detachLeavesOfType("compressed-terminal")');
  await wait(()=>ev('app.workspace.getLeavesOfType("compressed-terminal").length===0'),"sidebar detached");
  await wait(()=>{try{process.kill(pid,0);return false;}catch(e){return e.code==="ESRCH";}},"local helper reaped",10000);
  console.log("PASS real Obsidian sidebar: explicit permission, xterm, Chinese composition, zoom/PTY resize, keyboard Ctrl+C, multiple sessions, cleanup");
}catch(e){console.error(e);console.error(logs);process.exitCode=1;}
finally{
  socket?.close();
  if(child?.pid){try{process.kill(-child.pid,"SIGTERM");}catch{}await sleep(500);try{process.kill(-child.pid,"SIGKILL");}catch{}}
  await rm(root,{recursive:true,force:true,maxRetries:3});
}
