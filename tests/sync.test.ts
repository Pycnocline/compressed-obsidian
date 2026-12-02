import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,stat,readFile,writeFile,readdir,rename,rm,access,unlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {SyncEngine,type Source,type Scope,type Mutation} from "../src/sync-engine.ts";
import {SnapshotRepository,type LocalStorageAdapter} from "../src/sync-storage.ts";
import {WebDavRepository,RemoteChanged,type Transport} from "../src/sync-remote.ts";
import {validateEntries,planMoves,reconcile,readSyncConfig,sha256,textBytes,decodeText,INDEX_KEY,type Entry} from "../src/sync-model.ts";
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
  reads=0;scans=0;writes=0;clock=0;open=new Set<string>();
  set(path:string,value:string,sameTime=false){
    const bytes=textBytes(value),previous=this.files.get(path);
    this.files.set(path,{bytes,mtime:sameTime&&previous?previous.mtime:++this.clock,size:bytes.byteLength,id:previous?.id});
  }
  text(path:string){const item=this.files.get(path);return item?decodeText(item.bytes):undefined;}
  async flush(){}
  async list(scope:Scope){this.scans++;return [...this.files].filter(([path])=>path.startsWith("vault/")||scope.config&&path.startsWith("config/")).map(([path,s])=>({path,mtime:s.mtime,size:s.size,id:s.id}));}
  async read(path:string){this.reads++;const f=this.files.get(path);if(!f)throw Error("missing");return {...f,bytes:f.bytes.slice(0)};}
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
  const c=r.conflicts[0];r=await B.sync(rb,scope,{path:c.path,local:c.local,remote:c.remote,keep:"remote"});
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
test("workspace index deletion is a conflict, never automatically published or applied",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"compressed-sync-index-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
  const source=new MemorySource(),repo=new WebDavRepository(url,true,"sync",creds,transport),engine=new SyncEngine(source,new SnapshotRepository(new FileAdapter(dir),"state"));
  source.set(INDEX_KEY,'{"version":1,"resources":[],"collections":[],"scopes":[]}');await engine.sync(repo,scope);
  source.files.delete(INDEX_KEY);engine.mark(INDEX_KEY);const r=await engine.sync(repo,scope);
  assert.equal(r.conflicts.length,1);assert.equal((await repo.head()).entries.length,1);
});

test("coupled renames never create a second version and block divergent moves",async()=>{
  const old={...await entry("vault/old.md","before"),id:"stable-id"},next={...await entry("vault/new.md","after"),id:old.id};
  let changes=reconcile([old],[next],[old]);let moves=planMoves(changes);
  assert.equal(moves.length,1);assert.equal(moves[0].direction,"pull");
  changes=reconcile([{...old,hash:next.hash}],[next],[old]);assert.equal(planMoves(changes).length,0);
  assert(changes.every(c=>c.action==="conflict"&&c.related));
  changes=reconcile([{...next,path:"vault/other.md"}],[next],[old]);assert.equal(planMoves(changes).length,0);
  assert.equal(changes.filter(c=>c.related).length,2);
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
  remote.resources[0].path="another.md";
  assert.match(mergeWorkspaceIndex(stringify(base),stringify(local),stringify(remote)).conflict!,/resources.stable.path/);
  remote.resources[0].path="old.md";remote.resources[0].deleted=true;
  assert.match(mergeWorkspaceIndex(stringify(base),stringify(local),stringify(remote)).conflict!,/deleted/);
});
