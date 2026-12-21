import {randomUUID} from "node:crypto";
import {SERVER_VERSION} from "./version.mjs";
import {ConflictError,INDEX_KEY,NOTE_ROOT,sha256Hex} from "./vault-crypto.mjs";
import {normalizeNotePath} from "./collab-bridge.mjs";

const SUPPORTED_VERSIONS=["2026-07-28","2025-11-25","2025-06-18","2025-03-26"];
const MAX_SESSIONS=128;
const SESSION_IDLE_MS=30*60*1000;
const MAX_REQUEST_BYTES=4*1024*1024;
const SSE_KEEPALIVE_MS=25000;

const WRITE_TOOLS=new Set(["replace_text","append_note","update_note","create_note","collaboration_presence"]);

const TOOLS=[
  {
    name:"list_vaults",
    description:"List remote Obsidian vaults accessible to the current agent.",
    inputSchema:{
      type:"object",
      properties:{},
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"list_notes",
    description:"List Markdown notes in a vault, including virtual titles, folders, and live collaboration status.",
    inputSchema:{
      type:"object",
      properties:{
        vault:{type:"string",description:"Vault ID. Optional when the endpoint or token grants access to only one vault."},
        prefix:{type:"string",description:"Optional path or folder prefix filter."},
        limit:{type:"integer",description:"Maximum number of notes to return (default 100, max 500)."},
      },
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"search",
    description:"Search note titles, paths, and Markdown content across accessible vaults.",
    inputSchema:{
      type:"object",
      properties:{
        query:{type:"string",description:"Search query string."},
        vault:{type:"string",description:"Optional vault ID to narrow the search."},
        limit:{type:"integer",description:"Maximum number of search results (default 20, max 100)."},
      },
      required:["query"],
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"fetch",
    description:"Fetch the full content of a note by its search result ID, obsidian:// URI, or vault-relative path.",
    inputSchema:{
      type:"object",
      properties:{
        id:{type:"string",description:"Note identifier (vault:path, obsidian://vault/path, or path)."},
        vault:{type:"string",description:"Optional vault ID when id is a bare path."},
      },
      required:["id"],
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"read_note",
    description:"Read a note's Markdown content. Automatically reads live unsynced edits when a human user is collaborating in real time.",
    inputSchema:{
      type:"object",
      properties:{
        path:{type:"string",description:"Vault-relative note path (e.g. Notes/Todo.md)."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
      },
      required:["path"],
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"replace_text",
    description:"Replace exact text inside a note. When a human user is collaborating live, applies minimal CRDT edits directly into the real-time Yjs room with agent presence.",
    inputSchema:{
      type:"object",
      properties:{
        path:{type:"string",description:"Vault-relative note path."},
        old_text:{type:"string",description:"Exact text to find and replace."},
        new_text:{type:"string",description:"Replacement text."},
        replace_all:{type:"boolean",description:"Replace all occurrences instead of requiring a unique match."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
        agent_name:{type:"string",description:"Display name shown in real-time collaboration presence (e.g. Gemini)."},
      },
      required:["path","old_text","new_text"],
    },
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },
  {
    name:"append_note",
    description:"Append Markdown content to a note or under a specific heading. Collaborates directly in the live Yjs room when active.",
    inputSchema:{
      type:"object",
      properties:{
        path:{type:"string",description:"Vault-relative note path."},
        content:{type:"string",description:"Markdown content to append."},
        heading:{type:"string",description:"Optional heading title to insert under (e.g. Tasks or ## Tasks)."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
        agent_name:{type:"string",description:"Display name shown in real-time collaboration presence."},
      },
      required:["path","content"],
    },
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },
  {
    name:"update_note",
    description:"Replace the entire Markdown content of an existing note using block-level CRDT diffing when collaborating live.",
    inputSchema:{
      type:"object",
      properties:{
        path:{type:"string",description:"Vault-relative note path."},
        content:{type:"string",description:"Complete replacement Markdown content."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
        agent_name:{type:"string",description:"Display name shown in real-time collaboration presence."},
      },
      required:["path","content"],
    },
    annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"create_note",
    description:"Create a new Markdown note in a vault and notify connected Obsidian devices to pull it immediately.",
    inputSchema:{
      type:"object",
      properties:{
        title:{type:"string",description:"Logical title for the note."},
        content:{type:"string",description:"Initial Markdown content."},
        path:{type:"string",description:"Optional explicit vault-relative file path (e.g. Notes/Idea.md)."},
        folder:{type:"string",description:"Optional folder name or virtual workspace folder title."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
      },
      required:["content"],
    },
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },
  {
    name:"list_collaborations",
    description:"List currently active real-time collaboration rooms and online participants across accessible vaults.",
    inputSchema:{
      type:"object",
      properties:{
        vault:{type:"string",description:"Optional vault ID filter."},
      },
    },
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name:"collaboration_presence",
    description:"Announce agent presence (join or leave) in a note's real-time collaboration room.",
    inputSchema:{
      type:"object",
      properties:{
        path:{type:"string",description:"Vault-relative note path."},
        action:{type:"string",enum:["join","leave"],description:"Whether to join or leave awareness presence."},
        vault:{type:"string",description:"Vault ID. Optional when scoped to a single vault."},
        agent_name:{type:"string",description:"Display name shown to human collaborators."},
      },
      required:["path","action"],
    },
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
];

const PROMPTS=[
  {
    name:"summarize_note",
    description:"Read and summarize a vault note with key points and action items.",
    arguments:[
      {name:"path",description:"Vault-relative note path",required:true},
      {name:"vault",description:"Optional vault ID",required:false},
    ],
  },
  {
    name:"collaborate_on_note",
    description:"Join a note's live collaboration room, inspect current edits, and contribute cleanly.",
    arguments:[
      {name:"path",description:"Vault-relative note path",required:true},
      {name:"instruction",description:"Goal for the collaborative edit",required:true},
      {name:"vault",description:"Optional vault ID",required:false},
    ],
  },
];

function toolResult(text,structuredContent,isError=false){
  const out={content:[{type:"text",text}],isError};
  if(structuredContent!==undefined&&!isError)out.structuredContent=structuredContent;
  return out;
}

function sanitizeSegment(name){
  return String(name??"")
    .replace(/[\\/:*?"<>|#^[\]\x00-\x1f]/g,"_")
    .trim()
    .replace(/[. ]+$/g,"")
    .slice(0,180)||"Untitled";
}

function parseObsidianUri(uri){
  if(typeof uri!=="string")return null;
  if(uri.startsWith("obsidian://")){
    try{
      const parsed=new URL(uri);
      const vault=decodeURIComponent(parsed.host);
      const path=decodeURIComponent(parsed.pathname.replace(/^\/+/,""));
      if(vault&&path)return {vault,path};
    }catch{}
    return null;
  }
  const colon=uri.indexOf(":");
  if(colon>0&&/^[a-zA-Z0-9_-]{1,80}$/.test(uri.slice(0,colon))){
    return {vault:uri.slice(0,colon),path:normalizeNotePath(uri.slice(colon+1))};
  }
  return {vault:null,path:normalizeNotePath(uri)};
}

function makeSnippet(content,query){
  const text=String(content??"").replace(/\s+/g," ").trim();
  if(!text)return "";
  const idx=text.toLowerCase().indexOf(query.toLowerCase());
  if(idx<0)return text.slice(0,180);
  const start=Math.max(0,idx-60);
  return (start>0?"...":"")+text.slice(start,Math.min(text.length,idx+query.length+120))+(idx+query.length+120<text.length?"...":"");
}

function sendJsonRpc(req,res,status,payload,extra={}){
  const body=Buffer.from(JSON.stringify(payload));
  res.writeHead(status,{
    "Content-Type":"application/json; charset=utf-8",
    "Content-Length":body.length,
    "Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff",
    ...extra,
  });
  res.end(body);
}

async function readJsonBody(req){
  let total=0;
  const chunks=[];
  for await(const chunk of req){
    total+=chunk.length;
    if(total>MAX_REQUEST_BYTES)throw Object.assign(Error("Request body too large"),{status:413});
    chunks.push(chunk);
  }
  const raw=Buffer.concat(chunks).toString("utf8");
  if(!raw.trim())throw Object.assign(Error("Empty request body"),{status:400});
  return JSON.parse(raw);
}

export function createMcpHandler({enabled=true,management,oauth,vaultStore,collabBridge,realtime}){
  const sessions=new Map();

  function sweepSessions(){
    const now=Date.now();
    for(const [id,s] of sessions){
      if(s.idleAt+SESSION_IDLE_MS<=now&&!s.sseRes){
        void cleanupSession(id);
      }
    }
  }
  const sweepTimer=setInterval(sweepSessions,60000);
  sweepTimer.unref?.();

  async function cleanupSession(id){
    const s=sessions.get(id);
    if(!s)return;
    sessions.delete(id);
    if(s.keepalive)clearInterval(s.keepalive);
    if(s.sseRes&&!s.sseRes.writableEnded){try{s.sseRes.end();}catch{}}
    for(const {vault,roomId} of s.rooms){
      await realtime.clearVirtualAwareness(vault,roomId,s.peerId).catch(()=>{});
    }
    s.rooms.clear();
  }

  function pushSse(res,payload){
    if(!res||res.writableEnded||res.destroyed)return;
    try{res.write("data: "+JSON.stringify(payload)+"\n\n");}catch{}
  }

  const unsubHead=realtime.onHeadChanged((namespace,etag)=>{
    for(const s of sessions.values()){
      if(!s.sseRes)continue;
      if(s.scopedVault&&s.scopedVault!==namespace)continue;
      if(!s.auth.vaults.has("*")&&!s.auth.vaults.has(namespace))continue;
      if(s.subscriptions.size){
        for(const uri of s.subscriptions){
          const parsed=parseObsidianUri(uri);
          if(parsed?.vault===namespace)pushSse(s.sseRes,{jsonrpc:"2.0",method:"notifications/resources/updated",params:{uri}});
        }
      }else{
        pushSse(s.sseRes,{jsonrpc:"2.0",method:"notifications/message",params:{level:"info",logger:"compressed-sync",data:{event:"head-changed",vault:namespace,etag}}});
      }
    }
  });

  const unsubRoom=realtime.onRoomActivity(event=>{
    for(const s of sessions.values()){
      if(!s.sseRes)continue;
      if(s.scopedVault&&s.scopedVault!==event.namespace)continue;
      if(!s.auth.vaults.has("*")&&!s.auth.vaults.has(event.namespace))continue;
      pushSse(s.sseRes,{jsonrpc:"2.0",method:"notifications/message",params:{level:"debug",logger:"compressed-collab",data:{event:"room-updated",vault:event.namespace,roomId:event.roomId,seq:event.seq,source:event.source}}});
    }
  });

  async function authenticate(req,scopedVault){
    const authHeader=req.headers.authorization;
    if(typeof authHeader!=="string"||!authHeader)return null;
    if(authHeader.startsWith("Bearer ")){
      const token=authHeader.slice(7).trim();
      const pat=await management.authenticateMcpToken(token);
      if(pat){
        if(scopedVault){
          if(!management.active(scopedVault)||(!pat.vaults.has("*")&&!pat.vaults.has(scopedVault)))return null;
          return {...pat,vaults:new Set([scopedVault])};
        }
        return pat;
      }
      const oa=await oauth.authenticateBearer(token);
      if(oa){
        if(scopedVault){
          if(!management.active(scopedVault)||(!oa.vaults.has("*")&&!oa.vaults.has(scopedVault)))return null;
          return {...oa,vaults:new Set([scopedVault])};
        }
        return oa;
      }
      return null;
    }
    if(authHeader.startsWith("Basic ")){
      const basic=await management.authenticate(authHeader,scopedVault||undefined);
      if(!basic)return null;
      return {
        kind:"basic",
        username:basic.username,
        agentName:basic.username,
        vaults:scopedVault?new Set([scopedVault]):basic.vaults,
        readOnly:false,
      };
    }
    return null;
  }

  async function resolveVault(auth,scopedVault,requested){
    if(scopedVault)return scopedVault;
    const accessible=await management.listActiveVaults(auth);
    if(requested){
      const id=String(requested).trim();
      if(!accessible.some(v=>v.id===id))throw Object.assign(Error("Vault not found or access denied: "+id),{status:403});
      return id;
    }
    if(accessible.length===1)return accessible[0].id;
    if(!accessible.length)throw Object.assign(Error("No active vaults are accessible to this token."),{status:403});
    throw Object.assign(Error("Multiple vaults available. Specify vault: "+accessible.map(v=>v.id).join(", ")),{status:400});
  }

  function agentIdentity(req,args,auth,session){
    const rawName=args?.agent_name||req.headers["x-mcp-agent-name"]||session?.clientName||auth.agentName||auth.username||"AI Agent";
    const agentName=String(rawName).trim().slice(0,60)||"AI Agent";
    const peerId=session?.peerId||("mcp-"+sha256Hex([auth.kind,auth.tokenId||auth.grantId||auth.username||"",agentName].join(":")).slice(0,12));
    return {agentName,peerId,color:"#4f46e5"};
  }

  async function listVaultNotes(vaultId,prefix="",limit=100){
    const head=await vaultStore.readHead(vaultId);
    const wsIndex=await vaultStore.readWorkspaceIndex(vaultId,head);
    const activeRooms=new Map((await collabBridge.listActiveCollaborations(vaultId)).map(r=>[r.path,r]));
    const normPrefix=normalizeNotePath(prefix).toLowerCase();
    const out=[];
    for(const entry of head.entries){
      if(!entry.path.startsWith("vault/")||!/\.md$/i.test(entry.path))continue;
      const path=entry.path.slice(6);
      const meta=wsIndex?.byPath.get(path);
      if(meta?.archived)continue;
      const title=meta?.title||path.split("/").pop().replace(/\.md$/i,"");
      const folders=meta?.collectionPaths??(path.includes("/")?[path.slice(0,path.lastIndexOf("/"))]:[]);
      if(normPrefix&&!path.toLowerCase().startsWith(normPrefix)&&!folders.some(f=>f.toLowerCase().startsWith(normPrefix))&&!title.toLowerCase().includes(normPrefix))continue;
      const active=activeRooms.get(path);
      out.push({
        id:vaultId+":"+path,
        vault:vaultId,
        path,
        title,
        folders,
        size:entry.size,
        collaborating:!!active,
        participants:active?.participants??[],
      });
      if(out.length>=limit)break;
    }
    return out;
  }

  async function searchVaults(auth,scopedVault,query,requestedVault,limit=20){
    const q=String(query??"").trim();
    if(!q)return [];
    const ql=q.toLowerCase();
    const targetVaults=requestedVault?[await resolveVault(auth,scopedVault,requestedVault)]:scopedVault?[scopedVault]:(await management.listActiveVaults(auth)).map(v=>v.id);
    const results=[];
    for(const vaultId of targetVaults){
      let head;
      try{head=await vaultStore.readHead(vaultId);}catch{continue;}
      const wsIndex=await vaultStore.readWorkspaceIndex(vaultId,head);
      for(const entry of head.entries){
        if(!entry.path.startsWith("vault/")||!/\.md$/i.test(entry.path))continue;
        if(entry.size>1024*1024)continue;
        const path=entry.path.slice(6);
        const meta=wsIndex?.byPath.get(path);
        if(meta?.archived)continue;
        const title=meta?.title||path.split("/").pop().replace(/\.md$/i,"");
        let text="";
        try{text=(await vaultStore.readBlob(vaultId,head,entry)).toString("utf8");}catch{continue;}
        const titleHit=title.toLowerCase().includes(ql);
        const pathHit=path.toLowerCase().includes(ql);
        const contentHit=text.toLowerCase().includes(ql);
        if(!titleHit&&!pathHit&&!contentHit)continue;
        results.push({
          score:(titleHit?3:0)+(pathHit?2:0)+(contentHit?1:0),
          id:vaultId+":"+path,
          vault:vaultId,
          path,
          title,
          url:`obsidian://${encodeURIComponent(vaultId)}/${path.split("/").map(encodeURIComponent).join("/")}`,
          snippet:makeSnippet(text,q),
        });
      }
    }
    results.sort((a,b)=>b.score-a.score||a.title.localeCompare(b.title));
    return results.slice(0,Math.max(1,Math.min(100,Number(limit)||20))).map(({score,...rest})=>rest);
  }

  async function createVaultNote(vaultId,{title,content,path,folder}){
    const body=String(content??"");
    for(let attempt=0;attempt<3;attempt++){
      const head=await vaultStore.readHead(vaultId,{createKeyIfEmpty:true});
      const wsIndex=await vaultStore.readWorkspaceIndex(vaultId,head);
      let targetPath=normalizeNotePath(path||"");
      let noteTitle=typeof title==="string"&&title.trim()?title.trim():"";
      let nextEntries=[...head.entries];
      const newBlobs=new Map();

      if(!targetPath&&wsIndex){
        // Create managed workspace note + update Compressed Workspace/index.json atomically.
        const id=randomUUID();
        targetPath=NOTE_ROOT+"/"+id+".md";
        noteTitle=noteTitle||"Untitled note";
        const fileText=body.startsWith("---\n")?body:`---\ntitle: ${JSON.stringify(noteTitle)}\ncompressed-id: ${id}\n---\n\n${body}`;
        const buf=Buffer.from(fileText,"utf8");
        const hash=sha256Hex(buf);
        newBlobs.set(hash,buf);
        nextEntries.push({path:"vault/"+targetPath,hash,size:buf.length,id});

        const nextIndex=structuredClone(wsIndex.index);
        const now=Date.now();
        nextIndex.resources.push({id,path:targetPath,title:noteTitle,updated:now});
        if(folder){
          const fName=String(folder).trim().toLowerCase();
          const col=nextIndex.collections.find(c=>!c.deleted&&!c.archived&&(c.id===folder||c.title.toLowerCase()===fName));
          if(col){
            col.members=[...new Set([...(col.members||[]),id])];
            col.membership={...(col.membership||{}),[id]:{present:true,updated:now}};
            col.updated=now;
          }
        }
        const indexBuf=Buffer.from(JSON.stringify(nextIndex,null,2)+"\n","utf8");
        const indexHash=sha256Hex(indexBuf);
        newBlobs.set(indexHash,indexBuf);
        nextEntries=nextEntries.map(e=>e.path===INDEX_KEY?{...e,hash:indexHash,size:indexBuf.length}:e);
      }else{
        if(!targetPath){
          const name=sanitizeSegment(noteTitle||"Untitled note")+".md";
          const dir=folder?folder.split("/").map(sanitizeSegment).filter(Boolean).join("/"):"";
          targetPath=dir?dir+"/"+name:name;
        }else if(!/\.md$/i.test(targetPath)){
          targetPath+=".md";
        }
        if(targetPath.split("/").some(s=>s.startsWith("."))){
          throw Object.assign(Error("Hidden dot-paths are not allowed"),{status:400});
        }
        const fullKey="vault/"+targetPath;
        if(nextEntries.some(e=>e.path.toLowerCase()===fullKey.toLowerCase())){
          throw Object.assign(Error("Note already exists: "+targetPath),{status:409});
        }
        const buf=Buffer.from(body,"utf8");
        const hash=sha256Hex(buf);
        newBlobs.set(hash,buf);
        noteTitle=noteTitle||targetPath.split("/").pop().replace(/\.md$/i,"");
        nextEntries.push({path:fullKey,hash,size:buf.length});
      }

      try{
        const committed=await vaultStore.commitEntries(vaultId,head,nextEntries,newBlobs);
        return {vault:vaultId,path:targetPath,title:noteTitle,etag:committed.etag};
      }catch(err){
        if(err instanceof ConflictError&&attempt<2)continue;
        throw err;
      }
    }
    throw new ConflictError("Concurrent edits exceeded retry limit");
  }

  async function callTool(name,args,req,auth,scopedVault,session){
    if(auth.readOnly&&WRITE_TOOLS.has(name)){
      return toolResult("Read-only token cannot modify notes.",undefined,true);
    }
    const a=args&&typeof args==="object"?args:{};
    if(name==="list_vaults"){
      const vaults=await management.listActiveVaults(auth);
      const filtered=scopedVault?vaults.filter(v=>v.id===scopedVault):vaults;
      const lines=filtered.length?filtered.map(v=>`- ${v.id} (${v.name})`).join("\n"):"No accessible vaults.";
      return toolResult(lines,{vaults:filtered});
    }
    if(name==="list_notes"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const limit=Math.max(1,Math.min(500,Number(a.limit)||100));
      const notes=await listVaultNotes(vaultId,a.prefix||"",limit);
      const text=notes.length?notes.map(n=>`- ${n.title} (${n.path})${n.collaborating?" [LIVE COLLAB]":""}`).join("\n"):"No notes found.";
      return toolResult(text,{vault:vaultId,notes});
    }
    if(name==="search"){
      const results=await searchVaults(auth,scopedVault,a.query,a.vault,a.limit);
      const text=results.length?results.map(r=>`- [${r.title}] (${r.id}): ${r.snippet}`).join("\n"):"No matching notes found.";
      return toolResult(text,{results});
    }
    if(name==="fetch"){
      const parsed=parseObsidianUri(a.id);
      if(!parsed?.path)return toolResult("Invalid note id.",undefined,true);
      const vaultId=await resolveVault(auth,scopedVault,parsed.vault||a.vault);
      const note=await collabBridge.readNote(vaultId,parsed.path);
      const url=`obsidian://${encodeURIComponent(vaultId)}/${note.path.split("/").map(encodeURIComponent).join("/")}`;
      const payload={
        id:vaultId+":"+note.path,
        title:note.title,
        text:note.markdown,
        url,
        metadata:{vault:vaultId,path:note.path,source:note.source,collaborating:note.collaborating,participants:note.participants},
      };
      return toolResult(note.markdown,payload);
    }
    if(name==="read_note"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const note=await collabBridge.readNote(vaultId,a.path);
      const header=note.collaborating?`[LIVE COLLAB · ${note.participants.map(p=>p.name).join(", ")||"active"}]\n\n`:"";
      return toolResult(header+note.markdown,note);
    }
    if(name==="replace_text"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const id=agentIdentity(req,a,auth,session);
      const res=await collabBridge.editNote(vaultId,a.path,{mode:"replace",oldText:a.old_text,newText:a.new_text,replaceAll:!!a.replace_all},id);
      if(session&&res.roomId&&res.mode==="realtime-collab")session.rooms.add({vault:vaultId,roomId:res.roomId});
      return toolResult(`Updated ${res.path} via ${res.mode} (${res.strategy}).`,res);
    }
    if(name==="append_note"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const id=agentIdentity(req,a,auth,session);
      const res=await collabBridge.editNote(vaultId,a.path,{mode:"append",content:a.content,heading:a.heading},id);
      if(session&&res.roomId&&res.mode==="realtime-collab")session.rooms.add({vault:vaultId,roomId:res.roomId});
      return toolResult(`Appended to ${res.path} via ${res.mode} (${res.strategy}).`,res);
    }
    if(name==="update_note"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const id=agentIdentity(req,a,auth,session);
      const res=await collabBridge.editNote(vaultId,a.path,{mode:"update",content:a.content},id);
      if(session&&res.roomId&&res.mode==="realtime-collab")session.rooms.add({vault:vaultId,roomId:res.roomId});
      return toolResult(`Replaced ${res.path} via ${res.mode} (${res.strategy}).`,res);
    }
    if(name==="create_note"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const created=await createVaultNote(vaultId,{title:a.title,content:a.content,path:a.path,folder:a.folder});
      return toolResult(`Created note "${created.title}" at ${created.path} in vault ${vaultId}.`,created);
    }
    if(name==="list_collaborations"){
      const vaultFilter=a.vault?await resolveVault(auth,scopedVault,a.vault):scopedVault||undefined;
      const rooms=(await collabBridge.listActiveCollaborations(vaultFilter)).filter(r=>auth.vaults.has("*")||auth.vaults.has(r.vault));
      const text=rooms.length?rooms.map(r=>`- ${r.vault}:${r.path||r.roomId} (${r.humanClients} human, ${r.virtualPeers} agent: ${r.participants.map(p=>p.name).join(", ")||"none"})`).join("\n"):"No active collaboration rooms.";
      return toolResult(text,{rooms});
    }
    if(name==="collaboration_presence"){
      const vaultId=await resolveVault(auth,scopedVault,a.vault);
      const id=agentIdentity(req,a,auth,session);
      const action=a.action==="leave"?"leave":"join";
      const out=await collabBridge.setPresence(vaultId,a.path,action,id);
      if(session&&out.roomId){
        if(action==="join"&&out.joined)session.rooms.add({vault:vaultId,roomId:out.roomId});
        if(action==="leave")for(const r of session.rooms)if(r.vault===vaultId&&r.roomId===out.roomId)session.rooms.delete(r);
      }
      return toolResult(action==="join"?(out.joined?`Joined presence in ${out.path} as ${id.agentName}.`:`Room is not currently initialized for ${out.path}.`):`Left presence in ${out.path}.`,out);
    }
    return toolResult("Unknown tool: "+name,undefined,true);
  }

  async function processMessage(msg,req,auth,scopedVault,session){
    if(!msg||typeof msg!=="object"||msg.jsonrpc!=="2.0"||typeof msg.method!=="string"){
      return {response:{jsonrpc:"2.0",id:msg?.id??null,error:{code:-32600,message:"Invalid Request"}}};
    }
    const isNotification=msg.id===undefined;
    if(msg.method==="notifications/initialized"||msg.method==="notifications/cancelled"){
      return {notification:true};
    }
    if(isNotification)return {notification:true};
    const id=msg.id;
    const params=msg.params&&typeof msg.params==="object"?msg.params:{};
    try{
      if(msg.method==="initialize"){
        const requested=params.protocolVersion;
        const protocolVersion=SUPPORTED_VERSIONS.includes(requested)?requested:"2025-11-25";
        const newId=randomUUID();
        const clientName=params.clientInfo?.name?String(params.clientInfo.name).slice(0,60):(auth.agentName||"AI Agent");
        const created={
          id:newId,
          auth,
          scopedVault,
          clientName,
          peerId:"mcp-"+newId.slice(0,8),
          rooms:new Set(),
          subscriptions:new Set(),
          sseRes:null,
          keepalive:null,
          idleAt:Date.now(),
        };
        if(sessions.size>=MAX_SESSIONS){
          const oldest=sessions.keys().next().value;
          if(oldest)await cleanupSession(oldest);
        }
        sessions.set(newId,created);
        return {
          sessionId:newId,
          response:{
            jsonrpc:"2.0",
            id,
            result:{
              protocolVersion,
              capabilities:{
                tools:{listChanged:false},
                resources:{subscribe:true,listChanged:false},
                prompts:{listChanged:false},
                logging:{},
              },
              serverInfo:{name:"compressed-obsidian-sync-mcp",version:SERVER_VERSION},
            },
          },
        };
      }
      if(msg.method==="ping"){
        return {response:{jsonrpc:"2.0",id,result:{}}};
      }
      if(msg.method==="logging/setLevel"){
        return {response:{jsonrpc:"2.0",id,result:{}}};
      }
      if(msg.method==="tools/list"){
        const tools=auth.readOnly?TOOLS.filter(t=>!WRITE_TOOLS.has(t.name)):TOOLS;
        return {response:{jsonrpc:"2.0",id,result:{tools}}};
      }
      if(msg.method==="tools/call"){
        const res=await callTool(params.name,params.arguments,req,auth,scopedVault,session);
        return {response:{jsonrpc:"2.0",id,result:res}};
      }
      if(msg.method==="resources/list"){
        const vaults=scopedVault?[scopedVault]:(await management.listActiveVaults(auth)).map(v=>v.id);
        const resources=[];
        for(const v of vaults){
          const notes=await listVaultNotes(v,"",200);
          for(const n of notes){
            resources.push({
              uri:`obsidian://${encodeURIComponent(v)}/${n.path.split("/").map(encodeURIComponent).join("/")}`,
              name:n.title,
              description:`${v}: ${n.path}${n.collaborating?" (Live Collaboration)":""}`,
              mimeType:"text/markdown",
            });
          }
        }
        return {response:{jsonrpc:"2.0",id,result:{resources}}};
      }
      if(msg.method==="resources/templates/list"){
        return {response:{jsonrpc:"2.0",id,result:{resourceTemplates:[{uriTemplate:"obsidian://{vault}/{path}",name:"Obsidian Note",mimeType:"text/markdown"}]}}};
      }
      if(msg.method==="resources/read"){
        const parsed=parseObsidianUri(params.uri);
        if(!parsed?.path)return {response:{jsonrpc:"2.0",id,error:{code:-32602,message:"Invalid resource URI"}}};
        const vaultId=await resolveVault(auth,scopedVault,parsed.vault);
        const note=await collabBridge.readNote(vaultId,parsed.path);
        return {response:{jsonrpc:"2.0",id,result:{contents:[{uri:params.uri,mimeType:"text/markdown",text:note.markdown}]}}};
      }
      if(msg.method==="resources/subscribe"){
        if(session&&typeof params.uri==="string")session.subscriptions.add(params.uri);
        return {response:{jsonrpc:"2.0",id,result:{}}};
      }
      if(msg.method==="resources/unsubscribe"){
        if(session&&typeof params.uri==="string")session.subscriptions.delete(params.uri);
        return {response:{jsonrpc:"2.0",id,result:{}}};
      }
      if(msg.method==="prompts/list"){
        return {response:{jsonrpc:"2.0",id,result:{prompts:PROMPTS}}};
      }
      if(msg.method==="prompts/get"){
        const a=params.arguments&&typeof params.arguments==="object"?params.arguments:{};
        if(params.name==="summarize_note"){
          return {response:{jsonrpc:"2.0",id,result:{
            description:"Summarize a note from the vault.",
            messages:[{role:"user",content:{type:"text",text:`Use read_note to read "${a.path||""}"${a.vault?` in vault "${a.vault}"`:""}, then provide a concise summary and action items.`}}],
          }}};
        }
        if(params.name==="collaborate_on_note"){
          return {response:{jsonrpc:"2.0",id,result:{
            description:"Join live collaboration and edit a note.",
            messages:[{role:"user",content:{type:"text",text:`Call collaboration_presence (action="join") and read_note for "${a.path||""}"${a.vault?` in vault "${a.vault}"`:""}. Then apply the following edit collaboratively using replace_text or append_note: ${a.instruction||""}`}}],
          }}};
        }
        return {response:{jsonrpc:"2.0",id,error:{code:-32602,message:"Unknown prompt"}}};
      }
      return {response:{jsonrpc:"2.0",id,error:{code:-32601,message:"Method not found: "+msg.method}}};
    }catch(error){
      if(msg.method==="tools/call"){
        return {response:{jsonrpc:"2.0",id,result:toolResult(String(error?.message||error),undefined,true)}};
      }
      return {response:{jsonrpc:"2.0",id,error:{code:-32000,message:String(error?.message||error)}}};
    }
  }

  async function handle(req,res,route){
    const match=route==="/mcp"?[route,null]:/^\/vault\/([a-zA-Z0-9_-]{1,80})\/mcp$/.exec(route);
    if(!enabled){
      if(match){sendJsonRpc(req,res,404,{jsonrpc:"2.0",id:null,error:{code:-32000,message:"MCP is disabled on this server."}},oauth.corsHeaders(req));return true;}
      return false;
    }
    if(await oauth.handle(req,res,route))return true;
    if(!match)return false;
    const cors=oauth.corsHeaders(req);
    if(req.method==="OPTIONS"){res.writeHead(204,cors);res.end();return true;}
    const scopedVault=match[1]||null;
    const origin=oauth.resolveOrigin(req);
    const metaUrl=`${origin}/.well-known/oauth-protected-resource${route}`;
    const auth=await authenticate(req,scopedVault);
    if(!auth){
      req.resume();
      sendJsonRpc(req,res,401,{jsonrpc:"2.0",id:null,error:{code:-32001,message:"Authentication required"}},{
        ...cors,
        "WWW-Authenticate":`Bearer realm="Compressed Sync MCP", resource_metadata="${metaUrl}"`,
      });
      return true;
    }

    const sessionId=typeof req.headers["mcp-session-id"]==="string"?req.headers["mcp-session-id"].trim():"";
    const session=sessionId?sessions.get(sessionId):undefined;
    if(session){
      // Verify session belongs to the same auth identity.
      if(session.auth.username!==auth.username||session.auth.tokenId!==auth.tokenId||session.auth.grantId!==auth.grantId){
        sendJsonRpc(req,res,403,{jsonrpc:"2.0",id:null,error:{code:-32001,message:"Session identity mismatch"}},cors);
        return true;
      }
      session.auth=auth;
      session.idleAt=Date.now();
    }

    if(req.method==="DELETE"){
      if(sessionId)await cleanupSession(sessionId);
      res.writeHead(204,cors);res.end();
      return true;
    }

    if(req.method==="GET"){
      if(!session){
        sendJsonRpc(req,res,400,{jsonrpc:"2.0",id:null,error:{code:-32000,message:"Active Mcp-Session-Id header required for SSE stream"}},cors);
        return true;
      }
      res.writeHead(200,{
        "Content-Type":"text/event-stream",
        "Cache-Control":"no-cache, no-transform",
        Connection:"keep-alive",
        "X-Accel-Buffering":"no",
        ...cors,
      });
      res.write(": connected\n\n");
      if(session.keepalive)clearInterval(session.keepalive);
      if(session.sseRes&&!session.sseRes.writableEnded){try{session.sseRes.end();}catch{}}
      session.sseRes=res;
      session.keepalive=setInterval(()=>{
        if(res.writableEnded||res.destroyed){clearInterval(session.keepalive);session.keepalive=null;return;}
        res.write(": keepalive\n\n");
      },SSE_KEEPALIVE_MS);
      session.keepalive.unref?.();
      req.on("close",()=>{
        if(session.sseRes===res){session.sseRes=null;if(session.keepalive){clearInterval(session.keepalive);session.keepalive=null;}}
      });
      return true;
    }

    if(req.method!=="POST"){
      sendJsonRpc(req,res,405,{jsonrpc:"2.0",id:null,error:{code:-32600,message:"Use POST, GET, or DELETE"}},cors);
      return true;
    }

    let payload;
    try{payload=await readJsonBody(req);}catch(e){
      sendJsonRpc(req,res,e?.status||400,{jsonrpc:"2.0",id:null,error:{code:-32700,message:"Parse error"}},cors);
      return true;
    }

    const batch=Array.isArray(payload)?payload:[payload];
    if(!batch.length){
      sendJsonRpc(req,res,400,{jsonrpc:"2.0",id:null,error:{code:-32600,message:"Empty batch"}},cors);
      return true;
    }
    const responses=[];
    let issuedSessionId=session?.id;
    for(const item of batch){
      const out=await processMessage(item,req,auth,scopedVault,session);
      if(out.sessionId)issuedSessionId=out.sessionId;
      if(out.response)responses.push(out.response);
    }
    const extraHeaders={...cors};
    if(issuedSessionId)extraHeaders["Mcp-Session-Id"]=issuedSessionId;

    if(!responses.length){
      res.writeHead(202,extraHeaders);
      res.end();
      return true;
    }
    const body=Array.isArray(payload)?responses:responses[0];
    const accept=String(req.headers.accept||"");
    if(accept.includes("text/event-stream")&&!accept.includes("application/json")){
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache",...extraHeaders});
      res.write("data: "+JSON.stringify(body)+"\n\n");
      res.end();
      return true;
    }
    sendJsonRpc(req,res,200,body,extraHeaders);
    return true;
  }

  async function dropSessions(kind,id){
    for(const [sid,s] of [...sessions]){
      if(kind==="token"&&s.auth.tokenId===id)await cleanupSession(sid);
      if(kind==="oauth"&&s.auth.grantId===id)await cleanupSession(sid);
      if(kind==="user"&&s.auth.username===id)await cleanupSession(sid);
      if(kind==="vault"&&s.scopedVault===id)await cleanupSession(sid);
    }
  }

  async function revoke(kind,id){
    await dropSessions(kind,id);
    if(kind==="oauth")await oauth.revokeGrant(id);
    if(kind==="user")await oauth.revokeUser(id);
    if(kind==="vault")await oauth.revokeVault(id);
  }

  function close(){
    clearInterval(sweepTimer);
    unsubHead();
    unsubRoom();
    for(const sid of [...sessions.keys()])void cleanupSession(sid);
    oauth.close();
  }

  return {handle,revoke,dropSessions,close,enabled};
}
