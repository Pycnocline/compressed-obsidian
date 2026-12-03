import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readdir,utimes,readFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createSyncServer} from "../sync-server/server.mjs";
import {WebDavRepository,RemoteChanged,type Transport,type HttpResponse} from "../src/sync-remote.ts";
import {ReplicatedPeerTransport} from "../src/sync-peer-replica.ts";
import {sha256,textBytes,decodeText} from "../src/sync-model.ts";

test("replicated P2P uses a metadata-only coordinator, repairs on failover, and physically prunes aged ciphertext under a fence",async t=>{
  const root=await mkdtemp(join(tmpdir(),"compressed-replica-test-"));
  const server=createSyncServer({root,enableGc:true,accounts:[{username:"host",password:"fixture-host",vaults:["test"],gc:true},{username:"peer",password:"fixture-peer",vaults:["test"]}]});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});});
  const base="http://127.0.0.1:"+(server.address() as {port:number}).port+"/vault/test/",metaDir=join(root,"test",".peer-meta");
  const metadata=(admin=true):Transport=>async req=>{
    const r=await fetch(new URL("peer-meta/"+new URL(req.url).pathname.split("/").pop(),base),{method:req.method,headers:{...req.headers,Authorization:"Basic "+btoa(admin?"host:fixture-host":"peer:fixture-peer")},body:req.body});
    return {status:r.status,headers:Object.fromEntries(r.headers),arrayBuffer:await r.arrayBuffer()};
  };
  const request=(name:string,method="GET",headers:Record<string,string>={},body?:ArrayBuffer)=>({url:new URL(name,base).href,method,headers,body});
  const response=(status:number,headers:Record<string,string>={},arrayBuffer=new ArrayBuffer(0)):HttpResponse=>({status,headers,arrayBuffer});
  const replica=()=>{
    const objects=new Map<string,{data:ArrayBuffer;modified:number}>();
    const transport:Transport=async req=>{
      const name=new URL(req.url).pathname.split("/").pop()!,old=objects.get(name);
      if(name==="replica-list")return response(200,{},textBytes(JSON.stringify([...objects].map(([name,r])=>({name,size:r.data.byteLength,modified:r.modified})))));
      if(req.method==="PUT"){if(old)return response(412);objects.set(name,{data:req.body!.slice(0),modified:Date.now()});return response(201);}
      if(req.method==="DELETE"){
        const check=await metadata(false)(request("delete-check-"+name,"GET",req.headers));
        if(check.status!==204)return check;
        objects.delete(name);return response(204);
      }
      if(!old)return response(404);
      return response(200,{etag:'"'+await sha256(old.data)+'"',"content-length":String(old.data.byteLength)},req.method==="GET"?old.data.slice(0):new ArrayBuffer(0));
    };
    return {objects,transport};
  };
  const a=replica(),b=replica(),c=replica(),online=new Map([["a",a.transport],["b",b.transport]]);
  const transport=new ReplicatedPeerTransport(base,metadata(),async()=>new Map(online),true);
  const repo=new WebDavRepository(base,true,"",{password:"",passphrase:"test replica encryption phrase"},req=>transport.handle(req),"sync",()=>1024*1024,true);
  const first=textBytes("first"),second=textBytes("second"),entry={path:"vault/a.md",hash:await sha256(first),size:first.byteLength},next={...entry,hash:await sha256(second),size:second.byteLength};
  await repo.check();const initial=await repo.head();await repo.putBlob(entry,first,initial.salt);await repo.commit(initial,[entry]);
  assert.equal(a.objects.size,1);assert.equal(b.objects.size,1);
  const name=[...a.objects.keys()][0]!;
  assert.equal(await sha256(a.objects.get(name)!.data),await sha256(b.objects.get(name)!.data));
  assert((await readFile(join(metaDir,name))).byteLength<=256);
  assert.equal((await metadata(false)(request("gc-check"))).status,403);
  assert.equal((await metadata(false)(request(name,"DELETE"))).status,403);
  assert.equal((await metadata()(request("b-"+"a".repeat(64),"PUT",{"If-None-Match":"*"},new ArrayBuffer(512)))).status,413);
  const h1=await repo.head();
  online.delete("a");assert.equal(decodeText(await repo.getBlob(entry,h1.salt)),"first");
  // A new storage host counts itself immediately, but must wait for the
  // advertised surviving host when its local copy is absent.
  let pendingChecks=0;
  const delayed=new ReplicatedPeerTransport(base,metadata(),async(_minimum,waitPending)=>{
    if(waitPending){pendingChecks++;return new Map([["b",b.transport],["c",c.transport]]);}
    return new Map([["c",c.transport]]);
  },true);
  const joining=new WebDavRepository(base,true,"",{password:"",passphrase:"test replica encryption phrase"},req=>delayed.handle(req),"sync",()=>1024*1024,true);
  const joiningHead=await joining.head();
  assert.equal(decodeText(await joining.getBlob(entry,joiningHead.salt)),"first");
  assert.equal(pendingChecks,2);

  await assert.rejects(repo.putBlob(next,second,h1.salt),/two online storage devices/);
  online.set("c",c.transport);
  await repo.putBlob(next,second,h1.salt);await repo.commit(h1,[next]);
  assert(c.objects.has(name),"the new replica received the previous committed blob");
  online.delete("b");assert.equal(decodeText(await repo.getBlob(entry,h1.salt)),"first");
  const h2=await repo.head();assert.equal(decodeText(await repo.getBlob(next,h2.salt)),"second");
  online.set("b",b.transport);
  const oldDate=new Date(Date.now()-2*86400000);
  for(const n of await readdir(metaDir))if(/^[bh]-/.test(n))await utimes(join(metaDir,n),oldDate,oldDate);
  for(const peer of [a,b,c])for(const item of peer.objects.values())item.modified=oldDate.getTime();
  const gc=await repo.garbageCollect(1);assert.equal(gc.retained,1);assert(gc.deleted>0);
  assert(!b.objects.has(name)&&!c.objects.has(name));assert(a.objects.has(name),"offline storage is not touched");
  assert.equal(decodeText(await repo.getBlob(next,(await repo.head()).salt)),"second");
  assert.equal((await metadata()(request("delete-check-"+name,"GET",{"If-Match":h2.etag!}))).status,409);
  await assert.rejects(repo.commit(h2,[entry]),e=>e instanceof RemoteChanged||/No verified source/.test(String(e)));
});
