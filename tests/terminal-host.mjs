// Exercise the exact native archive bundled in the plugin, from an isolated
// temporary helper outside the repository and Electron's module resolution.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,mkdir,writeFile,copyFile,rm,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {randomBytes} from "node:crypto";
import {unzipSync} from "fflate";
import {createPtyPayloads} from "../build-terminal.mjs";

const windows=process.platform==="win32",root=await mkdtemp(path.join(tmpdir(),"cw-terminal-native-")),work=path.join(root,"vault"),helper=path.join(root,"helper");
const token=randomBytes(32).toString("hex");
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const within=async(fn,label,ms=20000)=>{
  const until=Date.now()+ms;
  while(Date.now()<until){const result=await fn();if(result)return result;await sleep(100);}
  throw Error("Timed out: "+label);
};
let child,stderr="";
try{
  await mkdir(work);await mkdir(helper);
  const payloads=await createPtyPayloads(),target=process.platform+"-"+process.arch;
  assert(payloads[target],"Missing native payload "+target);
  for(const [relative,data] of Object.entries(unzipSync(Buffer.from(payloads[target],"base64")))){
    const file=path.join(helper,...relative.split("/"));
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,data,{mode:relative.endsWith("/spawn-helper")?0o700:0o600});
  }
  await copyFile("agent-server/terminal-server.mjs",path.join(helper,"server.mjs"));
  await writeFile(path.join(work,"fixture.cjs"),`
const tty=require('node:tty');
if(!process.stdin.isTTY||!process.stdout.isTTY)process.exit(90);
process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');process.stdin.resume();
let input='';
process.stdout.write('\\x1b[32mPTY_READY:'+process.pid+'\\x1b[0m\\r\\n');
process.stdout.write('UTF8_OUTPUT:'+String.fromCodePoint(0x4e2d,0x6587,0x1f680)+'\\r\\n');
process.stdin.on('data',chunk=>{
  input+=chunk;
  if(input.includes(String.fromCodePoint(0x4e2d,0x6587,0x8f93,0x5165))){
    process.stdout.write('UTF8_INPUT_OK\\r\\n');input='';
  }
  if(chunk.includes('S')){
    const [cols,rows]=process.stdout.getWindowSize();
    process.stdout.write('SIZE:'+cols+'x'+rows+'\\r\\n');
  }
  if(chunk.includes('\\x03')){process.stdout.write('CTRL_C_OK\\r\\n');process.stdin.setRawMode(false);process.exit(23);}
});
`);
  await writeFile(path.join(work,"interrupt.cjs"),`
if(!process.stdin.isTTY||!process.stdout.isTTY)process.exit(91);
process.on('SIGINT',()=>{process.stdout.write('SIGINT_OK\\r\\n');process.exit(0);});
process.stdout.write('SIGNAL_READY:'+process.pid+'\\r\\n');setInterval(()=>{},1000);
`);
  child=spawn(process.execPath,[path.join(helper,"server.mjs")],{cwd:helper,env:{...process.env,CW_TERMINAL_TOKEN:token,CW_TERMINAL_ROOT:work,CW_TERMINAL_HOST:"127.0.0.1",CW_TERMINAL_PORT:"0",CW_TERMINAL_PARENT:"1",CW_AGENT_TOKEN:"fixture-agent-token-not-for-shell"},stdio:["pipe","pipe","pipe"],windowsHide:true});
  child.stderr.setEncoding("utf8");child.stderr.on("data",s=>stderr=(stderr+s).slice(-16000));
  child.stdin.on("error",()=>{});
  let ready="";
  child.stdout.setEncoding("utf8");child.stdout.on("data",s=>ready+=s);
  const handshake=await within(()=>{
    if(child.exitCode!==null)throw Error("Helper exited: "+stderr);
    const line=ready.indexOf("\n");return line>=0?JSON.parse(ready.slice(0,line)):null;
  },"native helper startup");
  assert.equal(handshake.protocol,1);
  const origin="http://127.0.0.1:"+handshake.port+"/v1/terminal/";
  async function request(route,method="GET",data,authorization=token){
    const response=await fetch(origin+route,{method,headers:{Authorization:"Bearer "+authorization,...(data===undefined?{}:{"Content-Type":"application/json"})},...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(5000)});
    const value=await response.json();assert(response.ok,JSON.stringify(value));return value;
  }
  const health=await request("health");
  assert.equal(health.pty,true,health.reason);
  assert.equal(health.platform,process.platform);
  assert.equal(health.cwd,await realpath(work));
  const profile=windows?"powershell":"bash";
  assert(health.profiles.some(p=>p.id===profile),JSON.stringify(health.profiles));
  const shell=await request("sessions","POST",{profile,cols:80,rows:24}),route="sessions/"+shell.id;
  let cursor=0,output="",lastExit=null;
  async function read(){
    const result=await request(route+"?after="+cursor);
    assert(!result.gap,"Unexpected output gap");cursor=result.cursor;output+=result.data;
    lastExit=result.exit;return result;
  }
  async function waitText(text){return within(async()=>{await read();return output.includes(text);},text).catch(e=>{throw Error(e.message+"\nPTY output: "+JSON.stringify(output.slice(-4000)));});}
  async function input(data){await request(route+"/input","POST",{data,binary:false});}
  const quote=windows?"& '"+process.execPath.replace(/'/g,"''")+"' ":"'"+process.execPath.replace(/'/g,"'\\''")+"' ";
  // PowerShell and Bash receive the same actual interactive VT stream.
  await input(quote+(windows?".\\fixture.cjs":"./fixture.cjs")+"\r");
  await waitText("PTY_READY:");
  await waitText("UTF8_OUTPUT:中文🚀");
  const fixturePid=Number(/PTY_READY:(\d+)/.exec(output)?.[1]);assert(fixturePid>0);
  await input("中文输入");
  await waitText("UTF8_INPUT_OK");
  await request(route+"/resize","POST",{cols:100,rows:30});
  // On Windows the renderer may need a subsequent input/read after a resize.
  await input("S");
  await waitText("SIZE:100x30");
  await input("\x03");await waitText("CTRL_C_OK");
  await within(()=>{try{process.kill(fixturePid,0);return false;}catch(e){return e.code==="ESRCH";}},"raw fixture exit");
  await input(quote+(windows?".\\interrupt.cjs":"./interrupt.cjs")+"\r");
  await waitText("SIGNAL_READY:");
  await input("\x03");await waitText("SIGINT_OK");
  await input("exit 7\r");
  await within(async()=>{await read();return lastExit;}, "shell exit");
  assert.equal(lastExit.code,7);
  await request(route,"DELETE");
  assert.deepEqual((await request("sessions")).sessions,[]);
  // Verify parent-stdin EOF reclaims an active PTY and its attached process.
  const live=await request("sessions","POST",{profile,cols:80,rows:24}),liveRoute="sessions/"+live.id;
  await request(liveRoute+"/input","POST",{data:quote+(windows?".\\fixture.cjs":"./fixture.cjs")+"\r",binary:false});
  let liveCursor=0,liveOutput="";
  const pid=await within(async()=>{
    const result=await request(liveRoute+"?after="+liveCursor);liveCursor=result.cursor;liveOutput+=result.data;
    return Number(/PTY_READY:(\d+)/.exec(liveOutput)?.[1])||false;
  },"second native session");
  child.stdin.end();
  await within(()=>child.exitCode!==null,"helper exit on parent EOF");
  assert.equal(child.exitCode,0,stderr);
  await within(()=>{try{process.kill(pid,0);return false;}catch(e){return e.code==="ESRCH";}},"attached child reclaimed");
  console.log("PASS packaged "+target+" PTY: real shell, Unicode input/output, VT stream, resize, raw Ctrl+C, SIGINT, exit code, parent EOF cleanup");
}catch(e){console.error(stderr);throw e;}
finally{
  if(child&&child.exitCode===null){child.stdin.end();await Promise.race([once(child,"exit"),sleep(4000)]);if(child.exitCode===null)child.kill();}
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
