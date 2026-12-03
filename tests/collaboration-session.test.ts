import {test} from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {CollaborationSession,RoomCrypto} from "../src/collaboration-session.ts";
import {sha256,textBytes} from "../src/sync-model.ts";

const config={url:"http://127.0.0.1:12345/vault/test/",allowHttp:true,username:"fixture",password:"fixture-password",passphrase:"synthetic collaboration test phrase",document:"Test.md",displayName:"Test"};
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
  sent:any[]=[];
  close(){this.readyState=3;}
  send(raw:string){if(this.readyState!==1)throw Error("socket closed");this.sent.push(JSON.parse(raw));}
  open(){this.readyState=1;this.onopen?.(new Event("open"));}
  frame(value:unknown){this.onmessage?.(new MessageEvent("message",{data:JSON.stringify(value)}));}
  error(){this.onerror?.(new Event("error"));}
}
function setup(){
  const sockets:Socket[]=[];
  const s=new CollaborationSession(config,undefined,()=>{const ws=new Socket();sockets.push(ws);return ws as unknown as WebSocket;},{connect:180,authenticate:180,progress:350,retry:20,maxRetry:60});
  const start=()=>s.start(()=>s.doc.get("root",Y.XmlText).insert(0,"seed"),()=>{},"seed",()=>"seed");
  return {s,sockets,start};
}
async function ready(socket:Socket,s:CollaborationSession){
  socket.open();socket.frame({type:"hello",version:2});socket.frame({type:"bootstrap"});
  await wait(()=>socket.sent.some(x=>x.type==="update"),"bootstrap frame");
  const update=socket.sent.find(x=>x.type==="update");
  socket.frame({type:"ack",id:update.id,seq:1});socket.frame({type:"ready",seq:1});
  await wait(()=>s.confirmed&&s.editable,"room ready");
}
test("a socket that never opens is replaced without disposing the collaboration session",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  assert.equal(s.phase,"connect");
  await wait(()=>sockets.length===2,"connection watchdog retry");
  assert.equal(s.connectionFailure,"connect");assert.equal(sockets[0].readyState,3);
  assert.equal(s.status,"offline");assert.equal(s.failure,"");
  await ready(sockets[1],s);
  assert.equal(s.phase,"online");assert.equal(s.connectionFailure,undefined);assert.equal(s.doc.get("root",Y.XmlText).toString(),"seed");
});
test("a stalled authentication and an error without a close event retry in place",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  sockets[0].open();assert.equal(s.phase,"authenticate");
  await wait(()=>sockets.length===2,"authentication watchdog retry");assert.equal(s.connectionFailure,"authenticate");
  const stale=sockets[1].onmessage;sockets[1].error();
  assert.equal(sockets[1].readyState,3);assert.equal(s.connectionFailure,"connect");
  await wait(()=>sockets.length===3,"error callback retry");
  stale?.(new MessageEvent("message",{data:JSON.stringify({type:"error",message:"stale socket error"})}));
  await ready(sockets[2],s);assert.equal(s.failure,"");assert.equal(s.status,"online");
});
test("progressing encrypted replay can exceed the total timeout without losing the session",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  const cipher=await RoomCrypto.create(config),doc=new Y.Doc();
  t.after(()=>doc.destroy());
  const root=doc.get("root",Y.XmlText),projections=doc.getMap("compressed-markdown-projections-v1");
  projections.set(await sha256(textBytes("seed")),Date.now());
  root.insert(0,"seed");
  const states=[Y.encodeStateAsUpdate(doc)];
  for(let i=0;i<3;i++){const vector=Y.encodeStateVector(doc);root.insert(root.length,"+");states.push(Y.encodeStateAsUpdate(doc,vector));}
  const frames=await Promise.all(states.map(data=>cipher.seal(data,"update")));
  await start();const socket=sockets[0];socket.open();socket.frame({type:"hello",version:2});
  for(let i=0;i<frames.length;i++){await sleep(180);socket.frame({type:"update",seq:i+1,data:frames[i]});}
  socket.frame({type:"ready",seq:frames.length});
  await wait(()=>s.confirmed&&s.editable,"progressing replay ready");
  assert.equal(sockets.length,1);assert.equal(s.doc.get("root",Y.XmlText).toString(),"seed+++");
});
test("a protocol rejection is terminal and preserves its specific error",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  const socket=sockets[0];socket.open();socket.frame({type:"error",message:"Unauthorized"});
  socket.onclose?.({code:1008,reason:"Protocol rejected"} as CloseEvent);
  await wait(()=>s.status==="closed","terminal rejection");
  assert.equal(s.failure,"Unauthorized");assert.equal(s.suspendOnFailure,false);
  await sleep(80);assert.equal(sockets.length,1);
});
test("a provisional bootstrap cannot be merged with a different initializer after reconnect",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());
  const cipher=await RoomCrypto.create(config),other=new Y.Doc();t.after(()=>other.destroy());
  other.get("root",Y.XmlText).insert(0,"another seed");
  const frame=await cipher.seal(Y.encodeStateAsUpdate(other),"update");
  await start();sockets[0].open();sockets[0].frame({type:"hello",version:2});sockets[0].frame({type:"bootstrap"});
  await wait(()=>sockets[0].sent.some(x=>x.type==="update"),"provisional seed sent");
  sockets[0].error();
  await wait(()=>sockets.length===2,"bootstrap transport retry");
  sockets[1].open();sockets[1].frame({type:"hello",version:2});sockets[1].frame({type:"update",seq:1,data:frame});
  await wait(()=>s.status==="closed","independent initializer forces safe candidate retry");
  assert.match(s.failure,/Another collaborator initialized/);assert.equal(s.suspendOnFailure,false);assert.equal(s.hasMergedDraft,false);
});
test("a committed bootstrap with a lost acknowledgement is recognized after replay",async t=>{
  const {s,sockets,start}=setup();t.after(()=>s.dispose());await start();
  sockets[0].open();sockets[0].frame({type:"hello",version:2});sockets[0].frame({type:"bootstrap"});
  await wait(()=>sockets[0].sent.some(x=>x.type==="update"),"provisional seed sent");
  const data=sockets[0].sent.find(x=>x.type==="update").data;
  sockets[0].error();await wait(()=>sockets.length===2,"retry");
  sockets[1].open();sockets[1].frame({type:"hello",version:2});sockets[1].frame({type:"update",seq:1,data});sockets[1].frame({type:"ready",seq:1});
  await wait(()=>s.editable&&sockets[1].sent.some(x=>x.type==="update"),"own committed seed replayed");
  sockets[1].frame({type:"ack",id:sockets[1].sent.find(x=>x.type==="update").id,seq:2});
  await wait(()=>s.confirmed,"replayed bootstrap confirmed");
  assert.equal(s.doc.get("root",Y.XmlText).toString(),"seed");assert.equal(s.failure,"");
});
