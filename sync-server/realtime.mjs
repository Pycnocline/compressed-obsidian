import {WebSocketServer} from "ws";
import {mkdir,readFile,open,rename,stat,unlink} from "node:fs/promises";
import {join} from "node:path";
import {randomUUID,createHmac} from "node:crypto";
import {COLLAB_PROTOCOL_VERSION,SERVER_PROTOCOL,SERVER_VERSION,WATCH_PROTOCOL_VERSION} from "./version.mjs";
const MIB=1024*1024;
const LEGACY_CIPHER_LENGTH=Math.ceil((8*MIB+28)/3)*4;
const MAX_CIPHER_LENGTH=Math.ceil((32*MIB+28)/3)*4;
const MAX_FRAME=MAX_CIPHER_LENGTH+1024,MAX_LOG=96*MIB,MAX_CLIENTS=32;
const COMPACT_LOG_GROWTH=16*MIB;
export {COLLAB_PROTOCOL_VERSION};
const REQUIRES_LARGE_UPDATES="Update the collaboration plugin to open this large collaboration room.";
const token=/^[a-f0-9]{64}$/;
const validCipher=(v,max=MAX_CIPHER_LENGTH)=>typeof v==="string"&&v.length>=40&&v.length<=max&&/^[A-Za-z0-9+/]+={0,2}$/.test(v);
const send=(ws,value)=>{if(ws.readyState!==1)return;if(ws.bufferedAmount>MAX_LOG){ws.close(1013,"Backpressure");return;}ws.send(JSON.stringify(value));};
const safeId=v=>typeof v==="string"&&/^[a-f0-9-]{36}$/.test(v);
// coturn's REST credential scheme: temporary HMAC credentials, issued only
// after the signaling account is authenticated. Never send the shared secret.
export function turnIssuer(config){
  if(!config)return ()=>[];
  const {urls,secret,ttl=86400}=config;
  if(!Array.isArray(urls)||urls.length<1||urls.length>8||urls.some(u=>typeof u!=="string"||u.length>256||!/^turns?:[a-zA-Z0-9.:[\]_-]+(?:\?transport=(?:udp|tcp))?$/.test(u))||
     typeof secret!=="string"||secret.length<16||!Number.isSafeInteger(ttl)||ttl<300||ttl>604800)throw Error("Invalid TURN REST configuration");
  return (peer,now=Date.now())=>{
    const username=String(Math.floor(now/1000)+ttl)+":"+peer;
    return [{urls:[...urls],username,credential:createHmac("sha1",secret).update(username).digest("base64")}];
  };
}
export function attachRealtime(server,{root,authenticate,turn,active=()=>true}){
  const issueTurn=turnIssuer(turn);
  const wss=new WebSocketServer({noServer:true,maxPayload:MAX_FRAME,perMessageDeflate:false,maxFragments:4096});
  const rooms=new Map(),peers=new Map(),identities=new Map(),watchers=new Map(),largeUpdateClients=new WeakSet();
  const headListeners=new Set(),roomListeners=new Set(),roomEmptyListeners=new Set(),roomHintListeners=new Set();
  const notifyHead=(namespace,etag)=>{
    for(const ws of watchers.get(namespace)??[])send(ws,{type:"head-changed",etag});
    for(const fn of headListeners){try{fn(namespace,etag);}catch{}}
  };
  const notifyRoom=(event)=>{for(const fn of roomListeners){try{fn(event);}catch{}}};
  const notifyRoomEmpty=(event)=>{for(const fn of roomEmptyListeners){try{fn(event);}catch{}}};
  const notifyRoomHint=(event)=>{for(const fn of roomHintListeners){try{fn(event);}catch{}}};
  function queue(room,fn){const p=room.queue.catch(()=>{}).then(fn);room.queue=p;return p;}
  function roomFor(namespace,id){
    const key=namespace+"/"+id;
    let room=rooms.get(key);
    if(!room){
      if(rooms.size>=128)throw Error("Too many active rooms");
      const dir=join(root,namespace,".realtime","v3"),file=join(dir,id+".jsonl");
      room={key,namespace,id,dir,file,clients:new Set(),owner:null,seq:0,bytes:0,checkpointBytes:0,large:false,queue:Promise.resolve(),loaded:false,awareness:new Map(),virtualAwareness:new Map()};
      rooms.set(key,room);
    }
    return room;
  }
  function maybeEvict(room){if(!room.clients.size&&!room.virtualAwareness.size&&rooms.get(room.key)===room)rooms.delete(room.key);}
  async function load(room){
    if(room.loaded)return;
    await mkdir(room.dir,{recursive:true,mode:0o700});
    try{
      const info=await stat(room.file);if(info.size>MAX_LOG)throw Error("Room log too large");
      const raw=await readFile(room.file,"utf8");room.bytes=info.size;
      let seq=0,checkpointBytes=0,large=false;
      for(const line of raw.trimEnd().split("\n").filter(Boolean)){
        const frame=JSON.parse(line);
        if(!Number.isSafeInteger(frame.seq)||frame.seq<=seq||!validCipher(frame.data))throw Error("Corrupt collaboration history");
        if(!seq)checkpointBytes=Buffer.byteLength(line)+1;
        seq=frame.seq;
        large||=frame.data.length>LEGACY_CIPHER_LENGTH;
      }
      room.seq=seq;room.checkpointBytes=checkpointBytes;room.large=large;
    }catch(e){if(e.code!=="ENOENT")throw e;}
    room.loaded=true;
  }
  async function replay(room,ws){
    if(!room.seq)return;
    const raw=await readFile(room.file,"utf8");
    for(const line of raw.trim().split("\n")){
      if(ws.readyState!==1)return;
      const frame=JSON.parse(line);
      // Send sequentially so a late join cannot buffer an unbounded replay.
      await new Promise((resolve,reject)=>ws.send(JSON.stringify({type:"update",...frame}),e=>e?reject(e):resolve()));
    }
  }
  function promote(room){
    if(room.seq||room.owner)return;
    const next=[...room.clients].find(c=>c.readyState===1);
    if(next){room.owner=next;send(next,{type:"bootstrap"});}
  }
  const broadcast=(room,value,except)=>{for(const c of room.clients)if(c!==except)send(c,value);};
  server.on("upgrade",(req,socket,head)=>{
    const match=/^\/vault\/([a-zA-Z0-9_-]{1,80})\/realtime$/.exec(req.url??"");
    if(!match||!active(match[1])){socket.destroy();return;}
    if(wss.clients.size>=256){socket.destroy();return;}
    wss.handleUpgrade(req,socket,head,ws=>wss.emit("connection",ws,match[1]));
  });
  wss.on("connection",(ws,namespace)=>{
    let context,room,peerRoom,peerKey,authenticated=false,closed=false,chain=Promise.resolve(),pending=0;
    const id=randomUUID();
    const authTimer=setTimeout(()=>ws.close(1008,"Authentication required"),8000);
    let alive=true;ws.on("pong",()=>{alive=true;});
    const timer=setInterval(()=>{if(!alive){ws.terminate();return;}alive=false;ws.ping();},25000);
    const close=()=>{
      if(closed)return;closed=true;identities.delete(ws);clearTimeout(authTimer);clearInterval(timer);
      if(room)void queue(room,async()=>{
        room.clients.delete(ws);room.awareness.delete(ws);broadcast(room,{type:"left",peer:id});
        if(room.owner===ws)room.owner=null;
        promote(room);
        if(!room.clients.size){
          if(room.seq>0)notifyRoomEmpty({namespace:room.namespace,roomId:room.id,seq:room.seq});
          maybeEvict(room);
        }
      });
      if(context==="watch"){const set=watchers.get(namespace);set?.delete(ws);if(!set?.size)watchers.delete(namespace);}
      if(peerRoom){
        peerRoom.clients.delete(id);
        if(peerRoom.host===id)peerRoom.host=null;
        peerRoom.hosts.delete(id);peerRoom.devices.delete(id);
        for(const c of peerRoom.clients.values())send(c,{type:"peer-left",peer:id});
        if(!peerRoom.clients.size)peers.delete(peerKey);
      }
    };
    ws.on("close",close);ws.on("error",()=>ws.terminate());
    ws.on("message",(raw,binary)=>{
      if(binary||closed||++pending>64){ws.close(1008,"Invalid frame");return;}
      chain=chain.then(async()=>{
        if(closed||!active(namespace))return;
        if(raw.length>LEGACY_CIPHER_LENGTH+1024&&!largeUpdateClients.has(ws))throw Error("Invalid frame");
        const msg=JSON.parse(raw.toString());
        if(!authenticated){
          if(msg.type!=="auth"||typeof msg.username!=="string"||msg.username.length>128||typeof msg.password!=="string"||msg.password.length>4096||!await authenticate(namespace,msg.username,msg.password))throw Error("Unauthorized");
          if(closed||ws.readyState!==1||!active(namespace))return;
          authenticated=true;identities.set(ws,{namespace,username:msg.username});clearTimeout(authTimer);
          if(msg.mode==="watch"&&msg.version===2){
            context="watch";let set=watchers.get(namespace);
            if(!set){set=new Set();watchers.set(namespace,set);}
            if(set.size>=MAX_CLIENTS)throw Error("Too many version watchers");
            set.add(ws);send(ws,{type:"watch-ready",version:2});return;
          }
          if(msg.mode==="probe"){
            send(ws,{
              type:"probe-ok",
              version:COLLAB_PROTOCOL_VERSION,
              minVersion:COLLAB_PROTOCOL_VERSION,
              serverVersion:SERVER_VERSION,
              serverProtocol:SERVER_PROTOCOL,
              watchVersion:WATCH_PROTOCOL_VERSION,
            });
            return;
          }
          if(msg.mode==="collab"&&token.test(msg.room)){
            if(msg.version!==COLLAB_PROTOCOL_VERSION){
              throw Object.assign(Error("Upgrade the collaboration plugin to protocol 3"),{
                code:"COLLAB_PROTOCOL_MISMATCH",
                serverCollabProtocol:COLLAB_PROTOCOL_VERSION,
                minCollabProtocol:COLLAB_PROTOCOL_VERSION,
                serverVersion:SERVER_VERSION,
              });
            }
            room=roomFor(namespace,msg.room);context="collab";
            const hintPath=typeof msg.hintPath==="string"&&msg.hintPath.length>0&&msg.hintPath.length<=4096?msg.hintPath:undefined;
            if(msg.largeUpdates===true)largeUpdateClients.add(ws);
            await queue(room,async()=>{
              if(closed||!active(namespace))return;
              if(room.clients.size>=MAX_CLIENTS)throw Error("Room is full");
              await load(room);if(closed)return;
              if(room.large&&!largeUpdateClients.has(ws))throw Error(REQUIRES_LARGE_UPDATES);
              room.clients.add(ws);
              if(hintPath)notifyRoomHint({namespace,roomId:msg.room,hintPath});
              send(ws,{type:"hello",peer:id,version:COLLAB_PROTOCOL_VERSION,largeUpdates:largeUpdateClients.has(ws)});
              await replay(room,ws);
              if(room.seq){send(ws,{type:"ready",seq:room.seq});for(const a of room.awareness.values())send(ws,a);}
              else if(!room.owner){room.owner=ws;send(ws,{type:"bootstrap"});}
              else send(ws,{type:"waiting"});
            });
            return;
          }
          if(msg.mode==="peer"&&(msg.role==="host"||msg.role==="client")){
            context="peer";
            const replicated=msg.topology==="replicated";
            if(replicated&&!safeId(msg.device))throw Error("Invalid replica device identity");
            peerKey=namespace+"/"+(replicated?"replicated":"single");
            peerRoom=peers.get(peerKey);
            if(!peerRoom){peerRoom={clients:new Map(),host:null,hosts:new Set(),devices:new Map(),replicated};peers.set(peerKey,peerRoom);}
            if(peerRoom.clients.size>=MAX_CLIENTS)throw Error("Peer room is full");
            if(msg.role==="host"&&!replicated&&peerRoom.host)throw Error("A host is already connected");
            if(msg.role==="host"&&replicated&&[...peerRoom.hosts].some(p=>peerRoom.devices.get(p)===msg.device))throw Error("This replica device is already connected");
            peerRoom.clients.set(id,ws);peerRoom.devices.set(id,msg.device);
            if(msg.role==="host"){peerRoom.hosts.add(id);if(!peerRoom.host)peerRoom.host=id;}
            const hosts=[...peerRoom.hosts].map(peer=>({peer,device:peerRoom.devices.get(peer)}));
            send(ws,{type:"peer-hello",peer:id,iceServers:issueTurn(id),host:peerRoom.host,topology:replicated?"replicated":"single",hosts,clients:[...peerRoom.clients.keys()].filter(p=>p!==id)});
            if(msg.role==="host")for(const [p,c] of peerRoom.clients)if(p!==id)send(c,{type:"peer-host",peer:id,device:msg.device});
            return;
          }
          throw Error("Unknown real-time protocol");
        }
        if(context==="watch")throw Error("Version watch is read only");
        if(context==="peer"){
          const target=peerRoom.clients.get(msg.to);
          if(msg.type!=="signal"||!target||msg.to===id||(peerRoom.hosts.has(id)===peerRoom.hosts.has(msg.to))||typeof msg.data!=="string"||msg.data.length>65536)throw Error("Invalid peer signal");
          send(target,{type:"signal",from:id,data:msg.data});return;
        }
        await queue(room,async()=>{
          if(closed||ws.readyState!==1||!active(namespace))return;
          if(!room.clients.has(ws))throw Error("Room not joined");
          if(msg.type==="awareness"){
            if(!room.seq||!validCipher(msg.data,65536)||!Number.isInteger(msg.client)||msg.client<0||msg.client>4294967295)throw Error("Invalid presence update");
            const frame={type:"awareness",peer:id,client:msg.client,data:msg.data};room.awareness.set(ws,frame);broadcast(room,frame,ws);return;
          }
          const cipherLimit=largeUpdateClients.has(ws)?MAX_CIPHER_LENGTH:LEGACY_CIPHER_LENGTH;
          if(msg.type==="compact"){
            if(!room.seq||msg.seq!==room.seq){send(ws,{type:"compact-retry",seq:room.seq});return;}
            if(!validCipher(msg.data,cipherLimit))throw Error("Invalid compacted state");
            const large=msg.data.length>LEGACY_CIPHER_LENGTH;
            if(large&&[...room.clients].some(client=>client.readyState===1&&!largeUpdateClients.has(client))){
              send(ws,{type:"compact-retry",seq:room.seq});return;
            }
            const line=JSON.stringify({seq:room.seq,data:msg.data})+"\n",temp=room.file+"."+randomUUID()+".tmp";
            try{
              const h=await open(temp,"wx",0o600);try{await h.writeFile(line);await h.sync();}finally{await h.close();}
              await rename(temp,room.file);
              room.bytes=room.checkpointBytes=Buffer.byteLength(line);room.large=large;
            }finally{await unlink(temp).catch(()=>{});}
            send(ws,{type:"compacted",seq:room.seq});return;
          }
          if(msg.type!=="update"||!validCipher(msg.data,cipherLimit)||!safeId(msg.id))throw Error("Invalid collaboration update");
          if(!room.seq&&room.owner!==ws)throw Error("Room not initialized");
          const first=!room.seq,seq=room.seq+1,line=JSON.stringify({seq,data:msg.data})+"\n",size=Buffer.byteLength(line);
          if(room.bytes+size>MAX_LOG)throw Error("Room log capacity exceeded");
          const h=await open(room.file,"a",0o600);
          try{await h.writeFile(line);await h.sync();}finally{await h.close();}
          room.seq=seq;room.bytes+=size;
          if(first)room.checkpointBytes=size;
          if(msg.data.length>LEGACY_CIPHER_LENGTH){
            room.large=true;
            for(const client of room.clients)if(!largeUpdateClients.has(client)){
              send(client,{type:"error",message:REQUIRES_LARGE_UPDATES});client.close(1008,"Update required");
            }
          }
          broadcast(room,{type:"update",seq,data:msg.data},ws);
          notifyRoom({namespace,roomId:room.id,seq,source:"client"});
          send(ws,{type:"ack",seq,id:msg.id,compactSoon:room.bytes-room.checkpointBytes>=COMPACT_LOG_GROWTH});
          if(first){room.owner=null;broadcast(room,{type:"ready",seq},null);}
        });
      }).catch(e=>{
        const payload={type:"error",message:String(e.message??e).slice(0,200)};
        if(typeof e?.code==="string")payload.code=e.code;
        if(typeof e?.serverCollabProtocol==="number")payload.serverCollabProtocol=e.serverCollabProtocol;
        if(typeof e?.minCollabProtocol==="number")payload.minCollabProtocol=e.minCollabProtocol;
        if(typeof e?.serverVersion==="string")payload.serverVersion=e.serverVersion;
        send(ws,payload);
        ws.close(1008,"Protocol rejected");
      }).finally(()=>{pending--;});
    });
  });
  function clearVirtualEntry(room,peerId){
    const entry=room.virtualAwareness.get(peerId);
    if(!entry)return false;
    clearTimeout(entry.timer);
    room.virtualAwareness.delete(peerId);
    room.awareness.delete(peerId);
    broadcast(room,{type:"left",peer:peerId});
    maybeEvict(room);
    return true;
  }
  const listActiveRooms=namespace=>{
    const out=[];
    for(const room of rooms.values()){
      if(namespace&&room.namespace!==namespace)continue;
      if(!room.clients.size&&!room.virtualAwareness.size)continue;
      out.push({
        namespace:room.namespace,
        roomId:room.id,
        seq:room.seq,
        humanClients:room.clients.size,
        virtualPeers:room.virtualAwareness.size,
        awareness:[...room.awareness.values()],
      });
    }
    return out;
  };
  const readFramesFromFile=async file=>{
    try{
      const info=await stat(file);
      if(info.size>MAX_LOG)throw Error("Room log too large");
      const raw=await readFile(file,"utf8");
      const frames=[];
      let seq=0;
      for(const line of raw.trimEnd().split("\n").filter(Boolean)){
        const frame=JSON.parse(line);
        if(!Number.isSafeInteger(frame.seq)||frame.seq<=seq||!validCipher(frame.data))throw Error("Corrupt collaboration history");
        seq=frame.seq;
        frames.push({seq,data:frame.data});
      }
      return {exists:true,seq,frames};
    }catch(e){
      if(e.code==="ENOENT")return {exists:false,seq:0,frames:[]};
      throw e;
    }
  };
  const inspectRoom=async(namespace,roomId)=>{
    if(!token.test(roomId))throw Error("Invalid room ID");
    const key=namespace+"/"+roomId;
    const activeRoom=rooms.get(key);
    if(activeRoom){
      return queue(activeRoom,async()=>{
        await load(activeRoom);
        const result=await readFramesFromFile(activeRoom.file);
        const out={...result,active:activeRoom.clients.size>0,humanClients:activeRoom.clients.size,awareness:[...activeRoom.awareness.values()]};
        maybeEvict(activeRoom);
        return out;
      });
    }
    const file=join(root,namespace,".realtime","v3",roomId+".jsonl");
    const result=await readFramesFromFile(file);
    return {...result,active:false,humanClients:0,awareness:[]};
  };
  const publishVirtualUpdate=async(namespace,roomId,encryptedData,{requireActive=false}={})=>{
    if(!token.test(roomId)||!validCipher(encryptedData,MAX_CIPHER_LENGTH))throw Error("Invalid collaboration update");
    if(!active(namespace))throw Error("Vault is not active");
    const key=namespace+"/"+roomId;
    if(requireActive&&(!rooms.has(key)||!rooms.get(key).clients.size))return null;
    const room=roomFor(namespace,roomId);
    return queue(room,async()=>{
      if(!active(namespace)){maybeEvict(room);throw Error("Vault is not active");}
      await load(room);
      if(requireActive&&room.clients.size===0){maybeEvict(room);return null;}
      const first=!room.seq,seq=room.seq+1,line=JSON.stringify({seq,data:encryptedData})+"\n",size=Buffer.byteLength(line);
      if(room.bytes+size>MAX_LOG){maybeEvict(room);throw Error("Room log capacity exceeded");}
      const h=await open(room.file,"a",0o600);
      try{await h.writeFile(line);await h.sync();}finally{await h.close();}
      room.seq=seq;room.bytes+=size;
      if(first)room.checkpointBytes=size;
      if(encryptedData.length>LEGACY_CIPHER_LENGTH){
        room.large=true;
        for(const client of room.clients)if(!largeUpdateClients.has(client)){
          send(client,{type:"error",message:REQUIRES_LARGE_UPDATES});client.close(1008,"Update required");
        }
      }
      broadcast(room,{type:"update",seq,data:encryptedData});
      notifyRoom({namespace,roomId,seq,source:"virtual"});
      if(first){room.owner=null;broadcast(room,{type:"ready",seq},null);}
      const humanClients=room.clients.size;
      maybeEvict(room);
      return {seq,humanClients};
    });
  };
  const setVirtualAwareness=async(namespace,roomId,{peerId,clientId,encryptedData,ttlMs=45000})=>{
    if(!token.test(roomId)||!validCipher(encryptedData,65536)||!Number.isInteger(clientId)||clientId<0||clientId>4294967295||typeof peerId!=="string"||!peerId)throw Error("Invalid presence update");
    if(!active(namespace))return false;
    const key=namespace+"/"+roomId;
    const room=rooms.get(key);
    if(!room)return false;
    return queue(room,async()=>{
      await load(room);
      if(!room.seq||!active(namespace)){maybeEvict(room);return false;}
      const prev=room.virtualAwareness.get(peerId);
      if(prev)clearTimeout(prev.timer);
      const frame={type:"awareness",peer:peerId,client:clientId,data:encryptedData};
      const timer=setTimeout(()=>{void queue(room,async()=>{clearVirtualEntry(room,peerId);});},Math.max(1000,Math.min(ttlMs,300000)));
      timer.unref?.();
      room.virtualAwareness.set(peerId,{frame,timer});
      room.awareness.set(peerId,frame);
      broadcast(room,frame);
      return true;
    });
  };
  const clearVirtualAwareness=async(namespace,roomId,peerId)=>{
    const room=rooms.get(namespace+"/"+roomId);
    if(!room)return false;
    return queue(room,async()=>clearVirtualEntry(room,peerId));
  };
  const onHeadChanged=fn=>{headListeners.add(fn);return ()=>headListeners.delete(fn);};
  const onRoomActivity=fn=>{roomListeners.add(fn);return ()=>roomListeners.delete(fn);};
  const onRoomEmpty=fn=>{roomEmptyListeners.add(fn);return ()=>roomEmptyListeners.delete(fn);};
  const onRoomHint=fn=>{roomHintListeners.add(fn);return ()=>roomHintListeners.delete(fn);};
  const close=()=>{
    for(const room of rooms.values()){
      for(const entry of room.virtualAwareness.values())clearTimeout(entry.timer);
      room.virtualAwareness.clear();
    }
    headListeners.clear();roomListeners.clear();roomEmptyListeners.clear();roomHintListeners.clear();
    for(const ws of wss.clients)ws.terminate();
    wss.close();
  };
  server.on("close",close);
  return {
    close,
    notifyHead,
    listActiveRooms,
    inspectRoom,
    publishVirtualUpdate,
    setVirtualAwareness,
    clearVirtualAwareness,
    onHeadChanged,
    onRoomActivity,
    onRoomEmpty,
    onRoomHint,
    revoke:async(username,namespace,purge=false)=>{
      for(const [ws,identity] of identities)if((!username||identity.username===username)&&(!namespace||identity.namespace===namespace)){
        if(purge)ws.terminate();else ws.close(1008,"Access revoked");
      }
      if(!username){
        for(const room of [...rooms.values()])if(!namespace||room.namespace===namespace){
          for(const peerId of [...room.virtualAwareness.keys()])clearVirtualEntry(room,peerId);
        }
      }
      if(purge)await Promise.all([...rooms.values()].filter(room=>!namespace||room.key.startsWith(namespace+"/")).map(room=>room.queue.catch(()=>{})));
    }
  };
}
