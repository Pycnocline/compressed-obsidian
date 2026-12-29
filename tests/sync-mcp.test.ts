import {describe,it} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash,randomBytes} from "node:crypto";
import WebSocket from "ws";
import * as Y from "yjs";
import {Awareness,applyAwarenessUpdate,encodeAwarenessUpdate} from "y-protocols/awareness";
import {createSyncServer} from "../sync-server/server.mjs";
import {deriveRoomCrypto,sha256Hex} from "../sync-server/vault-crypto.mjs";
import {applyEditToYDoc,projectionHash,seedMarkdownDoc,yDocToMarkdown} from "../sync-server/collab-bridge.mjs";
import {WebDavRepository} from "../src/sync-remote.ts";
import {readIndex} from "../src/workspace-model.ts";
import {sha256,textBytes} from "../src/sync-model.ts";

const b64url=(buf:Buffer)=>buf.toString("base64").replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");

function basic(user:string,pass:string){
  return "Basic "+Buffer.from(`${user}:${pass}`).toString("base64");
}

function makeFetchTransport(){
  return async(req:{url:string;method:string;headers:Record<string,string>;body?:ArrayBuffer})=>{
    const res=await fetch(req.url,{
      method:req.method,
      headers:req.headers,
      body:req.body?Buffer.from(req.body):undefined,
    });
    const headers:Record<string,string>={};
    res.headers.forEach((v,k)=>{headers[k]=v;});
    return {status:res.status,headers,arrayBuffer:await res.arrayBuffer()};
  };
}

async function rpc(url:string,authHeader:string,body:unknown,sessionId?:string,extraHeaders:Record<string,string>={}){
  const headers:Record<string,string>={
    "Content-Type":"application/json",
    Accept:"application/json, text/event-stream",
    Authorization:authHeader,
    ...extraHeaders,
  };
  if(sessionId)headers["Mcp-Session-Id"]=sessionId;
  const res=await fetch(url,{method:"POST",headers,body:JSON.stringify(body)});
  const text=await res.text();
  return {
    status:res.status,
    headers:res.headers,
    sessionId:res.headers.get("mcp-session-id")||undefined,
    json:text?JSON.parse(text):undefined,
  };
}

async function adminPost(origin:string,adminAuth:string,route:string,data:unknown){
  const res=await fetch(origin+route,{
    method:"POST",
    headers:{"Content-Type":"application/json","X-CW-Admin":"1",Authorization:adminAuth},
    body:JSON.stringify(data),
  });
  return {status:res.status,json:await res.json().catch(()=>({}))};
}

async function withServer(fn:(ctx:{origin:string;root:string;adminAuth:string;userAuth:string;key:string})=>Promise<void>,opts?:{mcp?:{enabled?:boolean;publicUrl?:string;checkpointDebounceMs?:number}}){
  const dir=await mkdtemp(join(tmpdir(),"cw-mcp-test-"));
  const admin={username:"admin",password:"admin-secret-123456"};
  const adminAuth=basic(admin.username,admin.password);
  const userAuth=basic("alice","alice-secret-123456");
  const server=createSyncServer({root:dir,admin,mcp:opts?.mcp});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  try{
    assert.equal((await adminPost(origin,adminAuth,"/admin/api/vault",{id:"notes",name:"Notes",enabled:true})).status,200);
    assert.equal((await adminPost(origin,adminAuth,"/admin/api/vault",{id:"other",name:"Other",enabled:true})).status,200);
    assert.equal((await adminPost(origin,adminAuth,"/admin/api/account",{username:"alice",password:"alice-secret-123456",vaults:["notes","other"],enabled:true,gc:false})).status,200);
    const keyRes=await fetch(origin+"/vault/notes/repository-key",{method:"POST",headers:{Authorization:userAuth,"X-CW-Key":"1","X-CW-Create":"1"}});
    assert.equal(keyRes.status,200);
    const {key}=await keyRes.json() as {key:string};
    await fn({origin,root:dir,adminAuth,userAuth,key});
  }finally{
    server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    await rm(dir,{recursive:true,force:true});
  }
}

function buildMarkdownDoc(markdown:string){
  const doc=new Y.Doc();
  seedMarkdownDoc(doc,markdown);
  return doc;
}

describe("sync-server MCP Streamable HTTP & OAuth 2.1",()=>{
  it("exposes Gemini-strict tool schemas, ChatGPT annotations, resources, prompts, SSE notifications, and stateless calls",async()=>{
    await withServer(async({origin,adminAuth,userAuth})=>{
      // Unauthenticated request must return 401 with RFC 9728 resource_metadata.
      const unauth=await fetch(origin+"/mcp",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{}})});
      assert.equal(unauth.status,401);
      const wwwAuth=unauth.headers.get("www-authenticate")||"";
      assert.match(wwwAuth,/Bearer/);
      assert.match(wwwAuth,/resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);

      // Initialize stateful session using Basic Auth.
      const init=await rpc(origin+"/mcp",userAuth,{
        jsonrpc:"2.0",id:1,method:"initialize",
        params:{protocolVersion:"2025-11-25",clientInfo:{name:"gemini-test",version:"1.0.0"},capabilities:{}},
      });
      assert.equal(init.status,200);
      assert.ok(init.sessionId);
      assert.equal(init.json.result.protocolVersion,"2025-11-25");

      // Notification returns 202.
      const notif=await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",method:"notifications/initialized"},init.sessionId);
      assert.equal(notif.status,202);

      // Ping + tools/list + Gemini schema strictness assertions.
      assert.deepEqual((await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:2,method:"ping"},init.sessionId)).json.result,{});
      const list=await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:3,method:"tools/list"},init.sessionId);
      const tools=list.json.result.tools as Array<{name:string;description:string;inputSchema:Record<string,unknown>;annotations:Record<string,unknown>}>;
      assert.equal(tools.length,11);
      const forbidden=new Set(["$schema","$ref","$defs","anyOf","oneOf","allOf","additionalProperties"]);
      const allowedTypes=new Set(["string","integer","number","boolean","array","object"]);
      const checkSchema=(obj:Record<string,unknown>,label:string)=>{
        for(const [k,v] of Object.entries(obj)){
          assert.ok(!forbidden.has(k),`${label} contains forbidden schema keyword: ${k}`);
          if(k==="type")assert.ok(typeof v==="string"&&allowedTypes.has(v),`${label} has invalid type: ${String(v)}`);
          if(v&&typeof v==="object"&&!Array.isArray(v))checkSchema(v as Record<string,unknown>,`${label}.${k}`);
        }
      };
      for(const t of tools){
        assert.ok(t.description.length>0,t.name+" description");
        assert.equal(t.inputSchema.type,"object",t.name+" root object");
        checkSchema(t.inputSchema,t.name);
        assert.equal(typeof t.annotations?.readOnlyHint,"boolean",t.name+" readOnlyHint");
      }

      // Stateless call without Mcp-Session-Id works.
      const stateless=await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:4,method:"tools/call",params:{name:"list_vaults",arguments:{}}});
      assert.equal(stateless.status,200);
      assert.equal(stateless.json.result.structuredContent.vaults.length,2);

      // Prompts list & get.
      const prompts=await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:5,method:"prompts/list"},init.sessionId);
      assert.equal(prompts.json.result.prompts.length,2);
      const promptGet=await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:6,method:"prompts/get",params:{name:"summarize_note",arguments:{path:"A.md",vault:"notes"}}},init.sessionId);
      assert.match(promptGet.json.result.messages[0].content.text,/A\.md/);

      // SSE stream receives notifications/resources/updated on note creation.
      const sseAbort=new AbortController();
      const sseRes=await fetch(origin+"/mcp",{method:"GET",headers:{Authorization:userAuth,"Mcp-Session-Id":init.sessionId!},signal:sseAbort.signal});
      assert.equal(sseRes.status,200);
      const reader=sseRes.body!.getReader();
      await rpc(origin+"/mcp",userAuth,{jsonrpc:"2.0",id:7,method:"resources/subscribe",params:{uri:"obsidian://notes/SseNote.md"}},init.sessionId);
      const createRes=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:8,method:"tools/call",params:{name:"create_note",arguments:{path:"SseNote.md",content:"# Hello SSE"}}});
      assert.equal(createRes.json.result.isError,false);
      let chunkText="";
      const deadline=Date.now()+4000;
      while(Date.now()<deadline&&!chunkText.includes("notifications/resources/updated")){
        const next=await Promise.race([reader.read(),new Promise<{done:true;value:undefined}>(r=>setTimeout(()=>r({done:true,value:undefined}),1000))]);
        if(next.value)chunkText+=Buffer.from(next.value).toString("utf8");
      }
      sseAbort.abort();
      assert.match(chunkText,/notifications\/resources\/updated/);
      assert.match(chunkText,/obsidian:\/\/notes\/SseNote\.md/);

      // Resources list & read.
      const rList=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:9,method:"resources/list"});
      assert.equal(rList.json.result.resources.length,1);
      const rRead=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:10,method:"resources/read",params:{uri:rList.json.result.resources[0].uri}});
      assert.equal(rRead.json.result.contents[0].text,"# Hello SSE");

      // Admin token creation, read-only enforcement, and revocation.
      const patRes=await adminPost(origin,adminAuth,"/admin/api/mcp-token",{name:"Gemini RO",vaults:["notes"],readOnly:true,enabled:true});
      assert.equal(patRes.status,200);
      assert.match(patRes.json.token,/^cwmcp_pat_[a-f0-9]{64}$/);
      const roAuth="Bearer "+patRes.json.token;
      const roTools=await rpc(origin+"/mcp",roAuth,{jsonrpc:"2.0",id:11,method:"tools/list"});
      assert.equal(roTools.json.result.tools.some((t:{name:string})=>t.name==="replace_text"),false);
      const roDeny=await rpc(origin+"/mcp",roAuth,{jsonrpc:"2.0",id:12,method:"tools/call",params:{name:"create_note",arguments:{path:"Nope.md",content:"x"}}});
      assert.equal(roDeny.json.result.isError,true);
      // Single-vault auto-default works on /mcp.
      const roRead=await rpc(origin+"/mcp",roAuth,{jsonrpc:"2.0",id:13,method:"tools/call",params:{name:"read_note",arguments:{path:"SseNote.md"}}});
      assert.equal(roRead.json.result.structuredContent.markdown,"# Hello SSE");
      // Revoking token immediately rejects access.
      assert.equal((await adminPost(origin,adminAuth,"/admin/api/mcp-token-delete",{id:patRes.json.id})).status,200);
      assert.equal((await rpc(origin+"/mcp",roAuth,{jsonrpc:"2.0",id:14,method:"tools/list"})).status,401);

      // DELETE session closes cleanly.
      const del=await fetch(origin+"/mcp",{method:"DELETE",headers:{Authorization:userAuth,"Mcp-Session-Id":init.sessionId!}});
      assert.equal(del.status,204);
    });
  });

  it("supports OAuth 2.1 + PKCE S256 + RFC 9728/8414/7591/9207 + CIMD + refresh rotation + revocation",async()=>{
    await withServer(async({origin,adminAuth})=>{
      // Discovery documents.
      const prm=await (await fetch(origin+"/.well-known/oauth-protected-resource/mcp")).json() as Record<string,unknown>;
      assert.equal(prm.resource,origin+"/mcp");
      assert.deepEqual(prm.authorization_servers,[origin]);
      const asm=await (await fetch(origin+"/.well-known/oauth-authorization-server")).json() as Record<string,unknown>;
      assert.equal(asm.issuer,origin);
      assert.equal(asm.authorization_response_iss_parameter_supported,true);
      assert.equal(asm.client_id_metadata_document_supported,true);
      assert.deepEqual(asm.code_challenge_methods_supported,["S256"]);

      // Dynamic Client Registration (RFC 7591).
      const dcr=await fetch(origin+"/oauth/register",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({client_name:"Gemini Web",redirect_uris:["https://gemini.google.com/oauth/callback"]}),
      });
      assert.equal(dcr.status,201);
      const client=await dcr.json() as {client_id:string;redirect_uris:string[]};
      assert.ok(client.client_id.startsWith("cwmcp_client_"));

      // Authorization request (PKCE S256).
      const verifier=b64url(randomBytes(32));
      const challenge=b64url(createHash("sha256").update(verifier).digest());
      const authUrl=new URL(origin+"/oauth/authorize");
      authUrl.searchParams.set("response_type","code");
      authUrl.searchParams.set("client_id",client.client_id);
      authUrl.searchParams.set("redirect_uri",client.redirect_uris[0]!);
      authUrl.searchParams.set("code_challenge",challenge);
      authUrl.searchParams.set("code_challenge_method","S256");
      authUrl.searchParams.set("state","st-123");
      authUrl.searchParams.set("resource",origin+"/mcp");
      const getPage=await fetch(authUrl);
      assert.equal(getPage.status,200);
      const html=await getPage.text();
      const csrfMatch=/name="csrf"\s+value="([^"]+)"/.exec(html);
      assert.ok(csrfMatch);
      const cookie=(getPage.headers.get("set-cookie")||"").split(";")[0]!;

      // Submit consent with valid sync account credentials.
      const form=new URLSearchParams({
        csrf:csrfMatch[1]!,
        client_id:client.client_id,
        redirect_uri:client.redirect_uris[0]!,
        state:"st-123",
        code_challenge:challenge,
        code_challenge_method:"S256",
        scope:"mcp:read mcp:write",
        resource:origin+"/mcp",
        client_name:"Gemini Web",
        username:"alice",
        password:"alice-secret-123456",
        access:"readwrite",
        agent_name:"Gemini",
        decision:"allow",
      });
      // Reject wrong CSRF first.
      const badCsrf=await fetch(origin+"/oauth/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:"cw_oauth_csrf=wrong"},body:form,redirect:"manual"});
      assert.equal(badCsrf.status,403);

      const postConsent=await fetch(origin+"/oauth/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie},body:form,redirect:"manual"});
      assert.equal(postConsent.status,302);
      const redir=new URL(postConsent.headers.get("location")!);
      assert.equal(redir.searchParams.get("state"),"st-123");
      assert.equal(redir.searchParams.get("iss"),origin); // RFC 9207!
      const code=redir.searchParams.get("code")!;
      assert.ok(code.startsWith("cwmcp_code_"));

      // Reject bad PKCE verifier (also consumes single-use code? Yes, verify bad then get new or check invalid_grant on reuse!).
      const badTok=await fetch(origin+"/oauth/token",{
        method:"POST",
        headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"authorization_code",code,client_id:client.client_id,redirect_uri:client.redirect_uris[0]!,code_verifier:"wrong-verifier"}),
      });
      assert.equal(badTok.status,400);
      // Code is single-use: retry with real verifier must fail.
      const reused=await fetch(origin+"/oauth/token",{
        method:"POST",
        headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"authorization_code",code,client_id:client.client_id,redirect_uri:client.redirect_uris[0]!,code_verifier:verifier}),
      });
      assert.equal(reused.status,400);

      // Issue a fresh code via CIMD HTTPS client_id and complete full token + refresh + revoke cycle.
      const cimdId="https://chatgpt.example.com/oauth/client.json";
      const cimdRedir="https://chatgpt.example.com/cb";
      const v2=b64url(randomBytes(32));
      const c2=b64url(createHash("sha256").update(v2).digest());
      const cimdGet=await fetch(`${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cimdId)}&redirect_uri=${encodeURIComponent(cimdRedir)}&code_challenge=${c2}&code_challenge_method=S256&state=s2`);
      assert.equal(cimdGet.status,200);
      const csrf2=/name="csrf"\s+value="([^"]+)"/.exec(await cimdGet.text())![1]!;
      const cookie2=(cimdGet.headers.get("set-cookie")||"").split(";")[0]!;
      const cimdPost=await fetch(origin+"/oauth/authorize",{
        method:"POST",
        headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie2},
        redirect:"manual",
        body:new URLSearchParams({csrf:csrf2,client_id:cimdId,redirect_uri:cimdRedir,state:"s2",code_challenge:c2,code_challenge_method:"S256",scope:"",resource:"",client_name:"chatgpt.example.com",username:"alice",password:"alice-secret-123456",access:"readwrite",agent_name:"ChatGPT",decision:"allow"}),
      });
      assert.equal(cimdPost.status,302);
      const cimdCode=new URL(cimdPost.headers.get("location")!).searchParams.get("code")!;
      const tokRes=await fetch(origin+"/oauth/token",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({grant_type:"authorization_code",code:cimdCode,client_id:cimdId,redirect_uri:cimdRedir,code_verifier:v2}),
      });
      assert.equal(tokRes.status,200);
      const tok=await tokRes.json() as {access_token:string;refresh_token:string};
      assert.ok(tok.access_token.startsWith("cwmcp_at_"));
      assert.ok(tok.refresh_token.startsWith("cwmcp_rt_"));

      // Access token works on /mcp.
      assert.equal((await rpc(origin+"/mcp","Bearer "+tok.access_token,{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"list_vaults",arguments:{}}})).status,200);

      // Refresh rotation invalidates old refresh token.
      const rotRes=await fetch(origin+"/oauth/token",{
        method:"POST",
        headers:{"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"refresh_token",refresh_token:tok.refresh_token,client_id:cimdId}),
      });
      assert.equal(rotRes.status,200);
      const rot=await rotRes.json() as {access_token:string;refresh_token:string};
      assert.notEqual(rot.access_token,tok.access_token);
      assert.equal((await rpc(origin+"/mcp","Bearer "+rot.access_token,{jsonrpc:"2.0",id:2,method:"ping"})).status,200);

      // Disabling user immediately invalidates OAuth token.
      assert.equal((await adminPost(origin,adminAuth,"/admin/api/account",{username:"alice",password:"",vaults:["notes","other"],enabled:false,gc:false})).status,200);
      assert.equal((await rpc(origin+"/mcp","Bearer "+rot.access_token,{jsonrpc:"2.0",id:3,method:"ping"})).status,401);

      // Re-enable user and verify /oauth/revoke.
      assert.equal((await adminPost(origin,adminAuth,"/admin/api/account",{username:"alice",password:"",vaults:["notes","other"],enabled:true,gc:false})).status,200);
      assert.equal((await fetch(origin+"/oauth/revoke",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({token:rot.refresh_token})})).status,200);
      assert.equal((await rpc(origin+"/mcp","Bearer "+rot.access_token,{jsonrpc:"2.0",id:4,method:"ping"})).status,401);
    });
  });

  it("round-trips encrypted vault commits with WebDavRepository, manages workspace index, and merges live Yjs rooms cleanly",async()=>{
    await withServer(async({origin,root,userAuth,key})=>{
      // Create a workspace index via WebDavRepository (client-side encryption!).
      const repo=new WebDavRepository(origin+"/vault/notes/",true,"alice",{password:"alice-secret-123456",passphrase:key},makeFetchTransport(),"sync");
      const initialIndex=JSON.stringify({version:1,resources:[],collections:[{id:"folder-1",title:"Projects",kind:"folder",members:[],query:{text:"",kind:"all",tag:"",property:"",value:""},view:{},related:[],archived:false,updated:1}],scopes:[]},null,2)+"\n";
      const idxBytes=textBytes(initialIndex);
      const idxEntry={path:"vault/Compressed Workspace/index.json",hash:await sha256(idxBytes),size:idxBytes.byteLength};
      const head0=await repo.head();
      await repo.putBlob(idxEntry,idxBytes,head0.salt);
      await repo.commit(head0,[idxEntry]);

      // MCP create_note with title + folder creates managed note + updates index.json atomically.
      const created=await rpc(origin+"/vault/notes/mcp",userAuth,{
        jsonrpc:"2.0",id:1,method:"tools/call",
        params:{name:"create_note",arguments:{title:"Live Spec",folder:"Projects",content:"Alpha line\n\nBeta line"}},
      });
      assert.equal(created.json.result.isError,false);
      const createdPath=created.json.result.structuredContent.path as string;
      assert.match(createdPath,/^Compressed Workspace\/notes\/[a-f0-9-]{36}\.md$/);

      // Verify WebDavRepository can decrypt and validate BOTH the note and the updated workspace index!
      const head1=await repo.head();
      const idxEntry1=head1.entries.find(e=>e.path==="vault/Compressed Workspace/index.json")!;
      const parsedIdx=readIndex(Buffer.from(await repo.getBlob(idxEntry1,head1.salt)).toString("utf8"));
      assert.equal(parsedIdx.resources.length,1);
      assert.equal(parsedIdx.resources[0]!.title,"Live Spec");
      assert.ok(parsedIdx.collections[0]!.members.includes(parsedIdx.resources[0]!.id));

      // ChatGPT search & fetch compatibility.
      const sRes=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"search",arguments:{query:"Alpha line"}}});
      assert.equal(sRes.json.result.structuredContent.results[0].title,"Live Spec");
      const fRes=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"fetch",arguments:{id:sRes.json.result.structuredContent.results[0].id}}});
      assert.match(fRes.json.result.structuredContent.text,/Alpha line/);

      // Create a plain note so we can test exact live Yjs collaboration + codeblock decorator + projection hash!
      const plainCreate=await rpc(origin+"/vault/notes/mcp",userAuth,{
        jsonrpc:"2.0",id:4,method:"tools/call",
        params:{name:"create_note",arguments:{path:"Collab/Doc.md",content:"First paragraph\n\nSecond paragraph"}},
      });
      assert.equal(plainCreate.json.result.isError,false);

      // Connect simulated Obsidian client over /vault/notes/realtime.
      // An explicit replacement keeps the path but isolates old room state.
      const room=crypto.randomUUID().replaceAll("-","");
      const beforeRoom=await repo.head();
      await repo.commit(beforeRoom,beforeRoom.entries.map(e=>e.path==="vault/Collab/Doc.md"?{...e,room}:e));
      const rc=await deriveRoomCrypto(key,"notes","Collab/Doc.md\n"+room);
      let ws:WebSocket|undefined;
      let aw:Awareness|undefined;
      let peerAw:Awareness|undefined;
      let clientDoc:Y.Doc|undefined;
      try{
        ws=new WebSocket(`ws://127.0.0.1:${new URL(origin).port}/vault/notes/realtime`);
        const frames:Array<Record<string,unknown>>=[];
        await new Promise<void>((resolve,reject)=>{ws!.once("open",()=>resolve());ws!.once("error",reject);});
        ws.on("message",raw=>{frames.push(JSON.parse(String(raw)));});
        ws.send(JSON.stringify({type:"auth",mode:"collab",version:3,largeUpdates:true,room:rc.room,username:"alice",password:"alice-secret-123456",hintPath:"Collab/Doc.md"}));
        const waitFrame=async(pred:(f:Record<string,unknown>)=>boolean,label:string)=>{
          const end=Date.now()+4000;
          while(Date.now()<end){const found=frames.find(pred);if(found)return found;await new Promise(r=>setTimeout(r,25));}
          throw Error("Timed out waiting for "+label);
        };
        await waitFrame(f=>f.type==="bootstrap","bootstrap");

        // Seed live room with an unsynced human edit + a codeblock!
        clientDoc=buildMarkdownDoc("First paragraph (human unsynced)\n\nSecond paragraph\n\n```js\nconst v = 1;\n```\n");
        const seedEnc=rc.seal(Y.encodeStateAsUpdate(clientDoc),"update");
        ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000001",data:seedEnc}));
        await waitFrame(f=>f.type==="ready","ready");
        aw=new Awareness(clientDoc);
        aw.setLocalState({name:"Alice",color:"#22c55e"});
        ws.send(JSON.stringify({type:"awareness",client:clientDoc.clientID,data:rc.seal(encodeAwarenessUpdate(aw,[clientDoc.clientID]),"awareness")}));
        await new Promise(r=>setTimeout(r,80));

        // MCP list_collaborations detects the live room + Alice!
        const rooms=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:5,method:"tools/call",params:{name:"list_collaborations",arguments:{}}});
        assert.equal(rooms.json.result.structuredContent.rooms.length,1);
        assert.equal(rooms.json.result.structuredContent.rooms[0].path,"Collab/Doc.md");
        assert.equal(rooms.json.result.structuredContent.rooms[0].participants[0].name,"Alice");

        // MCP read_note sees unsynced live room edit BEFORE head.json sync!
        const liveRead=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:6,method:"tools/call",params:{name:"read_note",arguments:{path:"Collab/Doc.md"}}});
        assert.equal(liveRead.json.result.structuredContent.source,"live-room");
        assert.match(liveRead.json.result.structuredContent.markdown,/human unsynced/);

        // Ambiguous match spanning paragraph and codeblock must be rejected cleanly.
        const ambTest=buildMarkdownDoc("token here\n\n```js\nconst token = 1;\n```\n");
        assert.throws(()=>applyEditToYDoc(ambTest,{mode:"replace",oldText:"token",newText:"item",replaceAll:false}),/Found 2 matches/);
        ambTest.destroy();

        // MCP replace_text edits live room directly (text-splice) AND broadcasts Gemini awareness!
        const editRes=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:7,method:"tools/call",
          params:{name:"replace_text",arguments:{path:"Collab/Doc.md",old_text:"human unsynced",new_text:"live Gemini",agent_name:"Gemini"}},
        });
        assert.equal(editRes.json.result.structuredContent.mode,"realtime-collab");
        assert.equal(editRes.json.result.structuredContent.strategy,"text-splice");

        const awFrame=await waitFrame(f=>f.type==="awareness"&&typeof f.peer==="string"&&f.peer.startsWith("mcp-"),"agent awareness");
        peerAw=new Awareness(new Y.Doc());
        applyAwarenessUpdate(peerAw,rc.open(String(awFrame.data),"awareness",65536),"remote");
        assert.ok([...peerAw.getStates().values()].some(s=>s?.name==="Gemini"));
        peerAw.destroy();peerAw=undefined;

        const updateFrame=await waitFrame(f=>f.type==="update"&&f.seq===2,"mcp update");
        // Concurrent human edit in second paragraph survives CRDT merge!
        clientDoc.transact(()=>{
          const yText=clientDoc!.getText("markdown");
          const idx=yText.toString().indexOf("Second paragraph")+"Second paragraph".length;
          yText.insert(idx," + concurrent");
        });
        Y.applyUpdate(clientDoc,rc.open(String(updateFrame.data),"update"),"remote");
        const mergedMd=yDocToMarkdown(clientDoc);
        assert.match(mergedMd,/First paragraph \(live Gemini\)/);
        assert.match(mergedMd,/Second paragraph \+ concurrent/);

        // Patch codeblock text via MCP.
        const codeRes=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:8,method:"tools/call",
          params:{name:"replace_text",arguments:{path:"Collab/Doc.md",old_text:"const v = 1;",new_text:"const v = 2;",agent_name:"Gemini"}},
        });
        assert.equal(codeRes.json.result.structuredContent.strategy,"text-splice");
        const codeFrame=await waitFrame(f=>f.type==="update"&&f.seq===3,"mcp codeblock update");
        Y.applyUpdate(clientDoc,rc.open(String(codeFrame.data),"update"),"remote");
        assert.match(yDocToMarkdown(clientDoc),/const v = 2;/);

        // Presence leave broadcasts {type: "left"}.
        const initS=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:9,method:"initialize",params:{protocolVersion:"2025-11-25",clientInfo:{name:"Gemini"}}});
        await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:10,method:"tools/call",params:{name:"collaboration_presence",arguments:{path:"Collab/Doc.md",action:"join",agent_name:"Gemini"}}},initS.sessionId);
        const leaveRes=await rpc(origin+"/vault/notes/mcp",userAuth,{jsonrpc:"2.0",id:11,method:"tools/call",params:{name:"collaboration_presence",arguments:{path:"Collab/Doc.md",action:"leave"}}},initS.sessionId);
        assert.equal(leaveRes.json.result.structuredContent.left,true);
        await waitFrame(f=>f.type==="left"&&typeof f.peer==="string"&&f.peer.startsWith("mcp-"),"agent left");

        // Sync clientDoc projection to head.json, disconnect WS, then verify dormant room edit updates BOTH room log and head.json!
        const syncedMd=yDocToMarkdown(clientDoc);
        const syncedBytes=textBytes(syncedMd);
        const head2=await repo.head();
        const docEntry=head2.entries.find(e=>e.path==="vault/Collab/Doc.md")!;
        const nextEntry={...docEntry,hash:await sha256(syncedBytes),size:syncedBytes.byteLength};
        await repo.putBlob(nextEntry,syncedBytes,head2.salt);
        await repo.commit(head2,head2.entries.map(e=>e.path==="vault/Collab/Doc.md"?nextEntry:e));
        // Push client's concurrent edit into room before disconnecting so room matches head.json projection.
        const lastSyncUpdate=rc.seal(Y.encodeStateAsUpdate(clientDoc),"update");
        ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000002",data:lastSyncUpdate}));
        await waitFrame(f=>f.type==="ack"&&f.id==="00000000-0000-4000-8000-000000000002","final ack");
        aw.destroy();aw=undefined;
        ws.close();ws=undefined;
        await new Promise(r=>setTimeout(r,150));

        const dormantEdit=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:12,method:"tools/call",
          params:{name:"append_note",arguments:{path:"Collab/Doc.md",content:"Dormant note line"}},
        });
        assert.equal(dormantEdit.json.result.structuredContent.mode,"collab-and-vault");
        const newHead=await repo.head();
        const updatedEntry=newHead.entries.find(e=>e.path==="vault/Collab/Doc.md")!;
        const updatedMd=Buffer.from(await repo.getBlob(updatedEntry,newHead.salt)).toString("utf8");
        assert.match(updatedMd,/Dormant note line/);
        assert.equal(updatedEntry.room,room);

        // Replaying v3 room log contains updatedMd's projectionHash (zero sourceMismatch!).
        const logRaw=await readFile(join(root,"notes",".realtime","v3",rc.room+".jsonl"),"utf8");
        const replayed=new Y.Doc();
        for(const line of logRaw.trim().split("\n")){
          const frame=JSON.parse(line) as {data:string};
          Y.applyUpdate(replayed,rc.open(frame.data,"update"));
        }
        assert.ok(replayed.getMap("compressed-markdown-projections-v1").has(projectionHash(updatedMd)));
        assert.equal(sha256Hex(Buffer.from(updatedMd,"utf8")),updatedEntry.hash);
        replayed.destroy();
      }finally{
        aw?.destroy();
        peerAw?.destroy();
        clientDoc?.destroy();
        ws?.close();
      }
    });
  });

  it("preserves complex Markdown byte-intact across live MCP replace_text, append_note, and update_note",async()=>{
    await withServer(async({origin,userAuth,key})=>{
      const complex=[
        "---",
        "title: Complex Note",
        "tags: [alpha, beta]",
        "---",
        "",
        "# Main",
        "",
        "Intro with [[Other Note|alias]] and ![Diagram](images/arch.png \"arch\").",
        "",
        "> [!note] Callout",
        "> Body line with **bold** and *italic*.",
        "",
        "| Col A | Col B |",
        "| :--- | ---: |",
        "| 1 | 2 |",
        "| 3 | 4 |",
        "",
        "- Parent",
        "  - Child 1",
        "  - [x] Done task",
        "  - [ ] Open task",
        "1. First",
        "2. Second",
        "",
        "$$",
        "E = mc^2",
        "$$",
        "",
        "```ts",
        "export const x = 42;",
        "```",
        "",
      ].join("\n");
      const repo=new WebDavRepository(origin+"/vault/notes/",true,"alice",{password:"alice-secret-123456",passphrase:key},makeFetchTransport(),"sync");
      const created=await rpc(origin+"/vault/notes/mcp",userAuth,{
        jsonrpc:"2.0",id:1,method:"tools/call",
        params:{name:"create_note",arguments:{path:"Complex.md",content:complex}},
      });
      assert.equal(created.json.result.isError,false);
      const rc=await deriveRoomCrypto(key,"notes","Complex.md");
      const ws=new WebSocket(`ws://127.0.0.1:${new URL(origin).port}/vault/notes/realtime`);
      const frames:Array<Record<string,unknown>>=[];
      await new Promise<void>((res,rej)=>{ws.once("open",()=>res());ws.once("error",rej);});
      ws.on("message",raw=>{frames.push(JSON.parse(String(raw)));});
      const waitFrame=async(pred:(f:Record<string,unknown>)=>boolean,label:string)=>{
        const end=Date.now()+4000;
        while(Date.now()<end){const f=frames.find(pred);if(f)return f;await new Promise(r=>setTimeout(r,20));}
        throw Error("Timed out waiting for "+label);
      };
      const doc=buildMarkdownDoc(complex);
      try{
        ws.send(JSON.stringify({type:"auth",mode:"collab",version:3,largeUpdates:true,room:rc.room,username:"alice",password:"alice-secret-123456",hintPath:"Complex.md"}));
        await waitFrame(f=>f.type==="bootstrap","bootstrap");
        ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000010",data:rc.seal(Y.encodeStateAsUpdate(doc),"update")}));
        await waitFrame(f=>f.type==="ready","ready");

        const rep=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:2,method:"tools/call",
          params:{name:"replace_text",arguments:{path:"Complex.md",old_text:"| 3 | 4 |",new_text:"| 3 | 400 |"}},
        });
        assert.equal(rep.json.result.structuredContent.strategy,"text-splice");
        const f2=await waitFrame(f=>f.type==="update"&&f.seq===2,"seq 2");
        Y.applyUpdate(doc,rc.open(String(f2.data),"update"),"remote");
        const expectedAfterRep=complex.replace("| 3 | 4 |","| 3 | 400 |");
        assert.equal(yDocToMarkdown(doc),expectedAfterRep);

        const app=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:3,method:"tools/call",
          params:{name:"append_note",arguments:{path:"Complex.md",heading:"Main",content:"Appended note line."}},
        });
        assert.equal(app.json.result.structuredContent.strategy,"text-append");
        const f3=await waitFrame(f=>f.type==="update"&&f.seq===3,"seq 3");
        Y.applyUpdate(doc,rc.open(String(f3.data),"update"),"remote");
        assert.match(yDocToMarkdown(doc),/!\[Diagram\]\(images\/arch\.png "arch"\)/);
        assert.match(yDocToMarkdown(doc),/\[\[Other Note\|alias\]\]/);
        assert.match(yDocToMarkdown(doc),/> \[!note\] Callout/);
        assert.match(yDocToMarkdown(doc),/  - \[x\] Done task/);
        assert.match(yDocToMarkdown(doc),/E = mc\^2/);
        assert.match(yDocToMarkdown(doc),/Appended note line\./);

        const afterAppend=yDocToMarkdown(doc);
        const updatedText=afterAppend.replace("export const x = 42;","export const x = 99;");
        const upd=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:4,method:"tools/call",
          params:{name:"update_note",arguments:{path:"Complex.md",content:updatedText}},
        });
        assert.equal(upd.json.result.structuredContent.strategy,"text-diff");
        const f4=await waitFrame(f=>f.type==="update"&&f.seq===4,"seq 4");
        Y.applyUpdate(doc,rc.open(String(f4.data),"update"),"remote");
        assert.equal(yDocToMarkdown(doc),updatedText);

        // Verify room closes and server checkpoints cleanly to head.json.
        ws.close();
        const deadline=Date.now()+4000;
        let headMd="";
        while(Date.now()<deadline){
          const head=await repo.head();
          const entry=head.entries.find(e=>e.path==="vault/Complex.md");
          if(entry){
            headMd=Buffer.from(await repo.getBlob(entry,head.salt)).toString("utf8");
            if(headMd===updatedText)break;
          }
          await new Promise(r=>setTimeout(r,40));
        }
        assert.equal(headMd,updatedText);
      }finally{
        doc.destroy();
        ws.close();
      }
    },{mcp:{checkpointDebounceMs:120}});
  });

  it("auto-checkpoints converged live rooms after debounce and refuses to overwrite diverged head.json",async()=>{
    await withServer(async({origin,userAuth,key})=>{
      const repo=new WebDavRepository(origin+"/vault/notes/",true,"alice",{password:"alice-secret-123456",passphrase:key},makeFetchTransport(),"sync");
      const initial="Initial body\n";
      await rpc(origin+"/vault/notes/mcp",userAuth,{
        jsonrpc:"2.0",id:1,method:"tools/call",
        params:{name:"create_note",arguments:{path:"AutoSave.md",content:initial}},
      });
      const rc=await deriveRoomCrypto(key,"notes","AutoSave.md");
      const ws=new WebSocket(`ws://127.0.0.1:${new URL(origin).port}/vault/notes/realtime`);
      const frames:Array<Record<string,unknown>>=[];
      await new Promise<void>((res,rej)=>{ws.once("open",()=>res());ws.once("error",rej);});
      ws.on("message",raw=>{frames.push(JSON.parse(String(raw)));});
      const waitFrame=async(pred:(f:Record<string,unknown>)=>boolean,label:string)=>{
        const end=Date.now()+4000;
        while(Date.now()<end){const f=frames.find(pred);if(f)return f;await new Promise(r=>setTimeout(r,20));}
        throw Error("Timed out waiting for "+label);
      };
      const doc=buildMarkdownDoc(initial);
      try{
        ws.send(JSON.stringify({type:"auth",mode:"collab",version:3,largeUpdates:true,room:rc.room,username:"alice",password:"alice-secret-123456",hintPath:"AutoSave.md"}));
        await waitFrame(f=>f.type==="bootstrap","bootstrap");
        ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000020",data:rc.seal(Y.encodeStateAsUpdate(doc),"update")}));
        await waitFrame(f=>f.type==="ready","ready");

        // Live MCP edit must auto-checkpoint to head.json after debounce WHILE client is still connected!
        await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:2,method:"tools/call",
          params:{name:"replace_text",arguments:{path:"AutoSave.md",old_text:"Initial body",new_text:"Debounced body"}},
        });
        const deadline=Date.now()+4000;
        let synced="";
        while(Date.now()<deadline){
          const head=await repo.head();
          const entry=head.entries.find(e=>e.path==="vault/AutoSave.md")!;
          synced=Buffer.from(await repo.getBlob(entry,head.salt)).toString("utf8");
          if(synced.includes("Debounced body"))break;
          await new Promise(r=>setTimeout(r,40));
        }
        assert.equal(synced,"Debounced body\n");

        // Independently overwrite head.json with an unrecognized external version.
        const externalBytes=textBytes("External diverged edit\n");
        const headBefore=await repo.head();
        const extEntry={...headBefore.entries.find(e=>e.path==="vault/AutoSave.md")!,hash:await sha256(externalBytes),size:externalBytes.byteLength};
        await repo.putBlob(extEntry,externalBytes,headBefore.salt);
        await repo.commit(headBefore,headBefore.entries.map(e=>e.path==="vault/AutoSave.md"?extEntry:e));

        // Client makes another room edit and closes — checkpoint MUST refuse to overwrite external head.json!
        const v=Y.encodeStateVector(doc);
        doc.getText("markdown").insert(doc.getText("markdown").length,"stale room edit\n");
        ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000021",data:rc.seal(Y.encodeStateAsUpdate(doc,v),"update")}));
        await waitFrame(f=>f.type==="ack"&&f.id==="00000000-0000-4000-8000-000000000021","ack");
        ws.close();
        await new Promise(r=>setTimeout(r,300));

        const headAfter=await repo.head();
        const keptEntry=headAfter.entries.find(e=>e.path==="vault/AutoSave.md")!;
        assert.equal(Buffer.from(await repo.getBlob(keptEntry,headAfter.salt)).toString("utf8"),"External diverged edit\n");

        // Dormant-room MCP edit on a diverged room edits head.json directly and rotates entry.room!
        const rotated=await rpc(origin+"/vault/notes/mcp",userAuth,{
          jsonrpc:"2.0",id:3,method:"tools/call",
          params:{name:"append_note",arguments:{path:"AutoSave.md",content:"After divergence"}},
        });
        assert.equal(rotated.json.result.structuredContent.mode,"vault");
        const headRotated=await repo.head();
        const rotEntry=headRotated.entries.find(e=>e.path==="vault/AutoSave.md")!;
        assert.match(rotEntry.room||"",/^[a-f0-9]{32}$/);
        const finalMd=Buffer.from(await repo.getBlob(rotEntry,headRotated.salt)).toString("utf8");
        assert.match(finalMd,/External diverged edit/);
        assert.match(finalMd,/After divergence/);
        assert.ok(!finalMd.includes("stale room edit"));
      }finally{
        doc.destroy();
        ws.close();
      }
    },{mcp:{checkpointDebounceMs:120}});
  });

  it("disables MCP and OAuth routes cleanly when mcp.enabled is false",async()=>{
    await withServer(async({origin,userAuth})=>{
      assert.equal((await fetch(origin+"/mcp",{method:"POST",headers:{Authorization:userAuth,"Content-Type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"ping"})})).status,404);
      const oauthRes=await fetch(origin+"/.well-known/oauth-authorization-server");
      assert.notEqual(oauthRes.status,200);
    },{mcp:{enabled:false}});
  });
});
