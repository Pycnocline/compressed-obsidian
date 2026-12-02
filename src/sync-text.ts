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
    else current.lines.push(...part.value);
  }
  finish();return out;
}
function frontmatterEnd(tokens:string[]){
  if(tokens[0]?.trim()!=="---")return 0;
  for(let i=1;i<tokens.length;i++)if(/^(---|\.\.\.)$/.test(tokens[i]!.trim()))return i+1;
  return tokens.length;
}
/** Conservative line-based three-way merge. Keep original line terminators
 * and refuse overlapping edits, ambiguous insertions, or concurrent changes
 * to YAML frontmatter. Never emit conflict markers into a live note. */
export function mergeNoteText(base:string,local:string,remote:string):string|undefined{
  if(local===remote)return local;
  if(base===local)return remote;
  if(base===remote)return local;
  if(Math.max(base.length,local.length,remote.length)>MAX_TEXT||[base,local,remote].some(s=>s.includes("\0")))return undefined;
  const ancestor=lines(base),l=lines(local),r=lines(remote);
  if(Math.max(ancestor.length,l.length,r.length)>40000)return undefined;
  const fm=frontmatterEnd(ancestor),lf=frontmatterEnd(l),rf=frontmatterEnd(r);
  if(!same(ancestor.slice(0,fm),l.slice(0,lf))&&!same(ancestor.slice(0,fm),r.slice(0,rf))&&!same(l.slice(0,lf),r.slice(0,rf)))return undefined;
  const left=edits(ancestor,l),right=edits(ancestor,r);
  if(!left||!right)return undefined;
  const combined:Edit[]=[];let i=0,j=0;
  while(i<left.length||j<right.length){
    const a=left[i],b=right[j];
    if(!a){combined.push(b!);j++;continue;}
    if(!b){combined.push(a);i++;continue;}
    if(a.start===b.start&&a.end===b.end&&same(a.lines,b.lines)){combined.push(a);i++;j++;continue;}
    // An insertion at the beginning/end of another edit may change its
    // meaning. Refuse ambiguous boundary insertions too.
    const overlaps=Math.max(a.start,b.start)<Math.min(a.end,b.end)||
      (a.start===a.end&&a.start>=b.start&&a.start<=b.end)||
      (b.start===b.end&&b.start>=a.start&&b.start<=a.end);
    if(overlaps)return undefined;
    if(a.start<b.start){combined.push(a);i++;}else{combined.push(b);j++;}
  }
  let at=0;const output:string[]=[];
  for(const e of combined){output.push(...ancestor.slice(at,e.start),...e.lines);at=e.end;}
  output.push(...ancestor.slice(at));return output.join("");
}
