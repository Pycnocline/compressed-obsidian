import http from "node:http";
import {attachRealtime} from "./realtime.mjs";
import {createAdministration} from "./admin.mjs";
import {SERVER_VERSION,SERVER_PROTOCOL,serverCapabilityHeaders} from "./version.mjs";
import {createVaultStore} from "./vault-crypto.mjs";
import {createCollabBridge} from "./collab-bridge.mjs";
import {createMcpOAuth} from "./mcp-oauth.mjs";
import {createMcpHandler} from "./mcp.mjs";
import {createHash,randomUUID,randomBytes} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdir,open,readFile,readdir,rename,stat,unlink} from "node:fs/promises";
import {resolve,join} from "node:path";
import {pipeline} from "node:stream/promises";
import {pathToFileURL} from "node:url";
export {SERVER_VERSION,SERVER_PROTOCOL};
const MAX_LIMIT_MIB=512;
const MAX_GC_BYTES=128*1024*1024,MAX_GC_OBJECTS=200000;
const collectible=/^[bh]-[a-f0-9]{64}$/;
const safe=/^(?:head\.json|b-[a-f0-9]{64}|h-[a-f0-9]{64}|probe-[a-f0-9]{32})$/;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const missing=err=>err?.code==="ENOENT";
async function tag(path,name){
  try{
    const s=await stat(path,{bigint:true});
    if(!s.isFile())throw Error("Object path occupied");
    // Immutable names are content identities; head and probe can change.
    if(name.startsWith("b-")||name.startsWith("h-"))return {tag:'"'+name+'"',size:Number(s.size)};
    // A mutable head must be hashed from its current bytes. Filesystems
    // can report identical timestamps for two writes in one clock tick.
    return {tag:'"'+digest(await readFile(path))+'"',size:Number(s.size)};
  }catch(e){if(missing(e))return null;throw e;}
}
/** Small single-process, self-hosted HTTP/WebDAV-compatible object endpoint.
 * Every namespace/object write is serialized; no directory listings or
 * filesystem access outside the dedicated server storage. Run behind TLS. */
export function createSyncServer({root,username,password,accounts,maxFileMiB=128,enableGc=false,gcGraceMs=86400000,turn,admin,updateCheck,mcp}){
  if(!Number.isInteger(maxFileMiB)||maxFileMiB<1||maxFileMiB>MAX_LIMIT_MIB)throw Error("Invalid server file limit (1–512 MiB)");
  // Manifest envelopes can exceed a deliberately small file limit.
  const MAX=Math.max(maxFileMiB*1024*1024+28,64*1024*1024);
  if(!Number.isSafeInteger(gcGraceMs)||gcGraceMs<0)throw Error("Invalid GC grace period");
  if(!root)throw Error("Set sync storage root");
  const rows=accounts??(admin&&!username&&!password?[]:[{username,password,vaults:["*"],gc:enableGc}]);
  if(!Array.isArray(rows)||(!rows.length&&!admin)||rows.length>256)throw Error("Invalid sync accounts");
  const users=new Set(),credentials=[];
  for(const row of rows){
    if(typeof row?.username!=="string"||!row.username||row.username.includes(":")||row.username.length>128||typeof row.password!=="string"||!row.password||row.password.length>4096||users.has(row.username)||!Array.isArray(row.vaults)||!row.vaults.length||row.vaults.some(v=>typeof v!=="string"||!(v==="*"||/^[a-zA-Z0-9_-]{1,80}$/.test(v))))throw Error("Invalid sync account");
    users.add(row.username);credentials.push({username:row.username,token:"Basic "+Buffer.from(row.username+":"+row.password).toString("base64"),vaults:new Set(row.vaults),gc:enableGc&&row.gc===true});
  }
  root=resolve(root);const queues=new Map();
  const inFlight=new Map();
  const enter=id=>{
    const jobs=inFlight.get(id)??new Set();inFlight.set(id,jobs);
    let done;const job=new Promise(r=>{done=r;});jobs.add(job);
    return ()=>{jobs.delete(job);if(!jobs.size)inFlight.delete(id);done();};
  };
  const management=createAdministration({root,staticUsers:credentials,admin,enableGc,startedAt:Date.now(),updateCheck,drain:async id=>{await Promise.all([...inFlight.get(id)??[]]);}});
  let mcpHandler;
  const serialized=async(key,fn)=>{
    const previous=queues.get(key)??Promise.resolve();
    const task=previous.catch(()=>{}).then(fn);
    queues.set(key,task);
    try{return await task;}finally{if(queues.get(key)===task)queues.delete(key);}
  };
  const server=http.createServer(async(req,res)=>{
    const end=(status,headers={})=>{if(!res.headersSent)res.writeHead(status,{"Cache-Control":"no-store",...serverCapabilityHeaders(),...headers});res.end();};
    let account;
    try{
      const route=new URL(req.url??"/","http://localhost").pathname;
      if(route==="/"&&admin&&req.method==="GET"){req.resume();end(302,{Location:"/admin/"});return;}
      if(await management.handle(req,res,route))return;
      if(mcpHandler&&await mcpHandler.handle(req,res,route))return;
      account=await management.authenticate(req.headers.authorization);
    }catch(error){
      if(!res.headersSent){const body=JSON.stringify({error:error.status?String(error.message):"Administration or authentication operation failed"});res.writeHead(error.status||500,{"Content-Type":"application/json","Cache-Control":"no-store",...serverCapabilityHeaders()});res.end(body);}else res.destroy();
      return;
    }
    if(!account){req.resume();end(401,{"WWW-Authenticate":'Basic realm="Compressed Sync"'});return;}
    const m=/^\/vault\/([a-zA-Z0-9_-]{1,80})\/(peer-meta\/)?([a-z0-9.-]+)$/.exec(req.url??"");
    if(!m){req.resume();end(404);return;}
    const [,namespace,metaPrefix,name]=m,meta=!!metaPrefix,dir=meta?join(root,namespace,".peer-meta"):join(root,namespace),path=join(dir,name),method=req.method;
    const checkDelete=meta&&/^delete-check-[bh]-[a-f0-9]{64}$/.test(name);
    const keyRequest=!meta&&name==="repository-key";
    if(!keyRequest&&!safe.test(name)&&!(name==="gc"&&!meta)&&!(meta&&(name==="inventory"||name==="gc-check"||checkDelete))){req.resume();end(404);return;}
    if(!management.active(namespace)||!account.vaults.has("*")&&!account.vaults.has(namespace)){req.resume();end(403);return;}
    const leave=enter(namespace);
    try{
    // The self-hosted server is the trusted repository authority. Every
    // authorized account gets the same random, persistent repository key.
    // The key is never an ordinary object or included in a GC inventory.
    if(keyRequest){
      req.resume();
      if(method!=="POST"){end(405);return;}
      if(req.headers["x-cw-key"]!=="1"||req.headers.origin){end(403);return;}
      try{
        await serialized(dir,async()=>{
          const keyPath=join(dir,".repository-key");
          let key=await readFile(keyPath,"utf8").catch(e=>{if(!missing(e))throw e;return "";});
          if(!key){
            const existing=await readdir(dir).catch(e=>{if(!missing(e))throw e;return [];});
            // Do not reinterpret old ciphertext or silently replace a key.
            if(existing.some(n=>n==="head.json"||collectible.test(n)||n===".realtime"||n===".peer-meta")){end(409);return;}
            if(req.headers["x-cw-create"]!=="1"){end(404);return;}
            await mkdir(dir,{recursive:true,mode:0o700});
            key=randomBytes(32).toString("hex");
            const tmp=join(dir,".key-"+randomUUID());let h;
            try{h=await open(tmp,"wx",0o600);await h.writeFile(key);await h.sync();await h.close();h=undefined;await rename(tmp,keyPath);}
            finally{await h?.close().catch(()=>{});await unlink(tmp).catch(()=>{});}
          }
          if(!/^[a-f0-9]{64}$/.test(key))throw Error("Invalid repository key");
          const body=Buffer.from(JSON.stringify({version:1,key}));
          res.writeHead(200,{"Content-Type":"application/json","Content-Length":body.length,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...serverCapabilityHeaders()});res.end(body);
        });
      }catch{if(!res.headersSent)end(500);else res.destroy();}
      return;
    }
    const json=(value)=>{const body=Buffer.from(JSON.stringify(value));res.writeHead(200,{"Content-Type":"application/json","Content-Length":body.length,"Cache-Control":"no-store",...serverCapabilityHeaders()});res.end(body);};
    // Metadata-only coordinator: a durable CAS head plus opaque object
    // markers. File ciphertext is never uploaded to this endpoint.
    const deletable=async(object)=>{
      const current=await tag(join(dir,"head.json"),"head.json");
      if(!current||req.headers["if-match"]!==current.tag)return false;
      const head=JSON.parse(await readFile(join(dir,"head.json"),"utf8"));
      if(head.gcLock!==1||!/^h-[a-f0-9]{64}$/.test(head.plan)||head.plan===object)return false;
      const raw=await readFile(join(dir,head.plan));
      if(raw.length>MAX_GC_BYTES||"h-"+digest(raw)!==head.plan)return false;
      const plan=JSON.parse(raw.toString("utf8"));
      if(plan.version!==1||!Array.isArray(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||plan.keep.some(x=>typeof x!=="string"||!collectible.test(x))||plan.keep.includes(object))return false;
      const info=await stat(join(dir,object)).catch(e=>{if(!missing(e))throw e;return null;});
      return !info||info.isFile()&&info.mtimeMs<=Date.now()-gcGraceMs;
    };
    try{
      if(meta&&name==="gc-check"){
        if(method!=="GET"){end(405);return;}if(!account.gc){end(403);return;}
        json({version:1,graceMs:gcGraceMs});return;
      }
      if(meta&&name==="inventory"){
        if(method!=="GET"){end(405);return;}
        const names=await readdir(dir,{withFileTypes:true}).catch(e=>{if(!missing(e))throw e;return [];});
        const items=[];
        for(const item of names){
          if(!item.isFile()||!collectible.test(item.name))continue;
          const info=await stat(join(dir,item.name)).catch(e=>{if(!missing(e))throw e;return null;});
          if(info?.isFile())items.push({name:item.name,modified:info.mtimeMs,size:info.size});
          if(items.length>MAX_GC_OBJECTS){end(413);return;}
        }
        json(items);return;
      }
      if(checkDelete){
        if(method!=="GET"){end(405);return;}
        await serialized(dir,async()=>end(await deletable(name.slice("delete-check-".length))?204:409));return;
      }
      if(name==="gc"){
        if(!account.gc){req.resume();end(403);return;}
        const json=(value)=>{const body=Buffer.from(JSON.stringify(value));res.writeHead(200,{"Content-Type":"application/json","Content-Length":body.length,"Cache-Control":"no-store",...serverCapabilityHeaders()});res.end(body);};
        if(method==="GET"){json({version:1,graceMs:gcGraceMs});return;}
        if(method!=="POST"){req.resume();end(405);return;}
        const expected=req.headers["if-match"];
        if(typeof expected!=="string"){req.resume();end(428);return;}
        if(Number(req.headers["content-length"])>MAX_GC_BYTES){req.resume();end(413);return;}
        let size=0;const chunks=[];
        for await(const chunk of req){size+=chunk.length;if(size>MAX_GC_BYTES)throw Error("SIZE_LIMIT");chunks.push(chunk);}
        let plan,head;
        try{
          plan=JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if(plan?.version!==1||typeof plan.head!=="string"||!Array.isArray(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||
            plan.keep.some(x=>typeof x!=="string"||!collectible.test(x))||new Set(plan.keep).size!==plan.keep.length)throw Error("Invalid mark set");
          head=Buffer.from(plan.head,"base64");
          if(head.length>64*1024*1024)throw Error("Invalid head length");
          const envelope=JSON.parse(head.toString("utf8"));
          if(envelope.version!==1||!/^[a-f0-9]{32}$/.test(envelope.salt)||typeof envelope.data!=="string"||!envelope.data)throw Error("Invalid head envelope");
        }catch{end(400);return;}
        const kept=new Set(plan.keep),headPath=join(dir,"head.json");
        await serialized(dir,async()=>{
          // No object PUT may commit while GC holds the namespace lock.
          // Change the head before deletion, so stale writers cannot commit
          // references to collected objects. A crash leaves surplus data.
          const current=await tag(headPath,"head.json");
          if(!current||current.tag!==expected){end(412);return;}
          if(current.tag==='"'+digest(head)+'"'){end(400);return;}
          const listing=await readdir(dir,{withFileTypes:true});
          const existing=new Set(listing.filter(e=>e.isFile()).map(e=>e.name));
          if([...kept].some(x=>!existing.has(x))){end(409);return;}
          const temp=join(dir,".tmp-"+randomUUID());
          try{
            await serialized(headPath,async()=>{
              const h=await open(temp,"wx",0o600);
              try{await h.writeFile(head);await h.sync();}finally{await h.close();}
              await rename(temp,headPath);
            });
          }finally{await unlink(temp).catch(e=>{if(!missing(e))throw e;});}
          realtime.notifyHead(namespace,'"'+digest(head)+'"');
          let deleted=0,bytes=0;
          const cutoff=Date.now()-gcGraceMs;
          for(const file of existing){
            if(!collectible.test(file)||kept.has(file))continue;
            const target=join(dir,file);
            await serialized(target,async()=>{
              const info=await stat(target).catch(e=>{if(!missing(e))throw e;return null;});
              if(!info?.isFile()||info.mtimeMs>cutoff)return;
              await unlink(target);deleted++;bytes+=info.size;
            });
          }
          json({version:1,deleted,bytes});
        });
        return;
      }
      if(method==="GET"||method==="HEAD"){
        await serialized(path,async()=>{
          const current=await tag(path,name);if(!current){end(404);return;}
          if(req.headers["if-none-match"]===current.tag){end(304,{ETag:current.tag});return;}
          res.writeHead(200,{"Content-Type":"application/octet-stream","Content-Length":current.size,ETag:current.tag,"Cache-Control":"no-store",...serverCapabilityHeaders()});
          if(method==="HEAD"){res.end();return;}
          await pipeline(createReadStream(path),res);
        });return;
      }
      if(method==="DELETE"){
        // The client may remove its own random capability probe only.
        if(meta&&collectible.test(name)){
          if(!account.gc){req.resume();end(403);return;}
          await serialized(dir,async()=>{if(!await deletable(name)){end(409);return;}await serialized(path,()=>unlink(path).catch(e=>{if(!missing(e))throw e;}));end(204);});return;
        }
        if(!name.startsWith("probe-")){req.resume();end(405);return;}
        await serialized(path,async()=>{await unlink(path).catch(e=>{if(!missing(e))throw e;});end(204);});return;
      }
      if(method!=="PUT"){req.resume();end(405);return;}
      const match=req.headers["if-match"],none=req.headers["if-none-match"];
      if((typeof match!=="string"&&none!=="*")||(match&&none)){req.resume();end(428);return;}
      const maximum=meta&&name.startsWith("b-")?256:meta?MAX_GC_BYTES:MAX;
      if(Number(req.headers["content-length"])>maximum){req.resume();end(413);return;}
      await mkdir(dir,{recursive:true,mode:0o700});
      // Stream outside the object lock, then compare-and-swap under it.
      const tmp=join(dir,".tmp-"+randomUUID());
      let handle;
      try{
        let received=0;
        handle=await open(tmp,"wx",0o600);
        for await (const chunk of req){received+=chunk.length;if(received>maximum)throw Error("SIZE_LIMIT");await handle.writeFile(chunk);}
        await handle.sync();await handle.close();handle=undefined;
        if(meta&&name.startsWith("b-")){
          let marker;try{marker=JSON.parse(await readFile(tmp,"utf8"));}catch{end(400);return;}
          if(marker?.version!==1||!Number.isSafeInteger(marker.size)||marker.size<28||marker.size>MAX||typeof marker.digest!=="string"||!(/^[a-f0-9]{64}$/.test(marker.digest))||Object.keys(marker).length!==3){end(400);return;}
        }
        if(meta&&name==="head.json"){
          let head;try{head=JSON.parse(await readFile(tmp,"utf8"));}catch{end(400);return;}
          if(head?.gcLock===1){if(!account.gc){end(403);return;}if(!/^h-[a-f0-9]{64}$/.test(head.plan)||typeof head.id!=="string"){end(400);return;}}
          else if(head?.version!==1||!/^[a-f0-9]{32}$/.test(head.salt)||typeof head.data!=="string"){end(400);return;}
        }
        await serialized(dir,()=>serialized(path,async()=>{
          const current=await tag(path,name);
          if((none==="*"&&current)||(match&&current?.tag!==match)){end(412);return;}
          if(meta&&name==="head.json"&&current&&!account.gc){
            const head=JSON.parse(await readFile(path,"utf8"));if(head.gcLock===1){end(423);return;}
          }
          if(current&&(name.startsWith("b-")||name.startsWith("h-"))){end(412);return;}
          await rename(tmp,path);
          const next=await tag(path,name);
          end(current?204:201,{ETag:next.tag});
          if(!meta&&name==="head.json")realtime.notifyHead(namespace,next.tag);
        }));
      }finally{await handle?.close().catch(()=>{});await unlink(tmp).catch(()=>{});}
    }catch(error){if(!res.headersSent)end(error?.message==="SIZE_LIMIT"?413:500);else res.destroy();}
    }finally{leave();}
  });
  const realtime=attachRealtime(server,{root,turn,active:management.active,authenticate:async(namespace,username,password)=>!!await management.authenticate("Basic "+Buffer.from(username+":"+password).toString("base64"),namespace)});
  management.setRevoker(realtime.revoke);
  const mcpEnabled=mcp?.enabled!==false;
  const vaultStore=createVaultStore({root,serialized,enter,notifyHead:realtime.notifyHead,maxFileBytes:maxFileMiB*1024*1024});
  const collabBridge=createCollabBridge({realtime,vaultStore,checkpointDebounceMs:mcp?.checkpointDebounceMs});
  realtime.onRoomHint(({namespace,roomId,hintPath})=>{void collabBridge.registerRoomHint(namespace,roomId,hintPath).catch(()=>{});});
  realtime.onRoomActivity(({namespace,roomId})=>{collabBridge.scheduleCheckpoint(namespace,roomId);});
  realtime.onRoomEmpty(({namespace,roomId})=>{void collabBridge.checkpointRoom(namespace,roomId).catch(()=>{});});
  const oauth=createMcpOAuth({root,management,publicUrl:mcp?.publicUrl,trustProxy:mcp?.trustProxy!==false,onRevoke:(kind,id)=>{void mcpHandler?.dropSessions(kind,id);}});
  mcpHandler=createMcpHandler({enabled:mcpEnabled,management,oauth,vaultStore,collabBridge,realtime});
  management.setMcpHooks({
    revoke:(kind,id)=>mcpHandler.revoke(kind,id),
    status:()=>({enabled:mcpEnabled,oauthGrants:oauth.listGrants(),activeRooms:realtime.listActiveRooms().length}),
  });
  server.on("close",()=>{collabBridge.close();mcpHandler.close();});
  server.requestTimeout=300000;
  server.headersTimeout=15000;
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const port=Number(process.env.SYNC_PORT??8787),host=process.env.SYNC_HOST??"127.0.0.1";
  const accounts=process.env.SYNC_ACCOUNTS_FILE?JSON.parse(await readFile(process.env.SYNC_ACCOUNTS_FILE,"utf8")):undefined;
  const admin=process.env.SYNC_ADMIN_USERNAME||process.env.SYNC_ADMIN_PASSWORD?{username:process.env.SYNC_ADMIN_USERNAME,password:process.env.SYNC_ADMIN_PASSWORD}:process.env.SYNC_ADMIN_SETUP==="1"?{setup:true}:undefined;
  const updateCheck={enabled:process.env.SYNC_UPDATE_CHECK!=="0",repo:process.env.SYNC_UPDATE_REPO||undefined};
  const mcp={enabled:process.env.SYNC_MCP_ENABLED!=="0",publicUrl:process.env.SYNC_PUBLIC_URL||undefined,trustProxy:process.env.SYNC_TRUST_PROXY!=="0"};
  const server=createSyncServer({admin,updateCheck,mcp,root:process.env.SYNC_ROOT,username:process.env.SYNC_USERNAME,password:process.env.SYNC_PASSWORD,accounts,maxFileMiB:Number(process.env.SYNC_MAX_FILE_MIB??128),enableGc:process.env.SYNC_ENABLE_GC==="1",turn:process.env.SYNC_TURN_URLS?{urls:process.env.SYNC_TURN_URLS.split(",").map(x=>x.trim()),secret:process.env.SYNC_TURN_SECRET,ttl:Number(process.env.SYNC_TURN_TTL??86400)}:undefined});
  server.listen(port,host,()=>console.log("Compressed Sync v"+SERVER_VERSION+" listening on "+host+":"+port));
}
