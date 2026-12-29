import * as Y from "yjs";
import {Awareness,applyAwarenessUpdate,encodeAwarenessUpdate} from "y-protocols/awareness";
import {randomBytes,randomUUID} from "node:crypto";
import {ConflictError,deriveRoomCrypto,sha256Hex} from "./vault-crypto.mjs";

const TEXT_KEY="markdown";
const META_MAP="compressed-meta-v1";
const PROJECTION_MAP="compressed-markdown-projections-v1";
const COLLAB_SCHEMA_VERSION=3;
const MAX_PROJECTIONS=512;

const isHighSurrogate=code=>code>=0xd800&&code<=0xdbff;
const isLowSurrogate=code=>code>=0xdc00&&code<=0xdfff;

export const normalizeProjection=value=>String(value??"").replace(/\r\n?/g,"\n").trimEnd();
export const projectionHash=value=>sha256Hex(normalizeProjection(value));

function assertValidMarkdownText(value){
  if(typeof value!=="string")throw Object.assign(Error("Markdown content must be a string"),{status:400});
  if(value.includes("\0"))throw Object.assign(Error("Note content contains NUL bytes"),{status:400});
  return value.replace(/\r\n?/g,"\n");
}

function commonPrefixSuffixDiff(previous,next){
  const minLen=Math.min(previous.length,next.length);
  let start=0;
  while(start<minLen&&previous.charCodeAt(start)===next.charCodeAt(start))start++;
  if(
    start>0&&
    isHighSurrogate(previous.charCodeAt(start-1))&&
    ((start<previous.length&&isLowSurrogate(previous.charCodeAt(start)))||
      (start<next.length&&isLowSurrogate(next.charCodeAt(start))))
  ){
    start--;
  }
  let oldEnd=previous.length;
  let newEnd=next.length;
  while(oldEnd>start&&newEnd>start&&previous.charCodeAt(oldEnd-1)===next.charCodeAt(newEnd-1)){
    oldEnd--;
    newEnd--;
  }
  if(
    (oldEnd>0&&oldEnd<previous.length&&isHighSurrogate(previous.charCodeAt(oldEnd-1))&&isLowSurrogate(previous.charCodeAt(oldEnd)))||
    (newEnd>0&&newEnd<next.length&&isHighSurrogate(next.charCodeAt(newEnd-1))&&isLowSurrogate(next.charCodeAt(newEnd)))
  ){
    oldEnd++;
    newEnd++;
  }
  return {index:start,delLen:oldEnd-start,insert:next.slice(start,newEnd)};
}

function knowsPublishedProjection(map,hash){
  if(map.has(hash))return true;
  const item=map._map?.get(hash);
  return !!item?.deleted&&item.parent===map&&item.parentSub===hash;
}

function recordProjectionInDoc(doc,markdown){
  const map=doc.getMap(PROJECTION_MAP);
  const hash=projectionHash(markdown);
  if(!map.has(hash))map.set(hash,Date.now());
  if(map.size>MAX_PROJECTIONS){
    const entries=[...map.entries()].filter(([k])=>k!==hash).sort(([a,x],[b,y])=>x-y||a.localeCompare(b));
    for(const [k] of entries.slice(0,Math.max(0,map.size-MAX_PROJECTIONS)))map.delete(k);
  }
}

export function yDocToMarkdown(doc){
  return doc.getText(TEXT_KEY).toString();
}

export function seedMarkdownDoc(doc,markdown){
  const normalized=assertValidMarkdownText(markdown);
  doc.transact(()=>{
    doc.getMap(META_MAP).set("v",COLLAB_SCHEMA_VERSION);
    const yText=doc.getText(TEXT_KEY);
    if(yText.length>0)yText.delete(0,yText.length);
    if(normalized)yText.insert(0,normalized);
    recordProjectionInDoc(doc,normalized);
  },"seed");
  return doc;
}

export function applyEditToMarkdown(markdown,editOp){
  const src=assertValidMarkdownText(String(markdown??""));
  if(editOp.mode==="update"){
    return assertValidMarkdownText(String(editOp.content??""));
  }
  if(editOp.mode==="replace"){
    const oldText=assertValidMarkdownText(String(editOp.oldText??""));
    const newText=assertValidMarkdownText(String(editOp.newText??""));
    if(!oldText)throw Object.assign(Error("old_text must not be empty"),{status:400});
    let count=0,from=0;
    while(true){
      const idx=src.indexOf(oldText,from);
      if(idx<0)break;
      count++;
      from=idx+oldText.length;
    }
    if(!count)throw Object.assign(Error("old_text not found in note"),{status:400});
    if(!editOp.replaceAll&&count>1){
      throw Object.assign(Error(`Found ${count} matches for old_text. Provide more surrounding context or set replace_all: true.`),{status:400});
    }
    return editOp.replaceAll?src.split(oldText).join(newText):src.replace(oldText,newText);
  }
  if(editOp.mode==="append"){
    const chunk=normalizeProjection(assertValidMarkdownText(String(editOp.content??"")));
    if(!chunk)throw Object.assign(Error("content must not be empty"),{status:400});
    if(editOp.heading){
      const target=String(editOp.heading).replace(/^#+\s*/,"").trim().toLowerCase();
      const lines=src.split("\n");
      let inFence=false,targetLine=-1,targetLevel=0,insertAt=lines.length;
      for(let i=0;i<lines.length;i++){
        if(/^(`{3,}|~{3,})/.test(lines[i]))inFence=!inFence;
        if(inFence)continue;
        const m=/^(#{1,6})\s+(.*)$/.exec(lines[i]);
        if(!m)continue;
        const level=m[1].length;
        const title=m[2].trim().toLowerCase();
        if(targetLine<0&&title===target){targetLine=i;targetLevel=level;continue;}
        if(targetLine>=0&&level<=targetLevel){insertAt=i;break;}
      }
      if(targetLine>=0){
        while(insertAt>targetLine+1&&!lines[insertAt-1].trim())insertAt--;
        const before=lines.slice(0,insertAt).join("\n");
        const after=lines.slice(insertAt).join("\n").replace(/^\n+/,"");
        return before+"\n\n"+chunk+(after?"\n\n"+after:"\n");
      }
      const normalized=src.trimEnd();
      return (normalized?normalized+"\n\n":"")+"## "+String(editOp.heading).replace(/^#+\s*/,"").trim()+"\n\n"+chunk+"\n";
    }
    const normalized=src.trimEnd();
    return (normalized?normalized+"\n\n":"")+chunk+"\n";
  }
  throw Object.assign(Error("Unsupported edit mode"),{status:400});
}

function findMatches(text,needle,replaceAll){
  const matches=[];
  let from=0;
  while(true){
    const idx=text.indexOf(needle,from);
    if(idx<0)break;
    matches.push(idx);
    if(!replaceAll)break;
    from=idx+needle.length;
  }
  return matches;
}

export function applyEditToYDoc(doc,editOp){
  const before=yDocToMarkdown(doc);
  const expectedAfter=applyEditToMarkdown(before,editOp);
  const updates=[];
  const capture=u=>updates.push(u);
  let strategy="text-diff";
  doc.on("update",capture);
  try{
    doc.transact(()=>{
      doc.getMap(META_MAP).set("v",COLLAB_SCHEMA_VERSION);
      const yText=doc.getText(TEXT_KEY);
      if(editOp.mode==="replace"){
        strategy="text-splice";
        const oldText=String(editOp.oldText??"").replace(/\r\n?/g,"\n");
        const newText=String(editOp.newText??"").replace(/\r\n?/g,"\n");
        const positions=findMatches(before,oldText,!!editOp.replaceAll);
        const diff=commonPrefixSuffixDiff(oldText,newText);
        for(let i=positions.length-1;i>=0;i--){
          const pos=positions[i]+diff.index;
          if(diff.delLen>0)yText.delete(pos,diff.delLen);
          if(diff.insert)yText.insert(pos,diff.insert);
        }
      }else if(editOp.mode==="append"){
        strategy="text-append";
        const diff=commonPrefixSuffixDiff(before,expectedAfter);
        if(diff.delLen>0)yText.delete(diff.index,diff.delLen);
        if(diff.insert)yText.insert(diff.index,diff.insert);
      }else{
        strategy="text-diff";
        const diff=commonPrefixSuffixDiff(before,expectedAfter);
        if(diff.delLen>0)yText.delete(diff.index,diff.delLen);
        if(diff.insert)yText.insert(diff.index,diff.insert);
      }
      const actual=yText.toString();
      if(actual!==expectedAfter){
        throw Error("CRDT edit round-trip verification failed");
      }
      recordProjectionInDoc(doc,actual);
    },"mcp-agent");
  }finally{
    doc.off("update",capture);
  }
  return {
    before,
    after:expectedAfter,
    strategy,
    update:updates.length?Y.mergeUpdates(updates):null,
  };
}

let awarenessClock=1;
function encodeAgentAwareness(clientId,{name,color="#4f46e5"}){
  const tempDoc=new Y.Doc();
  tempDoc.clientID=clientId;
  const awareness=new Awareness(tempDoc);
  try{
    awareness.meta.set(clientId,{clock:++awarenessClock,lastUpdated:Date.now()});
    awareness.setLocalState({name:String(name||"AI Agent").slice(0,80),color,focusing:true});
    return encodeAwarenessUpdate(awareness,[clientId]);
  }finally{
    awareness.destroy();
    tempDoc.destroy();
  }
}

function decodeAwarenessFrames(roomCrypto,frames){
  const participants=[];
  const seen=new Set();
  for(const frame of frames||[]){
    try{
      const raw=roomCrypto.open(frame.data,"awareness",65536);
      const doc=new Y.Doc();
      const awareness=new Awareness(doc);
      try{
        applyAwarenessUpdate(awareness,raw,"remote");
        for(const [clientId,state] of awareness.getStates()){
          if(!state||typeof state.name!=="string"||!state.name.trim())continue;
          const key=frame.peer+":"+clientId;
          if(seen.has(key))continue;
          seen.add(key);
          participants.push({
            peer:frame.peer,
            clientId,
            name:state.name.slice(0,80),
            color:typeof state.color==="string"&&/^#[a-f0-9]{6}$/i.test(state.color)?state.color:"#888888",
          });
        }
      }finally{
        awareness.destroy();
        doc.destroy();
      }
    }catch{}
  }
  return participants;
}

function loadDocFromFrames(roomCrypto,frames){
  const doc=new Y.Doc();
  doc.clientID=randomBytes(4).readUInt32BE(0)||1;
  for(const frame of frames){
    const plain=roomCrypto.open(frame.data,"update");
    Y.applyUpdate(doc,plain,"replay");
  }
  return doc;
}

function isV3Doc(doc){
  return doc.getMap(META_MAP).get("v")===COLLAB_SCHEMA_VERSION;
}

export function normalizeNotePath(path){
  if(typeof path!=="string")return "";
  let p=path.trim().replace(/\\/g,"/").replace(/^\/+/,"");
  if(p.startsWith("vault/"))p=p.slice(6);
  return p;
}

export function createCollabBridge({realtime,vaultStore,checkpointDebounceMs=2500}){
  const roomPathCache=new Map();
  const noteQueues=new Map();
  const checkpointTimers=new Map();

  function serializedNote(namespace,notePath,fn){
    const key=namespace+"\0"+notePath;
    const prev=noteQueues.get(key)??Promise.resolve();
    const task=prev.catch(()=>{}).then(fn);
    noteQueues.set(key,task);
    return task.finally(()=>{if(noteQueues.get(key)===task)noteQueues.delete(key);});
  }

  function cacheRoomPath(namespace,roomId,notePath){
    let map=roomPathCache.get(namespace);
    if(!map){map=new Map();roomPathCache.set(namespace,map);}
    map.set(roomId,notePath);
  }

  function roomDocument(head,path){
    const room=head.entries?.find(e=>e.path==="vault/"+path)?.room;
    return room?path+"\n"+room:path;
  }

  async function resolveRoom(namespace,head,notePath){
    const clean=normalizeNotePath(notePath);
    if(!head?.key)throw Object.assign(Error("Vault has no server-side repository key"),{status:409});
    const roomCrypto=await deriveRoomCrypto(head.key,namespace,roomDocument(head,clean));
    cacheRoomPath(namespace,roomCrypto.room,clean);
    return {notePath:clean,roomCrypto};
  }

  async function registerRoomHint(namespace,roomId,hintPath){
    const clean=normalizeNotePath(hintPath);
    if(!clean||clean.split("/").some(s=>s.startsWith(".")))return false;
    const head=await vaultStore.readHead(namespace);
    if(!head.key)return false;
    const rc=await deriveRoomCrypto(head.key,namespace,roomDocument(head,clean));
    if(rc.room!==roomId)return false;
    cacheRoomPath(namespace,roomId,clean);
    return true;
  }

  async function resolvePathForRoom(namespace,roomId){
    const cached=roomPathCache.get(namespace)?.get(roomId);
    if(cached)return cached;
    try{
      const head=await vaultStore.readHead(namespace);
      if(!head.key||!head.exists)return null;
      for(const entry of head.entries){
        if(!entry.path.startsWith("vault/")||!/\.md$/i.test(entry.path))continue;
        const notePath=entry.path.slice(6);
        const rc=await deriveRoomCrypto(head.key,namespace,entry.room?notePath+"\n"+entry.room:notePath);
        cacheRoomPath(namespace,rc.room,notePath);
        if(rc.room===roomId)return notePath;
      }
    }catch{}
    return null;
  }

  function clearCheckpointTimer(namespace,roomId){
    const key=namespace+"/"+roomId;
    const timer=checkpointTimers.get(key);
    if(timer){clearTimeout(timer);checkpointTimers.delete(key);}
  }

  function scheduleCheckpoint(namespace,roomId){
    const key=namespace+"/"+roomId;
    clearCheckpointTimer(namespace,roomId);
    const delay=Math.max(10,checkpointDebounceMs);
    const timer=setTimeout(()=>{
      checkpointTimers.delete(key);
      void checkpointRoom(namespace,roomId).catch(()=>{});
    },delay);
    timer.unref?.();
    checkpointTimers.set(key,timer);
  }

  async function checkpointRoom(namespace,roomId){
    clearCheckpointTimer(namespace,roomId);
    const notePath=await resolvePathForRoom(namespace,roomId);
    if(!notePath)return {checkpointed:false,reason:"unknown-path"};
    return serializedNote(namespace,notePath,async()=>{
      const key="vault/"+notePath;
      for(let attempt=0;attempt<3;attempt++){
        const head=await vaultStore.readHead(namespace);
        const entry=head.entries.find(e=>e.path===key);
        if(!head.exists||!head.key||!entry)return {checkpointed:false,reason:"unpublished"};
        const roomCrypto=await deriveRoomCrypto(head.key,namespace,roomDocument(head,notePath));
        if(roomCrypto.room!==roomId)return {checkpointed:false,reason:"stale-room"};
        const room=await realtime.inspectRoom(namespace,roomId);
        if(!room.seq)return {checkpointed:false,reason:"empty"};
        const doc=loadDocFromFrames(roomCrypto,room.frames);
        let roomMd;
        try{
          if(!isV3Doc(doc))return {checkpointed:false,reason:"unsupported-version"};
          roomMd=yDocToMarkdown(doc);
          if(roomMd.includes("\0"))return {checkpointed:false,reason:"invalid-content"};
          const rawMap=doc.getMap(PROJECTION_MAP);
          const headMarkdown=(await vaultStore.readBlob(namespace,head,entry)).toString("utf8");
          const headHash=projectionHash(headMarkdown);
          if(projectionHash(roomMd)===headHash)return {checkpointed:false,reason:"unchanged"};
          if(!knowsPublishedProjection(rawMap,headHash))return {checkpointed:false,reason:"diverged"};
        }finally{
          doc.destroy();
        }
        const buf=Buffer.from(roomMd,"utf8");
        const hash=sha256Hex(buf);
        const nextEntries=head.entries.map(e=>e.path===key?{...e,hash,size:buf.length}:e);
        try{
          const committed=await vaultStore.commitEntries(namespace,head,nextEntries,new Map([[hash,buf]]));
          return {checkpointed:true,path:notePath,etag:committed.etag,sha256:hash};
        }catch(err){
          if(err instanceof ConflictError&&attempt<2)continue;
          throw err;
        }
      }
      return {checkpointed:false,reason:"conflict"};
    });
  }

  async function readNote(namespace,rawPath){
    const notePath=normalizeNotePath(rawPath);
    const key="vault/"+notePath;
    const head=await vaultStore.readHead(namespace);
    const entry=head.entries.find(e=>e.path===key);
    if(!entry)throw Object.assign(Error("Note not found: "+notePath),{status:404});
    const headMarkdown=(await vaultStore.readBlob(namespace,head,entry)).toString("utf8");
    const wsIndex=await vaultStore.readWorkspaceIndex(namespace,head);
    const meta=wsIndex?.byPath.get(notePath);
    const {roomCrypto}=await resolveRoom(namespace,head,notePath);
    const room=await realtime.inspectRoom(namespace,roomCrypto.room);
    if(room.seq>0){
      const doc=loadDocFromFrames(roomCrypto,room.frames);
      try{
        if(isV3Doc(doc)){
          const projections=doc.getMap(PROJECTION_MAP);
          const headHash=projectionHash(headMarkdown);
          const roomMd=yDocToMarkdown(doc);
          const participants=decodeAwarenessFrames(roomCrypto,room.awareness);
          if(room.active){
            return {
              vault:namespace,
              path:notePath,
              title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
              source:"live-room",
              collaborating:true,
              roomId:roomCrypto.room,
              seq:room.seq,
              participants,
              markdown:roomMd,
              sha256:sha256Hex(roomMd),
            };
          }
          if(knowsPublishedProjection(projections,headHash)&&projectionHash(roomMd)!==headHash){
            return {
              vault:namespace,
              path:notePath,
              title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
              source:"collab-room",
              collaborating:false,
              roomId:roomCrypto.room,
              seq:room.seq,
              participants,
              markdown:roomMd,
              sha256:sha256Hex(roomMd),
            };
          }
        }
      }finally{
        doc.destroy();
      }
    }
    return {
      vault:namespace,
      path:notePath,
      title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
      source:"vault",
      collaborating:false,
      roomId:roomCrypto.room,
      seq:room.seq,
      participants:[],
      markdown:headMarkdown,
      sha256:sha256Hex(headMarkdown),
    };
  }

  async function editNote(namespace,rawPath,editOp,{agentName="AI Agent",peerId="mcp-"+randomUUID(),color="#4f46e5",clientId}={}){
    const notePath=normalizeNotePath(rawPath);
    const key="vault/"+notePath;
    const assignedClient=clientId||(parseInt(sha256Hex(peerId).slice(0,8),16)||1);
    return serializedNote(namespace,notePath,async()=>{
      for(let attempt=0;attempt<3;attempt++){
        const head=await vaultStore.readHead(namespace);
        const entry=head.entries.find(e=>e.path===key);
        if(!entry)throw Object.assign(Error("Note not found: "+notePath),{status:404});
        const headMarkdown=(await vaultStore.readBlob(namespace,head,entry)).toString("utf8");
        const {roomCrypto}=await resolveRoom(namespace,head,notePath);
        const room=await realtime.inspectRoom(namespace,roomCrypto.room);

        if(room.seq>0&&room.active){
          const awBytes=encodeAgentAwareness(assignedClient,{name:agentName,color});
          const encAw=roomCrypto.seal(awBytes,"awareness");
          await realtime.setVirtualAwareness(namespace,roomCrypto.room,{peerId,clientId:assignedClient,encryptedData:encAw,ttlMs:45000});
          const doc=loadDocFromFrames(roomCrypto,room.frames);
          let result;
          try{
            if(!isV3Doc(doc))throw Object.assign(Error("Unsupported collaboration room schema"),{status:409});
            result=applyEditToYDoc(doc,editOp);
          }finally{
            doc.destroy();
          }
          if(result.update){
            const encUpdate=roomCrypto.seal(result.update,"update");
            const pub=await realtime.publishVirtualUpdate(namespace,roomCrypto.room,encUpdate,{requireActive:true});
            if(pub){
              scheduleCheckpoint(namespace,roomCrypto.room);
              const refreshed=await realtime.inspectRoom(namespace,roomCrypto.room);
              return {
                mode:"realtime-collab",
                strategy:result.strategy,
                vault:namespace,
                path:notePath,
                roomId:roomCrypto.room,
                seq:pub.seq,
                participants:decodeAwarenessFrames(roomCrypto,refreshed.awareness),
                markdown:result.after,
                sha256:sha256Hex(result.after),
              };
            }
            continue;
          }
          return {
            mode:"realtime-collab",
            strategy:"no-op",
            vault:namespace,
            path:notePath,
            roomId:roomCrypto.room,
            seq:room.seq,
            participants:decodeAwarenessFrames(roomCrypto,room.awareness),
            markdown:result.after,
            sha256:sha256Hex(result.after),
          };
        }

        let divergedDormant=false;
        if(room.seq>0&&!room.active){
          const doc=loadDocFromFrames(roomCrypto,room.frames);
          let matchesHead=false;
          let result=null;
          try{
            if(isV3Doc(doc)){
              const projections=doc.getMap(PROJECTION_MAP);
              const headHash=projectionHash(headMarkdown);
              matchesHead=knowsPublishedProjection(projections,headHash)||projectionHash(yDocToMarkdown(doc))===headHash;
              if(matchesHead)result=applyEditToYDoc(doc,editOp);
            }
          }finally{
            doc.destroy();
          }
          if(matchesHead&&result){
            const buf=Buffer.from(result.after,"utf8");
            const hash=sha256Hex(buf);
            const nextEntries=head.entries.map(e=>e.path===key?{...e,hash,size:buf.length}:e);
            let committed;
            try{
              committed=await vaultStore.commitEntries(namespace,head,nextEntries,new Map([[hash,buf]]));
            }catch(err){
              if(err instanceof ConflictError&&attempt<2)continue;
              throw err;
            }
            let seq=room.seq;
            if(result.update){
              const encUpdate=roomCrypto.seal(result.update,"update");
              const pub=await realtime.publishVirtualUpdate(namespace,roomCrypto.room,encUpdate);
              if(pub)seq=pub.seq;
            }
            return {
              mode:"collab-and-vault",
              strategy:result.strategy,
              vault:namespace,
              path:notePath,
              roomId:roomCrypto.room,
              seq,
              etag:committed.etag,
              markdown:result.after,
              sha256:hash,
            };
          }
          divergedDormant=true;
        }

        // No room or diverged dormant room: commit straight to encrypted head.json.
        // Rotate entry.room on divergence so the stale room cannot pollute future joins.
        const nextMd=applyEditToMarkdown(headMarkdown,editOp);
        const buf=Buffer.from(nextMd,"utf8");
        const hash=sha256Hex(buf);
        const nextRoom=divergedDormant?randomUUID().replaceAll("-",""):entry.room;
        const nextEntries=head.entries.map(e=>e.path===key?{...e,hash,size:buf.length,...(nextRoom?{room:nextRoom}:{})}:e);
        try{
          const committed=await vaultStore.commitEntries(namespace,head,nextEntries,new Map([[hash,buf]]));
          return {
            mode:"vault",
            strategy:"vault-commit",
            vault:namespace,
            path:notePath,
            etag:committed.etag,
            markdown:nextMd,
            sha256:hash,
          };
        }catch(err){
          if(err instanceof ConflictError&&attempt<2)continue;
          throw err;
        }
      }
      throw new ConflictError("Concurrent edits exceeded retry limit");
    });
  }

  async function setPresence(namespace,rawPath,action,{agentName="AI Agent",peerId="mcp-"+randomUUID(),color="#4f46e5",clientId,ttlMs=45000}={}){
    const notePath=normalizeNotePath(rawPath);
    const head=await vaultStore.readHead(namespace);
    const {roomCrypto}=await resolveRoom(namespace,head,notePath);
    if(action==="leave"){
      const cleared=await realtime.clearVirtualAwareness(namespace,roomCrypto.room,peerId);
      return {left:cleared,roomId:roomCrypto.room,path:notePath};
    }
    const assignedClient=clientId||(parseInt(sha256Hex(peerId).slice(0,8),16)||1);
    const awBytes=encodeAgentAwareness(assignedClient,{name:agentName,color});
    const encAw=roomCrypto.seal(awBytes,"awareness");
    const joined=await realtime.setVirtualAwareness(namespace,roomCrypto.room,{peerId,clientId:assignedClient,encryptedData:encAw,ttlMs});
    const room=await realtime.inspectRoom(namespace,roomCrypto.room);
    return {
      joined,
      active:room.active,
      roomId:roomCrypto.room,
      path:notePath,
      participants:decodeAwarenessFrames(roomCrypto,room.awareness),
    };
  }

  async function listActiveCollaborations(namespace){
    const activeRooms=realtime.listActiveRooms(namespace);
    const out=[];
    for(const r of activeRooms){
      const notePath=await resolvePathForRoom(r.namespace,r.roomId);
      let participants=[];
      let title=notePath?notePath.split("/").pop().replace(/\.md$/i,""):undefined;
      try{
        const head=await vaultStore.readHead(r.namespace);
        if(notePath&&head.key){
          const rc=await deriveRoomCrypto(head.key,r.namespace,roomDocument(head,notePath));
          participants=decodeAwarenessFrames(rc,r.awareness);
          const wsIndex=await vaultStore.readWorkspaceIndex(r.namespace,head);
          const meta=wsIndex?.byPath.get(notePath);
          if(meta?.title)title=meta.title;
        }
      }catch{}
      out.push({
        vault:r.namespace,
        roomId:r.roomId,
        path:notePath,
        title,
        seq:r.seq,
        humanClients:r.humanClients,
        virtualPeers:r.virtualPeers,
        participants,
      });
    }
    return out;
  }

  function close(){
    for(const timer of checkpointTimers.values())clearTimeout(timer);
    checkpointTimers.clear();
  }

  return {
    readNote,
    editNote,
    setPresence,
    listActiveCollaborations,
    resolveRoom,
    registerRoomHint,
    checkpointRoom,
    scheduleCheckpoint,
    close,
  };
}
