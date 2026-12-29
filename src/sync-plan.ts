import {
  entriesByPath,
  groupStructuralConflicts,
  INDEX_KEY,
  isVaultNote,
  legacyIdentity,
  planMoves,
  reconcile,
  requiresVersion,
  validateEntries,
  type Change,
  type ConflictChoice,
  type Entry,
} from "./sync-model.ts";
import {pluginKey} from "./sync-plugin-model.ts";

export type DeferredReason="collaboration"|"related-collaboration"|"rename"|"index"|"profile"|"open-or-changed";
export type DeferredDetail={path:string;reason:DeferredReason;direction:"upload"|"download"|"conflict";related?:string;structural:boolean;choice?:ConflictChoice};
export type SyncReport={joining?:boolean;pushed:number;pulled:number;conflicts:Change[];deferred:string[];deferredDetails?:DeferredDetail[];errors:string[];merged:number;followup:boolean};
export type PlannedMove=ReturnType<typeof planMoves>[number];

export const structuralChange=(c:Change)=>!!c.local!==!!c.remote||!!c.local&&!!c.remote&&!!c.local.id&&!!c.remote.id&&c.local.id!==c.remote.id;

export function defer(report:SyncReport,c:Change,reason:DeferredReason,related?:string):void{
  if(report.deferred.includes(c.path))return;
  report.deferred.push(c.path);
  (report.deferredDetails??=[]).push({
    path:c.path,
    reason,
    direction:c.action==="push"?"upload":c.action==="pull"?"download":"conflict",
    related,
    structural:structuralChange(c),
    ...(reason==="collaboration"&&c.local&&c.remote&&!structuralChange(c)?{choice:{path:c.path,local:c.local,remote:c.remote}}:{}),
  });
}

export function computeProtectedPaths(
  allActions:readonly Change[],
  local:readonly Entry[],
  remote:readonly Entry[],
  baseline:readonly Entry[],
  paused:(key:string)=>boolean,
):Map<string,string>{
  const protectedById=new Map<string,string>();
  const identities=(c:Change)=>[c.local?.id,c.remote?.id,c.base?.id].filter((x):x is string=>!!x);
  for(const c of allActions){
    if(paused(c.path)){
      for(const id of identities(c))protectedById.set(id,c.path);
    }
  }
  const protectedPaths=new Map<string,string>();
  for(const c of allActions){
    const owner=paused(c.path)?c.path:identities(c).map(id=>protectedById.get(id)).find(Boolean);
    if(owner)protectedPaths.set(c.path,owner);
  }
  // Also fence legacy hash-only moves and related rename conflicts.
  if(protectedPaths.size){
    const provisional=allActions.map(c=>({...c}));
    const pairs=planMoves(provisional);
    groupStructuralConflicts(provisional,[...local],[...remote]);
    const edges=new Map<string,Set<string>>();
    const connect=(a:string,b:string)=>{
      const add=(x:string,y:string)=>{
        const neighbors=edges.get(x)??new Set<string>();
        neighbors.add(y);
        edges.set(x,neighbors);
      };
      add(a,b);
      add(b,a);
    };
    for(const m of pairs)connect(m.old.path,m.next.path);
    for(const c of provisional){
      if(c.related)connect(c.path,c.related);
      if(c.group&&c.group!==c.path)connect(c.path,c.group);
    }
    const queue=[...protectedPaths.keys()];
    for(let i=0;i<queue.length;i++){
      const path=queue[i]!,owner=protectedPaths.get(path)!;
      for(const other of edges.get(path)??[]){
        if(!protectedPaths.has(other)){
          protectedPaths.set(other,owner);
          queue.push(other);
        }
      }
    }
  }
  // Permit initial publication of a brand-new local note so other clients can
  // discover and open its room, without ever overwriting remote or baseline entries.
  const l=entriesByPath([...local]);
  const knownIds=new Set([...remote,...baseline].flatMap(e=>e.id?[e.id]:[]));
  const knownHashes=new Set(baseline.filter(e=>!e.id&&!l.has(e.path)).map(e=>e.hash));
  const relatedOwners=new Set([...protectedPaths].filter(([path,owner])=>path!==owner).map(([,owner])=>owner));
  for(const c of allActions){
    if(
      protectedPaths.get(c.path)===c.path&&
      c.action==="push"&&
      isVaultNote(c.path)&&
      c.local&&
      !c.remote&&
      !c.base&&
      !!c.local.id&&
      !knownIds.has(c.local.id)&&
      !knownHashes.has(c.local.hash)&&
      !relatedOwners.has(c.path)
    ){
      protectedPaths.delete(c.path);
    }
  }
  return protectedPaths;
}

export async function planSyncActions(params:{
  local:Entry[];
  remote:Entry[];
  baseline:Entry[];
  include:(path:string)=>boolean;
  paused:(key:string)=>boolean;
  interrupted:(key:string)=>boolean;
  report:SyncReport;
}):Promise<{actions:Change[];byPath:Map<string,Change>;moves:PlannedMove[]}>{
  const {local,remote,baseline,include,paused,interrupted,report}=params;
  const allActions=reconcile(local,remote,baseline,include);
  // A file chosen over an old room starts an independent CRDT lineage.
  // Preserve its generation on ordinary edits so stale writers cannot overwrite it.
  for(const c of allActions){
    if(c.local&&c.remote?.room&&c.local.id===c.remote.id)c.local.room=c.remote.room;
    if(c.base&&c.remote&&c.remote.room!==c.base.room&&c.action==="push"){
      c.action="conflict";
      c.reason="Collaboration room changed";
    }
  }
  const protectedPaths=computeProtectedPaths(allActions,local,remote,baseline,paused);
  for(const c of allActions){
    const owner=protectedPaths.get(c.path);
    if(owner&&(c.action!=="equal"||interrupted(c.path)&&!!(c.local||c.remote))){
      defer(report,c,owner===c.path?"collaboration":"related-collaboration",owner===c.path?undefined:owner);
    }
  }
  const protectedStructure=report.deferredDetails?.find(d=>d.structural);
  const protectedRename=report.deferredDetails?.find(d=>d.reason==="related-collaboration");
  const actions=allActions.filter(c=>{
    if(protectedPaths.has(c.path))return false;
    if(c.path===INDEX_KEY&&c.action!=="equal"&&protectedStructure){
      defer(report,c,"index",protectedStructure.path);
      return false;
    }
    if(protectedRename&&c.action==="push"&&c.remote&&isVaultNote(c.path)){
      defer(report,c,"rename",protectedRename.related??protectedRename.path);
      return false;
    }
    return true;
  });
  // Reconcile pre-identity checkpoints on the first explicit move.
  const newIds=new Set<string>();
  for(const c of actions){
    if(c.base)continue;
    if(c.local?.id)newIds.add(c.local.id);
    if(c.remote?.id)newIds.add(c.remote.id);
  }
  for(const c of actions){
    if(!c.base||c.base.id||!isVaultNote(c.path)||(c.local&&c.remote))continue;
    const id=await legacyIdentity(c.path,c.base.hash);
    if(newIds.has(id))c.base={...c.base,id};
  }
  const plannedMoves=planMoves(actions);
  const groups=groupStructuralConflicts(actions,local,remote);
  const byPath=new Map(actions.map(c=>[c.path,c]));
  // A collision with a protected or excluded path must not be resolved by deleting the other side.
  for(const group of groups){
    if(group.some(path=>!byPath.has(path))){
      const blocker=group.find(path=>!byPath.has(path));
      for(const path of group){
        const c=byPath.get(path);
        if(c){
          defer(report,c,"rename",blocker);
          c.action="equal";
          c.reason="postponed-for-rename";
          c.group=undefined;
          c.related=undefined;
        }
      }
    }
  }
  const moves=plannedMoves.filter(m=>m.old.action===m.direction&&m.next.action===m.direction);
  return {actions,byPath,moves};
}

export function applyStructuralPostponements(
  actions:Change[],
  byPath:Map<string,Change>,
  report:SyncReport,
  resolutionPath?:string,
):void{
  const structuralBlocker=actions.find(c=>c.path!==INDEX_KEY&&c.path.startsWith("vault/")&&c.action==="conflict"&&(structuralChange(c)||!!c.group));
  const deferredStructure=report.deferredDetails?.find(d=>d.path.startsWith("vault/")&&d.structural);
  const blockIndex=structuralBlocker?.path??deferredStructure?.path;
  if(blockIndex){
    const c=byPath.get(INDEX_KEY);
    if(c&&c.action!=="equal"&&!c.group&&resolutionPath!==INDEX_KEY&&!c.invalid?.length&&!(c.action==="conflict"&&(!c.local||!c.remote))){
      defer(report,c,"index",blockIndex);
      c.action="equal";
      c.reason="postponed-for-rename";
    }
  }
  for(const c of actions){
    const p=pluginKey(c.path);
    if(!p||c.action==="equal")continue;
    const metadata=byPath.get("profiles/"+p.id+"/metadata.json");
    const settings=byPath.get("profiles/"+p.id+"/settings.json");
    const chosen=resolutionPath===c.path;
    if(!chosen&&((p.kind==="settings"&&metadata?.action==="conflict")||(p.kind==="metadata"&&c.action!=="conflict"&&settings?.action==="conflict"))){
      defer(report,c,"profile",p.kind==="settings"?metadata?.path:settings?.path);
      c.action="equal";
      c.reason="postponed-for-rename";
    }
  }
  for(const c of actions){
    if(c.action==="equal"&&c.reason!=="postponed-for-rename"&&c.local?.id&&c.remote&&!c.remote.id)c.action="push";
  }
}

export function finalizeActionPlan(
  actions:Change[],
  moves:PlannedMove[],
  local:Entry[],
  remoteEntries:Entry[],
  report:SyncReport,
):{pushes:Change[];pulls:Change[];finalEntries:Entry[];hasRemoteMove:boolean}{
  const target=entriesByPath(remoteEntries);
  const l=entriesByPath(local);
  const coupledConflict=actions.find(c=>c.action==="conflict"&&c.related);
  if(coupledConflict){
    const moving=new Set(moves.flatMap(m=>[m.old.path,m.next.path]));
    const localIds=new Set(local.flatMap(e=>e.id?[e.id]:[]));
    for(const c of actions){
      if(c.action!=="push"&&c.action!=="pull")continue;
      if(c.action==="pull"&&!c.local&&!c.base&&c.remote&&c.path!==INDEX_KEY&&c.path.startsWith("vault/")&&!moving.has(c.path)&&(!c.remote.id||!localIds.has(c.remote.id)))continue;
      defer(report,c,c.path===INDEX_KEY?"index":"rename",coupledConflict.path);
      c.action="equal";
      c.reason="postponed-for-rename";
    }
  }
  for(const c of actions){
    if(requiresVersion(c.path)&&((c.action==="push"&&!c.local)||(c.action==="pull"&&!c.remote)))c.action="conflict";
    if(c.action==="conflict")report.conflicts.push(c);
    else if(c.action==="push"){
      if(c.local)target.set(c.path,c.local);
      else target.delete(c.path);
    }
  }
  const hasRemoteMove=moves.some(m=>m.direction==="pull");
  if(hasRemoteMove){
    for(const c of actions.filter(c=>c.action==="push")){
      c.action="equal"; // postpone without acknowledging stale bytes
      if(c.remote)target.set(c.path,c.remote);
      else target.delete(c.path);
      c.reason="postponed-for-rename";
      report.followup=true;
    }
  }
  const finalEntries=validateEntries([...target.values()]);
  // Check the resulting local namespace too, rejecting case/folder collisions before any upload or write.
  const resulting=new Map(l);
  for(const c of actions){
    if(c.action==="pull"){
      if(c.remote)resulting.set(c.path,c.remote);
      else resulting.delete(c.path);
    }
  }
  validateEntries([...resulting.values()]);
  return {
    pushes:actions.filter(c=>c.action==="push"),
    pulls:actions.filter(c=>c.action==="pull"),
    finalEntries,
    hasRemoteMove,
  };
}
