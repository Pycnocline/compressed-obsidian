import {createHash,randomBytes,randomUUID,scrypt,timingSafeEqual} from "node:crypto";
import {mkdir,open,readFile,readdir,rename,stat,unlink,rm} from "node:fs/promises";
import {join} from "node:path";
import {promisify} from "node:util";
import {DEFAULT_UPDATE_REPO,createUpdateChecker,getServerInfo,serverCapabilityHeaders} from "./version.mjs";

const derive=promisify(scrypt),validVault=id=>typeof id==="string"&&/^[a-zA-Z0-9_-]{1,80}$/.test(id);
const validUser=id=>typeof id==="string"&&id.length>0&&id.length<=128&&!/[:\x00-\x1f]/.test(id);
const digest=value=>createHash("sha256").update(value).digest();
const same=(a,b)=>timingSafeEqual(digest(a),digest(b));
const basic=(u,p)=>"Basic "+Buffer.from(u+":"+p).toString("base64");
const parseBasic=auth=>{
  if(typeof auth!=="string"||!auth.startsWith("Basic ")||auth.length>8192)return null;
  const value=Buffer.from(auth.slice(6),"base64").toString("utf8"),i=value.indexOf(":");
  if(i<1)return null;
  const username=value.slice(0,i),password=value.slice(i+1);
  return validUser(username)&&password.length<=4096?{username,password}:null;
};
const json=(res,status,value,extra={})=>{const body=Buffer.from(JSON.stringify(value));res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","Content-Length":body.length,"X-Content-Type-Options":"nosniff",...extra});res.end(body);};
const sameOrigin=(origin,host)=>{try{return new URL(origin).host===host&&["http:","https:"].includes(new URL(origin).protocol);}catch{return false;}};
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const empty=()=>({version:1,vaults:[],users:[]});
const validLabel=v=>typeof v==="string"&&v.trim().length>0&&v.length<=160&&!/[\x00-\x1f]/.test(v);
const validPassword=v=>typeof v==="string"&&v.length>0&&v.length<=1024&&!/[\x00-\x1f]/.test(v);
const validHash=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
function validate(data,staticUsers){
  if(typeof data?.version==="number"&&Number.isInteger(data.version)&&data.version>1){
    throw Error("Administration registry requires a newer sync-server (schema v"+data.version+", supported v1)");
  }
  if(data?.version!==1||!Array.isArray(data.vaults)||data.vaults.length>256||!Array.isArray(data.users)||data.users.length>256)throw Error("Invalid administration registry");
  const deleted=data.deleted??[];
  if(!Array.isArray(deleted)||deleted.length>100000||deleted.some(id=>!validVault(id))||new Set(deleted).size!==deleted.length)throw Error("Invalid deleted repository registry");
  const ids=new Set(deleted),users=new Set(staticUsers.map(u=>u.username));
  if(data.admin!==undefined){
    const a=data.admin;
    if(!a||!validUser(a.username)||!validHash(a.salt)||!validHash(a.hash)||users.has(a.username))throw Error("Invalid persisted administrator");
    users.add(a.username);
  }
  for(const v of data.vaults){
    if(!validVault(v.id)||!validLabel(v.name)||typeof v.enabled!=="boolean"||ids.has(v.id))throw Error("Invalid repository registry");
    ids.add(v.id);
  }
  for(const u of data.users){
    if(!validUser(u.username)||users.has(u.username)||!validHash(u.salt)||!validHash(u.hash)||typeof u.enabled!=="boolean"||typeof u.gc!=="boolean"||!Array.isArray(u.vaults)||u.vaults.length>256||u.vaults.some(v=>!validVault(v))||new Set(u.vaults).size!==u.vaults.length)throw Error("Invalid managed account");
    users.add(u.username);
  }
  const tokens=data.mcpTokens??[];
  if(!Array.isArray(tokens)||tokens.length>256)throw Error("Invalid MCP token registry");
  const tokenIds=new Set();
  for(const t of tokens){
    if(!t||typeof t.id!=="string"||!/^[a-f0-9-]{36}$/.test(t.id)||tokenIds.has(t.id)||!validLabel(t.name)||!validHash(t.hash)||typeof t.readOnly!=="boolean"||typeof t.enabled!=="boolean"||!Array.isArray(t.vaults)||t.vaults.length>256||t.vaults.some(v=>!(v==="*"||validVault(v)))||new Set(t.vaults).size!==t.vaults.length)throw Error("Invalid MCP token record");
    tokenIds.add(t.id);
  }
  return data;
}
async function readBody(req){
  let length=0;const chunks=[];
  for await(const chunk of req){length+=chunk.length;if(length>128*1024)throw fail("Request too large",413);chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw fail("Invalid JSON");}
}
async function stats(root,id){
  let bytes=0,objects=0,rooms=0,legacyRooms=0,modified=0,visited=0,truncated=false;
  const scan=async(dir,depth=0,kind="")=>{
    const entries=await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==="ENOENT")return [];throw e;});
    for(const item of entries){
      if(++visited>200000){truncated=true;return;}
      const full=join(dir,item.name);
      if(item.isDirectory()&&depth===0&&[".peer-meta",".realtime"].includes(item.name))await scan(full,1,item.name);
      else if(item.isDirectory()&&depth===1&&kind===".realtime"&&item.name==="v3")await scan(full,2,".realtime/v3");
      else if(item.isFile()&&!item.name.startsWith(".tmp-")&&!item.name.endsWith(".tmp")){
        const s=await stat(full).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
        if(s?.isFile()){
          bytes+=s.size;objects++;modified=Math.max(modified,s.mtimeMs);
          if(item.name.endsWith(".jsonl")){
            if(kind===".realtime/v3")rooms++;
            else if(kind===".realtime")legacyRooms++;
            else rooms++;
          }
        }
      }
    }
  };
  await scan(join(root,id));return {bytes,objects,rooms,legacyRooms,modified,truncated};
}
/** Separate administration trust domain. Existing environment accounts remain
 * readable but are not silently modified; managed accounts store scrypt hashes.
 * Registry is atomic and local to the encrypted object storage volume. */
export function createAdministration({root,staticUsers,admin,enableGc,drain=async()=>{},startedAt=Date.now(),updateCheck}){
  const enabled=!!admin;
  const setupMode=admin?.setup===true;
  const updateRepo=updateCheck?.repo||DEFAULT_UPDATE_REPO;
  const updateEnabled=updateCheck?.enabled??true;
  const checker=createUpdateChecker({repo:updateRepo,enabled:updateEnabled,fetchImpl:updateCheck?.fetchImpl,ttlMs:updateCheck?.ttlMs});
  const serverInfo=()=>getServerInfo({startedAt,repo:updateRepo,updateCheckEnabled:updateEnabled});
  if(enabled&&!setupMode&&(!validUser(admin.username)||!validPassword(admin.password)))throw Error("Admin username and non-empty password required");
  if(enabled&&!setupMode&&staticUsers.some(u=>u.username===admin.username))throw Error("Use a separate administration account");
  const file=join(root,".admin-registry.json");
  let data=empty(),generation=0,queue=Promise.resolve(),revoke=()=>{},revokeMcp=async()=>{},mcpStatus=()=>({enabled:false,oauthGrants:[],activeRooms:0}),verifying=0;
  const cache=new Map();
  const ready=(async()=>{
    // Load managed credentials even if the web administration endpoint was
    // disabled later, so existing clients do not unexpectedly lose access.
    try{const s=await stat(file);if(s.size>1024*1024)throw Error("Administration registry too large");data=validate(JSON.parse(await readFile(file,"utf8")),staticUsers);}
    catch(e){if(e.code!=="ENOENT")throw e;}
    // Remove the obsolete initialization credential from earlier releases.
    try{await unlink(join(root,".admin-setup-token"));}catch(e){if(e.code!=="ENOENT")console.warn("Could not remove obsolete setup token file");}
    if(data.admin||!enabled)return;
    if(!setupMode&&data.users.some(u=>u.username===admin.username))throw Error("Administration account conflicts with a managed sync account");
  })();
  // Mark the rejection observed; every endpoint still awaits the same promise.
  void ready.catch(()=>{});
  async function persist(next){
    validate(next,staticUsers);
    await mkdir(root,{recursive:true,mode:0o700});
    const tmp=join(root,".admin-"+randomUUID()+".tmp");
    try{
      const h=await open(tmp,"wx",0o600);try{await h.writeFile(JSON.stringify(next,null,2));await h.sync();}finally{await h.close();}
      await rename(tmp,file);
    }finally{await unlink(tmp).catch(e=>{if(e.code!=="ENOENT")throw e;});}
    data=next;generation++;cache.clear();
  }
  const serialized=fn=>{const p=queue.catch(()=>{}).then(fn);queue=p;return p;};
  const deleted=id=>(data.deleted??[]).includes(id);
  const active=id=>!deleted(id)&&!data.vaults.some(v=>v.id===id&&!v.enabled);
  async function authenticate(auth,namespace){
    await ready;
    const value=parseBasic(auth);if(!value||namespace&&!active(namespace))return null;
    const {username,password}=value;
    const legacy=staticUsers.find(u=>u.username===username);
    if(legacy){if(!same(auth,legacy.token)||namespace&&!legacy.vaults.has("*")&&!legacy.vaults.has(namespace))return null;return legacy;}
    const user=data.users.find(u=>u.username===username&&u.enabled);
    if(!user||namespace&&!user.vaults.includes(namespace))return null;
    if(!await verifyHash("sync",auth,password,user)||namespace&&!active(namespace))return null;
    return {username:user.username,vaults:new Set(user.vaults),gc:enableGc&&user.gc};
  }
  async function userSnapshot(username){
    await ready;
    const legacy=staticUsers.find(u=>u.username===username);
    if(legacy)return {username:legacy.username,vaults:new Set([...legacy.vaults].filter(v=>v==="*"||active(v))),gc:legacy.gc};
    const user=data.users.find(u=>u.username===username&&u.enabled);
    if(!user)return null;
    return {username:user.username,vaults:new Set(user.vaults.filter(active)),gc:enableGc&&user.gc};
  }
  async function authenticateMcpToken(rawToken){
    await ready;
    if(typeof rawToken!=="string"||!rawToken.startsWith("cwmcp_pat_"))return null;
    const hash=digest(rawToken).toString("hex");
    const record=(data.mcpTokens??[]).find(t=>t.enabled&&same(t.hash,hash));
    if(!record)return null;
    const allowed=record.vaults.filter(v=>v==="*"||active(v));
    if(!allowed.length)return null;
    record.lastUsedAt=Date.now();
    return {kind:"token",tokenId:record.id,username:"mcp:"+record.name,agentName:record.name,vaults:new Set(allowed),readOnly:record.readOnly};
  }
  async function verifyHash(domain,auth,password,record){
    const key=domain+":"+digest(auth).toString("hex"),hit=cache.get(key),rev=generation;
    if(hit&&hit>=Date.now())return true;
    if(verifying>=8)return false;
    verifying++;let actual;
    try{actual=await derive(password,Buffer.from(record.salt,"hex"),32);}finally{verifying--;}
    if(generation!==rev||!timingSafeEqual(actual,Buffer.from(record.hash,"hex")))return false;
    if(cache.size>=512)cache.delete(cache.keys().next().value);
    cache.set(key,Date.now()+5*60*1000);return true;
  }
  const sameOriginWrite=req=>req.headers["x-cw-admin"]==="1"&&/^application\/json(?:;|$)/i.test(req.headers["content-type"]??"")&&req.headers["sec-fetch-site"]!=="cross-site"&&(!req.headers.origin||sameOrigin(req.headers.origin,req.headers.host));
  async function staticPage(res,name){
    const body=await readFile(new URL("./admin-ui/"+name,import.meta.url));
    res.writeHead(200,{"Content-Type":name.endsWith(".js")?"text/javascript; charset=utf-8":name.endsWith(".css")?"text/css; charset=utf-8":"text/html; charset=utf-8","Content-Length":body.length,"Cache-Control":"no-store","Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY"});res.end(body);return true;
  }
  async function repositories(){
    const entries=await readdir(root,{withFileTypes:true}).catch(e=>{if(e.code==="ENOENT")return [];throw e;});
    const ids=new Set([...data.vaults.map(v=>v.id),...entries.filter(e=>e.isDirectory()&&validVault(e.name)).map(e=>e.name),...staticUsers.flatMap(u=>[...u.vaults].filter(validVault)),...data.users.flatMap(u=>u.vaults)]);
    return [...ids].filter(id=>!deleted(id)).sort().map(id=>data.vaults.find(v=>v.id===id)||{id,name:id,enabled:true});
  }
  async function listActiveVaults(account){
    const all=await repositories();
    return all.filter(v=>v.enabled&&(account.vaults.has("*")||account.vaults.has(v.id))).map(({id,name})=>({id,name,path:"/vault/"+id+"/"}));
  }
  async function pendingDeletions(){
    const entries=await readdir(root,{withFileTypes:true}).catch(e=>{if(e.code==="ENOENT")return [];throw e;});
    return entries.filter(e=>deleted(e.name)).map(e=>({id:e.name,name:e.name,enabled:false,deleting:true}));
  }
  async function isAdminAuth(auth){
    if(!enabled)return false;
    await ready;
    if(setupMode&&!data.admin)return false;
    const raw=auth??"",stored=data.admin,parsed=parseBasic(raw);
    return stored?!!parsed&&parsed.username===stored.username&&await verifyHash("admin",raw,parsed.password,stored):same(raw,basic(admin.username,admin.password));
  }
  async function handle(req,res,route){
    if(route==="/v1/vaults"){
      if(req.method!=="GET"){json(res,405,{error:"GET required"},serverCapabilityHeaders());return true;}
      const account=await authenticate(req.headers.authorization);
      if(!account){json(res,401,{error:"Authentication required"},serverCapabilityHeaders());return true;}
      json(res,200,{vaults:await listActiveVaults(account)},serverCapabilityHeaders());return true;
    }
    if(route==="/v1/version"){
      if(req.method!=="GET"){json(res,405,{error:"GET required"},serverCapabilityHeaders());return true;}
      const account=await authenticate(req.headers.authorization);
      if(!account&&!await isAdminAuth(req.headers.authorization)){json(res,401,{error:"Authentication required"},serverCapabilityHeaders());return true;}
      json(res,200,serverInfo(),serverCapabilityHeaders());return true;
    }
    if(route!=="/admin"&&!route.startsWith("/admin/"))return false;
    if(!enabled){json(res,404,{error:"Administration is disabled"});return true;}
    await ready;
    const needsSetup=setupMode&&!data.admin;
    if(route==="/admin/api/setup"){
      if(!needsSetup){json(res,409,{error:"Administration is already initialized"});return true;}
      if(req.method!=="POST"){json(res,405,{error:"POST required"});return true;}
      if(!sameOriginWrite(req)){json(res,403,{error:"Same-origin initialization request required"});return true;}
      const input=await readBody(req);
      if(!input||typeof input!=="object"||Array.isArray(input)){json(res,400,{error:"Invalid initialization request"});return true;}
      if(!validUser(input.username)||input.username!==input.username.trim()||!validPassword(input.password)){json(res,400,{error:"Enter a valid username and non-empty password"});return true;}
      await serialized(async()=>{
        if(data.admin)throw fail("Administration is already initialized",409);
        if(staticUsers.some(u=>u.username===input.username)||data.users.some(u=>u.username===input.username))throw fail("Choose a username different from sync accounts");
        const salt=randomBytes(32).toString("hex"),hash=(await derive(input.password,Buffer.from(salt,"hex"),32)).toString("hex");
        await persist({...data,admin:{username:input.username,salt,hash}});
      });
      json(res,201,{ok:true});return true;
    }
    if(needsSetup){
      if(req.method==="GET"&&["/admin","/admin/","/admin/setup.js","/admin/style.css","/admin/ui.css"].includes(route))return staticPage(res,route.endsWith(".js")?"setup.js":route.endsWith(".css")?route.split("/").pop():"setup.html");
      json(res,403,{error:"Create the administrator before using management"});return true;
    }
    const authorized=await isAdminAuth(req.headers.authorization);
    if(!authorized){
      res.writeHead(401,{"WWW-Authenticate":'Basic realm="Compressed Sync Administration"',"Cache-Control":"no-store"});res.end("Administration authentication required");return true;
    }
    if(req.method==="GET"&&["/admin","/admin/","/admin/app.js","/admin/style.css","/admin/ui.css"].includes(route))return staticPage(res,route.endsWith(".js")?"app.js":route.endsWith(".css")?route.split("/").pop():"index.html");
    if(route==="/admin/api/state"&&req.method==="GET"){
      const vaults=[...await repositories(),...await pendingDeletions()];
      const mcpInfo=mcpStatus();
      const tokens=(data.mcpTokens??[]).map(({id,name,vaults:tv,readOnly,enabled:en,createdAt,lastUsedAt})=>({id,name,vaults:tv,readOnly,enabled:en,createdAt,lastUsedAt}));
      json(res,200,{vaults,users:[...staticUsers.map(u=>({username:u.username,vaults:[...u.vaults].filter(id=>!deleted(id)),gc:u.gc,enabled:true,managed:false})),...data.users.map(({username,vaults,gc,enabled})=>({username,vaults,gc,enabled,managed:true}))],gcEnabled:enableGc,server:serverInfo(),mcp:{enabled:!!mcpInfo.enabled,tokens,oauthGrants:mcpInfo.oauthGrants??[],activeRooms:mcpInfo.activeRooms??0}});return true;
    }
    if(route==="/admin/api/update-check"&&req.method==="GET"){
      const force=new URL(req.url??"/","http://localhost").searchParams.get("force")==="1";
      json(res,200,await checker.check({force}));return true;
    }
    const metric=/^\/admin\/api\/vaults\/([a-zA-Z0-9_-]{1,80})\/stats$/.exec(route);
    if(metric&&req.method==="GET"){
      if(!(await repositories()).some(v=>v.id===metric[1])){json(res,404,{error:"Repository not found"});return true;}
      json(res,200,await stats(root,metric[1]));return true;
    }
    if(req.method!=="POST"||!["/admin/api/vault","/admin/api/vault-delete","/admin/api/account","/admin/api/account-delete","/admin/api/mcp-token","/admin/api/mcp-token-delete","/admin/api/mcp-oauth-revoke"].includes(route)){json(res,404,{error:"Unknown administration endpoint"});return true;}
    // Basic authentication is automatically sent by browsers. Require a
    // non-simple same-origin JSON request to prevent cross-origin form/CSRF.
    if(!sameOriginWrite(req)){json(res,403,{error:"Same-origin administration request required"});return true;}
    const input=await readBody(req);
    if(!input||typeof input!=="object"||Array.isArray(input))throw fail("Invalid request");
    let responsePayload={ok:true};
    await serialized(async()=>{
      const next=structuredClone(data);
      if(route==="/admin/api/mcp-oauth-revoke"){
        if(typeof input.id!=="string"||!input.id)throw fail("Invalid OAuth grant ID");
        await revokeMcp("oauth",input.id);
        return;
      }
      if(route==="/admin/api/mcp-token-delete"){
        if(typeof input.id!=="string"||!/^[a-f0-9-]{36}$/.test(input.id))throw fail("Invalid MCP token ID");
        const prev=(next.mcpTokens??[]).find(t=>t.id===input.id);
        if(!prev)throw fail("MCP token not found",404);
        next.mcpTokens=(next.mcpTokens??[]).filter(t=>t.id!==input.id);
        await persist(next);
        await revokeMcp("token",input.id);
        return;
      }
      if(route==="/admin/api/mcp-token"){
        if(!validLabel(input.name)||!Array.isArray(input.vaults)||!input.vaults.length||input.vaults.length>256||input.vaults.some(v=>!(v==="*"||validVault(v)))||new Set(input.vaults).size!==input.vaults.length||typeof input.readOnly!=="boolean"||typeof input.enabled!=="boolean")throw fail("Invalid MCP token configuration");
        const available=new Set((await repositories()).map(v=>v.id));
        if(input.vaults.some(v=>v!=="*"&&!available.has(v)))throw fail("Choose existing repositories");
        next.mcpTokens=next.mcpTokens??[];
        if(input.id){
          const existing=next.mcpTokens.find(t=>t.id===input.id);
          if(!existing)throw fail("MCP token not found",404);
          existing.name=input.name.trim();existing.vaults=input.vaults;existing.readOnly=input.readOnly;existing.enabled=input.enabled;
          await persist(next);
          if(!existing.enabled)await revokeMcp("token",existing.id);
          responsePayload={ok:true,id:existing.id};
        }else{
          if(next.mcpTokens.length>=256)throw fail("MCP token limit reached");
          const id=randomUUID();
          const secret="cwmcp_pat_"+randomBytes(32).toString("hex");
          next.mcpTokens.push({id,name:input.name.trim(),hash:digest(secret).toString("hex"),vaults:input.vaults,readOnly:input.readOnly,enabled:input.enabled,createdAt:Date.now(),lastUsedAt:0});
          await persist(next);
          responsePayload={ok:true,id,token:secret};
        }
        return;
      }
      if(route==="/admin/api/vault-delete"){
        if(!validVault(input.id)||input.confirm!==input.id)throw fail("Confirm the repository ID");
        const id=input.id;
        if(!deleted(id)&&!(await repositories()).some(v=>v.id===id))throw fail("Repository not found",404);
        // Commit a durable denial before draining any requests. A deleted ID
        // cannot be recreated by a stale client, including wildcard accounts.
        if(!deleted(id)){
          next.deleted=[...(next.deleted??[]),id];
          next.vaults=next.vaults.filter(v=>v.id!==id);
          for(const user of next.users)user.vaults=user.vaults.filter(v=>v!==id);
          if(next.mcpTokens)for(const t of next.mcpTokens)t.vaults=t.vaults.filter(v=>v!==id);
          await persist(next);
        }
        try{
          await revoke(undefined,id,true);
          await revokeMcp("vault",id);
          await drain(id);
          await rm(join(root,id),{recursive:true,force:true});
        }catch{throw fail("Repository deletion incomplete; retry deletion",503);}
      }else if(route==="/admin/api/vault"){
        if(!validVault(input.id)||!validLabel(input.name)||typeof input.enabled!=="boolean")throw fail("Invalid repository ID or display name");
        if(deleted(input.id))throw fail("Repository ID was deleted; choose a new ID",409);
        const existing=next.vaults.find(v=>v.id===input.id);
        if(!existing&&next.vaults.length>=256)throw fail("Repository registry limit reached");
        const item={id:input.id,name:input.name.trim(),enabled:input.enabled};
        if(existing)Object.assign(existing,item);else next.vaults.push(item);
        await persist(next);
        if(!item.enabled){revoke(undefined,item.id);await revokeMcp("vault",item.id);}
      }else{
        if(!validUser(input.username)||staticUsers.some(u=>u.username===input.username)||input.username===(data.admin?.username??admin.username))throw fail("Static or administration accounts are not editable here");
        const previous=next.users.find(u=>u.username===input.username);
        if(route.endsWith("-delete")){
          if(!previous)throw fail("Managed account not found",404);
          next.users=next.users.filter(u=>u.username!==input.username);
        }else{
          if(!Array.isArray(input.vaults)||input.vaults.length>256||input.vaults.some(v=>!validVault(v))||new Set(input.vaults).size!==input.vaults.length||typeof input.enabled!=="boolean"||typeof input.gc!=="boolean")throw fail("Invalid account permissions");
          const available=new Set((await repositories()).map(v=>v.id));
          if(input.vaults.some(v=>!available.has(v)))throw fail("Choose existing repositories");
          if(!previous&&!validPassword(input.password)||input.password!==undefined&&input.password!==""&&!validPassword(input.password))throw fail("Password must not be empty or contain control characters (maximum 1024 characters)");
          if(!previous&&next.users.length>=256)throw fail("Managed account limit reached");
          const item={username:input.username,vaults:input.vaults,enabled:input.enabled,gc:input.gc&&enableGc,salt:previous?.salt,hash:previous?.hash};
          if(input.password){item.salt=randomBytes(32).toString("hex");item.hash=(await derive(input.password,Buffer.from(item.salt,"hex"),32)).toString("hex");}
          if(previous)Object.assign(previous,item);else next.users.push(item);
        }
        await persist(next);revoke(input.username);
        if(route.endsWith("-delete")||!input.enabled)await revokeMcp("user",input.username);
      }
    });
    json(res,200,responsePayload);return true;
  }
  return {authenticate,authenticateMcpToken,userSnapshot,listActiveVaults,handle,active,setRevoker:fn=>{revoke=fn;},setMcpHooks:({revoke:r,status:s})=>{if(r)revokeMcp=r;if(s)mcpStatus=s;},ready};
}
