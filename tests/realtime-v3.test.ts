import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,readFile,rm,writeFile,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import WebSocket from "ws";
import * as Y from "yjs";
import {attachRealtime,COLLAB_PROTOCOL_VERSION} from "../sync-server/realtime.mjs";
import {deriveRoomCrypto} from "../sync-server/vault-crypto.mjs";

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));

async function withRealtime(fn:(ctx:{origin:string;root:string;relay:ReturnType<typeof attachRealtime>})=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),"cw-realtime-v3-"));
  const server=createServer();
  const relay=attachRealtime(server,{root,authenticate:async()=>true});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const addr=server.address();
  assert(addr&&typeof addr!=="string");
  const origin="ws://127.0.0.1:"+addr.port;
  try{
    await fn({origin,root,relay});
  }finally{
    relay.close();
    await new Promise<void>(r=>server.close(()=>r()));
    await rm(root,{recursive:true,force:true});
  }
}

async function openSocket(url:string){
  const ws=new WebSocket(url);
  const frames:Array<Record<string,unknown>>=[];
  ws.on("message",raw=>{frames.push(JSON.parse(String(raw)));});
  await new Promise<void>((res,rej)=>{ws.once("open",()=>res());ws.once("error",rej);});
  const waitFrame=async(pred:(f:Record<string,unknown>)=>boolean,label:string,ms=3000)=>{
    const end=Date.now()+ms;
    while(Date.now()<end){
      const found=frames.find(pred);
      if(found)return found;
      await sleep(10);
    }
    throw Error("Timed out waiting for "+label+": "+JSON.stringify(frames));
  };
  return {ws,frames,waitFrame};
}

test("realtime protocol v3 negotiates probe v3, watch v2, rejects collab v2, isolates .realtime/v3/, and fires hint & empty hooks",async()=>{
  assert.equal(COLLAB_PROTOCOL_VERSION,3);
  await withRealtime(async({origin,root,relay})=>{
    const hints:Array<{namespace:string;roomId:string;hintPath:string}>=[];
    const emptied:Array<{namespace:string;roomId:string;seq:number}>=[];
    relay.onRoomHint(e=>hints.push(e));
    relay.onRoomEmpty(e=>emptied.push(e));

    // Probe returns version 3.
    const probe=await openSocket(origin+"/vault/notes/realtime");
    probe.ws.send(JSON.stringify({type:"auth",mode:"probe",username:"alice",password:"pw"}));
    const probeOk=await probe.waitFrame(f=>f.type==="probe-ok","probe-ok");
    assert.equal(probeOk.version,3);
    probe.ws.close();

    // Watch stays version 2.
    const watch=await openSocket(origin+"/vault/notes/realtime");
    watch.ws.send(JSON.stringify({type:"auth",mode:"watch",version:2,username:"alice",password:"pw"}));
    const watchReady=await watch.waitFrame(f=>f.type==="watch-ready","watch-ready");
    assert.equal(watchReady.version,2);
    watch.ws.close();

    const rc=await deriveRoomCrypto("synthetic passphrase 12345","notes","Docs/Test.md");
    // Place a legacy v2 room log in .realtime/<room>.jsonl and ensure v3 ignores it completely.
    await mkdir(join(root,"notes",".realtime"),{recursive:true});
    await writeFile(join(root,"notes",".realtime",rc.room+".jsonl"),"corrupt-legacy-v2-entry\n");

    // Collab v2 is rejected cleanly.
    const old=await openSocket(origin+"/vault/notes/realtime");
    const oldClosed=new Promise<number>(r=>old.ws.once("close",code=>r(code)));
    old.ws.send(JSON.stringify({type:"auth",mode:"collab",version:2,largeUpdates:true,room:rc.room,username:"alice",password:"pw"}));
    const oldErr=await old.waitFrame(f=>f.type==="error","v2 rejection");
    assert.equal(oldErr.message,"Upgrade the collaboration plugin to protocol 3");
    assert.equal(await oldClosed,1008);

    // Collab v3 succeeds, isolates storage under .realtime/v3/, fires hint & empty hooks.
    const client=await openSocket(origin+"/vault/notes/realtime");
    client.ws.send(JSON.stringify({
      type:"auth",
      mode:"collab",
      version:3,
      largeUpdates:true,
      room:rc.room,
      username:"alice",
      password:"pw",
      hintPath:"Docs/Test.md",
    }));
    const hello=await client.waitFrame(f=>f.type==="hello","hello v3");
    assert.equal(hello.version,3);
    await client.waitFrame(f=>f.type==="bootstrap","bootstrap");
    assert.deepEqual(hints,[{namespace:"notes",roomId:rc.room,hintPath:"Docs/Test.md"}]);

    const doc=new Y.Doc();
    doc.getMap("compressed-meta-v1").set("v",3);
    doc.getText("markdown").insert(0,"hello v3");
    const enc=rc.seal(Y.encodeStateAsUpdate(doc),"update");
    doc.destroy();
    client.ws.send(JSON.stringify({type:"update",id:"00000000-0000-4000-8000-000000000001",data:enc}));
    await client.waitFrame(f=>f.type==="ready"&&f.seq===1,"ready seq 1");

    const v3Log=await readFile(join(root,"notes",".realtime","v3",rc.room+".jsonl"),"utf8");
    assert(v3Log.trim().length>0);
    const inspected=await relay.inspectRoom("notes",rc.room);
    assert.equal(inspected.seq,1);
    assert.equal(inspected.active,true);

    client.ws.close();
    const deadline=Date.now()+2000;
    while(Date.now()<deadline&&emptied.length===0)await sleep(10);
    assert.deepEqual(emptied,[{namespace:"notes",roomId:rc.room,seq:1}]);
  });
});
