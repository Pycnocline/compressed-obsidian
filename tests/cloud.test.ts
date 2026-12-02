import {test} from "node:test";
import assert from "node:assert/strict";
import {initializeCloud,cloudTransport,recoverCloudGc,type CloudKind} from "../src/sync-cloud.ts";
import {WebDavRepository,RemoteChanged,type Transport,type HttpRequest} from "../src/sync-remote.ts";
import {sha256,textBytes,decodeText} from "../src/sync-model.ts";

const folder="fixtureFolder",phrase="synthetic cloud integration passphrase";
const graphUrl="https://graph.microsoft.com/v1.0/me/drive/items/"+folder+"/";
const googleUrl="https://drive.google.com/drive/folders/"+folder+"/";
type Item={id:string;name:string;tag:number;data:ArrayBuffer;mtime:number};
function fixture(kind:CloudKind){
  const files=new Map<string,Item>(),uploads=new Map<string,{name:string;data:Uint8Array[];length:number}>();let counter=0,refresh=0,chunks=0,ignoreMatch=false;
  const tags=(i:Item)=>'"etag-'+i.id+'-'+i.tag+'"';
  const create=(name:string,data:ArrayBuffer)=>{const id="item"+(++counter),i={id,name,data,tag:1,mtime:Date.now()};files.set(id,i);return i;};
  const row=(i:Item)=>kind==="onedrive"?{id:i.id,name:i.name,eTag:tags(i),size:i.data.byteLength,parentReference:{id:folder},lastModifiedDateTime:new Date(i.mtime).toISOString(),"@microsoft.graph.downloadUrl":"https://fixture.1drv.com/download/"+i.id}:{id:i.id,title:i.name,etag:tags(i),fileSize:String(i.data.byteLength),parents:[{id:folder}],mimeType:"application/octet-stream",labels:{trashed:false},modifiedDate:new Date(i.mtime).toISOString()};
  const out=(status:number,data?:unknown,headers:Record<string,string>={})=>({status,headers,arrayBuffer:data instanceof ArrayBuffer?data:data===undefined?new ArrayBuffer(0):textBytes(JSON.stringify(data))});
  const head=(r:HttpRequest,name:string)=>Object.entries(r.headers).find(([k])=>k.toLowerCase()===name)?.[1];
  const transport:Transport=async r=>{
    const u=new URL(r.url),method=r.method,graph=kind==="onedrive",path=u.pathname;
    if(u.hostname==="login.microsoftonline.com"||u.hostname==="oauth2.googleapis.com"){refresh++;assert.match(decodeText(r.body!),/grant_type=refresh_token/);return out(200,{access_token:"refreshed",expires_in:3600,refresh_token:"new-refresh"});}
    if(u.hostname==="fixture.1drv.com"||path.startsWith("/resumable/")){
      assert.equal(head(r,"authorization"),undefined);
      const id=path.split("/").pop()!;
      if(method==="GET"){const item=files.get(id);return item?out(200,item.data):out(404);}
      assert.equal(method,"PUT");const upload=uploads.get(id);assert(upload);
      const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(head(r,"content-range")!);assert(range);
      assert.equal(Number(range[1]),upload.length);assert.equal(Number(range[2])-Number(range[1])+1,r.body!.byteLength);
      upload.data.push(new Uint8Array(r.body!));upload.length+=r.body!.byteLength;chunks++;
      if(upload.length<Number(range[3]))return graph?out(202,{nextExpectedRanges:[upload.length+"-"]}):out(308,undefined,{range:"bytes=0-"+(upload.length-1)});
      if(graph&&[...files.values()].some(i=>i.name===upload.name))return out(409);
      const data=new Uint8Array(upload.length);let offset=0;for(const part of upload.data){data.set(part,offset);offset+=part.length;}
      uploads.delete(id);return out(201,row(create(upload.name,data.buffer)));
    }
    assert.equal(head(r,"authorization"),"Bearer "+(refresh?"refreshed":"fixture-token"));
    if(method==="POST"){
      const body=JSON.parse(decodeText(r.body!));const name=graph?body.item.name:body.title;
      if(graph){assert.equal(body.item["@microsoft.graph.conflictBehavior"],"fail");assert(path.endsWith(":/createUploadSession"));}
      else {assert.equal(u.searchParams.get("uploadType"),"resumable");assert.equal(body.parents[0].id,folder);}
      const id="upload"+(++counter);uploads.set(id,{name,data:[],length:0});
      return graph?out(200,{uploadUrl:"https://fixture.1drv.com/upload/"+id}):out(200,undefined,{location:"https://www.googleapis.com/resumable/"+id});
    }
    let item:Item|undefined;
    if(graph){
      if(path.endsWith("/children"))return out(200,{value:[...files.values()].map(row)});
      if(path.includes(":/"))item=[...files.values()].find(i=>i.name===decodeURIComponent(path.split(":/")[1]!));
      else item=files.get(decodeURIComponent(path.split("/").pop()!));
    }else{
      if(path==="/drive/v2/files"){const q=u.searchParams.get("q")||"",name=/ and title = '([^']+)'/.exec(q)?.[1];return out(200,{items:[...files.values()].filter(i=>!name||i.name===name).map(row)});}
      item=files.get(decodeURIComponent(path.split("/").pop()!));
    }
    if(!item)return out(404);
    if(method==="GET")return out(200,u.searchParams.get("alt")==="media"?item.data:row(item));
    if(method==="DELETE"){files.delete(item.id);return out(204);}
    if(method==="PATCH"){
      if(!ignoreMatch&&head(r,"if-match")!==tags(item))return out(412);
      const body=JSON.parse(decodeText(r.body!));item.name=graph?body.name:body.title;item.tag++;item.mtime=Date.now();return out(200,row(item));
    }
    throw Error("Unexpected fixture request "+method+" "+r.url);
  };
  return {files,create,transport,stats:()=>({refresh,chunks}),ignore:()=>{ignoreMatch=true;}};
}
for(const kind of ["onedrive","gdrive"] as const){
  test(kind+" dedicated API: conditional pointer commits, chunked encryption, history, cleanup and backup",async()=>{
    const f=fixture(kind),url=kind==="onedrive"?graphUrl:googleUrl;
    const id=await initializeCloud(kind,url,f.transport,"fixture-token");
    assert.equal(await initializeCloud(kind,url,f.transport,"fixture-token"),id);
    const make=(purpose:"sync"|"backup"="sync",anchor=id)=>new WebDavRepository(url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,url,anchor,"fixture-token",f.transport),purpose);
    const a=make(),b=make();await a.check();await b.check();
    const initial=await a.head(),bytes=new Uint8Array(9*1024*1024);bytes[100]=3;bytes[bytes.length-1]=251;
    const data=bytes.buffer,entry={path:"vault/Data.bin",hash:await sha256(data),size:data.byteLength};
    await a.putBlob(entry,data,initial.salt);await a.commit(initial,[entry]);const stale=await b.head();
    assert.deepEqual(stale.entries,[entry]);assert.deepEqual(new Uint8Array(await b.getBlob(entry,stale.salt)),bytes);assert(f.stats().chunks>8);
    const second=textBytes("second"),next={path:"vault/Note.md",hash:await sha256(second),size:second.byteLength};
    await a.putBlob(next,second,stale.salt);await a.commit(await a.head(),[next]);await assert.rejects(b.commit(stale,[entry]),RemoteChanged);
    const before=await b.head();assert(before.history);assert.deepEqual((await b.history(before.history,before.salt)).entries,[entry]);
    const unrelated=f.create("unrelated-document",textBytes("keep"));const orphan=f.create("b-"+"e".repeat(64),textBytes("orphan"));
    for(const item of f.files.values())item.mtime=Date.now()-2*86400000;
    const report=await a.garbageCollect(1);assert.equal(report.retained,1);assert(report.deleted>=1);assert(!f.files.has(orphan.id));assert(f.files.has(unrelated.id));
    const after=await b.head();assert.equal(after.history,undefined);assert.equal(decodeText(await b.getBlob(next,after.salt)),"second");await assert.rejects(b.commit(before,[entry]),RemoteChanged);
    await assert.rejects(make("backup").head(),/different purpose/);
  });
  test(kind+" rejects providers ignoring If-Match, duplicate pointers and invalid folder hosts",async()=>{
    const f=fixture(kind),url=kind==="onedrive"?graphUrl:googleUrl;
    const id=await initializeCloud(kind,url,f.transport,"fixture-token");f.ignore();
    const r=new WebDavRepository(url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,url,id,"fixture-token",f.transport));
    await assert.rejects(r.check(),/Conditional update/);
    f.create("cw-head-empty",textBytes("duplicate"));
    await assert.rejects(initializeCloud(kind,url,f.transport,"fixture-token"),/Multiple/);
    await assert.rejects(async()=>cloudTransport(kind,"https://example.org/",id,"fixture-token",f.transport),/Use https/);
  });
  test(kind+" refreshes OAuth credentials and returns rotated refresh token",async()=>{
    const f=fixture(kind),url=kind==="onedrive"?graphUrl:googleUrl;
    const id=await initializeCloud(kind,url,f.transport,JSON.stringify({clientId:"client",refreshToken:"old-refresh"}));
    let persisted="";
    const r=new WebDavRepository(url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,url,id,JSON.stringify({clientId:"client",refreshToken:"old-refresh"}),f.transport,s=>{persisted=s;}));
    await r.check();await r.head();assert.equal(JSON.parse(persisted).refreshToken,"new-refresh");assert.equal(f.stats().refresh,2);
  });
}
