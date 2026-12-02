/** Stable IDs and sibling subsets keep ordering independent of physical paths,
 * membership, filtering, grouping, and the currently mounted virtual rows. */
export function orderedIds(ids:readonly string[],saved:readonly string[]):string[]{
  const rank=new Map(saved.map((id,i)=>[id,i]));
  return [...new Set(ids)].sort((a,b)=>(rank.get(a)??Infinity)-(rank.get(b)??Infinity)||0);
}
export function replaceOrderSubset(saved:readonly string[],subset:readonly string[],source:string,target:string,after:boolean):string[]|undefined{
  const current=[...new Set(subset)];
  if(source===target||!current.includes(source)||!current.includes(target))return;
  const next=current.filter(id=>id!==source);
  next.splice(next.indexOf(target)+(after?1:0),0,source);
  if(next.every((id,i)=>id===current[i]))return;
  const members=new Set(current),full=[...new Set([...saved,...current])];
  let i=0;
  return full.map(id=>members.has(id)?next[i++]!:id);
}
export function treeOrder<T>(items:readonly T[],key:(item:T)=>string,parent:(item:T)=>string,saved:readonly string[]):T[]{
  const groups=new Map<string,T[]>(),keys=new Set(items.map(key)),visited=new Set<string>();
  for(const item of items){const p=parent(item),group=p&&keys.has(p)?p:"";const siblings=groups.get(group)||[];siblings.push(item);groups.set(group,siblings);}
  const rank=new Map(saved.map((id,i)=>[id,i])),out:T[]=[];
  const visit=(p:string)=>{for(const item of (groups.get(p)||[]).sort((a,b)=>(rank.get(key(a))??Infinity)-(rank.get(key(b))??Infinity)||0)){
    const id=key(item);if(visited.has(id))continue;visited.add(id);out.push(item);visit(id);
  }};
  visit("");return out;
}
