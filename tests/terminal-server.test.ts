import {test} from "node:test";
import assert from "node:assert/strict";
import {createTerminalServer} from "../agent-server/terminal-server.mjs";
import {createAgentServer} from "../agent-server/server.mjs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

const terminalToken="terminal-"+"ab".repeat(24),agentToken="agent-"+"cd".repeat(24);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
class FakePty{
  data=[];sizes=[];kills=0;dataListener;exitListener;disposed=0;
  onData(fn){this.dataListener=fn;return {dispose:()=>this.disposed++};}
  onExit(fn){this.exitListener=fn;return {dispose:()=>this.disposed++};}
  write(value){this.data.push(value);}
  resize(cols,rows){this.sizes.push({cols,rows});}
  kill(){this.kills++;}
}
test("terminal capability and sessions have independent authorization, bounded history, ordered input, resize, exit and cleanup",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-pty-test-"));
  const terms=[];const calls=[];
  const pty={spawn(file,args,options){calls.push({file,args,options});const term=new FakePty();terms.push(term);return term;}};
  const profiles=new Map([["fixture",{id:"fixture",name:"Fixture TUI",file:"fixture.exe",args:[]}]]);
  const terminal=createTerminalServer({token:terminalToken,root,pty,profiles,idleMs:1000});
  const agent=createAgentServer({token:agentToken,root});
  await Promise.all([terminal,agent].map(({server})=>new Promise(r=>server.listen(0,"127.0.0.1",r))));
  t.after(async()=>{await terminal.close();await agent.close();await rm(root,{recursive:true,force:true});});
  const request=async(route,method="GET",data?,auth=terminalToken,server=terminal.server)=>{
    const response=await fetch("http://127.0.0.1:"+server.address().port+route,{method,headers:{Authorization:"Bearer "+auth,...(data===undefined?{}:{"Content-Type":"application/json"})},...(data===undefined?{}:{body:JSON.stringify(data)})});
    return {status:response.status,data:await response.json()};
  };
  const prefix="/v1/terminal/";
  const ok=async(route,method="GET",data?)=>{const r=await request(prefix+route,method,data);assert(r.status>=200&&r.status<300,JSON.stringify(r));return r.data;};
  assert.equal((await request(prefix+"health","GET",undefined,agentToken)).status,401);
  assert.equal((await request("/v1/health","GET",undefined,terminalToken,agent.server)).status,401);
  assert.equal((await request(prefix+"health","GET",undefined,agentToken,agent.server)).status,404);
  assert.equal((await request("/v1/health")).status,404);
  const health=await ok("health");assert.equal(health.pty,true);assert.deepEqual(health.profiles,[{id:"fixture",name:"Fixture TUI"}]);
  assert.equal((await request(prefix+"sessions","POST",{profile:"custom",cols:80,rows:24,command:"arbitrary"})).status,400);
  assert.equal((await request(prefix+"sessions","POST",{profile:"fixture",cols:0,rows:24})).status,400);
  const made=await ok("sessions","POST",{profile:"fixture",cols:80,rows:24,cwd:"ignored",command:"ignored"});
  assert.equal(calls[0].file,"fixture.exe");assert.equal(calls[0].options.cwd,health.cwd);
  assert(!Object.keys(calls[0].options.env).some(k=>/^CW_(AGENT|TERMINAL)_/i.test(k)));
  const route="sessions/"+made.id;
  const term=terms[0];
  term.dataListener("中文\x1b[31m");term.dataListener("🚀\x1b[0m");
  const first=await ok(route+"?after=0");
  assert.equal(first.data,"中文\x1b[31m🚀\x1b[0m");assert.equal(first.cursor,2);assert.equal(first.gap,false);
  assert.equal((await ok(route+"?after=1")).data,"🚀\x1b[0m");
  assert.equal((await request(prefix+route+"?after=999")).status,400);
  await ok(route+"/input","POST",{data:"中文输入",binary:false});
  await ok(route+"/input","POST",{data:"\x03",binary:false});
  await ok(route+"/input","POST",{data:"\xff",binary:true});
  assert.deepEqual(term.data,["中文输入","\x03",Buffer.from([255])]);
  assert.equal((await request(prefix+route+"/input","POST",{data:"中",binary:true})).status,400);
  assert.equal((await request(prefix+route+"/input","POST",{data:"x".repeat(65537),binary:false})).status,400);
  await ok(route+"/resize","POST",{cols:100,rows:30});
  await ok(route+"/resize","POST",{cols:100,rows:30});
  assert.deepEqual(term.sizes,[{cols:100,rows:30}]);
  assert.equal((await request(prefix+route+"/resize","POST",{cols:999,rows:30})).status,400);
  for(let i=0;i<80;i++)term.dataListener("x".repeat(16384));
  term.exitListener({exitCode:7,signal:undefined});
  let result=await ok(route+"?after=2");assert.equal(result.gap,true);assert.equal(result.exit,null);
  let count=Buffer.byteLength(result.data),last=result.cursor;
  while(!result.exit){result=await ok(route+"?after="+last);assert(result.cursor>last);last=result.cursor;count+=Buffer.byteLength(result.data);}
  assert.deepEqual(result.exit,{code:7,signal:null});assert(count<=1024*1024);
  assert.equal((await request(prefix+route+"/input","POST",{data:"x",binary:false})).status,409);
  await ok(route,"DELETE");assert.equal(term.kills,0);assert.equal(term.disposed,2);
  const live=await ok("sessions","POST",{profile:"fixture",cols:80,rows:24});
  await ok("sessions/"+live.id,"DELETE");assert.equal(terms[1].kills,1);assert.equal(terms[1].disposed,2);
  for(let i=0;i<8;i++)await ok("sessions","POST",{profile:"fixture",cols:80,rows:24});
  assert.equal((await request(prefix+"sessions","POST",{profile:"fixture",cols:80,rows:24})).status,409);
  const end=Date.now()+3000;
  while((await ok("sessions")).sessions.length&&Date.now()<end)await sleep(100);
  assert.equal((await ok("sessions")).sessions.length,0);
  assert(terms.slice(2).every(term=>term.kills===1&&term.disposed===2));
});
test("terminal startup rejects missing explicit permission and directory",()=>{
  assert.throws(()=>createTerminalServer({token:"short",root:tmpdir()}),/separate strong/);
  assert.throws(()=>createTerminalServer({token:terminalToken,root:"relative"}),/absolute/);
});
