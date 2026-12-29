export const cardKinds=["new","daily","search","workspace","gemini","recent","projects","shortcuts","command","resource","collection"] as const;
export type CardKind=typeof cardKinds[number];
export interface DashboardCard {id:string;kind:CardKind;title:string;target:string;wide:boolean}
export const defaultCards:DashboardCard[]=[
  {id:"new",kind:"new",title:"",target:"",wide:false},
  {id:"daily",kind:"daily",title:"",target:"",wide:false},
  {id:"search",kind:"search",title:"",target:"",wide:false},
  {id:"workspace",kind:"workspace",title:"",target:"",wide:false},
  {id:"recent",kind:"recent",title:"",target:"",wide:true},
  {id:"projects",kind:"projects",title:"",target:"",wide:true},
];
export function readCards(raw:unknown):DashboardCard[]{
  if(!Array.isArray(raw))return defaultCards.map(x=>({...x}));
  const ids=new Set<string>(),cards:DashboardCard[]=[];
  for(const item of raw.slice(0,100)){
    if(!item||typeof item!=="object")continue;
    const c=item as Record<string,unknown>;
    if(typeof c.id!=="string"||!c.id||c.id.length>100||ids.has(c.id)||!cardKinds.includes(c.kind as CardKind))continue;
    const kind=c.kind as CardKind,target=typeof c.target==="string"?c.target.slice(0,4096):"";
    if(["command","resource","collection"].includes(kind)&&!target)continue;
    ids.add(c.id);cards.push({id:c.id,kind,title:typeof c.title==="string"?c.title.slice(0,240):"",target,wide:c.wide===true});
  }
  return cards;
}
export function moveCard(cards:DashboardCard[],id:string,offset:-1|1):DashboardCard[]{
  const next=[...cards],i=next.findIndex(c=>c.id===id),j=i+offset;
  if(i>=0&&j>=0&&j<next.length)[next[i],next[j]]=[next[j]!,next[i]!];
  return next;
}
export const dayKey=(date:Date)=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
