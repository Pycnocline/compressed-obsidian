import http from "node:http";
import {createHash,timingSafeEqual,randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdir,open,readFile,rename,stat,unlink} from "node:fs/promises";
import {resolve,join} from "node:path";
import {pipeline} from "node:stream/promises";
import {pathToFileURL} from "node:url";
const MAX=128*1024*1024+28;
const safe=/^(?:head\.json|b-[a-f0-9]{64}|h-[a-f0-9]{64}|probe-[a-f0-9]{32})$/;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const compare=(a,b)=>timingSafeEqual(Buffer.from(digest(a)),Buffer.from(digest(b)));
const missing=err=>err?.code==="ENOENT";
async function tag(path,name,cache){
  try{
    const s=await stat(path);
    if(!s.isFile())throw Error("Object path occupied");
    // Immutable names are content identities; head and probe can change.
    if(name.startsWith("b-")||name.startsWith("h-"))return {tag:'"'+name+'"',size:s.size};
    const signature=[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(":");
    const prior=cache.get(path);
    if(prior?.signature===signature)return prior.result;
    const result={tag:'"'+digest(await readFile(path))+'"',size:s.size};
    if(name==="head.json"){if(cache.size>=256)cache.delete(cache.keys().next().value);cache.set(path,{signature,result});}
    return result;
  }catch(e){if(missing(e))return null;throw e;}
}
/** Small single-process, self-hosted HTTP/WebDAV-compatible object endpoint.
 * Every namespace/object write is serialized; no directory listings or
 * filesystem access outside the dedicated server storage. Run behind TLS. */
export function createSyncServer({root,username,password,accounts}){
  if(!root)throw Error("Set sync storage root");
  const rows=accounts??[{username,password,vaults:["*"]}];
  if(!Array.isArray(rows)||!rows.length||rows.length>256)throw Error("Invalid sync accounts");
  const users=new Set(),credentials=[];
  for(const row of rows){
    if(typeof row?.username!=="string"||!row.username||row.username.includes(":")||row.username.length>128||typeof row.password!=="string"||!row.password||row.password.length>4096||users.has(row.username)||!Array.isArray(row.vaults)||!row.vaults.length||row.vaults.some(v=>typeof v!=="string"||!(v==="*"||/^[a-zA-Z0-9_-]{1,80}$/.test(v))))throw Error("Invalid sync account");
    users.add(row.username);credentials.push({token:"Basic "+Buffer.from(row.username+":"+row.password).toString("base64"),vaults:new Set(row.vaults)});
  }
  root=resolve(root);const queues=new Map(),tags=new Map();
  const serialized=async(key,fn)=>{
    const previous=queues.get(key)??Promise.resolve();
    const task=previous.catch(()=>{}).then(fn);
    queues.set(key,task);
    try{return await task;}finally{if(queues.get(key)===task)queues.delete(key);}
  };
  const server=http.createServer(async(req,res)=>{
    const end=(status,headers={})=>{if(!res.headersSent)res.writeHead(status,{"Cache-Control":"no-store",...headers});res.end();};
    const account=credentials.find(c=>compare(req.headers.authorization??"",c.token));
    if(!account){req.resume();end(401,{"WWW-Authenticate":'Basic realm="Compressed Sync"'});return;}
    const m=/^\/vault\/([a-zA-Z0-9_-]{1,80})\/([a-z0-9.-]+)$/.exec(req.url??"");
    if(!m||!safe.test(m[2])){req.resume();end(404);return;}
    const [,namespace,name]=m,dir=join(root,namespace),path=join(dir,name),method=req.method;
    if(!account.vaults.has("*")&&!account.vaults.has(namespace)){req.resume();end(403);return;}
    try{
      if(method==="GET"||method==="HEAD"){
        await serialized(path,async()=>{
          const current=await tag(path,name,tags);if(!current){end(404);return;}
          if(req.headers["if-none-match"]===current.tag){end(304,{ETag:current.tag});return;}
          res.writeHead(200,{"Content-Type":"application/octet-stream","Content-Length":current.size,ETag:current.tag,"Cache-Control":"no-store"});
          if(method==="HEAD"){res.end();return;}
          await pipeline(createReadStream(path),res);
        });return;
      }
      if(method==="DELETE"){
        // The client may remove its own random capability probe only.
        if(!name.startsWith("probe-")){req.resume();end(405);return;}
        await serialized(path,async()=>{await unlink(path).catch(e=>{if(!missing(e))throw e;});end(204);});return;
      }
      if(method!=="PUT"){req.resume();end(405);return;}
      const match=req.headers["if-match"],none=req.headers["if-none-match"];
      if((typeof match!=="string"&&none!=="*")||(match&&none)){req.resume();end(428);return;}
      if(Number(req.headers["content-length"])>MAX){req.resume();end(413);return;}
      await mkdir(dir,{recursive:true,mode:0o700});
      // Stream outside the object lock, then compare-and-swap under it.
      const tmp=join(dir,".tmp-"+randomUUID());
      let handle;
      try{
        let received=0;
        handle=await open(tmp,"wx",0o600);
        for await (const chunk of req){received+=chunk.length;if(received>MAX)throw Error("SIZE_LIMIT");await handle.writeFile(chunk);}
        await handle.sync();await handle.close();handle=undefined;
        await serialized(path,async()=>{
          const current=await tag(path,name,tags);
          if((none==="*"&&current)||(match&&current?.tag!==match)){end(412);return;}
          if(current&&(name.startsWith("b-")||name.startsWith("h-"))){end(412);return;}
          await rename(tmp,path);
          const next=await tag(path,name,tags);
          end(current?204:201,{ETag:next.tag});
        });
      }finally{await handle?.close().catch(()=>{});await unlink(tmp).catch(()=>{});}
    }catch(error){if(!res.headersSent)end(error?.message==="SIZE_LIMIT"?413:500);else res.destroy();}
  });
  server.requestTimeout=300000;
  server.headersTimeout=15000;
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const port=Number(process.env.SYNC_PORT??8787),host=process.env.SYNC_HOST??"127.0.0.1";
  const accounts=process.env.SYNC_ACCOUNTS_FILE?JSON.parse(await readFile(process.env.SYNC_ACCOUNTS_FILE,"utf8")):undefined;
  const server=createSyncServer({root:process.env.SYNC_ROOT,username:process.env.SYNC_USERNAME,password:process.env.SYNC_PASSWORD,accounts});
  server.listen(port,host,()=>console.log("Compressed Sync listening on "+host+":"+port));
}
