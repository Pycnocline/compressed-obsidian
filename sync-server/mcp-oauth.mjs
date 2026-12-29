import {createHash,randomBytes,randomUUID,timingSafeEqual} from "node:crypto";
import {mkdir,open,readFile,rename,unlink} from "node:fs/promises";
import {join} from "node:path";

const ACCESS_TTL_MS=60*60*1000;
const REFRESH_TTL_MS=30*24*60*60*1000;
const CODE_TTL_MS=5*60*1000;
const MAX_CLIENTS=256;
const MAX_GRANTS=512;
const MAX_CODES=256;
const MAX_BODY=64*1024;
const OAUTH_FILE=".mcp-oauth.json";
const SCOPES=["mcp:read","mcp:write","offline_access"];
const missing=err=>err?.code==="ENOENT";

const sha256Hex=v=>createHash("sha256").update(v).digest("hex");
const sha256Buf=v=>createHash("sha256").update(v).digest();
const safeEq=(a,b)=>typeof a==="string"&&typeof b==="string"&&timingSafeEqual(sha256Buf(a),sha256Buf(b));
const b64url=buf=>Buffer.from(buf).toString("base64").replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const escHtml=v=>String(v??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");

function corsHeaders(req){
  const origin=req.headers.origin;
  const h={
    "Access-Control-Allow-Methods":"GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":"Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, X-MCP-Agent-Name",
    "Access-Control-Expose-Headers":"Mcp-Session-Id, WWW-Authenticate",
    "Access-Control-Max-Age":"86400",
  };
  if(origin&&/^https?:\/\//i.test(origin)){
    h["Access-Control-Allow-Origin"]=origin;
    h["Vary"]="Origin";
  }else{
    h["Access-Control-Allow-Origin"]="*";
  }
  return h;
}

function sendJson(req,res,status,body,extra={}){
  const data=Buffer.from(JSON.stringify(body));
  res.writeHead(status,{
    "Content-Type":"application/json; charset=utf-8",
    "Content-Length":data.length,
    "Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff",
    ...corsHeaders(req),
    ...extra,
  });
  res.end(data);
}

function sendHtml(res,status,html,extra={}){
  const data=Buffer.from(html,"utf8");
  res.writeHead(status,{
    "Content-Type":"text/html; charset=utf-8",
    "Content-Length":data.length,
    "Cache-Control":"no-store",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options":"nosniff",
    "Referrer-Policy":"no-referrer",
    "X-Frame-Options":"DENY",
    ...extra,
  });
  res.end(data);
}

function isValidRedirectUri(uri){
  if(typeof uri!=="string"||uri.length>2048)return false;
  let parsed;
  try{parsed=new URL(uri);}catch{return false;}
  if(parsed.hash)return false;
  if(parsed.protocol==="https:")return true;
  if(parsed.protocol==="http:"){
    return parsed.hostname==="localhost"||parsed.hostname==="127.0.0.1"||parsed.hostname==="[::1]";
  }
  return false;
}

function isCimdClientId(clientId){
  if(typeof clientId!=="string"||clientId.length>1024||!clientId.startsWith("https://"))return false;
  try{
    const parsed=new URL(clientId);
    return parsed.protocol==="https:"&&parsed.pathname.length>1&&!parsed.hash;
  }catch{
    return false;
  }
}

function parseCookies(header){
  const out={};
  if(typeof header!=="string")return out;
  for(const part of header.split(";")){
    const idx=part.indexOf("=");
    if(idx<1)continue;
    out[part.slice(0,idx).trim()]=part.slice(idx+1).trim();
  }
  return out;
}

async function readBodyRaw(req){
  let total=0;
  const chunks=[];
  for await(const chunk of req){
    total+=chunk.length;
    if(total>MAX_BODY)throw Object.assign(Error("Request body too large"),{status:413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readParams(req){
  const raw=await readBodyRaw(req);
  const ct=(req.headers["content-type"]||"").toLowerCase();
  if(ct.includes("application/json")){
    try{const obj=JSON.parse(raw);return obj&&typeof obj==="object"&&!Array.isArray(obj)?obj:{};}
    catch{throw Object.assign(Error("Invalid JSON body"),{status:400});}
  }
  const params=new URLSearchParams(raw);
  const obj={};
  for(const [k,v] of params.entries())obj[k]=v;
  return obj;
}

function guessAgentName(clientName,clientId){
  const text=String(clientName||clientId||"AI Agent").toLowerCase();
  if(text.includes("gemini")||text.includes("google"))return "Gemini";
  if(text.includes("chatgpt")||text.includes("openai"))return "ChatGPT";
  if(text.includes("claude")||text.includes("anthropic"))return "Claude";
  if(text.includes("cursor"))return "Cursor";
  return String(clientName||"AI Agent").trim().slice(0,60)||"AI Agent";
}

function consentHtml({csrf,params,clientLabel,redirectOrigin,defaultAgent,scopeReadOnly,error=""}){
  const hidden=[
    ["csrf",csrf],
    ["client_id",params.client_id],
    ["redirect_uri",params.redirect_uri],
    ["state",params.state||""],
    ["code_challenge",params.code_challenge],
    ["code_challenge_method",params.code_challenge_method],
    ["scope",params.scope||""],
    ["resource",params.resource||""],
    ["client_name",clientLabel],
  ].map(([k,v])=>`<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`).join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权 MCP 协作 · Compressed Sync</title>
<style>
  :root{color-scheme:light dark;--bg:#f5f5f7;--card:#ffffff;--fg:#111827;--muted:#6b7280;--border:#e5e7eb;--accent:#2563eb;--danger:#dc2626;}
  @media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--fg:#f3f4f6;--muted:#9ca3af;--border:#2c313c;--accent:#3b82f6;--danger:#f87171;}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--fg)}
  .card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:24px;box-shadow:0 8px 30px rgba(0,0,0,.08)}
  h1{margin:0 0 6px;font-size:20px}
  .sub{margin:0 0 16px;font-size:13px;color:var(--muted);line-height:1.5;overflow-wrap:anywhere}
  .client{padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:16px;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
  .client strong{display:block;font-size:14px}
  label{display:block;margin-bottom:12px;font-size:13px;font-weight:500}
  input[type=text],input[type=password],select{display:block;width:100%;margin-top:6px;padding:9px 11px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--fg);font-size:14px}
  .err{margin:0 0 12px;padding:9px 11px;border-radius:8px;background:rgba(220,38,38,.1);color:var(--danger);font-size:13px}
  .actions{display:flex;gap:10px;margin-top:18px}
  button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid var(--border);font-size:14px;font-weight:600;cursor:pointer;background:transparent;color:var(--fg)}
  button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
</style>
</head>
<body>
<main class="card">
  <h1>授权 AI 接入协作</h1>
  <p class="sub">Authorize MCP access to your Compressed Sync vaults.</p>
  <div class="client">
    <strong>${escHtml(clientLabel)}</strong>
    <div>回调地址 / Redirect: ${escHtml(redirectOrigin)}</div>
    ${params.resource?`<div>资源 / Resource: ${escHtml(params.resource)}</div>`:""}
  </div>
  ${error?`<p class="err" role="alert">${escHtml(error)}</p>`:""}
  <form method="post" action="/oauth/authorize">
    ${hidden}
    <label>同步账户用户名 / Username
      <input type="text" name="username" autocomplete="username" required maxlength="128">
    </label>
    <label>密码 / Password
      <input type="password" name="password" autocomplete="current-password" required maxlength="1024">
    </label>
    <label>协作权限 / Permission
      <select name="access">
        <option value="readwrite"${scopeReadOnly?"":" selected"}>读写与实时协作 (Read, edit & collaborate)</option>
        <option value="readonly"${scopeReadOnly?" selected":""}>仅只读 (Read-only)</option>
      </select>
    </label>
    <label>协作显示名称 / Agent Name
      <input type="text" name="agent_name" value="${escHtml(defaultAgent)}" maxlength="60">
    </label>
    <div class="actions">
      <button type="submit" name="decision" value="deny" formnovalidate>拒绝 / Deny</button>
      <button type="submit" name="decision" value="allow" class="primary">授权 / Authorize</button>
    </div>
  </form>
</main>
</body>
</html>`;
}

export function createMcpOAuth({root,management,publicUrl,trustProxy=true,onRevoke=()=>{}}){
  const file=join(root,OAUTH_FILE);
  let state={version:1,clients:[],grants:[]};
  let schemaError=null;
  let corruptBackupPending=false;
  const authCodes=new Map();
  let queue=Promise.resolve();

  const ready=(async()=>{
    try{
      const raw=await readFile(file,"utf8");
      const parsed=JSON.parse(raw);
      if(typeof parsed?.version==="number"&&Number.isInteger(parsed.version)&&parsed.version>1){
        schemaError=Object.assign(Error("MCP OAuth state requires a newer sync-server (schema v"+parsed.version+", supported v1)"),{status:503});
        console.warn("Compressed Sync MCP OAuth:",schemaError.message);
        return;
      }
      if(parsed?.version===1&&Array.isArray(parsed.clients)&&Array.isArray(parsed.grants)){
        state={version:1,clients:parsed.clients,grants:parsed.grants};
      }else{
        corruptBackupPending=true;
        console.warn("Compressed Sync MCP OAuth: unrecognized state schema; backing up before rewrite");
      }
    }catch(e){
      if(!missing(e)){
        corruptBackupPending=true;
        console.warn("Compressed Sync MCP OAuth: could not load state",e.message);
      }
    }
  })();
  void ready.catch(()=>{});

  const serialized=fn=>{const p=queue.catch(()=>{}).then(fn);queue=p;return p;};

  async function persist(next){
    if(schemaError)throw schemaError;
    await mkdir(root,{recursive:true,mode:0o700});
    if(corruptBackupPending){
      try{
        const raw=await readFile(file);
        const backup=join(root,".mcp-oauth.corrupt-"+Date.now()+".json");
        const bh=await open(backup,"wx",0o600);
        try{await bh.writeFile(raw);await bh.sync();}finally{await bh.close();}
      }catch(e){if(!missing(e))console.warn("Compressed Sync MCP OAuth: corrupt backup failed",e.message);}
      corruptBackupPending=false;
    }
    const tmp=file+".tmp-"+randomUUID();
    let h;
    try{
      h=await open(tmp,"wx",0o600);
      await h.writeFile(JSON.stringify(next,null,2));
      await h.sync();
      await h.close();
      h=undefined;
      await rename(tmp,file);
    }finally{
      await h?.close().catch(()=>{});
      await unlink(tmp).catch(e=>{if(!missing(e))throw e;});
    }
    state=next;
  }

  function resolveOrigin(req){
    if(publicUrl){
      try{return new URL(publicUrl).origin;}catch{}
    }
    const xfProto=trustProxy&&typeof req.headers["x-forwarded-proto"]==="string"?req.headers["x-forwarded-proto"].split(",")[0].trim():"";
    const xfHost=trustProxy&&typeof req.headers["x-forwarded-host"]==="string"?req.headers["x-forwarded-host"].split(",")[0].trim():"";
    const proto=xfProto==="https"||xfProto==="http"?xfProto:(req.socket?.encrypted?"https":"http");
    const host=xfHost||req.headers.host||"127.0.0.1";
    return proto+"://"+host;
  }

  function pruneExpiredCodes(){
    const now=Date.now();
    for(const [k,v] of authCodes)if(v.expiresAt<=now)authCodes.delete(k);
  }

  function lookupClient(clientId){
    const registered=state.clients.find(c=>c.client_id===clientId);
    if(registered)return registered;
    if(isCimdClientId(clientId)){
      return {client_id:clientId,client_name:new URL(clientId).hostname,cimd:true,redirect_uris:null};
    }
    return null;
  }

  function validateClientRedirect(client,redirectUri){
    if(!client||!isValidRedirectUri(redirectUri))return false;
    if(client.cimd)return redirectUri.startsWith("https://")||redirectUri.startsWith("http://localhost")||redirectUri.startsWith("http://127.0.0.1");
    return Array.isArray(client.redirect_uris)&&client.redirect_uris.includes(redirectUri);
  }

  function extractVaultFromResource(resource){
    if(typeof resource!=="string"||!resource)return null;
    try{
      const m=/^\/vault\/([a-zA-Z0-9_-]{1,80})\/mcp\/?$/.exec(new URL(resource).pathname);
      return m?m[1]:null;
    }catch{
      return null;
    }
  }

  function redirectWithParams(res,redirectUri,params){
    const target=new URL(redirectUri);
    for(const [k,v] of Object.entries(params)){
      if(v!==undefined&&v!==null&&v!=="")target.searchParams.set(k,String(v));
    }
    res.writeHead(302,{Location:target.href,"Cache-Control":"no-store"});
    res.end();
  }

  async function handle(req,res,route){
    if(route==="/.well-known/oauth-protected-resource"||route==="/.well-known/oauth-protected-resource/mcp"||/^\/\.well-known\/oauth-protected-resource\/vault\/([a-zA-Z0-9_-]{1,80})\/mcp$/.test(route)){
      if(req.method==="OPTIONS"){res.writeHead(204,corsHeaders(req));res.end();return true;}
      if(req.method!=="GET"){sendJson(req,res,405,{error:"method_not_allowed"});return true;}
      const origin=resolveOrigin(req);
      const resourcePath=route==="/.well-known/oauth-protected-resource"?"/mcp":route.slice("/.well-known/oauth-protected-resource".length);
      sendJson(req,res,200,{
        resource:origin+resourcePath,
        authorization_servers:[origin],
        scopes_supported:SCOPES,
        bearer_methods_supported:["header"],
        resource_documentation:origin+"/admin/",
      });
      return true;
    }

    if(route==="/.well-known/oauth-authorization-server"||route==="/.well-known/openid-configuration"){
      if(req.method==="OPTIONS"){res.writeHead(204,corsHeaders(req));res.end();return true;}
      if(req.method!=="GET"){sendJson(req,res,405,{error:"method_not_allowed"});return true;}
      const origin=resolveOrigin(req);
      sendJson(req,res,200,{
        issuer:origin,
        authorization_endpoint:origin+"/oauth/authorize",
        token_endpoint:origin+"/oauth/token",
        registration_endpoint:origin+"/oauth/register",
        revocation_endpoint:origin+"/oauth/revoke",
        response_types_supported:["code"],
        response_modes_supported:["query"],
        grant_types_supported:["authorization_code","refresh_token"],
        code_challenge_methods_supported:["S256"],
        token_endpoint_auth_methods_supported:["none","client_secret_post"],
        scopes_supported:SCOPES,
        authorization_response_iss_parameter_supported:true,
        client_id_metadata_document_supported:true,
      });
      return true;
    }

    if(route==="/oauth/register"){
      await ready;
      if(req.method==="OPTIONS"){res.writeHead(204,corsHeaders(req));res.end();return true;}
      if(req.method!=="POST"){sendJson(req,res,405,{error:"method_not_allowed"});return true;}
      const input=await readParams(req);
      const redirectUris=input.redirect_uris;
      if(!Array.isArray(redirectUris)||!redirectUris.length||redirectUris.length>16||redirectUris.some(u=>!isValidRedirectUri(u))){
        sendJson(req,res,400,{error:"invalid_redirect_uri",error_description:"Provide valid HTTPS or loopback redirect_uris."});
        return true;
      }
      const clientId="cwmcp_client_"+randomBytes(16).toString("hex");
      const clientName=typeof input.client_name==="string"&&input.client_name.trim()?input.client_name.trim().slice(0,120):"MCP Client";
      const record={
        client_id:clientId,
        client_name:clientName,
        redirect_uris:redirectUris,
        grant_types:["authorization_code","refresh_token"],
        response_types:["code"],
        token_endpoint_auth_method:"none",
        created_at:Math.floor(Date.now()/1000),
      };
      await serialized(async()=>{
        const clients=[...state.clients.slice(-(MAX_CLIENTS-1)),record];
        await persist({...state,clients});
      });
      sendJson(req,res,201,{
        client_id:record.client_id,
        client_id_issued_at:record.created_at,
        client_name:record.client_name,
        redirect_uris:record.redirect_uris,
        grant_types:record.grant_types,
        response_types:record.response_types,
        token_endpoint_auth_method:record.token_endpoint_auth_method,
      });
      return true;
    }

    if(route==="/oauth/authorize"){
      await ready;
      const origin=resolveOrigin(req);
      if(req.method==="GET"){
        const url=new URL(req.url??"/oauth/authorize","http://localhost");
        const params={
          response_type:url.searchParams.get("response_type")||"",
          client_id:url.searchParams.get("client_id")||"",
          redirect_uri:url.searchParams.get("redirect_uri")||"",
          state:url.searchParams.get("state")||"",
          code_challenge:url.searchParams.get("code_challenge")||"",
          code_challenge_method:url.searchParams.get("code_challenge_method")||"",
          scope:url.searchParams.get("scope")||"",
          resource:url.searchParams.get("resource")||"",
        };
        const client=lookupClient(params.client_id);
        if(!client||!validateClientRedirect(client,params.redirect_uri)){
          sendHtml(res,400,"<h1>Invalid client or redirect_uri</h1>");
          return true;
        }
        if(params.response_type!=="code"||!params.code_challenge||params.code_challenge_method!=="S256"){
          redirectWithParams(res,params.redirect_uri,{error:"invalid_request",error_description:"code response and PKCE S256 required",state:params.state,iss:origin});
          return true;
        }
        const csrf=randomBytes(24).toString("hex");
        const scopeTokens=params.scope.split(/\s+/).filter(Boolean);
        const scopeReadOnly=scopeTokens.includes("mcp:read")&&!scopeTokens.includes("mcp:write");
        const clientLabel=client.client_name||params.client_id;
        const redirectOrigin=new URL(params.redirect_uri).origin;
        const secure=origin.startsWith("https://")?"; Secure":"";
        sendHtml(res,200,consentHtml({csrf,params,clientLabel,redirectOrigin,defaultAgent:guessAgentName(clientLabel,params.client_id),scopeReadOnly}),{
          "Set-Cookie":`cw_oauth_csrf=${csrf}; HttpOnly; SameSite=Lax; Path=/oauth/authorize; Max-Age=600${secure}`,
        });
        return true;
      }
      if(req.method==="POST"){
        const params=await readParams(req);
        const client=lookupClient(params.client_id);
        if(!client||!validateClientRedirect(client,params.redirect_uri)){
          sendHtml(res,400,"<h1>Invalid client or redirect_uri</h1>");
          return true;
        }
        const cookies=parseCookies(req.headers.cookie);
        if(!cookies.cw_oauth_csrf||!params.csrf||!safeEq(cookies.cw_oauth_csrf,params.csrf)){
          sendHtml(res,403,"<h1>Invalid CSRF session. Reload authorization page.</h1>");
          return true;
        }
        if(params.decision==="deny"){
          redirectWithParams(res,params.redirect_uri,{error:"access_denied",state:params.state,iss:origin});
          return true;
        }
        if(!params.code_challenge||params.code_challenge_method!=="S256"){
          redirectWithParams(res,params.redirect_uri,{error:"invalid_request",state:params.state,iss:origin});
          return true;
        }
        const username=String(params.username||"");
        const password=String(params.password||"");
        const authHeader="Basic "+Buffer.from(username+":"+password).toString("base64");
        const account=await management.authenticate(authHeader);
        if(!account){
          const scopeReadOnly=params.access==="readonly";
          const clientLabel=client.client_name||params.client_id;
          sendHtml(res,401,consentHtml({
            csrf:cookies.cw_oauth_csrf,
            params,
            clientLabel,
            redirectOrigin:new URL(params.redirect_uri).origin,
            defaultAgent:String(params.agent_name||guessAgentName(clientLabel,params.client_id)).slice(0,60),
            scopeReadOnly,
            error:"用户名或密码错误 / Invalid username or password",
          }));
          return true;
        }
        pruneExpiredCodes();
        if(authCodes.size>=MAX_CODES)authCodes.delete(authCodes.keys().next().value);
        const code="cwmcp_code_"+randomBytes(24).toString("hex");
        const readOnly=params.access==="readonly";
        const agentName=String(params.agent_name||guessAgentName(client.client_name,params.client_id)).trim().slice(0,60)||"AI Agent";
        authCodes.set(sha256Hex(code),{
          clientId:params.client_id,
          clientName:client.client_name||params.client_id,
          redirectUri:params.redirect_uri,
          codeChallenge:params.code_challenge,
          username:account.username,
          readOnly,
          agentName,
          resource:params.resource||"",
          scope:readOnly?"mcp:read offline_access":"mcp:read mcp:write offline_access",
          expiresAt:Date.now()+CODE_TTL_MS,
        });
        redirectWithParams(res,params.redirect_uri,{code,state:params.state,iss:origin});
        return true;
      }
      sendJson(req,res,405,{error:"method_not_allowed"});
      return true;
    }

    if(route==="/oauth/token"){
      await ready;
      if(req.method==="OPTIONS"){res.writeHead(204,corsHeaders(req));res.end();return true;}
      if(req.method!=="POST"){sendJson(req,res,405,{error:"method_not_allowed"});return true;}
      const params=await readParams(req);
      const grantType=params.grant_type;
      if(grantType==="authorization_code"){
        const code=String(params.code||"");
        const codeHash=sha256Hex(code);
        const record=authCodes.get(codeHash);
        authCodes.delete(codeHash); // Single-use code.
        if(!record||record.expiresAt<=Date.now()){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"Authorization code invalid or expired"});
          return true;
        }
        if(params.client_id&&params.client_id!==record.clientId){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"client_id mismatch"});
          return true;
        }
        if(params.redirect_uri&&params.redirect_uri!==record.redirectUri){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"redirect_uri mismatch"});
          return true;
        }
        if(record.resource&&params.resource&&params.resource!==record.resource){
          sendJson(req,res,400,{error:"invalid_target",error_description:"resource mismatch"});
          return true;
        }
        const verifier=String(params.code_verifier||"");
        const expected=b64url(sha256Buf(verifier));
        if(!verifier||!safeEq(expected,record.codeChallenge)){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"PKCE verification failed"});
          return true;
        }
        const user=await management.userSnapshot(record.username);
        if(!user){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"User account is disabled"});
          return true;
        }
        const accessToken="cwmcp_at_"+randomBytes(32).toString("hex");
        const refreshToken="cwmcp_rt_"+randomBytes(32).toString("hex");
        const now=Date.now();
        const grant={
          id:randomUUID(),
          clientId:record.clientId,
          clientName:record.clientName,
          username:record.username,
          agentName:record.agentName,
          readOnly:record.readOnly,
          resource:record.resource,
          scope:record.scope,
          accessHash:sha256Hex(accessToken),
          accessExpiresAt:now+ACCESS_TTL_MS,
          refreshHash:sha256Hex(refreshToken),
          refreshExpiresAt:now+REFRESH_TTL_MS,
          createdAt:now,
          lastUsedAt:now,
        };
        await serialized(async()=>{
          const grants=[...state.grants.filter(g=>g.refreshExpiresAt>now).slice(-(MAX_GRANTS-1)),grant];
          await persist({...state,grants});
        });
        sendJson(req,res,200,{
          access_token:accessToken,
          token_type:"Bearer",
          expires_in:Math.floor(ACCESS_TTL_MS/1000),
          refresh_token:refreshToken,
          scope:grant.scope,
        });
        return true;
      }
      if(grantType==="refresh_token"){
        const rt=String(params.refresh_token||"");
        if(!rt){sendJson(req,res,400,{error:"invalid_request"});return true;}
        const rtHash=sha256Hex(rt);
        const now=Date.now();
        const rotated=await serialized(async()=>{
          const idx=state.grants.findIndex(g=>safeEq(g.refreshHash,rtHash));
          if(idx<0)return null;
          const old=state.grants[idx];
          if(old.refreshExpiresAt<=now)return null;
          if(params.client_id&&params.client_id!==old.clientId)return null;
          const user=await management.userSnapshot(old.username);
          if(!user)return null;
          const accessToken="cwmcp_at_"+randomBytes(32).toString("hex");
          const refreshToken="cwmcp_rt_"+randomBytes(32).toString("hex");
          const next={
            ...old,
            accessHash:sha256Hex(accessToken),
            accessExpiresAt:now+ACCESS_TTL_MS,
            refreshHash:sha256Hex(refreshToken),
            refreshExpiresAt:now+REFRESH_TTL_MS,
            lastUsedAt:now,
          };
          const grants=[...state.grants];
          grants[idx]=next;
          await persist({...state,grants});
          return {accessToken,refreshToken,scope:next.scope};
        });
        if(!rotated){
          sendJson(req,res,400,{error:"invalid_grant",error_description:"Refresh token invalid or revoked"});
          return true;
        }
        sendJson(req,res,200,{
          access_token:rotated.accessToken,
          token_type:"Bearer",
          expires_in:Math.floor(ACCESS_TTL_MS/1000),
          refresh_token:rotated.refreshToken,
          scope:rotated.scope,
        });
        return true;
      }
      sendJson(req,res,400,{error:"unsupported_grant_type"});
      return true;
    }

    if(route==="/oauth/revoke"){
      await ready;
      if(req.method==="OPTIONS"){res.writeHead(204,corsHeaders(req));res.end();return true;}
      if(req.method!=="POST"){sendJson(req,res,405,{error:"method_not_allowed"});return true;}
      const params=await readParams(req);
      const token=String(params.token||"");
      if(token){
        const hash=sha256Hex(token);
        const removed=[];
        await serialized(async()=>{
          const nextGrants=state.grants.filter(g=>{
            const hit=safeEq(g.accessHash,hash)||safeEq(g.refreshHash,hash);
            if(hit)removed.push(g.id);
            return !hit;
          });
          if(removed.length)await persist({...state,grants:nextGrants});
        });
        for(const id of removed)onRevoke("oauth",id);
      }
      sendJson(req,res,200,{ok:true});
      return true;
    }

    return false;
  }

  async function authenticateBearer(token){
    await ready;
    if(typeof token!=="string"||!token.startsWith("cwmcp_at_"))return null;
    const hash=sha256Hex(token);
    const now=Date.now();
    const grant=state.grants.find(g=>safeEq(g.accessHash,hash));
    if(!grant||grant.accessExpiresAt<=now)return null;
    const user=await management.userSnapshot(grant.username);
    if(!user)return null;
    const scopedVault=extractVaultFromResource(grant.resource);
    const vaults=new Set(scopedVault?(user.vaults.has("*")||user.vaults.has(scopedVault)?[scopedVault]:[]):[...user.vaults]);
    if(!vaults.size)return null;
    grant.lastUsedAt=now;
    return {
      kind:"oauth",
      grantId:grant.id,
      username:grant.username,
      agentName:grant.agentName,
      vaults,
      readOnly:!!grant.readOnly,
    };
  }

  function listGrants(){
    const now=Date.now();
    return state.grants.filter(g=>g.refreshExpiresAt>now).map(g=>({
      id:g.id,
      clientName:g.clientName,
      username:g.username,
      agentName:g.agentName,
      readOnly:!!g.readOnly,
      resource:g.resource||"",
      createdAt:g.createdAt,
      lastUsedAt:g.lastUsedAt,
    }));
  }

  async function revokeGrant(id){
    await ready;
    const ok=await serialized(async()=>{
      const next=state.grants.filter(g=>g.id!==id);
      if(next.length===state.grants.length)return false;
      await persist({...state,grants:next});
      return true;
    });
    if(ok)onRevoke("oauth",id);
    return ok;
  }

  async function revokeUser(username){
    await ready;
    const removed=[];
    await serialized(async()=>{
      const next=state.grants.filter(g=>{
        if(g.username===username){removed.push(g.id);return false;}
        return true;
      });
      if(removed.length)await persist({...state,grants:next});
    });
    for(const id of removed)onRevoke("oauth",id);
  }

  async function revokeVault(vaultId){
    await ready;
    const removed=[];
    await serialized(async()=>{
      const next=state.grants.filter(g=>{
        if(extractVaultFromResource(g.resource)===vaultId){removed.push(g.id);return false;}
        return true;
      });
      if(removed.length)await persist({...state,grants:next});
    });
    for(const id of removed)onRevoke("oauth",id);
  }

  function close(){
    authCodes.clear();
  }

  return {resolveOrigin,handle,authenticateBearer,listGrants,revokeGrant,revokeUser,revokeVault,close,corsHeaders};
}
