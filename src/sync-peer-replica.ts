import {parseRecord,isList,isRecord,isSafeInteger,isFiniteNumber} from "./data-validation.ts";
import {decodeText,MAX_FILE_BYTES,MAX_GC_OBJECTS,sha256,textBytes} from "./sync-model.ts";
import {conditionalMaintenance,type RemoteObjectInventory} from "./sync-maintenance.ts";
import type {HttpRequest,HttpResponse,Transport} from "./sync-remote.ts";

const blob=/^b-[a-f0-9]{64}$/;
const object=/^[bh]-[a-f0-9]{64}$/;
const EMPTY=()=>new ArrayBuffer(0);
const response=(status:number,headers:Record<string,string>={},arrayBuffer=EMPTY()):HttpResponse=>({status,headers,arrayBuffer});
const header=(headers:Record<string,string>,name:string)=>Object.entries(headers).find(([key])=>key.toLowerCase()===name.toLowerCase())?.[1];
const ok=(r:HttpResponse)=>[200,201,204].includes(r.status);
type Marker={version:1;size:number;digest:string};
type ReplicaMap=Map<string,Transport>;
type Connections=(minimum:number,waitPending?:boolean)=>Promise<ReplicaMap>;
function parseMarker(r:HttpResponse):Marker{
  if(r.status!==200||r.arrayBuffer.byteLength>256)throw Error("Invalid P2P replica marker");
  const m=parseRecord(decodeText(r.arrayBuffer));
  if(m.version!==1||!isSafeInteger(m.size)||m.size<28||m.size>MAX_FILE_BYTES+64*1024*1024||typeof m.digest!=="string"||!/^[a-f0-9]{64}$/.test(m.digest))throw Error("Invalid P2P replica marker");
  return {version:1,size:m.size,digest:m.digest};
}
function inventory(r:HttpResponse,blobsOnly=false):RemoteObjectInventory{
  if(r.status!==200||r.arrayBuffer.byteLength>MAX_GC_OBJECTS*160)throw Error("P2P replica inventory unavailable");
  const rows:unknown=JSON.parse(decodeText(r.arrayBuffer));
  if(!isList(rows)||rows.length>MAX_GC_OBJECTS)throw Error("Invalid P2P replica inventory");
  return rows.map(r=>{if(!isRecord(r)||typeof r.name!=="string"||!(blobsOnly?blob:object).test(r.name)||!isSafeInteger(r.size)||r.size<0||!isFiniteNumber(r.modified)||r.modified<0)throw Error("Invalid P2P replica inventory");return {name:r.name,size:r.size,modified:r.modified};});
}

/** The coordinator contains only CAS head/history, opaque digests and sizes.
 * Payload requests go over authenticated direct/TURN data channels. Every
 * committed object must be verified on two distinct persistent device IDs.
 * Reads require one surviving copy; writes never silently reduce durability. */
export class ReplicatedPeerTransport{
  private maintenance:Transport;
  constructor(readonly base:string,private metadata:Transport,private connections:Connections,private admin:boolean){
    this.maintenance=conditionalMaintenance(req=>this.raw(req),base,()=>this.collectInventory(),"Replicated P2P");
  }
  private request(name:string,method:string,headers:Record<string,string>={},body?:ArrayBuffer):HttpRequest{
    return {url:new URL(name,this.base).href,method,headers,body};
  }
  private meta(name:string,method="GET",headers:Record<string,string>={},body?:ArrayBuffer){
    return this.metadata(this.request(name,method,headers,body));
  }
  private async marker(name:string){
    const r=await this.meta(name);
    if(r.status===404)return undefined;
    return parseMarker(r);
  }
  private async inspect(peers:ReplicaMap,name:string,marker:Marker){
    const rows=await Promise.all([...peers].map(async ([id,transport])=>{
      try{
        const r=await transport(this.request(name,"HEAD"));
        return {id,transport,valid:r.status===200&&header(r.headers,"etag")==='"'+marker.digest+'"'&&Number(header(r.headers,"content-length"))===marker.size,missing:r.status===404};
      }catch{return {id,transport,valid:false,missing:false};}
    }));
    return rows;
  }
  private async verifiedRead(name:string,marker:Marker,peers:ReplicaMap){
    for(const {transport,valid} of await this.inspect(peers,name,marker)){
      if(!valid)continue;
      try{
        const r=await transport(this.request(name,"GET"));
        if(r.status===200&&r.arrayBuffer.byteLength===marker.size&&await sha256(r.arrayBuffer)===marker.digest)return r;
      }catch{/* fail over to another verified replica */}
    }
    return undefined;
  }
  private async ensure(name:string,marker:Marker,peers:ReplicaMap,source?:ArrayBuffer){
    if(peers.size<2)throw Error("Replicated P2P requires two online storage devices to commit; reads remain available");
    const rows=await this.inspect(peers,name,marker);
    let good=rows.filter(r=>r.valid).length;
    if(good>=2)return;
    const data=source??(await this.verifiedRead(name,marker,peers))?.arrayBuffer;
    if(!data||data.byteLength!==marker.size||await sha256(data)!==marker.digest)throw Error("No verified source for replica "+name);
    for(const {transport,missing} of rows){
      if(!missing)continue;
      try{
        const r=await transport(this.request(name,"PUT",{"If-None-Match":"*"},data));
        if(!ok(r)&&r.status!==412)continue;
        const verified=await transport(this.request(name,"HEAD"));
        if(verified.status===200&&header(verified.headers,"etag")==='"'+marker.digest+'"'&&Number(header(verified.headers,"content-length"))===marker.size)good++;
      }catch{/* another online host may still satisfy the quorum */}
    }
    if(good<2)throw Error("Replicated P2P could not verify two durable copies of "+name);
  }
  private async putBlob(req:HttpRequest,name:string){
    if(header(req.headers,"if-none-match")!=="*"||!req.body)return response(428);
    const peers=await this.connections(2),existing=await this.marker(name);
    const proposed:Marker={version:1,size:req.body.byteLength,digest:await sha256(req.body)};
    // Replicated repositories use deterministic, content-specific encryption
    // nonces, so concurrent uploads of the same verified plaintext agree.
    if(existing&&(existing.size!==proposed.size||existing.digest!==proposed.digest))throw Error("Replica ciphertext differs from committed marker");
    await this.ensure(name,existing??proposed,peers,req.body);
    if(existing)return response(412);
    const r=await this.meta(name,"PUT",{"If-None-Match":"*"},textBytes(JSON.stringify(proposed)));
    if(r.status===412){
      const current=await this.marker(name);
      if(current?.size!==proposed.size||current.digest!==proposed.digest)throw Error("Concurrent replica marker differs");
    }
    if(ok(r)||r.status===412)return response(r.status,{ETag:'"'+proposed.digest+'"'});
    return r;
  }
  private async readBlob(req:HttpRequest,name:string){
    const marker=await this.marker(name);if(!marker)return response(404);
    const peers=await this.connections(1);
    if(req.method==="HEAD"){
      let good=(await this.inspect(peers,name,marker)).some(r=>r.valid);
      // An empty local replica can satisfy the minimum connection count
      // before a surviving remote peer finishes ICE/DTLS negotiation.
      // Only on a miss wait for pending advertised devices, then retry.
      if(!good)good=(await this.inspect(await this.connections(1,true),name,marker)).some(r=>r.valid);
      return good?response(200,{"Content-Length":String(marker.size),ETag:'"'+marker.digest+'"'}):response(404);
    }
    let result=await this.verifiedRead(name,marker,peers);
    if(!result)result=await this.verifiedRead(name,marker,await this.connections(1,true));
    if(!result)throw Error("No online verified replica for "+name);
    return result;
  }
  private async ensureCatalog(){
    const peers=await this.connections(2);
    if(peers.size<2)throw Error("Replicated P2P requires two online storage devices to commit");
    const rows=inventory(await this.meta("inventory"));
    // Re-establish redundancy for existing data (including backup objects)
    // before advancing the authoritative head after a replica failure.
    for(const item of rows)if(blob.test(item.name)){
      const marker=await this.marker(item.name);
      if(marker)await this.ensure(item.name,marker,peers);
    }
  }
  private async collectInventory(){
    const permission=await this.meta("gc-check");
    if(permission.status!==200)throw Error("Replicated P2P cleanup is not authorized");
    const rows=inventory(await this.meta("inventory")),peers=await this.connections(1);
    if(!peers.size)throw Error("No online replica for maintenance");
    const found=new Map<string,{name:string;size:number;modified:number}>();
    for(const transport of peers.values()){
      const list=inventory(await transport(this.request("replica-list","GET")),true);
      for(const item of list){
        const prior=found.get(item.name);
        if(!prior)found.set(item.name,item);
        else prior.modified=Math.max(prior.modified,item.modified);
      }
    }
    const result=rows.filter(i=>!blob.test(i.name));
    for(const item of rows)if(blob.test(item.name)){
      const physical=found.get(item.name);
      if(!physical)continue;
      const marker=await this.marker(item.name);
      if(marker&&(await this.inspect(peers,item.name,marker)).some(r=>r.valid)){
        result.push({...physical,modified:Math.max(item.modified,physical.modified)});
        found.delete(item.name);
      }else if(marker)throw Error("Damaged replica "+item.name+"; repair before collecting history");
    }
    // Staged ciphertext with no durable marker is collectible after grace.
    for(const item of found.values())if(!rows.some(row=>row.name===item.name))result.push(item);
    return result;
  }
  private async deleteObject(name:string){
    if(!this.admin)return response(403);
    const head=await this.meta("head.json"),tag=header(head.headers,"etag");
    if(head.status!==200||!tag||parseRecord(decodeText(head.arrayBuffer)).gcLock!==1)return response(409);
    if(blob.test(name)){
      // Every storage device verifies the exact live coordinator lock and
      // its keep set before deleting. Offline replicas retain extra data.
      const peers=await this.connections(1);
      for(const transport of peers.values()){
        const r=await transport(this.request(name,"DELETE",{"If-Match":tag}));
        if(!ok(r)&&r.status!==404)return r;
      }
    }
    return this.meta(name,"DELETE",{"If-Match":tag});
  }
  private async raw(req:HttpRequest):Promise<HttpResponse>{
    const name=new URL(req.url).pathname.split("/").pop()??"";
    if(blob.test(name)){
      if(req.method==="GET"||req.method==="HEAD")return this.readBlob(req,name);
      if(req.method==="PUT")return this.putBlob(req,name);
      if(req.method==="DELETE")return this.deleteObject(name);
      return response(405);
    }
    if(req.method==="DELETE"&&object.test(name))return this.deleteObject(name);
    if(name==="head.json"&&req.method==="PUT"){
      if(!req.body)return response(400);
      const next=parseRecord(decodeText(req.body));
      // Maintenance changes are fenced by the coordinator's conditional
      // lock; they don't publish additional user data.
      const current=await this.meta("head.json");
      const locked=current.status===200&&parseRecord(decodeText(current.arrayBuffer)).gcLock===1&&header(current.headers,"etag")===header(req.headers,"if-match");
      if(next.gcLock!==1&&!locked)await this.ensureCatalog();
      else if(!this.admin)return response(403);
    }
    return this.metadata(req);
  }
  handle(req:HttpRequest){
    const name=new URL(req.url).pathname.split("/").pop();
    if((name==="gc"||name==="gc-recover")&&!this.admin)return Promise.resolve(response(403));
    return this.maintenance(req);
  }
}
