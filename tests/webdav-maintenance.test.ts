import test from "node:test";
import assert from "node:assert/strict";
import {webdavMaintenance,parseDavInventory} from "../src/sync-webdav.ts";
import {WebDavRepository,RemoteChanged,type HttpRequest,type HttpResponse} from "../src/sync-remote.ts";
import {sha256,textBytes,decodeText} from "../src/sync-model.ts";

const base="https://dav.example.test/a%20folder/";
const phrase="fixture WebDAV encryption phrase";
const xml=(body:string)=>'<d:multistatus xmlns:d="DAV:">'+body+'</d:multistatus>';
function row(href:string,collection=false,modified=new Date().toUTCString(),size=0){
  return '<d:response><d:href>'+href+'</d:href><d:propstat><d:prop><d:resourcetype>'+
    (collection?'<d:collection/>':'')+'</d:resourcetype><d:getlastmodified>'+modified+'</d:getlastmodified><d:getcontentlength>'+size+'</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
}
const empty=()=>new ArrayBuffer(0);
const response=(status:number,body=empty(),headers:Record<string,string>={}):HttpResponse=>({status,arrayBuffer:body,headers});
const h=(r:HttpRequest,name:string)=>Object.entries(r.headers).find(([key])=>key.toLowerCase()===name)?.[1];
class Dav{
  objects=new Map<string,{data:ArrayBuffer;etag:string;modified:number}>();n=0;failUnlock=false;omitTag=false;onLock?:()=>Promise<void>;listingOverride="";
  put(name:string,data:ArrayBuffer,modified=Date.now()){const item={data:data.slice(0),etag:'"fixture-'+ ++this.n+'"',modified};this.objects.set(name,item);return item;}
  request=async(r:HttpRequest):Promise<HttpResponse>=>{
    assert.equal(h(r,"authorization"),"Basic "+btoa("tester:fixture-password"));
    assert(r.url.startsWith(base));const name=decodeURIComponent(r.url.slice(base.length)),item=this.objects.get(name);
    if(r.method==="PROPFIND"){
      assert.equal(name,"");assert.equal(h(r,"depth"),"1");assert(decodeText(r.body!).includes("getlastmodified"));
      return response(207,textBytes(this.listingOverride||xml(row("/a%20folder/",true)+[...this.objects].map(([n,v])=>row("/a%20folder/"+n,false,new Date(v.modified).toUTCString(),v.data.byteLength)).join(""))));
    }
    if(r.method==="GET"||r.method==="HEAD"){
      if(!item)return response(404);
      if(h(r,"if-none-match")===item.etag)return response(304,empty(),{ETag:item.etag});
      return response(200,r.method==="GET"?item.data.slice(0):empty(),{ETag:item.etag,"Content-Length":String(item.data.byteLength)});
    }
    if(r.method==="DELETE"){this.objects.delete(name);return response(204);}
    assert.equal(r.method,"PUT");
    if(h(r,"if-none-match")==="*"&&item||h(r,"if-match")&&h(r,"if-match")!==item?.etag)return response(412);
    let incoming:any,old:any;try{incoming=JSON.parse(decodeText(r.body!));}catch{}try{old=item&&JSON.parse(decodeText(item.data));}catch{}
    if(name==="head.json"&&old?.gcLock===1&&!incoming?.gcLock&&this.failUnlock)return response(500);
    const next=this.put(name,r.body!);
    if(incoming?.gcLock===1)await this.onLock?.();
    return response(item?204:201,empty(),this.omitTag?{}:{ETag:next.etag});
  };
}
test("WebDAV inventory refuses foreign hrefs, repository-object collections and unsafe XML",()=>{
  const name="b-"+"a".repeat(64);
  assert.equal(parseDavInventory(xml(row("/a%20folder/",true)+row("/a%20folder/"+name)),base)[0]?.name,name);
  assert.deepEqual(parseDavInventory(xml(row("/a%20folder/",true)+row("/a%20folder/sub/"+name)+row("/a%20folder/unrelated")),base),[]);
  assert.throws(()=>parseDavInventory(xml(row("/a%20folder/",true)+row("https://evil.example/"+name)),base),/escaped/);
  assert.throws(()=>parseDavInventory(xml(row("/a%20folder/",true)+row("/elsewhere/"+name)),base),/escaped/);
  assert.throws(()=>parseDavInventory(xml(row("/a%20folder/",true)+row("/a%20folder/"+name,true)),base),/collection/);
  assert.throws(()=>parseDavInventory(xml(row("/a%20folder/",true)+row("/a%20folder/"+name,false,"invalid")),base),/metadata/);
  assert.throws(()=>parseDavInventory("<!DOCTYPE a>"+xml(""),base),/Unsafe/);
});
test("WebDAV conditional maintenance preserves referenced ciphertext, fences old commits and recovers an interrupted lock",async()=>{
  const f=new Dav(),credentials={password:"fixture-password",passphrase:phrase};
  const transport=webdavMaintenance(f.request,base,"tester",credentials);
  const make=()=>new WebDavRepository(base,false,"tester",credentials,transport);
  const a=make(),b=make();await a.check();await b.check();await a.checkGc();
  const first=textBytes("first"),e={path:"vault/a.md",hash:await sha256(first),size:first.byteLength};
  const initial=await a.head();await a.putBlob(e,first,initial.salt);await a.commit(initial,[e]);const old=await b.head();
  const second=textBytes("second"),next={...e,hash:await sha256(second),size:second.byteLength};
  await a.putBlob(next,second,old.salt);await a.commit(await a.head(),[next]);const current=await b.head();
  const orphan="b-"+"a".repeat(64);f.put(orphan,textBytes("old"));
  f.put("unrelated.txt",textBytes("must survive"));for(const item of f.objects.values())item.modified=Date.now()-2*86400000;
  const recent="b-"+"b".repeat(64);f.put(recent,textBytes("new staging"));
  f.onLock=async()=>{await assert.rejects(b.commit(current,[next]),RemoteChanged);await assert.rejects(make().head(),/423/);};
  f.omitTag=true;const collected=await a.garbageCollect(1);assert.equal(collected.retained,1);
  assert(!f.objects.has(orphan));assert(f.objects.has("unrelated.txt"));assert(f.objects.has(recent));
  const final=await b.head();assert.equal(decodeText(await b.getBlob(next,final.salt)),"second");
  f.onLock=undefined;f.failUnlock=true;await assert.rejects(a.garbageCollect(1),/lock interrupted/);f.failUnlock=false;
  assert.equal((await transport({url:base+"gc-recover",method:"POST",headers:{}})).status,200);
  const recovered=await make().head();assert.equal(decodeText(await b.getBlob(next,recovered.salt)),"second");
});
