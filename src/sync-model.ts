import {hasControlCharacters} from "./data-validation.ts";
import {parseRecord,isList,isRecord,isSafeInteger} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat.ts";
import {pluginKey,profileIds} from "./sync-plugin-model.ts";
/** Portable file identities, manifests and three-way reconciliation.
 * No Obsidian or network dependencies. Missing entries are deletions only
 * if a previously acknowledged common ancestor exists. */
export const MIB=1024*1024;
export const DEFAULT_LIMIT_MIB=128;
export const MAX_LIMIT_MIB=512;
export const MAX_FILE_BYTES=MAX_LIMIT_MIB*MIB;
export const validLimitMiB=(n:unknown):n is number=>typeof n==="number"&&Number.isInteger(n)&&n>=1&&n<=MAX_LIMIT_MIB;
export const limitBytes=(n:number)=>{if(!validLimitMiB(n))throw Error("Invalid capacity limit");return n*MIB;};
export const zipInputLimit=(n:number)=>limitBytes(n)+64*MIB;
export type CapacityLimits={maxFileMiB:number;maxZipMiB:number};
export const defaultLimits:CapacityLimits={maxFileMiB:DEFAULT_LIMIT_MIB,maxZipMiB:DEFAULT_LIMIT_MIB};
export type RemoteBackend="webdav"|"s3"|"selfhost"|"p2p"|"onedrive"|"gdrive";
export type RemoteSelection=RemoteBackend|"off";
export type SyncSchedule="manual"|"scheduled"|"live";
export type InitialSyncMode="create"|"join"|"merge";
export const backendCapabilities=(backend:RemoteBackend)=>{
  // Cloud adapters perform REST metadata requests, not change subscriptions.
  // Do not offer rapid polling until a provider-native change feed is supported.
  const cloud=backend==="onedrive"||backend==="gdrive";
  return {live:!cloud,realtime:backend==="selfhost"||backend==="p2p",historyGc:true,cloud};
};
export const availableSyncSchedules=(backend:RemoteBackend):SyncSchedule[]=>backendCapabilities(backend).live?["manual","scheduled","live"]:["manual","scheduled"];

export function syncSchedule(c:Pick<SyncConfig,"autoSync"|"liveSync">){return !c.autoSync?"manual":c.liveSync?"live":"scheduled";}
export function backupSchedule(c:Pick<SyncConfig,"autoBackup"|"archiveScheduled">){return !c.autoBackup?"manual":c.archiveScheduled?"archive":"scheduled";}

export const MAX_MANIFEST_BYTES=32*1024*1024;
export const MAX_ENTRIES=150000;
export const MAX_GC_OBJECTS=200000;
export const MAX_GC_BYTES=128*MIB;
export const INDEX_KEY="vault/Compressed Workspace/index.json";
export type Entry={path:string;hash:string;size:number;id?:string;room?:string};
export type Manifest={version:1;entries:Entry[]};
export type Snapshot={version:1;id:string;created:number;reason:string;entries:Entry[]};
export type Stamp={mtime:number;size:number;hash:string;id?:string};
export type SyncConfig=CapacityLimits&{initialSyncMode:InitialSyncMode;syncBackend:RemoteBackend;backupBackend:RemoteBackend;s3Region:string;backupS3Region:string;s3AddressStyle:"auto"|"path"|"virtual";backupS3AddressStyle:"auto"|"path"|"virtual";remoteHistoryKeep:number;p2pTopology:"single"|"replicated";backupP2pTopology:"single"|"replicated";p2pRole:"host"|"client";backupP2pRole:"host"|"client";p2pStun:string;backupP2pStun:string;p2pRelayOnly:boolean;backupP2pRelayOnly:boolean;collaborationMode:"off"|"sync"|"server";collaborationUrl:string;collaborationUsername:string;collaborationName:string;showCollaborationStatus:boolean;autoBackup:boolean;archiveScheduled:boolean;backupUrl:string;backupUsername:string;backupMinutes:number;backupKeep:number;autoSync:boolean;syncMinutes:number;liveSync:boolean;pollSeconds:number;mergeNotes:boolean;profilePlugins:string[];profileData:boolean;url:string;username:string;backupConfig:boolean;backupPlugins:boolean;syncConfig:boolean;allowHttp:boolean};
export const syncDefaults:SyncConfig={...defaultLimits,initialSyncMode:"merge",syncBackend:"webdav",backupBackend:"webdav",s3Region:"us-east-1",backupS3Region:"us-east-1",s3AddressStyle:"auto",backupS3AddressStyle:"auto",remoteHistoryKeep:0,p2pTopology:"single",backupP2pTopology:"single",p2pRole:"client",backupP2pRole:"client",p2pStun:"",backupP2pStun:"",p2pRelayOnly:false,backupP2pRelayOnly:false,collaborationMode:"off",collaborationUrl:"",collaborationUsername:"",collaborationName:"",showCollaborationStatus:true,autoBackup:false,archiveScheduled:false,backupUrl:"",backupUsername:"",backupMinutes:60,backupKeep:0,autoSync:false,syncMinutes:5,liveSync:false,pollSeconds:5,mergeNotes:true,profilePlugins:[],profileData:false,url:"",username:"",backupConfig:true,backupPlugins:false,syncConfig:false,allowHttp:false};
export function readSyncConfig(raw:unknown):SyncConfig{
  const v=raw&&typeof raw==="object"?raw as Record<string,unknown>:{};
  const result={...syncDefaults};
  if(v.initialSyncMode==="join"||v.initialSyncMode==="create")result.initialSyncMode=v.initialSyncMode;
  for(const k of ["autoBackup","archiveScheduled","autoSync","liveSync","mergeNotes","profileData","backupConfig","backupPlugins","syncConfig","allowHttp","showCollaborationStatus"] as const)if(typeof v[k]==="boolean")result[k]=v[k];
  for(const k of ["backupMinutes","syncMinutes"] as const)if(typeof v[k]==="number"&&Number.isInteger(v[k])&&v[k]>=1&&v[k]<=1440)result[k]=v[k];
  if(typeof v.backupKeep==="number"&&Number.isInteger(v.backupKeep)&&v.backupKeep>=0&&v.backupKeep<=10000)result.backupKeep=v.backupKeep;
  if(typeof v.pollSeconds==="number"&&Number.isInteger(v.pollSeconds)&&v.pollSeconds>=2&&v.pollSeconds<=60)result.pollSeconds=v.pollSeconds;
  for(const k of ["maxFileMiB","maxZipMiB"] as const)if(validLimitMiB(v[k]))result[k]=v[k];
  for(const k of ["s3Region","backupS3Region"] as const)if(typeof v[k]==="string"&&/^[a-z0-9-]{1,64}$/.test(v[k]))result[k]=v[k];
  for(const [k,url] of [["syncBackend","url"],["backupBackend","backupUrl"]] as const){
    if(v[k]==="webdav"||v[k]==="s3"||v[k]==="selfhost"||v[k]==="p2p"||v[k]==="onedrive"||v[k]==="gdrive")result[k]=v[k];
    else if(typeof v[url]==="string"&&v[url])result[k]="webdav";
  }
  if(typeof v.remoteHistoryKeep==="number"&&Number.isInteger(v.remoteHistoryKeep)&&v.remoteHistoryKeep>=0&&v.remoteHistoryKeep<=100)result.remoteHistoryKeep=v.remoteHistoryKeep;
  for(const k of ["s3AddressStyle","backupS3AddressStyle"] as const)if(v[k]==="auto"||v[k]==="path"||v[k]==="virtual")result[k]=v[k];
  for(const k of ["p2pTopology","backupP2pTopology"] as const)if(v[k]==="single"||v[k]==="replicated")result[k]=v[k];
  for(const k of ["p2pRole","backupP2pRole"] as const)if(v[k]==="host"||v[k]==="client")result[k]=v[k];
  for(const k of ["p2pRelayOnly","backupP2pRelayOnly"] as const)if(typeof v[k]==="boolean")result[k]=v[k];
  for(const k of ["p2pStun","backupP2pStun"] as const)if(typeof v[k]==="string"&&v[k].length<=256)result[k]=v[k].trim();
  if(v.collaborationMode==="sync"||v.collaborationMode==="server")result.collaborationMode=v.collaborationMode;
  result.profilePlugins=profileIds(v.profilePlugins);
  for(const k of ["url","username","backupUrl","backupUsername","collaborationUrl","collaborationUsername","collaborationName"] as const)if(typeof v[k]==="string")result[k]=v[k].trim();
  if(!backendCapabilities(result.syncBackend).live)result.liveSync=false;
  if(!result.url){result.autoSync=false;result.liveSync=false;}
  if(result.collaborationMode==="sync"&&(!result.url||!backendCapabilities(result.syncBackend).realtime))result.collaborationMode="off";
  return result;
}
export type SyncSaveInput={
  next:SyncConfig;
  previous:SyncConfig;
  section:"sync"|"backup";
  password?:string;
  passphrase?:string;
  backupPassword?:string;
  backupPhrase?:string;
  collabPassword?:string;
  collabPhrase?:string;
  initialSyncPending?:boolean;
};
export type SyncSavePlan={
  syncConnectionChanged:boolean;
  testSync:boolean;
  testBackup:boolean;
  testCollaboration:boolean;
  runInitialSync:boolean;
  needsRemoteJob:boolean;
};
export function planSyncSave(input:SyncSaveInput):SyncSavePlan{
  const {next:c,previous:old,section}=input;
  const showSync=section==="sync";
  const syncConnectionChanged=!!c.url&&(
    c.initialSyncMode!==old.initialSyncMode||
    c.url!==old.url||
    c.username!==old.username||
    c.syncBackend!==old.syncBackend||
    c.s3Region!==old.s3Region||
    c.s3AddressStyle!==old.s3AddressStyle||
    c.p2pTopology!==old.p2pTopology||
    c.p2pRole!==old.p2pRole||
    c.p2pStun!==old.p2pStun||
    c.p2pRelayOnly!==old.p2pRelayOnly||
    (showSync&&c.allowHttp!==old.allowHttp)||
    !!input.password||
    !!input.passphrase
  );
  const testSync=!!c.url&&(syncConnectionChanged||(c.autoSync&&!old.autoSync)||c.remoteHistoryKeep!==old.remoteHistoryKeep);
  const testBackup=!!c.backupUrl&&(
    c.backupUrl!==old.backupUrl||
    c.backupUsername!==old.backupUsername||
    c.backupBackend!==old.backupBackend||
    c.backupS3Region!==old.backupS3Region||
    c.backupS3AddressStyle!==old.backupS3AddressStyle||
    c.backupP2pTopology!==old.backupP2pTopology||
    c.backupP2pRole!==old.backupP2pRole||
    c.backupP2pStun!==old.backupP2pStun||
    c.backupP2pRelayOnly!==old.backupP2pRelayOnly||
    (!showSync&&c.allowHttp!==old.allowHttp)||
    !!input.backupPassword||
    !!input.backupPhrase||
    (c.archiveScheduled&&!old.archiveScheduled)
  );
  const testCollaboration=c.collaborationMode==="server"?(
    c.collaborationMode!==old.collaborationMode||
    c.collaborationUrl!==old.collaborationUrl||
    c.collaborationUsername!==old.collaborationUsername||
    (showSync&&c.allowHttp!==old.allowHttp)||
    !!input.collabPassword||
    !!input.collabPhrase
  ):c.collaborationMode==="sync"?(
    c.collaborationMode!==old.collaborationMode||
    c.url!==old.url||
    c.username!==old.username||
    c.syncBackend!==old.syncBackend||
    (showSync&&c.allowHttp!==old.allowHttp)||
    !!input.password||
    !!input.passphrase
  ):false;
  const runInitialSync=showSync&&!!c.url&&syncConnectionChanged&&c.initialSyncMode!=="merge"&&input.initialSyncPending!==false;
  const needsRemoteJob=testSync||testBackup||testCollaboration||runInitialSync;
  return {syncConnectionChanged,testSync,testBackup,testCollaboration,runInitialSync,needsRemoteJob};
}
export const isHash=(s:unknown):s is string=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
export function portablePath(path:string):boolean{
  return !!path&&path.length<=4096&&path.split("/").every(s=>!!s&&s!=="."&&s!==".."&&!(hasControlCharacters(s)||/[\\:*?"<>|]/.test(s))&&!/[ .]$/.test(s)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s));
}
export function allowedConfig(relative:string,plugins=false):boolean{
  if(!portablePath(relative))return false;
  if(["app.json","appearance.json","hotkeys.json","core-plugins.json","core-plugins-migration.json"].includes(relative))return true;
  if(/^themes\/[^/.][^/]*\/(manifest\.json|theme\.css)$/.test(relative)||/^snippets\/[^/.][^/]*\.css$/.test(relative))return true;
  // Community plugin code, enabled list and potentially sensitive data are
  // explicit backup-only opt-ins. Never distribute executable code by sync.
  return plugins&&(relative==="community-plugins.json"||/^plugins\/(?!compressed-obsidian\/)[^/]+\/(manifest\.json|main\.js|styles\.css|data\.json)$/.test(relative));
}
export function validKey(path:string,plugins=false):boolean{
  if(!portablePath(path))return false;
  if(path.startsWith("vault/"))return !path.slice(6).split("/").some(s=>s.startsWith("."));
  return !!pluginKey(path)||path.startsWith("config/")&&allowedConfig(path.slice(7),plugins);
}
export function validateEntries(value:unknown,plugins=false):Entry[]{
  if(!isList(value)||value.length>MAX_ENTRIES)throw Error("Invalid manifest entry count");
  const seen=new Set<string>(),ids=new Set<string>(),files=new Set<string>(),folders=new Set<string>(),entries:Entry[]=[];
  for(const item of value){
    if(!isRecord(item))throw Error("Invalid manifest entry");
    const {path,hash,size,id,room}=item;
    if(typeof path!=="string"||!validKey(path,plugins)||!isHash(hash)||typeof size!=="number"||!Number.isSafeInteger(size)||size<0||size>MAX_FILE_BYTES)throw Error("Invalid manifest path or content size");
    const key=path.normalize("NFC").toLowerCase();
    if(seen.has(key)||folders.has(key))throw Error("Duplicate or incompatible manifest path: "+path);
    const segments=key.split("/");
    for(let i=1;i<segments.length;i++){const parent=segments.slice(0,i).join("/");if(files.has(parent))throw Error("File/folder path collision: "+path);folders.add(parent);}
    seen.add(key);files.add(key);if(id!==undefined&&(typeof id!=="string"||!id||id.length>4096||(hasControlCharacters(id))))throw Error("Invalid resource identity");
    if(typeof id==="string"){if(ids.has(id))throw Error("Duplicate resource identity: "+id);ids.add(id);}
    if(room!==undefined&&(typeof room!=="string"||!/^[0-9a-f]{32}$/.test(room)||!/^vault\/.*\.md$/i.test(path)))throw Error("Invalid collaboration room generation");
    entries.push({path,hash,size,...(typeof id==="string"?{id}:{}),...(typeof room==="string"?{room}:{})});
  }
  return entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
export function readManifest(raw:string,plugins=false):Manifest{
  if(raw.length>MAX_MANIFEST_BYTES)throw Error("Manifest too large");
  const m=parseRecord(raw);
  if(typeof m?.version==="number"&&Number.isInteger(m.version)&&m.version>1)throw new SchemaVersionError("sync-manifest",m.version,1);
  if(m?.version!==1)throw Error("Unsupported sync manifest");
  return {version:1,entries:validateEntries(m.entries,plugins)};
}
export function readSnapshot(raw:string):Snapshot{
  const m=readManifest(raw,true),s=parseRecord(raw);
  if(typeof s.id!=="string"||!/^[a-f0-9-]{36}$/.test(s.id)||!isSafeInteger(s.created)||s.created<0||typeof s.reason!=="string"||s.reason.length>100)throw Error("Invalid backup snapshot");
  return {...m,id:s.id,created:s.created,reason:s.reason};
}
export const entriesByPath=(entries:readonly Entry[])=>new Map(entries.map(e=>[e.path,e]));
export const sameEntry=(a:Entry|undefined,b:Entry|undefined)=>a?.hash===b?.hash&&a?.size===b?.size;
/** Content equality alone cannot authorize a destructive conflict choice. */
export const sameVersion=(a:Entry|undefined,b:Entry|undefined)=>sameEntry(a,b)&&a?.id===b?.id&&a?.room===b?.room;
export type Change={path:string;local?:Entry;remote?:Entry;base?:Entry;action:"equal"|"push"|"pull"|"conflict";related?:string;group?:string;invalid?:("local"|"remote")[];reason?:string};
export type ConflictChoice={path:string;local?:Entry;remote?:Entry};
export const requiresVersion=(path:string)=>path===INDEX_KEY||pluginKey(path)?.kind==="metadata";
export function reconcile(local:Entry[],remote:Entry[],base:Entry[],include:(path:string)=>boolean=()=>true):Change[]{
  const l=entriesByPath(local),r=entriesByPath(remote),b=entriesByPath(base);
  return [...new Set([...l.keys(),...r.keys(),...b.keys()])].sort().filter(include).map(path=>{
    const local=l.get(path),remote=r.get(path),base=b.get(path);
    const matches=(a:Entry|undefined,b:Entry|undefined)=>sameEntry(a,b)&&(!a?.id||!b?.id||a.id===b.id);
    const action=matches(local,remote)?"equal":matches(local,base)?"pull":matches(remote,base)?"push":"conflict";
    return {path,local,remote,base,action};
  });
}
export function normalizeRemoteUrl(value:string,allowHttp:boolean):string{
  const url=new URL(value.trim());
  if((url.protocol!=="https:"&&!(allowHttp&&url.protocol==="http:"))||url.username||url.password||url.search||url.hash)throw Error("Use an HTTPS WebDAV collection URL (HTTP only with explicit opt-in), without embedded credentials or query.");
  url.pathname=url.pathname.replace(/\/+$/,"")+"/";
  return url.href;
}
export function selfHostBase(value:string,allowHttp:boolean):string{
  const url=new URL(normalizeRemoteUrl(value,allowHttp));
  url.pathname=url.pathname.replace(/\/vault\/[a-zA-Z0-9_-]{1,80}\/$/,"/");
  return url.href;
}
export function archiveUrl(config:Pick<SyncConfig,"url"|"backupUrl"|"allowHttp">):string{
  const url=normalizeRemoteUrl(config.backupUrl,config.allowHttp);
  if(config.url&&url===normalizeRemoteUrl(config.url,config.allowHttp))throw Error("Use a separate collection for encrypted backups");
  return url;
}
export const textBytes=(value:string):ArrayBuffer=>new TextEncoder().encode(value).buffer;
export const decodeText=(value:ArrayBuffer)=>new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(value);
export async function sha256(value:ArrayBuffer):Promise<string>{return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",value)),b=>b.toString(16).padStart(2,"0")).join("");}

export const isVaultNote=(key:string)=>/^vault\/.*\.md$/i.test(key);
export async function legacyIdentity(path:string,hash:string){
  return "file:"+await sha256(textBytes(path+"\n"+hash));
}

export type MovePair={old:Change;next:Change;direction:"push"|"pull"};
/** Group a rename by stable resource identity, or a unique unchanged
 * hash for legacy files. Do not guess an ambiguous same-content move.
 * Block BOTH paths if the other device edited/renamed the original. */
export function planMoves(actions:Change[]):MovePair[]{
  const result:MovePair[]=[];
  const bySide=(side:"local"|"remote")=>{
    const present=actions.filter(c=>c[side]),byId=new Map<string,Change[]>(),byHash=new Map<string,Change[]>();
    const add=(map:Map<string,Change[]>,key:string,c:Change)=>{const list=map.get(key);if(list)list.push(c);else map.set(key,[c]);};
    for(const c of present){const e=c[side]!;if(e.id)add(byId,e.id,c);add(byHash,e.hash,c);}
    return {byId,byHash};
  };
  const local=bySide("local"),remote=bySide("remote"),used=new Set<string>();
  const find=(old:Change,side:"local"|"remote",maps:ReturnType<typeof bySide>)=>{
    const base=old.base;if(!base||old[side]||!old.path.startsWith("vault/")||old.path===INDEX_KEY)return undefined;
    const exact=base.id?maps.byId.get(base.id):undefined,hash=maps.byHash.get(base.hash);
    const candidates=base.id?exact?.length===1?exact:[]:hash?.length===1?hash:[];
    const c=candidates[0];return c&&c.path!==old.path&&!c.base&&c.path.startsWith("vault/")?c:undefined;
  };
  const block=(a:Change,b:Change,reason:string)=>{a.action=b.action="conflict";a.related=b.path;b.related=a.path;a.reason=b.reason=reason;};
  for(const old of actions){
    if(!old.base||used.has(old.path))continue;
    const l=find(old,"local",local),r=find(old,"remote",remote);
    if(!l&&!r)continue;
    if(l&&r){
      if(l.path!==r.path){block(l,r,"Divergent rename");old.action="conflict";old.reason="Divergent rename";old.related=l.path;}
      continue;
    }
    const next=(l||r)!,direction=l?"push":"pull";
    if(used.has(next.path))continue;
    used.add(old.path);used.add(next.path);
    if(old.action===direction&&next.action===direction&&!(direction==="pull"?next.local:next.remote)){
      result.push({old,next,direction});
    }else block(old,next,"Rename conflicts with a modification or deletion");
  }
  return result;
}

/** Find conflicts that cannot be handled by independent path decisions.
 * Each side is valid on its own. Detect collisions in the proposed merged
 * namespace before any blob upload, destructive write or checkpoint change. */
export function groupStructuralConflicts(actions:Change[],local:readonly Entry[],remote:readonly Entry[]):string[][]{
  const parents=new Map<string,string>(),flags=new Set<string>(),reasons=new Map<string,string>();
  const root=(x:string):string=>{
    let r=x;while(parents.has(r)&&parents.get(r)!==r)r=parents.get(r)!;
    let p=x;while(parents.has(p)&&parents.get(p)!==p){const n=parents.get(p)!;parents.set(p,r);p=n;}
    return r;
  };
  const link=(a:string,b:string,reason?:string)=>{
    if(a===b)return;const x=root(a),y=root(b);if(x!==y)parents.set(y,x);parents.set(x,x);
    if(reason){flags.add(a);flags.add(b);reasons.set(a,reason);reasons.set(b,reason);}
  };
  for(const c of actions)if(c.related)link(c.path,c.related,c.reason??"Related rename");
  const check=(entries:Iterable<Entry>)=>{
    const paths=new Map<string,string>(),ids=new Map<string,string>();
    for(const e of entries){
      const key=e.path.normalize("NFC").toLowerCase(),old=paths.get(key);
      if(old&&old!==e.path)link(old,e.path,"Case or Unicode path collision");
      paths.set(key,e.path);
      if(e.id){const other=ids.get(e.id);if(other&&other!==e.path)link(other,e.path,"Duplicate resource identity");else ids.set(e.id,e.path);}
    }
    // Check ancestors in the completed path map, independent of iteration order.
    for(const [key,path] of paths){
      for(let at=key.lastIndexOf("/");at>=0;at=key.lastIndexOf("/",at-1)){
        const parent=paths.get(key.slice(0,at));if(parent)link(parent,path,"File/folder path collision");
      }
    }
  };
  const l=entriesByPath(local),r=entriesByPath(remote);
  for(const c of actions){
    if(c.action==="push"){if(c.local)r.set(c.path,c.local);else r.delete(c.path);}
    if(c.action==="pull"){if(c.remote)l.set(c.path,c.remote);else l.delete(c.path);}
  }
  check(l.values());check(r.values());
  // A conflicted identity includes its old baseline path even if both
  // devices already removed that path. Otherwise checkpointing a chosen
  // rename would leave two entries for the same resource.
  const byId=new Map<string,string>();
  for(const c of actions)for(const e of [c.local,c.remote,c.base])if(e?.id){
    const old=byId.get(e.id);if(old)link(old,c.path);else byId.set(e.id,c.path);
  }
  const flagged=new Set([...flags].map(root)),groups=new Map<string,string[]>();
  for(const path of new Set([...parents.keys(),...flags])){
    const key=root(path);if(!flagged.has(key))continue;
    const group=groups.get(key)??[];group.push(path);groups.set(key,group);
  }
  const byPath=new Map(actions.map(c=>[c.path,c]));
  const result=[...groups.values()].map(paths=>paths.sort()).sort((a,b)=>a[0]!.localeCompare(b[0]!));
  for(const paths of result){
    const group=paths[0]!,reason=paths.map(p=>reasons.get(p)).find(Boolean)??"Related path conflict";
    for(const path of paths){const c=byPath.get(path);if(c){c.action="conflict";c.group=group;c.related=c.related??paths.find(p=>p!==path);c.reason=c.reason??reason;}}
  }
  return result;
}
