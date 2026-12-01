export const WORKSPACE_ROOT = "Compressed Workspace";
export const INDEX_PATH = WORKSPACE_ROOT + "/index.json";
export const NOTE_ROOT = WORKSPACE_ROOT + "/notes";
export const ASSET_ROOT = WORKSPACE_ROOT + "/assets";
export const VIEW_MODES = ["tree", "list", "summary", "cards", "gallery", "table", "board", "timeline", "canvas"] as const;
export type ViewMode = typeof VIEW_MODES[number];
export type SortMode = "name" | "modified" | "created" | "type" | "manual";
export type GroupMode = "none" | "type" | "date" | "status" | "tag";
export type CollectionKind = "folder" | "project" | "query";
export type ResourceKind = "note" | "image" | "video" | "audio" | "pdf" | "other";
export interface ResourceRecord {
  id: string; path: string; title?: string; names?: string[]; hash?: string;
  updated: number; deleted?: boolean;
}
export interface Resource extends ResourceRecord {
  kind: ResourceKind; extension: string; created: number; modified: number;
  size: number; tags: string[]; properties: Record<string, unknown>;
  available: boolean;
}
export interface QueryRule { text: string; kind: ResourceKind | "all"; tag: string; property: string; value: string }
export interface SessionState { mode?: "source" | "preview"; source?: boolean; line?: number; ch?: number; scroll?: number }
export interface ViewConfig {
  mode: ViewMode; sort: SortMode; descending: boolean; group: GroupMode;
  filter: string; kind: ResourceKind | "all"; pinned: string[]; order: string[];
  positions: Record<string, { x: number; y: number }>; scroll: number;
  session: string[]; sessionStates: Record<string, SessionState>; selected?: string;
}
export interface CollectionRecord {
  id: string; title: string; kind: CollectionKind; parent?: string;
  members: string[]; membership?: Record<string,{present:boolean;updated:number}>; query: QueryRule; view: ViewConfig; related: string[];
  home?: string; archived: boolean; updated: number; deleted?: boolean;
}
export interface WorkspaceIndex { version: 1; resources: ResourceRecord[]; collections: CollectionRecord[]; scopes: ScopeRecord[] }
export interface ScopeRecord { id: string; view: ViewConfig; updated: number; deleted?: boolean }
export const defaultView = (): ViewConfig => ({mode:"list",sort:"name",descending:false,group:"none",filter:"",kind:"all",pinned:[],order:[],positions:{},scroll:0,session:[],sessionStates:{}});
export const defaultQuery = (): QueryRule => ({text:"",kind:"all",tag:"",property:"",value:""});
export const emptyIndex = (): WorkspaceIndex => ({version:1,resources:[],collections:[],scopes:[]});
export const newId = () => crypto.randomUUID();
export const isMetadata = (path:string) => path === INDEX_PATH;
export const isManagedNote = (path:string) => path.startsWith(NOTE_ROOT+"/") && /^[0-9a-f-]{36}\.md$/i.test(path.slice(NOTE_ROOT.length+1));
export const managedAssetHash = (path:string) => path.startsWith(ASSET_ROOT+"/") ? /\/([0-9a-f]{64})(?:-[0-9a-f-]{36})?(?:\.[a-z0-9]{1,16})?$/i.exec(path)?.[1]?.toLowerCase() : undefined;
export const legacyId = (path:string) => "legacy:"+path;
export const managedId = (path:string) => {
  if(isManagedNote(path))return path.slice(NOTE_ROOT.length+1,-3);
  const hash=managedAssetHash(path);
  if(!hash)return undefined;
  const suffix=/\/[0-9a-f]{64}-([0-9a-f-]{36})(?:\.[a-z0-9]{1,16})?$/i.exec(path)?.[1];
  return suffix?"asset:"+suffix:"sha256:"+hash;
};
export function resourceKind(extension:string):ResourceKind {
  const ext=extension.toLowerCase();
  if(ext==="md")return "note";
  if(/^(png|jpe?g|gif|webp|svg|bmp|avif|heic|heif|tiff?|ico)$/.test(ext))return "image";
  if(/^(mp4|webm|mov|mkv|ogv|m4v)$/.test(ext))return "video";
  if(/^(mp3|wav|m4a|3gp|flac|ogg|oga|opus|aac)$/.test(ext))return "audio";
  if(ext==="pdf")return "pdf";
  return "other";
}
export function safeName(name:string):string {return name.replace(/[\\/:*?"<>|#^\[\]\r\n\x00-\x1f]/g,"_").trim().slice(0,240)||"attachment";}
export function safeExtension(name:string):string {return /\.([a-z0-9]{1,16})$/i.exec(name)?.[1]?.toLowerCase()||"";}
export function validTitle(title:string):boolean{return title.trim().length>0&&title.length<=240&&!/[\r\n\x00-\x1f]/.test(title);}
export function validPath(path:string):boolean{return !!path&&!path.startsWith("/")&&!path.split("/").some(p=>!p||p==="."||p==="..")&&!/[\\\x00-\x1f]/.test(path);}
const strings=(v:unknown):string[]=>Array.isArray(v)?[...new Set(v.filter((x):x is string=>typeof x==="string"))]:[];
const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function readView(input:unknown):ViewConfig {
  const v=record(input),base=defaultView();
  if(VIEW_MODES.includes(v.mode as ViewMode))base.mode=v.mode as ViewMode;
  if(["name","modified","created","type","manual"].includes(String(v.sort)))base.sort=v.sort as SortMode;
  if(["none","type","date","status","tag"].includes(String(v.group)))base.group=v.group as GroupMode;
  if(typeof v.descending==="boolean")base.descending=v.descending;
  if(typeof v.filter==="string")base.filter=v.filter;
  if(["all","note","image","video","audio","pdf","other"].includes(String(v.kind)))base.kind=v.kind as ViewConfig["kind"];
  base.pinned=strings(v.pinned);base.order=strings(v.order);base.session=strings(v.session);
  base.sessionStates=Object.fromEntries(Object.entries(record(v.sessionStates)).map(([id,value])=>{
    const p=record(value),state:SessionState={};
    if(p.mode==="source"||p.mode==="preview")state.mode=p.mode;
    if(typeof p.source==="boolean")state.source=p.source;
    for(const k of ["line","ch","scroll"] as const)if(typeof p[k]==="number"&&Number.isFinite(p[k]))state[k]=Math.max(0,p[k]);
    return [id,state];
  }));
  base.scroll=typeof v.scroll==="number"&&Number.isFinite(v.scroll)?Math.max(0,v.scroll):0;
  if(typeof v.selected==="string")base.selected=v.selected;
  base.positions=Object.fromEntries(Object.entries(record(v.positions)).flatMap(([id,pos])=>{
    const p=record(pos);
    return typeof p.x==="number"&&typeof p.y==="number"&&Number.isFinite(p.x)&&Number.isFinite(p.y)?[[id,{x:Math.max(0,Math.min(100000,p.x)),y:Math.max(0,Math.min(100000,p.y))}]]:[];
  }));
  return base;
}
export function readQuery(input:unknown):QueryRule {
  const q=record(input),base=defaultQuery();
  for(const k of ["text","tag","property","value"] as const)if(typeof q[k]==="string")base[k]=q[k];
  if(["all","note","image","video","audio","pdf","other"].includes(String(q.kind)))base.kind=q.kind as QueryRule["kind"];
  return base;
}
export function readIndex(raw:string):WorkspaceIndex {
  const data=record(JSON.parse(raw));
  if(data.version!==1||!Array.isArray(data.resources)||!Array.isArray(data.collections)||!Array.isArray(data.scopes))throw Error("Unsupported or invalid workspace index");
  const stamp=(v:Record<string,unknown>)=>typeof v.updated==="number"&&Number.isFinite(v.updated)?v.updated:0;
  const resources:ResourceRecord[]=data.resources.map(item=>{
    const v=record(item);
    if(typeof v.id!=="string"||typeof v.path!=="string"||!validPath(v.path)||isMetadata(v.path))throw Error("Invalid resource record");
    return {id:v.id,path:v.path,title:typeof v.title==="string"?v.title:undefined,names:strings(v.names),hash:typeof v.hash==="string"?v.hash:undefined,updated:stamp(v),deleted:v.deleted===true};
  });
  const collections:CollectionRecord[]=data.collections.map(item=>{
    const v=record(item);
    if(typeof v.id!=="string"||typeof v.title!=="string"||!["folder","project","query"].includes(String(v.kind)))throw Error("Invalid collection record");
    return {id:v.id,title:v.title,kind:v.kind as CollectionKind,parent:typeof v.parent==="string"?v.parent:undefined,members:strings(v.members),related:strings(v.related),
      membership:Object.fromEntries(Object.entries(record(v.membership)).flatMap(([id,x])=>{const m=record(x);return typeof m.present==="boolean"&&typeof m.updated==="number"&&Number.isFinite(m.updated)?[[id,{present:m.present,updated:m.updated}]]:[];})),
      query:readQuery(v.query),view:readView(v.view),home:typeof v.home==="string"?v.home:undefined,archived:v.archived===true,updated:stamp(v),deleted:v.deleted===true};
  });
  const scopes:ScopeRecord[]=data.scopes.map(item=>{
    const v=record(item);if(typeof v.id!=="string")throw Error("Invalid scope record");
    return {id:v.id,view:readView(v.view),updated:stamp(v),deleted:v.deleted===true};
  });
  return {version:1,resources,collections,scopes};
}
export function mergeRecords<T extends {id:string;updated:number}>(disk:T[],local:T[]):T[] {
  const map=new Map(disk.map(r=>[r.id,r]));
  for(const r of local){const old=map.get(r.id);if(!old||r.updated>=old.updated)map.set(r.id,r);}
  return [...map.values()];
}
function memberStates(c:CollectionRecord):Record<string,{present:boolean;updated:number}> {
  return {...Object.fromEntries(c.members.map(id=>[id,{present:true,updated:c.updated}])),...c.membership};
}
export function mergeIndex(disk:WorkspaceIndex,local:WorkspaceIndex):WorkspaceIndex {
  const collections=new Map(disk.collections.map(c=>[c.id,c]));
  for(const c of local.collections){
    const old=collections.get(c.id);
    if(!old){collections.set(c.id,c);continue;}
    const latest=c.updated>=old.updated?c:old;
    const membership=memberStates(old);
    for(const [id,state] of Object.entries(memberStates(c))){
      if(!Object.prototype.hasOwnProperty.call(membership,id)||state.updated>=membership[id]!.updated)
        Object.defineProperty(membership,id,{value:state,enumerable:true,configurable:true,writable:true});
    }
    collections.set(c.id,{...latest,membership,members:Object.entries(membership).filter(([,state])=>state.present).map(([id])=>id)});
  }
  return {version:1,resources:mergeRecords(disk.resources,local.resources),collections:[...collections.values()],scopes:mergeRecords(disk.scopes,local.scopes)};
}
export function wouldCycle(id:string,parent:string|undefined,collections:CollectionRecord[]):boolean {
  const byId=new Map(collections.map(c=>[c.id,c])),seen=new Set([id]);
  while(parent){if(seen.has(parent))return true;seen.add(parent);parent=byId.get(parent)?.parent;}
  return false;
}
const lower=(s:string)=>s.toLocaleLowerCase();
const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:"base"});
const valueText=(v:unknown):string=>Array.isArray(v)?v.map(valueText).join(" "):v===null||v===undefined?"":typeof v==="object"?JSON.stringify(v):String(v);
export function matchesRule(r:Resource,q:QueryRule):boolean {
  const text=lower(q.text.trim());
  if(text&&!lower([r.title||"",r.path,...(r.names||[]),...r.tags,...Object.values(r.properties).map(valueText)].join(" ")).includes(text))return false;
  if(q.kind!=="all"&&r.kind!==q.kind)return false;
  const tag=lower(q.tag.trim().replace(/^#/,""));
  if(tag&&!r.tags.some(t=>lower(t.replace(/^#/,""))===tag||lower(t.replace(/^#/,"")).startsWith(tag+"/")))return false;
  if(q.property){if(!Object.prototype.hasOwnProperty.call(r.properties,q.property))return false;
    if(q.value&&!lower(valueText(r.properties[q.property])).includes(lower(q.value)))return false;}
  return true;
}
export function hasQuery(q:QueryRule):boolean{return Boolean(q.text||q.tag||q.property||q.kind!=="all");}
export function collectionResources(c:CollectionRecord,resources:Resource[]):Resource[] {
  const ids=new Set(c.members);
  return resources.filter(r=>ids.has(r.id)||((c.kind==="query"||hasQuery(c.query))&&matchesRule(r,c.query)));
}
export function visibleResources(resources:Resource[],view:ViewConfig):Resource[] {
  const pinned=new Set(view.pinned),order=new Map(view.order.map((id,i)=>[id,i]));
  const direction=view.descending?-1:1;
  return resources.filter(r=>matchesRule(r,{...defaultQuery(),text:view.filter,kind:view.kind})).sort((a,b)=>{
    const p=Number(pinned.has(b.id))-Number(pinned.has(a.id));if(p)return p;
    let v=0;
    if(view.sort==="name")v=collator.compare(a.title||a.path,b.title||b.path);
    else if(view.sort==="modified")v=a.modified-b.modified;
    else if(view.sort==="created")v=a.created-b.created;
    else if(view.sort==="type")v=a.kind.localeCompare(b.kind);
    else v=(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity);
    return (Number.isNaN(v)?0:v)*direction||collator.compare(a.title||a.path,b.title||b.path)||a.id.localeCompare(b.id);
  });
}
export function groupKey(r:Resource,group:GroupMode):string {
  if(group==="type")return r.kind;
  if(group==="status")return valueText(r.properties.status)||"—";
  if(group==="tag")return r.tags[0]||"—";
  if(group==="date")return r.modified?new Date(r.modified).toISOString().slice(0,10):"—";
  return "";
}
export async function contentHash(bytes:ArrayBuffer):Promise<string> {
  const hash=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}
