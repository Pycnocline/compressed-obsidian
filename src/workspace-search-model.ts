import {scanMatches,replaceMatches,previousCharacter} from "./regex-scan.ts";
export type SearchMode="all"|"title"|"content";
type Field="all"|"title"|"content"|"tag"|"folder";
export type SearchTerm={field:Field;value:string;negative:boolean};
export type SearchDocument={title:string;aliases:string[];tags:string[];folder:string;content:string};
export const normalizeSearch=(s:string)=>s.normalize("NFKC").toLocaleLowerCase();
export function searchTerms(query:string,mode:SearchMode):SearchTerm[]{
  const terms:SearchTerm[]=[];
  for(const match of query.matchAll(/(-?)(?:(title|content|tag|folder):)?(?:"([^"]+)"|([^\s"]+))/giu)){
    const value=normalizeSearch(match[3]??match[4]??"").trim();
    if(value)terms.push({field:(match[2]?.toLowerCase()??mode) as Field,value,negative:match[1]==="-"});
  }
  return terms;
}
/** Internal storage identifiers are never user-visible search labels. */
const uuid="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const identifier="(?:"+uuid+"|[0-9a-f]{64}(?:-"+uuid+")?)(?:\\.[a-z0-9]{1,16})?";
const storageName=new RegExp("^(?:Compressed(?:%20| )Workspace/(?:notes|assets)/)?"+identifier+"$","i");
const storageToken=new RegExp("(?:Compressed(?:%20| )Workspace/(?:notes|assets)/)?"+identifier+"(?![0-9a-f])","gi");
export function isStorageIdentifier(value:string){return storageName.test(value.trim());}
export function searchBody(markdown:string,resolve?:(name:string)=>string|undefined):string{
  const targetText=(target:string)=>{
    const key=target.trim().split("#")[0]??"";
    return resolve?.(key)??(isStorageIdentifier(key)?"":target);
  };
  const body=markdown.replace(/^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/,"")
    .replace(/!?\[\[([^\]\n]+)\]\]/g,(_whole:string,target:string)=>{
      const split=target.lastIndexOf("|");
      const alias=split>=0?target.slice(split+1):"";
      return alias&&!isStorageIdentifier(alias)?alias:targetText(split>=0?target.slice(0,split):target);
    })
    .replace(/!?\[([^\]\n]*)\]\(([^)\n]+)\)/g,(whole:string,label:string,target:string)=>{
      const key=target.replace(/^<|>$/g,"").split("#")[0]??"";
      const resolved=resolve?.(key);
      return resolved!==undefined||isStorageIdentifier(key)?(!isStorageIdentifier(label)&&label?label:resolved??""):whole;
    })
    ;
  return replaceMatches(body,scanMatches(body,storageToken,match=>!/[0-9a-f]/i.test(previousCharacter(body,match.index))),match=>resolve?.(match[0])??(match[0].includes("/")?"":match[0]));
}
export function searchDocument(doc:SearchDocument,terms:SearchTerm[]){
  if(!terms.length)return null;
  const title=normalizeSearch([doc.title,...doc.aliases].join("\n")),tags=normalizeSearch(doc.tags.join("\n")),folder=normalizeSearch(doc.folder),content=normalizeSearch(doc.content);
  let score=0,at=-1;
  for(const term of terms){
    const {field,value,negative}=term;
    const tagValue=value.replace(/^#/,"");
    const t=(field==="all"||field==="title")&&title.includes(value),g=field==="tag"?doc.tags.some(tag=>{const v=normalizeSearch(tag).replace(/^#/,"");return v===tagValue||v.startsWith(tagValue+"/");}):field==="all"&&tags.includes(tagValue),f=(field==="all"||field==="folder")&&folder.includes(value),i=field==="all"||field==="content"?content.indexOf(value):-1;
    if(negative){if(t||g||f||i>=0)return null;continue;}
    if(!t&&!g&&!f&&i<0)return null;
    score+=t?(normalizeSearch(doc.title)===value?100:title.startsWith(value)?45:30):g?18:f?10:1;
    if(i>=0&&at<0)at=i;
  }
  // NFKC may change character offsets; snippets are for context, not edits.
  const snippet=at<0?"":doc.content.slice(Math.max(0,at-55),Math.min(doc.content.length,at+145)).replace(/\s+/g," ").trim();
  return {score,snippet};
}
