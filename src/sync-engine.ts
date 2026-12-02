import {entriesByPath,INDEX_KEY,MAX_FILE_BYTES,MAX_ENTRIES,planMoves,reconcile,sameEntry,sha256,validKey,allowedConfig,validateEntries,readSnapshot,type Change,type Entry,type Snapshot,type Stamp} from "./sync-model.ts";
import {emptyCheckpoint,SnapshotRepository,type Checkpoint,type Baseline} from "./sync-storage.ts";
import {readIndex} from "./workspace-model.ts";
import {mergeWorkspaceIndex} from "./sync-index.ts";
import {WebDavRepository} from "./sync-remote.ts";
export type Scope={config:boolean;plugins:boolean};
export type FileStamp={path:string;mtime:number;size:number;id?:string};
export type Mutation={path:string;expected?:Entry;target?:Entry;data?:ArrayBuffer;indexBase?:ArrayBuffer;mergeIndex?:boolean};
export interface Source {
  /** Metadata only for ordinary vault files; enumeration of hidden config
   * is separate and strictly opt-in. No file contents are read here. */
  list(scope:Scope):Promise<FileStamp[]>;
  read(path:string):Promise<{bytes:ArrayBuffer;mtime:number;size:number}>;
  move?(old:Entry,target:Entry,data:ArrayBuffer):Promise<boolean>;
  apply(mutation:Mutation):Promise<boolean>; // false: defer (open or changed)
  flush():Promise<void>;
}
export type Progress=(message:string,done?:number,total?:number)=>void;
export type SyncReport={pushed:number;pulled:number;conflicts:Change[];deferred:string[];errors:string[]};
export type Resolution={path:string;local?:Entry;remote?:Entry;keep:"local"|"remote"};
export const included=(key:string,scope:Scope)=>key.startsWith("vault/")?validKey(key):scope.config&&key.startsWith("config/")&&allowedConfig(key.slice(7),scope.plugins);
const pause=()=>new Promise<void>(r=>setTimeout(r,0));
export class SyncEngine {
  private state?:Checkpoint;
  private loading?:Promise<Checkpoint>;
  private running=false;
  private dirty=new Map<string,number>();
  private revision=0;
  private invalidated=false;
  private renames=new Map<string,string>();
  constructor(readonly source:Source,readonly storage:SnapshotRepository,readonly progress:Progress=()=>{},readonly check:()=>void=()=>{}){}
  get busy(){return this.running;}
  get lastSync(){return this.state?.lastSync??0;}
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
    try{this.check();if(needCheckpoint)await this.inspect();return await task();}
    finally{this.running=false;}
  }
  private async save(){this.state=await this.storage.save(this.state??emptyCheckpoint());}
  private async capture(scope:Scope,force=false):Promise<Entry[]>{
    await this.source.flush();this.check();
    this.progress("Scanning file metadata",0,0);
    const listed=await this.source.list(scope);
    if(listed.length>MAX_ENTRIES)throw Error("Too many files for this repository");
    const state=this.state!,cache=new Map(state.cache),next=new Map(cache),entries:Entry[]=[];
    const dirtyBefore=new Map(this.dirty),movesBefore=new Map(this.renames),startRevision=this.revision,full=force||this.invalidated;
    const verified=new Set<string>();
    const seen=new Set<string>();let hashed=0;
    for(let i=0;i<listed.length;i++){
      this.check();const file=listed[i]!;
      if(!included(file.path,scope))throw Error("Invalid or excluded file in scan: "+file.path);
      if(file.size>MAX_FILE_BYTES)throw Error("File exceeds 128 MiB limit: "+file.path);
      seen.add(file.path);
      const old=cache.get(file.path),origin=movesBefore.get(file.path);let stamp:Stamp;
      const id=(origin?cache.get(origin)?.id:undefined)??old?.id??file.id;
      // Fast path: compare metadata and the event journal; do NOT stat or
      // hash the cached object's contents again on every startup/job.
      if(!full&&!dirtyBefore.has(file.path)&&!this.dirty.has(file.path)&&old&&old.mtime===file.mtime&&old.size===file.size)stamp=old;
      else{
        const data=await this.source.read(file.path);this.check();
        if(data.size!==data.bytes.byteLength||data.size>MAX_FILE_BYTES)throw Error("File changed or exceeds size limit: "+file.path);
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
      stamp={...stamp,id};next.set(file.path,stamp);entries.push({path:file.path,hash:stamp.hash,size:stamp.size,...(id?{id}:{})});
      if(i%64===0){this.progress("Scanning files ("+hashed+" hashed)",i,listed.length);await pause();}
    }
    const validated=validateEntries(entries,scope.plugins);
    for(const path of next.keys())if(included(path,scope)&&!seen.has(path))next.delete(path);
    // Only clear journal entries that existed before the scan. Changes
    // arriving while the snapshot was captured must be checked next time.
    for(const [path,version] of dirtyBefore)if(included(path,scope)&&this.dirty.get(path)===version)this.dirty.delete(path);
    for(const [to,from] of movesBefore)if(this.renames.get(to)===from&&this.dirty.get(to)===undefined)this.renames.delete(to);
    if(this.revision===startRevision)this.invalidated=false;
    this.state={...state,cache:[...next]};await this.save();
    this.progress("Scan complete ("+hashed+" files hashed)",listed.length,listed.length);
    return validated;
  }
  async backup(scope:Scope,reason="manual",force=false){return this.run(async()=>{
    const entries=await this.capture(scope,force);this.check();
    const snapshot=await this.storage.snapshot(entries,reason);
    this.state={...this.state!,lastBackup:snapshot.created};await this.save();
    return snapshot;
  });}
  async list(){return this.run(()=>this.storage.summaries(),false);}
  async snapshotInfo(id:string){return this.run(()=>this.storage.read(id),false);}
  async exportData(id:string){return this.run(async()=>{
    const s=await this.storage.read(id),total=s.entries.reduce((n,e)=>n+e.size,0);
    if(total>128*1024*1024)throw Error("ZIP export is limited to 128 MiB of uncompressed content; use the snapshot repository for larger backups.");
    const JSZip=(await import("jszip")).default,zip=new JSZip();
    for(let i=0;i<s.entries.length;i++){this.check();const e=s.entries[i]!;zip.file(e.path,await this.storage.get(e));this.progress("Preparing backup ZIP",i+1,s.entries.length);}
    zip.file("snapshot.json",JSON.stringify(s,null,2));
    return zip.generateAsync({type:"arraybuffer",compression:"STORE"});
  },false);}
  async importData(data:ArrayBuffer){return this.run(async()=>{
    if(data.byteLength>140*1024*1024)throw Error("ZIP backup exceeds import limit");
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
    const total=snapshot.entries.reduce((n,e)=>n+e.size,0);if(total>128*1024*1024)throw Error("ZIP content exceeds import limit");
    let done=0;
    for(const e of snapshot.entries){
      this.check();const f=zip.file(e.path);if(!f||size(f)!==e.size)throw Error("Missing or invalid ZIP entry: "+e.path);
      const bytes=await f.async("arraybuffer");
      await this.storage.put(e.hash,bytes);this.progress("Importing verified backup",++done,snapshot.entries.length);
    }
    return this.storage.snapshot(snapshot.entries,"imported");
  },false);}
  async verify(id:string){return this.run(async()=>{const s=await this.storage.read(id);await this.storage.verify(s,(done,total)=>{this.check();this.progress("Verifying backup",done,total);});return s;},false);}
  async prune(keep:number){return this.run(()=>this.storage.prune(keep,this.state!));}
  async restore(id:string,path?:string){return this.run(async()=>{
    const snapshot=await this.storage.read(id),targets=path?snapshot.entries.filter(e=>e.path===path):snapshot.entries;
    if(!targets.length)throw Error("No matching file in backup");
    const scope={config:targets.some(e=>e.path.startsWith("config/")),plugins:targets.some(e=>e.path.startsWith("config/")&&!allowedConfig(e.path.slice(7)))};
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
      let old=map.get(source.path);
      if(source.id&&old?.id&&source.id!==old.id)throw Error("Restore path belongs to another resource: "+source.path);
      if(!old&&source.path.startsWith("vault/")&&source.path!==INDEX_KEY){
        const matches=source.id?byId.get(source.id):undefined;
        if(matches?.length===1)old=matches[0];
        else if(matches&&matches.length>1)throw Error("Ambiguous live resource identity: "+source.path);
      }
      if(old&&old.path!==source.path&&assigned.has(old.path))throw Error("Restore maps multiple versions to one resource");
      if(old)assigned.add(old.path);
      const move=!!old&&old.path!==source.path&&!path;
      const target=old&&old.path!==source.path&&!move?{...source,path:old.path}:source;
      if(move&&occupied.has(target.path))throw Error("Historical path is occupied: "+target.path);
      if(move||!sameEntry(old,target))planned.push({target,old,source,move});
    }
    if(path===INDEX_KEY){
      const historical=targets[0]!,index=JSON.parse(new TextDecoder().decode(await this.storage.get(historical)));
      for(const record of index.resources??[]){
        const matches=byId.get(record.id);
        if(matches?.length===1&&matches[0]!.path!=="vault/"+record.path&&!record.deleted)
          throw Error("Historical index contains moved resources. Restore the full snapshot instead: "+record.path);
      }
    }
    if(planned.length)await this.storage.snapshot(current,"before-restore");
    const deferred:string[]=[],errors:string[]=[];let restored=0;
    for(const plan of [...planned].sort((a,b)=>Number(b.move)-Number(a.move)||Number(a.target.path===INDEX_KEY)-Number(b.target.path===INDEX_KEY))){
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
  });}
  async sync(remote:WebDavRepository,scope:Scope,resolution?:Resolution,force=false):Promise<SyncReport>{return this.run(async()=>{
    const local=await this.capture({...scope,plugins:false},force),state=this.state!;
    const localIndex=local.find(e=>e.path===INDEX_KEY);
    if(localIndex)readIndex(new TextDecoder("utf-8",{fatal:true}).decode(await this.storage.get(localIndex)));
    await remote.check();this.check();
    const head=await remote.head(),baseline=state.baselines.find(b=>b.url===remote.url);
    if(baseline&&(!head.etag||baseline.salt!==head.salt))throw Error("Known remote repository is missing or replaced; refusing to recreate it. Use a new collection URL or restore the remote repository.");
    if(!baseline&&state.baselines.length>=16)throw Error("Too many remote repositories configured");
    const base=entriesByPath(baseline?.entries??[]),l=entriesByPath(local),target=entriesByPath(head.entries);
    const actions=reconcile(local,head.entries,baseline?.entries??[],path=>included(path,scope));
    const incomingIndex=head.entries.find(e=>e.path===INDEX_KEY);
    const indexAction=actions.find(c=>c.path===INDEX_KEY);
    if(incomingIndex&&indexAction?.action!=="equal"){
      const bytes=await remote.getBlob(incomingIndex,head.salt);
      readIndex(new TextDecoder("utf-8",{fatal:true}).decode(bytes));await this.storage.put(incomingIndex.hash,bytes);
    }
    const moves=planMoves(actions);
    let mergeIndexBase:ArrayBuffer|undefined;
    const indexChange=actions.find(c=>c.path===INDEX_KEY);
    if(!resolution&&indexChange?.action==="conflict"&&indexChange.local&&indexChange.remote&&!actions.some(c=>c.related)){
      try{
        const l=await this.storage.get(indexChange.local),r=await remote.getBlob(indexChange.remote,head.salt);
        const b=indexChange.base?await this.storage.get(indexChange.base):undefined;
        const decode=(value:ArrayBuffer)=>new TextDecoder("utf-8",{fatal:true}).decode(value);
        const merged=mergeWorkspaceIndex(b?decode(b):undefined,decode(l),decode(r));
        if(merged.text!==undefined){indexChange.action="pull";mergeIndexBase=b??new TextEncoder().encode('{"version":1,"resources":[],"collections":[],"scopes":[]}').buffer as ArrayBuffer;}
        else indexChange.reason=merged.conflict;
      }catch(error){indexChange.reason=String(error);}
    }
    if(resolution){
      const c=actions.find(a=>a.path===resolution.path);
      if(!c||c.action!=="conflict"||!sameEntry(c.local,resolution.local)||!sameEntry(c.remote,resolution.remote))throw Error("Conflict changed. Synchronize again before resolving.");
      if(c.related)throw Error("Rename conflict requires resolving the original paths together.");
      c.action=resolution.keep==="local"?"push":"pull";
    }
    const report:SyncReport={pushed:0,pulled:0,conflicts:[],deferred:[],errors:[]};
    for(const c of actions){
      // Deletion of the virtual-workspace index cannot be propagated
      // automatically: it would invalidate the live organization model.
      if(c.path===INDEX_KEY&&((c.action==="push"&&!c.local)||(c.action==="pull"&&!c.remote)))c.action="conflict";
      if(c.action==="conflict")report.conflicts.push(c);
      else if(c.action==="push"){if(c.local)target.set(c.path,c.local);else target.delete(c.path);}
    }
    if(report.conflicts.some(c=>c.related))return report;
    const finalEntries=validateEntries([...target.values()]);
    // Check the resulting local namespace too, including unmodified local
    // paths. Reject case/folder collisions before any upload or write.
    const resulting=new Map(l);
    for(const c of actions)if(c.action==="pull"){if(c.remote)resulting.set(c.path,c.remote);else resulting.delete(c.path);}
    validateEntries([...resulting.values()]);
    const pushes=actions.filter(c=>c.action==="push"),pulls=actions.filter(c=>c.action==="pull");
    let uploaded=0;
    for(const c of pushes){
      this.check();if(c.local)await remote.putBlob(c.local,await this.storage.get(c.local),head.salt);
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
    for(const c of actions)if(c.action==="equal"||c.action==="push")acknowledge(c.path,c.action==="equal"?c.remote??c.local:c.local);
    const persistBase=async()=>{
      const b:Baseline={url:remote.url,salt:head.salt,entries:validateEntries([...base.values()])};
      const others=this.state!.baselines.filter(x=>x.url!==remote.url);
      if(others.length>=16)throw Error("Too many remote repositories configured");
      this.state={...this.state!,cache:[...cache],baselines:[...others,b]};await this.save();
    };
    // Persist the remote commit acknowledgement before receiving files.
    // A crash can cause a redundant pull, never an unacknowledged deletion.
    await persistBase();
    if(pulls.length)await this.storage.snapshot(local,"before-sync");
    const handled=new Set<string>();
    for(const pair of moves.filter(m=>m.direction==="pull")){
      const {old,next}=pair;handled.add(old.path);handled.add(next.path);this.check();
      if(report.deferred.length||report.errors.length){report.deferred.push(old.path,next.path);continue;}
      try{
        if(!this.source.move){report.deferred.push(old.path,next.path);continue;}
        const data=await remote.getBlob(next.remote!,head.salt);await this.storage.put(next.remote!.hash,data);
        this.check();
        if(await this.source.move(old.local!,next.remote!,data)){
          acknowledge(old.path);acknowledge(next.path,next.remote);this.mark(old.path);this.mark(next.path);report.pulled+=2;
        }else report.deferred.push(old.path,next.path);
      }catch(e){report.errors.push(old.path+" → "+next.path+": "+String(e));}
      this.progress("Receiving changes",report.pulled+report.deferred.length+report.errors.length,pulls.length);
    }
    for(const c of [...pulls].sort((a,b)=>Number(a.path===INDEX_KEY)-Number(b.path===INDEX_KEY))){
      if(handled.has(c.path))continue;
      if(moves.some(m=>m.direction==="pull")&&(report.deferred.length||report.errors.length)){report.deferred.push(c.path);continue;}
      if(c.path===INDEX_KEY&&(report.deferred.length||report.errors.length||report.conflicts.some(x=>x.path!==INDEX_KEY))){report.deferred.push(c.path);continue;}
      this.check();
      try{
        const data=c.remote?await remote.getBlob(c.remote,head.salt):undefined;
        if(c.remote&&data)await this.storage.put(c.remote.hash,data);
        this.check();
        const mergeIndex=c.path===INDEX_KEY&&resolution?.path!==INDEX_KEY;
        const indexBase=mergeIndex?(mergeIndexBase??(c.local?await this.storage.get(c.local):undefined)):undefined;
        if(await this.source.apply({path:c.path,expected:c.local,target:c.remote,data,mergeIndex,indexBase})){
          acknowledge(c.path,c.remote);this.mark(c.path);report.pulled++;
        }else report.deferred.push(c.path);
      }catch(e){report.errors.push(c.path+": "+String(e));}
      this.progress("Receiving changes",report.pulled+report.deferred.length+report.errors.length,pulls.length);
    }
    await persistBase();this.state={...this.state!,lastSync:Date.now()};await this.save();
    return report;
  });}
  async remoteHistory(remote:WebDavRepository){return this.run(async()=>{
    const head=await remote.head();if(!head.etag)return [];
    const result:{id:string;created:number;count:number}[]=[{id:"head",created:head.created??0,count:head.entries.length}];
    let prev=head.history;const seen=new Set<string>();
    while(prev&&result.length<30){this.check();if(seen.has(prev))throw Error("Remote history cycle");seen.add(prev);
      const state=await remote.history(prev,head.salt);result.push({id:prev,created:state.created??0,count:state.entries.length});prev=state.history;}
    return result;
  });}
  async saveRemoteSnapshot(remote:WebDavRepository,id:string){return this.run(async()=>{
    const head=await remote.head();if(!head.etag)throw Error("Remote repository is empty");
    const source=id==="head"?head:await remote.history(id,head.salt);let done=0;
    for(const entry of source.entries){this.check();if(!await this.storage.has(entry))await this.storage.put(entry.hash,await remote.getBlob(entry,head.salt));else await this.storage.get(entry);this.progress("Downloading remote backup",++done,source.entries.length);}
    return this.storage.snapshot(source.entries,"remote-history");
  });}
}
