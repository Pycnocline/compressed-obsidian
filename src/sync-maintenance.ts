import {parseRecord,isList,isString} from "./data-validation.ts";
import {sha256,textBytes,decodeText,MAX_GC_BYTES,MAX_GC_OBJECTS} from "./sync-model.ts";
import type {Transport} from "./sync-remote.ts";
export type RemoteObjectInventory=Array<{name:string;modified:number;size:number}>;
const objectName=/^[bh]-[a-f0-9]{64}$/;
const gcResponse=(status:number,data?:unknown)=>({status,headers:{},arrayBuffer:data===undefined?new ArrayBuffer(0):textBytes(JSON.stringify(data))});
const header=(r:{headers:Record<string,string>},name:string)=>Object.entries(r.headers).find(([k])=>k.toLowerCase()===name)?.[1];
function readLock(body:ArrayBuffer,label:string):{gcLock:1;plan:string;id:string}|undefined{
  if(body.byteLength>MAX_GC_BYTES)throw Error(label+" metadata exceeds limit");
  const value=parseRecord(decodeText(body));
  if(value?.gcLock!==1)return;
  if(typeof value.plan!=="string"||!/^h-[a-f0-9]{64}$/.test(value.plan)||typeof value.id!=="string")throw Error("Invalid "+label+" maintenance lock");
  return {gcLock:1,plan:value.plan,id:value.id};
}

// The head is the write fence. Persist the plan, verify references, CAS the
// head to a unique maintenance lock, collect only aged immutable objects,
// and CAS the compacted head back. Never auto-release an interrupted lock.
export function conditionalMaintenance(transport:Transport,base:string,list:()=>Promise<RemoteObjectInventory>,label:string):Transport{
  const raw=(name:string,method:string,headers:Record<string,string>={},body?:ArrayBuffer)=>transport({url:new URL(name,base).href,method,headers,body});
  const put=async(name:string,data:ArrayBuffer)=>{const r=await raw(name,"PUT",{"If-None-Match":"*"},data);if(![200,201,204,412].includes(r.status))throw Error(label+" maintenance object write failed: "+r.status);};
  const validatePlan=(body:ArrayBuffer)=>{
    if(body.byteLength>MAX_GC_BYTES)throw Error(label+" cleanup plan exceeds limit");
    const plan=parseRecord(decodeText(body));
    if(plan.version!==1||typeof plan.head!=="string"||!isList(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||!plan.keep.every((n):n is string=>isString(n)&&objectName.test(n)))throw Error("Invalid "+label+" cleanup plan");
    const head=Uint8Array.from(atob(plan.head),c=>c.charCodeAt(0)).buffer;
    const envelope=parseRecord(decodeText(head));if(head.byteLength>64*1024*1024||envelope.version!==1||typeof envelope.data!=="string"||typeof envelope.salt!=="string"||!/^[a-f0-9]{32}$/.test(envelope.salt))throw Error("Invalid compacted head");
    return {head,keep:new Set<string>(plan.keep)};
  };
  return async req=>{
    const name=new URL(req.url).pathname.split("/").pop();
    if(name==="gc-recover"&&req.method==="POST"){
      const current=await raw("head.json","GET");if(current.status!==200)return current;
      const lock=readLock(current.arrayBuffer,label),etag=header(current,"etag");if(!lock||!etag)return gcResponse(409);
      const stored=await raw(lock.plan,"GET");if(stored.status!==200||"h-"+await sha256(stored.arrayBuffer)!==lock.plan)throw Error("Missing or damaged "+label+" maintenance plan");
      const {head,keep}=validatePlan(stored.arrayBuffer);const available=new Set((await list()).map(i=>i.name));
      if([...keep].some(n=>!available.has(n)))throw Error("Retained "+label+" objects missing; repair before recovery");
      const r=await raw("head.json","PUT",{"If-Match":etag},head);return [200,201,204].includes(r.status)?gcResponse(200,{recovered:true}):r;
    }
    if(name==="head.json"&&req.method==="GET"){
      const r=await transport(req);if(r.status===200&&readLock(r.arrayBuffer,label))return gcResponse(423);return r;
    }
    if(name!=="gc")return transport(req);
    if(req.method==="GET"){await list();return gcResponse(200,{version:1,graceMs:86400000});}
    if(req.method!=="POST"||!req.body)return gcResponse(400);
    const {head,keep}=validatePlan(req.body),current=await raw("head.json","GET");
    if(current.status!==200)return current;
    if(readLock(current.arrayBuffer,label))return gcResponse(423);
    const etag=header(current,"etag");if(!etag||header(req,"if-match")!==etag)return gcResponse(412);
    const planName="h-"+await sha256(req.body);await put(planName,req.body);keep.add(planName);
    const before=new Set((await list()).map(i=>i.name));if([...keep].some(n=>!before.has(n)))return gcResponse(409);
    const lock=textBytes(JSON.stringify({gcLock:1,plan:planName,id:crypto.randomUUID()}));
    const locked=await raw("head.json","PUT",{"If-Match":etag},lock);
    if([409,412].includes(locked.status))return gcResponse(412);
    if(![200,201,204].includes(locked.status))return locked;
    let lockTag=header(locked,"etag");
    if(!lockTag||!/^"[^"]+"$/.test(lockTag)){
      const verified=await raw("head.json","GET");lockTag=header(verified,"etag");
      if(verified.status!==200||await sha256(verified.arrayBuffer)!==await sha256(lock))throw Error(label+" maintenance lock changed; recover explicitly");
    }
    if(!lockTag||!/^"[^"]+"$/.test(lockTag))throw Error(label+" maintenance lock lacks strong ETag; recover explicitly");
    let deleted=0,bytes=0,commit=false;
    const collect=async()=>{
      const items=await list(),names=new Set(items.map(i=>i.name));
      if([...keep].some(n=>!names.has(n)))return gcResponse(409);
      commit=true;
      const cutoff=Date.now()-86400000;
      for(const item of items){
        if(keep.has(item.name)||!item.modified||item.modified>cutoff)continue;
        const r=await raw(item.name,"DELETE");if(![200,204,404].includes(r.status))throw Error(label+" object deletion failed: "+r.status);
        deleted++;bytes+=item.size;
      }
      return gcResponse(200,{version:1,deleted,bytes});
    };
    let result:Awaited<ReturnType<typeof collect>>|undefined;
    let failure:unknown,failed=false;
    try{result=await collect();}catch(error){failure=error;failed=true;}

      const r=await raw("head.json","PUT",{"If-Match":lockTag},commit?head:current.arrayBuffer);
      if(![200,201,204].includes(r.status))throw Error(label+" maintenance lock interrupted; recover explicitly");
    if(failed)throw failure instanceof Error?failure:Error("Repository collection failed");
    return result!;

  };
}
