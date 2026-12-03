import test from "node:test";
import assert from "node:assert/strict";
import {cloudFolder,cloudTransport,initializeCloud,recoverCloudGc,type CloudKind} from "../src/sync-cloud.ts";
import {WebDavRepository,RemoteChanged,RemoteThrottle,type HttpRequest,type HttpResponse} from "../src/sync-remote.ts";
import {textBytes,decodeText,sha256} from "../src/sync-model.ts";

const empty=()=>new ArrayBuffer(0);
const reply=(status:number,value?:unknown,headers:Record<string,string>={}):HttpResponse=>({status,headers,arrayBuffer:value===undefined?empty():value instanceof ArrayBuffer?value:textBytes(JSON.stringify(value))});
const header=(request:HttpRequest,name:string)=>Object.entries(request.headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1];
type Item={id:string;name:string;etag:string;modified:number;data:ArrayBuffer};
type Upload={name:string;data:Uint8Array[];offset:number;total?:number};
class DriveFixture{
  items=new Map<string,Item>();uploads=new Map<string,Upload>();
  ids=0;tags=0;ignoreMatch=false;refreshes=0;chunks=0;rejectToken=false;badTransfer=false;
  folder="fixture-folder";
  constructor(readonly kind:CloudKind){}
  get url(){return this.kind==="onedrive"?"https://graph.microsoft.com/v1.0/me/drive/items/"+this.folder+"/":"https://drive.google.com/drive/folders/"+this.folder+"/";}
  get graph(){return this.kind==="onedrive";}
  tag(){return '"v'+ ++this.tags+'"';}
  add(name:string,data:ArrayBuffer){
    const item={id:"item-"+ ++this.ids,name,data:data.slice(0),etag:this.tag(),modified:Date.now()};
    this.items.set(item.id,item);return item;
  }
  row(item:Item){
    const time=new Date(item.modified).toISOString();
    return this.graph?{id:item.id,name:item.name,eTag:item.etag,size:item.data.byteLength,lastModifiedDateTime:time,parentReference:{id:this.folder},"@microsoft.graph.downloadUrl":"https://fixture.1drv.com/download/"+item.id,file:{}}:
      {id:item.id,title:item.name,etag:item.etag,fileSize:String(item.data.byteLength),modifiedDate:time,parents:[{id:this.folder}],mimeType:"application/octet-stream",labels:{trashed:false}};
  }
  find(name:string){return [...this.items.values()].filter(i=>i.name===name);}
  request=async(req:HttpRequest):Promise<HttpResponse>=>{
    const url=new URL(req.url),path=decodeURIComponent(url.pathname),auth=header(req,"authorization");
    if(url.hostname==="login.microsoftonline.com"||url.hostname==="oauth2.googleapis.com"){
      assert.equal(req.method,"POST");assert.equal(auth,undefined);
      const params=new URLSearchParams(decodeText(req.body!));assert.equal(params.get("grant_type"),"refresh_token");assert.equal(params.get("client_id"),"fixture-client");
      this.refreshes++;this.rejectToken=false;return reply(200,{access_token:"fixture-refreshed",refresh_token:"rotated-refresh",expires_in:3600});
    }
    if(path.startsWith("/download/")){
      assert(this.graph);assert.equal(auth,undefined);
      const item=this.items.get(path.slice(10));return item?reply(200,item.data.slice(0)):reply(404);
    }
    if(path.startsWith("/fixture-upload/")){
      assert.equal(auth,undefined,"no bearer token on preauthenticated transfer URL");
      const id=path.slice(16),upload=this.uploads.get(id);if(!upload)return reply(404);
      assert.equal(req.method,"PUT");
      const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(header(req,"content-range")??"");assert(range);
      const start=Number(range[1]),end=Number(range[2]),total=Number(range[3]);assert.equal(start,upload.offset);assert.equal(end-start+1,req.body!.byteLength);
      upload.total??=total;assert.equal(upload.total,total);upload.data.push(new Uint8Array(req.body!));upload.offset=end+1;this.chunks++;
      if(upload.offset<total){
        assert.equal(req.body!.byteLength%(this.graph?320*1024:256*1024),0);
        return this.graph?reply(202,{nextExpectedRanges:[upload.offset+"-"]}):reply(308,undefined,{Range:"bytes=0-"+end});
      }
      const data=new Uint8Array(total);let offset=0;for(const b of upload.data){data.set(b,offset);offset+=b.length;}this.uploads.delete(id);
      if(this.graph&&this.find(upload.name).length)return reply(409);
      return reply(201,this.row(this.add(upload.name,data.buffer)));
    }
    assert.equal(url.hostname,this.graph?"graph.microsoft.com":"www.googleapis.com");
    if(this.rejectToken||auth!=="Bearer fixture-token"&&auth!=="Bearer fixture-refreshed")return reply(401);
    if(this.graph){
      const root="/v1.0/me/drive/items/";
      assert(path.startsWith(root));const itemPath=path.slice(root.length);
      if(itemPath===this.folder+"/children"){assert.equal(req.method,"GET");return reply(200,{value:[...this.items.values()].map(i=>this.row(i))});}
      if(itemPath.startsWith(this.folder+":/")){
        const name=itemPath.slice(this.folder.length+2);
        if(name.endsWith(":/createUploadSession")){
          assert.equal(req.method,"POST");const newName=name.slice(0,-21);const body=JSON.parse(decodeText(req.body!));
          assert.equal(body.item.name,newName);assert.equal(body.item["@microsoft.graph.conflictBehavior"],"fail");
          if(this.find(newName).length)return reply(409);return this.newUpload(newName);
        }
        assert.equal(req.method,"GET");const item=this.find(name)[0];return item?reply(200,this.row(item)):reply(404);
      }
      return this.byId(req,itemPath);
    }
    if(path==="/upload/drive/v2/files"){
      assert.equal(req.method,"POST");assert.equal(url.searchParams.get("uploadType"),"resumable");
      const body=JSON.parse(decodeText(req.body!));assert.equal(body.parents[0].id,this.folder);return this.newUpload(body.title);
    }
    if(path==="/drive/v2/files"){
      assert.equal(req.method,"GET");const q=url.searchParams.get("q")??"";assert(q.includes("'"+this.folder+"' in parents"));
      const name=/title = '([^']+)'/.exec(q)?.[1];
      return reply(200,{items:[...this.items.values()].filter(i=>!name||i.name===name).map(i=>this.row(i))});
    }
    assert(path.startsWith("/drive/v2/files/"));const id=path.slice("/drive/v2/files/".length);
    if(url.searchParams.get("alt")==="media"){const item=this.items.get(id);return item?reply(200,item.data.slice(0)):reply(404);}
    return this.byId(req,id);
  };
  newUpload(name:string){
    const id=String(++this.ids);this.uploads.set(id,{name,data:[],offset:0});
    const url=this.badTransfer?"https://invalid.example/fixture-upload/"+id:(this.graph?"https://fixture.1drv.com":"https://www.googleapis.com")+"/fixture-upload/"+id;
    return this.graph?reply(200,{uploadUrl:url}):reply(200,undefined,{Location:url});
  }
  byId(req:HttpRequest,id:string){
    const item=this.items.get(id);if(!item)return reply(404);
    if(req.method==="GET")return reply(200,this.row(item));
    if(req.method==="DELETE"){this.items.delete(id);return reply(204);}
    assert.equal(req.method,"PATCH");const name=JSON.parse(decodeText(req.body!))[this.graph?"name":"title"];
    if(!this.ignoreMatch&&header(req,"if-match")!==item.etag)return reply(412);
    if(this.graph&&this.find(name).some(i=>i.id!==id))return reply(409);
    item.name=name;item.etag=this.tag();item.modified=Date.now();return reply(200,this.row(item));
  }
}
const phrase="fixture only cloud encryption passphrase",secret="fixture-token";
for(const kind of ["onedrive","gdrive"] as const){
  test(kind+" joining only discovers an existing cloud pointer",async()=>{
    const fixture=new DriveFixture(kind);
    await assert.rejects(initializeCloud(kind,fixture.url,fixture.request,secret,undefined,true),/No existing cloud repository pointer/);
    assert.equal(fixture.items.size,0,"new device must not initialize an empty remote folder");
    const anchor=await initializeCloud(kind,fixture.url,fixture.request,secret);
    assert.equal(await initializeCloud(kind,fixture.url,fixture.request,secret,undefined,true),anchor);
    assert.equal(fixture.items.size,1);
  });
  test(kind+" dedicated API encrypted multipart sync, CAS, immutable history, GC and backup",async()=>{
    const fixture=new DriveFixture(kind),anchor=await initializeCloud(kind,fixture.url,fixture.request,secret);
    assert.equal(await initializeCloud(kind,fixture.url,fixture.request,secret),anchor);
    const make=(purpose:"sync"|"backup"="sync")=>new WebDavRepository(fixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,fixture.url,anchor,secret,fixture.request),purpose);
    const a=make(),b=make();await a.check();await b.check();
    assert.equal(fixture.items.size,1,"capability probes removed");
    const h=await a.head();const data=new Uint8Array(9*1024*1024+1);data.fill(73);
    const large={path:"vault/large.bin",hash:await sha256(data.buffer),size:data.byteLength};
    const first=textBytes("version one"),entry={path:"vault/note.md",hash:await sha256(first),size:first.byteLength};
    await a.putBlob(large,data.buffer,h.salt);await a.putBlob(entry,first,h.salt);await a.commit(h,[large,entry]);assert(fixture.chunks>8);
    const old=await b.head();assert.deepEqual(old.entries,[large,entry].sort((a,b)=>a.path.localeCompare(b.path)));
    assert.equal(await sha256(await b.getBlob(large,old.salt)),large.hash);
    const second=textBytes("version two"),next={...entry,hash:await sha256(second),size:second.byteLength};
    await a.putBlob(next,second,old.salt);await a.commit(await a.head(),[large,next]);
    await assert.rejects(b.commit(old,[large,entry]),RemoteChanged);
    assert.equal(await b.changed(),true);const newer=await b.head();assert.equal(decodeText(await b.getBlob(next,newer.salt)),"version two");
    assert(newer.history);const prev=await b.history(newer.history,newer.salt);assert.equal(decodeText(await b.getBlob(entry,prev.salt)),"version one");
    // Age staged and historical objects, and verify that retained versions
    // survive GC while obsolete objects are removed.
    for(const i of fixture.items.values())i.modified=Date.now()-2*86400000;
    const result=await a.garbageCollect(1);assert.equal(result.retained,1);assert(result.deleted>=2);
    const final=await b.head();assert.equal(final.history,undefined);assert.equal(decodeText(await b.getBlob(next,final.salt)),"version two");assert.equal(await sha256(await b.getBlob(large,final.salt)),large.hash);
    await assert.rejects(b.commit(newer,[large,next]),RemoteChanged);
    const pointer=fixture.items.get(anchor)!;
    const planObject=[...fixture.items.values()].find(item=>{try{const value=JSON.parse(decodeText(item.data));return value.version===1&&Array.isArray(value.keep)&&typeof value.head==="string";}catch{return false;}});
    assert(planObject,"durable GC plan exists");
    pointer.name="cw-head-gc-"+planObject.name.slice(2)+"-"+crypto.randomUUID();pointer.etag=fixture.tag();
    await assert.rejects(a.head(),/423/);await recoverCloudGc(kind,fixture.url,anchor,secret,fixture.request);assert.equal((await b.head()).entries.length,2);
    await assert.rejects(make("backup").head(),/different purpose/);
    const backupFixture=new DriveFixture(kind);backupFixture.folder="fixture-backup";
    const backupAnchor=await initializeCloud(kind,backupFixture.url,backupFixture.request,secret);
    const backup=new WebDavRepository(backupFixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,backupFixture.url,backupAnchor,secret,backupFixture.request),"backup");
    await backup.check();const emptyHead=await backup.head();await backup.putBlob(entry,first,emptyHead.salt);await backup.commit(emptyHead,[entry]);assert.equal(decodeText(await backup.getBlob(entry,(await backup.head()).salt)),"version one");
  });
  test(kind+" rejects missing conditional update and duplicate pointers; validates token refresh and upload host",async()=>{
    const fixture=new DriveFixture(kind),anchor=await initializeCloud(kind,fixture.url,fixture.request,secret);
    fixture.ignoreMatch=true;const unsupported=new WebDavRepository(fixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,fixture.url,anchor,secret,fixture.request));
    await assert.rejects(unsupported.check(),/Conditional update/);fixture.ignoreMatch=false;
    fixture.rejectToken=true;let persisted="";
    const oauth=JSON.stringify({accessToken:secret,refreshToken:"fixture-refresh",clientId:"fixture-client"});
    const remote=new WebDavRepository(fixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,fixture.url,anchor,oauth,fixture.request,s=>{persisted=s;}));
    await remote.check();assert.equal(fixture.refreshes,1);assert.equal(JSON.parse(persisted).refreshToken,"rotated-refresh");
    fixture.add("cw-head-empty",textBytes("duplicate"));await assert.rejects(initializeCloud(kind,fixture.url,fixture.request,secret),/Multiple repository pointers/);
    const other=new WebDavRepository(fixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,fixture.url,anchor,secret,fixture.request));
    await assert.rejects(other.head(),/exactly the configured repository pointer/);
    fixture.badTransfer=true;await assert.rejects(other.check(),/Unexpected cloud transfer host/);
    assert.throws(()=>cloudFolder(kind,"https://evil.example/folder"),/Use https/);
  });
}

for(const kind of ["onedrive","gdrive"] as const){
  test(kind+" respects provider Retry-After without immediate retries",async()=>{
    const fixture=new DriveFixture(kind),anchor=await initializeCloud(kind,fixture.url,fixture.request,secret);
    let calls=0;
    const raw=async(req:HttpRequest)=>{calls++;return reply(429,undefined,{"Retry-After":"120"});};
    const remote=new WebDavRepository(fixture.url,false,"",{password:"",passphrase:phrase},cloudTransport(kind,fixture.url,anchor,secret,raw));
    let retry=0;
    await assert.rejects(remote.head(),(e:unknown)=>{assert(e instanceof RemoteThrottle);retry=e.retryAt;assert(retry>=Date.now()+119000);return true;});
    await assert.rejects(remote.head(),(e:unknown)=>e instanceof RemoteThrottle&&e.retryAt===retry);
    assert.equal(calls,1);
  });
}
