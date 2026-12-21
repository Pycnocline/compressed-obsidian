import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,rm,stat,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {request as httpRequest} from "node:http";
import {tmpdir} from "node:os";
import {WebSocket} from "ws";
import {createSyncServer} from "../sync-server/server.mjs";
const admin={username:"administrator",password:"a123"};
const user={username:"new-user",password:"b456"};
const old={username:"legacy",password:"fixture-legacy-password"};
const basic=(u:{username:string;password:string})=>"Basic "+Buffer.from(u.username+":"+u.password).toString("base64");
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test("administration manages isolated repositories and persistent hashed credentials",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-admin-test-"));
  let server:any,origin="";
  const start=async()=>{server=createSyncServer({root,admin,enableGc:true,accounts:[{...old,vaults:["existing"],gc:true}]});await new Promise(r=>server.listen(0,"127.0.0.1",r));origin="http://127.0.0.1:"+server.address().port;};
  const stop=async()=>{if(!server)return;server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;};
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});await start();
  const request=async(path:string,credentials=admin,method="GET",data?:unknown,extra:Record<string,string>={})=>{
    return fetch(origin+path,{method,headers:{Authorization:basic(credentials),...(data!==undefined?{"Content-Type":"application/json","X-CW-Admin":"1"}:{}),...extra},...(data!==undefined?{body:JSON.stringify(data)}:{})});
  };
  const post=async(path,data,extra={})=>request("/admin/api/"+path,admin,"POST",data,extra);
  assert.equal((await request("/admin",old)).status,401);
  const ui=await request("/admin");assert.equal(ui.status,200);assert.match(await ui.text(),/同步服务管理/);assert.match(ui.headers.get("content-security-policy")||"",/frame-ancestors 'none'/);
  assert.equal((await request("/admin/app.js")).status,200);
  assert.equal((await request("/admin/style.css")).status,200);
  assert.equal((await request("/v1/vaults",admin)).status,401,"administrator not implicitly a sync account");
  const create={id:"notes",name:"Notes",enabled:true};
  assert.equal((await post("vault",create,{"X-CW-Admin":"0"})).status,403);
  assert.equal((await post("vault",create,{Origin:"https://untrusted.example"})).status,403);
  assert.equal((await post("vault",{...create,id:"../bad"})).status,400);
  assert.equal((await post("vault",create)).status,200);
  assert.equal((await post("vault",{id:"private",name:"Private",enabled:true})).status,200);
  assert.equal((await post("account",{...user,vaults:["notes"],enabled:true,gc:false})).status,200);
  const persisted=await readFile(join(root,".admin-registry.json"),"utf8");
  assert(!persisted.includes(user.password)&&!persisted.includes(admin.password));assert.match(persisted,/"hash": "[a-f0-9]{64}"/);
  const list=await (await request("/v1/vaults",user)).json();assert.deepEqual(list.vaults,[{id:"notes",name:"Notes",path:"/vault/notes/"}]);
  assert.equal((await request("/vault/private/head.json",user)).status,403);
  assert.equal((await request("/vault/notes/head.json",old)).status,403);
  assert.equal((await request("/vault/notes/head.json",user,"PUT", {version:1,salt:"0".repeat(32),data:"opaque"},{"If-None-Match":"*"})).status,201);
  const metrics=await (await request("/admin/api/vaults/notes/stats")).json();assert(metrics.bytes>0&&metrics.objects===1);
  const status=await (await request("/admin/api/state")).json();
  assert.equal(status.users.find(u=>u.username===old.username).managed,false);assert(!JSON.stringify(status).includes("hash"));assert(!JSON.stringify(status).includes("salt"));
  await stop();await start();assert.equal((await request("/vault/notes/head.json",user)).status,200);
  const ws=new WebSocket(origin.replace("http","ws")+"/vault/notes/realtime");
  await new Promise<void>((resolve,reject)=>{ws.once("error",reject);ws.once("open",()=>ws.send(JSON.stringify({type:"auth",username:user.username,password:user.password,mode:"probe"})));ws.once("message",raw=>{assert.equal(JSON.parse(raw.toString()).type,"probe-ok");resolve();});});
  const closed=new Promise<number>(r=>ws.once("close",r));
  assert.equal((await post("vault",{...create,enabled:false})).status,200);
  assert.equal(await closed,1008,"existing authenticated realtime socket revoked");
  assert.equal((await request("/vault/notes/head.json",user)).status,403);
  assert.deepEqual((await (await request("/v1/vaults",user)).json()).vaults,[]);
  assert.equal((await post("vault",create)).status,200);
  assert.equal((await request("/vault/notes/head.json",user)).status,200,"data retained on disable");
  const rotated={...user,password:"fixture-rotated-password-456"};
  assert.equal((await post("account",{...rotated,vaults:["private"],enabled:true,gc:false})).status,200);
  assert.equal((await request("/v1/vaults",user)).status,401);
  assert.deepEqual((await (await request("/v1/vaults",rotated)).json()).vaults.map(v=>v.id),["private"]);
  assert.equal((await post("account-delete",{username:user.username})).status,200);
  assert.equal((await request("/v1/vaults",rotated)).status,401);
  assert.equal((await post("account-delete",{username:old.username})).status,400);
});

test("first web visit creates exactly one persistent administrator without a setup token and preserves existing data",async t=>{
 const root=await mkdtemp(join(tmpdir(),"cw-admin-setup-"));
 let server:any,origin="";
 const start=async(config:any)=>{server=createSyncServer({root,...config,enableGc:true,accounts:[{...old,vaults:["existing"],gc:true}]});await new Promise(r=>server.listen(0,"127.0.0.1",r));origin="http://127.0.0.1:"+server.address().port;};
 const stop=async()=>{if(!server)return;server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;};
 t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});
 const request=(path:string,credentials?:{username:string;password:string},data?:unknown,extra:Record<string,string>={})=>fetch(origin+path,{method:data===undefined?"GET":"POST",headers:{...(credentials?{Authorization:basic(credentials)}:{}),...(data===undefined?{}:{"Content-Type":"application/json","X-CW-Admin":"1",Origin:origin}),...extra},...(data===undefined?{}:{body:JSON.stringify(data)})});
 await start({admin});
 assert.equal((await request("/admin/api/vault",admin,{id:"notes",name:"Existing notes",enabled:true})).status,200);
 assert.equal((await request("/admin/api/account",admin,{...user,vaults:["notes"],enabled:true,gc:false})).status,200);
 const head=JSON.stringify({version:1,salt:"0".repeat(32),data:"opaque-before-initialization"});
 assert.equal((await fetch(origin+"/vault/notes/head.json",{method:"PUT",headers:{Authorization:basic(user),"If-None-Match":"*"},body:head})).status,201);
 const original=JSON.parse(await readFile(join(root,".admin-registry.json"),"utf8"));
 const tokenPath=join(root,".admin-setup-token");
 await writeFile(tokenPath,"a".repeat(64),{mode:0o600});
 await stop();await start({admin:{setup:true}});
 assert.equal((await request("/",undefined,undefined,{ })).status,200);
 const page=await request("/admin/");assert.equal(page.status,200);const html=await page.text();assert.match(html,/创建管理员账户/);assert(!html.includes("初始化凭证")&&!html.includes('id="token"'));assert.equal(page.headers.get("cache-control"),"no-store");
 assert.equal((await request("/admin/setup.js")).status,200);
 assert.equal((await request("/admin/api/state",admin)).status,403);
 assert.equal((await request("/admin/api/vault",undefined,{id:"evil",name:"evil",enabled:true})).status,403);
 await assert.rejects(stat(tokenPath),{code:"ENOENT"},"legacy token removed on startup");
 const chosen={username:"my-admin",password:"c789"};
 const input={...chosen};
 const setup=(data:any,extra:Record<string,string>={})=>request("/admin/api/setup",undefined,data,extra);
 assert.equal((await setup(null)).status,400);
 assert.equal((await setup(input,{Origin:"https://untrusted.example"})).status,403);
 assert.equal((await setup(input,{"X-CW-Admin":"0"})).status,403);
 assert.equal((await setup({...input,password:""})).status,400);
 assert.equal((await setup({...input,username:user.username})).status,400);
 assert.equal((await setup({...input,username:old.username})).status,400);
 assert.equal((await request("/v1/vaults",user)).status,200);
 await stop();await start({admin:{setup:true}});
 await assert.rejects(stat(tokenPath),{code:"ENOENT"},"no token generated after restart");
 const race=await Promise.all([setup(input),setup({...input,username:"another-admin"})]);
 assert.deepEqual(race.map(x=>x.status).sort(),[201,409]);
 const winner=race[0].status===201?chosen:{...chosen,username:"another-admin"};
 const registry=JSON.parse(await readFile(join(root,".admin-registry.json"),"utf8"));
 assert.deepEqual(registry.vaults,original.vaults);assert.deepEqual(registry.users,original.users);
 assert.equal(registry.admin.username,winner.username);assert.match(registry.admin.salt,/^[a-f0-9]{64}$/);assert.match(registry.admin.hash,/^[a-f0-9]{64}$/);
 assert(!JSON.stringify(registry).includes(chosen.password));assert(!JSON.stringify(registry).includes("a".repeat(64)));
 await assert.rejects(stat(tokenPath),{code:"ENOENT"});
 assert.equal((await setup(input)).status,409);
 assert.equal((await request("/admin/")).status,401);
 assert.equal((await request("/admin/",admin)).status,401);
 assert.equal((await request("/admin/",user)).status,401);
 assert.equal((await request("/admin/",winner)).status,200);
 assert.equal((await request("/admin/api/account",winner,{...winner,vaults:["notes"],enabled:true,gc:false})).status,400);
 assert.equal((await request("/v1/vaults",winner)).status,401);
 assert.equal(await (await request("/vault/notes/head.json",user)).text(),head);
 await stop();await start({admin:{setup:true}});
 assert.equal((await request("/admin/api/state",winner)).status,200);
 assert.equal((await request("/admin/api/setup",undefined,input)).status,409);
 await assert.rejects(stat(tokenPath),{code:"ENOENT"});
 assert.equal(await (await request("/vault/notes/head.json",user)).text(),head);
});

test("repository deletion drains writes, revokes access and persists across restart",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-delete-test-"));
  const wildcard={username:"wildcard",password:"wild-password"};
  let server:any,origin="";
  const start=async()=>{server=createSyncServer({root,admin,accounts:[{...wildcard,vaults:["*"],gc:true}]});await new Promise(r=>server.listen(0,"127.0.0.1",r));origin="http://127.0.0.1:"+server.address().port;};
  const stop=async()=>{if(!server)return;server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;};
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});await start();
  const post=(route:string,data:unknown,credentials=admin,extra={})=>fetch(origin+"/admin/api/"+route,{method:"POST",headers:{Authorization:basic(credentials),"Content-Type":"application/json","X-CW-Admin":"1",...extra},body:JSON.stringify(data)});
  const get=(path:string,credentials=wildcard)=>fetch(origin+path,{headers:{Authorization:basic(credentials)}});
  const put=(id:string)=>fetch(origin+"/vault/"+id+"/head.json",{method:"PUT",headers:{Authorization:basic(wildcard),"If-None-Match":"*"},body:"fixture"});
  const create=(id:string)=>post("vault",{id,name:id,enabled:true});
  assert.equal((await create("delete-me")).status,200);assert.equal((await create("keep-me")).status,200);
  assert.equal((await post("account",{...user,vaults:["delete-me","keep-me"],enabled:true,gc:false})).status,200);
  const key=await fetch(origin+"/vault/delete-me/repository-key",{method:"POST",headers:{Authorization:basic(wildcard),"X-CW-Key":"1","X-CW-Create":"1"}});assert.equal(key.status,200);
  assert.equal((await put("keep-me")).status,201);
  await mkdir(join(root,"delete-me",".realtime"),{recursive:true});await writeFile(join(root,"delete-me",".realtime","history.jsonl"),"fixture");
  assert.equal((await post("vault-delete",{id:"delete-me",confirm:"wrong"})).status,400);
  assert.equal((await post("vault-delete",{id:"../keep-me",confirm:"../keep-me"})).status,400);
  assert.equal((await post("vault-delete",{id:"delete-me",confirm:"delete-me"},wildcard)).status,401);
  assert.equal((await post("vault-delete",{id:"delete-me",confirm:"delete-me"},admin,{Origin:"https://untrusted.example"})).status,403);
  const ws=new WebSocket(origin.replace("http","ws")+"/vault/delete-me/realtime");
  await new Promise<void>((resolve,reject)=>{ws.once("error",reject);ws.once("open",()=>ws.send(JSON.stringify({type:"auth",...wildcard,mode:"probe"})));ws.once("message",()=>resolve());});
  const closed=new Promise(r=>ws.once("close",r));
  const slow= httpRequest(origin+"/vault/delete-me/head.json",{method:"PUT",headers:{Authorization:basic(wildcard),"If-None-Match":"*","Content-Length":"7"}});
  const slowDone=new Promise<number>((resolve,reject)=>{slow.on("response",res=>{res.resume();res.on("end",()=>resolve(res.statusCode!));});slow.on("error",reject);});
  slow.write("fix");
  for(let i=0;i<100;i++){if((await import("node:fs/promises").then(fs=>fs.readdir(join(root,"delete-me")))).some(n=>n.startsWith(".tmp-")))break;await pause(10);}
  const deletion=post("vault-delete",{id:"delete-me",confirm:"delete-me"});
  for(let i=0;i<100;i++){if((await get("/vault/delete-me/head.json")).status===403)break;await pause(10);}
  assert.equal((await get("/vault/delete-me/head.json")).status,403);
  slow.end("ture");assert.equal(await slowDone,201);
  assert.equal((await deletion).status,200);await closed;
  await assert.rejects(stat(join(root,"delete-me")),{code:"ENOENT"});
  assert.equal(await (await get("/vault/keep-me/head.json")).text(),"fixture");
  const status=await (await get("/admin/api/state",admin)).json();assert.deepEqual(status.vaults.map(v=>v.id),["keep-me"]);assert.deepEqual(status.users.find(u=>u.username===user.username).vaults,["keep-me"]);
  assert.equal((await put("delete-me")).status,403);
  assert.equal((await create("delete-me")).status,409);
  assert.equal((await post("vault-delete",{id:"delete-me",confirm:"delete-me"})).status,200);
  await stop();await start();
  assert.equal((await put("delete-me")).status,403);
  assert.equal((await fetch(origin+"/vault/delete-me/repository-key",{method:"POST",headers:{Authorization:basic(wildcard),"X-CW-Key":"1","X-CW-Create":"1"}})).status,403);
  assert.deepEqual((await (await get("/v1/vaults",user)).json()).vaults.map(v=>v.id),["keep-me"]);
  await assert.rejects(stat(join(root,"delete-me")),{code:"ENOENT"});
  assert.equal((await get("/vault/keep-me/head.json")).status,200);
});

test("version endpoint and admin update check handle auth, prereleases, caching, disabled mode and errors",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-version-test-"));
  const currentVersion=JSON.parse(await readFile("sync-server/package.json","utf8")).version;
  let server:any,origin="",calls=0,mode:"update"|"current"|"error"="update";
  const mockFetch=async()=>{
    calls++;
    if(mode==="error")throw Error("network down");
    const tag=mode==="update"?"99.0.0":currentVersion;
    return new Response(JSON.stringify([{
      tag_name:tag,
      draft:false,
      prerelease:true,
      html_url:"https://example/releases/"+tag,
      published_at:"2026-12-20T00:00:00Z",
      assets:[{name:"sync-server.zip",browser_download_url:"https://example/"+tag+".zip",size:100}],
    }]),{status:200,headers:{"content-type":"application/json"}});
  };
  const start=async(updateCheck:any)=>{
    server=createSyncServer({root,admin,accounts:[{...old,vaults:["*"],gc:false}],updateCheck});
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    origin="http://127.0.0.1:"+server.address().port;
  };
  const stop=async()=>{if(!server)return;server.closeAllConnections();await new Promise(r=>server.close(r));server=undefined;};
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});});

  await start({enabled:true,fetchImpl:mockFetch,ttlMs:60000});
  assert.equal((await fetch(origin+"/v1/version")).status,401);
  const syncVer=await (await fetch(origin+"/v1/version",{headers:{Authorization:basic(old)}})).json();
  assert.equal(syncVer.protocol,1);
  assert.equal(typeof syncVer.version,"string");
  assert.equal(syncVer.version,JSON.parse(await readFile("sync-server/package.json","utf8")).version);
  const adminVer=await (await fetch(origin+"/v1/version",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(adminVer.version,syncVer.version);

  const state=await (await fetch(origin+"/admin/api/state",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(state.server.version,syncVer.version);
  assert.equal(state.server.protocol,1);
  assert.match(state.server.image,/^ghcr\.io\/pycnocline\/compressed-sync-server$/);

  assert.equal((await fetch(origin+"/admin/api/update-check",{headers:{Authorization:basic(old)}})).status,401);
  const first=await (await fetch(origin+"/admin/api/update-check",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(first.status,"update-available");
  assert.equal(first.updateAvailable,true);
  assert.equal(first.latest.version,"99.0.0");
  assert.equal(calls,1);
  const cached=await (await fetch(origin+"/admin/api/update-check",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(cached.latest.version,"99.0.0");
  assert.equal(calls,1,"should serve cached update check within TTL");
  mode="current";
  const forced=await (await fetch(origin+"/admin/api/update-check?force=1",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(forced.status,"up-to-date");
  assert.equal(forced.updateAvailable,false);
  assert.equal(calls,2);
  mode="error";
  const failed=await (await fetch(origin+"/admin/api/update-check?force=1",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(failed.status,"error");
  assert.equal(failed.updateAvailable,false);
  assert.match(failed.error,/network down/);

  await stop();
  await start({enabled:false,fetchImpl:mockFetch});
  const disabled=await (await fetch(origin+"/admin/api/update-check",{headers:{Authorization:basic(admin)}})).json();
  assert.equal(disabled.status,"disabled");
  assert.equal(disabled.enabled,false);
});

