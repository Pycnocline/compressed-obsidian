import {createSyncServer} from "../sync-server/server.mjs";
import {createServer} from "node:net";
import {spawn} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
const root=await mkdtemp(join(tmpdir(),"cw-admin-ui-test-")),admin={username:"fixture-admin",password:"fixture-admin-12345678"},secret="fixture-user-12345678";
const server=createSyncServer({root:join(root,"data"),admin});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const debug=await new Promise(r=>{const s=createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>r(p));});});
const origin="http://127.0.0.1:"+server.address().port;
const child=spawn(process.env.CHROMIUM_TEST_EXECUTABLE||"/usr/bin/chromium",["--headless","--no-sandbox","--disable-gpu","--remote-debugging-port="+debug,"--user-data-dir="+join(root,"chromium"),"about:blank"],{stdio:"ignore",detached:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let ws;
const wait=async(fn,label)=>{for(let i=0;i<100;i++){try{const v=await fn();if(v)return v;}catch{}await sleep(100);}throw Error(label);};
try{
 const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+debug+"/json/list")).json()).find(x=>x.type==="page"),"browser");
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});
 let id=0;const pending=new Map();ws.onmessage=({data})=>{const m=JSON.parse(data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);}}};
 const send=(method,params={})=>new Promise((resolve,reject)=>{const i=++id;pending.set(i,{resolve,reject});ws.send(JSON.stringify({id:i,method,params}));});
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
