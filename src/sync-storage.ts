import {parseRecord,isList,isRecord,isSafeInteger,isFiniteNumber,isInteger} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat.ts";
import {scheduleTimeout} from "./runtime-timers.ts";
import {isHash,MAX_FILE_BYTES,MAX_MANIFEST_BYTES,MAX_ENTRIES,readSnapshot,sha256,textBytes,validKey,validateEntries,type Entry,type Snapshot,type Stamp} from "./sync-model.ts";
export interface LocalStorageAdapter {
  exists(path:string):Promise<boolean>;
  stat(path:string):Promise<{type:"file"|"folder";size:number;mtime:number}|null>;
  list(path:string):Promise<{files:string[];folders:string[]}>;
  mkdir(path:string):Promise<void>;
  read(path:string):Promise<string>;
  readBinary(path:string):Promise<ArrayBuffer>;
  write(path:string,data:string):Promise<void>;
  writeBinary(path:string,data:ArrayBuffer):Promise<void>;
  rename(path:string,destination:string):Promise<void>;
  remove(path:string):Promise<void>;
}
export type Baseline={url:string;salt:string;entries:Entry[];joining?:true};
type ArchiveCheckpoint={url:string;snapshot:string;keep:number};
export type Checkpoint={version:1;generation:number;cache:[string,Stamp][];baselines:Baseline[];lastBackup:number;lastSync:number;scheduledId?:string;archive?:ArchiveCheckpoint};
export const emptyCheckpoint=():Checkpoint=>({version:1,generation:0,cache:[],baselines:[],lastBackup:0,lastSync:0});
function parseCheckpoint(raw:string):Checkpoint{
  if(raw.length>MAX_MANIFEST_BYTES*4)throw Error("Checkpoint too large");
  const v=parseRecord(raw);
  if(typeof v?.version==="number"&&Number.isInteger(v.version)&&v.version>1)throw new SchemaVersionError("sync-checkpoint",v.version,1);
  if(v?.version!==1||!isSafeInteger(v.generation)||v.generation<0||!isList(v.cache)||v.cache.length>MAX_ENTRIES||!isList(v.baselines)||v.baselines.length>16)throw Error("Invalid checkpoint");
  const cache:Map<string,Stamp>=new Map();
  for(const pair of v.cache){
    if(!isList(pair)||pair.length!==2)continue;
    const [key,stamp]=pair;
    if(typeof key==="string"&&validKey(key,true)&&isRecord(stamp)&&isHash(stamp.hash)&&isSafeInteger(stamp.size)&&stamp.size>=0&&stamp.size<=MAX_FILE_BYTES&&isFiniteNumber(stamp.mtime))cache.set(key,{hash:stamp.hash,size:stamp.size,mtime:stamp.mtime,...(typeof stamp.id==="string"&&stamp.id.length<=4096?{id:stamp.id}:{})});
  }
  const baselines:Baseline[]=v.baselines.map(b=>{
    if(!isRecord(b)||typeof b.url!=="string"||!/^https?:\/\//.test(b.url)||typeof b.salt!=="string"||!/^[a-f0-9]{32}$/.test(b.salt))throw Error("Invalid baseline");
    return {url:b.url,salt:b.salt,entries:validateEntries(b.entries),...(b.joining===true?{joining:true as const}:{})};
  });
  const candidate=v.archive;
  const archive=isRecord(candidate)&&typeof candidate.url==="string"&&/^https?:\/\//.test(candidate.url)&&typeof candidate.snapshot==="string"&&idPattern.test(candidate.snapshot)&&isInteger(candidate.keep)&&candidate.keep>=0&&candidate.keep<=10000?
    {url:candidate.url,snapshot:candidate.snapshot,keep:candidate.keep}:undefined;
  return {version:1,generation:v.generation,archive,cache:[...cache],baselines,lastBackup:isFiniteNumber(v.lastBackup)?v.lastBackup:0,lastSync:isFiniteNumber(v.lastSync)?v.lastSync:0,...(typeof v.scheduledId==="string"&&/^[a-f0-9-]{36}$/.test(v.scheduledId)?{scheduledId:v.scheduledId}:{})};
}
const idPattern=/^[a-f0-9-]{36}$/;
export class SnapshotRepository {
  constructor(readonly adapter:LocalStorageAdapter,readonly root:string){}
  private get objects(){return this.root+"/objects";}
  private get snapshots(){return this.root+"/snapshots";}
  private async folder(path:string){
    if(!path)return;
    const s=await this.adapter.stat(path);if(s?.type==="folder")return;if(s)throw Error("Backup path occupied: "+path);
    const at=path.lastIndexOf("/");if(at>0)await this.folder(path.slice(0,at));
    try{await this.adapter.mkdir(path);}catch(e){if((await this.adapter.stat(path))?.type!=="folder")throw e;}
  }
  private async writeNew(path:string,data:ArrayBuffer){
    await this.folder(path.slice(0,path.lastIndexOf("/")));
    const tmp=path+".tmp-"+crypto.randomUUID();
    try{await this.adapter.writeBinary(tmp,data);await this.adapter.rename(tmp,path);}
    finally{if(await this.adapter.exists(tmp))await this.adapter.remove(tmp).catch(()=>{});}
  }
  async load():Promise<Checkpoint>{
    // Read at most two small metadata checkpoints, only when the user
    // invokes a job. A failed write never destroys both generations.
    const loaded:Checkpoint[]=[];let existed=false;let futureError:SchemaVersionError|undefined;
    for(const suffix of ["a","b"]){
      const path=this.root+"/checkpoint-"+suffix+".json";
      if(!await this.adapter.exists(path))continue;existed=true;
      try{loaded.push(parseCheckpoint(await this.adapter.read(path)));}
      catch(err){
        if(err instanceof SchemaVersionError&&(!futureError||err.foundVersion>futureError.foundVersion))futureError=err;
        /* try the other generation for corrupt JSON */
      }
    }
    if(futureError)throw futureError;
    if(!loaded.length&&existed)throw Error("Both sync checkpoints are unreadable. Backups were preserved; automatic sync stopped.");
    return loaded.sort((a,b)=>b.generation-a.generation)[0]??emptyCheckpoint();
  }
  async save(state:Checkpoint){
    const next={...state,generation:state.generation+1};
    const raw=JSON.stringify(next);if(raw.length>MAX_MANIFEST_BYTES*4)throw Error("Checkpoint too large");
    await this.folder(this.root);
    // Two alternated slots: don't rename over an existing file or remove
    // the last good checkpoint. Verify the new slot before accepting it.
    const path=this.root+"/checkpoint-"+(next.generation%2?"a":"b")+".json";
    await this.adapter.write(path,raw);
    const readBack=await this.adapter.read(path);
    if(readBack!==raw)throw Error("Checkpoint write verification failed");
    return next;
  }
  private blobPath(hash:string){if(!isHash(hash))throw Error("Invalid blob ID");return this.objects+"/"+hash.slice(0,2)+"/"+hash;}
  async has(entry:Pick<Entry,"hash"|"size">){const s=await this.adapter.stat(this.blobPath(entry.hash));return s?.type==="file"&&s.size===entry.size;}
  async put(hash:string,data:ArrayBuffer,repair=false){
    if(data.byteLength>MAX_FILE_BYTES||await sha256(data)!==hash)throw Error("Local content verification failed");
    const path=this.blobPath(hash),stat=await this.adapter.stat(path);
    if(stat){
      if(stat.type==="file"&&stat.size===data.byteLength&&await sha256(await this.adapter.readBinary(path))===hash)return;
      if(!repair||stat.type!=="file")throw Error("Damaged local backup object: "+hash);
      await this.adapter.remove(path);
    }
    try{await this.writeNew(path,data);}
    catch(error){
      const existing=await this.adapter.stat(path).catch(()=>null);
      if(existing?.type==="file"&&existing.size===data.byteLength&&await sha256(await this.adapter.readBinary(path))===hash)return;
      throw error;
    }
  }
  async get(entry:Pick<Entry,"hash"|"size">){
    const path=this.blobPath(entry.hash),s=await this.adapter.stat(path);
    if(s?.type!=="file"||s.size!==entry.size)throw Error("Missing or damaged backup content: "+entry.hash);
    const data=await this.adapter.readBinary(path);
    if(data.byteLength!==entry.size||await sha256(data)!==entry.hash)throw Error("Backup checksum mismatch: "+entry.hash);
    return data;
  }
  async snapshot(entries:Entry[],reason:string):Promise<Snapshot>{
    const snapshot:Snapshot={version:1,id:crypto.randomUUID(),created:Date.now(),reason,entries:validateEntries(entries,true)};
    const raw=JSON.stringify(snapshot);if(raw.length>MAX_MANIFEST_BYTES)throw Error("Backup manifest too large");
    await this.writeNew(this.snapshots+"/"+snapshot.id+".json",textBytes(raw));
    return snapshot;
  }
  async read(id:string):Promise<Snapshot>{
    if(!idPattern.test(id))throw Error("Invalid snapshot ID");
    const result=readSnapshot(await this.adapter.read(this.snapshots+"/"+id+".json"));
    if(result.id!==id)throw Error("Backup snapshot ID mismatch");
    return result;
  }
  private async snapshotIds(){
    if(!await this.adapter.exists(this.snapshots))return [];
    const list=await this.adapter.list(this.snapshots);
    return list.files.map(path=>path.split("/").pop()??"").filter(name=>name.endsWith(".json")&&idPattern.test(name.slice(0,-5))).map(name=>name.slice(0,-5));
  }
  async summaries(){
    const result:{id:string;created:number;reason:string;count:number;bytes:number}[]=[];
    for(const id of await this.snapshotIds()){
      const s=await this.read(id);result.push({id:s.id,created:s.created,reason:s.reason,count:s.entries.length,bytes:s.entries.reduce((n,e)=>n+e.size,0)});
      if(result.length%16===0)await new Promise<void>(r=>scheduleTimeout(r,0));
    }
    return result.sort((a,b)=>b.created-a.created);
  }
  async list():Promise<Snapshot[]>{
    if(!await this.adapter.exists(this.snapshots))return [];
    const entries=await this.adapter.list(this.snapshots),result:Snapshot[]=[];
    // Any damaged manifest stops pruning, rather than treating its blobs
    // as garbage. Listing is explicit, never part of Obsidian startup.
    for(const path of entries.files){
      const name=path.split("/").pop()??"";
      if(name.endsWith(".json")&&idPattern.test(name.slice(0,-5)))result.push(await this.read(name.slice(0,-5)));
    }
    return result.sort((a,b)=>b.created-a.created);
  }
  async verify(snapshot:Snapshot,progress?:(done:number,total:number)=>void){
    let done=0;const seen=new Set<string>();
    for(const entry of snapshot.entries){
      if(!seen.has(entry.hash)){await this.get(entry);seen.add(entry.hash);}
      progress?.(++done,snapshot.entries.length);
      if(done%32===0)await new Promise<void>(r=>scheduleTimeout(r,0));
    }
  }
  async prune(keep:number,state:Checkpoint,reason?:string){
    if(!Number.isInteger(keep)||keep<1)throw Error("Keep at least one backup");
    const all=await this.summaries(),eligible=reason?all.filter(s=>s.reason===reason):all,discarded=eligible.slice(keep);
    if(reason&&!discarded.length)return {snapshots:0,objects:0,bytes:0};
    const removed=new Set(discarded.map(s=>s.id)),retained=all.filter(s=>!removed.has(s.id)),live=new Set<string>(),verified=new Set<string>();let processed=0;
    for(const [,s] of state.cache)live.add(s.hash);
    // Baselines are metadata-only, but keep any locally cached ancestor.
    for(const b of state.baselines)for(const e of b.entries)live.add(e.hash);
    for(const summary of retained){
      const s=await this.read(summary.id);
      for(const e of s.entries){
        if(!verified.has(e.hash)){await this.get(e);verified.add(e.hash);}
        live.add(e.hash);
        if(++processed%128===0)await new Promise<void>(r=>scheduleTimeout(r,0));
      }
    }
    for(const s of discarded)await this.adapter.remove(this.snapshots+"/"+s.id+".json");
    let objects=0,bytes=0;
    if(await this.adapter.exists(this.objects)){
      for(const dir of (await this.adapter.list(this.objects)).folders){
        if(!/^[a-f0-9]{2}$/.test(dir.split("/").pop()??""))continue;
        for(const path of (await this.adapter.list(dir)).files){
          const hash=path.split("/").pop()??"";
          if(!isHash(hash)||live.has(hash))continue;
          const stat=await this.adapter.stat(path);await this.adapter.remove(path);objects++;bytes+=stat?.size??0;
        }
      }
    }
    return {snapshots:discarded.length,objects,bytes};
  }
}
