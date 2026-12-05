import {createServer} from "node:http";
import {randomUUID,timingSafeEqual} from "node:crypto";
import {createRequire} from "node:module";
import {accessSync,statSync,realpathSync,constants} from "node:fs";
import path from "node:path";
import os from "node:os";
import {fileURLToPath} from "node:url";

const require=createRequire(import.meta.url);
const MAX_SESSIONS=8,MAX_HISTORY=1024*1024,MAX_READ=256*1024,MAX_INPUT=64*1024,MAX_BODY=512*1024;
const error=(status,message)=>Object.assign(Error(message),{status});
const size=data=>Buffer.byteLength(data,"utf8");
const windows=process.platform==="win32";
function executable(name){
  const dirs=(process.env.PATH||process.env.Path||"").split(path.delimiter).map(p=>windows?p.replace(/^"|"$/g,""):p).filter(p=>path.isAbsolute(p));
  const extensions=windows?[".exe",".com",".cmd",".bat"]:[""];
  for(const dir of dirs)for(const ext of extensions){
    const candidate=path.join(dir,name+ext);
    try{if(statSync(candidate).isFile()){accessSync(candidate,windows?constants.F_OK:constants.X_OK);return candidate;}}catch{}
  }
}
export function terminalProfiles(){
  const definitions=windows?[["powershell","Windows PowerShell","powershell",["-NoLogo"]],["pwsh","PowerShell","pwsh",["-NoLogo"]],["cmd","Command Prompt","cmd",["/d"]],["wsl","WSL","wsl",[]]]:
    [["bash","Bash","bash",[]],["zsh","Zsh","zsh",[]],["sh","Shell","sh",[]]];
  definitions.push(["codex","Codex CLI","codex",[]],["claude","Claude Code CLI","claude",[]]);
  const result=new Map();
  for(const [id,name,command,args] of definitions){
    const file=executable(command);
    if(!file)continue;
    if(windows&&/\.(cmd|bat)$/i.test(file)){
      const cmd=executable("cmd");
      // No command text or arguments originate from a request. Use the exact
      // installed shim; reject paths that cmd.exe could expand or reinterpret.
      if(!cmd||/[%!"\r\n]/.test(file))continue;
      result.set(id,{id,name,file:cmd,args:'/d /v:off /s /c ""'+file+'""'});
    }else result.set(id,{id,name,file,args});
  }
  return result;
}
function dimensions(data){
  if(!Number.isInteger(data?.cols)||!Number.isInteger(data?.rows)||data.cols<2||data.cols>500||data.rows<2||data.rows>300)throw error(400,"Invalid terminal dimensions");
  return {cols:data.cols,rows:data.rows};
}
function childEnv(){
  const env={...process.env};
  // The shell is a real OS process, not a sandbox. Do not pass runner
  // credentials or Node injection options into it.
  for(const key of Object.keys(env))if(/^CW_(AGENT|TERMINAL)_/i.test(key)||/^NODE_(OPTIONS|PATH)$/i.test(key))delete env[key];
  if(!windows){env.TERM="xterm-256color";env.COLORTERM="truecolor";}
  return env;
}
async function body(req){
  const chunks=[];let length=0;
  for await(const chunk of req){length+=chunk.length;if(length>MAX_BODY)throw error(413,"Request too large");chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}");}catch{throw error(400,"Invalid JSON");}
}
function auth(value,token){
  const a=Buffer.from(value||""),b=Buffer.from("Bearer "+token);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export function createTerminalServer({token,root,pty,profiles=terminalProfiles(),idleMs=15*60*1000}={}){
  if(typeof token!=="string"||token.length<32||token.length>512||/\s/.test(token))throw Error("A separate strong CW_TERMINAL_TOKEN is required");
  if(typeof root!=="string"||!path.isAbsolute(root))throw Error("An explicit absolute CW_TERMINAL_ROOT is required");
  root=realpathSync.native(root);
  if(!statSync(root).isDirectory())throw Error("Terminal root is not a directory");
  let unavailable="";
  if(!pty){
    try{
      if(windows&&Number(os.release().split(".")[2])<18309)throw Error("ConPTY requires Windows build 18309 or later");
      pty=require("node-pty");
    }catch(e){unavailable="PTY unavailable: "+e.message;}
  }
  const sessions=new Map();
  let closing=false;
  const summary=s=>({id:s.id,profile:s.profile,cwd:root,exit:s.exit,cols:s.cols,rows:s.rows});
  function remove(s){
    sessions.delete(s.id);
    if(s.exit===null){try{s.pty.kill();}catch(e){console.error("Terminal kill failed:",e.message);}}
    for(const d of s.subscriptions)d.dispose();
    s.chunks=[];
  }
  function append(s,data){
    // node-pty decodes UTF-8, including split multibyte sequences. Preserve
    // Unicode and VT controls; never parse screen text as agent messages.
    for(let offset=0;offset<data.length;){
      let end=Math.min(offset+16384,data.length);
      if(end<data.length&&/[\uD800-\uDBFF]/.test(data[end-1]))end--;
      const value=data.slice(offset,end);offset=end;
      const length=size(value);
      s.chunks.push({seq:++s.seq,data:value,length});s.bytes+=length;
      while(s.bytes>MAX_HISTORY&&s.chunks.length){s.bytes-=s.chunks.shift().length;}
    }
  }
  const server=createServer(async(req,res)=>{
    res.setHeader("Content-Type","application/json; charset=utf-8");
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Content-Type-Options","nosniff");
    const send=(status,value)=>{if(!res.writableEnded){res.statusCode=status;res.end(JSON.stringify(value));}};
    try{
      if(!auth(req.headers.authorization,token))return send(401,{error:"Terminal authentication required"});
      if(closing)throw error(503,"Terminal runner is closing");
      const url=new URL(req.url,"http://localhost"),route=url.pathname,method=req.method;
      if(route==="/v1/terminal/health"&&method==="GET")return send(200,{protocol:1,pty:!!pty,reason:unavailable,device:os.hostname(),platform:process.platform,cwd:root,profiles:[...profiles.values()].map(({id,name})=>({id,name}))});
      if(route==="/v1/terminal/sessions"){
        if(method==="GET")return send(200,{sessions:[...sessions.values()].map(summary)});
        if(method!=="POST")throw error(405,"Unsupported method");
        const data=await body(req);
        if(closing)throw error(503,"Terminal runner is closing");
        if(!pty)throw error(503,unavailable||"PTY unavailable");
        const profile=profiles.get(data?.profile),{cols,rows}=dimensions(data);
        if(!profile)throw error(400,"Choose an installed terminal profile");
        if(sessions.size>=MAX_SESSIONS)throw error(409,"Terminal session limit reached");
        const term=pty.spawn(profile.file,profile.args,{name:"xterm-256color",cols,rows,cwd:root,env:childEnv(),...(windows?{useConpty:true,useConptyDll:true}:{})});
        const s={id:randomUUID(),profile:profile.id,pty:term,cols,rows,exit:null,seq:0,bytes:0,chunks:[],touched:Date.now(),subscriptions:[]};
        sessions.set(s.id,s);
        try{
          s.subscriptions.push(term.onData(data=>append(s,data)),term.onExit(({exitCode,signal})=>{s.exit={code:exitCode,signal:signal??null};s.touched=Date.now();}));
        }catch(e){remove(s);throw e;}
        return send(201,summary(s));
      }
      const match=/^\/v1\/terminal\/sessions\/([a-f0-9-]+)(?:\/(input|resize))?$/.exec(route);
      if(!match)throw error(404,"Unknown terminal endpoint");
      const s=sessions.get(match[1]);
      if(!s)throw error(404,"Terminal session not found");
      const action=match[2];
      if(!action&&method==="GET"){
        const after=Number(url.searchParams.get("after")??"0");
        if(!Number.isSafeInteger(after)||after<0||after>s.seq)throw error(400,"Invalid output cursor");
        s.touched=Date.now();
        const first=s.chunks[0]?.seq??s.seq+1,gap=after<first-1;
        let total=0,cursor=gap?first-1:after;const chunks=[];
        for(const c of s.chunks){if(c.seq<=cursor)continue;if(total+c.length>MAX_READ&&chunks.length)break;chunks.push(c.data);total+=c.length;cursor=c.seq;}
        return send(200,{cursor,gap,data:chunks.join(""),exit:cursor===s.seq?s.exit:null});
      }
      if(!action&&method==="DELETE"){remove(s);return send(200,{ok:true});}
      if(method!=="POST"||!action)throw error(405,"Unsupported method");
      const data=await body(req);
      if(closing||sessions.get(s.id)!==s||s.exit!==null)throw error(409,"Terminal session is not running");
      if(action==="input"){
        if(typeof data?.data!=="string"||size(data.data)>MAX_INPUT||typeof data.binary!=="boolean"||(data.binary&&/[^\x00-\xff]/.test(data.data)))throw error(400,"Invalid terminal input");
        s.pty.write(data.binary?Buffer.from(data.data,"latin1"):data.data);
      }else{
        const {cols,rows}=dimensions(data);
        if(cols!==s.cols||rows!==s.rows){s.pty.resize(cols,rows);s.cols=cols;s.rows=rows;}
      }
      s.touched=Date.now();return send(200,{ok:true});
    }catch(e){send(e.status||500,{error:e.status?e.message:"Terminal operation failed: "+String(e.message).slice(0,1000)});}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  const reap=setInterval(()=>{for(const s of sessions.values())if(Date.now()-s.touched>idleMs)remove(s);},Math.min(30000,idleMs));reap.unref();
  async function close(){
    if(closing)return;closing=true;clearInterval(reap);
    for(const s of sessions.values())remove(s);
    server.closeAllConnections();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
  return {server,close};
}
export async function main(){
  const host=process.env.CW_TERMINAL_HOST||"127.0.0.1",port=Number(process.env.CW_TERMINAL_PORT||"31990");
  if(!["127.0.0.1","::1"].includes(host))throw Error("Terminal helper must bind loopback; use an authenticated TLS proxy or SSH tunnel");
  if(!Number.isInteger(port)||port<0||port>65535)throw Error("Invalid terminal port");
  const {server,close}=createTerminalServer({token:process.env.CW_TERMINAL_TOKEN,root:process.env.CW_TERMINAL_ROOT});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,host,resolve);});
  console.log(JSON.stringify({protocol:1,port:server.address().port}));
  let shuttingDown=false;
  const shutdown=()=>{if(shuttingDown)return;shuttingDown=true;void close().finally(()=>{setTimeout(()=>process.exit(0),1500);});};
  process.once("SIGINT",shutdown);process.once("SIGTERM",shutdown);
  if(process.env.CW_TERMINAL_PARENT==="1"){process.stdin.resume();process.stdin.once("end",shutdown);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.message);process.exitCode=1;});
