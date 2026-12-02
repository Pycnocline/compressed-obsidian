import {diffArrays} from "diff";
const MAX_TEXT=1024*1024;
type Edit={start:number;end:number;lines:string[]};
const lines=(s:string)=>s.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g)??[];
const same=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((x,i)=>x===b[i]);
function edits(base:string[],next:string[]):Edit[]|undefined{
  const diff=diffArrays(base,next,{timeout:150,maxEditLength:12000});
  if(!diff)return undefined;
  let at=0,current:Edit|undefined;const out:Edit[]=[];
  const finish=()=>{if(current)out.push(current);current=undefined;};
  for(const part of diff){
    if(!part.added&&!part.removed){finish();at+=part.value.length;continue;}
    current??={start:at,end:at,lines:[]};
    if(part.removed){at+=part.value.length;current.end=at;}
    else for(const token of part.value)current.lines.push(token);
  }
  finish();return out;
}
function frontmatterEnd(tokens:string[]){
  if(tokens[0]?.trim()!=="---")return 0;
  for(let i=1;i<tokens.length;i++)if(/^(---|\.\.\.)$/.test(tokens[i]!.trim()))return i+1;
  return tokens.length;
}
function mergeTokens(ancestor:string[],local:string[],remote:string[],collaborative=false){
  const left=edits(ancestor,local),right=edits(ancestor,remote);
  if(!left||!right)return undefined;
  const combined:Edit[]=[];let i=0,j=0;
  while(i<left.length||j<right.length){
    const a=left[i],b=right[j];
    if(!a){combined.push(b!);j++;continue;}
    if(!b){combined.push(a);i++;continue;}
    if(a.start===b.start&&a.end===b.end){
      if(same(a.lines,b.lines)){combined.push(a);i++;j++;continue;}
      if(collaborative&&a.start===a.end){
        // The published insertion precedes the later submission at the same offset.
        combined.push(b,a);i++;j++;continue;
      }
    }
    const overlaps=Math.max(a.start,b.start)<Math.min(a.end,b.end)||
      (a.start===a.end&&a.start>=b.start&&a.start<=b.end)||
      (b.start===b.end&&b.start>=a.start&&b.start<=a.end);
    if(overlaps)return undefined;
    if(a.start<b.start){combined.push(a);i++;}else{combined.push(b);j++;}
  }
  let at=0;const output:string[]=[];
  for(const e of combined){output.push(ancestor.slice(at,e.start).join(""),e.lines.join(""));at=e.end;}
  output.push(ancestor.slice(at).join(""));return output.join("");
}

/** Merge independent changes without modifying line endings or emitting conflict markers.
 * Collaborative sessions can merge independent edits on the same line. */
export function mergeNoteText(base:string,local:string,remote:string,collaborative=false):string|undefined{
  if(local===remote)return local;
  if(base===local)return remote;
  if(base===remote)return local;
  if(Math.max(base.length,local.length,remote.length)>MAX_TEXT||[base,local,remote].some(s=>s.includes("\0")))return undefined;
  const ancestor=lines(base),l=lines(local),r=lines(remote);
  if(Math.max(ancestor.length,l.length,r.length)>40000)return undefined;
  const fm=frontmatterEnd(ancestor),lf=frontmatterEnd(l),rf=frontmatterEnd(r);
  const oldProperties=ancestor.slice(0,fm),localProperties=l.slice(0,lf),remoteProperties=r.slice(0,rf);
  const localChanged=!same(oldProperties,localProperties),remoteChanged=!same(oldProperties,remoteProperties);
  if(localChanged&&remoteChanged&&!same(localProperties,remoteProperties))return undefined;
  const conventional=mergeTokens(ancestor,l,r);
  if(conventional!==undefined||!collaborative)return conventional;
  const body=mergeTokens(Array.from(ancestor.slice(fm).join("")),Array.from(l.slice(lf).join("")),Array.from(r.slice(rf).join("")),true);
  return body===undefined?undefined:(localChanged?localProperties:remoteProperties).join("")+body;
}

// CodeMirror offsets are UTF-16; diff Unicode code points to keep surrogate pairs intact.
export function editorChanges(previous:string,next:string){
  const chars=Array.from(previous);
  let offset=0,last=0;
  return edits(chars,Array.from(next))?.map(e=>{
    offset+=chars.slice(last,e.start).join("").length;
    const from=offset;
    offset+=chars.slice(e.start,e.end).join("").length;
    last=e.end;
    return {from,to:offset,insert:e.lines.join("")};
  });
}
