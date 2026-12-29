import {parseRecord,isSafeInteger,isInteger,isString,type DataRecord} from "./data-validation.ts";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import * as Y from "yjs";
import {encodeCollaborationSnapshot} from "./collaboration-state.ts";
import {Awareness,applyAwarenessUpdate,encodeAwarenessUpdate,removeAwarenessStates} from "y-protocols/awareness";
import {normalizeRemoteUrl,sha256,textBytes} from "./sync-model.ts";
import {applyTextDiffToYText,normalizeLineEndings,validateNoteText} from "./note-integrity.ts";
import {mergeNoteText} from "./sync-text.ts";

import {CLIENT_COLLAB_PROTOCOL,IncompatibleProtocolError,classifyCollabRejection} from "./protocol-compat.ts";

export const COLLAB_PROTOCOL_VERSION=CLIENT_COLLAB_PROTOCOL;
const TEXT_KEY="markdown";
const META_MAP="compressed-meta-v1";
const PROJECTION_MAP="compressed-markdown-projections-v1";
const LEGACY_UPDATE_LIMIT=8*1024*1024;
const MAX_UPDATE=32*1024*1024;
const MAX_RESPONSE_LENGTH=Math.ceil((MAX_UPDATE+28)/3)*4+1024;

const bytes=(a:Uint8Array)=>Uint8Array.from(a).buffer;
function b64(a:Uint8Array){let s="";for(let i=0;i<a.length;i+=16384)s+=String.fromCharCode(...a.subarray(i,i+16384));return btoa(s);}
function un64(value:string,limit:number){
  if(value.length>Math.ceil((limit+28)/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))throw Error("Invalid encrypted frame");
  const decoded=atob(value),result=new Uint8Array(decoded.length);
  for(let i=0;i<decoded.length;i++)result[i]=decoded.charCodeAt(i);
  return result;
}
export function realtimeUrl(value:string,allowHttp:boolean){
  const url=new URL(normalizeRemoteUrl(value,allowHttp));
  if(!/^\/vault\/[a-zA-Z0-9_-]{1,80}\/$/.test(url.pathname))throw Error("Real-time service must be a dedicated /vault/<name>/ URL");
  url.protocol=url.protocol==="https:"?"wss:":"ws:";url.pathname+="realtime";return url.href;
}

export type RealtimeConfig={
  url:string;
  allowHttp:boolean;
  username:string;
  password:string;
  passphrase:string;
  document:string;
  displayName:string;
  publishedHash?:string;
  hintPath?:string;
};
export interface CollabCache{read():Promise<string|undefined>;write(data:string):Promise<void>;}

const ROOM_CRYPTO_CACHE_LIMIT=64;
const roomCryptoCache=new Map<string,RoomCrypto>();
export function clearRoomCryptoCache(){roomCryptoCache.clear();}

export class RoomCrypto {
  private constructor(readonly room:string,private key:CryptoKey){}
  static async create(config:RealtimeConfig){
    if(config.passphrase.length<12)throw Error("Collaboration encryption passphrase must have at least 12 characters");
    // Scope room identity to the logical namespace, not a device-specific host URL.
    const namespace=new URL(realtimeUrl(config.url,config.allowHttp)).pathname;
    const salt=textBytes("compressed-realtime-v1:"+namespace+":"+config.document);
    // Cache derived room keys by SHA-256 of salt + passphrase so reopening or
    // retrying notes never re-runs 600k-iteration PBKDF2 unnecessarily.
    const cacheKey=await sha256(textBytes("compressed-realtime-v1:"+namespace+"\0"+config.document+"\0"+config.passphrase));
    const cached=roomCryptoCache.get(cacheKey);
    if(cached){
      roomCryptoCache.delete(cacheKey);
      roomCryptoCache.set(cacheKey,cached);
      return cached;
    }
    const root=await crypto.subtle.importKey("raw",textBytes(config.passphrase),"PBKDF2",false,["deriveBits"]);
    const material=await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},root,512);
    const room=await sha256(material.slice(0,32)),key=await crypto.subtle.importKey("raw",material.slice(32),{name:"AES-GCM"},false,["encrypt","decrypt"]);
    new Uint8Array(material).fill(0);
    const cryptoInstance=new RoomCrypto(room,key);
    if(roomCryptoCache.size>=ROOM_CRYPTO_CACHE_LIMIT){
      const oldest=roomCryptoCache.keys().next().value;
      if(oldest!==undefined)roomCryptoCache.delete(oldest);
    }
    roomCryptoCache.set(cacheKey,cryptoInstance);
    return cryptoInstance;
  }
  async seal(data:Uint8Array,purpose:"update"|"awareness"|"cache"){
    if(data.byteLength>MAX_UPDATE)throw Error("Collaboration state exceeds 32 MiB");
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:textBytes(this.room+":"+purpose)},this.key,bytes(data)));
    const joined=new Uint8Array(12+cipher.length);joined.set(iv);joined.set(cipher,12);return b64(joined);
  }
  async open(value:string,purpose:"update"|"awareness"|"cache",limit=MAX_UPDATE){
    const encrypted=un64(value,limit);
    if(encrypted.length<28||encrypted.length>limit+28)throw Error("Invalid collaboration frame length");
    return new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:encrypted.subarray(0,12),additionalData:textBytes(this.room+":"+purpose)},this.key,bytes(encrypted.subarray(12))));
  }
}

const REMOTE=Symbol("remote"),CACHE=Symbol("cache"),PROJECTION=Symbol("projection"),LOCAL_EDIT=Symbol("local-edit");
const canonical=(value:string)=>normalizeLineEndings(value).trimEnd();
const projectionHash=(value:string)=>sha256(textBytes(canonical(value)));

type Status="connecting"|"waiting"|"online"|"offline"|"error"|"closed";
export type ConnectionPhase="prepare"|"connect"|"authenticate"|"replay"|"waiting"|"bootstrap"|"online";
export type ConnectionFailure="connect"|"authenticate"|"replay"|"waiting"|"bootstrap"|"interrupted";
type ConnectionTiming={connect:number;authenticate:number;progress:number;retry:number;maxRetry:number};
const connectionTiming:ConnectionTiming={connect:20000,authenticate:20000,progress:45000,retry:1000,maxRetry:30000};
type WSLike=Pick<WebSocket,"readyState"|"send"|"close"|"onopen"|"onmessage"|"onerror"|"onclose">;
type SocketFactory=(url:string)=>WSLike;
type TextChangeListener=(markdown:string,meta:{fromUndo:boolean})=>void;

export class CollaborationSession {
  readonly doc=new Y.Doc();
  readonly text:Y.Text=this.doc.getText(TEXT_KEY);
  readonly awareness=new Awareness(this.doc);
  readonly undoManager:Y.UndoManager;
  readonly listeners=new Set<()=>void>();
  private readonly textListeners=new Set<TextChangeListener>();
  private readonly meta=this.doc.getMap<number>(META_MAP);
  private readonly projections=this.doc.getMap<number>(PROJECTION_MAP);
  private history={undo:false,redo:false};
  status:Status="connecting";
  phase:ConnectionPhase="prepare";
  connectionFailure?:ConnectionFailure;
  private watchdog?:ReturnType<typeof scheduleTimeout>;
  error="";
  initialized=false;
  adopted=false;
  hasMergedDraft=false;
  draftConnected=false;
  private latestDraft?:string;
  private recordedDraft?:string;
  failure="";
  suspendOnFailure=false;
  protocolIncompatible?:"upgrade-server"|"upgrade-plugin";
  serverCollabProtocol?:number;
  private closed=false;
  closing=false;
  private batch:Uint8Array[]=[];
  private batchTimer?:ReturnType<typeof scheduleTimeout>;
  private batchBytes=0;
  private awarenessTimer?:ReturnType<typeof scheduleTimeout>;
  private awarenessSentAt=0;
  private lastAwarenessState="";
  private presencePublished=false;
  private rawInitialSource="";
  private initialSource="";
  private initialHash="";
  private acceptedSource=false;
  sourceMismatch=false;
  onSourceMismatch?:(markdown:string)=>Promise<void>;
  private latestProjection?:string;
  private recordedProjection?:string;
  private projectionTimer?:ReturnType<typeof scheduleTimeout>;
  private socket?:WSLike;
  private cipher?:RoomCrypto;
  private cache?:CollabCache;
  onDispose?:(confirmed:boolean)=>void;
  sequence=0;
  private sinceCompact=0;
  private updateLimit=LEGACY_UPDATE_LIMIT;
  private compactAfter=0;
  private pending=new Set<string>();
  private dirty=false;
  private bootstrapping=false;
  private provisionalSeed?:number;
  private ready=false;
  private cached?:Uint8Array;
  private replayFrames:Uint8Array[]=[];
  private replayBytes=0;
  private replayDoc?:Y.Doc;
  private wantReplay=false;
  private saveTimer?:ReturnType<typeof scheduleTimeout>;
  private retryTimer?:ReturnType<typeof scheduleTimeout>;
  private retry=1000;
  private writes=Promise.resolve();
  private saveSince?:number;
  private revision=0;
  private queuedRevision=-1;
  private sends=Promise.resolve();
  private receives=Promise.resolve();
  private remoteClients=new Map<string,number>();
  private statusChanged?:()=>void;
  private localError?:unknown;
  started=false;
  private readonly color:string;
  private readonly displayName:string;

  constructor(
    readonly config:RealtimeConfig,
    private cacheFactory?:(room:string)=>CollabCache,
    private socketFactory:SocketFactory=url=>new WebSocket(url),
    private timing:ConnectionTiming=connectionTiming,
  ){
    this.retry=this.timing.retry;
    this.color="#"+((this.doc.clientID*2654435761>>>0)&0x7f7f7f|0x404040).toString(16).padStart(6,"0");
    this.displayName=config.displayName.slice(0,80)||"Collaborator";
    this.undoManager=new Y.UndoManager(this.text,{trackedOrigins:new Set([LOCAL_EDIT])});
    const syncHistory=()=>this.setHistoryAvailability(this.undoManager.undoStack.length>0,this.undoManager.redoStack.length>0);
    this.undoManager.on("stack-item-added",syncHistory);
    this.undoManager.on("stack-item-updated",syncHistory);
    this.undoManager.on("stack-item-popped",syncHistory);
    this.undoManager.on("stack-cleared",syncHistory);
    this.doc.on("update",this.onDoc);
    this.text.observe(this.onTextObserved);
    this.awareness.on("update",this.onAwareness);
  }

  get markdown():string{return this.text.toJSON();}
  subscribe(fn:()=>void){this.listeners.add(fn);return()=>this.listeners.delete(fn);}
  onTextChange(listener:TextChangeListener){this.textListeners.add(listener);return()=>this.textListeners.delete(listener);}
  private emit(){for(const fn of this.listeners)fn();this.statusChanged?.();}
  private readonly onTextObserved=(_event:Y.YTextEvent,transaction:Y.Transaction)=>{
    if(this.closed||!this.editable)return;
    if(transaction.origin===LOCAL_EDIT||transaction.origin===PROJECTION)return;
    const value=this.text.toJSON();
    const fromUndo=transaction.origin instanceof Y.UndoManager;
    for(const listener of this.textListeners)listener(value,{fromUndo});
  };
  get historyAvailability(){return this.history;}
  setHistoryAvailability(undo:boolean,redo:boolean){
    if(this.history.undo!==undo||this.history.redo!==redo){
      this.history={undo,redo};
      this.emit();
    }
  }
  get members(){
    return [...this.awareness.getStates()].map(([id,state])=>({
      id,
      name:typeof state.name==="string"?state.name.slice(0,80):"",
      color:typeof state.color==="string"&&/^#[a-f0-9]{6}$/i.test(state.color)?state.color:"#888888",
      local:id===this.doc.clientID,
    })).filter(s=>s.name);
  }
  setFocus(focusing:boolean){
    if(this.closed)return;
    const prev=this.awareness.getLocalState()??{};
    if(prev.focusing===focusing&&prev.name===this.displayName&&prev.color===this.color)return;
    this.awareness.setLocalState({...prev,name:this.displayName,color:this.color,focusing});
  }
  adopt(){if(this.editable&&!this.adopted){this.adopted=true;this.draftConnected=false;this.emit();}}
  setDraftConnected(connected:boolean){if(this.draftConnected!==connected){this.draftConnected=connected;this.emit();}}
  recordDraftProjection(markdown:string){
    if(!this.editable||this.closed||this.latestDraft===markdown)return;
    this.latestDraft=markdown;
    this.scheduleProjectionRecord();
  }
  private scheduleProjectionRecord(){
    if(this.projectionTimer===undefined)this.projectionTimer=scheduleTimeout(()=>{
      this.projectionTimer=undefined;void this.rememberProjection().catch(e=>this.fail(e));
    },2000);
  }
  get confirmed(){return this.initialized&&!this.dirty&&!this.pending.size&&this.ready&&!this.localError;}
  get editable(){return this.initialized&&this.acceptedSource&&this.status!=="error"&&this.status!=="closed";}
  private setStatus(status:Status,error=""){if(this.status===status&&this.error===error)return;this.status=status;this.error=error;this.emit();}
  private current(socket:WSLike){return this.socket===socket&&!this.closed&&this.status!=="error";}
  private clearWatchdog(){cancelTimeout(this.watchdog);this.watchdog=undefined;}

  private progress(socket:WSLike,phase:Exclude<ConnectionPhase,"prepare"|"online">){
    if(!this.current(socket))return;
    this.clearWatchdog();
    if(this.phase!==phase){this.phase=phase;this.emit();}
    const timeout=phase==="connect"?this.timing.connect:phase==="authenticate"?this.timing.authenticate:this.timing.progress;
    this.watchdog=scheduleTimeout(()=>{
      if(!this.current(socket))return;
      this.retryConnection(socket,phase,"No progress during "+phase);
    },timeout);
  }

  private retryConnection(socket:WSLike,stage:ConnectionFailure,message:string){
    if(!this.current(socket))return;
    this.clearWatchdog();this.socket=undefined;
    socket.onopen=socket.onmessage=socket.onerror=socket.onclose=null;
    try{socket.close(4000,"Reconnect");}catch{/* browser may still be opening */}
    if(this.pending.size||this.batch.length)this.dirty=true;
    this.pending.clear();this.ready=false;this.clearBatch();this.clearAwareness();this.clearReplay();
    for(const client of this.remoteClients.values())removeAwarenessStates(this.awareness,[client],REMOTE);
    this.remoteClients.clear();
    this.connectionFailure=stage;
    this.setStatus("offline",message);
    cancelTimeout(this.retryTimer);
    this.retryTimer=scheduleTimeout(()=>{this.retryTimer=undefined;this.connect();},this.retry);
    this.retry=Math.min(this.timing.maxRetry,Math.max(this.timing.retry,this.retry*2));
  }

  async start(source:string,statusChanged:()=>void){
    if(this.started)throw Error("Collaboration room already has an editor");
    this.started=true;
    this.statusChanged=statusChanged;
    this.rawInitialSource=source;
    this.initialSource=normalizeLineEndings(source);
    this.awareness.setLocalState({name:this.displayName,color:this.color,focusing:true});
    try{
      this.initialHash=await projectionHash(this.initialSource);
      if(this.closed)return;
      this.cipher=await RoomCrypto.create(this.config);
      if(this.closed)return;
      this.cache=this.cacheFactory?.(this.cipher.room);
      const saved=await this.cache?.read();
      if(this.closed)return;
      if(saved)this.cached=await this.cipher.open(saved,"cache");
      if(!this.closed)this.connect();
    }catch(e){this.fail(e);}
  }

  applyLocalEdit(expectedBefore:string,nextMarkdown:string):{changed:boolean;markdown:string}{
    if(!this.editable||this.closed)throw Error("Collaboration session is not editable");
    const before=normalizeLineEndings(expectedBefore);
    const next=normalizeLineEndings(nextMarkdown);
    validateNoteText(next);
    const current=this.text.toJSON();
    if(current===next)return {changed:false,markdown:current};
    let target=next;
    if(current!==before){
      const merged=mergeNoteText(before,next,current,true);
      if(merged===undefined)throw Error("Local and remote edits overlap");
      target=merged;
    }
    let changed=false;
    this.doc.transact(()=>{
      changed=applyTextDiffToYText(this.text,current,target);
    },LOCAL_EDIT);
    const updated=this.text.toJSON();
    if(changed)this.recordProjection(updated);
    return {changed,markdown:updated};
  }

  undo():boolean{
    if(!this.editable||this.closed)return false;
    return !!this.undoManager.undo();
  }

  redo():boolean{
    if(!this.editable||this.closed)return false;
    return !!this.undoManager.redo();
  }

  private async retiredPublishedRevision(){
    if(!this.config.publishedHash||this.projections.has(this.initialHash))return false;
    const item=this.projections._map?.get(this.initialHash);
    return !!item?.deleted&&item.parent===this.projections&&item.parentSub===this.initialHash&&
      await sha256(textBytes(this.rawInitialSource))===this.config.publishedHash;
  }

  private async verifySource(socket?:WSLike,retired=false){
    if(this.acceptedSource)return;
    await Promise.resolve();
    if(this.closed||socket&&!this.current(socket))return;
    const known=retired||this.projections.has(this.initialHash);
    const projection=known?undefined:this.text.toJSON();
    if(!known&&canonical(projection??"")!==canonical(this.initialSource)){
      this.sourceMismatch=true;
      if(projection?.trim())await this.onSourceMismatch?.(projection);
      throw Error("The local Markdown does not match a recorded collaboration revision. The local file has been preserved; reconcile the file and room before joining.");
    }
    this.acceptedSource=true;
    if(!this.projections.has(this.initialHash))this.doc.transact(()=>{this.projections.set(this.initialHash,Date.now());},PROJECTION);
  }

  recordProjection(markdown:string){
    if(!this.acceptedSource||this.closed||this.latestProjection===markdown)return;
    this.latestProjection=markdown;this.scheduleProjectionRecord();
  }

  private async rememberProjection(){
    if(this.closed||!this.acceptedSource)return;
    const value=this.latestProjection,draft=this.latestDraft;
    const hashes:string[]=[];
    if(value!==undefined&&value!==this.recordedProjection){hashes.push(await projectionHash(value));this.recordedProjection=value;}
    if(draft!==undefined&&draft!==this.recordedDraft){hashes.push(await projectionHash(draft));this.recordedDraft=draft;}
    if(this.closed||!hashes.length)return;
    this.doc.transact(()=>{
      for(const hash of hashes)if(!this.projections.has(hash))this.projections.set(hash,Date.now());
      const entries=[...this.projections.entries()].filter(([key])=>!hashes.includes(key)&&key!==this.initialHash).sort(([a,x],[b,y])=>x-y||a.localeCompare(b));
      for(const [key] of entries.slice(0,Math.max(0,this.projections.size-512)))this.projections.delete(key);
    },PROJECTION);
  }

  private fail(error:unknown){
    if(error instanceof IncompatibleProtocolError&&!this.protocolIncompatible){
      this.protocolIncompatible=error.direction;
      this.serverCollabProtocol=error.actualProtocol;
    }
    this.abort(
      error instanceof Error?error.message:String(error),
      this.sourceMismatch||this.adopted||this.hasMergedDraft||!!this.protocolIncompatible,
    );
  }

  abort(message:string,suspend:boolean){
    if(this.closed)return;
    this.clearWatchdog();cancelTimeout(this.retryTimer);this.failure=message;this.suspendOnFailure=suspend;
    this.ready=false;this.closing=true;this.setStatus("error",message);
    this.socket?.close(4008,"Client error");
    queueMicrotask(()=>this.dispose());
  }

  private connect(){
    if(this.closed||this.status==="error")return;
    this.ready=false;this.sequence=0;this.pending.clear();this.sinceCompact=0;this.updateLimit=LEGACY_UPDATE_LIMIT;this.compactAfter=0;this.presencePublished=false;this.lastAwarenessState="";this.awarenessSentAt=0;this.clearAwareness();
    this.clearBatch();this.clearReplay();
    this.wantReplay=!!(this.cached||this.initialized||this.dirty);
    let socket:WSLike;
    try{socket=this.socketFactory(realtimeUrl(this.config.url,this.config.allowHttp));}catch(e){this.fail(e);return;}
    this.socket=socket;
    this.progress(socket,"connect");
    this.setStatus(this.initialized||this.connectionFailure?"offline":"connecting",this.connectionFailure?this.error:"");
    socket.onopen=()=>{
      if(!this.current(socket))return;
      this.progress(socket,"authenticate");
      try{
        this.send({
          type:"auth",
          mode:"collab",
          version:COLLAB_PROTOCOL_VERSION,
          largeUpdates:true,
          room:this.cipher!.room,
          username:this.config.username,
          password:this.config.password,
          ...(this.config.hintPath?{hintPath:this.config.hintPath}:{}),
        });
      }catch{this.retryConnection(socket,"authenticate","WebSocket disconnected during authentication");}
    };
    socket.onmessage=event=>{
      this.receives=this.receives.then(async()=>{
        if(!this.current(socket))return;
        if(typeof event.data!=="string"||event.data.length>MAX_RESPONSE_LENGTH)throw Error("Invalid collaboration response");
        await this.receive(parseRecord(event.data),socket);
      }).catch(e=>{if(this.current(socket))this.fail(e);});
    };
    socket.onerror=()=>{if(this.current(socket))this.retryConnection(socket,this.phase==="online"?"interrupted":this.phase==="prepare"?"connect":this.phase,"WebSocket connection interrupted");};
    socket.onclose=event=>{
      if(!this.current(socket))return;
      if(event.code===1008){
        void this.receives.then(()=>{
          if(!this.current(socket))return;
          const reason=event.reason||"Collaboration authentication or protocol rejected";
          if(!this.protocolIncompatible){
            const hit=classifyCollabRejection(reason,event.code);
            if(hit){
              this.protocolIncompatible=hit.direction;
              this.serverCollabProtocol=hit.serverCollabProtocol;
              this.fail(new IncompatibleProtocolError(hit.direction,"collaboration",{
                expectedProtocol:COLLAB_PROTOCOL_VERSION,
                actualProtocol:hit.serverCollabProtocol,
                message:reason,
              }));
              return;
            }
          }
          this.fail(Error(reason));
        });
        return;
      }
      this.retryConnection(socket,this.phase==="online"?"interrupted":this.phase==="prepare"?"connect":this.phase,"WebSocket closed before collaboration completed ("+event.code+")");
    };
  }

  private send(value:unknown){const ws=this.socket;if(!ws||ws.readyState!==1)throw Error("Real-time connection not open");ws.send(JSON.stringify(value));}

  private async receive(message:DataRecord,socket:WSLike){
    if(!this.current(socket))return;
    if(message.type==="error"){
      const msg=isString(message.message)?message.message:"Real-time server rejected request";
      const serverProto=typeof message.serverCollabProtocol==="number"?message.serverCollabProtocol:undefined;
      const code=typeof message.code==="string"?message.code:undefined;
      const hit=classifyCollabRejection(msg,1008,serverProto,code);
      if(hit){
        this.protocolIncompatible=hit.direction;
        this.serverCollabProtocol=hit.serverCollabProtocol;
        throw new IncompatibleProtocolError(hit.direction,"collaboration",{
          expectedProtocol:COLLAB_PROTOCOL_VERSION,
          actualProtocol:hit.serverCollabProtocol,
          serverVersion:typeof message.serverVersion==="string"?message.serverVersion:undefined,
          message:msg,
        });
      }
      throw Error(msg);
    }
    if(message.type==="hello"){
      if(message.version!==COLLAB_PROTOCOL_VERSION){
        const actual=typeof message.version==="number"?message.version:undefined;
        const direction=actual!==undefined&&actual>COLLAB_PROTOCOL_VERSION?"upgrade-plugin":"upgrade-server";
        this.protocolIncompatible=direction;
        this.serverCollabProtocol=actual;
        throw new IncompatibleProtocolError(direction,"collaboration",{
          expectedProtocol:COLLAB_PROTOCOL_VERSION,
          actualProtocol:actual,
          message:direction==="upgrade-plugin"
            ?"Update the plugin to collaboration protocol "+(actual??"newer")
            :"Upgrade the collaboration service to protocol 3",
        });
      }
      if(message.largeUpdates===true)this.updateLimit=MAX_UPDATE;
      this.progress(socket,"replay");return;
    }
    if(message.type==="waiting"){this.progress(socket,"waiting");this.setStatus("waiting");return;}
    if(message.type==="bootstrap"){
      this.progress(socket,"bootstrap");this.clearReplay();this.bootstrapping=true;
      try{
        if(this.cached){
          Y.applyUpdate(this.doc,this.cached,CACHE);this.cached=undefined;
          if(this.meta.get("v")!==COLLAB_PROTOCOL_VERSION)throw Error("Cached collaboration room has an unsupported schema version");
          await this.verifySource(socket);
        }else if(this.meta.get("v")!==COLLAB_PROTOCOL_VERSION){
          this.provisionalSeed=this.doc.clientID;
          this.doc.transact(()=>{
            this.meta.set("v",COLLAB_PROTOCOL_VERSION);
            if(this.initialSource)this.text.insert(0,this.initialSource);
            this.projections.set(this.initialHash,Date.now());
          },PROJECTION);
          this.acceptedSource=true;
        }else await this.verifySource(socket);
        if(!this.current(socket))return;
        this.dirty=true;this.queueUpdate(encodeCollaborationSnapshot(this.doc),true);
      }finally{this.bootstrapping=false;}
      return;
    }
    if(message.type==="update"){
      if(!isSafeInteger(message.seq)||message.seq<=this.sequence||(this.sequence&&message.seq!==this.sequence+1))throw Error("Collaboration sequence mismatch");
      if(!this.ready)this.progress(socket,"replay");
      if(!isString(message.data))throw Error("Invalid collaboration payload");
      const update=await this.cipher!.open(message.data,"update",this.updateLimit);if(!this.current(socket))return;
      if(!this.initialized&&this.sequence===0&&this.provisionalSeed!==undefined&&
        !Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update)).has(this.provisionalSeed)){
        this.abort("Another collaborator initialized the room during reconnect; retrying with the retained local draft.",false);return;
      }
      if(this.ready)Y.applyUpdate(this.doc,update,REMOTE);
      else{
        this.replayBytes+=update.byteLength;
        if(this.replayBytes>96*1024*1024)throw Error("Collaboration history exceeds the server log limit");
        if(this.wantReplay){this.replayDoc??=new Y.Doc();Y.applyUpdate(this.replayDoc,update);}
        else this.replayFrames.push(update);
      }
      this.sequence=message.seq;this.sinceCompact++;return;
    }
    if(message.type==="ready"){
      if(message.seq!==this.sequence)throw Error("Collaboration replay incomplete");
      this.progress(socket,"replay");
      const received=this.replayDoc?Y.encodeStateAsUpdate(this.replayDoc):undefined;
      if(received)Y.applyUpdate(this.doc,received,REMOTE);
      else if(this.replayFrames.length)this.doc.transact(()=>{
        for(const frame of this.replayFrames)Y.applyUpdate(this.doc,frame,REMOTE);
      },REMOTE);
      this.replayFrames=[];
      const retired=!this.acceptedSource&&await this.retiredPublishedRevision();
      if(!this.current(socket))return;
      if(this.cached){
        if(!received||received.length!==this.cached.length||!this.cached.every((byte,i)=>byte===received[i])){
          Y.applyUpdate(this.doc,this.cached,CACHE);this.dirty=true;
        }
        this.cached=undefined;
      }
      if(this.meta.get("v")!==COLLAB_PROTOCOL_VERSION)throw Error("Collaboration replay contains an unsupported or empty room schema");
      await this.verifySource(socket,retired);
      if(!this.current(socket))return;
      this.clearWatchdog();this.retry=this.timing.retry;this.connectionFailure=undefined;this.phase="online";
      this.ready=true;this.initialized=true;this.provisionalSeed=undefined;
      if(this.dirty&&!this.pending.size){
        const state=encodeCollaborationSnapshot(this.doc),replay=this.replayDoc;
        if(replay&&received){
          if(state.byteLength===received.byteLength&&state.every((byte,i)=>byte===received[i]))this.dirty=false;
          else this.queueUpdate(Y.diffUpdate(state,Y.encodeStateVector(replay)));
        }else this.queueUpdate(state);
      }
      this.clearReplay();
      this.setStatus("online");this.publishAwareness();this.scheduleSave();this.maybeCompact(false);return;
    }
    if(message.type==="ack"){
      if(!isString(message.id)||!this.pending.delete(message.id)||!isSafeInteger(message.seq)||message.seq!==this.sequence+1)throw Error("Invalid update acknowledgment");
      this.sequence=message.seq;this.sinceCompact++;
      if(!this.ready)this.progress(socket,"bootstrap");
      if(!this.pending.size&&!this.batch.length)this.dirty=false;
      this.maybeCompact(message.compactSoon===true);this.emit();return;
    }
    if(message.type==="compacted"){
      this.compactAfter=0;
      this.sinceCompact=isSafeInteger(message.seq)?Math.max(0,this.sequence-message.seq):0;
      return;
    }
    if(message.type==="compact-retry"){this.sinceCompact=128;return;}
    if(message.type==="awareness"){
      if(typeof message.peer!=="string"||!isInteger(message.client)||message.client===this.doc.clientID)return;
      if(!isString(message.data))throw Error("Invalid collaboration payload");
      const update=await this.cipher!.open(message.data,"awareness",65536);if(!this.current(socket))return;
      const decoded=decodeAwarenessIds(update);
      if(decoded.length!==1||decoded[0]!==message.client)throw Error("Invalid awareness identity");
      const firstPeer=this.remoteClients.size===0;
      this.remoteClients.set(message.peer,message.client);
      applyAwarenessUpdate(this.awareness,update,REMOTE);
      if(firstPeer){this.flushBatch();this.publishAwareness(true);}
      this.emit();return;
    }
    if(message.type==="left"&&isString(message.peer)){
      const id=this.remoteClients.get(message.peer);
      if(id!==undefined){this.remoteClients.delete(message.peer);removeAwarenessStates(this.awareness,[id],REMOTE);this.emit();}
    }
  }

  private onDoc=(update:Uint8Array,origin:unknown)=>{
    if(this.closed)return;
    this.revision++;this.scheduleSave();
    if(origin===REMOTE||origin===CACHE||this.bootstrapping)return;
    this.dirty=true;
    if(this.ready){
      if(this.batchBytes+update.byteLength>512*1024)this.flushBatch();
      this.batch.push(update);this.batchBytes+=update.byteLength;
      if(this.batch.length>=128||this.batchBytes>=512*1024)this.flushBatch();
      else if(this.batchTimer===undefined)this.batchTimer=scheduleTimeout(()=>this.flushBatch(),this.remoteClients.size?45:1800);
    }
  };

  private clearReplay(){this.replayFrames=[];this.replayBytes=0;this.wantReplay=false;this.replayDoc?.destroy();this.replayDoc=undefined;}
  private clearBatch(){cancelTimeout(this.batchTimer);this.batchTimer=undefined;this.batch=[];this.batchBytes=0;}
  private flushBatch(){
    const batch=this.batch;this.clearBatch();
    if(batch.length&&this.ready&&!this.closed)this.queueUpdate(Y.mergeUpdates(batch));
  }
  private queueUpdate(update:Uint8Array,bootstrap=false){
    const socket=this.socket,id=crypto.randomUUID();
    this.pending.add(id);this.dirty=true;
    this.sends=this.sends.then(async()=>{
      if(this.closed||socket!==this.socket)return;
      if(update.byteLength>this.updateLimit)throw Error(this.updateLimit===LEGACY_UPDATE_LIMIT
        ?"This collaboration update exceeds 8 MiB. Update the collaboration service to sync it."
        :"This collaboration update exceeds 32 MiB.");
      const data=await this.cipher!.seal(update,"update");
      if(this.closed||socket!==this.socket)return;
      if(socket?.readyState!==1||!bootstrap&&!this.ready){this.pending.delete(id);this.dirty=true;return;}
      try{this.send({type:"update",id,data});}catch{if(socket&&this.current(socket))this.retryConnection(socket,"interrupted","WebSocket disconnected while sending update");}
    }).catch(e=>{if(socket&&this.current(socket))this.fail(e);});
  }
  private maybeCompact(compactSoon:boolean){
    if(this.sequence<this.compactAfter||(!compactSoon&&this.sinceCompact<256)||
      this.pending.size||this.batch.length||!this.ready)return;
    const seq=this.sequence,socket=this.socket,update=encodeCollaborationSnapshot(this.doc);
    if(update.byteLength>this.updateLimit){this.compactAfter=seq+128;return;}
    this.compactAfter=seq+16;
    this.sends=this.sends.then(async()=>{
      if(socket!==this.socket||!this.ready||seq!==this.sequence)return;
      const data=await this.cipher!.seal(update,"update");
      if(socket===this.socket&&this.ready&&seq===this.sequence&&!this.pending.size&&!this.batch.length){
        try{this.send({type:"compact",seq,data});}
        catch{if(socket&&this.current(socket))this.retryConnection(socket,"interrupted","WebSocket disconnected while compacting");}
      }
    }).catch(()=>{/* A failed checkpoint can be retried at a later acknowledgment. */});
  }
  private onAwareness=({added,updated,removed}:{added:number[];updated:number[];removed:number[]},origin:unknown)=>{
    if(origin===REMOTE||this.closed)return;
    if([...added,...updated,...removed].includes(this.doc.clientID))this.scheduleAwareness();
    this.emit();
  };
  private clearAwareness(){cancelTimeout(this.awarenessTimer);this.awarenessTimer=undefined;}
  private scheduleAwareness(){
    if(!this.ready||this.closed||this.presencePublished&&!this.remoteClients.size)return;
    if(this.awarenessTimer===undefined)this.awarenessTimer=scheduleTimeout(()=>{
      this.awarenessTimer=undefined;this.publishAwareness();
    },Math.max(0,120-(Date.now()-this.awarenessSentAt)));
  }
  private publishAwareness(force=false){
    if(!this.ready||this.closed||!force&&this.presencePublished&&!this.remoteClients.size)return;
    this.clearAwareness();
    const state=JSON.stringify(this.awareness.getLocalState());
    if(!force&&this.presencePublished&&state===this.lastAwarenessState&&Date.now()-this.awarenessSentAt<12000)return;
    this.presencePublished=true;this.lastAwarenessState=state;this.awarenessSentAt=Date.now();
    const socket=this.socket,update=encodeAwarenessUpdate(this.awareness,[this.doc.clientID]);
    this.sends=this.sends.then(async()=>{
      const data=await this.cipher!.seal(update,"awareness");
      if(socket===this.socket&&this.ready){try{this.send({type:"awareness",client:this.doc.clientID,data});}catch{if(socket&&this.current(socket))this.retryConnection(socket,"interrupted","WebSocket disconnected while sending presence");}}
    }).catch(e=>{if(socket&&this.current(socket))this.fail(e);});
  }
  private scheduleSave(){
    if(!this.cache||!this.cipher||!this.initialized)return;
    const now=Date.now();
    this.saveSince??=now;
    cancelTimeout(this.saveTimer);
    this.saveTimer=scheduleTimeout(()=>void this.save(),Math.max(0,Math.min(900,4000-(now-this.saveSince))));
  }
  private async save(){
    if(!this.cache||!this.cipher||!this.initialized||!this.acceptedSource||this.sourceMismatch||this.meta.get("v")!==COLLAB_PROTOCOL_VERSION)return;
    cancelTimeout(this.saveTimer);this.saveTimer=undefined;this.saveSince=undefined;
    const revision=this.revision;
    if(this.queuedRevision===revision)return this.writes;
    const state=encodeCollaborationSnapshot(this.doc);
    this.queuedRevision=revision;
    this.writes=this.writes.catch(()=>{}).then(async()=>{await this.cache!.write(await this.cipher!.seal(state,"cache"));this.localError=undefined;}).catch(e=>{if(this.queuedRevision===revision)this.queuedRevision=-1;this.localError=e;this.emit();});
    await this.writes;
  }
  async flush(timeout=10000){
    cancelTimeout(this.projectionTimer);this.projectionTimer=undefined;
    await this.rememberProjection();this.flushBatch();
    const until=Date.now()+timeout;
    while((!this.initialized||this.dirty||this.pending.size||!this.ready)&&Date.now()<until&&this.status!=="error"&&!this.closed)await new Promise(r=>scheduleTimeout(r,25));
    await this.save();
    if(this.localError)throw this.localError instanceof Error?this.localError:Error(typeof this.localError==="string"?this.localError:"Local collaboration operation failed");
    if(!this.initialized||this.dirty||this.pending.size||!this.ready)throw Error("Collaboration changes are not confirmed by the server; reconnect before leaving");
  }
  detach(){
    if(this.closing||this.closed)return;
    this.closing=true;
    void this.flush(5000).catch(()=>{}).finally(()=>this.dispose());
  }
  dispose(){
    if(this.closed)return;
    const confirmed=this.confirmed;
    this.closed=true;this.closing=true;this.clearWatchdog();this.clearBatch();this.clearAwareness();this.clearReplay();this.statusChanged=undefined;cancelTimeout(this.retryTimer);cancelTimeout(this.saveTimer);cancelTimeout(this.projectionTimer);
    void this.save();this.awareness.setLocalState(null);this.socket?.close(1000,"Leaving");
    this.text.unobserve(this.onTextObserved);
    this.undoManager.destroy();
    this.awareness.destroy();
    this.doc.destroy();
    this.setStatus("closed");
    this.listeners.clear();
    this.textListeners.clear();
    this.onDispose?.(confirmed);
  }
}

function decodeAwarenessIds(value:Uint8Array){
  let at=0;const uint=()=>{let n=0,m=1;for(let i=0;i<6;i++){const b=value[at++];if(b===undefined)throw Error("Invalid awareness");n+=(b&127)*m;if(!(b&128))return n;m*=128;}throw Error("Invalid awareness");};
  const count=uint();if(count!==1)throw Error("Invalid awareness count");
  const id=uint();uint();const length=uint();if(at+length!==value.length)throw Error("Invalid awareness length");return [id];
}
