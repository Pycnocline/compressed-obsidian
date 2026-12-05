import {requestUrl} from "obsidian";
import {validAgentToken} from "./agent-config";

export type TerminalConnection={url:string;token:string};
export type TerminalProfile={id:string;name:string};
export type TerminalExit={code:number;signal:number|null};
export type TerminalHealth={protocol:1;pty:boolean;reason:string;device:string;platform:string;cwd:string;profiles:TerminalProfile[]};
export type TerminalSession={id:string;profile:string;cwd:string;exit:TerminalExit|null;cols:number;rows:number};
export type TerminalOutput={cursor:number;gap:boolean;data:string;exit:TerminalExit|null};
export type TerminalDimensions={cols:number;rows:number};

export function terminalEndpoint(raw:string){
  const url=new URL(raw.trim());
  if(url.username||url.password||url.search||url.hash||!(url.protocol==="https:"||url.protocol==="http:"&&["127.0.0.1","[::1]","localhost"].includes(url.hostname)))throw Error("Terminal endpoints require HTTPS or HTTP on loopback");
  if(!url.pathname.endsWith("/"))url.pathname+="/";
  return url.href;
}
// Identical protocol for a desktop helper, manually started Termux companion,
// or an explicitly authorized remote endpoint. No dependency on AgentTransport
// credentials, ACP or model API. requestUrl works without browser CORS.
export class TerminalHttpError extends Error{constructor(readonly status:number,message:string){super(message);}}
export class TerminalTransport{
  private readonly connection:TerminalConnection;
  constructor(connection:TerminalConnection){
    if(!validAgentToken(connection.token))throw Error("A separate terminal token (at least 32 characters) is required");
    this.connection={url:terminalEndpoint(connection.url),token:connection.token};
  }
  private async request<T>(route:string,method:"GET"|"POST"|"DELETE"="GET",data?:unknown){
    const response=await requestUrl({url:new URL("v1/terminal/"+route,this.connection.url).href,method,headers:{Authorization:"Bearer "+this.connection.token,Accept:"application/json"},...(data===undefined?{}:{contentType:"application/json",body:JSON.stringify(data)}),throw:false});
    let result:any;
    try{result=response.json;}catch{throw Error("Terminal helper returned an invalid response");}
    if(response.status<200||response.status>=300)throw new TerminalHttpError(response.status,typeof result?.error==="string"?result.error:"Terminal HTTP "+response.status);
    return result as T;
  }
  async health(){
    const value=await this.request<TerminalHealth>("health");
    if(value.protocol!==1||typeof value.pty!=="boolean"||!Array.isArray(value.profiles)||typeof value.cwd!=="string")throw Error("Unsupported terminal protocol");
    return value;
  }
  async list(){return (await this.request<{sessions:TerminalSession[]}>("sessions")).sessions;}
  create(profile:string,dimensions:TerminalDimensions){return this.request<TerminalSession>("sessions","POST",{profile,...dimensions});}
  read(id:string,after:number){return this.request<TerminalOutput>("sessions/"+encodeURIComponent(id)+"?after="+after);}
  input(id:string,data:string,binary=false){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id)+"/input","POST",{data,binary});}
  resize(id:string,dimensions:TerminalDimensions){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id)+"/resize","POST",dimensions);}
  close(id:string){return this.request<{ok:boolean}>("sessions/"+encodeURIComponent(id),"DELETE");}
}
