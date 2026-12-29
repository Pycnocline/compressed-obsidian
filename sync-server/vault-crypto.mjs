import {createCipheriv,createDecipheriv,createHash,createHmac,pbkdf2 as pbkdf2Cb,randomBytes,randomUUID} from "node:crypto";
import {mkdir,open,readFile,readdir,rename,stat,unlink} from "node:fs/promises";
import {join} from "node:path";
import {promisify} from "node:util";

const pbkdf2=promisify(pbkdf2Cb);
const PBKDF2_ITERATIONS=600000;
const MAX_ENTRIES=150000;
const MAX_MANIFEST_BYTES=32*1024*1024;
const MAX_FILE_BYTES=512*1024*1024;
const MAX_UPDATE_BYTES=32*1024*1024;
const VAULT_CIPHER_CACHE_LIMIT=64;
const ROOM_CRYPTO_CACHE_LIMIT=256;
const VALID_NAMESPACE=/^[a-zA-Z0-9_-]{1,80}$/;
const VALID_HEX_KEY=/^[a-f0-9]{64}$/;
const VALID_SALT=/^[a-f0-9]{32}$/;
const VALID_HASH=/^[a-f0-9]{64}$/;
const COLLECTIBLE=/^[bh]-[a-f0-9]{64}$/;
const BASE64_RE=/^[A-Za-z0-9+/]+={0,2}$/;

export const INDEX_KEY="vault/Compressed Workspace/index.json";
export const NOTE_ROOT="Compressed Workspace/notes";

const missing=err=>err?.code==="ENOENT";

export class ConflictError extends Error{
  constructor(message="Remote head changed concurrently"){
    super(message);
    this.name="ConflictError";
    this.code="CONFLICT";
    this.status=409;
  }
}

export function sha256Hex(value){
  return createHash("sha256").update(value).digest("hex");
}

function lruGet(map,key){
  const hit=map.get(key);
  if(hit===undefined)return undefined;
  map.delete(key);
  map.set(key,hit);
  return hit;
}

function lruSet(map,key,value,limit){
  if(map.size>=limit){
    const oldest=map.keys().next().value;
    if(oldest!==undefined)map.delete(oldest);
  }
  map.set(key,value);
}

const vaultCipherCache=new Map();
const roomCryptoCache=new Map();

export function clearCryptoCaches(){
  vaultCipherCache.clear();
  roomCryptoCache.clear();
}

function hasControlCharacters(value){
  for(let i=0;i<value.length;i++){
    const code=value.charCodeAt(i);
    if(code<=0x1f||code===0x7f)return true;
  }
  return false;
}

export function portablePath(path){
  return typeof path==="string"&&path.length>0&&path.length<=4096&&path.split("/").every(s=>
    !!s&&s!=="."&&s!==".."&&!hasControlCharacters(s)&&!/[\\:*?"<>|]/.test(s)&&!/[ .]$/.test(s)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
  );
}

export function allowedConfig(relative,plugins=false){
  if(!portablePath(relative))return false;
  if(["app.json","appearance.json","hotkeys.json","core-plugins.json","core-plugins-migration.json"].includes(relative))return true;
  if(/^themes\/[^/.][^/]*\/(manifest\.json|theme\.css)$/.test(relative)||/^snippets\/[^/.][^/]*\.css$/.test(relative))return true;
  return plugins&&(relative==="community-plugins.json"||/^plugins\/(?!compressed-obsidian\/)[^/]+\/(manifest\.json|main\.js|styles\.css|data\.json)$/.test(relative));
}

function isPluginKey(path){
  const match=/^profiles\/([a-zA-Z0-9_-]{1,80})\/(metadata|settings)\.json$/.exec(path);
  return !!match;
}

export function validKey(path,plugins=false){
  if(!portablePath(path))return false;
  if(path.startsWith("vault/"))return !path.slice(6).split("/").some(s=>s.startsWith("."));
  return isPluginKey(path)||path.startsWith("config/")&&allowedConfig(path.slice(7),plugins);
}

export function validateEntries(value,plugins=false){
  if(!Array.isArray(value)||value.length>MAX_ENTRIES)throw Error("Invalid manifest entry count");
  const seen=new Set(),ids=new Set(),files=new Set(),folders=new Set(),entries=[];
  for(const item of value){
    if(!item||typeof item!=="object"||Array.isArray(item))throw Error("Invalid manifest entry");
    const {path,hash,size,id,room}=item;
    if(typeof path!=="string"||!validKey(path,plugins)||typeof hash!=="string"||!VALID_HASH.test(hash)||typeof size!=="number"||!Number.isSafeInteger(size)||size<0||size>MAX_FILE_BYTES){
      throw Error("Invalid manifest path or content size");
    }
    const key=path.normalize("NFC").toLowerCase();
    if(seen.has(key)||folders.has(key))throw Error("Duplicate or incompatible manifest path: "+path);
    const segments=key.split("/");
    for(let i=1;i<segments.length;i++){
      const parent=segments.slice(0,i).join("/");
      if(files.has(parent))throw Error("File/folder path collision: "+path);
      folders.add(parent);
    }
    seen.add(key);
    files.add(key);
    if(id!==undefined&&(typeof id!=="string"||!id||id.length>4096||hasControlCharacters(id)))throw Error("Invalid resource identity");
    if(typeof id==="string"){
      if(ids.has(id))throw Error("Duplicate resource identity: "+id);
      ids.add(id);
    }
    if(room!==undefined&&(typeof room!=="string"||!/^[0-9a-f]{32}$/.test(room)||!/^vault\/.*\.md$/i.test(path)))throw Error("Invalid collaboration room generation");
    entries.push({path,hash,size,...(typeof id==="string"?{id}:{}),...(typeof room==="string"?{room}:{})});
  }
  return entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}

async function writeFileAtomic(path,data){
  const tmp=path+".tmp-"+randomUUID();
  let handle;
  try{
    handle=await open(tmp,"wx",0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle=undefined;
    await rename(tmp,path);
  }finally{
    await handle?.close().catch(()=>{});
    await unlink(tmp).catch(e=>{if(!missing(e))throw e;});
  }
}

async function readTag(path,name){
  try{
    const s=await stat(path,{bigint:true});
    if(!s.isFile())throw Error("Object path occupied");
    if(name.startsWith("b-")||name.startsWith("h-"))return {tag:'"'+name+'"',size:Number(s.size)};
    const raw=await readFile(path);
    return {tag:'"'+sha256Hex(raw)+'"',size:Number(s.size),raw};
  }catch(e){
    if(missing(e))return null;
    throw e;
  }
}

export async function readRepositoryKey(root,namespace,{createIfEmpty=false}={}){
  if(!VALID_NAMESPACE.test(namespace))throw Object.assign(Error("Invalid vault namespace"),{status:400});
  const dir=join(root,namespace);
  const keyPath=join(dir,".repository-key");
  const key=await readFile(keyPath,"utf8").catch(e=>{if(!missing(e))throw e;return "";});
  if(key){
    const trimmed=key.trim();
    if(!VALID_HEX_KEY.test(trimmed))throw Error("Invalid repository key");
    return trimmed;
  }
  const existing=await readdir(dir).catch(e=>{if(!missing(e))throw e;return [];});
  if(existing.some(n=>n==="head.json"||COLLECTIBLE.test(n)||n===".realtime"||n===".peer-meta")){
    throw Object.assign(Error("Vault uses a client-held encryption passphrase not available to server MCP"),{status:409});
  }
  if(!createIfEmpty)return null;
  await mkdir(dir,{recursive:true,mode:0o700});
  const generated=randomBytes(32).toString("hex");
  const tmp=join(dir,".key-"+randomUUID());
  let handle;
  try{
    handle=await open(tmp,"wx",0o600);
    await handle.writeFile(generated);
    await handle.sync();
    await handle.close();
    handle=undefined;
    try{await rename(tmp,keyPath);}catch(e){
      const retry=await readFile(keyPath,"utf8").catch(()=>"");
      if(VALID_HEX_KEY.test(retry.trim()))return retry.trim();
      throw e;
    }
  }finally{
    await handle?.close().catch(()=>{});
    await unlink(tmp).catch(()=>{});
  }
  return generated;
}

export async function deriveVaultCipher(passphrase,salt){
  if(typeof passphrase!=="string"||passphrase.length<12)throw Error("Encryption passphrase must have at least 12 characters.");
  if(typeof salt!=="string"||!VALID_SALT.test(salt))throw Error("Invalid remote encryption salt");
  const cacheKey=sha256Hex(passphrase+"\0"+salt);
  const cached=lruGet(vaultCipherCache,cacheKey);
  if(cached)return cached;
  const material=await pbkdf2(Buffer.from(passphrase,"utf8"),Buffer.from(salt,"hex"),PBKDF2_ITERATIONS,64,"sha256");
  const aesKey=Buffer.from(material.subarray(0,32));
  const hmacKey=Buffer.from(material.subarray(32,64));
  material.fill(0);
  const cipher={
    blobName(plainSha256Hex){
      return "b-"+createHmac("sha256",hmacKey).update("blob:"+plainSha256Hex).digest("hex");
    },
    seal(plaintextBuf,aad){
      const plain=Buffer.isBuffer(plaintextBuf)?plaintextBuf:Buffer.from(plaintextBuf);
      const iv=randomBytes(12);
      const c=createCipheriv("aes-256-gcm",aesKey,iv);
      c.setAAD(Buffer.from(aad,"utf8"));
      const ct=Buffer.concat([c.update(plain),c.final()]);
      const tag=c.getAuthTag();
      return Buffer.concat([iv,ct,tag]);
    },
    open(cipherBuf,aad){
      const buf=Buffer.isBuffer(cipherBuf)?cipherBuf:Buffer.from(cipherBuf);
      if(buf.length<28)throw Error("Invalid encrypted object");
      const iv=buf.subarray(0,12);
      const tag=buf.subarray(buf.length-16);
      const ct=buf.subarray(12,buf.length-16);
      const d=createDecipheriv("aes-256-gcm",aesKey,iv);
      d.setAAD(Buffer.from(aad,"utf8"));
      d.setAuthTag(tag);
      try{return Buffer.concat([d.update(ct),d.final()]);}
      catch{throw Error("Remote encryption authentication failed (wrong passphrase or damaged data).");}
    }
  };
  lruSet(vaultCipherCache,cacheKey,cipher,VAULT_CIPHER_CACHE_LIMIT);
  return cipher;
}

export async function deriveRoomCrypto(passphrase,namespace,document){
  if(typeof passphrase!=="string"||passphrase.length<12)throw Error("Collaboration encryption passphrase must have at least 12 characters");
  if(!VALID_NAMESPACE.test(namespace))throw Error("Invalid vault namespace");
  if(typeof document!=="string"||!document)throw Error("Invalid collaboration document path");
  const namespacePath="/vault/"+namespace+"/realtime";
  const cacheKey=sha256Hex("compressed-realtime-v1:"+namespacePath+"\0"+document+"\0"+passphrase);
  const cached=lruGet(roomCryptoCache,cacheKey);
  if(cached)return cached;
  const salt=Buffer.from("compressed-realtime-v1:"+namespacePath+":"+document,"utf8");
  const material=await pbkdf2(Buffer.from(passphrase,"utf8"),salt,PBKDF2_ITERATIONS,64,"sha256");
  const room=sha256Hex(material.subarray(0,32));
  const aesKey=Buffer.from(material.subarray(32,64));
  material.fill(0);
  const instance={
    room,
    seal(data,purpose){
      const plain=Buffer.isBuffer(data)?data:Buffer.from(data.buffer,data.byteOffset,data.byteLength);
      if(plain.byteLength>MAX_UPDATE_BYTES)throw Error("Collaboration state exceeds 32 MiB");
      const iv=randomBytes(12);
      const c=createCipheriv("aes-256-gcm",aesKey,iv);
      c.setAAD(Buffer.from(room+":"+purpose,"utf8"));
      const ct=Buffer.concat([c.update(plain),c.final()]);
      const tag=c.getAuthTag();
      return Buffer.concat([iv,ct,tag]).toString("base64");
    },
    open(base64Str,purpose,limit=MAX_UPDATE_BYTES){
      if(typeof base64Str!=="string"||base64Str.length>Math.ceil((limit+28)/3)*4||!BASE64_RE.test(base64Str)){
        throw Error("Invalid encrypted frame");
      }
      const buf=Buffer.from(base64Str,"base64");
      if(buf.length<28||buf.length>limit+28)throw Error("Invalid collaboration frame length");
      const iv=buf.subarray(0,12);
      const tag=buf.subarray(buf.length-16);
      const ct=buf.subarray(12,buf.length-16);
      const d=createDecipheriv("aes-256-gcm",aesKey,iv);
      d.setAAD(Buffer.from(room+":"+purpose,"utf8"));
      d.setAuthTag(tag);
      return new Uint8Array(Buffer.concat([d.update(ct),d.final()]));
    }
  };
  lruSet(roomCryptoCache,cacheKey,instance,ROOM_CRYPTO_CACHE_LIMIT);
  return instance;
}

export function parseWorkspaceIndex(rawText){
  try{
    const data=JSON.parse(rawText);
    if(!data||data.version!==1||!Array.isArray(data.resources)||!Array.isArray(data.collections)||!Array.isArray(data.scopes))return null;
    const collectionById=new Map();
    for(const c of data.collections){
      if(c&&typeof c.id==="string"&&typeof c.title==="string")collectionById.set(c.id,c);
    }
    const collectionPathById=new Map();
    const resolveCollectionPath=id=>{
      if(collectionPathById.has(id))return collectionPathById.get(id);
      const parts=[],seen=new Set();
      let cur=collectionById.get(id);
      while(cur&&!cur.deleted&&!seen.has(cur.id)){
        seen.add(cur.id);
        parts.unshift(cur.title);
        cur=cur.parent?collectionById.get(cur.parent):undefined;
      }
      const full=parts.join("/");
      collectionPathById.set(id,full);
      return full;
    };
    const memberCollections=new Map();
    for(const c of data.collections){
      if(!c||c.deleted||c.archived||!Array.isArray(c.members))continue;
      const folderPath=resolveCollectionPath(c.id);
      if(!folderPath)continue;
      for(const rid of c.members){
        if(typeof rid!=="string")continue;
        let list=memberCollections.get(rid);
        if(!list){list=[];memberCollections.set(rid,list);}
        list.push(folderPath);
      }
    }
    const byPath=new Map();
    for(const r of data.resources){
      if(!r||typeof r.id!=="string"||typeof r.path!=="string"||r.deleted)continue;
      byPath.set(r.path,{
        id:r.id,
        title:typeof r.title==="string"&&r.title.trim()?r.title.trim():undefined,
        archived:r.archived===true,
        hidden:r.hidden===true,
        collectionPaths:memberCollections.get(r.id)??[],
      });
    }
    return {index:data,byPath,collectionById,collectionPathById};
  }catch{
    return null;
  }
}

export function createVaultStore({root,serialized,enter,notifyHead,maxFileBytes=128*1024*1024}){
  async function readHead(namespace,{createKeyIfEmpty=false}={}){
    const dir=join(root,namespace);
    const key=await readRepositoryKey(root,namespace,{createIfEmpty:createKeyIfEmpty});
    if(!key)return {exists:false,entries:[],key:null};
    const headPath=join(dir,"head.json");
    const info=await serialized(headPath,()=>readTag(headPath,"head.json"));
    if(!info)return {exists:false,entries:[],key};
    if(info.raw.length>MAX_MANIFEST_BYTES*2)throw Error("Remote manifest too large");
    const envelope=JSON.parse(info.raw.toString("utf8"));
    if(typeof envelope?.version==="number"&&Number.isInteger(envelope.version)&&envelope.version>1){
      throw Error("Remote repository requires a newer sync-server (schema v"+envelope.version+", supported v1)");
    }
    if(envelope?.version!==1||!VALID_SALT.test(envelope.salt)||typeof envelope.data!=="string"){
      throw Error("Unsupported remote repository");
    }
    const cipher=await deriveVaultCipher(key,envelope.salt);
    const plain=cipher.open(Buffer.from(envelope.data,"base64"),"manifest:v1:"+envelope.salt).toString("utf8");
    const payload=JSON.parse(plain);
    if(typeof payload?.version==="number"&&Number.isInteger(payload.version)&&payload.version>1){
      throw Error("Remote repository requires a newer sync-server (schema v"+payload.version+", supported v1)");
    }
    if(payload?.version!==1||(payload.kind??"sync")!=="sync"){
      throw Error("Repository is configured for a different purpose (sync or backup)");
    }
    if(payload.previous!==undefined&&!VALID_HASH.test(payload.previous)){
      throw Error("Invalid history identifier");
    }
    const entries=validateEntries(payload.entries,true);
    return {
      exists:true,
      salt:envelope.salt,
      etag:info.tag,
      entries,
      history:payload.previous,
      created:Number(payload.created)||0,
      raw:info.raw,
      key,
    };
  }

  async function readBlob(namespace,head,entry){
    if(!head?.key||!head?.salt)throw Error("Missing vault encryption state");
    if(entry.size>maxFileBytes)throw Error("File exceeds configured limit: "+entry.path);
    const cipher=await deriveVaultCipher(head.key,head.salt);
    const name=cipher.blobName(entry.hash);
    const path=join(root,namespace,name);
    const encrypted=await serialized(path,()=>readFile(path));
    if(encrypted.length!==entry.size+28)throw Error("Remote blob length mismatch: "+entry.path);
    const plain=cipher.open(encrypted,name);
    if(sha256Hex(plain)!==entry.hash)throw Error("Remote blob hash mismatch: "+entry.path);
    return plain;
  }

  async function readWorkspaceIndex(namespace,head){
    const entry=head?.entries?.find(e=>e.path===INDEX_KEY);
    if(!entry)return null;
    try{
      const raw=(await readBlob(namespace,head,entry)).toString("utf8");
      const parsed=parseWorkspaceIndex(raw);
      return parsed?{raw,...parsed}:null;
    }catch{
      return null;
    }
  }

  async function commitEntries(namespace,expectedHead,nextEntries,newBlobsMap=new Map()){
    const sortedEntries=validateEntries(nextEntries,true);
    const blobs=newBlobsMap instanceof Map?newBlobsMap:new Map(Object.entries(newBlobsMap));
    for(const entry of sortedEntries){
      const buf=blobs.get(entry.hash);
      if(buf!==undefined){
        if(buf.length>maxFileBytes)throw Error("File exceeds configured limit: "+entry.path);
        if(buf.length!==entry.size||sha256Hex(buf)!==entry.hash)throw Error("Local blob verification failed: "+entry.path);
      }
    }
    const dir=join(root,namespace);
    const headPath=join(dir,"head.json");
    const leave=enter(namespace);
    try{
      const key=expectedHead?.key||await readRepositoryKey(root,namespace,{createIfEmpty:true});
      const salt=expectedHead?.salt||randomBytes(16).toString("hex");
      const cipher=await deriveVaultCipher(key,salt);
      await mkdir(dir,{recursive:true,mode:0o700});
      const nextEtag=await serialized(dir,async()=>{
        for(const [hash,rawBuf] of blobs){
          const buf=Buffer.isBuffer(rawBuf)?rawBuf:Buffer.from(rawBuf);
          const name=cipher.blobName(hash);
          const blobPath=join(dir,name);
          await serialized(blobPath,async()=>{
            const exists=await stat(blobPath).then(s=>s.isFile()).catch(e=>{if(missing(e))return false;throw e;});
            if(exists)return;
            const sealed=cipher.seal(buf,name);
            await writeFileAtomic(blobPath,sealed);
          });
        }
        return serialized(headPath,async()=>{
          const current=await readTag(headPath,"head.json");
          if(expectedHead?.exists){
            if(!current||current.tag!==expectedHead.etag)throw new ConflictError("Vault head changed during MCP commit");
          }else if(current){
            throw new ConflictError("Vault head was created concurrently");
          }
          let history;
          if(expectedHead?.raw){
            history=sha256Hex(expectedHead.raw);
            const hPath=join(dir,"h-"+history);
            const exists=await stat(hPath).then(s=>s.isFile()).catch(e=>{if(missing(e))return false;throw e;});
            if(!exists)await writeFileAtomic(hPath,expectedHead.raw);
          }
          const created=Date.now();
          const plain=Buffer.from(JSON.stringify({version:1,entries:sortedEntries,...(history?{previous:history}:{}),created}),"utf8");
          if(plain.length>MAX_MANIFEST_BYTES)throw Error("Remote manifest too large");
          const envelope=Buffer.from(JSON.stringify({version:1,salt,data:cipher.seal(plain,"manifest:v1:"+salt).toString("base64")}),"utf8");
          await writeFileAtomic(headPath,envelope);
          return '"'+sha256Hex(envelope)+'"';
        });
      });
      notifyHead(namespace,nextEtag);
      return {etag:nextEtag,salt,entries:sortedEntries,key};
    }finally{
      leave();
    }
  }

  return {readHead,readBlob,readWorkspaceIndex,commitEntries};
}
