import {test} from "node:test";
import assert from "node:assert/strict";
import {SyncCollaborationManager,type CollaborationHost} from "../src/sync-collaboration.ts";
import {readSyncConfig,type SyncConfig} from "../src/sync-model.ts";
import type {CollaborationSession} from "../src/collaboration-session.ts";

function makeHost(overrides:Partial<CollaborationHost>={},initialConfig:Partial<SyncConfig>={}){
  const files=new Map<string,string>();
  const dirs=new Set<string>();
  let config=readSyncConfig({
    url:"http://127.0.0.1:12345/vault/test/",
    allowHttp:true,
    username:"alice",
    syncBackend:"selfhost",
    collaborationMode:"sync",
    collaborationName:"Alice",
    ...initialConfig,
  });
  let createdSession:CollaborationSession|undefined;
  const host:CollaborationHost={
    configDir:".obsidian",
    getConfig:()=>config,
    isDisposed:()=>false,
    isReady:()=>true,
    isStorageExclusiveRunning:()=>false,
    checkpointLoaded:()=>true,
    initialSyncPending:()=>false,
    syncBaselineUrl:()=>config.url,
    publishedEntry:()=>undefined,
    hasPublishedPath:()=>false,
    inspectEngine:async()=>{},
    protectNote:async()=>{},
    protectRoomProjection:async()=>{},
    getCredentials:async()=>({password:"pw-fixture",passphrase:"synthetic test passphrase 123"}),
    resolveProbeCredentials:async()=>({url:config.collaborationMode==="server"?config.collaborationUrl:config.url,allowHttp:config.allowHttp,username:config.collaborationMode==="server"?config.collaborationUsername:config.username,password:"pw-fixture",passphrase:"synthetic test passphrase 123"}),
    adapter:{
      exists:async p=>files.has(p)||dirs.has(p),
      mkdir:async p=>{dirs.add(p);},
      read:async p=>{const v=files.get(p);if(v===undefined)throw Error("ENOENT "+p);return v;},
      write:async(p,data)=>{files.set(p,data);},
    },
    getEditingViews:()=>[{id:"v1",path:"Note.md",collaborationReady:true,richActive:false}],
    getActiveNote:()=>({id:"v1",path:"Note.md",collaborationReady:true,richActive:false}),
    markDirty:()=>{},
    queueChange:()=>{},
    onChange:()=>{},
    onEmit:()=>{},
    reportError:()=>{},
    ...overrides,
  };
  return {
    host,
    files,
    dirs,
    setConfig:(next:Partial<SyncConfig>)=>{config=readSyncConfig({...config,...next});},
    getCreated:()=>createdSession,
    setCreated:(s:CollaborationSession)=>{createdSession=s;},
  };
}

test("joinCollaboration passes hintPath for selfhost+sync, uses v3 cache path, and supports collaborationReady native views",async()=>{
  const ctx=makeHost();
  let capturedConfig:Record<string,unknown>|undefined;
  let capturedCache:string|undefined;
  const manager=new SyncCollaborationManager(ctx.host,{
    createSession:(cfg,cacheFactory)=>{
      capturedConfig=cfg as unknown as Record<string,unknown>;
      const cache=cacheFactory("roomabc");
      void cache.write("encrypted-v3").then(()=>{capturedCache=[...ctx.files.keys()].find(k=>k.includes("roomabc"));});
      const fake={
        config:cfg,
        adopted:false,
        editable:false,
        hasMergedDraft:false,
        draftConnected:false,
        initialized:false,
        closing:false,
        sourceMismatch:false,
        suspendOnFailure:false,
        status:"connecting",
        phase:"prepare",
        error:"",
        failure:"",
        members:[],
        flush:async()=>{},
        dispose(){this.onDispose?.(true);},
      } as unknown as CollaborationSession;
      ctx.setCreated(fake);
      return fake;
    },
  });
  const joined=await manager.joinCollaboration("Note.md",false);
  assert.equal(joined,true);
  assert.equal(capturedConfig?.hintPath,"Note.md");
  await new Promise(r=>setTimeout(r,20));
  assert.equal(capturedCache,".obsidian/plugins/compressed-obsidian/collaboration/v3/roomabc.state");
  assert.ok(ctx.dirs.has(".obsidian/plugins/compressed-obsidian/collaboration/v3"));
  manager.dispose();
});

test("joinCollaboration omits hintPath in custom server mode",async()=>{
  const ctx=makeHost({},{collaborationMode:"server",collaborationUrl:"http://127.0.0.1:12345/vault/custom/",collaborationUsername:"bob"});
  let capturedConfig:Record<string,unknown>|undefined;
  const manager=new SyncCollaborationManager(ctx.host,{
    createSession:cfg=>{
      capturedConfig=cfg as unknown as Record<string,unknown>;
      return {
        config:cfg,adopted:false,editable:false,hasMergedDraft:false,draftConnected:false,initialized:false,closing:false,
        sourceMismatch:false,suspendOnFailure:false,status:"connecting",phase:"prepare",error:"",failure:"",members:[],
        flush:async()=>{},dispose(){this.onDispose?.(true);},
      } as unknown as CollaborationSession;
    },
  });
  assert.equal(await manager.joinCollaboration("Note.md",false),true);
  assert.equal(capturedConfig?.hintPath,undefined);
  manager.dispose();
});

test("testCollaboration accepts probe-ok v3 and rejects probe-ok v2",async()=>{
  const ctx=makeHost();
  const makeWs=(version:number)=>class FakeWs {
    onopen:(()=>void)|null=null;
    onmessage:((e:{data:string})=>void)|null=null;
    onerror:(()=>void)|null=null;
    onclose:((e:{code:number})=>void)|null=null;
    constructor(_url:string){queueMicrotask(()=>this.onopen?.());}
    send(_raw:string){queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({type:"probe-ok",version})}));}
    close(){}
  };
  const m3=new SyncCollaborationManager(ctx.host,{createSocket:url=>new (makeWs(3))(url) as unknown as WebSocket});
  await m3.testCollaboration(ctx.host.getConfig());
  const m2=new SyncCollaborationManager(ctx.host,{createSocket:url=>new (makeWs(2))(url) as unknown as WebSocket});
  await assert.rejects(()=>m2.testCollaboration(ctx.host.getConfig()),/Unsupported collaboration protocol|protocol/i);
});

test("handleRename disposes session and migrates paused record; onDispose(false) keeps protection when adopted",async()=>{
  const ctx=makeHost();
  let disposed=0;
  const manager=new SyncCollaborationManager(ctx.host,{
    createSession:cfg=>{
      const fake={
        config:cfg,
        adopted:true,
        editable:true,
        hasMergedDraft:false,
        draftConnected:false,
        initialized:true,
        closing:false,
        sourceMismatch:false,
        suspendOnFailure:false,
        status:"online",
        phase:"online",
        error:"",
        failure:"",
        members:[],
        flush:async()=>{},
        dispose(){disposed++;this.onDispose?.(false);},
      } as unknown as CollaborationSession;
      ctx.setCreated(fake);
      return fake;
    },
  });
  await manager.joinCollaboration("Note.md",false);
  // Trigger unconfirmed dispose directly while keeping session recorded in manager.
  ctx.getCreated()!.onDispose?.(false);
  assert.equal(manager.paused.has("Note.md"),true);
  await manager.joinCollaboration("Note.md",false);
  manager.handleRename("Note.md","Renamed.md");
  assert.equal(disposed,1);
  assert.equal(manager.paused.has("Note.md"),false);
  assert.equal(manager.paused.has("Renamed.md"),true);
  manager.dispose();
});

test("toggleCollaboration flushes active adopted session and clears paused record",async()=>{
  const ctx=makeHost();
  let flushed=0;
  const manager=new SyncCollaborationManager(ctx.host,{
    createSession:cfg=>({
      config:cfg,
      adopted:true,
      editable:true,
      hasMergedDraft:false,
      draftConnected:false,
      initialized:true,
      closing:false,
      sourceMismatch:false,
      suspendOnFailure:false,
      status:"online",
      phase:"online",
      error:"",
      failure:"",
      members:[],
      flush:async()=>{flushed++;},
      dispose(){this.onDispose?.(true);},
    } as unknown as CollaborationSession),
  });
  await manager.joinCollaboration("Note.md",false);
  const res=await manager.toggleCollaboration("Note.md");
  assert.equal(res,false);
  assert.equal(flushed,1);
  assert.equal(manager.isCollaborating("Note.md"),false);
  assert.equal(manager.paused.has("Note.md"),false);
  manager.dispose();
});
