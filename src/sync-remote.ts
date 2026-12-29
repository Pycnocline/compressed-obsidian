import {parseRecord,isSafeInteger} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat.ts";
import {decodeText,defaultLimits,limitBytes,MAX_MANIFEST_BYTES,MAX_GC_OBJECTS,MAX_GC_BYTES,normalizeRemoteUrl,readManifest,sha256,textBytes,isHash,type Entry} from "./sync-model.ts";
export type HttpResponse={status:number;headers:Record<string,string>;arrayBuffer:ArrayBuffer};
export type HttpRequest={url:string;method:string;headers:Record<string,string>;body?:ArrayBuffer};
export type Transport=(request:HttpRequest)=>Promise<HttpResponse>;
export type Credentials={password:string;passphrase:string};
const bytes=(a:Uint8Array):ArrayBuffer=>a.slice().buffer;
const hex=(b:ArrayBuffer)=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,"0")).join("");
const unhex=(s:string)=>Uint8Array.from(s.match(/../g)??[],v=>parseInt(v,16));
const random=(n:number)=>crypto.getRandomValues(new Uint8Array(n));
function b64(b:ArrayBuffer){const a=new Uint8Array(b);let s="";for(let i=0;i<a.length;i+=16384)s+=String.fromCharCode(...a.subarray(i,i+16384));return btoa(s);}
function from64(s:string){return Uint8Array.from(atob(s),c=>c.charCodeAt(0)).buffer;}
type Head={version:1;salt:string;data:string};
export type RemoteState={salt:string;etag?:string;entries:Entry[];history?:string;created?:number;raw?:ArrayBuffer};
export class RemoteThrottle extends Error {constructor(readonly retryAt:number){super("Remote service rate limited requests. Retry after "+new Date(retryAt).toISOString()+".");}}
export class RemoteChanged extends Error {constructor(){super("Remote changed during synchronization. Run sync again; no remote changes were overwritten.");}}
class Cipher{
  private constructor(private aes:CryptoKey,private hmac:CryptoKey){}
  static async derive(passphrase:string,salt:string){
    if(passphrase.length<12)throw Error("Encryption passphrase must have at least 12 characters.");
    if(!/^[a-f0-9]{32}$/.test(salt))throw Error("Invalid remote encryption salt");
    const root=await crypto.subtle.importKey("raw",textBytes(passphrase),"PBKDF2",false,["deriveBits"]);
    const material=await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt:bytes(unhex(salt)),iterations:600000},root,512);
    const aes=await crypto.subtle.importKey("raw",material.slice(0,32),"AES-GCM",false,["encrypt","decrypt"]);
    const hmac=await crypto.subtle.importKey("raw",material.slice(32),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    new Uint8Array(material).fill(0);return new Cipher(aes,hmac);
  }
  async name(hash:string){return hex(await crypto.subtle.sign("HMAC",this.hmac,textBytes("blob:"+hash)));}
  async seal(data:ArrayBuffer,aad:string,contentAddressed=false){
    // The nonce is deterministic only for replicated content-addressed blobs.
    // A name is keyed to the verified SHA-256 of its plaintext, under a
    // repository-specific encryption key. Thus repeated nonce use is limited
    // to encryption of the same content, and equality is already exposed by
    // the opaque object name. Never use this mode for mutable metadata.
    const iv=contentAddressed?new Uint8Array(await crypto.subtle.sign("HMAC",this.hmac,textBytes("replica-nonce:"+aad))).slice(0,12):random(12),encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv:bytes(iv),additionalData:textBytes(aad)},this.aes,data);
    const result=new Uint8Array(12+encrypted.byteLength);result.set(iv);result.set(new Uint8Array(encrypted),12);return result.buffer;
  }
  async open(data:ArrayBuffer,aad:string){
    if(data.byteLength<28)throw Error("Invalid encrypted object");
    try{return await crypto.subtle.decrypt({name:"AES-GCM",iv:data.slice(0,12),additionalData:textBytes(aad)},this.aes,data.slice(12));}
    catch{throw Error("Remote encryption authentication failed (wrong passphrase or damaged data).");}
  }
}
/** WebDAV object repository. Remote collection must already exist.
 * A strongly tagged, conditional head is the only mutable remote object.
 * Immutable history and ciphertext blobs are uploaded before committing it. */
export class WebDavRepository {
  readonly url:string;
  private cipher?:Cipher;
  private salt?:string;
  private checked=false;
  private cachedHead?:RemoteState;
  private synchronizedEtag?:string;
  private trackSynchronized=false;
  private pendingSalt?:string;
  constructor(url:string,allowHttp:boolean,private username:string,private credentials:Credentials,private transport:Transport,private purpose:"sync"|"backup"="sync",private fileLimit:()=>number=()=>limitBytes(defaultLimits.maxFileMiB),private replicated=false){
    this.url=normalizeRemoteUrl(url,allowHttp);
  }
  private async request(name:string,method:string,body?:ArrayBuffer,headers:Record<string,string>={}){
    if(!/^[a-z0-9.-]+$/.test(name))throw Error("Invalid remote object name");
    const auth:Record<string,string>=this.username||this.credentials.password?{Authorization:"Basic "+b64(textBytes(this.username+":"+this.credentials.password))}:{};
    return this.transport({url:new URL(name,this.url).href,method,headers:{...auth,"Content-Type":"application/octet-stream","Cache-Control":"no-cache",...headers},body});
  }
  private expect(r:HttpResponse,codes:number[],action:string){if(!codes.includes(r.status))throw Error(action+" failed: HTTP "+r.status);}
  private etag(r:HttpResponse){const etag=Object.entries(r.headers).find(([k])=>k.toLowerCase()==="etag")?.[1];if(!etag||!/^"[^"]+"$/.test(etag))throw Error("Remote storage must return strong ETags for safe concurrent sync.");return etag;}
  /** Prove the endpoint actually enforces both conditional writes. A server
   * ignoring these headers cannot safely host this protocol. */
  async check(){
    if(this.checked)return;
    const name="probe-"+hex(bytes(random(16))),data=bytes(random(24)),replacement=bytes(random(24));
    let created=false;
    try{
      const create=await this.request(name,"PUT",data,{"If-None-Match":"*"});this.expect(create,[200,201,204],"Create WebDAV probe");created=true;
      const got=await this.request(name,"GET");this.expect(got,[200],"Read WebDAV probe");const tag=this.etag(got);
      if(await sha256(got.arrayBuffer)!==await sha256(data))throw Error("WebDAV probe content differs");
      this.expect(await this.request(name,"PUT",data,{"If-None-Match":"*"}),[412],"Conditional create");
      this.expect(await this.request(name,"PUT",replacement,{"If-Match":'"compressed-invalid-'+name+'"'}),[412],"Conditional update");
      this.expect(await this.request(name,"PUT",replacement,{"If-Match":tag}),[200,201,204],"Compare-and-swap update");
      const updated=await this.request(name,"GET");this.expect(updated,[200],"Read updated probe");if(await sha256(updated.arrayBuffer)!==await sha256(replacement)||this.etag(updated)===tag)throw Error("Conditional write did not update content and ETag");
      this.expect(await this.request(name,"PUT",data,{"If-Match":tag}),[412],"Reject a previously valid stale ETag");
      this.checked=true;
    }finally{if(created)await this.request(name,"DELETE").catch(()=>{});}
  }
  private async cryptoFor(salt:string){
    if(this.cipher&&this.salt===salt)return this.cipher;
    this.cipher=await Cipher.derive(this.credentials.passphrase,salt);this.salt=salt;return this.cipher;
  }
  trackAppliedVersions(){this.trackSynchronized=true;}
  acknowledgeAppliedVersion(){this.trackSynchronized=true;this.synchronizedEtag=this.cachedHead?.etag;}
  isAppliedVersion(etag:string){return (this.trackSynchronized?this.synchronizedEtag:this.cachedHead?.etag)===etag;}
  async changed():Promise<boolean>{
    const previous=this.trackSynchronized?this.synchronizedEtag:this.cachedHead?.etag;
    if(!previous)return true;
    const r=await this.request("head.json","HEAD",undefined,{"If-None-Match":previous});
    if(r.status===304)return false;
    if(r.status===200)return this.etag(r)!==previous;
    if(r.status===404)return true;
    if(r.status===405||r.status===501){const h=await this.head();return h.etag!==previous;}
    this.expect(r,[200],"Check remote version");return true;
  }
  async head():Promise<RemoteState>{
    const cached=this.cachedHead;
    const r=await this.request("head.json","GET",undefined,cached?.etag?{"If-None-Match":cached.etag}:{});
    if(r.status===304&&cached)return {...cached,entries:cached.entries.map(e=>({...e}))};
    if(r.status===404){
      this.cachedHead=undefined;
      const salt=this.pendingSalt??=hex(bytes(random(16)));
      await this.cryptoFor(salt);return {salt,entries:[]};
    }
    this.expect(r,[200],"Read remote manifest");
    if(r.arrayBuffer.byteLength>MAX_MANIFEST_BYTES*2)throw Error("Remote manifest too large");
    const envelope=JSON.parse(decodeText(r.arrayBuffer)) as Head;
    if(typeof envelope?.version==="number"&&Number.isInteger(envelope.version)&&envelope.version>1)throw new SchemaVersionError("remote-repository",envelope.version,1);
    if(envelope?.version!==1||typeof envelope.salt!=="string"||typeof envelope.data!=="string")throw Error("Unsupported remote repository");
    const cipher=await this.cryptoFor(envelope.salt),plain=decodeText(await cipher.open(from64(envelope.data),"manifest:v1:"+envelope.salt));
    const payload=parseRecord(plain);
    if((payload.kind??"sync")!==this.purpose)throw Error("Repository is configured for a different purpose (sync or backup)");
    const m=readManifest(plain),history=payload.previous;
    if(history!==undefined&&!isHash(history))throw Error("Invalid history identifier");
    const state={salt:envelope.salt,etag:this.etag(r),entries:m.entries,history,created:Number(payload.created)||0,raw:r.arrayBuffer};
    this.pendingSalt=undefined;this.cachedHead=state;return {...state,entries:state.entries.map(e=>({...e}))};
  }
  async putBlob(entry:Entry,data:ArrayBuffer,salt:string,internal=false){
    if(entry.size>(internal?MAX_MANIFEST_BYTES:this.fileLimit()))throw Error("File exceeds configured limit: "+entry.path);
    if(data.byteLength!==entry.size||await sha256(data)!==entry.hash)throw Error("Local blob verification failed: "+entry.path);
    const cipher=await this.cryptoFor(salt),name="b-"+await cipher.name(entry.hash);
    const existing=await this.request(name,"HEAD");
    if(existing.status===200)return;
    this.expect(existing,[404],"Check remote blob");
    const sealed=await cipher.seal(data,name,this.replicated);
    for(let attempt=0;;attempt++){
      const r=await this.request(name,"PUT",sealed,{"If-None-Match":"*"});
      if(r.status===409&&attempt<2)continue;
      this.expect(r,[200,201,204,412],"Upload encrypted blob");
      if(r.status===412){const check=await this.request(name,"HEAD");this.expect(check,[200],"Verify concurrent blob upload");}
      break;
    }
  }
  async getBlob(entry:Entry,salt:string,internal=false){
    if(entry.size>(internal?MAX_MANIFEST_BYTES:this.fileLimit()))throw Error("File exceeds configured limit: "+entry.path);
    const cipher=await this.cryptoFor(salt),name="b-"+await cipher.name(entry.hash);
    const info=await this.request(name,"HEAD");
    if(info.status===200){
      const declared=Object.entries(info.headers).find(([k])=>k.toLowerCase()==="content-length")?.[1];
      if(declared!==undefined&&Number(declared)!==entry.size+28)throw Error("Remote blob length mismatch");
    }else if(info.status!==405&&info.status!==501)this.expect(info,[200],"Check remote blob");
    const r=await this.request(name,"GET");this.expect(r,[200],"Download encrypted blob");
    if(r.arrayBuffer.byteLength!==entry.size+28)throw Error("Remote blob length mismatch");
    const data=await cipher.open(r.arrayBuffer,name);
    if(await sha256(data)!==entry.hash)throw Error("Remote blob hash mismatch");
    return data;
  }
  private async encodeHead(salt:string,entries:Entry[],created:number,history?:string){
    const cipher=await this.cryptoFor(salt);
    const plain=textBytes(JSON.stringify({version:1,...(this.purpose==="backup"?{kind:"backup"}:{}),entries,previous:history,created}));
    if(plain.byteLength>MAX_MANIFEST_BYTES)throw Error("Remote manifest too large");
    return textBytes(JSON.stringify({version:1,salt,data:b64(await cipher.seal(plain,"manifest:v1:"+salt))}));
  }
  async commit(previous:RemoteState,entries:Entry[]):Promise<void>{
    let history:string|undefined;
    if(previous.raw){history=await sha256(previous.raw);const stored=await this.request("h-"+history,"PUT",previous.raw,{"If-None-Match":"*"});this.expect(stored,[200,201,204,412],"Preserve remote history");}
    const created=Date.now(),body=await this.encodeHead(previous.salt,entries,created,history);
    const r=await this.request("head.json","PUT",body,previous.etag?{"If-Match":previous.etag}:{"If-None-Match":"*"});
    if(r.status===412||r.status===409)throw new RemoteChanged();
    this.expect(r,[200,201,204],"Commit encrypted manifest");
    // The response ETag is optional on PUT. Never infer an ETag from bytes.
    const tag=Object.entries(r.headers).find(([k])=>k.toLowerCase()==="etag")?.[1];
    this.pendingSalt=undefined;this.cachedHead=tag&&/^"[^"]+"$/.test(tag)?{salt:previous.salt,etag:tag,entries:entries.map(e=>({...e})),history,created,raw:body}:undefined;
  }
  async checkGc(){
    if(this.purpose!=="sync")throw Error("Remote history cleanup is supported only for sync repositories");
    const result=await this.request("gc","GET");
    this.expect(result,[200],"Check remote garbage collection permission");
    const info=parseRecord(decodeText(result.arrayBuffer));
    if(typeof info?.version==="number"&&Number.isInteger(info.version)&&info.version>1)throw new SchemaVersionError("remote-gc",info.version,1);
    if(info?.version!==1||!isSafeInteger(info.graceMs)||info.graceMs<0)throw Error("Unsupported remote garbage collection protocol");
  }
  async garbageCollect(keep:number,check:()=>void=()=>{}){
    if(!Number.isInteger(keep)||keep<1||keep>100)throw Error("Retain between 1 and 100 remote versions");
    await this.checkGc();check();const head=await this.head();
    if(!head.etag||!head.raw)return {retained:0,deleted:0,bytes:0};
    const versions=[head],ids:string[]=[];
    let previous=head.history;
    const seen=new Set<string>();
    while(previous&&versions.length<keep){
      check();if(seen.has(previous))throw Error("Remote history cycle");
      seen.add(previous);ids.push(previous);
      const v=await this.history(previous,head.salt);versions.push(v);previous=v.history;
    }
    const truncated=!!previous,objects=new Set<string>(),cipher=await this.cryptoFor(head.salt);
    const hashes=new Set<string>();
    for(const v of versions)for(const entry of v.entries){
      check();hashes.add(entry.hash);if(hashes.size+versions.length>MAX_GC_OBJECTS)throw Error("Remote garbage collection mark set exceeds limit");
    }
    for(const hash of hashes){check();objects.add("b-"+await cipher.name(hash));}
    let history=head.history;
    if(truncated){
      history=undefined;
      // Retained immutable versions get a fresh chain terminating at the
      // oldest retained version. Do not remove anything before head CAS.
      for(const v of versions.slice(1).reverse()){
        check();const raw=await this.encodeHead(v.salt,v.entries,v.created??0,history),id=await sha256(raw);
        const r=await this.request("h-"+id,"PUT",raw,{"If-None-Match":"*"});
        this.expect(r,[200,201,204,412],"Write compacted history");
        objects.add("h-"+id);history=id;
      }
    }else for(const id of ids)objects.add("h-"+id);
    check();
    const raw=await this.encodeHead(head.salt,head.entries,head.created??0,history);
    const body=textBytes(JSON.stringify({version:1,head:b64(raw),keep:[...objects].sort()}));
    if(body.byteLength>MAX_GC_BYTES)throw Error("Remote garbage collection request exceeds limit");
    const result=await this.request("gc","POST",body,{"If-Match":head.etag});
    if(result.status===412||result.status===409){this.cachedHead=undefined;throw new RemoteChanged();}
    this.expect(result,[200],"Remote garbage collection");
    this.cachedHead=undefined;
    const report=parseRecord(decodeText(result.arrayBuffer));
    if(!isSafeInteger(report.deleted)||report.deleted<0||!isSafeInteger(report.bytes)||report.bytes<0)throw Error("Invalid garbage collection result");
    return {retained:versions.length,deleted:report.deleted,bytes:report.bytes};
  }
  async history(id:string,salt:string):Promise<RemoteState>{
    if(!isHash(id))throw Error("Invalid history identifier");
    const r=await this.request("h-"+id,"GET");this.expect(r,[200],"Read remote history");
    if(r.arrayBuffer.byteLength>MAX_MANIFEST_BYTES*2||await sha256(r.arrayBuffer)!==id)throw Error("Damaged history");
    const h=JSON.parse(decodeText(r.arrayBuffer)) as Head;
    if(typeof h?.version==="number"&&Number.isInteger(h.version)&&h.version>1)throw new SchemaVersionError("remote-history",h.version,1);
    if(h.version!==1||h.salt!==salt)throw Error("Invalid history");
    const plain=decodeText(await (await this.cryptoFor(salt)).open(from64(h.data),"manifest:v1:"+salt)),manifest=readManifest(plain),payload=parseRecord(plain),previous=payload.previous;
    if((payload.kind??"sync")!==this.purpose)throw Error("Repository is configured for a different purpose (sync or backup)");
    if(previous!==undefined&&!isHash(previous))throw Error("Invalid history identifier");
    return {salt,entries:manifest.entries,history:previous,created:Number(payload.created)||0,raw:r.arrayBuffer};
  }
}
