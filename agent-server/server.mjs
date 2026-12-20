import {createServer} from "node:http";
import {spawn} from "node:child_process";
import {createHash,randomUUID,timingSafeEqual} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {fileURLToPath} from "node:url";

const MAX_FILE=256*1024,MAX_TOTAL=2*1024*1024,MAX_FILES=64,MAX_BODY=5*1024*1024,MAX_SESSIONS=8;
const MAX_RPC=4*1024*1024,MAX_HISTORY=1024*1024,IDLE=8*60*60*1000;
export const CLIENT_INFO={name:"compressed-obsidian",title:"Compressed Workspace",version:"0.16.20"};
const hash=text=>createHash("sha256").update(text,"utf8").digest("hex");
const text=(value,max=2000)=>typeof value==="string"?value.slice(0,max):"";
const err=message=>Object.assign(new Error(message),{status:400});
const missing=()=>Object.assign(new Error("Session not found"),{status:404});
const bytes=value=>Buffer.byteLength(value,"utf8");
const own=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key);
const safeId=id=>typeof id==="string"&&/^[a-zA-Z0-9_-]{1,80}$/.test(id);
export function safeNotePath(value){
  return typeof value==="string"&&value.length>3&&value.length<=1024&&/\.md$/i.test(value)&&value.split("/").every(p=>p.length>0&&p.length<=200&&!p.startsWith(".")&&!/[\\:*?"<>|\x00-\x1f]/.test(p)&&!/[ .]$/.test(p)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
}
function relativeInside(root,absolute){
  if(typeof absolute!=="string"||absolute.length>8192||!path.isAbsolute(absolute))throw err("Absolute workspace path required");
  const relative=path.relative(root,path.resolve(absolute));
  if(!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))throw err("Outside the agent workspace");
  return relative.split(path.sep).join("/");
}
async function safeFile(root,relative,create=false){
  const parts=relative.split("/");
  if(parts.some(p=>!p||p==="."||p===".."||p.includes("\\")||p.includes("\0")))throw err("Invalid workspace path");
  let current=root;
  // Do not follow a staged symlink, including a symlinked parent directory.
  // The agent process is a trusted local executable, not an OS sandbox.
  const statRoot=await fs.lstat(root);
  if(!statRoot.isDirectory()||statRoot.isSymbolicLink())throw err("Invalid workspace root");
  for(let i=0;i<parts.length;i++){
    current=path.join(current,parts[i]);
    const final=i===parts.length-1;
    const stat=await fs.lstat(current).catch(e=>{if(e.code==="ENOENT")return undefined;throw e;});
    if(!stat){
      if(!create)return undefined;
      if(!final)await fs.mkdir(current,{mode:0o700});
      continue;
    }
    if(stat.isSymbolicLink()||(!final&&!stat.isDirectory())||(final&&(!stat.isFile()||stat.nlink!==1)))throw err("Non-regular workspace file");
  }
  return current;
}
async function readFile(root,relative){
  const filename=await safeFile(root,relative);
  if(!filename)return undefined;
  const stat=await fs.stat(filename);
  if(stat.size>MAX_FILE)throw err("Workspace note exceeds 256 KiB");
  return new TextDecoder("utf-8",{fatal:true}).decode(await fs.readFile(filename));
}
async function writeFile(root,relative,value){
  if(typeof value!=="string"||bytes(value)>MAX_FILE)throw err("Workspace note exceeds 256 KiB");
  const filename=await safeFile(root,relative,true);
  await fs.writeFile(filename,value,{encoding:"utf8",mode:0o600});
}
function validateFiles(value){
  if(!Array.isArray(value)||value.length>MAX_FILES)throw err("At most 64 notes may be shared");
  const files=new Map(),folded=new Set();let total=0;
  for(const f of value){
    if(!f||!safeNotePath(f.path)||typeof f.text!=="string"||bytes(f.text)>MAX_FILE||folded.has(f.path.toLowerCase()))throw err("Invalid, duplicate, or oversized shared note");
    total+=bytes(f.text);if(total>MAX_TOTAL)throw err("Shared notes exceed 2 MiB");
    folded.add(f.path.toLowerCase());
    files.set(f.path,{path:f.path,text:f.text,title:text(f.title,240)||f.path.split("/").pop(),resourceId:text(f.resourceId,200),virtualPath:text(f.virtualPath,1000)});
  }
  return files;
}
function cleanProfiles(raw){
  if(!raw||typeof raw!=="object"||Array.isArray(raw))throw err("Invalid agent profiles");
  const result=new Map();
  for(const [id,p] of Object.entries(raw)){
    if(!safeId(id)||!p||typeof p.command!=="string"||!p.command||p.command.length>2048||/[\x00-\x1f]/.test(p.command)||!Array.isArray(p.args)||p.args.length>32||p.args.some(a=>typeof a!=="string"||a.length>8192||a.includes("\0")))throw err("Invalid configured ACP profile");
    result.set(id,{id,name:text(p.name,80)||id,command:p.command,args:p.args,kind:text(p.kind,30),packageName:text(p.packageName,100)});
  }
  if(!result.size||result.size>20)throw err("Configure between 1 and 20 ACP profiles");
  return result;
}
export const defaultProfiles={
  claude:{name:"Claude Code",kind:"claude",command:"claude-agent-acp",args:[],packageName:"@agentclientprotocol/claude-agent-acp"},
  codex:{name:"Codex",kind:"codex",command:"codex-acp",args:[],packageName:"@agentclientprotocol/codex-acp"},
  opencode:{name:"OpenCode",command:"opencode",args:["acp"]}
};
async function executable(profile){
  // Windows npm shims are batch scripts. Resolve installed package entrypoints
  // and invoke their JS with Node rather than constructing a shell command.
  if(profile.packageName&&process.platform==="win32"&&!path.isAbsolute(profile.command)){
    const roots=[process.env.APPDATA&&path.join(process.env.APPDATA,"npm","node_modules"),process.env.npm_config_prefix&&path.join(process.env.npm_config_prefix,"node_modules"),path.join(path.dirname(process.execPath),"node_modules")].filter(Boolean);
    for(const root of roots){
      try{
        const dir=path.join(root,profile.packageName),manifest=JSON.parse(await fs.readFile(path.join(dir,"package.json"),"utf8"));
        const bin=typeof manifest.bin==="string"?manifest.bin:manifest.bin?.[profile.command];
        if(typeof bin!=="string")continue;
        const entry=path.resolve(dir,bin);relativeInside(dir,entry);await fs.access(entry);
        return {command:process.execPath,args:[entry,...profile.args]};
      }catch{}
    }
  }
  return {command:profile.command,args:profile.args};
}
function safeDetail(value){
  if(value===undefined||value===null)return "";
  try{return typeof value==="string"?value:JSON.stringify(value,null,2);}catch{return "";}
}
class AgentSession{
  constructor(id,namespace,profile,root,onClose){
    Object.assign(this,{id,namespace,profile,root,onClose,status:"starting",created:Date.now(),touched:Date.now(),revision:1,sessionId:null,serial:0,pending:new Map(),permissions:new Map(),files:new Map(),changes:[],messages:[],tools:new Map(),plan:[],configs:[],commands:[],lastError:"",buffer:"",closed:false,terminated:false,scanning:false,locked:false,workspaceVersion:0,toolDetails:new Map(),stableChanges:new Map(),claims:new Map()});
  }
  bump(){this.revision++;this.touched=Date.now();}
  summary(){return {id:this.id,namespace:this.namespace,agent:this.profile.id,agentName:this.profile.name,status:this.status,created:this.created,updated:this.touched,title:this.messages.find(x=>x.role==="user")?.text.slice(0,80)||this.profile.name};}
  view(since){
    if(since===this.revision)return {revision:this.revision,unchanged:true};
    return {...this.summary(),revision:this.revision,error:this.lastError,messages:this.messages,tools:[...this.tools.values()],plan:this.plan,configs:this.configs,commands:this.commands,permissions:[...this.permissions.values()].map(p=>({id:p.id,tool:p.tool,options:p.options,tooLarge:p.tooLarge})),files:[...this.files.values()].map(({path,title,resourceId,virtualPath})=>({path,title,resourceId,virtualPath})),changes:this.changes.map(c=>({...c,claimed:[...this.claims.values()].some(p=>p.change.path===c.path&&p.expires>Date.now())}))};
  }
  append(role,value){
    if(!value)return;
    const last=this.messages.at(-1);
    if(last?.role===role&&(role==="assistant"||role==="thought"))last.text+=value;
    else this.messages.push({id:randomUUID(),role,text:value});
    // Bounded in-memory transcript; never persist provider auth or raw stderr.
    while(this.messages.length>500||this.messages.length>1&&this.messages.reduce((n,m)=>n+bytes(m.text),0)>MAX_HISTORY)this.messages.shift();
    const tail=this.messages.at(-1);if(tail&&bytes(tail.text)>MAX_HISTORY)tail.text=tail.text.slice(-MAX_HISTORY/4);
    this.bump();
  }
  send(message){
    if(this.closed||!this.child?.stdin.writable)throw Error("Agent is not running");
    const raw=JSON.stringify({jsonrpc:"2.0",...message})+"\n";
    if(bytes(raw)>MAX_RPC)throw Error("ACP message too large");
    this.child.stdin.write(raw);
  }
  request(method,params,timeout=45000){
    const id=++this.serial;
    return new Promise((resolve,reject)=>{
      const timer=timeout?setTimeout(()=>{this.pending.delete(id);reject(Error("ACP "+method+" timed out"));},timeout):undefined;
      this.pending.set(id,{resolve,reject,timer});
      try{this.send({id,method,params});}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }
  fail(error){
    if(this.closed)return;
    this.lastError=text(error?.message||String(error),3000);
    this.status="error";this.bump();
  }
  update(update){
    const type=update?.sessionUpdate;
    if(type==="agent_message_chunk"||type==="agent_thought_chunk"){
      if(update.content?.type==="text")this.append(type==="agent_message_chunk"?"assistant":"thought",text(update.content.text,MAX_RPC));
    }else if(type==="tool_call"||type==="tool_call_update"){
      if(typeof update.toolCallId!=="string")return;
      const id=update.toolCallId,old=this.tools.get(id)||{id,title:"Tool",status:"pending",kind:"other",detail:""};
      const full={...this.toolDetails.get(id)};
      for(const field of ["title","name","kind","locations","rawInput","rawOutput","content"])if(update[field]!==undefined&&update[field]!==null)full[field]=update[field];
      const fullDetail=safeDetail(full),detail=fullDetail||undefined;
      // Store bounded full details for permission review, not just the
      // latest tool_update fragment (which can omit the command entirely).
      this.toolDetails.set(id,bytes(fullDetail)>128000?{truncated:true}:full);
      this.tools.set(id,{...old,...(typeof update.title==="string"?{title:text(update.title,1000)}:{}),...(typeof update.status==="string"?{status:text(update.status,80)}:{}),...(typeof update.kind==="string"?{kind:text(update.kind,80)}:{}),...(detail!==undefined?{detail:detail.slice(0,24000)}:{})});
      while(this.tools.size>100){const first=this.tools.keys().next().value;this.tools.delete(first);this.toolDetails.delete(first);}
      this.bump();
      void this.scan();
    }else if(type==="plan"){
      this.plan=Array.isArray(update.entries)?update.entries.slice(0,50).map(e=>({content:text(e.content,2000),status:text(e.status,80)})):[];this.bump();
    }else if(type==="config_option_update"){
      this.setConfigs(update.configOptions);this.bump();
    }else if(type==="available_commands_update"){
      this.commands=(Array.isArray(update.availableCommands)?update.availableCommands:[]).slice(0,100).map(c=>({name:text(c.name,100),description:text(c.description,500)}));this.bump();
    }
  }
  setConfigs(options){
    if(!Array.isArray(options))return;
    // Display only model/effort options. Never expose permission bypass,
    // sandbox weakening, or auto-approval settings through this bridge.
    this.configs=options.filter(o=>o?.type==="select"&&["model","thought_level","reasoning_effort","model_config"].includes(o.category)&&!/(?:permission|sandbox|approv|bypass)/i.test(o.id+" "+o.name)).slice(0,12).map(o=>({
      id:text(o.id,100),name:text(o.name,100),currentValue:text(o.currentValue,200),
      options:(Array.isArray(o.options)?o.options:[]).flatMap(v=>Array.isArray(v.options)?v.options:[v]).filter(v=>typeof v.value==="string").slice(0,100).map(v=>({value:text(v.value,200),name:text(v.name,200)||text(v.value,200)}))
    }));
  }
  async incoming(msg){
    if(this.closed||msg?.jsonrpc!=="2.0")return;
    if(!msg.method&&own(msg,"id")){
      const pending=this.pending.get(msg.id);if(!pending)return;
      this.pending.delete(msg.id);clearTimeout(pending.timer);
      if(msg.error)pending.reject(Error(text(msg.error.message,2500)||"ACP request failed"));else pending.resolve(msg.result);
      return;
    }
    if(msg.method==="session/update"){
      if(!this.sessionId||msg.params?.sessionId===this.sessionId)this.update(msg.params?.update);
      return;
    }
    if(!own(msg,"id"))return;
    const id=msg.id,params=msg.params||{};
    const reply=result=>this.send({id,result}),reject=message=>this.send({id,error:{code:-32602,message}});
    try{
      if(params.sessionId!==this.sessionId||!this.sessionId){reject("Unknown session");return;}
      if(msg.method==="session/request_permission"){
        if(this.status!=="running"||this.permissions.size>=20){reply({outcome:{outcome:"cancelled"}});return;}
        const prior=this.toolDetails.get(params.toolCall?.toolCallId)||{},detail=safeDetail({...prior,...params.toolCall}),key=randomUUID();
        const options=(Array.isArray(params.options)?params.options:[]).filter(o=>["allow_once","reject_once","reject_always"].includes(o.kind)&&typeof o.optionId==="string").slice(0,12).map(o=>({id:o.optionId,name:text(o.name,200),kind:o.kind}));
        const tooLarge=bytes(detail)>64000||prior.truncated===true||!(params.toolCall?.rawInput!==undefined||params.toolCall?.content?.length||params.toolCall?.locations?.length||prior.rawInput!==undefined||prior.content?.length||prior.locations?.length);
        const safeOptions=tooLarge?options.filter(o=>o.kind!=="allow_once"):options;
        this.permissions.set(key,{id:key,rpcId:id,tool:detail.slice(0,64000),options:safeOptions,tooLarge});this.bump();return;
      }
      if(msg.method==="fs/read_text_file"||msg.method==="fs/write_text_file"){
        const relative=relativeInside(this.root,params.path);
        if(!relative.startsWith("vault/")||!safeNotePath(relative.slice(6)))throw err("Only shared workspace Markdown notes are accessible through the client filesystem");
        if(msg.method==="fs/read_text_file"){
          const value=await readFile(this.root,relative);if(value===undefined)throw err("Note not found");
          if(params.line!==undefined||params.limit!==undefined){
            const from=Math.max(0,Math.floor(Number(params.line)||1)-1),limit=Math.max(0,Math.floor(Number(params.limit)||MAX_FILE));
            reply({content:value.split("\n").slice(from,from+limit).join("\n")});
          }else reply({content:value});
        }else{
          if(this.status!=="running")throw err("No active prompt");
          await writeFile(this.root,relative,params.content);reply({});void this.scan();
        }
        return;
      }
      this.send({id,error:{code:-32601,message:"Unsupported client method"}});
    }catch(error){try{reject(text(error.message,500)||"Workspace request rejected");}catch{}}
  }
  async start(){
    try{
      const exec=await executable(this.profile);
      if(this.closed)return;
      const env={...process.env};delete env.CW_AGENT_TOKEN;delete env.CW_AGENT_PROFILES;delete env.CW_AGENT_PORT;delete env.CW_AGENT_HOST;
      const child=this.child=spawn(exec.command,exec.args,{cwd:this.root,env,stdio:["pipe","pipe","pipe"],windowsHide:true,detached:process.platform!=="win32",shell:false});
      child.stdout.setEncoding("utf8");
      child.stdout.on("data",chunk=>{
        if(this.closed)return;
        this.buffer+=chunk;
        let split;
        while((split=this.buffer.indexOf("\n"))>=0){
          const line=this.buffer.slice(0,split);this.buffer=this.buffer.slice(split+1);
          if(bytes(line)>MAX_RPC){this.terminate("Oversized ACP response");return;}
          if(!line.trim())continue;
          let msg;try{msg=JSON.parse(line);}catch{this.terminate("Agent did not speak ACP JSON-RPC");return;}
          void this.incoming(msg).catch(()=>this.terminate("ACP message handling failed"));
        }
        if(bytes(this.buffer)>MAX_RPC)this.terminate("Oversized ACP response");
      });
      child.stderr.resume(); // do not log potentially sensitive provider output
      child.stdin.on("error",()=>{if(!this.closed)this.terminate("Agent input closed");});
      child.on("error",e=>this.terminate(e.code==="ENOENT"?"ACP adapter is not installed on the runner. Install it and reconnect.":"Could not start the configured ACP adapter"));
      child.on("exit",(code,signal)=>{if(!this.closed)this.terminate("ACP adapter exited ("+(code??signal??"unknown")+")");});
      const init=await this.request("initialize",{protocolVersion:1,clientCapabilities:{fs:{readTextFile:true,writeTextFile:true},terminal:false},clientInfo:CLIENT_INFO});
      if(init?.protocolVersion!==1)throw Error("ACP protocol v1 is required");
      const result=await this.request("session/new",{cwd:this.root,mcpServers:[],...(this.profile.kind==="claude"?{_meta:{claudeCode:{options:{allowDangerouslySkipPermissions:false}}}}:{})});
      if(typeof result?.sessionId!=="string"||!result.sessionId)throw Error("Agent did not create a session");
      if(this.closed)return;
      this.sessionId=result.sessionId;this.setConfigs(result.configOptions);this.status="ready";this.bump();
      this.scanner=setInterval(()=>{if(!this.closed&&!this.locked)void this.scan();},750);this.scanner.unref?.();
    }catch(error){this.terminate((error?.message||String(error))+" — authenticate/install the adapter on the runner if needed.");}
  }
  async context(incoming){
    // Never overwrite staged agent changes with another device's version.
    // First validate every file, then mutate the isolated workspace.
    if(this.files.size+ [...incoming.keys()].filter(p=>!this.files.has(p)).length>MAX_FILES)throw err("Session context exceeds 64 notes");
    const lower=new Map([...this.files.keys()].map(p=>[p.toLowerCase(),p]));
    const next=new Map(this.files);
    for(const [p,f] of incoming){
      if(lower.has(p.toLowerCase())&&lower.get(p.toLowerCase())!==p)throw err("Conflicting note paths");
      const previous=this.files.get(p),staged=await readFile(this.root,"vault/"+p);
      if(previous?staged!==previous.text&&staged!==f.text:staged!==undefined&&staged!==f.text)throw err("Review pending agent edits before refreshing "+p);
      next.set(p,f);
    }
    if([...next.values()].reduce((n,f)=>n+bytes(f.text),0)>MAX_TOTAL)throw err("Session context exceeds 2 MiB");
    for(const [p,f] of incoming)await writeFile(this.root,"vault/"+p,f.text);
    this.files=next;this.workspaceVersion++;
    await fs.writeFile(path.join(this.root,"CW_CONTEXT.json"),JSON.stringify([...next.values()].map(({path,title,resourceId,virtualPath})=>({file:"vault/"+path,title,resourceId,virtualPath})),null,2),{mode:0o600});
    this.bump();
  }
  async prompt(value,incoming){
    this.expireClaims();
    if(this.status!=="ready"||this.locked||this.claims.size)throw err("Agent is not ready or a note review is in progress");
    if(typeof value!=="string"||!value.trim()||bytes(value)>64000)throw err("Enter a prompt up to 64 KiB");
    this.locked=true;
    try{await this.context(incoming);this.status="running";this.lastError="";this.plan=[];this.append("user",value);}
    finally{this.locked=false;}
    const prompt=[{type:"text",text:value}];
    // Paths/titles are data in the staged manifest, not host shell arguments.
    prompt.push({type:"text",text:"Workspace context: read CW_CONTEXT.json for the explicitly shared note paths and virtual titles. Work in vault/ in this staged directory. Edits are proposals reviewed in Obsidian. Do not assume access to the original vault."});
    void this.request("session/prompt",{sessionId:this.sessionId,prompt},0).then(async result=>{
      if(this.closed)return;
      if(this.status==="error")return;
      clearTimeout(this.cancelTimer);this.cancelTimer=undefined;this.cancelPermissions();this.status="ready";
      if(result?.stopReason&&result.stopReason!=="end_turn")this.append("status","Turn ended: "+text(result.stopReason,80));
      await this.scan();this.bump();
    }).catch(error=>{
      if(this.closed)return;
      clearTimeout(this.cancelTimer);this.cancelTimer=undefined;this.cancelPermissions();
      if(this.status!=="error"){this.status="ready";this.lastError=text(error.message,2500);this.bump();}
      void this.scan();
    });
  }
  permission(id,option){
    const p=this.permissions.get(id);if(!p)throw err("Permission request is no longer pending");
    if(option!==null&&!p.options.some(o=>o.id===option))throw err("Unknown permission choice");
    this.send({id:p.rpcId,result:{outcome:option===null?{outcome:"cancelled"}:{outcome:"selected",optionId:option}}});
    this.permissions.delete(id);this.bump();
  }
  cancelPermissions(){
    for(const p of this.permissions.values())try{this.send({id:p.rpcId,result:{outcome:{outcome:"cancelled"}}});}catch{}
    this.permissions.clear();
  }
  cancel(){
    if(this.status!=="running"&&this.status!=="stopping")throw err("No active turn");
    if(this.status==="stopping")return;
    this.status="stopping";this.cancelPermissions();
    this.send({method:"session/cancel",params:{sessionId:this.sessionId}});this.bump();
    this.cancelTimer=setTimeout(()=>this.terminate("Agent did not acknowledge cancellation; process stopped"),15000);
    this.cancelTimer.unref?.();
  }
  async config(id,value){
    if(this.status!=="ready"||this.locked)throw err("Agent is not ready");
    const option=this.configs.find(o=>o.id===id);
    if(!option?.options.some(o=>o.value===value))throw err("Unknown model or reasoning option");
    this.locked=true;
    try{const result=await this.request("session/set_config_option",{sessionId:this.sessionId,configId:id,value});this.setConfigs(result?.configOptions);this.bump();}
    finally{this.locked=false;}
  }
  async scan(){
    if(this.closed||this.scanning||this.locked)return;
    this.scanning=true;const version=this.workspaceVersion;
    try{
      const current=new Map(),base=this.files,root=path.join(this.root,"vault");let total=0,visited=0;
      const walk=async(dir,relative="",depth=0)=>{
        if(depth>20)throw err("Workspace tree too deep");
        const stat=await fs.lstat(dir).catch(e=>{if(e.code==="ENOENT")return undefined;throw e;});
        if(!stat||!stat.isDirectory()||stat.isSymbolicLink())return;
        const handle=await fs.opendir(dir);
        for await(const e of handle){
          if(++visited>1000)throw err("Agent workspace contains too many entries");
          if(e.name.startsWith("."))continue;
          const rel=relative?relative+"/"+e.name:e.name,full=path.join(dir,e.name);
          if(e.isSymbolicLink())continue;
          if(e.isDirectory())await walk(full,rel,depth+1);
          else if(e.isFile()&&safeNotePath(rel)){
            const content=await readFile(this.root,"vault/"+rel);
            if(content===undefined)continue;
            total+=bytes(content);if(current.size>=MAX_FILES||total>MAX_TOTAL)throw err("Agent changes exceed 64 notes / 2 MiB");
            current.set(rel,content);
          }
        }
      };
      await walk(root);
      const changes=[];
      for(const p of new Set([...base.keys(),...current.keys()])){
        const before=base.get(p)?.text??null,after=current.get(p)??null;
        if(before===after)continue;
        const id=hash(JSON.stringify([p,before,after])),observed=this.stableChanges.get(p);
        const since=observed?.id===id?observed.since:Date.now();
        changes.push({id,path:p,title:base.get(p)?.title||p,resourceId:base.get(p)?.resourceId||"",base:before,next:after,stable:this.status!=="running"&&this.status!=="stopping"||Date.now()-since>=650});
      }
      if(!this.closed&&!this.locked&&this.workspaceVersion===version){
        const now=Date.now();
        this.stableChanges=new Map(changes.map(c=>[c.path,{id:c.id,since:this.stableChanges.get(c.path)?.id===c.id?this.stableChanges.get(c.path).since:now}]));
        if(JSON.stringify(changes)!==JSON.stringify(this.changes)){this.changes=changes;this.bump();}
      }
    }catch(error){if(!this.closed&&this.lastError!==error.message){this.lastError=text(error.message,1000);this.bump();}}
    finally{this.scanning=false;}
  }
  expireClaims(){
    let changed=false;for(const [id,claim] of this.claims)if(claim.expires<=Date.now()){this.claims.delete(id);changed=true;}
    if(changed)this.bump();
  }
  async claim(id){
    this.expireClaims();
    if(this.status==="starting"||this.status==="stopping"||this.locked)throw err("The runner is busy; refresh and try again");
    this.locked=true;
    try{
      const change=this.changes.find(c=>c.id===id);
      if(!change||change.next===null||!change.stable||[...this.claims.values()].some(p=>p.change.path===change.path))throw err("The change is not stable or is being reviewed on another device");
      const current=await readFile(this.root,"vault/"+change.path)??null,before=this.files.get(change.path)?.text??null;
      if(hash(JSON.stringify([change.path,before,current]))!==id)throw err("Staged file changed; refresh the review");
      const lease=randomUUID();this.claims.set(lease,{change:{...change},expires:Date.now()+90000});this.bump();return {lease};
    }finally{this.locked=false;}
  }
  async finishClaim(lease,applied){
    this.expireClaims();
    if(typeof applied!=="boolean"||this.locked)throw err("Invalid review completion");
    const claim=this.claims.get(lease);if(!claim)throw err("Review lease expired or was completed");
    this.locked=true;
    try{
      const change=claim.change,before=this.files.get(change.path)?.text??null;
      if(before!==change.base)throw err("The shared baseline changed");
      if(applied){
        const old=this.files.get(change.path);
        this.files.set(change.path,{path:change.path,title:old?.title||change.title,virtualPath:old?.virtualPath||"",resourceId:old?.resourceId||"",text:change.next});
        this.workspaceVersion++;this.changes=this.changes.filter(x=>x.path!==change.path);
      }
      this.claims.delete(lease);this.bump();
    }finally{this.locked=false;}
    await this.scan();
  }
  async review(id,accept){
    // Only rejection is permitted here. Accept uses a review lease, so a
    // new edit during a running turn cannot invalidate an already-applied
    // version or let two devices approve the same change simultaneously.
    this.expireClaims();
    if(accept)throw err("Accept a change using a review lease");
    if(this.status==="running"||this.status==="stopping"||this.locked)throw err("Wait for the turn to end before rejecting changes");
    this.locked=true;
    try{
      const change=this.changes.find(x=>x.id===id);if(!change||[...this.claims.values()].some(p=>p.change.path===change.path))throw err("Change is no longer current or is being reviewed");
      const current=await readFile(this.root,"vault/"+change.path)??null;
      const before=this.files.get(change.path)?.text??null;
      if(hash(JSON.stringify([change.path,before,current]))!==id)throw err("Staged file changed; refresh the review");
      if(before===null){
        const filename=await safeFile(this.root,"vault/"+change.path);
        if(filename)await fs.unlink(filename);
      }else await writeFile(this.root,"vault/"+change.path,before);
      this.workspaceVersion++;this.changes=this.changes.filter(x=>x.id!==id);this.bump();
    }finally{this.locked=false;}
    await this.scan();
  }
  terminate(message){
    if(this.closed||this.terminated)return;this.terminated=true;
    clearTimeout(this.cancelTimer);clearInterval(this.scanner);this.cancelPermissions();
    this.fail(Error(message));
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error(message));}this.pending.clear();
    this.kill();void this.scan();
  }
  kill(){
    if(!this.child?.pid)return;
    try{if(process.platform!=="win32")process.kill(-this.child.pid,"SIGTERM");else this.child.kill();}catch{}
    const child=this.child;
    const force=setTimeout(()=>{try{if(process.platform!=="win32")process.kill(-child.pid,"SIGKILL");else if(child.exitCode===null)child.kill("SIGKILL");}catch{}},1500);force.unref?.();
  }
  async close(){
    if(this.closed)return;
    this.cancelPermissions();this.closed=true;clearTimeout(this.cancelTimer);clearInterval(this.scanner);this.kill();
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error("Agent session closed"));}this.pending.clear();
    await fs.rm(this.root,{recursive:true,force:true,maxRetries:3}).catch(()=>{});this.onClose();
  }
}
async function body(req){
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)throw Object.assign(Error("Request too large"),{status:413});chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}");}catch{throw err("Invalid JSON request");}
}
function sameToken(auth,token){
  const got=Buffer.from(auth||"","utf8"),expected=Buffer.from("Bearer "+token,"utf8");
  return got.length===expected.length&&timingSafeEqual(got,expected);
}
export function createAgentServer({token,profiles=defaultProfiles,root=os.tmpdir()}={}){
  if(typeof token!=="string"||token.length<32||token.length>512||/[\s\x00-\x1f]/.test(token))throw Error("CW_AGENT_TOKEN must be a strong random token of at least 32 characters");
  const configured=cleanProfiles(profiles),sessions=new Map();let closing=false,creating=0;
  const server=createServer(async(req,res)=>{
    res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Cache-Control","no-store");res.setHeader("X-Content-Type-Options","nosniff");
    const send=(status,value)=>{if(!res.writableEnded){res.statusCode=status;res.end(JSON.stringify(value));}};
    try{
      if(!sameToken(req.headers.authorization,token)){send(401,{error:"Authentication required"});return;}
      if(closing)throw err("Runner is shutting down");
      const url=new URL(req.url,"http://localhost"),route=url.pathname.replace(/\/$/,"");
      const method=req.method;
      if(route==="/v1/health"&&method==="GET"){send(200,{protocol:1,version:CLIENT_INFO.version,agents:[...configured.values()].map(({id,name})=>({id,name}))});return;}
      if(route==="/v1/sessions"&&method==="GET"){
        const namespace=url.searchParams.get("namespace");if(!safeId(namespace))throw err("Invalid workspace namespace");
        send(200,{sessions:[...sessions.values()].filter(s=>s.namespace===namespace).map(s=>s.summary()).sort((a,b)=>b.updated-a.updated)});return;
      }
      if(route==="/v1/sessions"&&method==="POST"){
        const data=await body(req),profile=configured.get(data.agent);
        if(!profile||!safeId(data.namespace)||data.namespace!==url.searchParams.get("namespace"))throw err("Choose a configured agent and workspace namespace");
        if(sessions.size+creating>=MAX_SESSIONS)throw err("Runner session limit reached; close an unused session");
        const files=validateFiles(data.files??[]);
        creating++;
        let dir;
        try{
          await fs.mkdir(root,{recursive:true,mode:0o700});dir=await fs.realpath(await fs.mkdtemp(path.join(root,"cw-agent-")));
          const rules="You are collaborating with the user's Obsidian vault through Compressed Obsidian. Work only on explicitly shared Markdown files in vault/. CW_CONTEXT.json maps physical staged paths to logical titles and virtual folders. Preserve Obsidian wikilinks, YAML properties and Markdown. Do not modify hidden files, agent rules or configuration. New Markdown notes may be proposed in vault/. Deletions are not applied. Changes require review in Obsidian. Do not assume this directory is the original vault. Do not use Obsidian CLI to modify a real vault outside this staging workspace.\n";
          await fs.writeFile(path.join(dir,"AGENTS.md"),rules,{mode:0o600});await fs.writeFile(path.join(dir,"CLAUDE.md"),rules,{mode:0o600});await fs.mkdir(path.join(dir,"vault"),{mode:0o700});
          const id=randomUUID(),session=new AgentSession(id,data.namespace,profile,dir,()=>sessions.delete(id));
          await session.context(files);sessions.set(id,session);void session.start();send(201,session.summary());
        }catch(error){if(dir)await fs.rm(dir,{recursive:true,force:true});throw error;}
        finally{creating--;}
        return;
      }
      const match=/^\/v1\/sessions\/([a-z0-9-]+)(?:\/([a-z-]+))?$/.exec(route);
      if(!match){send(404,{error:"Unknown endpoint"});return;}
      const session=sessions.get(match[1]);if(!session||session.namespace!==url.searchParams.get("namespace"))throw missing();
      const action=match[2]||"";
      if(!action&&method==="GET"){session.expireClaims();send(200,session.view(Number(url.searchParams.get("since"))||0));return;}
      if(!action&&method==="DELETE"){await session.close();send(200,{ok:true});return;}
      if(method!=="POST"){send(405,{error:"Unsupported method"});return;}
      const data=await body(req);
      if(action==="prompt")await session.prompt(data.text,validateFiles(data.files??[]));
      else if(action==="permission")session.permission(data.id,data.option??null);
      else if(action==="cancel")session.cancel();
      else if(action==="config")await session.config(data.id,data.value);
      else if(action==="claim"){send(200,await session.claim(data.id));return;}
      else if(action==="finish-claim")await session.finishClaim(data.lease,data.applied);
      else if(action==="review"){if(typeof data.accept!=="boolean")throw err("Invalid review decision");await session.review(data.id,data.accept);}
      else{send(404,{error:"Unknown action"});return;}
      send(200,{ok:true});
    }catch(error){send(error.status||500,{error:error.status?text(error.message,2000):"Runner operation failed: "+text(error.message,1000)});}
  });
  server.requestTimeout=60000;server.headersTimeout=15000;server.maxRequestsPerSocket=1000;
  const reap=setInterval(()=>{for(const s of sessions.values())if(s.status!=="running"&&s.status!=="stopping"&&Date.now()-s.touched>IDLE)void s.close();},60000);reap.unref?.();
  async function close(){if(closing)return;closing=true;clearInterval(reap);await Promise.all([...sessions.values()].map(s=>s.close()));server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  return {server,close};
}
export async function main(){
  const profiles=process.env.CW_AGENT_PROFILES?JSON.parse(process.env.CW_AGENT_PROFILES):defaultProfiles;
  const {server,close}=createAgentServer({token:process.env.CW_AGENT_TOKEN,profiles,root:process.env.CW_AGENT_ROOT||os.tmpdir()});
  const host=process.env.CW_AGENT_HOST||"127.0.0.1",port=Number(process.env.CW_AGENT_PORT||"31989");
  if(!Number.isSafeInteger(port)||port<0||port>65535)throw Error("Invalid runner port");
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,host,resolve);});
  console.log(JSON.stringify({protocol:1,port:server.address().port}));
  const shutdown=()=>void close().finally(()=>process.exit(0));
  process.once("SIGINT",shutdown);process.once("SIGTERM",shutdown);
  // A desktop-owned runner dies when its parent closes stdin. Standalone
  // runners do not depend on the presence of a connected Obsidian client.
  if(process.env.CW_AGENT_PARENT==="1"){process.stdin.resume();process.stdin.once("end",shutdown);}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.message);process.exitCode=1;});
