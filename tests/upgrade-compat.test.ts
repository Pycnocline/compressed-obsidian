import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,rm,stat,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {deflateRawSync} from "node:zlib";
import WebSocket from "ws";
import {
  CLIENT_COLLAB_PROTOCOL,
  CLIENT_SERVER_PROTOCOL,
  IncompatibleProtocolError,
  SchemaVersionError,
  classifyCollabRejection,
  compareSemver,
  evaluateServerCompatibility,
  isPermanentVersionError,
  mergeServerCapabilities,
  parseServerCapabilityHeaders,
  parseServerVersionPayload,
} from "../src/protocol-compat.ts";
import {
  SETTINGS_SCHEMA_VERSION,
  parsePausedRecords,
  prepareSettingsMigration,
  serializeSettings,
} from "../src/data-migration.ts";
import {SnapshotRepository,type LocalStorageAdapter} from "../src/sync-storage.ts";
import {WebDavRepository,type HttpRequest,type HttpResponse} from "../src/sync-remote.ts";
import {readManifest,sha256,textBytes,INDEX_KEY} from "../src/sync-model.ts";
import {readIndex} from "../src/workspace-model.ts";
import {readPluginProfile} from "../src/sync-plugin-model.ts";
import {SyncEngine,type Source} from "../src/sync-engine.ts";
import {SyncCollaborationManager,type CollaborationHost} from "../src/sync-collaboration.ts";
import type {CollaborationSession} from "../src/collaboration-session.ts";
import {readSyncConfig} from "../src/sync-model.ts";
import {createSyncServer} from "../sync-server/server.mjs";
import {applyUpdateFromZip,extractProtocolsFromText} from "../sync-server/update.mjs";

const CRC_TABLE=(()=>{
  const table=new Uint32Array(256);
  for(let i=0;i<256;i++){
    let c=i;
    for(let j=0;j<8;j++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
    table[i]=c>>>0;
  }
  return table;
})();

function crc32(bytes:Buffer){
  let c=0xffffffff;
  for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i]!)&0xff]!^(c>>>8);
  return (c^0xffffffff)>>>0;
}

function buildZip(entries:Array<{name:string;content:string|Buffer;deflate?:boolean}>){
  const locals:Buffer[]=[];
  const centrals:Buffer[]=[];
  let offset=0;
  for(const entry of entries){
    const nameBuf=Buffer.from(entry.name,"utf8");
    const raw=Buffer.isBuffer(entry.content)?entry.content:Buffer.from(entry.content,"utf8");
    const compressed=entry.deflate?deflateRawSync(raw):raw;
    const method=entry.deflate?8:0;
    const crc=crc32(raw);

    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(0,6);
    local.writeUInt16LE(method,8);
    local.writeUInt32LE(crc,14);
    local.writeUInt32LE(compressed.length,18);
    local.writeUInt32LE(raw.length,22);
    local.writeUInt16LE(nameBuf.length,26);
    locals.push(local,nameBuf,compressed);

    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0,8);
    central.writeUInt16LE(method,10);
    central.writeUInt32LE(crc,16);
    central.writeUInt32LE(compressed.length,20);
    central.writeUInt32LE(raw.length,24);
    central.writeUInt16LE(nameBuf.length,28);
    central.writeUInt32LE(offset,42);
    centrals.push(central,nameBuf);

    offset+=local.length+nameBuf.length+compressed.length;
  }
  const cd=Buffer.concat(centrals);
  const eocd=Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50,0);
  eocd.writeUInt16LE(entries.length,8);
  eocd.writeUInt16LE(entries.length,10);
  eocd.writeUInt32LE(cd.length,12);
  eocd.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,cd,eocd]);
}

function memoryLocalAdapter():LocalStorageAdapter&{files:Map<string,ArrayBuffer>}{
  const files=new Map<string,ArrayBuffer>();
  const folders=new Set<string>();
  return {
    files,
    exists:async p=>files.has(p)||folders.has(p),
    stat:async p=>{
      if(folders.has(p))return {type:"folder",size:0,mtime:1};
      const buf=files.get(p);
      return buf?{type:"file",size:buf.byteLength,mtime:1}:null;
    },
    list:async p=>{
      const prefix=p.endsWith("/")?p:p+"/";
      const outFiles:string[]=[],outFolders=new Set<string>();
      for(const k of files.keys()){
        if(!k.startsWith(prefix))continue;
        const rest=k.slice(prefix.length);
        const slash=rest.indexOf("/");
        if(slash<0)outFiles.push(k);
        else outFolders.add(prefix+rest.slice(0,slash));
      }
      for(const d of folders){
        if(!d.startsWith(prefix))continue;
        const rest=d.slice(prefix.length);
        if(rest&&!rest.includes("/"))outFolders.add(d);
      }
      return {files:outFiles,folders:[...outFolders]};
    },
    mkdir:async p=>{folders.add(p);},
    read:async p=>{
      const buf=files.get(p);
      if(!buf)throw Error("ENOENT "+p);
      return new TextDecoder().decode(buf);
    },
    readBinary:async p=>{
      const buf=files.get(p);
      if(!buf)throw Error("ENOENT "+p);
      return buf.slice(0);
    },
    write:async(p,data)=>{files.set(p,textBytes(data));},
    writeBinary:async(p,data)=>{files.set(p,data.slice(0));},
    rename:async(from,to)=>{
      const buf=files.get(from);
      if(!buf)throw Error("ENOENT "+from);
      files.delete(from);
      files.set(to,buf);
    },
    remove:async p=>{files.delete(p);},
  };
}

function memoryTransport(){
  const store=new Map<string,{body:ArrayBuffer;etag:string}>();
  let seq=0;
  return {
    store,
    transport:async(req:HttpRequest):Promise<HttpResponse>=>{
      const url=new URL(req.url);
      const name=url.pathname.split("/").pop()??"";
      const method=req.method.toUpperCase();
      if(method==="HEAD"){
        const cur=store.get(name);
        if(!cur)return {status:404,headers:{},arrayBuffer:new ArrayBuffer(0)};
        return {status:200,headers:{etag:cur.etag,"content-length":String(cur.body.byteLength)},arrayBuffer:new ArrayBuffer(0)};
      }
      if(method==="GET"){
        const cur=store.get(name);
        if(!cur)return {status:404,headers:{},arrayBuffer:new ArrayBuffer(0)};
        return {status:200,headers:{etag:cur.etag,"content-length":String(cur.body.byteLength)},arrayBuffer:cur.body.slice(0)};
      }
      if(method==="PUT"){
        const cur=store.get(name);
        if(req.headers["If-None-Match"]==="*"&&cur)return {status:412,headers:{},arrayBuffer:new ArrayBuffer(0)};
        if(req.headers["If-Match"]&&cur?.etag!==req.headers["If-Match"])return {status:412,headers:{},arrayBuffer:new ArrayBuffer(0)};
        const etag=`"etag-${++seq}"`;
        store.set(name,{body:(req.body??new ArrayBuffer(0)).slice(0),etag});
        return {status:cur?204:201,headers:{etag},arrayBuffer:new ArrayBuffer(0)};
      }
      if(method==="DELETE"){
        store.delete(name);
        return {status:204,headers:{},arrayBuffer:new ArrayBuffer(0)};
      }
      return {status:405,headers:{},arrayBuffer:new ArrayBuffer(0)};
    },
  };
}

test("protocol-compat parses headers/payloads, drops stale fields across versions, and classifies skew",()=>{
  assert.equal(parseServerCapabilityHeaders({"content-type":"application/json"}),undefined);
  const h=parseServerCapabilityHeaders({
    "X-CW-Server-Version":"0.16.27",
    "X-CW-Server-Protocol":"1",
    "X-CW-Collab-Protocol":"3",
    "X-CW-Min-Collab-Protocol":"3",
  },1000);
  assert.deepEqual(h,{
    version:"0.16.27",
    serverProtocol:1,
    collabProtocol:3,
    minCollabProtocol:3,
    checkedAt:1000,
    source:"http-header",
  });

  const mergedSame=mergeServerCapabilities(
    {version:"0.16.27",serverProtocol:1,collabProtocol:3,checkedAt:1,source:"http-header"},
    {version:"0.16.27",watchProtocol:2,storageSchema:1,checkedAt:2,source:"version-api"},
  );
  assert.equal(mergedSame.collabProtocol,3);
  assert.equal(mergedSame.watchProtocol,2);

  // When server version changes, stale protocol fields from the old version are dropped.
  const mergedNew=mergeServerCapabilities(mergedSame,{version:"0.17.0",serverProtocol:1,checkedAt:3,source:"http-header"});
  assert.equal(mergedNew.version,"0.17.0");
  assert.equal(mergedNew.serverProtocol,1);
  assert.equal(mergedNew.collabProtocol,undefined);
  assert.equal(mergedNew.watchProtocol,undefined);

  const payload=parseServerVersionPayload({version:"0.16.26",protocol:1,collabProtocol:2,minCollabProtocol:2,watchProtocol:2,storageSchema:1},50);
  assert.deepEqual(evaluateServerCompatibility("0.16.27",payload),{
    fileSync:"compatible",
    collaboration:"upgrade-server",
    versionSkew:"server-older",
    fileSyncBlocked:false,
    collabBlocked:true,
  });

  assert.deepEqual(evaluateServerCompatibility("0.16.27",{
    version:"1.0.0",
    serverProtocol:2,
    collabProtocol:4,
    minCollabProtocol:4,
    checkedAt:1,
    source:"http-header",
  }),{
    fileSync:"upgrade-plugin",
    collaboration:"upgrade-plugin",
    versionSkew:"server-newer",
    fileSyncBlocked:true,
    collabBlocked:true,
  });

  assert.equal(compareSemver("0.16.27","0.16.27-rc.1"),1);
  assert.deepEqual(classifyCollabRejection("Unknown real-time protocol",1008),{direction:"upgrade-server",serverCollabProtocol:2});
  assert.deepEqual(classifyCollabRejection("Upgrade the collaboration plugin to protocol 2",1008),{direction:"upgrade-server",serverCollabProtocol:2});
  assert.deepEqual(classifyCollabRejection("Upgrade the collaboration plugin to protocol 4",1008),{direction:"upgrade-plugin",serverCollabProtocol:4});
  assert.deepEqual(classifyCollabRejection("Rejected",1008,3,"COLLAB_PROTOCOL_MISMATCH"),{direction:"upgrade-server"});
  assert.equal(classifyCollabRejection("Unauthorized",1008),undefined);
  assert.equal(classifyCollabRejection("Room is full",1008),undefined);
  assert.equal(classifyCollabRejection("Access revoked",1008),undefined);
  assert.equal(classifyCollabRejection("Invalid frame",1008),undefined);
  assert.equal(isPermanentVersionError(new SchemaVersionError("x",2,1)),true);
  assert.equal(isPermanentVersionError(new IncompatibleProtocolError("upgrade-server","collaboration")),true);
  assert.equal(isPermanentVersionError(Error("network timeout")),false);
});

test("data-migration upgrades legacy settings, preserves future unknown fields, and guards paused.json",()=>{
  const fresh=prepareSettingsMigration(null,"0.16.27");
  assert.equal(fresh.migrated,false);
  assert.equal(fresh.fromVersion,SETTINGS_SCHEMA_VERSION);

  const v1=prepareSettingsMigration({
    workspaceTwoColumnWidth:640,
    futureFlag:"keep-me",
    ["__proto__"]:{bad:true},
  },"0.16.27");
  assert.equal(v1.migrated,true);
  assert.equal(v1.fromVersion,1);
  assert.equal(v1.toVersion,SETTINGS_SCHEMA_VERSION);
  assert.deepEqual(v1.meta.preservedUnknown,{futureFlag:"keep-me"});
  const savedV2=serializeSettings({workspaceTwoColumnWidth:640},v1.meta);
  assert.equal(savedV2.settingsVersion,SETTINGS_SCHEMA_VERSION);
  assert.equal(savedV2.lastPluginVersion,"0.16.27");
  assert.equal(savedV2.futureFlag,"keep-me");

  const future=prepareSettingsMigration({
    settingsVersion:99,
    lastPluginVersion:"9.0.0",
    futureExperimental:{keep:true},
    workspaceTwoColumnWidth:600,
  },"0.16.27");
  assert.equal(future.migrated,false);
  assert.equal(future.futureVersion,99);
  const savedFuture=serializeSettings({workspaceTwoColumnWidth:610},future.meta);
  assert.equal(savedFuture.settingsVersion,99);
  assert.equal(savedFuture.lastPluginVersion,"9.0.0");
  assert.deepEqual(savedFuture.futureExperimental,{keep:true});
  assert.equal(savedFuture.workspaceTwoColumnWidth,610);

  assert.deepEqual(parsePausedRecords([["Note.md","Note.md"]]),[["Note.md","Note.md"]]);
  assert.deepEqual(parsePausedRecords({version:1,entries:[["Note.md","Note.md"]]}),[["Note.md","Note.md"]]);
  assert.throws(()=>parsePausedRecords({version:2,entries:[]}),SchemaVersionError);
});

test("future schema hard-stops refuse checkpoint fallback, manifests, indices, profiles, and sync overwrites",async()=>{
  const adapter=memoryLocalAdapter();
  const repo=new SnapshotRepository(adapter,".obsidian/plugins/compressed-obsidian/sync-store");
  // Corrupt slot a + valid slot b still falls back cleanly.
  await adapter.write(repo.root+"/checkpoint-a.json","{truncated");
  await adapter.write(repo.root+"/checkpoint-b.json",JSON.stringify({version:1,generation:2,cache:[],baselines:[],lastBackup:0,lastSync:0}));
  assert.equal((await repo.load()).generation,2);

  // Future schema slot a + valid slot b MUST throw SchemaVersionError instead of falling back!
  await adapter.write(repo.root+"/checkpoint-a.json",JSON.stringify({version:2,generation:3,cache:[],baselines:[],lastBackup:0,lastSync:0}));
  await assert.rejects(()=>repo.load(),SchemaVersionError);

  assert.throws(()=>readManifest(JSON.stringify({version:2,entries:[]})),SchemaVersionError);
  assert.throws(()=>readIndex(JSON.stringify({version:2,resources:[],collections:[],scopes:[]})),SchemaVersionError);
  assert.throws(()=>readPluginProfile(JSON.stringify({version:2,id:"demo",pluginVersion:"1.0.0",enabled:true}),"demo"),SchemaVersionError);

  const mt=memoryTransport();
  mt.store.set("head.json",{body:textBytes(JSON.stringify({version:2,salt:"0".repeat(32),data:"abc"})),etag:'"v2"'});
  mt.store.set("gc",{body:textBytes(JSON.stringify({version:2,graceMs:1000})),etag:'"gc2"'});
  mt.store.set("h-"+("a".repeat(64)),{body:textBytes(JSON.stringify({version:2,salt:"0".repeat(32),data:"abc"})),etag:'"h2"'});
  const dav=new WebDavRepository("https://sync.example/vault/demo/",false,"alice",{password:"pw",passphrase:"strong-passphrase-123"},mt.transport);
  await assert.rejects(()=>dav.head(),SchemaVersionError);
  await assert.rejects(()=>dav.checkGc(),SchemaVersionError);

  // SyncEngine must throw SchemaVersionError instead of returning a conflict on remote index v2.
  const local=memoryLocalAdapter();
  const remoteStore=memoryTransport();
  const remoteDav=new WebDavRepository("https://sync.example/vault/demo/",false,"alice",{password:"pw",passphrase:"strong-passphrase-123"},remoteStore.transport);
  const futureIdxBytes=textBytes(JSON.stringify({version:2,resources:[],collections:[],scopes:[]}));
  const futureIdxEntry={path:INDEX_KEY,hash:await sha256(futureIdxBytes),size:futureIdxBytes.byteLength};
  const emptyHead=await remoteDav.head();
  await remoteDav.putBlob(futureIdxEntry,futureIdxBytes,emptyHead.salt);
  await remoteDav.commit(emptyHead,[futureIdxEntry]);

  const localBytes=new Map<string,ArrayBuffer>();
  const source:Source={
    list:async()=>[...localBytes].map(([path,buf])=>({path,mtime:1,size:buf.byteLength})),
    read:async path=>{const buf=localBytes.get(path)!;return {bytes:buf,mtime:1,size:buf.byteLength};},
    apply:async()=>false,
    flush:async()=>{},
  };
  const engine=new SyncEngine(source,new SnapshotRepository(local,"store"));
  await assert.rejects(()=>engine.sync(remoteDav,{config:false,plugins:false}),SchemaVersionError);
});

test("SyncCollaborationManager handles v2 skew without retry loops and migrates legacy v2 caches idempotently",async()=>{
  const files=new Map<string,string>();
  const dirs=new Set<string>();
  const config=readSyncConfig({
    url:"http://127.0.0.1:12345/vault/demo/",
    allowHttp:true,
    username:"alice",
    syncBackend:"selfhost",
    collaborationMode:"sync",
  });
  const legacyHash="a".repeat(64);
  const collabDir=".obsidian/plugins/compressed-obsidian/collaboration";
  dirs.add(collabDir);
  files.set(collabDir+"/"+legacyHash+".state","legacy-v2-xml-cache");
  files.set(collabDir+"/paused.json",JSON.stringify([["Old.md","Old.md"]]));

  let sessionCount=0;
  const reported:unknown[]=[];
  const capEvents:Array<Record<string,unknown>>=[];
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
    getCredentials:async()=>({password:"pw",passphrase:"synthetic-passphrase-123"}),
    resolveProbeCredentials:async()=>({url:config.url,allowHttp:true,username:"alice",password:"pw",passphrase:"synthetic-passphrase-123"}),
    onServerCapabilities:caps=>{capEvents.push(caps as Record<string,unknown>);},
    adapter:{
      exists:async p=>files.has(p)||dirs.has(p),
      mkdir:async p=>{dirs.add(p);},
      read:async p=>{const v=files.get(p);if(v===undefined)throw Error("ENOENT "+p);return v;},
      write:async(p,data)=>{files.set(p,data);},
      list:async p=>{
        const prefix=p+"/";
        return {
          files:[...files.keys()].filter(k=>k.startsWith(prefix)&&!k.slice(prefix.length).includes("/")),
          folders:[...dirs].filter(d=>d.startsWith(prefix)&&d!==p&&!d.slice(prefix.length).includes("/")),
        };
      },
      rename:async(from,to)=>{
        const v=files.get(from);
        if(v===undefined)throw Error("ENOENT "+from);
        files.delete(from);
        files.set(to,v);
      },
    },
    getEditingViews:p=>[{id:"v-"+p,path:p,collaborationReady:true,richActive:false}],
    getActiveNote:()=>({id:"v-Note.md",path:"Note.md",collaborationReady:true,richActive:false}),
    markDirty:()=>{},
    queueChange:()=>{},
    onChange:()=>{},
    onEmit:()=>{},
    reportError:e=>{reported.push(e);},
  };

  let created:CollaborationSession|undefined;
  const manager=new SyncCollaborationManager(host,{
    createSession:cfg=>{
      sessionCount++;
      const fake={
        config:cfg,adopted:false,editable:false,hasMergedDraft:false,draftConnected:false,initialized:false,
        closing:false,sourceMismatch:false,suspendOnFailure:true,protocolIncompatible:"upgrade-server" as const,
        serverCollabProtocol:2,status:"error",phase:"authenticate",error:"Upgrade",failure:"Upgrade",members:[],
        flush:async()=>{},dispose(){this.onDispose?.(false);},
      } as unknown as CollaborationSession;
      created=fake;
      return fake;
    },
  });

  await manager.loadPaused();
  assert.equal(manager.paused.has("Old.md"),true);
  assert.equal(files.has(collabDir+"/"+legacyHash+".state"),false);
  assert.equal(files.get(collabDir+"/legacy-v2/"+legacyHash+".state"),"legacy-v2-xml-cache");
  assert.equal(files.get(collabDir+"/legacy-v2/paused.v2.json"),JSON.stringify([["Old.md","Old.md"]]));
  const marker=JSON.parse(files.get(collabDir+"/v3/migration.json")!);
  assert.equal(marker.archivedV2Caches,1);
  assert.equal(marker.legacyPausedCount,1);

  assert.equal(await manager.joinCollaboration("Note.md",true),true);
  created!.onDispose?.(false);
  assert.equal(sessionCount,1);
  assert.equal(manager.paused.has("Note.md"),false);
  assert.equal(manager.autoJoinFailures.size,0);
  assert.equal(manager.status("Note.md",{mode:"source",collaborationReady:true}).state,"incompatible");
  assert.equal(capEvents.some(e=>e.collabProtocol===2&&e.source==="ws-reject"),true);

  // Subsequent join attempts are blocked without opening a new session.
  assert.equal(await manager.joinCollaboration("Other.md",true),false);
  assert.equal(sessionCount,1);
  assert.equal(reported.length,1);

  // Manual retry clears incompatibility block.
  manager.clearCompatibilityBlock();
  assert.equal(manager.getCompatibilityIssue(),undefined);
  manager.dispose();
});

test("server advertises capability headers, stats v3/v2 rooms, guards future registries/OAuth, and updater protects protocols",async t=>{
  const root=await mkdtemp(join(tmpdir(),"cw-compat-server-"));
  const serverDir=await mkdtemp(join(tmpdir(),"cw-compat-updater-"));
  const admin={username:"admin",password:"admin-pass"};
  const user={username:"alice",password:"alice-pass"};
  const basic=(u:{username:string;password:string})=>"Basic "+Buffer.from(u.username+":"+u.password).toString("base64");
  let server:ReturnType<typeof createSyncServer>|undefined;
  const stop=async()=>{if(!server)return;server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));server=undefined;};
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true});await rm(serverDir,{recursive:true,force:true});});

  server=createSyncServer({root,admin,accounts:[{...user,vaults:["demo"],gc:false}]});
  await new Promise<void>(r=>server!.listen(0,"127.0.0.1",r));
  const addr=server.address();
  assert(addr&&typeof addr!=="string");
  const origin="http://127.0.0.1:"+addr.port;

  // Vault HTTP headers and /v1/version payload.
  const headRes=await fetch(origin+"/vault/demo/head.json",{headers:{Authorization:basic(user)}});
  assert.equal(headRes.status,404);
  assert.equal(headRes.headers.get("x-cw-server-protocol"),String(CLIENT_SERVER_PROTOCOL));
  assert.equal(headRes.headers.get("x-cw-collab-protocol"),String(CLIENT_COLLAB_PROTOCOL));
  assert.equal(headRes.headers.get("x-cw-min-collab-protocol"),String(CLIENT_COLLAB_PROTOCOL));

  const verRes=await fetch(origin+"/v1/version",{headers:{Authorization:basic(user)}});
  assert.equal(verRes.status,200);
  const verBody=await verRes.json() as Record<string,unknown>;
  assert.equal(verBody.collabProtocol,3);
  assert.equal(verBody.minCollabProtocol,3);
  assert.equal(verBody.watchProtocol,2);
  assert.equal(verBody.storageSchema,1);

  // WS probe-ok and structured v2 mismatch rejection.
  const wsUrl=origin.replace("http","ws")+"/vault/demo/realtime";
  const probeFrame=await new Promise<Record<string,unknown>>((resolve,reject)=>{
    const ws=new WebSocket(wsUrl);
    ws.once("error",reject);
    ws.once("open",()=>ws.send(JSON.stringify({type:"auth",mode:"probe",username:user.username,password:user.password})));
    ws.once("message",raw=>{const m=JSON.parse(String(raw));ws.close();resolve(m);});
  });
  assert.equal(probeFrame.type,"probe-ok");
  assert.equal(probeFrame.version,3);
  assert.equal(probeFrame.minVersion,3);
  assert.equal(probeFrame.serverProtocol,1);

  const rejectFrame=await new Promise<Record<string,unknown>>((resolve,reject)=>{
    const ws=new WebSocket(wsUrl);
    ws.once("error",reject);
    ws.once("open",()=>ws.send(JSON.stringify({type:"auth",mode:"collab",version:2,room:"a".repeat(64),username:user.username,password:user.password})));
    ws.once("message",raw=>{const m=JSON.parse(String(raw));ws.close();resolve(m);});
  });
  assert.equal(rejectFrame.message,"Upgrade the collaboration plugin to protocol 3");
  assert.equal(rejectFrame.code,"COLLAB_PROTOCOL_MISMATCH");
  assert.equal(rejectFrame.serverCollabProtocol,3);
  assert.equal(rejectFrame.minCollabProtocol,3);

  // Stats distinguish .realtime/v3/ rooms from legacy .realtime/ v2 logs.
  await mkdir(join(root,"demo",".realtime","v3"),{recursive:true});
  await writeFile(join(root,"demo",".realtime","v3","r1.jsonl"),'{"seq":1,"data":"x"}\n');
  await writeFile(join(root,"demo",".realtime","old.jsonl"),'{"seq":1,"data":"y"}\n');
  const statsRes=await fetch(origin+"/admin/api/vaults/demo/stats",{headers:{Authorization:basic(admin)}});
  assert.equal(statsRes.status,200);
  const metrics=await statsRes.json() as {rooms:number;legacyRooms:number};
  assert.equal(metrics.rooms,1);
  assert.equal(metrics.legacyRooms,1);

  // Future .mcp-oauth.json refuses overwrite!
  const oauthRoot=join(root,"oauth-future");
  await mkdir(oauthRoot,{recursive:true});
  const futureOAuth=JSON.stringify({version:2,clients:[],grants:[]});
  await writeFile(join(oauthRoot,".mcp-oauth.json"),futureOAuth);
  const oauthServer=createSyncServer({root:oauthRoot,admin,accounts:[]});
  await new Promise<void>(r=>oauthServer.listen(0,"127.0.0.1",r));
  try{
    const oauthAddr=oauthServer.address();
    assert(oauthAddr&&typeof oauthAddr!=="string");
    const regRes=await fetch("http://127.0.0.1:"+oauthAddr.port+"/oauth/register",{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({client_name:"Test",redirect_uris:["http://127.0.0.1:9999/cb"]}),
    });
    assert.equal(regRes.status,503);
    assert.match(await regRes.text(),/newer sync-server/);
    assert.equal(await readFile(join(oauthRoot,".mcp-oauth.json"),"utf8"),futureOAuth);
  }finally{
    oauthServer.closeAllConnections();
    await new Promise<void>(r=>oauthServer.close(()=>r()));
  }

  // Future .admin-registry.json fails safely.
  await stop();
  const futureAdminRoot=join(root,"admin-future");
  await mkdir(futureAdminRoot,{recursive:true});
  await writeFile(join(futureAdminRoot,".admin-registry.json"),JSON.stringify({version:2,vaults:[],users:[]}));
  const badServer=createSyncServer({root:futureAdminRoot,admin,accounts:[]});
  await new Promise<void>(r=>badServer.listen(0,"127.0.0.1",r));
  try{
    const badAddr=badServer.address();
    assert(badAddr&&typeof badAddr!=="string");
    const res=await fetch("http://127.0.0.1:"+badAddr.port+"/admin/api/state",{headers:{Authorization:basic(admin)}});
    assert.equal(res.status,500);
  }finally{
    badServer.closeAllConnections();
    await new Promise<void>(r=>badServer.close(()=>r()));
  }

  // Updater protocol guards + state snapshots.
  const stateDir=join(serverDir,"state");
  await mkdir(stateDir,{recursive:true});
  await writeFile(join(stateDir,".admin-registry.json"),'{"version":1,"vaults":[],"users":[]}');
  await writeFile(join(stateDir,".mcp-oauth.json"),'{"version":1,"clients":[],"grants":[]}');
  await writeFile(join(stateDir,".repository-key"),"must-not-copy");
  await writeFile(join(serverDir,"package.json"),JSON.stringify({version:"0.16.26"}));
  await writeFile(join(serverDir,"server.mjs"),"// v2\n");
  await writeFile(join(serverDir,"version.mjs"),"export const SERVER_PROTOCOL=1;\n");
  await writeFile(join(serverDir,"realtime.mjs"),"export const COLLAB_PROTOCOL_VERSION=2;\n");

  const v3Zip=buildZip([
    {name:"sync-server/package.json",content:JSON.stringify({version:"0.16.27"})},
    {name:"sync-server/server.mjs",content:"// v3\n"},
    {name:"sync-server/version.mjs",content:"export const SERVER_PROTOCOL=1;\nexport const COLLAB_PROTOCOL_VERSION=3;\n"},
    {name:"sync-server/realtime.mjs",content:"export {COLLAB_PROTOCOL_VERSION} from './version.mjs';\n"},
  ]);
  const v3Sha=createHash("sha256").update(v3Zip).digest("hex");
  const applied=await applyUpdateFromZip({targetDir:serverDir,zipBuffer:v3Zip,targetVersion:"0.16.27",expectedSha256:v3Sha,stateDir});
  assert.equal(applied.protocolChanges.collabProtocolChanged,true);
  assert.equal(applied.protocolChanges.previousCollabProtocol,2);
  assert.equal(applied.protocolChanges.targetCollabProtocol,3);
  assert.deepEqual(applied.stateSnapshotFiles.sort(),[".admin-registry.json",".mcp-oauth.json"]);
  await assert.rejects(stat(join(serverDir,".update-backups",applied.backupName,"state-snapshot",".repository-key")),{code:"ENOENT"});

  // Downgrade v3 -> v2 rejected without allowProtocolDowngrade.
  const v2Zip=buildZip([
    {name:"sync-server/package.json",content:JSON.stringify({version:"0.16.26"})},
    {name:"sync-server/server.mjs",content:"// v2\n"},
    {name:"sync-server/version.mjs",content:"export const SERVER_PROTOCOL=1;\n"},
    {name:"sync-server/realtime.mjs",content:"export const COLLAB_PROTOCOL_VERSION=2;\n"},
  ]);
  const v2Sha=createHash("sha256").update(v2Zip).digest("hex");
  await assert.rejects(()=>applyUpdateFromZip({targetDir:serverDir,zipBuffer:v2Zip,targetVersion:"0.16.26",expectedSha256:v2Sha,stateDir}),/downgrade/i);
  assert.deepEqual(extractProtocolsFromText(null,null),{serverProtocol:null,collabProtocol:null});
});
