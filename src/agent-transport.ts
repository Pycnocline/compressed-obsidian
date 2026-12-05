import {App,Platform,requestUrl} from "obsidian";
import {agentEndpoint,agentSecretId,validAgentNamespace,validAgentToken,nativeSettings,nativeSecretId,automaticAgentNamespace,type AgentSettings,type AgentNote,type AgentNoteRef,type AgentState,type AgentSummary,type AgentProvider} from "./agent-config";
import {unzipSync} from "fflate";
import terminalSource from "../agent-server/terminal-server.mjs?raw";
import ptyPayloads from "../agent-server/pty-payloads?raw";
import runnerSource from "../agent-server/server.mjs?raw";
import {tr} from "./settings";
import {NativeAgentRuntime} from "./agent-native";

export type Connection={url:string;token:string;namespace:string};
type NodeRequire=(module:string)=>any;
const nodeRequire=()=>Platform.isDesktopApp&&!(document.body.classList.contains("is-mobile"))?(window as unknown as {require?:NodeRequire}).require:undefined;
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
export class LocalAgentRunner{
  private child:any;private dir?:string;private current?:Connection;private starting?:Promise<Connection>;private disposed=false;
  constructor(private readonly terminalRoot?:string){}
  get available(){return !!nodeRequire();}
  async connect(){
    if(this.disposed)throw Error("Runner disposed");
    if(this.current&&this.child?.exitCode===null&&!this.child?.killed)return this.current;
    if(!this.starting)this.starting=this.start().finally(()=>{this.starting=undefined;});
    return this.starting;
  }
  private async start():Promise<Connection>{
    const req=nodeRequire();if(!req)throw Error(tr("Mobile requires a trusted remote agent runner.","手机端需要连接可信的远程智能体运行端。"));
    const fs=req("node:fs/promises"),path=req("node:path"),os=req("node:os"),cp=req("node:child_process"),proc=req("node:process");
    const dirs=proc.platform==="win32"?[proc.env.APPDATA&&path.join(proc.env.APPDATA,"npm"),proc.env.ProgramFiles&&path.join(proc.env.ProgramFiles,"nodejs"),proc.env.ProgramFiles&&path.join(proc.env.ProgramFiles,"PowerShell","7"),proc.env.SystemRoot&&path.join(proc.env.SystemRoot,"System32"),proc.env.SystemRoot&&path.join(proc.env.SystemRoot,"System32","WindowsPowerShell","v1.0"),proc.env.npm_config_prefix,path.join(os.homedir(),".local","bin")]:["/opt/homebrew/bin","/usr/local/bin","/usr/bin",path.join(os.homedir(),".local","bin")];
    const env={...proc.env};
    const pathKey=Object.keys(env).find(k=>k.toUpperCase()==="PATH")||"PATH";
    env[pathKey]=[env[pathKey]||"",...dirs.filter(Boolean)].join(path.delimiter);
    for(const k of Object.keys(env))if(/^CW_(AGENT|TERMINAL)_/i.test(k)||/^NODE_(OPTIONS|PATH)$/i.test(k))delete env[k];
    const node=proc.platform==="win32"?"node.exe":"node";
    const version:string=await new Promise((resolve,reject)=>cp.execFile(node,["--version"],{env,timeout:5000,windowsHide:true,maxBuffer:4096},(error:unknown,stdout:string)=>error?reject(Error(tr("Install Node.js 22 or newer and make it available on PATH.","请安装 Node.js 22 或更新版本并加入 PATH。"))):resolve(stdout.trim())));
    if(!(Number(/^v(\d+)/.exec(version)?.[1])>=22))throw Error("Node.js 22 or newer is required");
    if(this.disposed)throw Error("Runner disposed");
    const dir=this.dir=await fs.mkdtemp(path.join(os.tmpdir(),"cw-agent-host-"));
    try{
      const script=path.join(dir,"server.mjs"),token=crypto.randomUUID().replace(/-/g,"")+crypto.randomUUID().replace(/-/g,"");
      if(this.terminalRoot){
        const target:string=await new Promise((resolve,reject)=>cp.execFile(node,["-p","process.platform+'-'+process.arch"],{env,timeout:5000,windowsHide:true,maxBuffer:4096},(error:unknown,stdout:string)=>error?reject(error):resolve(stdout.trim())));
        const payload=ptyPayloads[target];
        if(!payload)throw Error("No bundled PTY runtime for "+target);
        const archive=unzipSync(new Uint8Array(req("node:buffer").Buffer.from(payload,"base64")));
        for(const [relative,data] of Object.entries(archive)){
          if(!relative.startsWith("node_modules/node-pty/")||relative.split("/").some(part=>!part||part===".."||part==="."||part.includes("\\")))throw Error("Invalid bundled PTY path");
          const destination=path.join(dir,...relative.split("/"));
          await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
          await fs.writeFile(destination,data,{mode:relative.endsWith("/spawn-helper")?0o700:0o600});
        }
      }
      await fs.writeFile(script,this.terminalRoot?terminalSource:runnerSource,{mode:0o600});
      if(this.disposed)throw Error("Runner disposed");
      const child=this.child=cp.spawn(node,[script],{cwd:dir,env:{...env,...(this.terminalRoot?{CW_TERMINAL_TOKEN:token,CW_TERMINAL_HOST:"127.0.0.1",CW_TERMINAL_PORT:"0",CW_TERMINAL_PARENT:"1",CW_TERMINAL_ROOT:this.terminalRoot}:{CW_AGENT_TOKEN:token,CW_AGENT_HOST:"127.0.0.1",CW_AGENT_PORT:"0",CW_AGENT_PARENT:"1",CW_AGENT_ROOT:dir,CW_AGENT_PROFILES:""})},stdio:["pipe","pipe","pipe"],windowsHide:true,shell:false});
      child.stderr.resume();
      child.stdin.on("error",()=>{});
      child.once("exit",()=>{if(this.child===child){this.child=undefined;this.current=undefined;}void fs.rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});});
      const port=await new Promise<number>((resolve,reject)=>{
        let buffer="";const timer=setTimeout(()=>reject(Error("Local agent runner did not start")),12000);
        child.once("error",(e:Error)=>{clearTimeout(timer);reject(e);});
        child.once("exit",()=>{clearTimeout(timer);reject(Error("Local agent runner exited"));});
        child.stdout.setEncoding("utf8");child.stdout.on("data",(chunk:string)=>{
          buffer+=chunk;if(buffer.length>8192){clearTimeout(timer);reject(Error("Invalid runner output"));return;}
          const line=buffer.indexOf("\n");if(line<0)return;
          try{const v=JSON.parse(buffer.slice(0,line));if(v.protocol!==1||!Number.isInteger(v.port)||v.port<1||v.port>65535)throw Error("Invalid runner address");clearTimeout(timer);child.stdout.removeAllListeners("data");child.stdout.resume();resolve(v.port);}
          catch(e){clearTimeout(timer);reject(e);}
        });
      });
      if(this.disposed)throw Error("Runner disposed");
      return this.current={url:"http://127.0.0.1:"+port+"/",token,namespace:"local"};
    }catch(error){
      this.child?.stdin.end();this.current=undefined;
      await fs.rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});throw error;
    }
  }
  dispose(){
    this.disposed=true;const child=this.child;this.current=undefined;this.child=undefined;
    if(child){
      try{child.stdin.end();}catch{}
      setTimeout(()=>{try{if(child.exitCode===null)child.kill();}catch{}},4000);
    }
  }
}
export class AgentTransport{
  private connection?:Connection;
  private native?:NativeAgentRuntime;
  private nativeKey="";
  private nativeApiKey="";
  private disposed=false;
  readonly local=new LocalAgentRunner();
  constructor(private readonly app:App,private readonly readNote:(ref:AgentNoteRef)=>Promise<AgentNote>,private readonly syncUrl:()=>string){}
  get connected(){return !!this.connection;}
  get inProcess(){return !!this.connection&&this.connection.url==="native";}
  disconnect(){this.connection=undefined;}
  resetNative(){this.native?.dispose();this.native=undefined;this.nativeApiKey="";this.nativeKey="";}
  dispose(){this.disposed=true;this.disconnect();this.resetNative();this.local.dispose();}
  async connect(config:AgentSettings){
    if(this.disposed)throw Error("Agent transport disposed");
    this.disconnect();
    if(config.location==="local"&&!this.local.available)throw Error(tr("Local CLI is unavailable. Explicitly choose a remote runner or the model API.","本机 CLI 不可用，请明确选择远程运行端或模型 API。"));
    if(config.location==="native"){
      const native=nativeSettings(config.native),key=this.app.secretStorage?.getSecret(await nativeSecretId(native))||"";
      if(this.disposed)throw Error("Agent transport disposed");
      if(!native.model||!key)throw Error(tr("Configure a model and API key in Agent collaboration settings.","请在智能体协作设置中配置模型和 API 密钥。"));
      const identity=JSON.stringify(native);
      if(!this.native||this.nativeKey!==identity||this.nativeApiKey!==key){
        this.native?.dispose();
        this.native=new NativeAgentRuntime(native,key,async(url,headers,body)=>{
          const response=await requestUrl({url,method:"POST",headers,contentType:"application/json",body:JSON.stringify(body),throw:false});
          if(response.status<200||response.status>=300)throw Error("Model API HTTP "+response.status);
          return response.json;
        },this.readNote);
        this.nativeKey=identity;this.nativeApiKey=key;
      }
      this.connection={url:"native",token:"",namespace:"native"};
      return [{id:"native",name:native.provider==="anthropic"?"Claude API · "+native.model:"OpenAI-compatible · "+native.model}];
    }
    if(config.location==="local")this.connection=await this.local.connect();
    else{
      const url=agentEndpoint(config.endpoint);
      if(!url)throw Error(tr("Configure the remote runner address in settings.","请先在设置中填写远程运行端地址。"));
      let localIdentity=this.app.loadLocalStorage("cw-agent-vault-identity");
      if(typeof localIdentity!=="string"||!validAgentNamespace(localIdentity)){localIdentity=crypto.randomUUID();this.app.saveLocalStorage("cw-agent-vault-identity",localIdentity);}
      const namespace=validAgentNamespace(config.namespace)?config.namespace:await automaticAgentNamespace(this.syncUrl(),localIdentity);
      const token=this.app.secretStorage?.getSecret(await agentSecretId(url))||"";
      if(this.disposed)throw Error("Agent transport disposed");
      if(!validAgentToken(token))throw Error(tr("Save the runner access token in settings.","请在设置中保存运行端访问令牌。"));
      this.connection={url,token,namespace};
    }
    try{
      const result=await this.request<{protocol:number;agents:AgentProvider[]}>("health");
      if(result.protocol!==1||!Array.isArray(result.agents))throw Error("Unsupported agent runner protocol");
      return result.agents;
    }catch(error){this.disconnect();throw error;}
  }
  private async request<T>(route:string,method:"GET"|"POST"|"DELETE"="GET",data?:unknown,params?:Record<string,string>):Promise<T>{
    const c=this.connection;if(!c)throw Error(tr("Connect to an agent runner first.","请先连接智能体运行端。"));
    const url=new URL("v1/"+route,c.url);
    if(route!=="health")url.searchParams.set("namespace",c.namespace);
    for(const [key,value] of Object.entries(params??{}))url.searchParams.set(key,value);
    const response=await requestUrl({url:url.href,method,headers:{Authorization:"Bearer "+c.token,Accept:"application/json"},...(data===undefined?{}:{contentType:"application/json",body:JSON.stringify(data)}),throw:false});
    if(this.connection!==c)throw Error("Agent connection changed");
    let result:any;try{result=response.json;}catch{throw Error("Runner returned an invalid response");}
    if(response.status<200||response.status>=300)throw Error(typeof result?.error==="string"?result.error:"Runner HTTP "+response.status);
    return result as T;
  }
  async list(){if(this.inProcess)return this.native!.list();return (await this.request<{sessions:AgentSummary[]}>("sessions")).sessions;}
  async create(agent:string,files:AgentNote[]){if(this.inProcess)return this.native!.create();const c=this.connection;if(!c)throw Error("Not connected");return this.request<AgentSummary>("sessions","POST",{agent,namespace:c.namespace,files});}
  async state(id:string,since=0){if(this.inProcess)return this.native!.state(id,since);return this.request<AgentState|{revision:number;unchanged:true}>("sessions/"+encodeURIComponent(id),"GET",undefined,{since:String(since)});}
  async prompt(id:string,text:string,files:AgentNote[],catalog:AgentNoteRef[]=[]){if(this.inProcess)return this.native!.prompt(id,text,files,catalog);return this.action(id,"prompt",{text,files});}
  permission(id:string,requestId:string,option:string|null){return this.action(id,"permission",{id:requestId,option});}
  async cancel(id:string){if(this.inProcess)return this.native!.cancel(id);return this.action(id,"cancel",{});}
  config(id:string,configId:string,value:string){return this.action(id,"config",{id:configId,value});}
  async claim(id:string,changeId:string){if(this.inProcess)return this.native!.claim(id,changeId);return this.request<{lease:string}>("sessions/"+encodeURIComponent(id)+"/claim","POST",{id:changeId});}
  async finishClaim(id:string,lease:string,applied:boolean){if(this.inProcess)return this.native!.finishClaim(id,lease,applied);return this.action(id,"finish-claim",{lease,applied});}
  async review(id:string,changeId:string,accept:boolean){if(this.inProcess)return this.native!.review(id,changeId,accept);return this.action(id,"review",{id:changeId,accept});}
  async close(id:string){if(this.inProcess)return this.native!.close(id);return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id),"DELETE");}
  private action(id:string,action:string,data:unknown){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id)+"/"+action,"POST",data);}
}
