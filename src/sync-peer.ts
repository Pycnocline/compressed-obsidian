import {parseRecord,isRecord,isList,isString,type DataRecord} from "./data-validation.ts";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {realtimeUrl} from "./collaboration-session.ts";
import type {HttpRequest,HttpResponse,Transport} from "./sync-remote.ts";
import {sha256,textBytes,decodeText,MAX_GC_BYTES,MAX_GC_OBJECTS,MAX_FILE_BYTES} from "./sync-model.ts";
import type {LocalStorageAdapter} from "./sync-storage.ts";

const safe=/^(?:head\.json|[bh]-[a-f0-9]{64}|probe-[a-f0-9]{32}|gc)$/;
const collectable=/^[bh]-[a-f0-9]{64}$/;
const EMPTY=()=>new ArrayBuffer(0);
const response=(status:number,headers:Record<string,string>={},arrayBuffer=EMPTY()):HttpResponse=>({status,headers,arrayBuffer});
const header=(headers:Record<string,string>,name:string)=>Object.entries(headers).find(([k])=>k.toLowerCase()===name.toLowerCase())?.[1];
const pause=(ms:number)=>new Promise<void>(r=>scheduleTimeout(r,ms));
export class PeerObjectStore{
  private chain=Promise.resolve();
  private device?:Promise<string>;
  constructor(private adapter:LocalStorageAdapter,private dir:string,private fileLimit:()=>number,private grace=86400000){}
  private async init(){
    let dir="";
    for(const part of this.dir.split("/")){dir=dir?dir+"/"+part:part;if(!await this.adapter.exists(dir))try{await this.adapter.mkdir(dir);}catch(e){if(!await this.adapter.exists(dir))throw e;}}
  }
  replicaId():Promise<string>{
    if(!this.device)this.device=(async()=>{
      await this.init();
      const path=this.dir+"/replica-id";
      if(await this.adapter.exists(path)){
        const id=decodeText(await this.adapter.readBinary(path));
        if(!/^[a-f0-9-]{36}$/.test(id))throw Error("Invalid persisted replica identity");
        return id;
      }
      const id=crypto.randomUUID();
      await this.adapter.writeBinary(path,textBytes(id));
      return id;
    })();
    return this.device;
  }
  replica(req:HttpRequest,authorize:(name:string,etag:string)=>Promise<boolean>):Promise<HttpResponse>{
    const result=this.chain.catch(()=>{}).then(async()=>{
      const name=new URL(req.url).pathname.split("/").pop()??"";
      if(name==="replica-list"){
        if(req.method!=="GET")return response(405);
        await this.init();const items:{name:string;size:number;modified:number}[]=[];
        for(const file of (await this.adapter.list(this.dir)).files){
          const item=file.split("/").pop()!;
          if(!/^b-[a-f0-9]{64}$/.test(item))continue;
          const info=await this.info(item);if(info)items.push({name:item,size:info.size,modified:info.mtime});
          if(items.length>MAX_GC_OBJECTS)return response(413);
        }
        return response(200,{},textBytes(JSON.stringify(items)));
      }
      if(!/^b-[a-f0-9]{64}$/.test(name))return response(404);
      if(req.method==="DELETE"){
        const tag=header(req.headers,"if-match");
        if(!tag||!await authorize(name,tag))return response(409);
        const info=await this.info(name);
        if(info&&info.mtime>Date.now()-this.grace)return response(409);
        if(info)await this.adapter.remove(info.path);
        return response(204);
      }
      if(req.method==="PUT"&&header(req.headers,"if-none-match")!=="*")return response(428);
      const result=await this.perform(req,false);
      if((req.method==="HEAD"||req.method==="GET")&&result.status===200){
        const data=req.method==="GET"?result.arrayBuffer:await this.adapter.readBinary(this.dir+"/"+name);
        return {...result,headers:{...result.headers,ETag:'"'+await sha256(data)+'"'}};
      }
      return result;
    });
    this.chain=result.then(()=>{},()=>{});return result;
  }
  private async info(name:string):Promise<{path:string;size:number;tag:string;mtime:number;generation?:number;data?:ArrayBuffer}|undefined>{
    if(collectable.test(name)){
      const path=this.dir+"/"+name,s=await this.adapter.stat(path);
      if(!s)return;if(s.type!=="file")throw Error("Invalid peer object");
      return {path,size:s.size,tag:'"'+name+'"',mtime:s.mtime};
    }
    const slots:{path:string;size:number;tag:string;mtime:number;generation:number;data:ArrayBuffer}[]=[];
    for(const suffix of ["a","b"]){
      const path=this.dir+"/"+name+"."+suffix,stat=await this.adapter.stat(path);if(!stat)continue;
      if(stat.type!=="file"||stat.size<40||stat.size>64*1024*1024+40)throw Error("Invalid peer metadata slot");
      const raw=await this.adapter.readBinary(path),view=new DataView(raw),generation=Number(view.getBigUint64(0));
      const digest=Array.from(new Uint8Array(raw,8,32),n=>n.toString(16).padStart(2,"0")).join(""),data=raw.slice(40);
      if(!Number.isSafeInteger(generation)||generation<1||await sha256(data)!==digest)throw Error("Damaged peer metadata slot; repair before synchronizing");
      slots.push({path,size:data.byteLength,tag:'"'+generation+"-"+digest+'"',mtime:stat.mtime,generation,data});
    }
    return slots.sort((a,b)=>b.generation-a.generation)[0];
  }
  private async atomic(name:string,data:ArrayBuffer){
    let path=this.dir+"/"+name,body=data;
    if(!collectable.test(name)){
      const previous=await this.info(name),generation=(previous?.generation??0)+1;
      path+="."+(generation%2?"a":"b");
      const hash=await sha256(data),packed=new Uint8Array(data.byteLength+40);
      new DataView(packed.buffer).setBigUint64(0,BigInt(generation));
      packed.set(Uint8Array.from(hash.match(/../g)!,v=>parseInt(v,16)),8);packed.set(new Uint8Array(data),40);body=packed.buffer;
    }
    const temp=this.dir+"/.tmp-"+crypto.randomUUID();
    await this.adapter.writeBinary(temp,body);
    try{
      // Obsidian does not allow renaming over an existing file. Alternate
      // metadata slots, removing only the older slot before publication.
      if(!collectable.test(name)&&await this.adapter.exists(path))await this.adapter.remove(path);
      await this.adapter.rename(temp,path);
      if(await sha256(await this.adapter.readBinary(path))!==await sha256(body))throw Error("Peer object write verification failed");
    }finally{if(await this.adapter.exists(temp))await this.adapter.remove(temp);}
  }
  handle(req:HttpRequest,admin=false):Promise<HttpResponse>{
    const result=this.chain.catch(()=>{}).then(()=>this.perform(req,admin));
    this.chain=result.then(()=>{},()=>{});return result;
  }
  private async perform(req:HttpRequest,admin:boolean):Promise<HttpResponse>{
    const name=new URL(req.url).pathname.split("/").pop()??"";
    if(!safe.test(name))return response(404);
    await this.init();
    if(name==="gc"){
      if(!admin)return response(403);
      if(req.method==="GET")return response(200,{},textBytes(JSON.stringify({version:1,graceMs:this.grace})));
      if(req.method!=="POST"||!req.body||req.body.byteLength>MAX_GC_BYTES)return response(400);
      const current=await this.info("head.json");
      if(!current||header(req.headers,"if-match")!==current.tag)return response(412);
      const plan=parseRecord(decodeText(req.body));
      if(plan.version!==1||!isList(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||!plan.keep.every((v):v is string=>isString(v)&&collectable.test(v))||typeof plan.head!=="string")return response(400);
      const raw=Uint8Array.from(atob(plan.head),c=>c.charCodeAt(0)).buffer;
      if(raw.byteLength>64*1024*1024)return response(413);
      const envelope=parseRecord(decodeText(raw));
      if(envelope.version!==1||typeof envelope.data!=="string"||!isString(envelope.salt)||!/^[a-f0-9]{32}$/.test(envelope.salt))return response(400);
      const kept=new Set<string>(plan.keep);
      for(const item of kept)if(!await this.info(item))return response(409);
      await this.atomic("head.json",raw);
      let deleted=0,bytes=0;
      for(const file of (await this.adapter.list(this.dir)).files){
        const item=file.split("/").pop()!;
        if(!collectable.test(item)||kept.has(item))continue;
        const i=await this.info(item);
        if(i&&i.mtime<=Date.now()-this.grace){await this.adapter.remove(i.path);deleted++;bytes+=i.size;}
      }
      return response(200,{},textBytes(JSON.stringify({version:1,deleted,bytes})));
    }
    const info=await this.info(name),none=header(req.headers,"if-none-match"),match=header(req.headers,"if-match");
    if(req.method==="GET"||req.method==="HEAD"){
      if(!info)return response(404);
      if(none===info.tag)return response(304,{ETag:info.tag});
      return response(200,{ETag:info.tag,"Content-Length":String(info.size)},req.method==="GET"?(info.data??await this.adapter.readBinary(info.path)):EMPTY());
    }
    if(req.method==="DELETE"){
      if(!name.startsWith("probe-"))return response(405);
      for(const suffix of ["a","b"]){const path=this.dir+"/"+name+"."+suffix;if(await this.adapter.exists(path))await this.adapter.remove(path);}return response(204);
    }
    if(req.method!=="PUT")return response(405);
    if(!req.body||req.body.byteLength>Math.max(this.fileLimit()+28,64*1024*1024))return response(413);
    if(!match&&none!=="*"||match&&none)return response(428);
    if(none==="*"&&info||match&&info?.tag!==match||info&&collectable.test(name))return response(412);
    await this.atomic(name,req.body);
    return response(info?204:201,{ETag:(await this.info(name))!.tag});
  }
}

type RpcHeader={type:"request"|"response";id:string;method?:string;name?:string;status?:number;headers:Record<string,string>;size:number};
const MAX_BODY=MAX_FILE_BYTES+64*1024*1024,CHUNK=16*1024;
function permittedHeaders(value:unknown):Record<string,string>{
  if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Invalid peer headers");
  const result:Record<string,string>={};
  for(const [k,v] of Object.entries(value)){
    if(!["if-match","if-none-match","etag","content-length","content-type","cache-control"].includes(k.toLowerCase()))continue;
    if(typeof v!=="string"||v.length>2048||/[\r\n]/.test(v))throw Error("Invalid peer header");
    result[k]=v;
  }
  return result;
}
export class PeerRpc {
  private pending?:{id:string;resolve:(r:HttpResponse)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof scheduleTimeout>};
  private inbound?:{head:RpcHeader;body:Uint8Array;offset:number};
  private sends=Promise.resolve();
  private requests=Promise.resolve();
  private closed=false;
  private processing=false;
  constructor(readonly channel:RTCDataChannel,private base:string,private handler?:Transport,private max:()=>number=()=>MAX_BODY){
    channel.binaryType="arraybuffer";channel.bufferedAmountLowThreshold=128*1024;
    channel.addEventListener("message",e=>{try{this.receive(e.data);}catch(err){this.close(Error(String(err)));}});
    channel.addEventListener("close",()=>this.close(Error("Peer disconnected")));
    channel.addEventListener("error",()=>this.close(Error("Peer channel failed")));
  }
  private receive(value:unknown){
    if(this.closed)return;
    if(typeof value==="string"){
      if(this.inbound||this.processing||value.length>8192)throw Error("Invalid peer frame");
      const h=JSON.parse(value) as RpcHeader;
      if(h.type!==(this.handler?"request":"response")||typeof h.id!=="string"||!/^[a-f0-9-]{36}$/.test(h.id)||!Number.isSafeInteger(h.size)||h.size<0||h.size>this.max())throw Error("Invalid peer message");
      h.headers=permittedHeaders(h.headers);
      if(this.handler){if(!h.name||(!safe.test(h.name)&&h.name!=="replica-list")||!["GET","HEAD","PUT","DELETE","POST"].includes(h.method??""))throw Error("Invalid peer operation");}
      else if(this.pending?.id!==h.id||!Number.isInteger(h.status)||h.status!<100||h.status!>599)throw Error("Unexpected peer response");
      this.inbound={head:h,body:new Uint8Array(h.size),offset:0};
      if(!h.size)this.complete();
      return;
    }
    if(!(value instanceof ArrayBuffer)||!this.inbound||value.byteLength>CHUNK||this.inbound.offset+value.byteLength>this.inbound.body.length)throw Error("Invalid peer binary chunk");
    this.inbound.body.set(new Uint8Array(value),this.inbound.offset);this.inbound.offset+=value.byteLength;
    if(this.inbound.offset===this.inbound.body.length)this.complete();
  }
  private complete(){
    const {head,body}=this.inbound!;this.inbound=undefined;
    if(this.handler){
      this.processing=true;
      this.requests=this.requests.then(async()=>{
        const result=await this.handler!({url:new URL(head.name!,this.base).href,method:head.method!,headers:head.headers,body:body.length?body.buffer as ArrayBuffer:undefined});
        await this.transmit({type:"response",id:head.id,status:result.status,headers:permittedHeaders(result.headers),size:result.arrayBuffer.byteLength},result.arrayBuffer);
      }).catch(e=>this.close(Error(String(e)))).finally(()=>{this.processing=false;});
    }else{
      const p=this.pending;if(!p||p.id!==head.id)throw Error("Invalid response ID");this.pending=undefined;cancelTimeout(p.timer);
      p.resolve(response(head.status!,head.headers,body.buffer as ArrayBuffer));
    }
  }
  private transmit(head:RpcHeader,body?:ArrayBuffer){
    const job=this.sends.catch(()=>{}).then(async()=>{
      if(this.closed||this.channel.readyState!=="open")throw Error("Peer channel not open");
      if(head.size>this.max())throw Error("Peer body too large");
      this.channel.send(JSON.stringify(head));
      for(let offset=0;offset<head.size;offset+=CHUNK){
        const until=Date.now()+30000;
        while(this.channel.bufferedAmount>512*1024){if(this.channel.readyState!=="open"||Date.now()>until)throw Error("Peer transfer timed out");await pause(10);}
        this.channel.send(body!.slice(offset,Math.min(head.size,offset+CHUNK)));
      }
    });
    this.sends=job;return job;
  }
  request(req:HttpRequest):Promise<HttpResponse>{
    if(this.handler)throw Error("Host channel cannot initiate requests");
    const job=this.requests.catch(()=>{}).then(()=>new Promise<HttpResponse>((resolve,reject)=>{
      const id=crypto.randomUUID(),name=new URL(req.url).pathname.split("/").pop()!;
      const timer=scheduleTimeout(()=>this.close(Error("Peer request timed out")),180000);
      this.pending={id,resolve,reject,timer};
      void this.transmit({type:"request",id,name,method:req.method,headers:permittedHeaders(req.headers),size:req.body?.byteLength??0},req.body).catch(e=>this.close(Error(String(e))));
    }));
    this.requests=job.then(()=>{},()=>{});return job;
  }
  close(error=Error("Peer connection closed")){
    if(this.closed)return;this.closed=true;
    if(this.pending){cancelTimeout(this.pending.timer);this.pending.reject(error);this.pending=undefined;}
    this.channel.close();this.inbound=undefined;
  }
}
export type PeerConfig={url:string;allowHttp:boolean;username:string;password:string;role:"host"|"client";stun:string;relayOnly?:boolean;topology?:"single"|"replicated";device?:string;maxBody?:()=>number};
export function peerIceConfiguration(stun:string,relayOnly:boolean,issued:unknown):RTCConfiguration{
  stun=stun.trim();
  if(stun&&!/^stuns?:[a-zA-Z0-9.:[\]_-]+$/.test(stun))throw Error("Invalid STUN URL");
  const iceServers:RTCIceServer[]=stun?[{urls:stun}]:[];
  if(issued!==undefined){
    if(!isList(issued)||issued.length>8)throw Error("Invalid TURN configuration");
    for(const server of issued){
      if(!isRecord(server))throw Error("Invalid TURN server");
      const urls=isList(server.urls)?server.urls:[server.urls];
      if(urls.length<1||urls.length>8||!urls.every((u):u is string=>isString(u)&&u.length<=256&&/^turns?:[a-zA-Z0-9.:[\]_-]+(?:\?transport=(?:udp|tcp))?$/.test(u))||
        typeof server.username!=="string"||server.username.length>256||typeof server.credential!=="string"||server.credential.length>256)throw Error("Invalid TURN server");
      iceServers.push({urls,username:server.username,credential:server.credential});
    }
  }
  if(relayOnly&&!iceServers.some(server=>Array.isArray(server.urls)&&server.urls.some(url=>url.startsWith("turn"))))throw Error("Relay-only mode requires TURN on the signaling server");
  return {iceServers,iceTransportPolicy:relayOnly?"relay":"all"};
}
export class PeerLink{
  private ws?:WebSocket;
  private conns=new Map<string,{pc:RTCPeerConnection;rpc?:PeerRpc;ice:RTCIceCandidateInit[];ready:boolean;chain:Promise<void>}>();
  private connected?:PeerRpc;
  private advertised=new Map<string,string>();
  private reconnects=new Map<string,ReturnType<typeof scheduleTimeout>>();
  private closed=false;
  private retry?:ReturnType<typeof scheduleTimeout>;
  private turnRefresh?:ReturnType<typeof scheduleTimeout>;
  private active=false;
  private error="";
  private localId="";
  private authenticated=false;
  private rtc?:RTCConfiguration;
  private clientHandler?:Transport;
  setClientHandler(handler:Transport){this.clientHandler=handler;}
  constructor(readonly config:PeerConfig,private host?:Transport){}
  start(){if(this.closed||this.active)return;this.active=true;this.connect();}
  private connect(){
    if(this.closed)return;
    const socket=new WebSocket(realtimeUrl(this.config.url,this.config.allowHttp));this.ws=socket;
    socket.onopen=()=>socket.send(JSON.stringify({type:"auth",mode:"peer",role:this.config.role,topology:this.config.topology??"single",device:this.config.device,username:this.config.username,password:this.config.password}));
    socket.onmessage=e=>{void Promise.resolve().then(()=>{if(typeof e.data!=="string")throw Error("Invalid peer signal");return this.message(parseRecord(e.data));}).catch(err=>{this.error=String(err);console.warn("Compressed P2P",this.error);});};
    socket.onclose=e=>{
      if(this.ws!==socket||this.closed)return;
      cancelTimeout(this.turnRefresh);this.authenticated=false;this.reset();
      if(e.code===1008){this.error=this.error||"Peer authentication rejected";return;}
      this.retry=scheduleTimeout(()=>this.connect(),1500);
    };
    socket.onerror=()=>{this.error="Peer signaling connection failed";};
  }
  private reset(){
    for(const retry of this.reconnects.values())cancelTimeout(retry);this.reconnects.clear();
    this.advertised.clear();
    const conns=[...this.conns.values()];this.conns.clear();this.connected=undefined;
    for(const c of conns){c.rpc?.close();c.pc.close();}
  }
  private reconnectPeer(peer:string){
    if(this.closed||!this.authenticated||!this.advertised.has(peer)||this.reconnects.has(peer)||this.config.role!=="client")return;
    const retry=scheduleTimeout(()=>{this.reconnects.delete(peer);if(this.advertised.has(peer)&&this.authenticated)void this.offer(peer).catch(()=>this.reconnectPeer(peer));},1200);
    this.reconnects.set(peer,retry);
  }
  private signal(to:string,data:unknown){
    if(this.ws?.readyState!==1)throw Error("Signaling service disconnected");
    this.ws.send(JSON.stringify({type:"signal",to,data:JSON.stringify(data)}));
  }
  private connection(peer:string){
    let c=this.conns.get(peer);if(c)return c;
    if(!this.rtc)throw Error("Peer ICE configuration unavailable");
    const pc=new RTCPeerConnection(this.rtc);
    c={pc,ice:[],ready:false,chain:Promise.resolve()};this.conns.set(peer,c);
    pc.onicecandidate=e=>{if(e.candidate)try{this.signal(peer,{candidate:e.candidate.toJSON()});}catch{/* A closed signaling connection is recovered by its close handler. */}};
    pc.onconnectionstatechange=()=>{
      if(!["failed","closed"].includes(pc.connectionState)||this.conns.get(peer)!==c)return;
      this.conns.delete(peer);c.rpc?.close();if(this.connected===c.rpc)this.connected=undefined;pc.close();
      if(this.config.topology==="replicated")this.reconnectPeer(peer);
      else if(this.config.role==="client"&&this.ws?.readyState===1&&!this.closed)this.ws.close(4000,"Reconnect peer");
    };
    if(this.config.role==="host")pc.ondatachannel=e=>{if(e.channel.label!=="compressed-sync-v1"||c.rpc){e.channel.close();return;}c.rpc=new PeerRpc(e.channel,this.config.url,this.clientHandler??this.host,this.config.maxBody);};
    return c;
  }
  private async offer(peer:string){
    if(this.conns.has(peer)||peer===this.localId)return;
    const c=this.connection(peer),channel=c.pc.createDataChannel("compressed-sync-v1",{ordered:true});
    c.rpc=new PeerRpc(channel,this.config.url,undefined,this.config.maxBody);
    channel.addEventListener("open",()=>{this.connected=c.rpc;this.error="";});
    const offer=await c.pc.createOffer();await c.pc.setLocalDescription(offer);this.signal(peer,{description:c.pc.localDescription});
  }
  private async message(msg:DataRecord){
    if(msg.type==="error"){this.error=isString(msg.message)?msg.message:"Peer signaling rejected";return;}
    if(msg.type==="peer-hello"){
      this.rtc=peerIceConfiguration(this.config.stun,!!this.config.relayOnly,msg.iceServers);
      cancelTimeout(this.turnRefresh);
      const expiries=(this.rtc.iceServers??[]).flatMap(server=>{
        const match=/^(\d{10,}):/.exec(server.username??"");
        return match?[Number(match[1])*1000]:[];
      }).filter(Number.isFinite);
      if(expiries.length){
        const remaining=Math.min(...expiries)-Date.now();
        // Reauthenticate before the REST credential expires. Stagger
        // replica sessions so all storage devices do not rotate together.
        this.turnRefresh=scheduleTimeout(()=>{if(!this.closed&&this.ws?.readyState===1)this.ws.close(4000,"Renew TURN credential");},Math.max(10000,remaining-Math.min(120000,remaining/4)-Math.random()*15000));
      }
      if(this.config.topology==="replicated"&&msg.topology!=="replicated")throw Error("Upgrade the P2P signaling service for replicated mode");
      if(!isString(msg.peer))throw Error("Invalid peer identity");
      this.localId=msg.peer;this.error="";this.authenticated=true;
      if(this.config.role==="client"){
        if(this.config.topology==="replicated"){
          for(const host of isList(msg.hosts)?msg.hosts:[])this.advertise(host);
        }else if(isString(msg.host)&&msg.host)await this.offer(msg.host);
      }
      return;
    }
    if(msg.type==="peer-host"){
      if(!isString(msg.peer))return;
      if(this.config.role==="client"){
        if(this.config.topology==="replicated")this.advertise(msg);
        else await this.offer(msg.peer);
      }return;
    }
    if(msg.type==="peer-left"){
      if(!isString(msg.peer))return;
      this.advertised.delete(msg.peer);
      const timer=this.reconnects.get(msg.peer);if(timer)cancelTimeout(timer);this.reconnects.delete(msg.peer);
      const c=this.conns.get(msg.peer);if(c){this.conns.delete(msg.peer);c.rpc?.close();c.pc.close();if(this.connected===c.rpc)this.connected=undefined;}return;
    }
    if(msg.type!=="signal"||!isString(msg.from)||!isString(msg.data))return;
    if(this.config.topology==="replicated"&&this.config.role==="client"&&!this.advertised.has(msg.from))return;
    const data=parseRecord(msg.data),from=msg.from,c=this.connection(from);
    c.chain=c.chain.then(async()=>{
      if(data.description){
        if(!isRecord(data.description)||(data.description.type!=="offer"&&data.description.type!=="answer")||!isString(data.description.sdp))throw Error("Invalid SDP");
        await c.pc.setRemoteDescription({type:data.description.type,sdp:data.description.sdp});c.ready=true;
        for(const candidate of c.ice.splice(0))await c.pc.addIceCandidate(candidate);
        if(data.description.type==="offer"){const answer=await c.pc.createAnswer();await c.pc.setLocalDescription(answer);this.signal(from,{description:c.pc.localDescription});}
      }else if(data.candidate){
        const raw=data.candidate;if(!isRecord(raw)||!isString(raw.candidate))throw Error("Invalid ICE candidate");
        const candidate:RTCIceCandidateInit={candidate:raw.candidate};
        if(raw.sdpMid===null||isString(raw.sdpMid))candidate.sdpMid=raw.sdpMid;
        if(raw.sdpMLineIndex===null||typeof raw.sdpMLineIndex==="number")candidate.sdpMLineIndex=raw.sdpMLineIndex;
        if(raw.usernameFragment===null||isString(raw.usernameFragment))candidate.usernameFragment=raw.usernameFragment;
        if(c.ready)await c.pc.addIceCandidate(candidate);else c.ice.push(candidate);
      }
    }).catch(e=>{this.error=String(e);c.pc.close();});
    await c.chain;
  }
  private advertise(host:unknown){
    if(!isRecord(host)||!isString(host.peer)||!isString(host.device)||!(/^[a-f0-9-]{36}$/.test(host.device))||host.device===this.config.device)return;
    this.advertised.set(host.peer,host.device);
    const peer=host.peer;void this.offer(peer).catch(()=>this.reconnectPeer(peer));
  }
  async waitAuthenticated(){
    this.start();const until=Date.now()+15000;
    while(!this.authenticated&&Date.now()<until&&!this.closed){if(this.error&&this.ws?.readyState===3)throw Error(this.error);await pause(100);}
    if(!this.authenticated)throw Error(this.error||"P2P signaling service unavailable");
  }
  async replicaConnections(minimum=0,waitPending=false){
    await this.waitAuthenticated();
    const until=Date.now()+15000;
    do{
      const found=new Map<string,Transport>();
      for(const [peer,c] of this.conns){
        const device=this.advertised.get(peer);
        if(device&&c.rpc?.channel.readyState==="open")found.set(device,req=>c.rpc!.request(req));
      }
      if(found.size>=Math.max(minimum,waitPending?new Set(this.advertised.values()).size:0)||Date.now()>=until)return found;
      if(this.closed||!this.authenticated)throw Error("P2P signaling disconnected");
      await pause(100);
    }while(!this.closed);
    throw Error("P2P signaling disconnected");
  }
  async transport(req:HttpRequest){
    this.start();
    const until=Date.now()+15000;
    if(this.config.role==="host"){while(!this.authenticated&&Date.now()<until&&!this.closed){if(this.error&&this.ws?.readyState===3)throw Error(this.error);await pause(100);}if(!this.authenticated||!this.host)throw Error(this.error||"Host signaling service unavailable");return this.host(req);}
    while(!this.connected&&Date.now()<until&&!this.closed){if(this.error&&this.ws?.readyState===3)throw Error(this.error);await pause(100);}
    if(!this.connected)throw Error(this.error||"No P2P host connection. Check host availability and LAN/STUN/TURN configuration.");
    return this.connected.request(req);
  }
  close(){this.closed=true;cancelTimeout(this.retry);cancelTimeout(this.turnRefresh);this.ws?.close(1000,"Peer service stopped");this.reset();}
}
