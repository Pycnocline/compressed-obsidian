import {test} from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {encodeCollaborationSnapshot} from "../src/collaboration-state.ts";
import {CollaborationSession,RoomCrypto,COLLAB_PROTOCOL_VERSION} from "../src/collaboration-session.ts";
import {sha256,textBytes} from "../src/sync-model.ts";

const config={url:"http://127.0.0.1:12345/vault/test/",allowHttp:true,username:"fixture",password:"fixture-password",passphrase:"synthetic collaboration test phrase",document:"Test.md",displayName:"Test",hintPath:"Test.md"};
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function wait(fn:()=>unknown,label:string,ms=5000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){if(fn())return;await sleep(5);}
  throw Error(label+" timed out");
}
class Socket {
  readyState=0;
  onopen:((e:Event)=>void)|null=null;
  onmessage:((e:MessageEvent)=>void)|null=null;
  onerror:((e:Event)=>void)|null=null;
  onclose:((e:CloseEvent)=>void)|null=null;
  sent:Array<Record<string,unknown>>=[];
  close(){this.readyState=3;}
  send(raw:string){if(this.readyState!==1)throw Error("socket closed");this.sent.push(JSON.parse(raw) as Record<string,unknown>);}
  open(){this.readyState=1;this.onopen?.(new Event("open"));}
  frame(value:unknown){this.onmessage?.(new MessageEvent("message",{data:JSON.stringify(value)}));}
  error(){this.onerror?.(new Event("error"));}
}
function seedV3Doc(doc:Y.Doc,markdown:string){
  doc.getMap<number>("compressed-meta-v1").set("v",3);
  if(markdown)doc.getText("markdown").insert(0,markdown);
  return doc;
}
function setup(source="seed",overrides:Partial<typeof config>={}){
  const sockets:Socket[]=[];
  const s=new CollaborationSession({...config,...overrides},undefined,()=>{const ws=new Socket();sockets.push(ws);return ws as unknown as WebSocket;},{connect:180,authenticate:180,progress:350,retry:20,maxRetry:60});
  const start=()=>s.start(source,()=>{});
  return {s,sockets,start};
}
async function ready(socket:Socket,s:CollaborationSession){
  socket.open();socket.frame({type:"hello",version:3});socket.frame({type:"bootstrap"});
  await wait(()=>socket.sent.some(x=>x.type==="update"),"bootstrap frame");
  const update=socket.sent.find(x=>x.type==="update")!;
  socket.frame({type:"ack",id:update.id,seq:1});socket.frame({type:"ready",seq:1});
  await wait(()=>s.confirmed&&s.editable,"room ready");
}

test("COLLAB_PROTOCOL_VERSION is 3 and auth sends version 3 and hintPath",async t=>{
  assert.equal(COLLAB_PROTOCOL_VERSION,3);
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  await start();
  sockets[0]!.open();
  const auth=sockets[0]!.sent.find(x=>x.type==="auth");
  assert.equal(auth?.version,3);
  assert.equal(auth?.hintPath,"Test.md");
});

test("protocol v2 server hello is rejected cleanly with upgrade error",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  await start();
  sockets[0]!.open();
  sockets[0]!.frame({type:"hello",version:2});
  await wait(()=>s.status==="closed","v2 rejection");
  assert.match(s.failure,/protocol 3/i);
});

test("a socket that never opens is replaced without disposing the collaboration session",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  assert.equal(s.phase,"connect");
  await wait(()=>sockets.length===2,"connection watchdog retry");
  assert.equal(s.connectionFailure,"connect");assert.equal(sockets[0]!.readyState,3);
  assert.equal(s.status,"offline");assert.equal(s.failure,"");
  await ready(sockets[1]!,s);
  assert.equal(s.phase,"online");assert.equal(s.connectionFailure,undefined);assert.equal(s.markdown,"seed");
});

test("a stalled authentication and an error without a close event retry in place",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  sockets[0]!.open();assert.equal(s.phase,"authenticate");
  await wait(()=>sockets.length===2,"authentication watchdog retry");assert.equal(s.connectionFailure,"authenticate");
  const stale=sockets[1]!.onmessage;sockets[1]!.error();
  assert.equal(sockets[1]!.readyState,3);assert.equal(s.connectionFailure,"connect");
  await wait(()=>sockets.length===3,"error callback retry");
  stale?.(new MessageEvent("message",{data:JSON.stringify({type:"error",message:"stale socket error"})}));
  await ready(sockets[2]!,s);assert.equal(s.failure,"");assert.equal(s.status,"online");
});

test("empty 0-byte note bootstraps cleanly in protocol v3",async t=>{
  const {s,sockets,start}=setup("");t.after(()=>s.dispose());await start();
  await ready(sockets[0]!,s);
  assert.equal(s.editable,true);
  assert.equal(s.markdown,"");
  assert.equal(s.doc.getMap("compressed-meta-v1").get("v"),3);
  const res=s.applyLocalEdit("","first line");
  assert.equal(res.changed,true);
  assert.equal(s.markdown,"first line");
});

test("progressing encrypted replay can exceed the total timeout without losing the session",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  const cipher=await RoomCrypto.create(config),doc=new Y.Doc();
  t.after(()=>doc.destroy());
  seedV3Doc(doc,"seed");
  doc.getMap<number>("compressed-markdown-projections-v1").set(await sha256(textBytes("seed")),Date.now());
  const states=[Y.encodeStateAsUpdate(doc)];
  const root=doc.getText("markdown");
  for(let i=0;i<3;i++){const vector=Y.encodeStateVector(doc);root.insert(root.length,"+");states.push(Y.encodeStateAsUpdate(doc,vector));}
  const frames=await Promise.all(states.map(data=>cipher.seal(data,"update")));
  await start();const socket=sockets[0]!;socket.open();socket.frame({type:"hello",version:3});
  let projectionsApplied=0;
  s.text.observe(()=>projectionsApplied++);
  for(let i=0;i<frames.length;i++){await sleep(180);socket.frame({type:"update",seq:i+1,data:frames[i]});}
  socket.frame({type:"ready",seq:frames.length});
  await wait(()=>s.confirmed&&s.editable,"progressing replay ready");
  assert.equal(projectionsApplied,1);
  assert.equal(sockets.length,1);assert.equal(s.markdown,"seed+++");
});

test("a protocol rejection is terminal and preserves its specific error",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  const socket=sockets[0]!;socket.open();socket.frame({type:"error",message:"Unauthorized"});
  socket.onclose?.({code:1008,reason:"Protocol rejected"} as CloseEvent);
  await wait(()=>s.status==="closed","terminal rejection");
  assert.equal(s.failure,"Unauthorized");assert.equal(s.suspendOnFailure,false);
  await sleep(80);assert.equal(sockets.length,1);
});

test("a provisional bootstrap cannot be merged with a different initializer after reconnect",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  const cipher=await RoomCrypto.create(config),other=new Y.Doc();t.after(()=>other.destroy());
  seedV3Doc(other,"another seed");
  const frame=await cipher.seal(Y.encodeStateAsUpdate(other),"update");
  await start();sockets[0]!.open();sockets[0]!.frame({type:"hello",version:3});sockets[0]!.frame({type:"bootstrap"});
  await wait(()=>sockets[0]!.sent.some(x=>x.type==="update"),"provisional seed sent");
  sockets[0]!.error();
  await wait(()=>sockets.length===2,"bootstrap transport retry");
  sockets[1]!.open();sockets[1]!.frame({type:"hello",version:3});sockets[1]!.frame({type:"update",seq:1,data:frame});
  await wait(()=>s.status==="closed","independent initializer forces safe candidate retry");
  assert.match(s.failure,/Another collaborator initialized/);assert.equal(s.suspendOnFailure,false);assert.equal(s.hasMergedDraft,false);
});

test("a committed bootstrap with a lost acknowledgement is recognized after replay",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  sockets[0]!.open();sockets[0]!.frame({type:"hello",version:3});sockets[0]!.frame({type:"bootstrap"});
  await wait(()=>sockets[0]!.sent.some(x=>x.type==="update"),"provisional seed sent");
  const data=sockets[0]!.sent.find(x=>x.type==="update")!.data;
  sockets[0]!.error();await wait(()=>sockets.length===2,"retry");
  sockets[1]!.open();sockets[1]!.frame({type:"hello",version:3});sockets[1]!.frame({type:"update",seq:1,data});sockets[1]!.frame({type:"ready",seq:1});
  await wait(()=>s.confirmed&&s.editable,"own committed seed replayed without redundant upload");
  assert(!sockets[1]!.sent.some(x=>x.type==="update"),"already committed state is not uploaded again");
  assert.equal(s.markdown,"seed");assert.equal(s.failure,"");
});

test("applyLocalEdit merges concurrently with unrendered remote edits and undo/redo only affects local edits",async t=>{
  const cipher=await RoomCrypto.create(config);
  const {s,sockets,start}=setup("Line 1\n\nLine 2\n");t.after(()=>s.dispose());
  await start();await ready(sockets[0]!,s);s.adopt();
  const remoteEvents:Array<{markdown:string;fromUndo:boolean}>=[];
  s.onTextChange((markdown,meta)=>remoteEvents.push({markdown,fromUndo:meta.fromUndo}));

  // Remote edit changes Line 2 while local editor still thinks doc is original.
  const peer=new Y.Doc();t.after(()=>peer.destroy());
  Y.applyUpdate(peer,Y.encodeStateAsUpdate(s.doc));
  const v=Y.encodeStateVector(peer);
  peer.getText("markdown").insert("Line 1\n\nLine 2".length," (Gemini)");
  sockets[0]!.frame({type:"update",seq:2,data:await cipher.seal(Y.encodeStateAsUpdate(peer,v),"update")});
  await wait(()=>s.markdown.includes("(Gemini)"),"remote edit applied");
  assert.equal(remoteEvents.at(-1)?.fromUndo,false);

  // Local edit still based on original Line 1 merges cleanly without clobbering Gemini's edit.
  const merged=s.applyLocalEdit("Line 1\n\nLine 2\n","Line 1 (Human)\n\nLine 2\n");
  assert.equal(merged.changed,true);
  assert.equal(merged.markdown,"Line 1 (Human)\n\nLine 2 (Gemini)\n");
  assert.equal(s.historyAvailability.undo,true);
  assert.equal(s.historyAvailability.redo,false);

  // Undo reverts ONLY the human edit, preserving Gemini's remote edit.
  assert.equal(s.undo(),true);
  assert.equal(s.markdown,"Line 1\n\nLine 2 (Gemini)\n");
  assert.equal(remoteEvents.at(-1)?.fromUndo,true);
  assert.equal(s.historyAvailability.redo,true);
  assert.equal(s.redo(),true);
  assert.equal(s.markdown,"Line 1 (Human)\n\nLine 2 (Gemini)\n");
});

test("solo typing batches encrypted updates and flushes before leaving; peer arrival switches to low latency",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();const socket=sockets[0]!;await ready(socket,s);
  const count=()=>socket.sent.filter(x=>x.type==="update").length;
  const initial=count();
  for(let i=0;i<60;i++){s.text.insert(s.text.length,"x");await sleep(10);}
  assert.equal(count(),initial,"no per-keystroke or 200ms solo uploads");
  assert.equal(s.confirmed,false,"unacknowledged batch is not confirmed");
  const drained=s.flush();await wait(()=>count()===initial+1,"one merged encrypted update");
  const batch=socket.sent.filter(x=>x.type==="update").at(-1)!;
  const cipher=await RoomCrypto.create(config);
  const replica=new Y.Doc();t.after(()=>replica.destroy());
  for(const frame of socket.sent.filter(x=>x.type==="update"))Y.applyUpdate(replica,await cipher.open(String(frame.data),"update"));
  assert.equal(replica.getText("markdown").toString(),"seed"+"x".repeat(60));
  socket.frame({type:"ack",id:batch.id,seq:2});await drained;
  assert(s.confirmed);
  const remote=new Y.Doc();t.after(()=>remote.destroy());
  const {Awareness,encodeAwarenessUpdate}=await import("y-protocols/awareness");
  const presence=new Awareness(remote);t.after(()=>presence.destroy());
  presence.setLocalState({name:"Peer",color:"#112233"});
  socket.frame({type:"awareness",peer:"peer",client:remote.clientID,data:await cipher.seal(encodeAwarenessUpdate(presence,[remote.clientID]),"awareness")});
  await wait(()=>s.members.some(m=>m.name==="Peer"),"peer arrival");
  const before=count();
  s.text.insert(s.text.length,"!");s.text.insert(s.text.length,"!");
  await wait(()=>count()===before+1,"interactive merged update",500);
  socket.frame({type:"ack",id:socket.sent.filter(x=>x.type==="update").at(-1)!.id,seq:3});
  await wait(()=>s.confirmed,"peer update confirmed");
  await sleep(150);
  const cursors=()=>socket.sent.filter(x=>x.type==="awareness").length;
  const old=cursors();
  for(let i=0;i<40;i++)s.awareness.setLocalStateField("cursor",i);
  await sleep(200);
  assert(cursors()<=old+2,"coalesced cursor presence");
});

test("a cached acknowledged room does not upload its full state on reopening; pending insert and delete are recovered",async t=>{
  const cipher=await RoomCrypto.create(config),remote=new Y.Doc();
  t.after(()=>remote.destroy());
  seedV3Doc(remote,"seed");
  remote.getMap<number>("compressed-markdown-projections-v1").set(await sha256(textBytes("seed")),1);
  const full=Y.encodeStateAsUpdate(remote);
  const frame=await cipher.seal(full,"update");
  const local=new Y.Doc();t.after(()=>local.destroy());Y.applyUpdate(local,full);
  const localText=local.getText("markdown");
  const cases=[{name:"unchanged",snapshot:full,expected:"seed"},{name:"pending",snapshot:undefined as Uint8Array|undefined,expected:"eed!"}];
  localText.delete(0,1);localText.insert(3,"!");
  cases[1]!.snapshot=Y.encodeStateAsUpdate(local);
  for(const item of cases){
    const cache=await cipher.seal(item.snapshot!,"cache"),socket=new Socket();
    const s=new CollaborationSession(config,()=>({read:async()=>cache,write:async()=>{}}),()=>socket as unknown as WebSocket);
    try{
      await s.start("seed",()=>{});
      socket.open();socket.frame({type:"hello",version:3});socket.frame({type:"update",seq:1,data:frame});socket.frame({type:"ready",seq:1});
      await wait(()=>s.editable,item.name+" replay");
      if(item.name==="unchanged"){
        assert(s.confirmed);await sleep(50);assert(!socket.sent.some(x=>x.type==="update"));
      }else{
        await wait(()=>socket.sent.some(x=>x.type==="update"),"pending delta");
        const sent=socket.sent.find(x=>x.type==="update")!;
        const delta=await cipher.open(String(sent.data),"update");
        assert(delta.byteLength<item.snapshot!.byteLength,"pending delta is smaller than complete snapshot");
        const replica=new Y.Doc();
        try{Y.applyUpdate(replica,full);Y.applyUpdate(replica,delta);assert.equal(replica.getText("markdown").toString(),item.expected);}
        finally{replica.destroy();}
        socket.frame({type:"ack",id:sent.id,seq:2});await wait(()=>s.confirmed,"pending acknowledged");
      }
      assert.equal(s.markdown,item.expected);
    }finally{s.dispose();}
  }
});

test("an oversized checkpoint on a legacy service keeps editing and saves the encrypted cache",async t=>{
  const cipher=await RoomCrypto.create(config),remote=new Y.Doc(),sockets:Socket[]=[];
  let cache:string|undefined;
  const s=new CollaborationSession(config,()=>({read:async()=>cache,write:async data=>{cache=data;}}),()=>{
    const ws=new Socket();sockets.push(ws);return ws as unknown as WebSocket;
  });
  t.after(()=>{s.dispose();remote.destroy();});
  seedV3Doc(remote,"a".repeat(4*1024*1024));
  remote.getMap<number>("compressed-markdown-projections-v1").set(await sha256(textBytes("seed")),1);
  const frames=[Y.encodeStateAsUpdate(remote)];
  const vector=Y.encodeStateVector(remote);
  remote.getText("markdown").insert(remote.getText("markdown").length,"b".repeat(4*1024*1024));
  frames.push(Y.encodeStateAsUpdate(remote,vector));
  const [first,second]=await Promise.all(frames.map(frame=>cipher.seal(frame,"update")));
  await s.start("seed",()=>{});
  const socket=sockets[0]!;
  socket.open();socket.frame({type:"hello",version:3});
  socket.frame({type:"update",seq:1,data:first});
  socket.frame({type:"update",seq:2,data:second});
  const noop=await cipher.seal(Y.mergeUpdates([]),"update");
  for(let seq=3;seq<=255;seq++)socket.frame({type:"update",seq,data:noop});
  socket.frame({type:"ready",seq:255});
  await wait(()=>s.confirmed,"legacy large history ready");
  s.adopt();
  s.text.insert(s.text.length,"!");
  const flushed=s.flush();
  await wait(()=>socket.sent.some(x=>x.type==="update"),"local edit sent");
  const edit=socket.sent.find(x=>x.type==="update")!;
  socket.frame({type:"ack",id:edit.id,seq:256});
  await flushed;
  assert.equal(s.status,"online");
  assert.equal(s.failure,"");
  assert(!socket.sent.some(x=>x.type==="compact"));
  assert(cache);
  const restored=new Y.Doc();
  try{
    Y.applyUpdate(restored,await cipher.open(cache,"cache"));
    const cached=restored.getText("markdown");
    assert.equal(cached.length,8*1024*1024+1);
    assert.equal(cached.toString().slice(-2),"b!");
  }finally{restored.destroy();}
});

test("a negotiated large update is persisted in .realtime/v3/ and replayed to an updated client",async t=>{
  const {createServer}=await import("node:http");
  const {mkdtemp,readFile,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {attachRealtime}=await import("../sync-server/realtime.mjs");
  const dir=await mkdtemp(join(tmpdir(),"compressed-collaboration-"));
  const server=createServer();
  const relay=attachRealtime(server,{root:dir,authenticate:async()=>true});
  const sessions:CollaborationSession[]=[];
  t.after(async()=>{
    for(const session of sessions)session.dispose();
    relay.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true});
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();
  assert(address&&typeof address!=="string");
  const settings={...config,url:"http://127.0.0.1:"+address.port+"/vault/test/"};
  const createSession=async()=>{
    const session=new CollaborationSession(settings);
    sessions.push(session);
    await session.start("seed",()=>{});
    await wait(()=>session.confirmed||session.failure,"service room ready");
    assert.equal(session.failure,"");
    return session;
  };
  const first=await createSession();
  for(const letter of ["a","b"]){
    first.text.insert(first.text.length,letter.repeat(10*1024*1024));
    await first.flush();
  }
  const cipher=await RoomCrypto.create(settings);
  const path=join(dir,"test",".realtime","v3",cipher.room+".jsonl");
  const deadline=Date.now()+6000;
  let lines:string[]=[];
  while(Date.now()<deadline){
    lines=(await readFile(path,"utf8")).trimEnd().split("\n");
    if(lines.length===1&&JSON.parse(lines[0]!).seq===3)break;
    await sleep(100);
  }
  assert.equal(lines.length,1,"log growth triggers a single checkpoint");
  assert.equal(JSON.parse(lines[0]!).seq,3);
  const second=await createSession();
  assert.equal(second.text.length,first.text.length);
  assert.equal(second.markdown.slice(-1),"b");
});

test("room snapshots drop deleted payloads without clearing the editor's undo history",t=>{
  const doc=new Y.Doc(),copy=new Y.Doc();
  const root=doc.getText("markdown");
  const undo=new Y.UndoManager(root,{captureTimeout:0});
  t.after(()=>{undo.destroy();doc.destroy();copy.destroy();});
  const a="A".repeat(16*1024),b="B".repeat(16*1024);
  for(let i=0;i<520;i++)doc.transact(()=>{
    root.delete(0,root.length);
    root.insert(0,i%2===0?a:b);
  });

  assert(Y.encodeStateAsUpdate(doc).byteLength>8*1024*1024);
  const snapshot=encodeCollaborationSnapshot(doc);
  assert(snapshot.byteLength<64*1024,"checkpoint includes the live paragraph and deletion metadata");
  Y.applyUpdate(copy,snapshot);
  assert.equal(copy.getText("markdown").toString(),b);
  assert.deepEqual(Y.encodeStateVector(copy),Y.encodeStateVector(doc));
  const beforeUndo=Y.encodeStateVector(doc);
  assert(undo.undo());
  assert.equal(root.toString(),a);
  Y.applyUpdate(copy,Y.encodeStateAsUpdate(doc,beforeUndo));
  assert.equal(copy.getText("markdown").toString(),a);
});

test("interrupted replay is discarded and never appears in the bound editor",async t=>{
  const {s,sockets,start}=setup(),cipher=await RoomCrypto.create(config);
  t.after(()=>s.dispose());
  const history=new Y.Doc();t.after(()=>history.destroy());
  seedV3Doc(history,"incomplete");
  const frame=await cipher.seal(Y.encodeStateAsUpdate(history),"update");
  await start();
  const first=sockets[0]!;first.open();first.frame({type:"hello",version:3});
  first.frame({type:"update",seq:1054,data:frame});
  await wait(()=>s.sequence===1054,"first checkpoint");
  assert.equal(s.text.length,0);
  first.error();await wait(()=>sockets.length===2,"new socket");
  await ready(sockets[1]!,s);
  assert.equal(s.markdown,"seed");
});

test("continuous typing defers full snapshots, flush and disposal share the latest write",async t=>{
  const socket=new Socket(),writes:string[]=[];
  const s=new CollaborationSession(config,()=>({read:async()=>undefined,write:async value=>{writes.push(value);}}),()=>socket as unknown as WebSocket);
  t.after(()=>s.dispose());
  await s.start("seed",()=>{});
  await ready(socket,s);
  for(let i=0;i<6;i++){s.text.insert(s.text.length,"+");await sleep(110);}
  assert.equal(writes.length,0);
  const done=s.flush();
  await wait(()=>socket.sent.filter(x=>x.type==="update").length===2,"edit sent");
  socket.frame({type:"ack",seq:2,id:socket.sent.filter(x=>x.type==="update")[1]!.id});
  await done;s.dispose();await sleep(50);
  assert.equal(writes.length,1);
  const restored=new Y.Doc();t.after(()=>restored.destroy());
  Y.applyUpdate(restored,await (await RoomCrypto.create(config)).open(writes[0]!,"cache"));
  assert.equal(restored.getText("markdown").toString(),"seed++++++");
});

test("compacted projection history accepts only the acknowledged historical file, never a different local draft",async t=>{
  const cipher=await RoomCrypto.create(config),doc=new Y.Doc();
  t.after(()=>doc.destroy());
  const map=doc.getMap<number>("compressed-markdown-projections-v1");
  const source="---\ntitle: Untitled\n---\n\n",hash=await sha256(textBytes(source.trimEnd()));
  map.set(hash,1);seedV3Doc(doc,"later collaborative text");
  for(let i=0;i<512;i++)map.set("recent"+i,i+2);
  map.delete(hash);
  const frame=await cipher.seal(encodeCollaborationSnapshot(doc),"update");
  for(const changed of [false,true]){
    const socket=new Socket();
    const s=new CollaborationSession({...config,publishedHash:await sha256(textBytes(source))},undefined,()=>socket as unknown as WebSocket);
    t.after(()=>s.dispose());
    await s.start(changed?source+" ":source,()=>{});
    socket.open();socket.frame({type:"hello",version:3});
    socket.frame({type:"update",seq:1,data:frame});socket.frame({type:"ready",seq:1});
    await wait(()=>s.editable||s.sourceMismatch,"historical projection decision");
    assert.equal(s.sourceMismatch,changed);
    assert.equal(s.editable,!changed);
    if(!changed)assert(s.doc.getMap("compressed-markdown-projections-v1").has(hash));
  }
});
