import {parseRecord,isList,isRecord,isString} from "./data-validation.ts";
import {scheduleTimeout} from "./runtime-timers.ts";
import {entriesByPath,INDEX_KEY,defaultLimits,limitBytes,zipInputLimit,type CapacityLimits,MAX_ENTRIES,planMoves,reconcile,sameEntry,sameVersion,groupStructuralConflicts,requiresVersion,sha256,validKey,allowedConfig,validateEntries,readSnapshot,textBytes,decodeText,isVaultNote,legacyIdentity,type Change,type ConflictChoice,type Entry,type Snapshot,type Stamp,type InitialSyncMode} from "./sync-model.ts";
import {emptyCheckpoint,SnapshotRepository,type Checkpoint,type Baseline} from "./sync-storage.ts";
import {readIndex,emptyIndex} from "./workspace-model.ts";
import {mergeWorkspaceIndex,validateWorkspaceIndex,retargetWorkspaceIndex} from "./sync-index.ts";
import {pluginKey,readPluginProfile} from "./sync-plugin-model.ts";
import {mergeNoteText} from "./sync-text.ts";
import {RemoteChanged,RemoteThrottle,WebDavRepository,type RemoteState} from "./sync-remote.ts";
export type Scope={config:boolean;plugins:boolean;profiles?:string[];profileData?:boolean};
export type FileStamp={path:string;mtime:number;size:number;id?:string};
export type Mutation={path:string;expected?:Entry;target?:Entry;data?:ArrayBuffer;indexBase?:ArrayBuffer;mergeIndex?:boolean;collaborate?:boolean;refreshOpen?:boolean;replaceEmptyFolder?:boolean};
export interface Source {
  /** Metadata only for ordinary vault files; enumeration of hidden config
   * is separate and strictly opt-in. No file contents are read here. */
  list(scope:Scope):Promise<FileStamp[]>;
  listChanges?(scope:Scope,paths:readonly string[]):Promise<FileStamp[]>;
  read(path:string,ignoreCancel?:boolean):Promise<{bytes:ArrayBuffer;mtime:number;size:number}>;
  move?(old:Entry,target:Entry,data:ArrayBuffer):Promise<boolean>;
  canApplyGroup?(paths:readonly string[]):boolean;
  apply(mutation:Mutation):Promise<boolean>; // false: defer (open or changed)
  flush():Promise<void>;
  flushFile?(path:string):Promise<void>;
}
export type Progress=(message:string,done?:number,total?:number)=>void;
export type DeferredReason="collaboration"|"related-collaboration"|"rename"|"index"|"profile"|"open-or-changed";
export type DeferredDetail={path:string;reason:DeferredReason;direction:"upload"|"download"|"conflict";related?:string;structural:boolean;choice?:ConflictChoice};
export type SyncReport={joining?:boolean;pushed:number;pulled:number;conflicts:Change[];deferred:string[];deferredDetails?:DeferredDetail[];errors:string[];merged:number;followup:boolean};
const structuralChange=(c:Change)=>!!c.local!==!!c.remote||!!c.local&&!!c.remote&&!!c.local.id&&!!c.remote.id&&c.local.id!==c.remote.id;
const defer=(report:SyncReport,c:Change,reason:DeferredReason,related?:string)=>{
  if(report.deferred.includes(c.path))return;
  report.deferred.push(c.path);
  (report.deferredDetails??=[]).push({path:c.path,reason,direction:c.action==="push"?"upload":c.action==="pull"?"download":"conflict",related,structural:structuralChange(c),...(reason==="collaboration"&&c.local&&c.remote&&!structuralChange(c)?{choice:{path:c.path,local:c.local,remote:c.remote}}:{})});
};
export type ArchiveRow={id:string;created:number};
const archivePath=/^vault\/snapshot-(\d{1,16})-([0-9a-f-]{36})\.json$/;
function readArchive(entries:Entry[]){
  const rows=new Map<string,ArchiveRow&{entry:Entry}>();
  for(const entry of entries){
    const match=archivePath.exec(entry.path),created=Number(match?.[1]),id=match?.[2];
    if(!id||rows.has(id)||!Number.isSafeInteger(created))throw Error("This collection contains sync data or an invalid backup catalog");
    rows.set(id,{id,created,entry});
  }
  return rows;
}
export type Resolution=ConflictChoice&{keep:"local"|"remote"|"base";group?:ConflictChoice[]};
export const included=(key:string,scope:Scope)=>{
  const profile=pluginKey(key);
  if(profile)return !!scope.profiles?.includes(profile.id)&&(profile.kind==="metadata"||!!scope.profileData);
  return key.startsWith("vault/")?validKey(key):scope.config&&key.startsWith("config/")&&allowedConfig(key.slice(7),scope.plugins);
};
const applyOrder=(path:string)=>path===INDEX_KEY?3:pluginKey(path)?.kind==="settings"?1:pluginKey(path)?.kind==="metadata"?2:0;
const pause=()=>new Promise<void>(r=>scheduleTimeout(r,0));
const sameStamp=(a:Stamp|undefined,b:Stamp)=>!!a&&a.hash===b.hash&&a.size===b.size&&a.mtime===b.mtime&&a.id===b.id;
const sameEntries=(a:readonly Entry[],b:readonly Entry[])=>a.length===b.length&&a.every((e,i)=>e.path===b[i]?.path&&sameVersion(e,b[i]));
export class SyncEngine {
  private state?:Checkpoint;
  private loading?:Promise<Checkpoint>;
  private checkpointDirty=false;
  private running=false;
  private exclusiveStorage=false;
  private dirty=new Map<string,number>();
  private revision=0;
  private invalidated=false;
  private renames=new Map<string,string>();
  private lastSafety?:Snapshot;
  private lastFullScan=0;
  private scannedScope="";
  constructor(readonly source:Source,readonly storage:SnapshotRepository,readonly progress:Progress=()=>{},readonly check:()=>void=()=>{},readonly limits:()=>CapacityLimits=()=>defaultLimits,readonly checkDisposed:()=>void=check){}
  private get fileLimit(){return limitBytes(this.limits().maxFileMiB);}
  private assertSizes(entries:readonly Entry[]){for(const e of entries)if(e.size>this.fileLimit)throw Error("File exceeds configured limit: "+e.path);}
  get busy(){return this.running;}
  get checkpointLoaded(){return this.state!==undefined;}
  get lastSync(){return this.state?.lastSync??0;}
  private publishedCache?:{entries:Entry[];paths:Set<string>};
  hasPublishedPath(url:string,path:string){
    const entries=this.state?.baselines.find(b=>b.url===url)?.entries;
    if(!entries)return false;
    if(this.publishedCache?.entries!==entries)this.publishedCache={entries,paths:new Set(entries.map(e=>e.path))};
    return this.publishedCache.paths.has(path);
  }
  publishedEntry(url:string,path:string){
    return this.state?.baselines.find(b=>b.url===url)?.entries.find(e=>e.path===path);
  }
  get pendingChanges(){return this.dirty.size>0||this.invalidated;}
  get lastBackup(){return this.state?.lastBackup??0;}
  mark(path:string){if(validKey(path,true))this.dirty.set(path,++this.revision);}
  rename(from:string,to:string){
    if(!validKey(from)||!validKey(to))return;
    const origin=this.renames.get(from)??from;
    this.renames.delete(from);this.renames.set(to,origin);
    this.mark(from);this.mark(to);
  }
  invalidate(){this.invalidated=true;++this.revision;}
  async inspect(){
    if(this.state)return this.state;
    if(!this.loading)this.loading=this.storage.load().then(state=>this.state??=state).finally(()=>{this.loading=undefined;});
    return this.loading;
  }
  private async run<T>(task:()=>Promise<T>,needCheckpoint=true){
    if(this.running)throw Error("A sync or backup job is already running");
    this.running=true;
    try{this.check();if(needCheckpoint){await this.inspect();if(this.checkpointDirty)await this.save();}return await task();}
    finally{this.running=false;}
  }
  private async save(){this.checkpointDirty=true;this.state=await this.storage.save(this.state??emptyCheckpoint());this.checkpointDirty=false;}
  private async capture(scope:Scope,force=false,incremental=false,deferSave=false):Promise<Entry[]>{
    await this.source.flush();this.check();
    this.progress("Scanning file metadata",0,0);
    const state=this.state!,cache=new Map(state.cache),next=new Map(cache);
    const dirtyBefore=new Map(this.dirty),movesBefore=new Map(this.renames),startRevision=this.revision;
    const scopeKey=JSON.stringify(scope);
    // Trust native events only within a live process and after a complete
    // enumeration. Reconcile external changes every ten minutes or on demand.
    const fast=incremental&&!force&&!this.invalidated&&this.scannedScope===scopeKey&&Date.now()-this.lastFullScan<600000&&!!this.source.listChanges;
    const paths=[...dirtyBefore.keys()].filter(k=>included(k,scope));
    const listed=fast?await this.source.listChanges!(scope,paths):await this.source.list(scope);
    if(listed.length>MAX_ENTRIES)throw Error("Too many files for this repository");
    const entries:Entry[]=[];
    if(fast){
      const touched=new Set(paths);
      for(const [key,stamp] of cache)if(included(key,scope)&&key.startsWith("vault/")&&!touched.has(key))entries.push({path:key,hash:stamp.hash,size:stamp.size,...(stamp.id?{id:stamp.id}:{})});
      for(const key of paths)next.delete(key);
      for(const key of next.keys())if(!key.startsWith("vault/")&&included(key,scope))next.delete(key);
    }
    // A rename and a subsequent create at the old path can be coalesced
    // into one scan. Reserve the original identity for the moved file.
    const movedFrom=new Set(movesBefore.values());
    const verified=new Set<string>();
    const seen=new Set<string>();let hashed=0;
    for(let i=0;i<listed.length;i++){
      this.check();const file=listed[i]!;
      if(!included(file.path,scope))throw Error("Invalid or excluded file in scan: "+file.path);
      if(file.size>this.fileLimit)throw Error("File exceeds configured limit: "+file.path);
      seen.add(file.path);
      const old=cache.get(file.path),origin=movesBefore.get(file.path);let stamp:Stamp;
      const original=origin?cache.get(origin):undefined;
      // Fast path: compare metadata and the event journal; do NOT stat or
      // hash the cached object's contents again on every startup/job.
      if(!force&&!dirtyBefore.has(file.path)&&!this.dirty.has(file.path)&&old&&old.mtime===file.mtime&&old.size===file.size)stamp=old;
      else{
        const data=await this.source.read(file.path);this.check();
        if(data.size!==data.bytes.byteLength||data.size>this.fileLimit)throw Error("File changed or exceeds size limit: "+file.path);
        const hash=await sha256(data.bytes);if(!verified.has(hash)){await this.storage.put(hash,data.bytes);verified.add(hash);}
        stamp={mtime:data.mtime,size:data.size,hash};hashed++;
        if(hashed%16===0)await pause();
      }
      if(!verified.has(stamp.hash)){
        // A missing local object must not silently produce a broken snapshot.
        if(!await this.storage.has(stamp)){
          const data=await this.source.read(file.path),hash=await sha256(data.bytes);
          await this.storage.put(hash,data.bytes);stamp={hash,mtime:data.mtime,size:data.size};hashed++;
        }
        verified.add(stamp.hash);
      }
      const reused=!original&&movedFrom.has(file.path)&&!!old?.id;
      const id=reused?(file.id&&file.id!==old.id?file.id:crypto.randomUUID()):
        original?.id??old?.id??file.id??(isVaultNote(file.path)?
        await legacyIdentity(original?origin!:file.path,original?.hash??stamp.hash):undefined);
      stamp={...stamp,id};next.set(file.path,stamp);entries.push({path:file.path,hash:stamp.hash,size:stamp.size,...(id?{id}:{})});
      if(i%32===0){this.progress("Scanning files ("+hashed+" hashed)",i,listed.length);await pause();}
    }
    let validated:Entry[];
    try{validated=validateEntries(entries,scope.plugins);}catch(e){throw Error("Local namespace is not portable. Rename/move colliding files or repair duplicate resource identities before retrying: "+String(e));}
    this.assertSizes(validated);
    if(!fast){for(const path of next.keys())if(included(path,scope)&&!seen.has(path))next.delete(path);this.lastFullScan=Date.now();this.scannedScope=scopeKey;}
    // Only clear journal entries that existed before the scan. Changes
    // arriving while the snapshot was captured must be checked next time.
    for(const [path,version] of dirtyBefore)if(included(path,scope)&&this.dirty.get(path)===version)this.dirty.delete(path);
    for(const [to,from] of movesBefore)if(this.renames.get(to)===from&&this.dirty.get(to)===undefined)this.renames.delete(to);
    if(this.revision===startRevision)this.invalidated=false;
    if(next.size!==cache.size||[...next].some(([key,stamp])=>!sameStamp(cache.get(key),stamp))){
      this.state={...state,cache:[...next]};this.checkpointDirty=true;
      if(!deferSave||hashed>=16){try{await this.save();}catch(error){this.invalidated=true;throw error;}}
    }
    this.progress("Scan complete ("+hashed+" files hashed)",listed.length,listed.length);
    return validated;
  }
  async backup(scope:Scope,reason="manual",force=false,keep=0){return this.run(async()=>{
    const entries=await this.capture(scope,force);this.check();
    let snapshot:Snapshot|undefined;
    const previous=this.state!.scheduledId;
    if(reason==="scheduled"&&previous){
      // An unchanged scheduled check must not create thousands of identical
      // manifests. If the previous version was pruned, write a fresh one.
      try{const old=await this.storage.read(previous);if(old.reason==="scheduled"&&sameEntries(old.entries,entries))snapshot=old;}catch{/* new version */}
    }
    const fresh=!snapshot;
    snapshot??=await this.storage.snapshot(entries,reason);
    this.state={...this.state!,lastBackup:Date.now(),...(reason==="scheduled"?{scheduledId:snapshot.id}:{})};await this.save();
    if(reason==="scheduled"&&fresh&&keep>0){this.check();this.exclusiveStorage=true;try{await this.storage.prune(keep,this.state,"scheduled");}finally{this.exclusiveStorage=false;}}
    return snapshot;
  });}
  async list(){return this.run(()=>this.storage.summaries(),false);}
  async snapshotInfo(id:string){return this.run(()=>this.storage.read(id),false);}
  async exportData(id:string){return this.run(async()=>{
    const s=await this.storage.read(id),total=s.entries.reduce((n,e)=>n+e.size,0);
    this.assertSizes(s.entries);if(total>limitBytes(this.limits().maxZipMiB))throw Error("ZIP export exceeds configured uncompressed content limit; use the snapshot repository for larger backups.");
    const JSZip=(await import("jszip")).default,zip=new JSZip();
    for(let i=0;i<s.entries.length;i++){this.check();const e=s.entries[i]!;zip.file(e.path,await this.storage.get(e));this.progress("Preparing backup ZIP",i+1,s.entries.length);}
    zip.file("snapshot.json",JSON.stringify(s,null,2));
    return zip.generateAsync({type:"arraybuffer",compression:"STORE"});
  },false);}
  async importData(data:ArrayBuffer){return this.run(async()=>{
    if(data.byteLength>zipInputLimit(this.limits().maxZipMiB))throw Error("ZIP backup exceeds import limit");
    const JSZip=(await import("jszip")).default,zip=await JSZip.loadAsync(data);
    if(Object.keys(zip.files).length>MAX_ENTRIES*3)throw Error("ZIP contains too many entries");
    const mf=zip.file("snapshot.json");if(!mf)throw Error("Missing backup manifest");
    // JSZip exposes the declared uncompressed size on the parsed entry;
    // our own archives are stored, so compressed bombs are rejected.
    const size=(f:unknown)=>{
      const d=(f as {_data?:{uncompressedSize?:number;compressedSize?:number;compression?:{magic?:string}}})._data;
      if(!d||d.compression?.magic!=="\x00\x00"||d.compressedSize!==d.uncompressedSize)throw Error("Only uncompressed Compressed Obsidian backup archives are supported");
      return d.uncompressedSize;
    };
    if((size(mf)??Infinity)>32*1024*1024)throw Error("Backup manifest exceeds limit");
    const snapshot=readSnapshot(await mf.async("string"));
    const total=snapshot.entries.reduce((n,e)=>n+e.size,0);this.assertSizes(snapshot.entries);if(total>limitBytes(this.limits().maxZipMiB))throw Error("ZIP content exceeds configured import limit");
    let done=0;
    for(const e of snapshot.entries){
      this.check();const f=zip.file(e.path);if(!f||size(f)!==e.size)throw Error("Missing or invalid ZIP entry: "+e.path);
      const bytes=await f.async("arraybuffer");
      await this.storage.put(e.hash,bytes,true);this.progress("Importing verified backup",++done,snapshot.entries.length);
    }
    return this.storage.snapshot(snapshot.entries,"imported");
  },false);}
  async verify(id:string){return this.run(async()=>{const s=await this.storage.read(id);this.assertSizes(s.entries);await this.storage.verify(s,(done,total)=>{this.check();this.progress("Verifying backup",done,total);});return s;},false);}
  async prune(keep:number){return this.run(async()=>{this.exclusiveStorage=true;try{return await this.storage.prune(keep,this.state!);}finally{this.exclusiveStorage=false;}});}
  async restore(id:string,path?:string){return this.run(async()=>{
    this.exclusiveStorage=true;
    try{
    const snapshot=await this.storage.read(id),targets=path?snapshot.entries.filter(e=>e.path===path):snapshot.entries;
    if(!targets.length)throw Error("No matching file in backup");this.assertSizes(targets);
    const scope={config:targets.some(e=>e.path.startsWith("config/")),plugins:targets.some(e=>e.path.startsWith("config/")&&!allowedConfig(e.path.slice(7))),profiles:[...new Set(targets.flatMap(e=>{const p=pluginKey(e.path);return p?[p.id]:[]}))],profileData:targets.some(e=>pluginKey(e.path)?.kind==="settings")};
    const current=await this.capture(scope),map=entriesByPath(current);
    // Verify the entire selected restore before modifying any live file.
    await this.storage.verify({...snapshot,entries:targets},(n,t)=>{this.check();this.progress("Verifying restore",n,t);});
    // Match historical paths to their current stable identity. An explicit
    // full restore may move the live file back to the historical name; a
    // single-file restore updates its current path instead. Neither creates
    // a second note whose aliases/backlinks could shadow the current note.
    const byId=new Map<string,Entry[]>();
    for(const e of current){
      if(e.id){const list=byId.get(e.id)??[];list.push(e);byId.set(e.id,list);}
    }
    const planned:{target:Entry;old?:Entry;source:Entry;move:boolean}[]=[];
    const occupied=new Set(current.map(e=>e.path)),assigned=new Set<string>();
    for(const source of targets){
      const atPath=map.get(source.path);
      const id=source.id??(!atPath&&isVaultNote(source.path)?await legacyIdentity(source.path,source.hash):undefined);
      const matches=id?byId.get(id):undefined;
      if(matches&&matches.length>1)throw Error("Ambiguous live resource identity: "+source.path);
      const old=matches?.[0]??atPath;
      if(old===atPath&&source.id&&old?.id&&source.id!==old.id)throw Error("Restore path belongs to another resource: "+source.path);
      if(old&&assigned.has(old.path))throw Error("Restore maps multiple versions to one resource");
      if(old)assigned.add(old.path);
      const move=!!old&&old.path!==source.path&&!path;
      const target=old&&old.path!==source.path&&!move?{...source,path:old.path}:source;
      if(move&&occupied.has(target.path))throw Error("Historical path is occupied: "+target.path);
      if(move||!sameEntry(old,target))planned.push({target,old,source,move});
    }
    if(path===INDEX_KEY){
      const historical=targets[0]!,index=parseRecord(new TextDecoder().decode(await this.storage.get(historical)));
      for(const record of isList(index.resources)?index.resources:[]){
          if(!isRecord(record)||!isString(record.id)||!isString(record.path))throw Error("Invalid historical resource record");
        const matches=byId.get(record.id);
        if(matches?.length===1&&matches[0]!.path!=="vault/"+record.path&&!record.deleted)
          throw Error("Historical index contains moved resources. Restore the full snapshot instead: "+record.path);
      }
    }
    if(planned.length)await this.storage.snapshot(current,"before-restore");
    const deferred:string[]=[],errors:string[]=[];let restored=0;
    for(const plan of [...planned].sort((a,b)=>Number(b.move)-Number(a.move)||applyOrder(a.target.path)-applyOrder(b.target.path))){
      const {target,old,source,move}=plan;this.check();
      if(!path&&(deferred.length||errors.length)&&(move||target.path===INDEX_KEY||planned.some(x=>x.move))){deferred.push(target.path);continue;}
      try{
        const data=await this.storage.get(source);this.check();
        const ok=move?await this.source.move?.(old!,target,data):await this.source.apply({path:target.path,expected:old,target,data,mergeIndex:!path&&target.path===INDEX_KEY,indexBase:!path&&target.path===INDEX_KEY&&old?await this.storage.get(old):undefined});
        if(ok){restored++;this.mark(target.path);if(move)this.mark(old!.path);}else deferred.push(target.path);
      }catch(e){errors.push(target.path+": "+String(e));}
      this.progress("Restoring files",restored+deferred.length+errors.length,planned.length);
    }
    return {restored,unchanged:targets.length-planned.length,deferred,errors};
    }finally{this.exclusiveStorage=false;}
  });}
  async protectRoomProjection(path:string,markdown:string){
    if(this.exclusiveStorage||!isVaultNote(path)||!validKey(path))throw Error("Cannot save collaboration backup");
    this.checkDisposed();
    const data=textBytes(markdown),hash=await sha256(data);
    await this.storage.put(hash,data);
    await this.storage.snapshot([{path,hash,size:data.byteLength}],"collaboration-room");
  }
  async protectNote(path:string){
    if(this.exclusiveStorage)throw Error("A sync or backup job is already running");
    this.checkDisposed();
    if(this.source.flushFile)await this.source.flushFile(path);else await this.source.flush();
    const item=await this.source.read(path,true);
    if(item.size>this.fileLimit)throw Error("File exceeds configured limit");
    const hash=await sha256(item.bytes);await this.storage.put(hash,item.bytes);
    await this.protectSync([{path,hash,size:item.size}]);
  }
  initialPending(url:string,mode:InitialSyncMode){
    const baseline=this.state?.baselines.find(b=>b.url===url);
    return !!baseline?.joining||mode!=="merge"&&!baseline;
  }
  /** A first-time receiver never publishes a partially downloaded vault.
   * The durable joining checkpoint is distinct from a common ancestor.
   * Reuse verified imported files on retry, without trusting local edits. */
  private async receiveInitial(remote:WebDavRepository,scope:Scope,head:RemoteState,local:Entry[],baseline:Baseline|undefined,paused:(key:string)=>boolean):Promise<SyncReport>{
    if(!head.etag)throw Error("No existing remote repository. Check its address or choose Create new repository on the original device.");
    if(baseline&&baseline.salt!==head.salt)throw Error("Remote repository changed during initial download");
    const incoming=entriesByPath(head.entries.filter(e=>included(e.path,scope)));
    const previous=entriesByPath(baseline?.entries??[]),current=entriesByPath(local);
    const report:SyncReport={joining:true,pushed:0,pulled:0,conflicts:[],deferred:[],errors:[],merged:0,followup:false};
    // The receiving vault may be empty or already hold identical copies.
    // Never publish or replace unrelated local notes/attachments. Explicit
    // merge is the alternative, not an implicit fallback.
    for(const entry of local){
      if(!entry.path.startsWith("vault/")||entry.path===INDEX_KEY)continue;
      if(sameEntry(entry,incoming.get(entry.path))||sameEntry(entry,previous.get(entry.path)))continue;
      throw Error("Initial download stopped: local file differs or is not in the remote repository: "+entry.path+". Use a new empty local vault, or explicitly choose Merge local and remote.");
    }
    if(current.has(INDEX_KEY)&&!incoming.has(INDEX_KEY)){
      const index=readIndex(decodeText(await this.storage.get(current.get(INDEX_KEY)!)));
      if(index.resources.length||index.collections.length||index.scopes.length)throw Error("The local workspace has metadata not present remotely. Use an empty local vault or explicit merge.");
    }
    const affected=new Set([...incoming.values()].filter(e=>!sameEntry(e,current.get(e.path))).map(e=>e.path));
    const gone=[...previous.values()].filter(e=>included(e.path,scope)&&!incoming.has(e.path));
    const removed=gone.filter(e=>current.has(e.path)&&sameEntry(e,current.get(e.path)));
    if(gone.some(e=>current.has(e.path)&&!sameEntry(e,current.get(e.path))))throw Error("A previously received file was changed locally; initial download stopped to preserve it.");
    if(gone.some(e=>e.path===INDEX_KEY))throw Error("Remote workspace index disappeared during initial download");
    const removedPaths=new Set(removed.map(e=>e.path));
    const safety=local.filter(e=>affected.has(e.path)||removedPaths.has(e.path));
    const resulting=new Map(current);
    for(const entry of removed)resulting.delete(entry.path);
    for(const entry of incoming.values())resulting.set(entry.path,entry);
    // Existing copied notes may have provisional identity metadata; verify
    // against the authoritative incoming identity and resulting namespace.
    validateEntries([...resulting.values()]);
    const cache=new Map(this.state!.cache);
    const acknowledge=(entry:Entry)=>{
      previous.set(entry.path,entry);
      const stamp=cache.get(entry.path);
      cache.set(entry.path,{mtime:stamp&&stamp.hash===entry.hash&&stamp.size===entry.size?stamp.mtime:-1,size:entry.size,hash:entry.hash,...(entry.id?{id:entry.id}:{})});
    };
    const persist=async(joining:boolean)=>{
      const b:Baseline={url:remote.url,salt:head.salt,entries:validateEntries([...previous.values()]),...(joining?{joining:true as const}:{})};
      const others=this.state!.baselines.filter(x=>x.url!==remote.url);
      if(others.length>=16)throw Error("Too many remote repositories configured");
      this.state={...this.state!,cache:[...cache],baselines:[...others,b],...(joining?{}:{lastSync:Date.now()})};
      await this.save();
    };
    // Validate the workspace index before downloading anything else.
    const index=incoming.get(INDEX_KEY);
    if(index){const bytes=await remote.getBlob(index,head.salt);validateWorkspaceIndex(decodeText(bytes));await this.storage.put(index.hash,bytes);}
    if(safety.length)await this.protectSync(safety);
    for(const entry of gone)if(!current.has(entry.path)){previous.delete(entry.path);cache.delete(entry.path);}
    await persist(true);
    const blockedIds=new Set<string>();
    for(const entry of removed){
      this.check();
      if(paused(entry.path)){if(entry.id)blockedIds.add(entry.id);defer(report,{path:entry.path,local:current.get(entry.path),action:"pull"},"collaboration");continue;}
      try{
        if(await this.source.apply({path:entry.path,expected:current.get(entry.path)})){previous.delete(entry.path);cache.delete(entry.path);this.mark(entry.path);report.pulled++;}
        else {if(entry.id)blockedIds.add(entry.id);defer(report,{path:entry.path,local:current.get(entry.path),action:"pull"},"open-or-changed");}
      }catch(e){if(entry.id)blockedIds.add(entry.id);if(e instanceof RemoteThrottle)throw e;report.errors.push(entry.path+": "+String(e));}
    }
    const total=incoming.size+removed.length;let done=removed.length;
    for(const entry of [...incoming.values()].sort((a,b)=>applyOrder(a.path)-applyOrder(b.path))){
      this.check();const old=current.get(entry.path);
      if(sameEntry(old,entry)){acknowledge(entry);done++;continue;}
      const change:Change={path:entry.path,local:old,remote:entry,action:"pull"};
      if(entry.id&&blockedIds.has(entry.id)){defer(report,change,"rename");done++;continue;}
      if(paused(entry.path)){defer(report,change,"collaboration");done++;continue;}
      if(entry.path===INDEX_KEY&&(report.deferred.length||report.errors.length)){defer(report,change,"index",report.deferred[0]);done++;continue;}
      const profile=pluginKey(entry.path);
      if(profile?.kind==="metadata"&&(report.deferred.includes("profiles/"+profile.id+"/settings.json")||report.errors.some(e=>e.startsWith("profiles/"+profile.id+"/settings.json:")))){defer(report,change,"profile","profiles/"+profile.id+"/settings.json");done++;continue;}
      try{
        const data=await remote.getBlob(entry,head.salt);await this.storage.put(entry.hash,data);this.check();
        // The selected remote organization replaces the receiver's index,
        // but only if the current local version still matches the scan.
        if(await this.source.apply({path:entry.path,expected:old,target:entry,data,refreshOpen:true})){
          acknowledge(entry);this.mark(entry.path);report.pulled++;
        }else defer(report,change,"open-or-changed");
      }catch(e){if(e instanceof RemoteThrottle)throw e;report.errors.push(entry.path+": "+String(e));}
      this.progress("Downloading existing repository",++done,total);
      if(done%16===0)await persist(true);
    }
    await persist(true);
    if(!report.deferred.length&&!report.errors.length){
      // Do not acknowledge a remote revision that changed while downloading.
      // The next pass uses the imported baseline and safely receives its delta.
      const received=await this.capture({...scope,plugins:false},true,false),receivedByPath=entriesByPath(received);
      for(const entry of received){
        if(entry.path.startsWith("vault/")&&entry.path!==INDEX_KEY&&!sameEntry(entry,incoming.get(entry.path)))throw Error("Local files changed during initial download. Finish the download without editing, or explicitly choose merge.");
      }
      for(const entry of incoming.values()){
        if(!sameEntry(entry,receivedByPath.get(entry.path))){
          defer(report,{path:entry.path,local:receivedByPath.get(entry.path),remote:entry,action:"pull"},"open-or-changed");
        }
      }
      if(report.deferred.length)return report;
      // capture may refresh stamps; preserve authoritative remote identity.
      for(const [path,stamp] of this.state!.cache)cache.set(path,stamp);
      for(const entry of incoming.values())acknowledge(entry);
      const latest=await remote.head();
      if(latest.salt!==head.salt||!latest.etag)throw Error("Remote repository disappeared during initial download");
      if(latest.etag!==head.etag){report.followup=true;return report;}
      await persist(false);report.joining=false;
    }
    return report;
  }
  async sync(remote:WebDavRepository,scope:Scope,resolution?:Resolution,force=false,incremental=false,mergeNotes=true,collaborative:(key:string)=>boolean=()=>false,paused:(key:string)=>boolean=()=>false,initialMode:InitialSyncMode="merge",interrupted:(key:string)=>boolean=()=>false):Promise<SyncReport>{return this.run(async()=>{
    const local=await this.capture({...scope,plugins:false},!!resolution||force||initialMode==="join"&&this.initialPending(remote.url,initialMode),incremental,true),state=this.state!;
    const localIndex=local.find(e=>e.path===INDEX_KEY);
    await remote.check();this.check();
    const head=await remote.head();this.assertSizes(head.entries.filter(e=>included(e.path,scope)));const baseline=state.baselines.find(b=>b.url===remote.url);
    if(baseline&&(!head.etag||baseline.salt!==head.salt))throw Error("Known remote repository is missing or replaced; refusing to recreate it. Use a new collection URL or restore the remote repository.");
    if(!baseline&&state.baselines.length>=16)throw Error("Too many remote repositories configured");
    if(initialMode==="create"&&(!baseline||baseline.joining)&&head.etag)throw Error("Remote repository already exists. Choose Join existing repository or Merge local and remote.");
    if(initialMode==="join"&&(!baseline||baseline.joining)){
      if(resolution)throw Error("Complete the initial download before resolving ordinary sync conflicts");
      if(localIndex)validateWorkspaceIndex(decodeText(await this.storage.get(localIndex)));
      return this.receiveInitial(remote,scope,head,local,baseline,paused);
    }
    const base=entriesByPath(baseline?.entries??[]),l=entriesByPath(local),target=entriesByPath(head.entries);
    const allActions=reconcile(local,head.entries,baseline?.entries??[],path=>included(path,scope));
    // A file chosen over an old room starts an independent CRDT lineage.
    // Preserve its generation on ordinary edits. A stale writer must never
    // publish changes from the previous room over a recovered note.
    for(const c of allActions){
      if(c.local&&c.remote?.room&&c.local.id===c.remote.id)c.local.room=c.remote.room;
      if(c.base&&c.remote&&c.remote.room!==c.base.room&&c.action==="push"){
        c.action="conflict";c.reason="Collaboration room changed";
      }
    }
    const report:SyncReport={pushed:0,pulled:0,conflicts:[],deferred:[],errors:[],merged:0,followup:false};
    // A protected room may be associated with another path of the same
    // resource. Protect the whole identity, not every unrelated note.
    const protectedById=new Map<string,string>();
    const identities=(c:Change)=>[c.local?.id,c.remote?.id,c.base?.id].filter((x):x is string=>!!x);
    for(const c of allActions)if(paused(c.path))for(const id of identities(c))protectedById.set(id,c.path);
    const protectedPaths=new Map<string,string>();
    for(const c of allActions){
      const owner=paused(c.path)?c.path:identities(c).map(id=>protectedById.get(id)).find(Boolean);
      if(owner)protectedPaths.set(c.path,owner);
    }
    // Also fence legacy hash-only moves and related rename conflicts.
    if(protectedPaths.size){
      const provisional=allActions.map(c=>({...c})),pairs=planMoves(provisional);groupStructuralConflicts(provisional,local,head.entries);
      const edges=new Map<string,Set<string>>();
      const connect=(a:string,b:string)=>{
        const add=(x:string,y:string)=>{const neighbors=edges.get(x)??new Set<string>();neighbors.add(y);edges.set(x,neighbors);};
        add(a,b);add(b,a);
      };
      for(const m of pairs)connect(m.old.path,m.next.path);
      for(const c of provisional){if(c.related)connect(c.path,c.related);if(c.group&&c.group!==c.path)connect(c.path,c.group);}
      const queue=[...protectedPaths.keys()];
      for(let i=0;i<queue.length;i++){
        const path=queue[i]!,owner=protectedPaths.get(path)!;
        for(const other of edges.get(path)??[])if(!protectedPaths.has(other)){protectedPaths.set(other,owner);queue.push(other);}
      }
    }
    // A room may be created immediately after a local managed note. Its
    // first ordinary file publication is necessary for other clients to
    // discover and open the room. Permit creation only: never overwrite a
    // remote version, resurrect a known deletion, or split a renamed identity.
    const knownIds=new Set([...head.entries,...(baseline?.entries??[])].flatMap(e=>e.id?[e.id]:[]));
    const knownHashes=new Set([...(baseline?.entries??[])].filter(e=>!e.id&&!l.has(e.path)).map(e=>e.hash));
    const relatedOwners=new Set([...protectedPaths].filter(([path,owner])=>path!==owner).map(([,owner])=>owner));
    for(const c of allActions){
      if(protectedPaths.get(c.path)===c.path&&c.action==="push"&&isVaultNote(c.path)&&c.local&&!c.remote&&!c.base&&
        !!c.local.id&&!knownIds.has(c.local.id)&&!knownHashes.has(c.local.hash)&&!relatedOwners.has(c.path)){
        protectedPaths.delete(c.path);
      }
    }
    for(const c of allActions){
      const owner=protectedPaths.get(c.path);
      if(owner&&(c.action!=="equal"||interrupted(c.path)&&!!(c.local||c.remote)))defer(report,c,owner===c.path?"collaboration":"related-collaboration",owner===c.path?undefined:owner);
    }
    const protectedStructure=report.deferredDetails?.find(d=>d.structural);
    const protectedRename=report.deferredDetails?.find(d=>d.reason==="related-collaboration");
    const actions=allActions.filter(c=>{
      if(protectedPaths.has(c.path))return false;
      if(c.path===INDEX_KEY&&c.action!=="equal"&&protectedStructure){defer(report,c,"index",protectedStructure.path);return false;}
      if(protectedRename&&c.action==="push"&&c.remote&&isVaultNote(c.path)){
        defer(report,c,"rename",protectedRename.related??protectedRename.path);return false;
      }
      return true;
    });
    // Reconcile pre-identity checkpoints on the first explicit move.
    const newIds=new Set<string>();
    for(const c of actions){
      if(c.base)continue;
      if(c.local?.id)newIds.add(c.local.id);
      if(c.remote?.id)newIds.add(c.remote.id);
    }
    for(const c of actions){
      if(!c.base||c.base.id||!isVaultNote(c.path)||(c.local&&c.remote))continue;
      const id=await legacyIdentity(c.path,c.base.hash);
      if(newIds.has(id))c.base={...c.base,id};
    }
    const plannedMoves=planMoves(actions);
    const groups=groupStructuralConflicts(actions,local,head.entries),byPath=new Map(actions.map(c=>[c.path,c]));
    // A collision with a protected or excluded path must not be resolved
    // by deleting the other side. Report the dependency and retry later.
    for(const group of groups)if(group.some(path=>!byPath.has(path))){
      const blocker=group.find(path=>!byPath.has(path));
      for(const path of group){const c=byPath.get(path);if(c){defer(report,c,"rename",blocker);c.action="equal";c.reason="postponed-for-rename";c.group=undefined;c.related=undefined;}}
    }
    const moves=plannedMoves.filter(m=>m.old.action===m.direction&&m.next.action===m.direction);
    // Deleting required metadata is a conflict even if only one side has
    // changed or BOTH deleted it. Validate before accepting manual choices.
    for(const c of actions){
      if(c.reason==="postponed-for-rename")continue;
      if(requiresVersion(c.path)&&c.base&&(!c.local||!c.remote)){c.action="conflict";c.reason="Required metadata is missing";}
      if(!requiresVersion(c.path)&&!pluginKey(c.path))continue;
      const invalid:("local"|"remote")[]=[];
      for(const side of ["local","remote"] as const){
        const e=c[side];if(!e)continue;
        if(side==="remote"&&c.action==="equal"&&sameEntry(c.local,e)&&!invalid.includes("local"))continue;
        const data=side==="local"?await this.storage.get(e):await remote.getBlob(e,head.salt);
        try{this.validateMetadata(e,data);}catch{invalid.push(side);}
        if(side==="remote")await this.storage.put(e.hash,data,true);
      }
      if(invalid.length){c.invalid=invalid;c.action="conflict";c.reason="Invalid metadata on "+invalid.join(" and ");}
    }
    // Required metadata paths cannot participate in destructive group
    // selection. They must be restored from a valid version separately.
    if(resolution){
      const chosen=byPath.get(resolution.path);
      if(!chosen||chosen.action!=="conflict"||!sameVersion(chosen.local,resolution.local)||!sameVersion(chosen.remote,resolution.remote))throw Error("Conflict changed. Synchronize again before resolving.");
      if(chosen.group||resolution.keep==="base"){
        const selected=chosen.group?actions.filter(c=>c.group===chosen.group):[chosen];
        return this.resolveGrouped(remote,head,local,baseline,selected,resolution,report,paused);
      }
      if(resolution.group?.length)throw Error("Conflict group changed. Synchronize again before resolving.");
      if(chosen.invalid?.includes(resolution.keep)||requiresVersion(chosen.path)&&!chosen[resolution.keep])throw Error("Select an existing valid metadata version or restore a verified backup.");
    }
    // Structural file conflicts must be settled before metadata referring
    // to those paths. Do not push a stale index while a deletion/rename is
    // unresolved. Plugin metadata/settings are similarly ordered.
    const structuralBlocker=actions.find(c=>c.path!==INDEX_KEY&&c.path.startsWith("vault/")&&c.action==="conflict"&&(structuralChange(c)||!!c.group));
    const deferredStructure=report.deferredDetails?.find(d=>d.path.startsWith("vault/")&&d.structural);
    const blockIndex=structuralBlocker?.path??deferredStructure?.path;
    if(blockIndex){const c=byPath.get(INDEX_KEY);if(c&&c.action!=="equal"&&!c.group&&resolution?.path!==INDEX_KEY&&!c.invalid?.length&&!(c.action==="conflict"&&(!c.local||!c.remote))){defer(report,c,"index",blockIndex);c.action="equal";c.reason="postponed-for-rename";}}
    for(const c of actions){
      const p=pluginKey(c.path);if(!p||c.action==="equal")continue;
      const metadata=byPath.get("profiles/"+p.id+"/metadata.json"),settings=byPath.get("profiles/"+p.id+"/settings.json");
      const chosen=resolution?.path===c.path;
      if(!chosen&&((p.kind==="settings"&&metadata?.action==="conflict")||(p.kind==="metadata"&&c.action!=="conflict"&&settings?.action==="conflict"))){
        defer(report,c,"profile",p.kind==="settings"?metadata?.path:settings?.path);c.action="equal";c.reason="postponed-for-rename";
      }
    }
    for(const c of actions){
      if(c.action==="equal"&&c.reason!=="postponed-for-rename"&&c.local?.id&&c.remote&&!c.remote.id)c.action="push";
    }
    let mergeIndexBase:ArrayBuffer|undefined;
    const indexChange=actions.find(c=>c.path===INDEX_KEY);
    if(!resolution&&indexChange?.action==="conflict"&&indexChange.local&&indexChange.remote&&!indexChange.invalid?.length&&!actions.some(c=>c.related)){
      try{
        const l=await this.storage.get(indexChange.local),r=await remote.getBlob(indexChange.remote,head.salt);
        const b=indexChange.base?await this.storage.get(indexChange.base):undefined;
        const decode=(value:ArrayBuffer)=>new TextDecoder("utf-8",{fatal:true}).decode(value);
        const merged=mergeWorkspaceIndex(b?decode(b):undefined,decode(l),decode(r));
        if(merged.text!==undefined){indexChange.action="pull";mergeIndexBase=b??new TextEncoder().encode('{"version":1,"resources":[],"collections":[],"scopes":[]}').buffer;}
        else indexChange.reason=merged.conflict;
      }catch(error){if(error instanceof RemoteThrottle)throw error;indexChange.reason=String(error);}
    }
    if(resolution){
      const c=actions.find(a=>a.path===resolution.path);
      if(!c||c.action!=="conflict"||!sameVersion(c.local,resolution.local)||!sameVersion(c.remote,resolution.remote))throw Error("Conflict changed. Synchronize again before resolving.");
      if(c.related)throw Error("Rename conflict requires resolving the original paths together.");
      if(resolution.keep==="base")throw Error("Historical recovery requires a metadata conflict");
      await this.protectConflict(remote,head,[c]);
      const latest=await remote.head();if(latest.etag!==head.etag||latest.salt!==head.salt)throw Error("Conflict changed. Synchronize again before resolving.");
      c.action=resolution.keep==="local"?"push":"pull";
    }
    const mergedNotes=new Map<string,{entry:Entry;data:ArrayBuffer}>();
    if(!resolution&&mergeNotes&&!actions.some(c=>c.related)){
      for(const c of actions){
        if(c.action!=="conflict"||!c.base||!c.local||!c.remote||c.remote.room!==c.base.room||!!c.local.id&&!!c.remote.id&&c.local.id!==c.remote.id||!isVaultNote(c.path)||Math.max(c.base.size,c.local.size,c.remote.size)>1024*1024)continue;
        this.check();
        try{
          const ancestor=await this.storage.get(c.base),local=await this.storage.get(c.local),remoteData=await remote.getBlob(c.remote,head.salt);
          const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
          const merged=mergeNoteText(decoder.decode(ancestor),decoder.decode(local),decoder.decode(remoteData),collaborative(c.path));
          if(merged===undefined)continue;
          const data=new TextEncoder().encode(merged).buffer,entry={...c.local,hash:await sha256(data),size:data.byteLength};
          await this.storage.put(c.remote.hash,remoteData);await this.storage.put(entry.hash,data);
          mergedNotes.set(c.path,{entry,data});c.action="pull";
        }catch(error){if(error instanceof RemoteThrottle)throw error;c.reason=String(error);}
      }
    }
    // A true coupled rename conflict must not hide unrelated first-time
    // downloads. Keep every conflicting path, its index and possible backlink
    // writes intact; only receive independent new vault files.
    const coupledConflict=actions.find(c=>c.action==="conflict"&&c.related);
    if(coupledConflict){
      const moving=new Set(moves.flatMap(m=>[m.old.path,m.next.path])),localIds=new Set(local.flatMap(e=>e.id?[e.id]:[]));
      for(const c of actions){
        if(c.action!=="push"&&c.action!=="pull")continue;
        if(c.action==="pull"&&!c.local&&!c.base&&c.remote&&c.path!==INDEX_KEY&&c.path.startsWith("vault/")&&!moving.has(c.path)&&(!c.remote.id||!localIds.has(c.remote.id)))continue;
        defer(report,c,c.path===INDEX_KEY?"index":"rename",coupledConflict.path);
        c.action="equal";c.reason="postponed-for-rename";
      }
    }
    for(const c of actions){
      // Deletion of the virtual-workspace index cannot be propagated
      // automatically: it would invalidate the live organization model.
      if(requiresVersion(c.path)&&((c.action==="push"&&!c.local)||(c.action==="pull"&&!c.remote)))c.action="conflict";
      if(c.action==="conflict")report.conflicts.push(c);
      else if(c.action==="push"){if(c.local)target.set(c.path,c.local);else target.delete(c.path);}
    }
    const hasRemoteMove=moves.some(m=>m.direction==="pull");
    if(hasRemoteMove){
      for(const c of actions.filter(c=>c.action==="push")){
        c.action="equal"; // postpone without acknowledging the stale bytes
        if(c.remote)target.set(c.path,c.remote);else target.delete(c.path);
        c.reason="postponed-for-rename";report.followup=true;
      }
    }
    const finalEntries=validateEntries([...target.values()]);
    // Check the resulting local namespace too, including unmodified local
    // paths. Reject case/folder collisions before any upload or write.
    const resulting=new Map(l);
    for(const c of actions)if(c.action==="pull"){if(c.remote)resulting.set(c.path,c.remote);else resulting.delete(c.path);}
    validateEntries([...resulting.values()]);
    const pushes=actions.filter(c=>c.action==="push"),pulls=actions.filter(c=>c.action==="pull");
    let uploaded=0;const sent=new Set<string>();
    for(const c of pushes){
      this.check();if(c.local&&!sent.has(c.local.hash)){await remote.putBlob(c.local,await this.storage.get(c.local),head.salt);sent.add(c.local.hash);}
      this.progress("Uploading changes",++uploaded,pushes.length);
    }
    this.check();
    if(pushes.length||!head.etag)await remote.commit(head,finalEntries);
    report.pushed=pushes.length;
    const cache=new Map(this.state!.cache);
    const acknowledge=(path:string,entry?:Entry)=>{
      if(entry){
        base.set(path,entry);
        const stamp=cache.get(path);
        if(entry.id)cache.set(path,stamp?.hash===entry.hash?{...stamp,id:entry.id}:{mtime:-1,size:entry.size,hash:entry.hash,id:entry.id});
      }else {base.delete(path);cache.delete(path);}
    };
    for(const c of actions)if((c.action==="equal"||c.action==="push")&&c.reason!=="postponed-for-rename")acknowledge(c.path,c.action==="equal"?c.remote??c.local:c.local);
    const persistBase=async(final=false)=>{
      const b:Baseline={url:remote.url,salt:head.salt,entries:validateEntries([...base.values()])};
      const others=this.state!.baselines.filter(x=>x.url!==remote.url);
      if(others.length>=16)throw Error("Too many remote repositories configured");
      const previous=this.state!.baselines.find(x=>x.url===remote.url),previousCache=new Map(this.state!.cache);
      const needsSave=this.checkpointDirty||!previous||previous.joining||previous.salt!==b.salt||!sameEntries(previous.entries,b.entries)||cache.size!==previousCache.size||[...cache].some(([k,v])=>!sameStamp(previousCache.get(k),v));
      if(final){
        const now=Date.now(),prevSync=this.state!.lastSync;
        this.state={...this.state!,cache:[...cache],baselines:[...others,b],lastSync:now};
        if(needsSave||report.pushed||report.pulled||now-prevSync>=300000||!prevSync)await this.save();
        return;
      }
      if(needsSave){
        this.state={...this.state!,cache:[...cache],baselines:[...others,b]};await this.save();
      }
    };
    // Persist the remote commit acknowledgement before receiving files.
    // A crash can cause a redundant pull, never an unacknowledged deletion.
    if((pushes.length>0||!head.etag)&&pulls.length>0)await persistBase(false);
    const safety=hasRemoteMove?local:pulls.flatMap(change=>change.local?[change.local]:[]);
    if(safety.length)await this.protectSync(safety);
    const handled=new Set<string>();
    for(const pair of moves.filter(m=>m.direction==="pull")){
      const {old,next}=pair;handled.add(old.path);handled.add(next.path);this.check();
      if(report.deferred.length||report.errors.length){defer(report,old,"rename",report.deferred[0]);defer(report,next,"rename",old.path);continue;}
      try{
        if(!this.source.move){defer(report,old,"rename",next.path);defer(report,next,"rename",old.path);continue;}
        const data=await remote.getBlob(next.remote!,head.salt);await this.storage.put(next.remote!.hash,data);
        this.check();
        if(await this.source.move(old.local!,next.remote!,data)){
          acknowledge(old.path);acknowledge(next.path,next.remote);this.mark(old.path);this.mark(next.path);report.pulled+=2;await persistBase();
        }else {defer(report,old,"rename",next.path);defer(report,next,"rename",old.path);}
      }catch(e){if(e instanceof RemoteThrottle){await persistBase();throw e;}report.errors.push(old.path+" → "+next.path+": "+String(e));}
      this.progress("Receiving changes",report.pulled+report.deferred.length+report.errors.length,pulls.length);
    }
    for(const c of [...pulls].sort((a,b)=>Number(!!a.remote)-Number(!!b.remote)||applyOrder(a.path)-applyOrder(b.path))){
      if(handled.has(c.path))continue;
      const profile=pluginKey(c.path);
      if(profile?.kind==="metadata"){
        const settings="profiles/"+profile.id+"/settings.json";
        if(report.deferred.includes(settings)||report.errors.some(e=>e.startsWith(settings+":"))||report.conflicts.some(x=>x.path===settings)){defer(report,c,"profile",settings);continue;}
      }
      // A failed rename can make updates to existing backlinks unsafe, but
      // must not prevent downloading unrelated, genuinely new files.
      if(c.path!==INDEX_KEY&&c.local&&moves.some(m=>m.direction==="pull")&&(report.deferred.length||report.errors.length)){defer(report,c,"rename",report.deferred[0]);continue;}
      if(c.path===INDEX_KEY){
        const blocker=report.deferredDetails?.find(d=>d.path.startsWith("vault/")&&d.structural)?.path
          ??report.errors.find(x=>x.startsWith("vault/"))
          ??report.conflicts.find(x=>x.path!==INDEX_KEY&&x.path.startsWith("vault/")&&structuralChange(x))?.path;
        if(blocker){defer(report,c,"index",blocker);continue;}
      }
      this.check();
      try{
        const merged=mergedNotes.get(c.path);
        const data=merged?.data??(c.remote?await remote.getBlob(c.remote,head.salt):undefined);
        if(c.remote&&data&&!merged)await this.storage.put(c.remote.hash,data);
        this.check();
        const mergeIndex=c.path===INDEX_KEY&&resolution?.path!==INDEX_KEY;
        // A native rename can create the first local index during this pull.
        // Merge that generated metadata against the empty captured index.
        const indexBase=mergeIndex?(mergeIndexBase??(c.local?await this.storage.get(c.local):textBytes(JSON.stringify(emptyIndex())))):undefined;
        if(await this.source.apply({path:c.path,expected:c.local,target:merged?.entry??c.remote,data,mergeIndex,indexBase,collaborate:collaborative(c.path),refreshOpen:true,replaceEmptyFolder:!c.local})){
          acknowledge(c.path,c.remote);report.pulled++;
          if(mergeIndex&&c.remote){
            const written=await this.source.read(c.path);
            const identical=written.size===c.remote.size&&await sha256(written.bytes)===c.remote.hash;
            if(identical)cache.set(c.path,{mtime:written.mtime,size:written.size,hash:c.remote.hash});
            else{this.mark(c.path);report.followup=true;}
          }else{
            this.mark(c.path);
            if(merged){report.merged++;report.followup=true;}
          }
          if(report.pulled%16===0)await persistBase();
        }else defer(report,c,"open-or-changed");
      }catch(e){if(e instanceof RemoteThrottle){await persistBase();throw e;}report.errors.push(c.path+": "+String(e));}
      this.progress("Receiving changes",report.pulled+report.deferred.length+report.errors.length,pulls.length);
    }
    await persistBase(true);
    return report;
  });}
  private validateMetadata(entry:Entry,data:ArrayBuffer){
    if(entry.path===INDEX_KEY){validateWorkspaceIndex(decodeText(data));return;}
    const p=pluginKey(entry.path);if(!p)return;
    if(p.kind==="metadata")readPluginProfile(decodeText(data),p.id);
    else JSON.parse(decodeText(data));
  }
  /** Resolve exactly the displayed note, without acknowledging or mutating
   * unrelated pending files. This also handles a one-sided edit or equal
   * files whose old CRDT projection was rejected. */
  async replaceProtected(remote:WebDavRepository,choice:ConflictChoice,keep:"local"|"remote",newRoom:boolean){
    return this.run(async()=>{
      const {path,local,remote:incoming}=choice;
      if(!isVaultNote(path)||!local||!incoming||local.path!==path||incoming.path!==path||
        local.id&&incoming.id&&local.id!==incoming.id)throw Error("Resolve the related rename or missing file first");
      this.assertSizes([local,incoming]);
      const state=this.state!,baseline=state.baselines.find(b=>b.url===remote.url);
      const head=await remote.head();
      if(!baseline||baseline.joining||!head.etag||head.salt!==baseline.salt)throw Error("Repository changed or initial sync incomplete");
      if(!sameVersion(head.entries.find(e=>e.path===path),incoming))throw Error("Remote note changed. Synchronize again.");
      const verifyLocal=async()=>{
        if(this.renames.has(path)||[...this.renames.values()].includes(path))throw Error("Note moved. Synchronize again.");
        await this.source.flushFile?.(path);
        const file=await this.source.read(path);
        if(file.size!==local.size||await sha256(file.bytes)!==local.hash)throw Error("Local note changed. Synchronize again.");
        this.check();
      };
      await verifyLocal();
      await this.protectConflict(remote,head,[{path,local,remote:incoming,action:"conflict"}]);
      const selected=keep==="remote"?incoming:{...local,...(newRoom?{room:crypto.randomUUID().replace(/-/g,"")}:{})};
      const entries=validateEntries([...baseline.entries.filter(e=>e.path!==path),selected]);
      if(keep==="local"){
        await remote.putBlob(selected,await this.storage.get(selected),head.salt);
        await verifyLocal();
        await remote.commit(head,validateEntries(head.entries.map(e=>e.path===path?selected:e)));
      }else{
        const data=await this.storage.get(incoming);
        if((await remote.head()).etag!==head.etag)throw Error("Remote note changed. Synchronize again.");
        await verifyLocal();
        if(!sameEntry(local,incoming)&&!await this.source.apply({path,expected:local,target:incoming,data}))throw Error("Note open or changed. Synchronize again.");
      }
      const cache=new Map(state.cache);
      cache.set(path,{mtime:-1,size:selected.size,hash:selected.hash,id:selected.id});
      this.state={...state,cache:[...cache],baselines:state.baselines.map(b=>b===baseline?{...b,entries}:b)};
      this.mark(path);await this.save();
    });
  }
  private async protectConflict(remote:WebDavRepository,head:RemoteState,changes:readonly Change[],localSafety?:Entry[]){
    const local=localSafety??changes.flatMap(c=>c.local?[c.local]:[]);
    const incoming=changes.flatMap(c=>c.remote?[c.remote]:[]);
    // Cache authenticated bytes and verify BOTH sides before any write.
    // The losing remote version must survive remote history collection.
    for(const e of incoming){this.check();await this.cacheRemoteBackupObject(remote,head.salt,e);}
    for(const e of local){this.check();await this.storage.get(e);}
    if(local.length)await this.storage.snapshot(local,"conflict-local");
    if(incoming.length)await this.storage.snapshot(incoming,"conflict-remote");
  }
  private async resolveGrouped(remote:WebDavRepository,head:RemoteState,local:Entry[],baseline:Baseline|undefined,changes:Change[],resolution:Resolution,report:SyncReport,paused:(key:string)=>boolean){
    const supplied=resolution.group??[resolution],captured=new Map(supplied.map(e=>[e.path,e]));
    if(changes.length!==supplied.length||captured.size!==supplied.length||changes.some(c=>{const e=captured.get(c.path);return !e||!sameVersion(e.local,c.local)||!sameVersion(e.remote,c.remote);} ))throw Error("Conflict group changed. Synchronize again before resolving.");
    if(changes.some(c=>paused(c.path)))throw Error("Finish or recover the related collaboration before resolving this conflict.");
    const keep=resolution.keep;
    if(keep==="base"&&(changes.length!==1||!requiresVersion(changes[0]!.path)||!changes[0]!.base))throw Error("A verified historical metadata version is required.");
    const selected=changes.map(c=>({change:c,entry:c[keep]}));
    if(selected.some(({change,entry})=>requiresVersion(change.path)&&!entry||keep!=="base"&&change.invalid?.includes(keep)))throw Error("Select an existing valid metadata version or restore a verified backup.");
    // The complete selected side must remain valid. Required metadata may
    // be selected, but never deleted by resolving a path collision.
    const selectedPaths=new Set(changes.map(c=>c.path));
    const final=entriesByPath(keep==="remote"?local:head.entries);
    for(const {change,entry} of selected){if(entry)final.set(change.path,entry);else final.delete(change.path);}
    validateEntries([...final.values()]);
    // Calculate the checkpoint before any mutation. Never persist a
    // duplicate identity or a partially acknowledged path group.
    const base=entriesByPath(baseline?.entries??[]);
    for(const {change,entry} of selected){if(entry)base.set(change.path,entry);else base.delete(change.path);}
    const nextBase=validateEntries([...base.values()]);
    for(const {entry} of selected){if(!entry)continue;this.check();if(keep==="remote"||keep==="base")await this.cacheRemoteBackupObject(remote,head.salt,entry);
      const bytes=await this.storage.get(entry);this.validateMetadata(entry,bytes);}
    // Native moves can rewrite backlinks; keep a complete local snapshot in
    // that case, and the remote index alongside the conflicting remote files.
    const remoteIndex=head.entries.find(e=>e.path===INDEX_KEY),localIndex=local.find(e=>e.path===INDEX_KEY);
    const safetyChanges=(localIndex||remoteIndex)&&!selectedPaths.has(INDEX_KEY)?[...changes,{path:INDEX_KEY,local:localIndex,remote:remoteIndex,action:"conflict" as const}]:changes;
    const canonicalPaths=new Map<string,string>();
    for(const {entry} of selected)if(entry?.id&&entry.path.startsWith("vault/"))canonicalPaths.set(entry.id,entry.path.slice(6));
    await this.protectConflict(remote,head,safetyChanges,keep==="remote"?local:undefined);
    const pending=(detail:string)=>{
      for(const c of changes)defer(report,c,"rename",changes.find(x=>x.path!==c.path)?.path);
      report.errors.push(detail);this.invalidate();return report;
    };
    if(keep!=="local"&&this.source.canApplyGroup&&!this.source.canApplyGroup([...selectedPaths]))return pending("Close the affected file tabs before resolving the group.");
    this.check();
    // Re-read the head after staging all data. A stale manual choice must
    // never overwrite a concurrently changed remote repository.
    const latest=await remote.head();if(latest.etag!==head.etag||latest.salt!==head.salt)throw Error("Conflict changed. Synchronize again before resolving.");
    if(keep!=="remote"){
      for(const {entry} of selected)if(entry){this.check();await remote.putBlob(entry,await this.storage.get(entry),head.salt);}
      // Publish the chosen path and the matching remote index record in the
      // same CAS transaction. Independent titles, groups and tags stay intact.
      let adjustedIndex:Entry|undefined;
      if(keep==="local"&&remoteIndex&&canonicalPaths.size&&!selectedPaths.has(INDEX_KEY)){
        const raw=await this.storage.get(remoteIndex);
        let adjusted:string|undefined;
        try{const original=decodeText(raw),next=retargetWorkspaceIndex(original,canonicalPaths);if(next!==original)adjusted=next;}catch{/* damaged or colliding index remains a separate manual conflict */}
        if(adjusted!==undefined){
          const bytes=textBytes(adjusted);
          adjustedIndex={...remoteIndex,size:bytes.byteLength,hash:await sha256(bytes)};
          this.assertSizes([adjustedIndex]);await this.storage.put(adjustedIndex.hash,bytes,true);
          await remote.putBlob(adjustedIndex,bytes,head.salt);final.set(INDEX_KEY,adjustedIndex);
        }
      }
      this.check();await remote.commit(head,validateEntries([...final.values()]));report.pushed=changes.filter(c=>!sameVersion(c.remote,c[keep])).length+Number(!!adjustedIndex);
    }
    if(keep!=="local"){
      const handled=new Set<string>();
      try{
        // Prefer native identity-preserving moves for ordinary renames.
        // Do not move over another path that is present locally.
        if(keep==="remote"&&this.source.move)for(const c of changes){
          if(!c.local||c.remote||!c.local.id)continue;
          const next=changes.find(x=>!x.local&&x.remote?.id===c.local!.id);
          if(!next?.remote)continue;
          const a=c.path.normalize("NFC").toLowerCase(),b=next.path.normalize("NFC").toLowerCase();
          if(a.startsWith(b+"/")||b.startsWith(a+"/"))continue;
          this.check();
          if(!await this.source.move(c.local,next.remote,await this.storage.get(next.remote)))return pending("Related rename could not be applied safely. Close affected tabs, check the destination, and retry.");
          handled.add(c.path);handled.add(next.path);this.mark(c.path);this.mark(next.path);report.pulled+=2;
        }
        // Remove only captured losing files, then create/replace selected
        // files. No recursive folder deletion is allowed.
        const order=[...selected].sort((a,b)=>Number(!!a.entry)-Number(!!b.entry)||applyOrder(a.change.path)-applyOrder(b.change.path));
        for(const {change:c,entry} of order){
          if(handled.has(c.path)||sameVersion(c.local,entry))continue;
          this.check();
          if(!await this.source.apply({path:c.path,expected:c.local,target:entry,data:entry?await this.storage.get(entry):undefined,replaceEmptyFolder:true,refreshOpen:false}))return pending("Related file changed or is open: "+c.path+". Close tabs or move the obstructing folder and retry. Both versions were backed up.");
          this.mark(c.path);report.pulled++;
        }
        // Native rename normally repairs the local index itself. For a
        // deletion/create fallback, align only the matching stable records.
        if(keep==="remote"&&localIndex&&canonicalPaths.size&&!selectedPaths.has(INDEX_KEY)){
          await this.source.flush();
          const current=await this.source.read(INDEX_KEY);
          let adjusted:string|undefined;
          try{const original=decodeText(current.bytes),next=retargetWorkspaceIndex(original,canonicalPaths);if(next!==original)adjusted=next;}catch{/* review remaining metadata conflict separately */}
          if(adjusted!==undefined){
            const expected={path:INDEX_KEY,hash:await sha256(current.bytes),size:current.size},bytes=textBytes(adjusted),target={path:INDEX_KEY,hash:await sha256(bytes),size:bytes.byteLength};
            this.assertSizes([target]);await this.storage.put(expected.hash,current.bytes,true);
            // Also protect changes generated after the initial full snapshot.
            await this.storage.snapshot([expected],"conflict-local");
            if(!await this.source.apply({path:INDEX_KEY,expected,target,data:bytes}))return pending("Workspace index changed during path resolution. Retry synchronization.");
            this.mark(INDEX_KEY);report.pulled++;
          }
        }
      }catch(e){this.invalidate();if(e instanceof RemoteThrottle)throw e;return pending("Group resolution stopped safely: "+String(e));}
    }
    const cache=new Map(this.state!.cache);
    for(const {change,entry} of selected){
      if(!entry)cache.delete(change.path);
      else if(entry.id){const old=cache.get(change.path);cache.set(change.path,old?.hash===entry.hash?{...old,id:entry.id}:{mtime:-1,size:entry.size,hash:entry.hash,id:entry.id});}
      this.mark(change.path);
    }
    const others=this.state!.baselines.filter(b=>b.url!==remote.url);
    this.state={...this.state!,cache:[...cache],baselines:[...others,{url:remote.url,salt:head.salt,entries:nextBase}]};
    this.invalidate();await this.save();report.followup=true;return report;
  }
  private async protectSync(entries:Entry[]){
    if(this.lastSafety&&sameEntries(this.lastSafety.entries,entries)){
      try{await this.storage.read(this.lastSafety.id);return;}catch{/* A pruned snapshot must be replaced. */}
    }
    this.lastSafety=await this.storage.snapshot(entries,"before-sync");
  }
  async archive(remote:WebDavRepository,id:string){return this.run(async()=>{
    await remote.check();return this.uploadArchive(remote,await this.storage.read(id));
  },false);}
  async archiveScheduled(remote:WebDavRepository,keep:number){return this.run(async()=>{
    await remote.check();
    const catalog=readArchive((await remote.head()).entries);
    const pending=(await this.storage.summaries()).filter(s=>s.reason==="scheduled"&&!catalog.has(s.id)).reverse();
    for(const row of pending){this.check();await this.uploadArchive(remote,await this.storage.read(row.id));}
    if(keep>0){this.exclusiveStorage=true;try{await this.storage.prune(keep,this.state!,"scheduled");}finally{this.exclusiveStorage=false;}}
    const snapshot=this.state!.scheduledId;
    if(snapshot){
      this.state={...this.state!,archive:{url:remote.url,snapshot,keep}};
      await this.save();
    }
    return pending.length;
  });}
  private async uploadArchive(remote:WebDavRepository,snapshot:Snapshot){
    this.assertSizes(snapshot.entries);
    const data=textBytes(JSON.stringify(snapshot)),descriptor:Entry={
      path:"vault/snapshot-"+snapshot.created+"-"+snapshot.id+".json",hash:await sha256(data),size:data.byteLength
    };
    let uploadedSalt:string|undefined;
    for(let attempt=0;;attempt++){
      this.check();const head=await remote.head(),existing=readArchive(head.entries).get(snapshot.id);
      if(existing){
        if(!sameEntry(existing.entry,descriptor))throw Error("Backup ID already points to different content");
        return snapshot.id;
      }
      if(uploadedSalt!==head.salt){
        const seen=new Set<string>();let done=0;
        for(const file of snapshot.entries){
          this.check();
          if(!seen.has(file.hash)){await remote.putBlob(file,await this.storage.get(file),head.salt);seen.add(file.hash);}
          this.progress("Uploading encrypted backup",++done,snapshot.entries.length);
        }
        await remote.putBlob(descriptor,data,head.salt,true);uploadedSalt=head.salt;
      }
      this.check();
      try{await remote.commit(head,validateEntries([...head.entries,descriptor]));return snapshot.id;}
      catch(error){if(!(error instanceof RemoteChanged)||attempt>=3)throw error;}
    }
  }
  async archiveList(remote:WebDavRepository){return this.run(async()=>{
    const catalog=readArchive((await remote.head()).entries);
    return [...catalog.values()].map(({id,created})=>({id,created})).sort((a,b)=>b.created-a.created);
  },false);}
  async downloadArchive(remote:WebDavRepository,id:string){return this.run(async()=>{
    const head=await remote.head(),row=readArchive(head.entries).get(id);
    if(!row)throw Error("Encrypted backup was not found");
    const snapshot=readSnapshot(decodeText(await remote.getBlob(row.entry,head.salt,true)));
    this.assertSizes(snapshot.entries);
    if(snapshot.id!==id||snapshot.created!==row.created)throw Error("Encrypted backup catalog does not match snapshot");
    let done=0;const seen=new Set<string>();
    for(const file of snapshot.entries){
      this.check();
      if(!seen.has(file.hash)){
        await this.cacheRemoteBackupObject(remote,head.salt,file);
        seen.add(file.hash);
      }
      this.progress("Downloading encrypted backup",++done,snapshot.entries.length);
    }
    return this.storage.snapshot(snapshot.entries,"remote-backup");
  },false);}
  private async cacheRemoteBackupObject(remote:WebDavRepository,salt:string,entry:Entry){
    try{await this.storage.get(entry);return;}
    catch{/* An authenticated backup can repair a missing or corrupt cache object. */}
    this.check();
    const data=await remote.getBlob(entry,salt);
    this.check();await this.storage.put(entry.hash,data,true);
  }
  async conflictVersions(remote:WebDavRepository,change:Change){return this.run(async()=>{
    const head=await remote.head(),baseline=this.state!.baselines.find(b=>b.url===remote.url);
    if(baseline&&head.salt!==baseline.salt)throw Error("Remote repository changed");
    const versions:{side:"base"|"local"|"remote";entry?:Entry;text?:string;truncated?:boolean;unavailable?:string}[]=[];
    for(const side of ["base","local","remote"] as const){
      this.check();const entry=change[side];if(!entry){versions.push({side});continue;}
      const textual=/\.(md|txt|json|base|canvas|css|link|csv|xml|ya?ml|html?)$/i.test(entry.path);
      if(!textual||entry.size>256*1024){versions.push({side,entry});continue;}
      let data:ArrayBuffer;
      try{
        if(side==="remote"||side==="base")await this.cacheRemoteBackupObject(remote,head.salt,entry);
        data=await this.storage.get(entry);
      }catch(e){versions.push({side,entry,unavailable:String(e)});continue;}
      let text:string|undefined;
      try{text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(data);if(text.includes("\0"))text=undefined;}catch{/* A non-text backup remains a binary resource. */}
      versions.push({side,entry,text:text?.slice(0,24000),truncated:text!==undefined&&text.length>24000});
    }
    return versions;
  });}
  async remoteHistory(remote:WebDavRepository,cursor?:string){return this.run(async()=>{
    const head=await remote.head();if(!head.etag||!head.raw)return [];
    const result:{id:string;created:number;count:number;previous?:string;current?:boolean}[]=cursor?[]:
      [{id:await sha256(head.raw),created:head.created??0,count:head.entries.length,previous:head.history,current:true}];
    let prev=cursor??head.history;const seen=new Set<string>();
    while(prev&&result.length<30){
      this.check();if(seen.has(prev))throw Error("Remote history cycle");seen.add(prev);
      const state=await remote.history(prev,head.salt);
      result.push({id:prev,created:state.created??0,count:state.entries.length,previous:state.history});prev=state.history;
    }
    return result;
  });}
  async saveRemoteSnapshot(remote:WebDavRepository,id:string){return this.run(async()=>{
    const head=await remote.head();if(!head.etag||!head.raw)throw Error("Remote repository is empty");
    const source=id==="head"||id===await sha256(head.raw)?head:await remote.history(id,head.salt);this.assertSizes(source.entries);let done=0;
    for(const entry of source.entries){this.check();await this.cacheRemoteBackupObject(remote,head.salt,entry);this.progress("Downloading remote backup",++done,source.entries.length);}
    return this.storage.snapshot(source.entries,"remote-history");
  });}
}
