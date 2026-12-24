import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,stat,readFile,writeFile,readdir,rename,rm,access,unlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {SyncEngine,type Source,type Scope,type Mutation,type Resolution} from "../src/sync-engine.ts";
import {SnapshotRepository,type LocalStorageAdapter} from "../src/sync-storage.ts";
import {WebDavRepository,RemoteChanged,type Transport} from "../src/sync-remote.ts";
import {validateEntries,planMoves,planSyncSave,reconcile,groupStructuralConflicts,readSyncConfig,syncDefaults,availableSyncSchedules,backendCapabilities,limitBytes,zipInputLimit,sha256,textBytes,decodeText,INDEX_KEY,type Entry,type Change} from "../src/sync-model.ts";
import {mergeNoteText} from "../src/sync-text.ts";
import {findPluginRepo,pluginKey,profileIds,readPluginProfile,releaseManifest} from "../src/sync-plugin-model.ts";
import {mergeWorkspaceIndex} from "../src/sync-index.ts";
import {readIndex,emptyIndex,defaultQuery,defaultView} from "../src/workspace-model.ts";
import {createSyncServer} from "../sync-server/server.mjs";

class FileAdapter implements LocalStorageAdapter{
  calls=0;
  constructor(private root:string){}
  private p(path:string){this.calls++;return join(this.root,path);}
  async exists(p:string){try{await access(this.p(p));return true;}catch{return false;}}
  async stat(p:string){try{const s=await stat(this.p(p));return {type:s.isDirectory()?"folder" as const:"file" as const,mtime:s.mtimeMs,size:s.size};}catch(e){if(e.code==="ENOENT")return null;throw e;}}
  async list(p:string){const rows=await readdir(this.p(p),{withFileTypes:true});return {files:rows.filter(x=>x.isFile()).map(x=>p+"/"+x.name),folders:rows.filter(x=>x.isDirectory()).map(x=>p+"/"+x.name)};}
  async mkdir(p:string){await mkdir(this.p(p));}
  async read(p:string){return readFile(this.p(p),"utf8");}
  async readBinary(p:string){return Uint8Array.from(await readFile(this.p(p))).buffer;}
  async write(p:string,data:string){await writeFile(this.p(p),data);}
  async writeBinary(p:string,data:ArrayBuffer){await writeFile(this.p(p),new Uint8Array(data));}
  async rename(a:string,b:string){await rename(this.p(a),this.p(b));}
  async remove(p:string){await unlink(this.p(p));}
}
class MemorySource implements Source{
  files=new Map<string,{bytes:ArrayBuffer;mtime:number;size:number;id?:string}>();
  reads=0;scans=0;deltaScans=0;writes=0;clock=0;open=new Set<string>();
  set(path:string,value:string,sameTime=false){
    const bytes=textBytes(value),previous=this.files.get(path);
    this.files.set(path,{bytes,mtime:sameTime&&previous?previous.mtime:++this.clock,size:bytes.byteLength,id:previous?.id});
  }
  text(path:string){const item=this.files.get(path);return item?decodeText(item.bytes):undefined;}
  async flush(){}
  async list(scope:Scope){this.scans++;return [...this.files].filter(([path])=>path.startsWith("vault/")||scope.config&&path.startsWith("config/")||!!pluginKey(path)&&!!scope.profiles?.includes(pluginKey(path)!.id)&&(pluginKey(path)!.kind==="metadata"||!!scope.profileData)).map(([path,s])=>({path,mtime:s.mtime,size:s.size,id:s.id}));}
  async listChanges(scope:Scope,paths:readonly string[]){this.deltaScans++;return paths.flatMap(path=>{const s=this.files.get(path);return s?[{path,mtime:s.mtime,size:s.size,id:s.id}]:[];});}
  async read(path:string){this.reads++;const f=this.files.get(path);if(!f)throw Error("missing");return {...f,bytes:f.bytes.slice(0)};}
  canApplyGroup(paths:readonly string[]){return !paths.some(path=>this.open.has(path));}
  async move(old:Entry,target:Entry,data:ArrayBuffer){
    if(this.open.has(old.path)||this.files.has(target.path)||!this.files.has(old.path)||await sha256(this.files.get(old.path)!.bytes)!==old.hash)return false;
    this.files.delete(old.path);this.files.set(target.path,{bytes:data.slice(0),mtime:++this.clock,size:data.byteLength,id:target.id});return true;
  }
  async apply(m:Mutation){
    if(this.open.has(m.path))return false;
    const f=this.files.get(m.path),hash=f?await sha256(f.bytes):undefined;
    if(hash!==m.expected?.hash)return false;
    if(m.target&&m.data){this.files.set(m.path,{bytes:m.data.slice(0),mtime:++this.clock,size:m.data.byteLength,id:m.target.id});}
    else this.files.delete(m.path);
    this.writes++;return true;
  }
}
const scope={config:false,plugins:false};
const entry=async(path:string,value:string):Promise<Entry>=>({path,hash:await sha256(textBytes(value)),size:textBytes(value).byteLength});
const transport:Transport=async r=>{
  const result=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body,redirect:"error"});
  return {status:result.status,headers:Object.fromEntries(result.headers),arrayBuffer:await result.arrayBuffer()};
};
test("portable paths and scoped manifest validation reject collisions and executable plugin sync",async()=>{
  const a=await entry("vault/A.md","a"),b=await entry("vault/a.md","b");
  assert.throws(()=>validateEntries([a,b]),/Duplicate/);
  assert.throws(()=>validateEntries([a,{...b,path:"vault/A.md/child"}]),/collision/);
  for(const path of ["vault/../outside","vault/.obsidian/main.js","vault/C:bad","config/workspace.json","config/plugins/foo/main.js","config/plugins/compressed-obsidian/data.json"]){
    assert.throws(()=>validateEntries([{...a,path}]));
  }
  assert.equal(validateEntries([{...a,path:"config/plugins/foo/main.js"}],true).length,1);
  assert.equal(readSyncConfig({}).autoSync,false);assert.equal(readSyncConfig({}).autoBackup,false);
  assert.equal(reconcile([a],[b],[]).filter(c=>c.action==="push"||c.action==="pull").length,2);
  assert.equal(reconcile([a],[{...b,path:a.path}],[])[0].action,"conflict");
});
test("lazy initialization, 1000-file incremental backup, dirty same-stamp edit, dedup, restore, verify and checkpoint fallback",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-local-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const a=new FileAdapter(dir),source=new MemorySource(),repository=new SnapshotRepository(a,"store");
  let engine=new SyncEngine(source,repository);
  assert.equal(a.calls,0);assert.equal(source.scans,0);
  for(let i=0;i<1000;i++)source.set("vault/n"+i+".md","same");
  const first=await engine.backup(scope);
  assert.equal(first.entries.length,1000);assert.equal(source.reads,1000);
  const before=source.reads;engine=new SyncEngine(source,repository);
  assert.equal(source.reads,before);const second=await engine.backup(scope);
  assert.equal(source.reads,before,"warm restart must read zero unchanged file contents");
  assert.equal(first.entries[0].hash,second.entries[0].hash);
  source.set("vault/n0.md","edit",true);engine.mark("vault/n0.md");
  const third=await engine.backup(scope);
  assert.equal(source.reads,before+1);
  assert.notEqual(third.entries[0].hash,first.entries[0].hash);
  source.open.add("vault/n0.md");let result=await engine.restore(first.id,"vault/n0.md");assert.deepEqual(result.deferred,["vault/n0.md"]);
  source.open.clear();result=await engine.restore(first.id,"vault/n0.md");assert.equal(result.restored,1);assert.equal(source.text("vault/n0.md"),"same");
  await engine.verify(third.id);
  const data=await engine.exportData(third.id);assert.equal(new Uint8Array(data)[0],80);
  const imported=await engine.importData(data);assert.deepEqual(imported.entries,third.entries);await repository.verify(imported);
  const state=await engine.inspect(),slot=state.generation%2?"a":"b";await a.write("store/checkpoint-"+slot+".json","{damaged");
  assert.equal((await repository.load()).generation,state.generation-1);
  const bad=third.entries[0];await a.writeBinary("store/objects/"+bad.hash.slice(0,2)+"/"+bad.hash,textBytes("oops"));
  await assert.rejects(repository.verify(third),/checksum mismatch/);
});
test("two devices use real encrypted HTTP storage, preserve conflicts and history, propagate deletes, and reject stale writes",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-http-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const port=(server.address() as {port:number}).port,url="http://127.0.0.1:"+port+"/vault/demo/";
  const creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport);
  const a=new MemorySource(),b=new MemorySource(),sa=new SnapshotRepository(new FileAdapter(dir),"a"),sb=new SnapshotRepository(new FileAdapter(dir),"b");
  const A=new SyncEngine(a,sa),B=new SyncEngine(b,sb),ra=remote(),rb=remote();
  a.set("vault/note.md","first version");a.set("vault/attachment.bin","binary data");
  let r=await A.sync(ra,scope);assert.equal(r.pushed,2);
  r=await B.sync(rb,scope);assert.equal(r.pulled,2);assert.equal(b.text("vault/note.md"),"first version");
  const files=await readdir(join(dir,"remote","demo"));assert(files.every(x=>!x.includes("note")&&!x.includes("attachment")));
  const head=await readFile(join(dir,"remote","demo","head.json"),"utf8");assert(!head.includes("vault/")&&!head.includes("first version"));
  b.set("vault/note.md","second version");B.mark("vault/note.md");assert.equal((await B.sync(rb,scope)).pushed,1);
  a.open.add("vault/note.md");r=await A.sync(ra,scope);assert.deepEqual(r.deferred,["vault/note.md"]);assert.equal(a.text("vault/note.md"),"first version");
  a.open.clear();assert.equal((await A.sync(ra,scope)).pulled,1);assert.equal(a.text("vault/note.md"),"second version");
  a.set("vault/note.md","edit from A");b.set("vault/note.md","edit from B");A.mark("vault/note.md");B.mark("vault/note.md");
  await A.sync(ra,scope);r=await B.sync(rb,scope);assert.equal(r.conflicts.length,1);assert.equal(b.text("vault/note.md"),"edit from B");
  const c=r.conflicts[0];
  const conflictVersions=await B.conflictVersions(rb,c);
  assert.equal(conflictVersions.find(v=>v.side==="base")?.text,"second version");
  assert.equal(conflictVersions.find(v=>v.side==="local")?.text,"edit from B");
  assert.equal(conflictVersions.find(v=>v.side==="remote")?.text,"edit from A");
  assert.equal(b.text("vault/note.md"),"edit from B");
  r=await B.sync(rb,scope,{path:c.path,local:c.local,remote:c.remote,keep:"remote"});
  assert.equal(r.conflicts.length,0);assert.equal(b.text("vault/note.md"),"edit from A");
  assert((await sb.list()).some(s=>s.reason==="before-sync"));
  a.files.delete("vault/attachment.bin");A.mark("vault/attachment.bin");assert.equal((await A.sync(ra,scope)).pushed,1);
  assert.equal((await B.sync(rb,scope)).pulled,1);assert.equal(b.text("vault/attachment.bin"),undefined);
  const versions=await A.remoteHistory(ra);assert(versions.length>=3);const snapshot=await A.saveRemoteSnapshot(ra,versions.at(-1).id);assert.equal(snapshot.entries.length,2);await sa.verify(snapshot);
  const wrong=new WebDavRepository(url,true,"sync",{...creds,passphrase:"incorrect passphrase 123"},transport);
  await assert.rejects(wrong.head(),/authentication failed/);
  const oldA=await ra.head(),oldB=await rb.head();await ra.commit(oldA,oldA.entries);await assert.rejects(rb.commit(oldB,oldB.entries),RemoteChanged);
  const unauth=await fetch(url+"head.json");assert.equal(unauth.status,401);
  const tampered=await readFile(join(dir,"remote","demo","head.json"));tampered[10]^=1;await writeFile(join(dir,"remote","demo","head.json"),tampered);
  await assert.rejects(ra.head());
});
test("explicit create and join modes preserve the remote head and reject mismatched local vaults",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-onboarding-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port,creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=(name="test",passphrase=creds.passphrase)=>new WebDavRepository(origin+"/vault/"+name+"/",true,"sync",{...creds,passphrase},transport);
  const a=new MemorySource(),b=new MemorySource(),c=new MemorySource();
  const A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b")),C=new SyncEngine(c,new SnapshotRepository(new FileAdapter(dir),"c"));
  const first=(e:SyncEngine,r:WebDavRepository,mode:"create"|"join"|"merge")=>e.sync(r,scope,undefined,true,false,true,()=>false,()=>false,mode);
  const note="vault/Compressed Workspace/notes/initial.md",attachment="vault/asset.bin",record={id:"initial",path:note.slice(6),title:"Initial",updated:1};
  a.set(note,"original content");a.files.get(note)!.id="initial";a.set(attachment,"attachment");
  a.set(INDEX_KEY,JSON.stringify({...emptyIndex(),resources:[record]}));
  const ra=remote(),rb=remote();
  await assert.rejects(first(B,remote("wrong"),"join"),/No existing remote repository/);
  assert.equal((await remote("wrong").head()).etag,undefined);
  const published=await first(A,ra,"create");assert.equal(published.pushed,3);
  const originalHead=await ra.head();assert(originalHead.etag);
  await assert.rejects(first(C,remote(),"create"),/already exists/);
  await assert.rejects(first(B,remote("test","different passphrase 12345"),"join"));
  c.set(note,"unrelated local text");await assert.rejects(first(C,remote(),"join"),/local file differs/);
  assert.equal(c.text(note),"unrelated local text");assert.equal(c.writes,0);
  assert.equal((await ra.head()).etag,originalHead.etag);
  // A new device may already contain its locally generated workspace index.
  b.set(INDEX_KEY,JSON.stringify(emptyIndex()));b.open.add(note);
  const partial=await first(B,rb,"join");
  assert.equal(partial.joining,true);assert.equal(partial.pushed,0);assert(partial.deferred.includes(note));assert(partial.deferred.includes(INDEX_KEY));
  assert.equal(b.text(attachment),"attachment");assert.equal((await ra.head()).etag,originalHead.etag);
  // Simulate a restart, then a remote edit before the initial download completes.
  a.set(note,"updated while joining");await A.sync(ra,scope);
  const changedHead=await ra.head(),restarted=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  await restarted.inspect();assert.equal(restarted.initialPending(rb.url,"join"),true);
  b.open.clear();const completed=await first(restarted,remote(),"join");
  assert.equal(completed.joining,false);assert.equal(completed.pushed,0);assert.deepEqual(completed.deferred,[]);
  assert.equal(b.text(note),"updated while joining");assert.equal(b.text(INDEX_KEY),a.text(INDEX_KEY));
  assert.equal(restarted.initialPending(rb.url,"join"),false);assert.equal((await ra.head()).etag,changedHead.etag);
  b.set(note,"ordinary post-join change");
  assert.equal((await first(restarted,remote(),"join")).pushed,1);
  assert.equal((await A.sync(ra,scope)).pulled,1);assert.equal(a.text(note),"ordinary post-join change");
});
test("first download does not silently publish files created or edited while the initial import is interrupted",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-joining-local-edit-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport),ra=remote();
  const a=new MemorySource(),b=new MemorySource(),A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  const receive=()=>B.sync(remote(),scope,undefined,true,false,true,()=>false,()=>false,"join");
  a.set("vault/A.md","A");a.set("vault/B.md","B");await A.sync(ra,scope);
  b.open.add("vault/B.md");assert.equal((await receive()).joining,true);
  b.set("vault/A.md","local edited A");b.open.clear();
  const h=await ra.head();await assert.rejects(receive(),/local file differs/);
  assert.equal((await ra.head()).etag,h.etag);assert.equal(b.text("vault/A.md"),"local edited A");assert.equal(B.initialPending(url,"join"),true);
  const merged=await B.sync(remote(),scope,undefined,true,false,true,()=>false,()=>false,"merge");
  assert.equal(merged.pushed,1);assert.equal(merged.pulled,1);assert.equal(B.initialPending(url,"merge"),false);
});
test("workspace index deletion is a conflict, never automatically published or applied",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-index-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const source=new MemorySource(),repo=new WebDavRepository(url,true,"sync",creds,transport),engine=new SyncEngine(source,new SnapshotRepository(new FileAdapter(dir),"state"));
  source.set(INDEX_KEY,'{"version":1,"resources":[],"collections":[],"scopes":[]}');await engine.sync(repo,scope);
  source.files.delete(INDEX_KEY);engine.mark(INDEX_KEY);const r=await engine.sync(repo,scope);
  assert.equal(r.conflicts.length,1);assert.equal((await repo.head()).entries.length,1);
});

test("new notes in interrupted collaboration publish their initial files and index without releasing protection",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-first-collab-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport),ra=remote(),rb=remote();
  const a=new MemorySource(),b=new MemorySource(),A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  const note="vault/Compressed Workspace/notes/new.md",id="new-room";
  a.set(INDEX_KEY,JSON.stringify(emptyIndex()));await A.sync(ra,scope);await B.sync(rb,scope);
  a.set(note,"new collaborative note");a.files.get(note)!.id=id;
  a.set(INDEX_KEY,JSON.stringify({...emptyIndex(),resources:[{id,path:note.slice(6),title:"New",updated:1}]}));
  const protectedPath=(key:string)=>key===note;
  const first=await A.sync(ra,scope,undefined,false,false,true,()=>false,protectedPath);
  assert.equal(first.pushed,2);assert.deepEqual(first.deferred,[]);assert.deepEqual(first.conflicts,[]);
  assert.equal((await B.sync(rb,scope)).pulled,2);assert.equal(b.text(note),"new collaborative note");
  assert.equal(JSON.parse(b.text(INDEX_KEY)!).resources[0].id,id);
  // Subsequent ordinary snapshots must still respect the room protection.
  a.set(note,"local draft still in room");
  const later=await A.sync(ra,scope,undefined,false,false,true,()=>false,protectedPath);
  assert.equal(later.pushed,0);assert.deepEqual(later.deferred,[note]);
  assert.equal((await B.sync(rb,scope)).pulled,0);assert.equal(b.text(note),"new collaborative note");
});
test("protected resource renames defer only their paths and index; independent incoming notes still arrive",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-protected-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport),ra=remote(),rb=remote();
  const a=new MemorySource(),b=new MemorySource(),A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  const old="vault/Compressed Workspace/notes/old.md",next="vault/Compressed Workspace/notes/renamed.md",fresh="vault/Compressed Workspace/notes/new.md";
  const resource={id:"stable",path:old.slice(6),title:"Old",updated:1};
  const index=(resources:unknown[])=>JSON.stringify({...emptyIndex(),resources});
  a.set(old,"old content");a.files.get(old)!.id="stable";a.set(INDEX_KEY,index([resource]));
  await A.sync(ra,scope);await B.sync(rb,scope);
  a.files.set(next,a.files.get(old)!);a.files.delete(old);A.rename(old,next);a.set(next,"remote moved content");
  a.set(fresh,"new independent note");a.files.get(fresh)!.id="fresh";
  a.set(INDEX_KEY,index([{...resource,path:next.slice(6),updated:2},{id:"fresh",path:fresh.slice(6),title:"New",updated:2}]));
  await A.sync(ra,scope);
  const r=await B.sync(rb,scope,undefined,false,false,true,()=>false,key=>key===old);
  assert.equal(r.pulled,1);assert.equal(b.text(fresh),"new independent note");
  assert.equal(b.text(old),"old content");assert.equal(b.text(next),undefined);
  assert.equal(r.conflicts.length,0);assert.deepEqual(new Set(r.deferred),new Set([old,next,INDEX_KEY]));
  assert.equal(r.deferredDetails?.find(d=>d.path===old)?.reason,"collaboration");
  assert.equal(r.deferredDetails?.find(d=>d.path===next)?.related,old);
  assert.equal(r.deferredDetails?.find(d=>d.path===INDEX_KEY)?.reason,"index");
  assert.equal(JSON.parse(b.text(INDEX_KEY)!).resources[0].path,old.slice(6));
  const resumed=await B.sync(rb,scope);
  assert.deepEqual(resumed.deferred,[]);assert.deepEqual(resumed.conflicts,[]);assert.equal(b.text(old),undefined);assert.equal(b.text(next),"remote moved content");
  assert.equal(JSON.parse(b.text(INDEX_KEY)!).resources.length,2);
});
test("a pending content-only note update does not hide new workspace notes by deferring the index",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-index-pending-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport),ra=remote(),rb=remote();
  const a=new MemorySource(),b=new MemorySource(),A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  const old="vault/Compressed Workspace/notes/old.md",fresh="vault/Compressed Workspace/notes/new.md",resource={id:"stable",path:old.slice(6),title:"Old",updated:1};
  const index=(resources:unknown[])=>JSON.stringify({...emptyIndex(),resources});
  a.set(old,"old content");a.files.get(old)!.id="stable";a.set(INDEX_KEY,index([resource]));
  await A.sync(ra,scope);await B.sync(rb,scope);
  a.set(old,"remote content");a.set(fresh,"new independent note");a.files.get(fresh)!.id="fresh";
  a.set(INDEX_KEY,index([resource,{id:"fresh",path:fresh.slice(6),title:"New",updated:2}]));
  await A.sync(ra,scope);b.open.add(old);
  const r=await B.sync(rb,scope);
  assert.equal(r.pulled,2);assert.deepEqual(r.deferred,[old]);assert.equal(r.deferredDetails?.[0]?.reason,"open-or-changed");
  assert.equal(r.deferredDetails?.[0]?.structural,false);
  assert.equal(b.text(fresh),"new independent note");assert.equal(b.text(old),"old content");
  assert.equal(JSON.parse(b.text(INDEX_KEY)!).resources.length,2);
  b.open.clear();assert.deepEqual((await B.sync(rb,scope)).deferred,[]);assert.equal(b.text(old),"remote content");
});
test("coupled rename conflicts preserve both variants but do not hide independent new downloads",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-related-conflict-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const remote=()=>new WebDavRepository(url,true,"sync",creds,transport),ra=remote(),rb=remote();
  const a=new MemorySource(),b=new MemorySource(),A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  const old="vault/Old.md",next="vault/Renamed.md",fresh="vault/Independent.md";
  a.set(old,"original");a.files.get(old)!.id="stable";await A.sync(ra,scope);await B.sync(rb,scope);
  b.set(old,"local unsynced edit");a.files.set(next,a.files.get(old)!);a.files.delete(old);A.rename(old,next);a.set(next,"remote renamed edit");a.set(fresh,"fresh");
  await A.sync(ra,scope);
  const report=await B.sync(rb,scope);
  assert.equal(report.conflicts.filter(c=>c.related).length,2);
  assert.equal(report.pulled,1);assert.equal(report.pushed,0);assert.equal(b.text(fresh),"fresh");
  assert.equal(b.text(old),"local unsynced edit");assert.equal(b.text(next),undefined);
  assert((await ra.head()).entries.some(e=>e.path===next));assert(!(await ra.head()).entries.some(e=>e.path===old));
});
test("coupled renames never create a second version and block divergent moves",async()=>{
  const old={...await entry("vault/old.md","before"),id:"stable-id"},next={...await entry("vault/new.md","after"),id:old.id};
  let changes=reconcile([old],[next],[old]);let moves=planMoves(changes);
  assert.equal(moves.length,1);assert.equal(moves[0].direction,"pull");
  changes=reconcile([{...old,hash:next.hash}],[next],[old]);assert.equal(planMoves(changes).length,0);
  assert(changes.every(c=>c.action==="conflict"&&c.related));
  changes=reconcile([{...next,path:"vault/other.md"}],[next],[old]);assert.equal(planMoves(changes).length,0);
  assert.equal(changes.filter(c=>c.related).length,3);
  const other={...old,path:"vault/identical.md",id:"different-id"};
  changes=reconcile([old],[other],[old]);assert.equal(planMoves(changes).length,0,"identical content with different resource ID is not a rename");
});
test("restore historical content into canonical moved resource without recreating an old Markdown path",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-restore-move-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=new MemorySource(),engine=new SyncEngine(source,new SnapshotRepository(new FileAdapter(dir),"store"));
  source.set("vault/old.md","old content");source.files.get("vault/old.md")!.id="stable";
  const first=await engine.backup(scope);
  source.files.set("vault/new.md",source.files.get("vault/old.md")!);source.files.delete("vault/old.md");
  engine.rename("vault/old.md","vault/new.md");source.set("vault/new.md","new content");
  const r=await engine.restore(first.id,"vault/old.md");assert.equal(r.restored,1);
  assert.equal(source.text("vault/new.md"),"old content");assert.equal(source.text("vault/old.md"),undefined);
  source.set("vault/new.md","third content");
  assert.equal((await engine.restore(first.id)).restored,1);
  assert.equal(source.text("vault/old.md"),"old content");assert.equal(source.text("vault/new.md"),undefined);
});

test("workspace index merges independent resource paths, membership, appearance and project changes without timestamp winners",()=>{
  const r={id:"stable",path:"old.md",title:"Note",updated:1};
  const group={id:"group",title:"Group",kind:"folder",members:["stable"],related:[],query:defaultQuery(),view:defaultView(),updated:1,archived:false};
  const base={...emptyIndex(),resources:[r],collections:[group]};
  const local=structuredClone(base),remote=structuredClone(base);
  local.resources[0].path="new.md";local.resources[0].updated=3;
  local.collections[0].members.push("local");local.collections[0].updated=3;
  remote.resources[0].title="Remote title";remote.resources[0].updated=2;
  remote.collections[0].members.push("remote");remote.collections[0].title="Remote group";remote.collections[0].updated=2;
  const stringify=JSON.stringify;
  const merged=mergeWorkspaceIndex(stringify(base),stringify(local),stringify(remote));
  assert(merged.text,merged.conflict);
  const result=readIndex(merged.text!);
  assert.equal(result.resources[0].path,"new.md");
  assert.equal(result.resources[0].title,"Remote title");
  assert.deepEqual(new Set(result.collections[0].members),new Set(["stable","local","remote"]));
  assert.equal(result.collections[0].title,"Remote group");
  local.collections[0].view.recentIds=["local","stable"];
  remote.collections[0].view.recentIds=["remote","stable"];
  // The distinct path/title changes above have no common baseline, so
  // isolate the MRU case from substantive first-sync record conflicts.
  const x=structuredClone(base),y=structuredClone(base);
  x.collections[0].view.recentIds=["local","stable"];y.collections[0].view.recentIds=["remote","stable"];
  const mru=mergeWorkspaceIndex(undefined,stringify(x),stringify(y));
  assert(mru.text,mru.conflict);assert.deepEqual(readIndex(mru.text!).collections[0].view.recentIds,["local","remote","stable"]);
  assert.equal(mergeWorkspaceIndex(undefined,stringify(y),stringify(x)).text,mru.text);
  const a=structuredClone(base),b=structuredClone(base);
  a.scopes=[{id:"all",view:{...defaultView(),navSections:["projects"],navWidth:250,scroll:14,selected:"a"},updated:2}];
  b.scopes=[{id:"all",view:{...defaultView(),navSections:["tags"],navWidth:190,scroll:99,selected:"b"},updated:3}];
  const navigation=mergeWorkspaceIndex(undefined,stringify(a),stringify(b));
  assert(navigation.text,navigation.conflict);
  assert.deepEqual(readIndex(navigation.text!).scopes[0].view.navSections,["projects","tags"]);
  assert.equal(mergeWorkspaceIndex(undefined,stringify(b),stringify(a)).text,navigation.text);
  remote.resources[0].path="another.md";
  assert.match(mergeWorkspaceIndex(stringify(base),stringify(local),stringify(remote)).conflict!,/resources.stable.path/);
  remote.resources[0].path="old.md";remote.resources[0].deleted=true;
  assert.match(mergeWorkspaceIndex(stringify(base),stringify(local),stringify(remote)).conflict!,/deleted/);
});

test("three-way line merge preserves CRLF, independent edits, and refuses overlap or ambiguous YAML",()=>{
  const base="first\r\nsecond\r\nthird\r\n";
  assert.equal(mergeNoteText(base,"FIRST\r\nsecond\r\nthird\r\n","first\r\nsecond\r\nTHIRD\r\n"),"FIRST\r\nsecond\r\nTHIRD\r\n");
  assert.equal(mergeNoteText(base,"FIRST\r\nsecond\r\nthird\r\n","OTHER\r\nsecond\r\nthird\r\n"),undefined);
  assert.equal(mergeNoteText("a\nb\n","a\nlocal\nb\n","a\nremote\nb\n"),undefined);
  assert.equal(mergeNoteText("---\na: 1\nb: 2\n---\ntext\n","---\na: 3\nb: 2\n---\ntext\n","---\na: 1\nb: 4\n---\ntext\n"),undefined);
  assert.equal(mergeNoteText("a\nb\nc","A\nb\nc","a\nb\nC"),"A\nb\nC");
  assert.equal(mergeNoteText("a\nb\nc\nd\n","a\nB\nc\nd\n","a\nb\nc\nD\n"),"a\nB\nc\nD\n");
});
test("profile metadata and official repository identifiers are strictly scoped",()=>{
  assert.deepEqual(profileIds(["plugin-a","plugin-a","compressed-obsidian","../x","PluginB","valid_b"]),["plugin-a","valid_b"]);
  assert.deepEqual(pluginKey("profiles/plugin-a/settings.json"),{id:"plugin-a",kind:"settings"});
  for(const path of ["profiles/plugin-a/main.js","profiles/compressed-obsidian/metadata.json","profiles/../metadata.json","profiles/a/data.json"])assert.equal(pluginKey(path),undefined);
  const profile={version:1,id:"plugin-a",pluginVersion:"1.2.3",enabled:true};
  assert.deepEqual(readPluginProfile(JSON.stringify(profile),"plugin-a"),profile);
  assert.throws(()=>readPluginProfile(JSON.stringify({...profile,pluginVersion:"../../x"}),"plugin-a"));
  assert.equal(findPluginRepo([{id:"plugin-a",repo:"owner/plugin"}],"plugin-a"),"owner/plugin");
  assert.equal(findPluginRepo([{id:"plugin-a",repo:"https://bad.example/owner/plugin"}],"plugin-a"),undefined);
  assert.throws(()=>releaseManifest({id:"other",version:"1.2.3"},"plugin-a","1.2.3"));
  assert.equal(releaseManifest({id:"plugin-a",version:"1.2.3",name:"A",description:"",author:"test",minAppVersion:"1.8.0"},"plugin-a","1.2.3").version,"1.2.3");
});
test("two independent accounts collaborate, cheap conditional polling, one-file delta, and safe text convergence",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-live-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:join(dir,"remote"),accounts:[{username:"alice",password:"alice-test",vaults:["shared"]},{username:"bob",password:"bob-test",vaults:["shared"]},{username:"other",password:"other-test",vaults:["private"]}]});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const baseUrl="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/";
  const url=baseUrl+"shared/",phrase="test shared encryption passphrase";
  const requests:{method:string;url:string;status:number;bytes:number}[]=[];
  const tracked:Transport=async req=>{const r=await transport(req);requests.push({method:req.method,url:req.url,status:r.status,bytes:r.arrayBuffer.byteLength});return r;};
  const remote=(user:string,password:string)=>new WebDavRepository(url,true,user,{password,passphrase:phrase},tracked);
  const ra=remote("alice","alice-test"),rb=remote("bob","bob-test"),a=new MemorySource(),b=new MemorySource();
  const A=new SyncEngine(a,new SnapshotRepository(new FileAdapter(dir),"a")),B=new SyncEngine(b,new SnapshotRepository(new FileAdapter(dir),"b"));
  a.set("vault/note.md","first\nsecond\nthird\n");for(let i=0;i<250;i++)a.set("vault/fixture-"+i+".md","same fixture");
  assert.equal((await A.sync(ra,scope)).pushed,251);assert.equal((await B.sync(rb,scope)).pulled,251);
  rb.trackAppliedVersions();rb.acknowledgeAppliedVersion();
  requests.length=0;assert.equal(await rb.changed(),false);
  assert.equal(requests.length,1);assert.equal(requests[0].method,"HEAD");assert.equal(requests[0].bytes,0);
  const priorReads=a.reads,priorScans=a.scans;
  a.set("vault/note.md","FIRST\nsecond\nthird\n");A.mark("vault/note.md");
  b.set("vault/note.md","first\nsecond\nTHIRD\n");B.mark("vault/note.md");
  assert.equal((await A.sync(ra,scope,undefined,false,true)).pushed,1);
  assert.equal(a.scans,priorScans);assert.equal(a.deltaScans,1);assert.equal(a.reads,priorReads+1);
  await rb.head(); // Viewing history or plugin lists must not acknowledge a new version.
  assert.equal(await rb.changed(),true);
  const merged=await B.sync(rb,scope,undefined,false,true);
  assert.equal(merged.merged,1);assert.equal(merged.conflicts.length,0);rb.acknowledgeAppliedVersion();assert.equal(b.text("vault/note.md"),"FIRST\nsecond\nTHIRD\n");
  assert.equal((await B.sync(rb,scope,undefined,false,true)).pushed,1);
  assert.equal((await A.sync(ra,scope,undefined,false,true)).pulled,1);assert.equal(a.text("vault/note.md"),b.text("vault/note.md"));
  const wrong=remote("other","other-test");await assert.rejects(wrong.head(),/HTTP 403/);
  const rejected=await fetch(baseUrl+"private/head.json",{headers:{Authorization:"Basic "+Buffer.from("alice:alice-test").toString("base64")}});assert.equal(rejected.status,403);
  // A no-op sync must not rewrite either large checkpoint.
  const generation=(await A.inspect()).generation;
  await A.sync(ra,scope,undefined,false,true);
  const settled=(await A.inspect()).generation;
  await A.sync(ra,scope,undefined,false,true);
  assert.equal((await A.inspect()).generation,settled);assert(settled>=generation);
});

test("unchanged scheduled backups reuse their manifest and scheduled retention preserves manual and safety versions",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-scheduled-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=new MemorySource(),repo=new SnapshotRepository(new FileAdapter(dir),"store"),engine=new SyncEngine(source,repo);
  source.set("vault/note.md","version one");
  const manual=await engine.backup(scope,"manual"),safety=await engine.backup(scope,"before-restore");
  const first=await engine.backup(scope,"scheduled",false,2);
  const same=await engine.backup(scope,"scheduled",false,2);
  assert.equal(first.id,same.id);
  assert.equal((await repo.list()).length,3);
  source.set("vault/note.md","version two");engine.mark("vault/note.md");
  const second=await engine.backup(scope,"scheduled",false,2);
  source.set("vault/note.md","version three");engine.mark("vault/note.md");
  const third=await engine.backup(scope,"scheduled",false,2);
  const kept=await repo.list();
  assert.deepEqual(new Set(kept.map(s=>s.id)),new Set([manual.id,safety.id,second.id,third.id]));
  for(const s of kept)await repo.verify(s);
  assert.equal((await engine.restore(manual.id,"vault/note.md")).restored,1);
  assert.equal(source.text("vault/note.md"),"version one");
});

test("collaboration merges Unicode edits on one line and simultaneous insertions while preserving ambiguous conflicts",()=>{
  assert.equal(mergeNoteText("甲😀乙 丙\n","甲😀改 丙\n","甲😀乙 丁\n",true),"甲😀改 丁\n");
  assert.equal(mergeNoteText("甲😀乙\n","甲左😀乙\n","甲右😀乙\n",true),"甲右左😀乙\n");
  assert.equal(mergeNoteText("alpha middle omega\n","FIRST middle omega\n","alpha middle LAST\n",true),"FIRST middle LAST\n");
  assert.equal(mergeNoteText("alpha middle omega\n","FIRST middle omega\n","alpha middle LAST\n"),undefined);
  assert.equal(mergeNoteText("甲乙丙\n","甲红丙\n","甲蓝丙\n",true),undefined);
  assert.equal(mergeNoteText("---\ntags: [a]\n---\n正文\n","---\ntags: [b]\n---\n正文\n","---\ntags: [c]\n---\n正文\n",true),undefined);
});

test("archive keeps full snapshots, retries concurrent publication, isolates accounts, and restores on a fresh device",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-archive-"));
  const server=createSyncServer({root:join(dir,"remote"),accounts:[
    {username:"owner",password:"archive-test",vaults:["backup","shared"]},
    {username:"member",password:"shared-test",vaults:["shared"]}
  ]});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
  const origin="http://127.0.0.1:"+server.address()!.port+"/vault/",phrase="encrypted backup fixture passphrase";
  const connect=(vault="backup",user="owner",password="archive-test",passphrase=phrase)=>new WebDavRepository(origin+vault+"/",true,user,{password,passphrase},transport,vault==="backup"?"backup":"sync");
  const source=new MemorySource(),second=new MemorySource(),fresh=new MemorySource();
  const a=new SyncEngine(source,new SnapshotRepository(new FileAdapter(dir),"local-a"));
  const b=new SyncEngine(second,new SnapshotRepository(new FileAdapter(dir),"local-b"));
  const replacement=new SyncEngine(fresh,new SnapshotRepository(new FileAdapter(dir),"replacement"));
  source.set("vault/secret filename.md","first-private-version");
  source.set("config/plugins/fixture/data.json",'{"fixtureSetting":"not in sync"}');
  second.set("vault/other.md","second device file");
  const s1=await a.backup({config:true,plugins:true},"scheduled");
  const s2=await b.backup(scope);
  const ra=connect(),rb=connect();
  assert.deepEqual(await Promise.all([a.archive(ra,s1.id),b.archive(rb,s2.id)]),[s1.id,s2.id]);
  assert.equal(await a.archive(ra,s1.id),s1.id);
  assert.deepEqual(new Set((await replacement.archiveList(connect())).map(s=>s.id)),new Set([s1.id,s2.id]));
  assert.deepEqual((await connect("shared").head()).entries,[]);
  const mistakenSync=new WebDavRepository(origin+"backup/",true,"owner",{password:"archive-test",passphrase:phrase},transport);
  await assert.rejects(mistakenSync.head(),/different purpose/);
  await assert.rejects(replacement.archiveList(connect("backup","member","shared-test")),/HTTP 403/);
  await assert.rejects(replacement.archiveList(connect("backup","owner","archive-test","different backup passphrase")),/authentication failed/);
  const remoteRoot=join(dir,"remote","backup");
  for(const file of await readdir(remoteRoot)){
    const data=await readFile(join(remoteRoot,file));
    for(const secret of ["secret filename","first-private-version","fixtureSetting"])assert(!data.includes(secret));
  }
  const imported=await replacement.downloadArchive(connect(),s1.id);await replacement.verify(imported.id);
  assert.deepEqual(imported.entries,s1.entries);
  const damaged=s1.entries.find(e=>e.path==="vault/secret filename.md")!;
  await writeFile(join(dir,"replacement","objects",damaged.hash.slice(0,2),damaged.hash),Buffer.alloc(damaged.size));
  await assert.rejects(replacement.verify(imported.id),/checksum mismatch/);
  const repaired=await replacement.downloadArchive(connect(),s1.id);
  await replacement.verify(repaired.id);
  assert.equal((await replacement.restore(imported.id)).restored,2);
  assert.equal(fresh.text("vault/secret filename.md"),"first-private-version");
  assert.equal(fresh.text("config/plugins/fixture/data.json"),'{"fixtureSetting":"not in sync"}');

  source.set("vault/secret filename.md","later-private-version");a.mark("vault/secret filename.md");
  const s3=await a.backup({config:true,plugins:true},"scheduled");
  await assert.rejects(a.archiveScheduled(connect("backup","member","shared-test"),1),/HTTP 403/);
  assert.deepEqual(new Set((await a.list()).map(s=>s.id)),new Set([s1.id,s3.id]));
  assert.equal(await a.archiveScheduled(ra,1),1);
  assert.deepEqual((await a.list()).map(s=>s.id),[s3.id]);
  assert.deepEqual((await a.inspect()).archive,{url:ra.url,snapshot:s3.id,keep:1});
  assert.deepEqual(new Set((await replacement.archiveList(connect())).map(s=>s.id)),new Set([s1.id,s2.id,s3.id]));
});

test("an untracked Markdown file keeps its identity through edit and rename and historical restore stays on its current path",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-legacy-move-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=new MemorySource(),repo=new SnapshotRepository(new FileAdapter(dir),"store"),engine=new SyncEngine(source,repo);
  source.set("vault/Old.md","original");
  const snapshot=await engine.backup(scope);
  const identity=snapshot.entries[0]?.id;
  assert(identity);
  source.files.delete("vault/Old.md");source.set("vault/New.md","edited after move");engine.rename("vault/Old.md","vault/New.md");
  const renamed=await engine.backup(scope);
  assert.equal(renamed.entries[0]?.id,identity);
  const restored=await engine.restore(snapshot.id,"vault/Old.md");
  assert.deepEqual(restored,{restored:1,unchanged:0,deferred:[],errors:[]});
  assert.equal(source.text("vault/New.md"),"original");
  assert.equal(source.text("vault/Old.md"),undefined);
  source.set("vault/New.md","edited again");engine.mark("vault/New.md");
  source.set("vault/Old.md","a different note at the old path");engine.mark("vault/Old.md");
  assert.equal((await engine.restore(snapshot.id,"vault/Old.md")).restored,1);
  assert.equal(source.text("vault/New.md"),"original");
  assert.equal(source.text("vault/Old.md"),"a different note at the old path");
});


test("capacity limits migrate, validate and guard reads, ZIP and restore",async t=>{
  assert.equal(readSyncConfig({url:"https://test/"}).syncBackend,"webdav");
  assert.equal(readSyncConfig({syncBackend:"s3",maxFileMiB:192,maxZipMiB:256}).maxFileMiB,192);
  assert.equal(readSyncConfig({maxFileMiB:0,maxZipMiB:513}).maxFileMiB,128);
  assert.equal(readSyncConfig({maxFileMiB:0,maxZipMiB:513}).maxZipMiB,128);
  assert.equal(readSyncConfig({backupKeep:10000}).backupKeep,10000);
  assert.equal(zipInputLimit(1),65*1024*1024);
  const dir=await mkdtemp(join(tmpdir(),"compressed-limit-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=new MemorySource(),repository=new SnapshotRepository(new FileAdapter(dir),"store");
  const limits={maxFileMiB:1,maxZipMiB:1};
  const engine=new SyncEngine(source,repository,()=>{},()=>{},()=>limits);
  source.set("vault/large.txt","x".repeat(limitBytes(1)+1));
  await assert.rejects(engine.backup(scope),/configured limit/);
  assert.equal(source.reads,0,"reject before reading oversized content");
  limits.maxFileMiB=2;
  const snapshot=await engine.backup(scope);
  await assert.rejects(engine.exportData(snapshot.id),/configured uncompressed/);
  limits.maxZipMiB=2;
  const zip=await engine.exportData(snapshot.id);
  limits.maxZipMiB=1;
  await assert.rejects(engine.importData(zip),/configured import limit/);
  limits.maxZipMiB=2;limits.maxFileMiB=1;
  await assert.rejects(engine.importData(zip),/configured limit/);
  await assert.rejects(engine.restore(snapshot.id),/configured limit/);
  assert.equal((await engine.snapshotInfo(snapshot.id)).entries.length,1,"lowering a limit does not invalidate historic metadata");
  limits.maxFileMiB=2;const imported=await engine.importData(zip);await engine.verify(imported.id);
});

test("remote GC compacts retained history, preserves live blobs and fences stale writers",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-gc-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,"remote");
  const server=createSyncServer({root,enableGc:true,gcGraceMs:0,accounts:[
    {username:"owner",password:"fixture-owner",vaults:["shared"],gc:true},
    {username:"member",password:"fixture-member",vaults:["shared"]}
  ]});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/shared/";
  const creds={password:"fixture-owner",passphrase:"synthetic garbage collection passphrase"};
  const owner=new WebDavRepository(url,true,"owner",creds,transport);
  const member=new WebDavRepository(url,true,"member",{...creds,password:"fixture-member"},transport);
  await assert.rejects(member.checkGc(),/403/);
  const write=async(value:string,extra=false)=>{
    const head=await owner.head(),data=textBytes(value),e=await entry("vault/Note.md",value);
    await owner.putBlob(e,data,head.salt);
    const entries=[e];
    if(extra){const attachment=await entry("vault/attachment.bin","old attachment");await owner.putBlob(attachment,textBytes("old attachment"),head.salt);entries.push(attachment);}
    await owner.commit(head,validateEntries(entries));
  };
  await write("first",true);await write("second");await write("third");
  const old=await member.head();
  const future=await entry("vault/Note.md","concurrent future");
  // The other writer stages a blob before GC but has not committed the head.
  await member.putBlob(future,textBytes("concurrent future"),old.salt);
  const before=await readdir(join(root,"shared"));
  await new Promise(r=>setTimeout(r,15));
  const result=await owner.garbageCollect(2);
  assert.equal(result.retained,2);assert(result.deleted>=3);
  const after=await readdir(join(root,"shared"));assert(after.length<before.length);
  const current=await owner.head();assert.notEqual(current.etag,old.etag);
  assert.equal(decodeText(await owner.getBlob(current.entries[0],current.salt)),"third");
  assert(current.history);const retained=await owner.history(current.history,current.salt);
  assert.equal(decodeText(await owner.getBlob(retained.entries[0],retained.salt)),"second");
  assert.equal(retained.history,undefined);
  await assert.rejects(member.commit(old,[future]),RemoteChanged);
  // A fresh job reuploads any collected staging object and commits safely.
  const fresh=await member.head();await member.putBlob(future,textBytes("concurrent future"),fresh.salt);await member.commit(fresh,[future]);
  const final=await owner.head();assert.equal(decodeText(await owner.getBlob(final.entries[0],final.salt)),"concurrent future");
  // Missing live objects must reject the plan before replacing the head.
  const auth="Basic "+Buffer.from("owner:fixture-owner").toString("base64");
  const invalid=await fetch(url+"gc",{method:"POST",headers:{Authorization:auth,"If-Match":final.etag!},
    body:JSON.stringify({version:1,head:Buffer.from(final.raw!).toString("base64"),keep:["b-"+"a".repeat(64)]})});
  assert([400,409].includes(invalid.status));
  assert.equal((await owner.head()).etag,final.etag);
});

test("remote GC keeps recent orphan objects during its grace period",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-gc-grace-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:dir,username:"owner",password:"fixture-owner",enableGc:true});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const repo=new WebDavRepository("http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/shared/",true,"owner",{password:"fixture-owner",passphrase:"synthetic garbage collection passphrase"},transport);
  const h=await repo.head();const a=await entry("vault/Note.md","first");await repo.putBlob(a,textBytes("first"),h.salt);await repo.commit(h,[a]);
  const h2=await repo.head(),b=await entry("vault/Note.md","second");await repo.putBlob(b,textBytes("second"),h2.salt);await repo.commit(h2,[b]);
  const result=await repo.garbageCollect(1);
  assert.equal(result.deleted,0);assert.equal(result.retained,1);assert.equal((await repo.head()).history,undefined);
  assert.equal(decodeText(await repo.getBlob(a,h.salt)),"first");
});

test("backend capabilities constrain saved schedules and collaboration",()=>{
  for(const backend of ["selfhost","webdav","s3","p2p","onedrive","gdrive"] as const){
    const cloud=backend==="onedrive"||backend==="gdrive";
    const config=readSyncConfig({syncBackend:backend,url:"https://example.invalid/vault/",autoSync:true,liveSync:true,collaborationMode:"sync"});
    assert.deepEqual(availableSyncSchedules(backend),cloud?["manual","scheduled"]:["manual","scheduled","live"]);
    assert.equal(config.liveSync,!cloud);
    assert.equal(config.autoSync,true);
    assert.equal(config.collaborationMode,backendCapabilities(backend).realtime?"sync":"off");
    assert.equal(readSyncConfig({...config,collaborationMode:"server"}).collaborationMode,"server");
  }
  assert.equal(readSyncConfig({autoSync:true,liveSync:true}).autoSync,false);
});

async function conflictFixture(t:import("node:test").TestContext){
  const dir=await mkdtemp(join(tmpdir(),"compressed-conflict-matrix-"));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true});});
  let n=0;return ()=>{
    const name="case-"+(++n),url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/"+name+"/";
    const creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
    const a=new MemorySource(),b=new MemorySource(),sa=new SnapshotRepository(new FileAdapter(dir),name+"/a"),sb=new SnapshotRepository(new FileAdapter(dir),name+"/b");
    return {a,b,sa,sb,A:new SyncEngine(a,sa),B:new SyncEngine(b,sb),ra:new WebDavRepository(url,true,"sync",creds,transport),rb:new WebDavRepository(url,true,"sync",creds,transport)};
  };
}
const choice=(c:Change,keep:Resolution["keep"],group?:Change[]):Resolution=>({path:c.path,local:c.local,remote:c.remote,keep,...(group?{group:group.map(({path,local,remote})=>({path,local,remote}))}:{})});
const unchanged=async(repo:WebDavRepository,before:Entry[])=>assert.deepEqual((await repo.head()).entries,before);
const moveMemory=(s:MemorySource,e:SyncEngine,from:string,to:string,body?:string)=>{
  s.files.set(to,s.files.get(from)!);s.files.delete(from);e.rename(from,to);if(body!==undefined)s.set(to,body);
};
const assertConflictBackups=async(repo:SnapshotRepository,local:string|undefined,remote:string|undefined,path:string)=>{
  const backups=await repo.list();
  for(const [side,expected] of [["local",local],["remote",remote]] as const){
    if(expected===undefined)continue;
    const snapshot=backups.find(x=>x.reason==="conflict-"+side&&x.entries.some(e=>e.path===path));
    assert(snapshot,"missing conflict "+side+" backup");await repo.verify(snapshot);
    assert.equal(decodeText(await repo.get(snapshot.entries.find(e=>e.path===path)!)),expected);
  }
};

test("conflict matrix: divergent create, text, binary, delete/edit, and config choices retain both versions",async t=>{
  const create=await conflictFixture(t);
  const cases=[
    {name:"new file same path",path:"vault/New.md",base:undefined,local:"Local new",remote:"Remote new"},
    {name:"overlapping text",path:"vault/Note.md",base:"Base",local:"Local",remote:"Remote"},
    {name:"binary",path:"vault/Attachment.bin",base:"Base",local:"Local bytes",remote:"Remote bytes"},
    {name:"local delete / remote edit",path:"vault/Note.md",base:"Base",local:undefined,remote:"Remote edit"},
    {name:"remote delete / local edit",path:"vault/Note.md",base:"Base",local:"Local edit",remote:undefined},
    {name:"configuration",path:"config/app.json",base:'{"theme":0}',local:'{"theme":1}',remote:'{"theme":2}'},
  ];
  for(const x of cases)for(const keep of ["local","remote"] as const)await t.test(x.name+" / "+keep,async()=>{
    const {a,b,A,B,ra,rb,sb}=create(),configScope={config:x.path.startsWith("config/"),plugins:false};
    if(x.base!==undefined)a.set(x.path,x.base);
    await A.sync(ra,configScope);await B.sync(rb,configScope);
    if(x.remote===undefined)a.files.delete(x.path);else a.set(x.path,x.remote);
    if(x.local===undefined)b.files.delete(x.path);else b.set(x.path,x.local);
    A.mark(x.path);B.mark(x.path);await A.sync(ra,configScope);
    const head=(await ra.head()).entries,report=await B.sync(rb,configScope);
    const c=report.conflicts.find(c=>c.path===x.path);assert(c,JSON.stringify(report));
    assert.equal(b.text(x.path),x.local);await unchanged(ra,head);
    const result=await B.sync(rb,configScope,choice(c,keep));assert.deepEqual(result.conflicts,[]);assert.deepEqual(result.errors,[]);
    assert.equal(b.text(x.path),x[keep]);await A.sync(ra,configScope);assert.equal(a.text(x.path),x[keep]);
    await assertConflictBackups(sb,x.local,x.remote,x.path);
  });
});

test("conflict matrix: grouped rename/edit, rename/delete and divergent moves resolve atomically on the remote manifest",async t=>{
  const create=await conflictFixture(t);
  for(const variant of ["rename/edit","rename/delete","divergent"] as const)for(const keep of ["local","remote"] as const)await t.test(variant+" / "+keep,async()=>{
    const {a,b,A,B,ra,rb,sb}=create(),old="vault/Old.md",remote="vault/Remote.md",local="vault/Local.md";
    a.set(old,"ancestor");a.files.get(old)!.id="stable-note";await A.sync(ra,scope);await B.sync(rb,scope);
    moveMemory(a,A,old,remote,"remote version");
    if(variant==="rename/edit"){b.set(old,"local version");B.mark(old);}
    else if(variant==="rename/delete"){b.files.delete(old);B.mark(old);}
    else moveMemory(b,B,old,local,"local version");
    await A.sync(ra,scope);
    const head=(await ra.head()).entries,r=await B.sync(rb,scope);
    const group=r.conflicts.filter(c=>c.group);assert(group.length>=2,JSON.stringify(r));assert.equal(new Set(group.map(c=>c.group)).size,1);
    assert.deepEqual(r.errors,[]);await unchanged(ra,head);
    await assert.rejects(B.sync(rb,scope,choice(group[0]!,keep)),/Conflict group changed/);
    const result=await B.sync(rb,scope,choice(group[0]!,keep,group));assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(result.followup,true);
    await B.sync(rb,scope);await A.sync(ra,scope);await B.sync(rb,scope);
    const path=keep==="remote"?remote:variant==="rename/edit"?old:variant==="divergent"?local:undefined;
    const live=(await ra.head()).entries.filter(e=>e.id==="stable-note");assert.deepEqual(live.map(e=>e.path),path?[path]:[]);
    assert.deepEqual([...b.files.keys()].sort(),path?[path]:[]);
    if(path)assert.equal(b.text(path),keep==="remote"?"remote version":"local version");
    await assertConflictBackups(sb,variant==="rename/delete"?undefined:"local version",undefined,variant==="divergent"?local:old);
    await assertConflictBackups(sb,undefined,"remote version",remote);
  });
});

test("conflict matrix: case, Unicode, file/folder and duplicate identity are actionable path groups",async t=>{
  const create=await conflictFixture(t);
  for(const x of [
    {name:"case",local:"vault/Report.txt",remote:"vault/report.txt"},
    {name:"unicode",local:"vault/caf\u00e9.txt",remote:"vault/cafe\u0301.txt"},
    {name:"folder to file",local:"vault/Report/a.txt",remote:"vault/Report"},
    {name:"file to folder",local:"vault/Report",remote:"vault/Report/a.txt"},
    {name:"duplicate identity",local:"vault/A.md",remote:"vault/B.md",id:"same"},
  ])for(const keep of ["local","remote"] as const)await t.test(x.name+" / "+keep,async()=>{
    const {a,b,A,B,ra,rb,sb}=create();a.set(x.remote,"remote");b.set(x.local,"local");
    if(x.id){a.files.get(x.remote)!.id=x.id;b.files.get(x.local)!.id=x.id;}
    await A.sync(ra,scope);
    const head=(await ra.head()).entries,r=await B.sync(rb,scope);
    const group=r.conflicts.filter(c=>c.group);assert.equal(group.length,2,JSON.stringify(r));assert.deepEqual(r.errors,[]);await unchanged(ra,head);
    const result=await B.sync(rb,scope,choice(group[0]!,keep,group));assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(result.followup,true);
    await B.sync(rb,scope);await A.sync(ra,scope);
    assert.deepEqual([...b.files.keys()],[x[keep]]);assert.deepEqual((await ra.head()).entries.map(e=>e.path),[x[keep]]);
    await assertConflictBackups(sb,"local",undefined,x.local);await assertConflictBackups(sb,undefined,"remote",x.remote);
  });
});

test("stale conflict groups, protected paths, open tabs and interrupted application never overwrite unselected data",async t=>{
  const create=await conflictFixture(t),{a,b,A,B,ra,rb,sb}=create(),old="vault/Old.md",next="vault/New.md";
  a.set(old,"ancestor");a.files.get(old)!.id="stable";await A.sync(ra,scope);await B.sync(rb,scope);
  b.set(old,"local edit");B.mark(old);moveMemory(a,A,old,next,"remote edit");await A.sync(ra,scope);
  let r=await B.sync(rb,scope),group=r.conflicts.filter(c=>c.group);assert.equal(group.length,2);
  const head=(await ra.head()).entries;b.open.add(old);
  r=await B.sync(rb,scope,choice(group[0]!,"remote",group));assert(r.deferred.length);assert.equal(b.text(old),"local edit");await unchanged(ra,head);
  b.open.clear();
  await assert.rejects(B.sync(rb,scope,choice(group[0]!,"local",group),false,false,true,()=>false,path=>path===old),/Conflict changed|collaboration/);
  b.set(old,"newer local edit");B.mark(old);
  await assert.rejects(B.sync(rb,scope,choice(group[0]!,"remote",group)),/Conflict changed|Conflict group changed/);
  await unchanged(ra,head);assert.equal(b.text(old),"newer local edit");
  r=await B.sync(rb,scope);group=r.conflicts.filter(c=>c.group);
  const original=b.move.bind(b);b.move=async()=>false;
  const interrupted=await B.sync(rb,scope,choice(group[0]!,"remote",group));assert(interrupted.deferred.length);assert.equal(b.text(old),"newer local edit");await unchanged(ra,head);
  b.move=original;r=await B.sync(rb,scope);group=r.conflicts.filter(c=>c.group);
  assert.deepEqual((await B.sync(rb,scope,choice(group[0]!,"remote",group))).errors,[]);
  assert.equal(b.text(next),"remote edit");assert.equal(b.text(old),undefined);
  await assertConflictBackups(sb,"newer local edit",undefined,old);
});

test("required index and plugin metadata deletion or corruption can restore a valid side or common ancestor",async t=>{
  const create=await conflictFixture(t);
  const profile="profiles/example/metadata.json",settings="profiles/example/settings.json",profileScope={config:false,plugins:false,profiles:["example"],profileData:true};
  const index=JSON.stringify(emptyIndex()),validProfile=JSON.stringify({version:1,id:"example",pluginVersion:"1.0.0",enabled:true});
  for(const x of [{path:INDEX_KEY,valid:index,scope},{path:profile,valid:validProfile,scope:profileScope}]){
    for(const variant of ["local missing","remote missing","both missing","local invalid","remote invalid","both invalid"] as const)await t.test(x.path+" / "+variant,async()=>{
      const {a,b,A,B,ra,rb}=create();a.set(x.path,x.valid);await A.sync(ra,x.scope);await B.sync(rb,x.scope);
      const local=variant.startsWith("local")||variant.startsWith("both"),remote=variant.startsWith("remote")||variant.startsWith("both"),bad=variant.endsWith("invalid");
      if(local){if(bad)b.set(x.path,"broken local metadata");else b.files.delete(x.path);B.mark(x.path);}
      // Simulate another client or administrator damaging required remote metadata.
      if(remote){const head=await ra.head(),entries=head.entries.filter(e=>e.path!==x.path);if(bad){const value="broken remote metadata",e=await entry(x.path,value);await ra.putBlob(e,textBytes(value),head.salt);entries.push(e);}await ra.commit(head,entries);}
      const report=await B.sync(rb,x.scope),c=report.conflicts.find(c=>c.path===x.path);assert(c,JSON.stringify(report));
      if(local&&!remote)await assert.rejects(B.sync(rb,x.scope,choice(c,"local")),/valid metadata/);
      if(remote&&!local)await assert.rejects(B.sync(rb,x.scope,choice(c,"remote")),/valid metadata/);
      const keep=local&&remote?"base":local?"remote":"local";
      const r=await B.sync(rb,x.scope,choice(c,keep));assert.deepEqual(r.errors,[],JSON.stringify(r));assert.equal(b.text(x.path),x.valid);
      const head=await ra.head(),e=head.entries.find(e=>e.path===x.path);assert(e);assert.equal(decodeText(await ra.getBlob(e,head.salt)),x.valid);
    });
  }
  await t.test("metadata conflict fences settings deletion",async()=>{
    const {a,b,A,B,ra,rb}=create();a.set(profile,validProfile);a.set(settings,'{"value":1}');await A.sync(ra,profileScope);await B.sync(rb,profileScope);
    b.files.delete(profile);b.files.delete(settings);B.mark(profile);B.mark(settings);
    const report=await B.sync(rb,profileScope);assert(report.conflicts.some(c=>c.path===profile));assert(report.deferredDetails?.some(d=>d.path===settings&&d.reason==="profile"));assert((await ra.head()).entries.some(e=>e.path===settings));
  });
});

test("identity collision at the same path is never considered equal just because bytes match",async()=>{
  const x={...await entry("vault/Same.md","same bytes"),id:"A"},y={...x,id:"B"};
  const actions=reconcile([x],[y],[]);assert.equal(actions[0]?.action,"conflict");
  assert.equal(groupStructuralConflicts(actions,[x],[y]).length,0);
});


test("divergent path resolution aligns the workspace index without replacing unrelated metadata",async t=>{
  const create=await conflictFixture(t);
  for(const keep of ["local","remote"] as const)await t.test(keep,async()=>{
    const {a,b,A,B,ra,rb,sb}=create(),old="vault/Old.md",local="vault/Local.md",remote="vault/Remote.md",id="stable-note";
    const index=(path:string,title:string,names:string[]=[])=>JSON.stringify({...emptyIndex(),resources:[{id,path:path.slice(6),title,names,updated:1}]});
    a.set(old,"ancestor");a.files.get(old)!.id=id;a.set(INDEX_KEY,index(old,"Original"));
    await A.sync(ra,scope);await B.sync(rb,scope);
    moveMemory(a,A,old,remote,"remote version");a.set(INDEX_KEY,index(remote,"Remote title"));A.mark(INDEX_KEY);
    moveMemory(b,B,old,local,"local version");b.set(INDEX_KEY,index(local,"Original",["local alias"]));B.mark(INDEX_KEY);
    await A.sync(ra,scope);
    const r=await B.sync(rb,scope),group=r.conflicts.filter(c=>c.group);
    assert(group.length>=2,JSON.stringify(r));
    const resolved=await B.sync(rb,scope,choice(group[0]!,keep,group));assert.deepEqual(resolved.errors,[],JSON.stringify(resolved));
    const selected=keep==="local"?local:remote,head=await ra.head(),record=readIndex(decodeText(await ra.getBlob(head.entries.find(e=>e.path===INDEX_KEY)!,head.salt))).resources[0];
    assert.equal(record.path,selected.slice(6));assert.equal(record.title,"Remote title");
    const localRecord=readIndex(b.text(INDEX_KEY)!).resources[0];assert.equal(localRecord.path,selected.slice(6));assert.deepEqual(localRecord.names,["local alias"]);
    assert.equal(b.text(selected),keep==="local"?"local version":"remote version");
    const follow=await B.sync(rb,scope);assert.deepEqual(follow.errors,[],JSON.stringify(follow));
    await assertConflictBackups(sb,index(local,"Original",["local alias"]),index(remote,"Remote title"),INDEX_KEY);
  });
});


test("invalid UTF-8 index does not trap an independent rename conflict",async t=>{
  const create=await conflictFixture(t);
  for(const damaged of ["local","remote"] as const)await t.test(damaged,async()=>{
    const {a,b,A,B,ra,rb}=create(),old="vault/Old.md",local="vault/Local.md",remote="vault/Remote.md",id="stable";
    const index=JSON.stringify(emptyIndex()),invalid=new Uint8Array([255,254,253]).buffer;
    a.set(old,"ancestor");a.files.get(old)!.id=id;a.set(INDEX_KEY,index);
    await A.sync(ra,scope);await B.sync(rb,scope);
    moveMemory(a,A,old,remote,"remote version");moveMemory(b,B,old,local,"local version");await A.sync(ra,scope);
    if(damaged==="remote"){
      const head=await ra.head(),e={path:INDEX_KEY,hash:await sha256(invalid),size:invalid.byteLength};
      await ra.putBlob(e,invalid,head.salt);await ra.commit(head,[...head.entries.filter(e=>e.path!==INDEX_KEY),e]);
    }else{
      b.files.get(INDEX_KEY)!.bytes=invalid;b.files.get(INDEX_KEY)!.size=invalid.byteLength;B.mark(INDEX_KEY);
    }
    const r=await B.sync(rb,scope),group=r.conflicts.filter(c=>c.group);assert(group.length>=2,JSON.stringify(r));
    const keep=damaged==="remote"?"local":"remote";
    const resolved=await B.sync(rb,scope,choice(group[0]!,keep,group));assert.deepEqual(resolved.errors,[],JSON.stringify(resolved));
    const follow=await B.sync(rb,scope),c=follow.conflicts.find(c=>c.path===INDEX_KEY);assert(c,JSON.stringify(follow));
    const result=await B.sync(rb,scope,choice(c,keep));assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(b.text(INDEX_KEY),index);
  });
});

test("clean index pull sets followup false while merged index pull sets followup true",async t=>{
  const create=await conflictFixture(t);
  const {a,b,A,B,ra,rb}=create();
  const baseIdx=JSON.stringify(emptyIndex());
  const makeIdx=(collections:{id:string;title:string}[])=>JSON.stringify({
    version:1,resources:[],scopes:[],
    collections:collections.map(c=>({id:c.id,title:c.title,kind:"folder",members:[],membership:{},query:{text:"",kind:"all",tag:"",property:"",value:""},view:defaultView(),related:[],archived:false,updated:1})),
  });
  a.set(INDEX_KEY,baseIdx);
  await A.sync(ra,scope);await B.sync(rb,scope);
  // 1. Clean pull of INDEX_KEY -> followup must be false.
  const remoteOnly=makeIdx([{id:"c-remote",title:"Remote"}]);
  a.set(INDEX_KEY,remoteOnly);A.mark(INDEX_KEY);
  await A.sync(ra,scope);
  const cleanPull=await B.sync(rb,scope);
  assert.deepEqual(cleanPull.errors,[]);
  assert.equal(cleanPull.pulled,1);
  assert.equal(cleanPull.followup,false);
  // 2. Concurrent conflicting merge of INDEX_KEY -> followup must be true.
  const bApply=b.apply.bind(b);
  b.apply=async(m:Mutation)=>{
    if(m.path===INDEX_KEY&&m.mergeIndex&&m.indexBase&&m.data){
      const cur=b.files.get(INDEX_KEY);if(!cur)return false;
      const merged=mergeWorkspaceIndex(decodeText(m.indexBase),decodeText(cur.bytes),decodeText(m.data));
      if(merged.text===undefined)return false;
      const bytes=textBytes(merged.text);
      b.files.set(INDEX_KEY,{bytes,mtime:++b.clock,size:bytes.byteLength});
      return true;
    }
    return bApply(m);
  };
  a.set(INDEX_KEY,makeIdx([{id:"c-remote",title:"Remote"},{id:"c-a",title:"From A"}]));A.mark(INDEX_KEY);
  b.set(INDEX_KEY,makeIdx([{id:"c-remote",title:"Remote"},{id:"c-b",title:"From B"}]));B.mark(INDEX_KEY);
  await A.sync(ra,scope);
  const mergedPull=await B.sync(rb,scope);
  assert.deepEqual(mergedPull.errors,[]);
  assert.equal(mergedPull.pulled,1);
  assert.equal(mergedPull.followup,true);
});

test("protectNote uses flushFile and runs concurrently with non-exclusive sync, while save rejects corrupt read-back",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cw-protect-race-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const port=(server.address() as {port:number}).port,url="http://127.0.0.1:"+port+"/vault/demo/";
  const creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const src=new MemorySource();let fullFlushes=0,fileFlushes=0;
  src.flush=async()=>{fullFlushes++;};
  src.flushFile=async(path:string)=>{fileFlushes++;assert.equal(path,"vault/live.md");};
  src.set("vault/live.md","hello");
  const adapter=new FileAdapter(dir);
  const repo=new SnapshotRepository(adapter,"store");
  const engine=new SyncEngine(src,repo);
  let releaseSync!:()=>void,syncStarted!:()=>void;
  const started=new Promise<void>(r=>{syncStarted=r;});
  const gate=new Promise<void>(r=>{releaseSync=r;});
  const gatedTransport:Transport=async r=>{
    if(r.url.includes("probe-")){syncStarted();await gate;}
    return transport(r);
  };
  const remote=new WebDavRepository(url,true,"sync",creds,gatedTransport);
  const syncTask=engine.sync(remote,scope);
  await started;
  const flushesBefore=fullFlushes;
  await engine.protectNote("vault/live.md");
  assert.equal(fileFlushes,1);
  assert.equal(fullFlushes,flushesBefore);
  releaseSync();
  assert.equal((await syncTask).pushed,1);
  // Concurrent identical blob put must succeed cleanly.
  const payload=textBytes("concurrent-blob"),hash=await sha256(payload);
  await Promise.all([repo.put(hash,payload),repo.put(hash,payload)]);
  // Save must reject corrupted read-back.
  const corruptAdapter=new FileAdapter(dir);
  corruptAdapter.read=async()=>"{\"corrupt\":true}";
  const corruptRepo=new SnapshotRepository(corruptAdapter,"corrupt-store");
  await assert.rejects(corruptRepo.save({version:1,generation:0,cache:[],baselines:[],lastBackup:0,lastSync:0}),/Checkpoint write verification failed/);
});
test("planSyncSave avoids remote validation and initial sync when disabling sync or editing unrelated fields",()=>{
  const base={...syncDefaults,syncBackend:"selfhost" as const,url:"https://sync.example/vault/a/",username:"alice",autoSync:true,liveSync:true,initialSyncMode:"join" as const};
  // Disabling sync while collaborationMode was "sync" (coerced to "off") needs zero remote jobs.
  const disableFromSync=planSyncSave({
    previous:{...base,collaborationMode:"sync"},
    next:{...base,url:"",autoSync:false,liveSync:false,collaborationMode:"off"},
    section:"sync",
    initialSyncPending:true,
  });
  assert.deepEqual(disableFromSync,{syncConnectionChanged:false,testSync:false,testBackup:false,testCollaboration:false,runInitialSync:false,needsRemoteJob:false});
  // Disabling sync while independent server collaboration is active must NOT test collaboration.
  const disableWithServerCollab=planSyncSave({
    previous:{...base,collaborationMode:"server",collaborationUrl:"https://collab.example/vault/r/",collaborationUsername:"alice"},
    next:{...base,url:"",autoSync:false,liveSync:false,collaborationMode:"server",collaborationUrl:"https://collab.example/vault/r/",collaborationUsername:"alice"},
    section:"sync",
    initialSyncPending:true,
  });
  assert.equal(disableWithServerCollab.testCollaboration,false);
  assert.equal(disableWithServerCollab.testSync,false);
  assert.equal(disableWithServerCollab.needsRemoteJob,false);
  // Disabling sync with a backup configured must NOT test backup.
  const disableWithBackup=planSyncSave({
    previous:{...base,backupUrl:"https://backup.example/dav/",backupUsername:"bak"},
    next:{...base,url:"",autoSync:false,liveSync:false,backupUrl:"https://backup.example/dav/",backupUsername:"bak"},
    section:"sync",
    initialSyncPending:true,
  });
  assert.equal(disableWithBackup.testBackup,false);
  assert.equal(disableWithBackup.needsRemoteJob,false);
  // Toggling allowHttp on the sync page must NOT validate backup; on backup page must NOT validate sync/collab.
  const syncAllowHttp=planSyncSave({
    previous:{...base,backupUrl:"https://backup.example/dav/",backupUsername:"bak"},
    next:{...base,allowHttp:true,backupUrl:"https://backup.example/dav/",backupUsername:"bak"},
    section:"sync",
  });
  assert.equal(syncAllowHttp.testSync,true);
  assert.equal(syncAllowHttp.testBackup,false);
  const backupAllowHttp=planSyncSave({
    previous:{...base,backupUrl:"https://backup.example/dav/",backupUsername:"bak",collaborationMode:"server",collaborationUrl:"https://collab.example/vault/r/"},
    next:{...base,allowHttp:true,backupUrl:"https://backup.example/dav/",backupUsername:"bak",collaborationMode:"server",collaborationUrl:"https://collab.example/vault/r/"},
    section:"backup",
  });
  assert.equal(backupAllowHttp.testBackup,true);
  assert.equal(backupAllowHttp.testSync,false);
  assert.equal(backupAllowHttp.testCollaboration,false);
  // Switching to manual sync while initialSyncPending must NOT run initial sync.
  const switchManual=planSyncSave({
    previous:base,
    next:{...base,autoSync:false,liveSync:false},
    section:"sync",
    initialSyncPending:true,
  });
  assert.equal(switchManual.syncConnectionChanged,false);
  assert.equal(switchManual.runInitialSync,false);
  assert.equal(switchManual.needsRemoteJob,false);
  // Onboarding create/join with changed URL runs testSync and initial sync when initialSyncPending is omitted or true.
  const onboardOmitted=planSyncSave({
    previous:{...syncDefaults,syncBackend:"selfhost"},
    next:{...base,autoSync:false,liveSync:false},
    section:"sync",
    password:"secret",
  });
  assert.equal(onboardOmitted.syncConnectionChanged,true);
  assert.equal(onboardOmitted.testSync,true);
  assert.equal(onboardOmitted.runInitialSync,true);
  assert.equal(onboardOmitted.needsRemoteJob,true);
  const onboardDone=planSyncSave({
    previous:{...syncDefaults,syncBackend:"selfhost"},
    next:{...base,autoSync:false,liveSync:false},
    section:"sync",
    password:"secret",
    initialSyncPending:false,
  });
  assert.equal(onboardDone.runInitialSync,false);
  // Changing collaboration server URL tests collaboration only.
  const changeCollab=planSyncSave({
    previous:{...base,collaborationMode:"server",collaborationUrl:"https://old.example/vault/r/"},
    next:{...base,collaborationMode:"server",collaborationUrl:"https://new.example/vault/r/"},
    section:"sync",
  });
  assert.equal(changeCollab.testSync,false);
  assert.equal(changeCollab.testCollaboration,true);
  assert.equal(changeCollab.needsRemoteJob,true);
});

test("protectNote succeeds when job cancellation throws but fails when disposed",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cw-protect-cancel-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const src=new MemorySource();
  src.set("vault/note.md","hello world");
  let jobCancelled=true,disposed=false;
  const check=()=>{if(disposed||jobCancelled)throw Error("Job cancelled");};
  const checkDisposed=()=>{if(disposed)throw Error("Job cancelled");};
  const engine=new SyncEngine(src,new SnapshotRepository(new FileAdapter(dir),"store"),()=>{},check,undefined,checkDisposed);
  await engine.protectNote("vault/note.md");
  // Ordinary read without ignoreCancel still honors job cancellation.
  await assert.rejects(src.read("vault/note.md").then(()=>{check();}),/Job cancelled/);
  disposed=true;
  await assert.rejects(engine.protectNote("vault/note.md"),/Job cancelled/);
});


test("recreating a path before the rename is scanned gives the new file its own identity",async t=>{
  const {a,A,ra,b,B,rb}=(await conflictFixture(t))(),old="vault/Untitled.md",next="vault/Named.md";
  a.set(old,"");const first=(await A.backup(scope)).entries[0]!;
  await A.sync(ra,scope);await B.sync(rb,scope);
  moveMemory(a,A,old,next);a.set(old,"");A.mark(old);
  const entries=(await A.backup(scope)).entries;
  assert.equal(entries.find(e=>e.path===next)?.id,first.id);
  assert.notEqual(entries.find(e=>e.path===old)?.id,first.id);
  assert.equal((await A.sync(ra,scope)).pushed,2);
  assert.equal((await B.sync(rb,scope)).pulled,2);
  assert.equal(b.text(old),"");assert.equal(b.text(next),"");
  assert.equal((await B.sync(rb,scope)).conflicts.length,0);
});

test("protected replacement verifies both versions, snapshots both sides and isolates the chosen file",async t=>{
  const fixture=await conflictFixture(t);
  for(const keep of ["local","remote"] as const)await t.test(keep,async()=>{
    const {a,b,A,B,ra,rb,sb}=fixture(),path="vault/recover.md";
    a.set(path,"base");await A.sync(ra,scope);await B.sync(rb,scope);
    b.set(path,"local");B.mark(path);
    const report=async()=> (await B.sync(rb,scope,undefined,false,false,true,()=>false,k=>k===path)).deferredDetails![0]!.choice!;
    const stale=await report();
    a.set(path,"remote");A.mark(path);await A.sync(ra,scope);
    await assert.rejects(B.replaceProtected(rb,stale,keep,true),/Remote note changed/);
    const choice=await report();
    b.set(path,"newer");await assert.rejects(B.replaceProtected(rb,choice,keep,true),/Local note changed/);
    b.set(path,"local");b.set("vault/pending.md","unrelated");
    const head=await rb.head();
    await B.replaceProtected(rb,choice,keep,true);
    await assertConflictBackups(sb,"local","remote",path);
    const after=await rb.head();
    assert.equal(after.entries.length,1);assert.equal(b.text(path),keep);
    if(keep==="remote")assert.equal(head.etag,after.etag);
    else{
      const room=after.entries[0]!.room;assert(room);
      assert.equal(B.publishedEntry(rb.url,path)?.room,room);
      b.set(path,"edited again");B.mark(path);await B.sync(rb,scope);
      assert.equal((await rb.head()).entries.find(e=>e.path===path)?.room,room);
      assert.equal((await A.sync(ra,scope)).conflicts.length,0);
      assert.equal(A.publishedEntry(ra.url,path)?.room,room);
    }
  });
});
