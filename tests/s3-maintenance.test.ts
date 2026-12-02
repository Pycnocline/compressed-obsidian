import test from "node:test";
import assert from "node:assert/strict";
import {s3Maintenance} from "../src/sync-s3.ts";
import {WebDavRepository,RemoteChanged,type HttpRequest,type HttpResponse} from "../src/sync-remote.ts";
import {textBytes,decodeText,sha256} from "../src/sync-model.ts";
const raw=(status:number,data=new ArrayBuffer(0),headers:Record<string,string>={}):HttpResponse=>({status,headers,arrayBuffer:data});
const h=(req:HttpRequest,name:string)=>Object.entries(req.headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1];
type Obj={bytes:ArrayBuffer;tag:string;modified:number};
class S3Fixture{
  objects=new Map<string,Obj>();serial=0;listCalls=0;failUnlock=false;failDelete=false;missing?:string;onLock?:()=>Promise<void>;
  prefix="repo/";
  base="https://s3.example.test/bucket/"+this.prefix;
  add(key:string,bytes:ArrayBuffer,modified=Date.now()){const item={bytes:bytes.slice(0),tag:'"s'+ ++this.serial+'"',modified};this.objects.set(key,item);return item;}
  request=async(req:HttpRequest):Promise<HttpResponse>=>{
    const u=new URL(req.url);assert.equal(u.hostname,"s3.example.test");
    if(u.searchParams.get("list-type")==="2"){
      assert.equal(u.pathname,"/bucket/");assert.equal(u.searchParams.get("prefix"),this.prefix);this.listCalls++;
      const keys=[...this.objects.keys()].filter(k=>k.startsWith(this.prefix)&&k!==this.missing).sort();
      const start=Number(u.searchParams.get("continuation-token")??0),page=keys.slice(start,start+3);
      const xml="<ListBucketResult><IsTruncated>"+String(start+page.length<keys.length)+"</IsTruncated>"+
        (start+page.length<keys.length?"<NextContinuationToken>"+(start+page.length)+"</NextContinuationToken>":"")+
        page.map(k=>{const item=this.objects.get(k)!;return "<Contents><Key>"+k+"</Key><LastModified>"+new Date(item.modified).toISOString()+"</LastModified><Size>"+item.bytes.byteLength+"</Size></Contents>";}).join("")+"</ListBucketResult>";
      return raw(200,textBytes(xml));
    }
    assert(u.pathname.startsWith("/bucket/"));const name=u.pathname.slice("/bucket/".length);
    const item=this.objects.get(name);
    if(req.method==="GET"||req.method==="HEAD"){
      if(!item)return raw(404);
      if(h(req,"if-none-match")===item.tag)return raw(304,new ArrayBuffer(0),{ETag:item.tag});
      return raw(200,req.method==="GET"?item.bytes.slice(0):new ArrayBuffer(0),{ETag:item.tag,"Content-Length":String(item.bytes.byteLength)});
    }
    if(req.method==="DELETE"){
      if(this.failDelete&&!name.includes("probe-"))return raw(500);
      this.objects.delete(name);return raw(204);
    }
    assert.equal(req.method,"PUT");
    if(h(req,"if-none-match")==="*"&&item||h(req,"if-match")&&h(req,"if-match")!==item?.tag)return raw(412);
    let incoming:any,current:any;try{incoming=JSON.parse(decodeText(req.body!));}catch{}try{current=item&&JSON.parse(decodeText(item.bytes));}catch{}
    if(name===this.prefix+"head.json"&&current?.gcLock===1&&!incoming?.gcLock&&this.failUnlock)return raw(500);
    const next=this.add(name,req.body!);
    if(incoming?.gcLock===1&&this.onLock)await this.onLock();
    return raw(200,new ArrayBuffer(0),{ETag:next.tag});
  };
}
const phrase="fixture S3 maintenance passphrase";
test("S3 paginated prefix-only garbage collection fences stale writers and preserves retained content",async()=>{
  const f=new S3Fixture(),transport=s3Maintenance(f.request,f.base,"path");
  const make=()=>new WebDavRepository(f.base,false,"",{password:"",passphrase:phrase},transport);
  const a=make(),b=make();await a.check();await b.check();
  const initial=await a.head();const one=textBytes("first"),e={path:"vault/a.md",hash:await sha256(one),size:one.byteLength};
  await a.putBlob(e,one,initial.salt);await a.commit(initial,[e]);const old=await b.head();
  const two=textBytes("second"),next={...e,hash:await sha256(two),size:two.byteLength};
  await a.putBlob(next,two,old.salt);await a.commit(await a.head(),[next]);
  const before=await b.head();
  const orphan=f.prefix+"b-"+"a".repeat(64),other="another/b-"+"a".repeat(64),unrelated=f.prefix+"document.txt";
  f.add(orphan,textBytes("obsolete"));f.add(other,textBytes("another repository"));f.add(unrelated,textBytes("unrelated"));
  for(const item of f.objects.values())item.modified=Date.now()-2*86400000;
  const recent=f.prefix+"b-"+"b".repeat(64);f.add(recent,textBytes("newly staged"));
  f.onLock=async()=>{await assert.rejects(b.commit(before,[next]),RemoteChanged);await assert.rejects(make().head(),/423/);};
  const collected=await a.garbageCollect(1);assert.equal(collected.retained,1);assert(collected.deleted>=2);assert(f.listCalls>4);
  assert(!f.objects.has(orphan));assert(f.objects.has(other));assert(f.objects.has(unrelated));assert(f.objects.has(recent));
  const after=await b.head();assert.equal(after.history,undefined);assert.equal(decodeText(await b.getBlob(next,after.salt)),"second");
  await assert.rejects(b.commit(before,[next]),RemoteChanged);
});
test("S3 interrupted maintenance leaves durable recoverable lock and verifies retained objects",async()=>{
  const f=new S3Fixture(),transport=s3Maintenance(f.request,f.base,"path"),make=()=>new WebDavRepository(f.base,false,"",{password:"",passphrase:phrase},transport);
  const a=make(),h0=await a.head(),data=textBytes("retain me"),e={path:"vault/a.md",hash:await sha256(data),size:data.byteLength};
  await a.putBlob(e,data,h0.salt);await a.commit(h0,[e]);
  f.failUnlock=true;await assert.rejects(a.garbageCollect(1),/lock interrupted/);
  const lock=JSON.parse(decodeText(f.objects.get(f.prefix+"head.json")!.bytes));assert.equal(lock.gcLock,1);
  const plan=JSON.parse(decodeText(f.objects.get(f.prefix+lock.plan)!.bytes));assert.equal(plan.version,1);
  await assert.rejects(make().head(),/423/);
  f.failUnlock=false;f.missing=f.prefix+plan.keep[0];
  await assert.rejects(transport({url:new URL("gc-recover",f.base).href,method:"POST",headers:{}}),/Retained S3 objects missing/);
  f.missing=undefined;
  assert.equal((await transport({url:new URL("gc-recover",f.base).href,method:"POST",headers:{}})).status,200);
  const b=make(),current=await b.head();assert.equal(decodeText(await b.getBlob(e,current.salt)),"retain me");
});
