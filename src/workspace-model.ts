import {hasControlCharacters,replaceControlCharacters} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat.ts";
import {isStorageIdentifier} from "./workspace-search-model.ts";
export const WORKSPACE_ROOT = "Compressed Workspace";
export const INDEX_PATH = WORKSPACE_ROOT + "/index.json";
export const NOTE_ROOT = WORKSPACE_ROOT + "/notes";
export const ASSET_ROOT = WORKSPACE_ROOT + "/assets";
export const VIEW_MODES = ["tree", "list", "summary", "cards", "gallery", "table", "board", "timeline", "canvas"] as const;
export type ViewMode = typeof VIEW_MODES[number];
export type SortMode = "name" | "modified" | "created" | "type" | "manual";
export type GroupMode = "none" | "type" | "date" | "status" | "tag" | "folder" | "property";
export type CollectionKind = "folder" | "project" | "query";
export type ResourceKind = "note" | "image" | "video" | "audio" | "pdf" | "other";
export interface Appearance { icon?: string; color?: string; backgroundColor?: string; hidden?: boolean; }
export interface ResourceRecord extends Appearance {
  id: string; path: string; title?: string; names?: string[]; hash?: string; derivedFrom?: string[];
  updated: number; deleted?: boolean; archived?: boolean;
}
export interface Resource extends ResourceRecord {
  kind: ResourceKind; extension: string; created: number; modified: number;
  size: number; tags: string[]; properties: Record<string, unknown>;
  available: boolean; tasks?: { done:number; total:number };
}
export interface QueryRule { text: string; kind: ResourceKind | "all"; tag: string; property: string; value: string }
export interface SessionState { mode?: "source" | "preview"; source?: boolean; line?: number; ch?: number; scroll?: number }
export interface ViewConfig extends Appearance {
  mode: ViewMode; sort: SortMode; descending: boolean; group: GroupMode;
  filter: string; kind: ResourceKind | "all"; pinned: string[]; order: string[];
  positions: Record<string, { x: number; y: number }>; scroll: number;
  descendants: boolean; showDate:boolean; showTags:boolean; showImages:boolean; previewLines:number; titleLines:number; showHidden:boolean; hiddenPattern:string; propertyKey:string;
  shortcutIds:string[]; recentIds:string[]; navOrder:string[]; navClosed:string[]; navSections:string[]; navWidth:number;
  session: string[]; sessionStates: Record<string, SessionState>; selected?: string;
}
export const PROJECT_STATUSES=["planned","active","paused","completed"] as const;
export type ProjectStatus=typeof PROJECT_STATUSES[number];
export interface ProjectTask {id:string;title:string;done:boolean;}
export interface ProjectDetails {goal:string;status:ProjectStatus;due:string;tasks:ProjectTask[];plan?:string;}
export const defaultProject=():ProjectDetails=>({goal:"",status:"planned",due:"",tasks:[]});
export interface CollectionRecord extends Appearance {
  id: string; title: string; kind: CollectionKind; parent?: string;
  members: string[]; membership?: Record<string,{present:boolean;updated:number}>; query: QueryRule; view: ViewConfig; related: string[];
  project?:ProjectDetails;
  home?: string; originalFolder?: string; template?: string; archived: boolean; updated: number; deleted?: boolean;
}
export interface WorkspaceIndex { version: 1; resources: ResourceRecord[]; collections: CollectionRecord[]; scopes: ScopeRecord[] }
export interface ScopeRecord { id: string; view: ViewConfig; updated: number; deleted?: boolean }
export const defaultView = (): ViewConfig => ({mode:"list",sort:"name",descending:false,group:"none",filter:"",kind:"all",pinned:[],order:[],positions:{},scroll:0,descendants:false,showDate:true,showTags:true,showImages:true,previewLines:2,titleLines:1,showHidden:false,hiddenPattern:"",propertyKey:"",shortcutIds:[],recentIds:[],navOrder:[],navClosed:[],navSections:["tags"],navWidth:240,session:[],sessionStates:{}});
export const defaultQuery = (): QueryRule => ({text:"",kind:"all",tag:"",property:"",value:""});
export const emptyIndex = (): WorkspaceIndex => ({version:1,resources:[],collections:[],scopes:[]});
export const newId = () => crypto.randomUUID();
export const SYNC_RECOVERY_ROOT = ".compressed-workspace-recovery/sync";
export const isSyncRecovery = (path:string) => path === SYNC_RECOVERY_ROOT || path.startsWith(SYNC_RECOVERY_ROOT+"/");
export const isMetadata = (path:string) => path === INDEX_PATH || path.startsWith(".compressed-workspace-recovery/");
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
export function safeName(name:string):string {return replaceControlCharacters(name).replace(/[\\/:*?"<>|#^[\]]/g,"_").trim().slice(0,240)||"attachment";}
export function safeExtension(name:string):string {return /\.([a-z0-9]{1,16})$/i.exec(name)?.[1]?.toLowerCase()||"";}
export function validTitle(title:string):boolean{return title.trim().length>0&&title.length<=240&&!(hasControlCharacters(title)||/[\r\n]/.test(title));}
export function validPath(path:string):boolean{return !!path&&!path.startsWith("/")&&!path.split("/").some(p=>!p||p==="."||p==="..")&&!(hasControlCharacters(path)||/[\\]/.test(path));}
export function readAppearance(input:unknown):Appearance{
  const v=record(input);
  return {icon:typeof v.icon==="string"&&/^[a-z0-9-]{1,80}$/.test(v.icon)?v.icon:undefined,color:typeof v.color==="string"&&/^#[0-9a-f]{6}$/i.test(v.color)?v.color:undefined,...(typeof v.backgroundColor==="string"&&/^#[0-9a-f]{6}$/i.test(v.backgroundColor)?{backgroundColor:v.backgroundColor}:{}),hidden:v.hidden===true};
}
const strings=(v:unknown):string[]=>Array.isArray(v)?[...new Set(v.filter((x):x is string=>typeof x==="string"))]:[];
const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
export function readView(input:unknown):ViewConfig {
  const v=record(input),base={...defaultView(),...readAppearance(v)};
  if(VIEW_MODES.includes(v.mode as ViewMode))base.mode=v.mode as ViewMode;
  if(["name","modified","created","type","manual"].includes(String(v.sort)))base.sort=v.sort as SortMode;
  if(["none","type","date","status","tag","folder","property"].includes(String(v.group)))base.group=v.group as GroupMode;
  if(typeof v.descending==="boolean")base.descending=v.descending;
  if(typeof v.filter==="string")base.filter=v.filter;
  if(["all","note","image","video","audio","pdf","other"].includes(String(v.kind)))base.kind=v.kind as ViewConfig["kind"];
  for(const k of ["descendants","showDate","showTags","showImages","showHidden"] as const)if(typeof v[k]==="boolean")base[k]=v[k];
  for(const k of ["hiddenPattern","propertyKey"] as const)if(typeof v[k]==="string")base[k]=v[k];
  for(const k of ["previewLines","titleLines","navWidth"] as const)if(typeof v[k]==="number"&&Number.isFinite(v[k]))base[k]=Math.max(k==="navWidth"?160:k==="titleLines"?1:0,Math.min(k==="navWidth"?500:k==="titleLines"?2:5,Math.round(v[k])));
  for(const k of ["shortcutIds","recentIds","navOrder","navClosed","navSections"] as const)if(Array.isArray(v[k]))base[k]=strings(v[k]);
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
export function readProject(input:unknown):ProjectDetails{
  const v=record(input),base=defaultProject();
  if(typeof v.goal==="string")base.goal=v.goal;
  if(PROJECT_STATUSES.includes(v.status as ProjectStatus))base.status=v.status as ProjectStatus;
  if(typeof v.due==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v.due)){
    const time=Date.parse(v.due+"T00:00:00Z");if(Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===v.due)base.due=v.due;
  }
  if(typeof v.plan==="string"&&v.plan)base.plan=v.plan;
  const seen=new Set<string>();
  if(Array.isArray(v.tasks))for(const item of v.tasks){
    const t=record(item);if(typeof t.id!=="string"||!t.id||seen.has(t.id)||typeof t.title!=="string"||!validTitle(t.title))continue;
    seen.add(t.id);base.tasks.push({id:t.id,title:t.title,done:t.done===true});
  }
  return base;
}
/** Keep the active logical scope unless it was deleted; recover the
 * nearest live ancestor even for tombstones received from another device. */
export function survivingCollection(id:string,collections:ReadonlyMap<string,CollectionRecord>):string|undefined{
  const seen=new Set<string>();let current:string|undefined=id;
  while(current&&!seen.has(current)){
    seen.add(current);const c=collections.get(current);if(!c)return;
    if(!c.deleted)return c.id;current=c.parent;
  }
}
export function readIndex(raw:string):WorkspaceIndex {
  const data=record(JSON.parse(raw));
  if(typeof data.version==="number"&&Number.isInteger(data.version)&&data.version>1)throw new SchemaVersionError("workspace-index",data.version,1);
  if(data.version!==1||!Array.isArray(data.resources)||!Array.isArray(data.collections)||!Array.isArray(data.scopes))throw Error("Unsupported or invalid workspace index");
  const stamp=(v:Record<string,unknown>)=>typeof v.updated==="number"&&Number.isFinite(v.updated)?v.updated:0;
  const resources:ResourceRecord[]=data.resources.map(item=>{
    const v=record(item);
    if(typeof v.id!=="string"||typeof v.path!=="string"||!validPath(v.path)||isMetadata(v.path))throw Error("Invalid resource record");
    return {...readAppearance(v),id:v.id,path:v.path,title:typeof v.title==="string"?v.title:undefined,names:strings(v.names),derivedFrom:strings(v.derivedFrom),hash:typeof v.hash==="string"?v.hash:undefined,updated:stamp(v),deleted:v.deleted===true,archived:v.archived===true};
  });
  const collections:CollectionRecord[]=data.collections.map(item=>{
    const v=record(item);
    if(typeof v.id!=="string"||typeof v.title!=="string"||!["folder","project","query"].includes(String(v.kind)))throw Error("Invalid collection record");
    return {...readAppearance(v),id:v.id,title:v.title,kind:v.kind as CollectionKind,parent:typeof v.parent==="string"?v.parent:undefined,members:strings(v.members),related:strings(v.related),
      membership:Object.fromEntries(Object.entries(record(v.membership)).flatMap(([id,x])=>{const m=record(x);return typeof m.present==="boolean"&&typeof m.updated==="number"&&Number.isFinite(m.updated)?[[id,{present:m.present,updated:m.updated}]]:[];})),
      project:v.kind==="project"||v.project!==undefined?readProject(v.project):undefined,query:readQuery(v.query),view:readView(v.view),home:typeof v.home==="string"?v.home:undefined,originalFolder:typeof v.originalFolder==="string"?v.originalFolder:undefined,template:typeof v.template==="string"?v.template:undefined,archived:v.archived===true,updated:stamp(v),deleted:v.deleted===true};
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
const valueText=(v:unknown):string=>Array.isArray(v)?v.map(valueText).join(" "):v===null||v===undefined?"":typeof v==="string"?v:typeof v==="number"||typeof v==="boolean"||typeof v==="bigint"?String(v):typeof v==="object"?JSON.stringify(v):"";
/** Search names, aliases, tags, properties, types, paths, dates and tasks.
 * Quoted phrases remain one term; OR groups are separated before matching. */
export function matchesSearch(r:Resource,input:string):boolean{
  const tokens=(input.match(/(?:[^\s"]|"[^"]*")+/g)||[]).filter(t=>t.toUpperCase()!=="AND");
  const managed=isManagedNote(r.path)||!!managedAssetHash(r.path);
  const safe=(value:string)=>!managed||!isStorageIdentifier(value);
  const props=Object.entries(r.properties).filter(([key])=>key!=="compressed-id");
  const hay=lower([r.title||"",...(!managed?[r.path]:[]),...(r.names||[]),...r.tags,...props.flatMap(([,v])=>Array.isArray(v)?v.map(valueText):[valueText(v)])].filter(safe).join(" "));
  const term=(raw:string)=>{
    const exclude=raw.startsWith("-")&&raw.length>1;
    const quoted=raw.replace(/^-/,"").startsWith('"');
    const t=raw.replace(/^-/,"").replace(/"/g,"");
    const v=lower(t);let match:boolean;
    if(!quoted&&v.startsWith("#")){
      const tag=v.slice(1);match=tag?r.tags.some(x=>{const n=lower(x.replace(/^#/,""));return n===tag||n.startsWith(tag+"/");}):!!r.tags.length;
    }else if(!quoted&&v.startsWith(".")){
      const [key,...value]=t.slice(1).split("=");const keys=props.map(([k])=>k).filter(k=>lower(k).startsWith(lower(key||"")));
      match=keys.some(k=>!value.length||lower(valueText(r.properties[k])).includes(lower(value.join("="))));
    }else if(!quoted&&v.startsWith("ext:"))match=r.extension.toLowerCase()===v.slice(4).replace(/^\./,"");
    else if(!quoted&&v.startsWith("folder:")){const path=r.path.includes("/")?r.path.slice(0,r.path.lastIndexOf("/")):"";const p=v.slice(7);match=p.startsWith("/")?lower(path)===p.slice(1):lower(path).includes(p);}
    else if(!quoted&&v==="has:task")match=!!r.tasks&&r.tasks.done<r.tasks.total;
    else if(!quoted&&v.startsWith("@")){
      const matchDate=(stamp:number,range:string)=>{const d=new Date(stamp),now=new Date(),start=new Date(now.getFullYear(),now.getMonth(),now.getDate());let from=+start,to=from+86400000;
        if(range==="yesterday"){from-=86400000;to-=86400000;}
        else if(range==="last7d")from-=6*86400000;
        else if(range==="last30d")from-=29*86400000;
        else if(range==="thisweek")from-=(start.getDay()+6)%7*86400000;
        else if(range==="thismonth")from=+new Date(now.getFullYear(),now.getMonth(),1);
        else if(range!=="today"){const iso=[d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");return /^\d{4}(?:-\d{2}){0,2}$/.test(range)&&iso.startsWith(range);}
        return stamp>=from&&stamp<to;};
      const range=v.slice(1);match=matchDate(range.startsWith("c:")?r.created:r.modified,range.replace(/^[cm]:/,""));
    }else match=hay.includes(v);
    return exclude?!match:match;
  };
  const groups:string[][]=[[]];for(const token of tokens){if(token.toUpperCase()==="OR")groups.push([]);else groups[groups.length-1]!.push(token);}
  return tokens.length===0||groups.some(group=>group.length>0&&group.every(term));
}
export function matchesRule(r:Resource,q:QueryRule):boolean {
  if(q.text.trim()&&!matchesSearch(r,q.text.trim()))return false;
  if(q.kind!=="all"&&r.kind!==q.kind)return false;
  const tag=lower(q.tag.trim().replace(/^#/,""));
  if(tag&&!r.tags.some(t=>lower(t.replace(/^#/,""))===tag||lower(t.replace(/^#/,"")).startsWith(tag+"/")))return false;
  if(q.property){if(!Object.prototype.hasOwnProperty.call(r.properties,q.property))return false;
    if(q.value&&!lower(valueText(r.properties[q.property])).includes(lower(q.value)))return false;}
  return true;
}
export function hiddenMatch(r:Resource,pattern:string):boolean {
  if(r.hidden)return true;
  for(const term of pattern.split(",").map(x=>x.trim()).filter(Boolean)){
    const query=term.split("*").map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join(".*");
    try { if(new RegExp("^"+query+"$","i").test(r.title||"")||new RegExp("^"+query+"$","i").test(r.path))return true; }catch{/* An invalid optional wildcard query cannot match. */}
  }
  return false;
}
export function hasQuery(q:QueryRule):boolean{return Boolean(q.text||q.tag||q.property||q.kind!=="all");}
export function collectionResources(c:CollectionRecord,resources:Resource[]):Resource[] {
  const ids=new Set(c.members);
  return resources.filter(r=>ids.has(r.id)||((c.kind==="query"||hasQuery(c.query))&&matchesRule(r,c.query)));
}
/** Resolve a virtual location without making a physical directory part of it.
 * Prefer the opening collection; multiple memberships have no unique parent. */
export function virtualCollectionPath(resource:Resource,collections:CollectionRecord[],preferred?:string,parents:Resource[]=[]):string[]{
  const live=collections.filter(c=>!c.deleted&&!c.archived),byId=new Map(live.map(c=>[c.id,c]));
  const chain=(id:string)=>{
    const result:CollectionRecord[]=[],seen=new Set<string>();let c=byId.get(id);
    while(c&&!seen.has(c.id)){seen.add(c.id);result.unshift(c);c=c.parent?byId.get(c.parent):undefined;}
    return result;
  };
  const eligible=(r:Resource)=>live.filter(c=>collectionResources(c,[r]).length).map(c=>chain(c.id));
  const direct=eligible(resource);
  const candidates=[...direct.map(path=>({path,extra:[] as string[]})),...parents.filter(r=>r.kind==="note"&&!r.archived).flatMap(r=>eligible(r).map(path=>({path,extra:[r.title||r.path.split("/").pop()||""]})))];
  const selected=preferred?candidates.filter(c=>c.path.some(x=>x.id===preferred)):[];
  const options=selected.length?selected:candidates;
  options.sort((a,b)=>a.extra.length-b.extra.length||a.path.length-b.path.length||a.path.map(c=>c.id).join("/").localeCompare(b.path.map(c=>c.id).join("/")));
  const best=options[0];return best?[...best.path.map(c=>c.title),...best.extra]:[];
}
export function visibleResources(resources:Resource[],view:ViewConfig,sort=true):Resource[] {
  const query={...defaultQuery(),text:view.filter,kind:view.kind};
  const hasText=!!query.text.trim(),filterKind=query.kind!=="all",hasPattern=!!view.hiddenPattern.trim();
  const result=resources.filter(r=>(view.showHidden||!r.hidden&&(!hasPattern||!hiddenMatch(r,view.hiddenPattern)))&&
    (!filterKind||r.kind===query.kind)&&(!hasText||matchesRule(r,query)));
  if(!sort||result.length<2)return result;
  const pinned=new Set(view.pinned),order=new Map(view.order.map((id,i)=>[id,i]));
  const direction=view.descending?-1:1;
  return result.sort((a,b)=>{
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
export function groupKey(r:Resource,group:GroupMode,propertyKey=""):string {
  if(group==="property")return valueText(r.properties[propertyKey])||"—";
  if(group==="folder")return r.path.includes("/")?r.path.slice(0,r.path.lastIndexOf("/")):"/";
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
