import {readIndex,emptyIndex,wouldCycle,type WorkspaceIndex,type CollectionRecord} from "./workspace-model.ts";

/** Index merging is deliberately conservative: independent records and fields
 * merge; different concurrent edits of the same scalar/ordered list conflict.
 * Timestamps alone are not edits. No wall-clock winner for substantive data. */
type Value=unknown;
const object=(v:Value):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const canonical=(v:Value):string=>{
  if(v===undefined)return "undefined";
  if(Array.isArray(v))return "["+v.map(canonical).join(",")+"]";
  if(object(v))return "{"+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}";
  return JSON.stringify(v);
};
const equal=(a:Value,b:Value)=>canonical(a)===canonical(b);
const meaningful=(v:Value):Value=>object(v)?Object.fromEntries(Object.entries(v).filter(([k])=>k!=="updated").map(([k,x])=>[k,meaningful(x)])):Array.isArray(v)?v.map(meaningful):v;
class IndexConflict extends Error{}
const setFields=new Set(["members","related","names","derivedFrom","navClosed","navSections"]);
const transientViewFields=new Set(["selected","scroll","navWidth","session","sessionStates"]);

const asMap=(values:readonly {id:string}[])=>{
  const map=new Map<string,Value>();
  for(const v of values){if(map.has(v.id))throw new IndexConflict("Duplicate record "+v.id);map.set(v.id,v);}
  return map;
};
function membership(record:CollectionRecord){
  return {...Object.fromEntries(record.members.map(id=>[id,{present:true,updated:record.updated}])),...record.membership};
}
function mergeValue(base:Value,local:Value,remote:Value,key:string,path:string):Value{
  if(key==="updated"&&[base,local,remote].every(v=>v===undefined||typeof v==="number"))return Math.max(...[base,local,remote].map(v=>typeof v==="number"?v:0));
  if(equal(local,remote))return local;
  if(equal(local,base))return remote;
  if(equal(remote,base))return local;
  // Recent navigation is an MRU hint, not a substantive ordered
  // collection. Concurrent opens on different devices must not block file
  // sync, especially when connecting a new storage repository. Combine
  // each list's best rank with a deterministic identity tie-breaker.
  if(key==="recentIds"&&Array.isArray(local)&&Array.isArray(remote)&&[...local,...remote].every(id=>typeof id==="string")){
    const rank=new Map<string,number>();
    for(const list of [local,remote] as string[][])list.forEach((id,index)=>rank.set(id,Math.min(rank.get(id)??Infinity,index)));
    return [...rank].sort(([a,x],[b,y])=>x-y||(a<b?-1:a>b?1:0)).slice(0,100).map(([id])=>id);
  }
  // Presentation/session hints are not organization data. Their concurrent
  // values must never block synchronization of actual resources. Use a
  // commutative, deterministic tie-breaker rather than a device clock.
  if(transientViewFields.has(key)&&path.includes(".view.")){
    if(key==="session"&&Array.isArray(local)&&Array.isArray(remote))return [...new Set([...local,...remote])].sort().slice(0,40);
    if(key==="sessionStates"&&object(local)&&object(remote)){
      const out:Record<string,unknown>={};
      for(const id of [...new Set([...Object.keys(local),...Object.keys(remote)])].sort()){
        const a=local[id],b=remote[id];out[id]=a===undefined?b:b===undefined?a:canonical(a)<canonical(b)?a:b;
      }
      return out;
    }
    return canonical(local)<canonical(remote)?local:remote;
  }
  if(local===undefined||remote===undefined)throw new IndexConflict(path);
  if(setFields.has(key)&&Array.isArray(local)&&Array.isArray(remote)&&(base===undefined||Array.isArray(base))&&[...local,...remote,...(base as unknown[]??[])].every(x=>typeof x==="string")){
    const b=new Set(base as string[]??[]),l=new Set(local as string[]),r=new Set(remote as string[]);
    const merged=[...new Set([...l,...r])].filter(id=>{
      const before=b.has(id),a=l.has(id),c=r.has(id);
      return a===c?a:a===before?c:a;
    });
    return key==="navClosed"||key==="navSections"?merged.sort():merged;
  }
  if(object(local)&&object(remote)&&(base===undefined||object(base))){
    const b=object(base)?base:{};
    // A tombstone cannot silently win against another substantive edit.
    if((local.deleted!==b.deleted||remote.deleted!==b.deleted)&&local.deleted!==remote.deleted&&
      !equal(meaningful(local),meaningful(b))&&!equal(meaningful(remote),meaningful(b)))throw new IndexConflict(path+".deleted");
    const keys=[...new Set([...Object.keys(b),...Object.keys(local),...Object.keys(remote)])].sort();
    return Object.fromEntries(keys.map(k=>[k,mergeValue(b[k],local[k],remote[k],k,path+"."+k)]).filter(([,v])=>v!==undefined));
  }
  throw new IndexConflict(path);
}
function mergeRecords<T extends {id:string}>(base:T[],local:T[],remote:T[],name:string):T[]{
  const b=asMap(base),l=asMap(local),r=asMap(remote),out:T[]=[];
  for(const id of [...new Set([...b.keys(),...l.keys(),...r.keys()])].sort()){
    const value=mergeValue(b.get(id),l.get(id),r.get(id),"record",name+"."+id);
    if(value!==undefined)out.push(value as T);
  }
  return out;
}
function normalize(index:WorkspaceIndex):WorkspaceIndex{
  return {...index,collections:index.collections.map(c=>({...c,membership:membership(c)}))};
}
/** Validate structural metadata before accepting a conflict choice. */
export function validateWorkspaceIndex(raw:string):WorkspaceIndex{
  const index=readIndex(raw);
  asMap(index.resources);asMap(index.collections);asMap(index.scopes);
  const paths=new Set<string>();
  for(const r of index.resources.filter(r=>!r.deleted)){
    const path=r.path.normalize("NFC").toLowerCase();
    if(paths.has(path))throw new IndexConflict("Duplicate live resource path "+r.path);
    paths.add(path);
  }
  for(const c of index.collections.filter(c=>!c.deleted))if(wouldCycle(c.id,c.parent,index.collections))throw new IndexConflict("Organization cycle "+c.id);
  return index;
}
/** Change only paths of existing live records whose stable identity has
 * just been explicitly resolved. Preserve all independent metadata fields. */
export function retargetWorkspaceIndex(raw:string,paths:ReadonlyMap<string,string>):string{
  validateWorkspaceIndex(raw);
  const value=JSON.parse(raw) as WorkspaceIndex;
  let changed=false;
  for(const record of value.resources){
    const path=paths.get(record.id);
    if(!record.deleted&&path!==undefined&&path!==record.path){record.path=path;changed=true;}
  }
  if(!changed)return raw;
  const result=JSON.stringify(value,null,2)+"\n";
  validateWorkspaceIndex(result);
  return result;
}
export function mergeWorkspaceIndex(baseRaw:string|undefined,localRaw:string,remoteRaw:string):{text?:string;conflict?:string}{
  try{
    const base=normalize(baseRaw===undefined?emptyIndex():readIndex(baseRaw)),local=normalize(readIndex(localRaw)),remote=normalize(readIndex(remoteRaw));
    const result:WorkspaceIndex={version:1,resources:mergeRecords(base.resources,local.resources,remote.resources,"resources"),collections:mergeRecords(base.collections,local.collections,remote.collections,"collections"),scopes:mergeRecords(base.scopes,local.scopes,remote.scopes,"scopes")};
    for(const c of result.collections)c.members=Object.entries(c.membership??{}).filter(([,m])=>m.present).map(([id])=>id);
    const paths=new Set<string>();
    for(const r of result.resources.filter(r=>!r.deleted)){
      const p=r.path.normalize("NFC").toLowerCase();if(paths.has(p))throw new IndexConflict("Duplicate live resource path "+r.path);paths.add(p);
    }
    for(const c of result.collections.filter(c=>!c.deleted))if(wouldCycle(c.id,c.parent,result.collections))throw new IndexConflict("Organization cycle "+c.id);
    const text=JSON.stringify(result,null,2)+"\n";
    readIndex(text);return {text};
  }catch(e){return {conflict:e instanceof IndexConflict?e.message:"Invalid workspace index"};}
}
