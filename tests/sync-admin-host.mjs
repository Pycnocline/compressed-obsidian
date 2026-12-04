import {createSyncServer} from "../sync-server/server.mjs";
import {spawn} from "node:child_process";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
const root=await mkdtemp(join(tmpdir(),"cw-admin-ui-test-")),admin={username:"fixture-admin",password:"fixture-admin-12345678"},secret="fixture-user-12345678";
const server=createSyncServer({root:join(root,"data"),admin});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const origin="http://127.0.0.1:"+server.address().port,profile=join(root,"chromium");
const child=spawn(process.env.CHROMIUM_TEST_EXECUTABLE||"/usr/bin/chromium",["--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-gpu","--no-first-run","--no-default-browser-check","--remote-debugging-port=0","--remote-debugging-address=127.0.0.1","--user-data-dir="+profile,"about:blank"],{stdio:["ignore","ignore","pipe"],detached:true});
let browserLog="",spawnFailure,exit;
child.stderr.on("data",data=>{browserLog=(browserLog+data).slice(-12000);});
child.on("error",error=>{spawnFailure=error;});
child.on("exit",(code,signal)=>{exit={code,signal};});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let ws;
const wait=async(fn,label,ms=15000)=>{const end=Date.now()+ms;let last;while(Date.now()<end){if(spawnFailure||exit)throw Error("Chrome exited: "+JSON.stringify(exit)+" "+String(spawnFailure||"")+"\n"+browserLog);try{const v=await fn();if(v)return v;}catch(e){last=e;}await sleep(100);}throw Error(label+(last?"\n"+String(last):"")+"\n"+browserLog);};
try{
 const debug=await wait(async()=>{const port=Number((await readFile(join(profile,"DevToolsActivePort"),"utf8")).split("\n")[0]);return port>0&&port;},"Chrome debugging endpoint",45000);
 const endpoint="http://127.0.0.1:"+debug;
 const target=await wait(async()=>{const targets=await (await fetch(endpoint+"/json/list")).json();return targets.find(x=>x.type==="page"&&x.webSocketDebuggerUrl)||await (await fetch(endpoint+"/json/new?about:blank",{method:"PUT"})).json();},"Chrome page",30000);
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
 let id=0;const pending=new Map();ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}}};
 const send=(method,params={})=>new Promise((resolve,reject)=>{const i=++id,timer=setTimeout(()=>{pending.delete(i);reject(Error("CDP timeout: "+method));},15000);pending.set(i,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});ws.send(JSON.stringify({id:i,method,params}));});
 const ev=async expression=>{const r=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true,userGesture:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
 await send("Network.enable");
 await send("Network.setExtraHTTPHeaders",{headers:{Authorization:"Basic "+Buffer.from(admin.username+":"+admin.password).toString("base64")}});
 await send("Page.navigate",{url:origin+"/admin/"});
 await wait(()=>ev("document.querySelector('#status')?.textContent.includes('已更新')"),"admin page JS loaded and authenticated");
 await send("Emulation.setDeviceMetricsOverride",{width:1280,height:900,deviceScaleFactor:1,mobile:false});
 await ev("document.getElementById('new-vault').click();var f=document.querySelectorAll('#fields input');f[0].value='notes';f[1].value='测试仓库';document.querySelector('#form [type=submit]').click()");
 await wait(()=>ev("document.getElementById('vaults').textContent.includes('测试仓库')"),"create vault through UI");
 assert.equal(await ev("document.querySelector('.admin-link').textContent"),origin+"/vault/notes/");
 await send("Page.bringToFront");
 await send("Browser.grantPermissions",{origin,permissions:["clipboardReadWrite","clipboardSanitizedWrite"]});
 await ev("document.querySelector('[aria-label=\"复制仓库链接\"]').click()");
 await wait(()=>ev("document.querySelector('#status').textContent.includes('已复制')"),"copy full URL");
 assert.equal(await ev("navigator.clipboard.readText()"),origin+"/vault/notes/");
 await ev("document.getElementById('account-tab').click();document.getElementById('new-account').click();var f=document.querySelectorAll('#fields input');f[0].value='fixture-user';f[1].value="+JSON.stringify(secret)+";f[4].checked=true;document.querySelector('#form [type=submit]').click()");
 await wait(()=>ev("document.getElementById('accounts').textContent.includes('fixture-user')"),"create account through UI");
 const list=await (await fetch(origin+"/v1/vaults",{headers:{Authorization:"Basic "+Buffer.from("fixture-user:"+secret).toString("base64")}})).json();
 assert.equal(list.vaults[0].id,"notes");
 await ev("document.getElementById('vault-tab').click();document.querySelector('#vaults [aria-label=\"更多操作\"]').click();[...document.querySelectorAll('#fields button')].find(b=>b.textContent==='存储统计').click()");
 await wait(()=>ev("document.querySelector('.metrics').textContent.includes('MiB')"),"storage statistics through UI");
 for(const width of [360,390,600,900,1280]){
   await send("Emulation.setDeviceMetricsOverride",{width,height:844,deviceScaleFactor:1,mobile:width<=600});
   await sleep(150);
   assert(await ev("document.documentElement.scrollWidth<=innerWidth+1 && document.querySelector('#main').scrollWidth<=document.querySelector('#main').clientWidth+1"),"page fits "+width);
   assert.equal(await ev("document.documentElement.dataset.density"),width<=600?"comfortable":"compact");
   assert.equal(await ev("document.getElementById('new-vault').parentElement.className"),width<=600?"ui-screen__bar":"ui-navbar__actions");
   await ev("document.querySelector('#vaults [aria-label=\"更多操作\"]').click();[...document.querySelectorAll('#fields button')].find(b=>b.textContent==='删除仓库').click()");
   assert(await ev("document.querySelector('#save').disabled"),"confirm required");
   await sleep(500);
   if(width<=600)assert(await ev("Math.abs(document.querySelector('dialog').getBoundingClientRect().width-innerWidth)<1"),"full width mobile sheet");
   assert(await ev("(()=>{const r=document.querySelector('dialog').getBoundingClientRect();return r.x>=-1&&r.right<=innerWidth+1&&r.y>=-1&&r.bottom<=innerHeight+1})()"),"dialog fits "+width);
   await ev("document.querySelector('#cancel').click()");
   await sleep(100);
 }
 for(const scheme of ["light","dark"]){
   await send("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:scheme}]});
   await sleep(150);
   assert(await ev("getComputedStyle(document.documentElement).getPropertyValue('--c-accent').trim().length>0"),"shared tokens loaded");
   console.log("PASS "+scheme+" theme");
 }
 await ev("document.querySelector('#vaults [aria-label=\"更多操作\"]').click();[...document.querySelectorAll('#fields button')].find(b=>b.textContent==='删除仓库').click();const input=document.querySelector('#fields input');input.value='notes';input.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('save').click()");
 await wait(()=>ev("document.getElementById('vaults').textContent.includes('暂无仓库')"),"delete through UI");
 assert.deepEqual((await (await fetch(origin+"/v1/vaults",{headers:{Authorization:"Basic "+Buffer.from("fixture-user:"+secret).toString("base64")}})).json()).vaults,[]);
 console.log("PASS actual Chromium admin UI: create, copy exact URL, permissions, stats, deletion and 5 viewport sizes");
}finally{ws?.close();try{process.kill(-child.pid,"SIGTERM")}catch{};server.closeAllConnections();await new Promise(r=>server.close(r));await sleep(400);try{process.kill(-child.pid,"SIGKILL")}catch{};await rm(root,{recursive:true,force:true});}
