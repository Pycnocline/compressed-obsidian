import {App,Platform,requestUrl} from "obsidian";
import {agentEndpoint,agentSecretId,validAgentNamespace,validAgentToken,type AgentSettings,type AgentNote,type AgentState,type AgentSummary,type AgentProvider} from "./agent-config";
import runnerSource from "../agent-server/server.mjs?raw";
import {tr} from "./settings";

type Connection={url:string;token:string;namespace:string};
type NodeRequire=(module:string)=>any;
const nodeRequire=()=>Platform.isDesktopApp&&!(document.body.classList.contains("is-mobile"))?(window as unknown as {require?:NodeRequire}).require:undefined;
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
export class LocalAgentRunner{
  private child:any;private dir?:string;private current?:Connection;private starting?:Promise<Connection>;private disposed=false;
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
    const dirs=proc.platform==="win32"?[proc.env.APPDATA&&path.join(proc.env.APPDATA,"npm"),proc.env.ProgramFiles&&path.join(proc.env.ProgramFiles,"nodejs")]:["/opt/homebrew/bin","/usr/local/bin","/usr/bin",path.join(os.homedir(),".local","bin")];
    const env={...proc.env,PATH:[proc.env.PATH||"",...dirs.filter(Boolean)].join(path.delimiter)};
    const node=proc.platform==="win32"?"node.exe":"node";
    const version:string=await new Promise((resolve,reject)=>cp.execFile(node,["--version"],{env,timeout:5000,windowsHide:true,maxBuffer:4096},(error:unknown,stdout:string)=>error?reject(Error(tr("Install Node.js 22 or newer and make it available on PATH.","请安装 Node.js 22 或更新版本并加入 PATH。"))):resolve(stdout.trim())));
    if(Number(/^v(\d+)/.exec(version)?.[1])<22)throw Error("Node.js 22 or newer is required");
    if(this.disposed)throw Error("Runner disposed");
    const dir=this.dir=await fs.mkdtemp(path.join(os.tmpdir(),"cw-agent-host-"));
    try{
      const script=path.join(dir,"server.mjs"),token=crypto.randomUUID().replace(/-/g,"")+crypto.randomUUID().replace(/-/g,"");
      await fs.writeFile(script,runnerSource,{mode:0o600});
      if(this.disposed)throw Error("Runner disposed");
      const child=this.child=cp.spawn(node,[script],{cwd:dir,env:{...env,CW_AGENT_TOKEN:token,CW_AGENT_HOST:"127.0.0.1",CW_AGENT_PORT:"0",CW_AGENT_PARENT:"1",CW_AGENT_ROOT:dir,CW_AGENT_PROFILES:""},stdio:["pipe","pipe","pipe"],windowsHide:true,shell:false});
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
          try{const v=JSON.parse(buffer.slice(0,line));if(v.protocol!==1||!Number.isInteger(v.port)||v.port<1||v.port>65535)throw Error("Invalid runner address");clearTimeout(timer);resolve(v.port);}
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
  readonly local=new LocalAgentRunner();
  constructor(private readonly app:App){}
  get connected(){return !!this.connection;}
  disconnect(){this.connection=undefined;}
  dispose(){this.disconnect();this.local.dispose();}
  async connect(config:AgentSettings){
    this.disconnect();
    if(config.location==="local")this.connection=await this.local.connect();
    else{
      const url=agentEndpoint(config.endpoint);
      if(!url||!validAgentNamespace(config.namespace))throw Error(tr("Configure the remote runner address and a shared workspace name in settings.","请先在设置中填写远程运行端地址和共享工作区标识。"));
      const token=this.app.secretStorage?.getSecret(await agentSecretId(url))||"";
      if(!validAgentToken(token))throw Error(tr("Save the runner access token in settings.","请在设置中保存运行端访问令牌。"));
      this.connection={url,token,namespace:config.namespace};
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
  async list(){return (await this.request<{sessions:AgentSummary[]}>("sessions")).sessions;}
  create(agent:string,files:AgentNote[]){const c=this.connection;if(!c)throw Error("Not connected");return this.request<AgentSummary>("sessions","POST",{agent,namespace:c.namespace,files});}
  state(id:string,since=0){return this.request<AgentState|{revision:number;unchanged:true}>("sessions/"+encodeURIComponent(id),"GET",undefined,{since:String(since)});}
  prompt(id:string,text:string,files:AgentNote[]){return this.action(id,"prompt",{text,files});}
  permission(id:string,requestId:string,option:string|null){return this.action(id,"permission",{id:requestId,option});}
  cancel(id:string){return this.action(id,"cancel",{});}
  config(id:string,configId:string,value:string){return this.action(id,"config",{id:configId,value});}
  claim(id:string,changeId:string){return this.request<{lease:string}>("sessions/"+encodeURIComponent(id)+"/claim","POST",{id:changeId});}
  finishClaim(id:string,lease:string,applied:boolean){return this.action(id,"finish-claim",{lease,applied});}
  review(id:string,changeId:string,accept:boolean){return this.action(id,"review",{id:changeId,accept});}
  close(id:string){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id),"DELETE");}
  private action(id:string,action:string,data:unknown){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id)+"/"+action,"POST",data);}
}
