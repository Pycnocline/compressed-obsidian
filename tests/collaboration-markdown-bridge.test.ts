import {test} from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {CollaborationSession,RoomCrypto} from "../src/collaboration-session.ts";
import {MarkdownCollaborationBridge,type MarkdownEditorPort} from "../src/collaboration-markdown-bridge.ts";

const config={url:"http://127.0.0.1:12345/vault/test/",allowHttp:true,username:"fixture",password:"fixture-password",passphrase:"synthetic collaboration test phrase",document:"Test.md",displayName:"Alice"};
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function wait(fn:()=>unknown,label:string,ms=5000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){if(fn())return;await sleep(5);}
  throw Error(label+" timed out");
}

class FakeSocket {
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
}

async function connectSession(source:string,remoteSeed?:string){
  const socket=new FakeSocket();
  const s=new CollaborationSession(config,undefined,()=>socket as unknown as WebSocket,{connect:2000,authenticate:2000,progress:2000,retry:50,maxRetry:100});
  await s.start(source,()=>{});
  await wait(()=>socket.readyState===0,"socket constructed");
  socket.open();
  socket.frame({type:"hello",version:3,largeUpdates:true});
  if(remoteSeed===undefined){
    socket.frame({type:"bootstrap"});
    await wait(()=>socket.sent.some(x=>x.type==="update"),"bootstrap update");
    const u=socket.sent.find(x=>x.type==="update")!;
    socket.frame({type:"ack",id:u.id,seq:1});
    socket.frame({type:"ready",seq:1});
  }else{
    const rc=await RoomCrypto.create(config);
    const peer=new Y.Doc();
    peer.getMap<number>("compressed-meta-v1").set("v",3);
    if(remoteSeed)peer.getText("markdown").insert(0,remoteSeed);
    const {sha256,textBytes}=await import("../src/sync-model.ts");
    peer.getMap<number>("compressed-markdown-projections-v1").set(await sha256(textBytes(source.trimEnd())),1);
    const frame=await rc.seal(Y.encodeStateAsUpdate(peer),"update");
    peer.destroy();
    socket.frame({type:"update",seq:1,data:frame});
    socket.frame({type:"ready",seq:1});
  }
  await wait(()=>s.editable,"session editable");
  return {s,socket};
}

async function sendRemoteEdit(socket:FakeSocket,s:CollaborationSession,seq:number,edit:(yText:Y.Text)=>void){
  const rc=await RoomCrypto.create(config);
  const peer=new Y.Doc();
  try{
    Y.applyUpdate(peer,Y.encodeStateAsUpdate(s.doc));
    const v=Y.encodeStateVector(peer);
    edit(peer.getText("markdown"));
    socket.frame({type:"update",seq,data:await rc.seal(Y.encodeStateAsUpdate(peer,v),"update")});
  }finally{peer.destroy();}
}

function makePort(initial:string,richActive=true){
  const state={
    backing:initial,
    rich:initial,
    richActive,
    canMirror:true,
    fallbacks:[] as string[],
    patchErrors:[] as Array<{md:string;error:unknown}>,
    writes:0,
  };
  const port:MarkdownEditorPort={
    getBackingMarkdown:()=>state.backing,
    writeBackingMarkdown:(prev,next)=>{
      if(state.backing!==prev)return false;
      state.backing=next;
      state.writes++;
      return true;
    },
    isRichActive:()=>state.richActive,
    canMirrorRich:()=>state.canMirror,
    getRichMarkdown:()=>state.richActive?state.rich:undefined,
    patchRichMarkdown:(expected,next)=>{
      if(!state.canMirror||state.rich!==expected)return undefined;
      state.rich=next;
      return next;
    },
    onNeedNativeFallback:md=>{state.fallbacks.push(md);state.richActive=false;},
    onRichPatchError:(md,error)=>{state.patchErrors.push({md,error});},
  };
  const timers:Array<()=>void>=[];
  const scheduleRetry=(fn:()=>void,_ms:number)=>{
    timers.push(fn);
    return ()=>{const i=timers.indexOf(fn);if(i>=0)timers.splice(i,1);};
  };
  return {state,port,scheduleRetry,timers};
}

test("initial rich mount with formatting drift emits zero CRDT updates and preserves original bullet markers",async t=>{
  const original="* item one\n\nline two\n";
  const {s}=await connectSession(original);
  t.after(()=>s.dispose());
  const {port,state}=makePort(original,true);
  const bridge=new MarkdownCollaborationBridge(s,port,original,()=>()=>{});
  t.after(()=>bridge.dispose());
  bridge.attach();
  await wait(()=>s.adopted,"adopted");

  let updates=0;
  s.doc.on("update",()=>{updates++;});
  // MDXEditor normalizes `* item one` -> `- item one` on initial mount.
  bridge.handleRichInit("- item one\n\nline two");
  assert.equal(updates,0);
  assert.equal(s.markdown,original);

  // User edits line 2 inside rich editor; `* item one` must remain untouched!
  const result=bridge.handleRichChange("- item one\n\nline two edited");
  assert.equal(result,"* item one\n\nline two edited\n");
  assert.equal(s.markdown,"* item one\n\nline two edited\n");
  assert.equal(state.backing,"* item one\n\nline two edited\n");
});

test("adoption merges non-overlapping offline edits and aborts cleanly on overlapping edits",async t=>{
  const base="Alpha\n\nBeta\n";
  const remote="Alpha\n\nBeta (remote)\n";
  const {s}=await connectSession(base,remote);
  t.after(()=>s.dispose());
  const {port,state}=makePort("Alpha (local)\n\nBeta\n",true);
  state.rich="Alpha (local)\n\nBeta\n";
  const bridge=new MarkdownCollaborationBridge(s,port,base,()=>()=>{});
  t.after(()=>bridge.dispose());
  bridge.attach();
  await wait(()=>s.adopted,"merged adoption");
  assert.equal(s.hasMergedDraft,true);
  assert.equal(s.markdown,"Alpha (local)\n\nBeta (remote)\n");
  assert.equal(state.backing,"Alpha (local)\n\nBeta (remote)\n");
  assert.equal(state.rich,"Alpha (local)\n\nBeta (remote)\n");

  // Overlapping case aborts session without overwriting local buffer.
  const {s:s2}=await connectSession(base,"Remote rewrite\n\nBeta\n");
  t.after(()=>s2.dispose());
  const p2=makePort("Local rewrite\n\nBeta\n",true);
  const b2=new MarkdownCollaborationBridge(s2,p2.port,base,()=>()=>{});
  t.after(()=>b2.dispose());
  b2.attach();
  await wait(()=>s2.status==="closed"||s2.status==="error","overlap abort");
  assert.equal(s2.suspendOnFailure,true);
  assert.equal(p2.state.backing,"Local rewrite\n\nBeta\n");
});

test("remote edit during IME composition defers rich patching, preserves both edits, and refreshes formatPreserver",async t=>{
  const base="* item one\n\nHello world\n";
  const {s,socket}=await connectSession(base);
  t.after(()=>s.dispose());
  const {port,state,scheduleRetry}=makePort(base,true);
  const bridge=new MarkdownCollaborationBridge(s,port,base,scheduleRetry);
  t.after(()=>bridge.dispose());
  bridge.attach();
  state.rich="- item one\n\nHello world";
  bridge.handleRichInit(state.rich);
  await wait(()=>s.adopted,"adopted");

  // Begin IME composition: rich editor cannot be mirrored right now.
  state.canMirror=false;
  await sendRemoteEdit(socket,s,2,yText=>{
    const idx=yText.toString().indexOf("* item one");
    yText.delete(idx,1);
    yText.insert(idx,"-");
    yText.insert(yText.length,"Gemini line\n");
  });
  await wait(()=>state.backing.includes("Gemini line"),"backing updated immediately");
  assert.equal(state.rich,"- item one\n\nHello world","rich editor untouched during IME");

  // User commits local IME edit on line 2 while remote edit is pending rich sync.
  state.rich="- item one\n\nHello 中文";
  const out=bridge.handleRichChange(state.rich);
  assert.equal(out,"- item one\n\nHello 中文\nGemini line\n");
  assert.equal(s.markdown,"- item one\n\nHello 中文\nGemini line\n");

  // End IME composition and flush deferred rich sync; both edits survive and bullet stays `-`.
  state.canMirror=true;
  bridge.flushDeferredRichSync();
  assert.equal(state.rich,"- item one\n\nHello 中文\nGemini line\n");
});

test("native CodeMirror editing syncs bidirectionally with remote Y.Text edits",async t=>{
  const base="> [!note] Info\n> Math: $$x^2$$\n";
  const {s,socket}=await connectSession(base);
  t.after(()=>s.dispose());
  const {port,state}=makePort(base,false);
  const bridge=new MarkdownCollaborationBridge(s,port,base,()=>()=>{});
  t.after(()=>bridge.dispose());
  bridge.attach();
  await wait(()=>s.adopted,"adopted");

  state.backing="> [!note] Info\n> Math: $$x^2 + 1$$\n";
  bridge.handleNativeChange(state.backing);
  assert.equal(s.markdown,"> [!note] Info\n> Math: $$x^2 + 1$$\n");

  await sendRemoteEdit(socket,s,2,yText=>{
    yText.insert(yText.length,"Remote native line\n");
  });
  await wait(()=>state.backing.includes("Remote native line"),"native backing updated");
  assert.equal(state.backing,"> [!note] Info\n> Math: $$x^2 + 1$$\nRemote native line\n");
});

test("remote edit introducing native-only syntax requests native fallback without dropping session",async t=>{
  const base="Plain paragraph\n";
  const {s,socket}=await connectSession(base);
  t.after(()=>s.dispose());
  const {port,state}=makePort(base,true);
  const bridge=new MarkdownCollaborationBridge(s,port,base,()=>()=>{});
  t.after(()=>bridge.dispose());
  bridge.attach();
  await wait(()=>s.adopted,"adopted");

  await sendRemoteEdit(socket,s,2,yText=>{
    yText.insert(yText.length,"\n> [!warning] Watch out\n");
  });
  await wait(()=>state.fallbacks.length===1,"fallback requested");
  assert.equal(s.editable,true);
  assert.equal(s.adopted,true);
  assert.match(state.backing,/> \[!warning\] Watch out/);
});

test("remote suspicious empty collapse of a >64-char note is blocked before overwriting backing buffer",async t=>{
  const longText="Long important note content that must never be wiped out silently by accident.\n";
  const {s,socket}=await connectSession(longText);
  t.after(()=>s.dispose());
  const {port,state}=makePort(longText,true);
  const bridge=new MarkdownCollaborationBridge(s,port,longText,()=>()=>{});
  t.after(()=>bridge.dispose());
  bridge.attach();
  await wait(()=>s.adopted,"adopted");

  await sendRemoteEdit(socket,s,2,yText=>{
    yText.delete(0,yText.length);
  });
  await wait(()=>s.status==="error"||s.status==="closed","session aborted safely");
  assert.equal(state.backing,longText);
  assert.equal(s.suspendOnFailure,true);
});
