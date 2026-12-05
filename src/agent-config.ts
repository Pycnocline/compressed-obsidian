import {hasControlCharacters} from "./data-validation.ts";
export type NativeAgentConfig={provider:"openai"|"anthropic";endpoint:string;model:string};
export type AgentSettings={location:"local"|"remote"|"native";endpoint:string;namespace:string;native?:NativeAgentConfig};
export const nativeDefaults=(provider:"openai"|"anthropic"="openai"):NativeAgentConfig=>({provider,endpoint:provider==="anthropic"?"https://api.anthropic.com/v1/":"https://api.openai.com/v1/",model:""});
export function nativeSettings(value:unknown):NativeAgentConfig{
  const v=value&&typeof value==="object"?value as Record<string,unknown>:{};
  const d=nativeDefaults(v.provider==="anthropic"?"anthropic":"openai");
  if(typeof v.endpoint==="string")try{d.endpoint=agentEndpoint(v.endpoint)||d.endpoint;}catch{/* Invalid optional settings keep the default value. */}
  if(typeof v.model==="string"&&v.model.length<=200)d.model=v.model.trim();
  return d;
}
export async function nativeSecretId(config:NativeAgentConfig){return "cw-model-"+(await agentSecretId(config.endpoint)).slice(9)+"-"+config.provider;}
export async function automaticAgentNamespace(syncUrl:string,vaultName:string){
  // A shared remote repository has a stable identity even when local vault
  // names differ. Existing explicitly configured namespaces are preserved.
  let source=vaultName;try{if(syncUrl.trim())source=new URL(syncUrl).href.replace(/\/+$/,"");}catch{/* Invalid optional settings keep the default value. */}
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(source));
  return "vault-"+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("").slice(0,32);
}
export const defaultAgentSettings:AgentSettings={location:"native",endpoint:"",namespace:""};
export const validAgentNamespace=(value:string)=>/^[a-zA-Z0-9_-]{1,80}$/.test(value);
export function agentEndpoint(raw:string){
  const input=raw.trim();if(!input)return "";
  const url=new URL(input);
  if(url.username||url.password||url.hash||url.search||!["https:","http:"].includes(url.protocol))throw Error("Enter an HTTPS runner base address without embedded credentials");
  if(url.protocol==="http:"&&!["127.0.0.1","localhost","[::1]"].includes(url.hostname))throw Error("Remote agent runners require HTTPS");
  return url.href.replace(/\/+$/,"")+"/";
}
export function readAgentSettings(value:unknown):AgentSettings{
  const result={...defaultAgentSettings};
  if(!value||typeof value!=="object")return result;
  const v=value as Record<string,unknown>;
  if(v.location==="remote"||v.location==="native"||v.location==="local")result.location=v.location;
  if(v.native&&typeof v.native==="object")result.native=nativeSettings(v.native);
  if(typeof v.endpoint==="string")try{result.endpoint=agentEndpoint(v.endpoint);}catch{/* Invalid optional settings keep the default value. */}
  if(typeof v.namespace==="string"&&validAgentNamespace(v.namespace))result.namespace=v.namespace;
  return result;
}
export async function agentSecretId(endpoint:string){
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(agentEndpoint(endpoint)));
  return "cw-agent-"+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("").slice(0,32);
}
export const validAgentToken=(value:string)=>value.length>=32&&value.length<=512&&!(hasControlCharacters(value)||/[\s]/.test(value));
export function safeAgentPath(value:unknown):value is string{
  return typeof value==="string"&&value.length>3&&value.length<=1024&&/\.md$/i.test(value)&&value.split("/").every(p=>p.length>0&&p.length<=200&&!p.startsWith(".")&&!(hasControlCharacters(p)||/[\\:*?"<>|]/.test(p))&&!/[ .]$/.test(p)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
}
export const AGENT_MAX_NOTE_BYTES=256*1024,AGENT_MAX_CONTEXT=2*1024*1024,AGENT_MAX_FILES=64;
export type AgentNote={path:string;title:string;resourceId:string;virtualPath:string;text:string};
export type AgentNoteRef=Omit<AgentNote,"text">;
export type AgentChange={id:string;path:string;title:string;resourceId:string;base:string|null;next:string|null;stable:boolean;claimed?:boolean};
export type AgentProvider={id:string;name:string};
export type AgentSummary={id:string;namespace:string;agent:string;agentName:string;status:"starting"|"ready"|"running"|"stopping"|"error";title:string;created:number;updated:number};
export type AgentPermission={id:string;tool:string;tooLarge:boolean;options:{id:string;name:string;kind:string}[]};
export type AgentState=AgentSummary&{
  revision:number;error:string;messages:{id:string;role:"user"|"assistant"|"thought"|"status";text:string}[];
  tools:{id:string;title:string;status:string;kind:string;detail:string}[];
  plan:{content:string;status:string}[];
  configs:{id:string;name:string;currentValue:string;options:{value:string;name:string}[]}[];
  commands:{name:string;description:string}[];
  permissions:AgentPermission[];files:AgentNoteRef[];changes:AgentChange[];
};
