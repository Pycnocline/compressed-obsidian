import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {TrafficSchedule,hasRetryableDeferred} from "../src/sync-traffic.ts";
import {VersionWatch} from "../src/sync-watch.ts";
import {createSyncServer} from "../sync-server/server.mjs";

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function wait(fn:()=>boolean,label:string,ms=4000){
  const until=Date.now()+ms;
  while(Date.now()<until){if(fn())return;await sleep(10);}
  throw Error(label+" timed out");
}
test("bounded trailing debounce and adaptive conditional polling",()=>{
  const policy=new TrafficSchedule();
  assert.equal(policy.pollMs(5,false),5000);
  for(let i=0;i<5;i++)policy.unchanged();
  assert.equal(policy.pollMs(5,false),15000);
  assert.equal(policy.pollMs(5,true),60000);
  assert.equal(policy.pollMs(5,false,true),60000);
  assert.equal(policy.localDue(1000),2800);
  assert.equal(policy.localDue(1500),3300);
  assert.equal(policy.localDue(8800),9000);
  policy.consumeChange();
  assert.equal(policy.localDue(10000),11800);
  assert.equal(policy.pollMs(5,false),5000);
});
test("only collaboration-only deferred work is excluded from timed retries",()=>{
  const base={pushed:0,pulled:0,merged:0,followup:false,conflicts:[],errors:[],deferred:["vault/a.md","vault/b.md"]};
  assert.equal(hasRetryableDeferred({...base,deferredDetails:[{path:"vault/a.md",reason:"collaboration",direction:"upload",structural:false},{path:"vault/b.md",reason:"related-collaboration",direction:"conflict",structural:true}]}),false);
  assert.equal(hasRetryableDeferred({...base,deferredDetails:[{path:"vault/a.md",reason:"collaboration",direction:"upload",structural:false}]}),true);
  assert.equal(hasRetryableDeferred(base),true);
  assert.equal(hasRetryableDeferred({...base,deferred:["vault/a.md","vault/Compressed Workspace/index.json"],deferredDetails:[{path:"vault/a.md",reason:"collaboration",direction:"upload",structural:true},{path:"vault/Compressed Workspace/index.json",reason:"index",direction:"conflict",related:"vault/a.md",structural:false}]}),false);
  assert.equal(hasRetryableDeferred({...base,deferred:["vault/a.md","vault/b.md"],deferredDetails:[{path:"vault/a.md",reason:"related-collaboration",direction:"conflict",structural:true},{path:"vault/b.md",reason:"rename",direction:"upload",related:"vault/a.md",structural:false}]}),false);
  assert.equal(hasRetryableDeferred({...base,deferred:["vault/a.md","vault/Compressed Workspace/index.json"],deferredDetails:[{path:"vault/a.md",reason:"open-or-changed",direction:"download",structural:true},{path:"vault/Compressed Workspace/index.json",reason:"index",direction:"download",related:"vault/a.md",structural:false}]}),true);
});
test("real server version watch notifies only authorized namespace and successful CAS commits",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-watch-"));
  const server=createSyncServer({root,accounts:[{username:"owner",password:"fixture-owner",vaults:["one","two"]},{username:"other",password:"fixture-other",vaults:["two"]}]});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const base="http://127.0.0.1:"+server.address().port,events:(string|undefined)[]=[],isolated:(string|undefined)[]=[],unauthorized:(string|undefined)[]=[];
  const make=(namespace:string,user:string,password:string,list:(string|undefined)[])=>new VersionWatch(base.replace("http:","ws:")+"/vault/"+namespace+"/realtime",user,password,etag=>list.push(etag),()=>{});
  const one=make("one","owner","fixture-owner",events),two=make("two","owner","fixture-owner",isolated),bad=make("one","other","fixture-other",unauthorized);
  t.after(async()=>{one.close();two.close();bad.close();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});});
  one.start();two.start();bad.start();
  await wait(()=>one.ready&&two.ready,"watch ready");
  const body=JSON.stringify({version:1,salt:"a".repeat(32),data:"encrypted fixture"});
  const auth="Basic "+Buffer.from("owner:fixture-owner").toString("base64");
  const put=(condition:Record<string,string>)=>fetch(base+"/vault/one/head.json",{method:"PUT",headers:{Authorization:auth,...condition},body});
  const committed=await put({"If-None-Match":"*"});
  assert.equal(committed.status,201);
  const tag=committed.headers.get("etag");
  await wait(()=>events.includes(tag!),"successful head notification");
  assert.deepEqual(events,[undefined,tag]);assert.deepEqual(isolated,[undefined]);assert.deepEqual(unauthorized,[]);
  const rejected=await put({"If-Match":'"stale"'});
  assert.equal(rejected.status,412);await sleep(100);
  assert.equal(events.length,2);assert.equal(bad.ready,false);
});
