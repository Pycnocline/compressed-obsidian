import {parseNote} from "./note-ast.ts";
import type {Nodes} from "mdast";

// Count visible prose, not the serialization syntax. Preserve inline spaces,
// code, punctuation and link labels; omit YAML, link destinations and markers.
export function noteCountText(markdown:string):string {
  function plain(n:Nodes):string {
    switch(n.type){
      case "yaml":case "definition":case "thematicBreak":case "footnoteDefinition":return "";
      case "obsidianWikiLink":{
        const value=n.value;if(value.startsWith("!"))return "";
        const target=value.slice(2,-2),separator=target.indexOf("|");
        return separator>=0?target.slice(separator+1):target;
      }
      case "image":case "imageReference":return "";
      case "break":return "\n";
      case "html":return n.value.replace(/<!--[^]*?-->/g,"").replace(/<[^>]*>/g,"");
      case "text":case "inlineCode":case "code":return n.value;
      case "footnoteReference":return "";
      default:
        if("children" in n)return n.children.map(plain).join(["root","list","listItem","blockquote","table","tableRow"].includes(n.type)?"\n":"");
        return "";
    }
  }
  try{return plain(parseNote(markdown));}
  catch{return markdown.replace(/^---\r?\n[^]*?\r?\n---(?:\r?\n|$)/,"");}
}
const Segmenter=(Intl as typeof Intl&{Segmenter?:new(locale?:string,options?:{granularity:"grapheme"})=>{segment:(value:string)=>Iterable<unknown>}}).Segmenter;
const segmenter=Segmenter?new Segmenter(undefined,{granularity:"grapheme"}):undefined;
const simpleGraphemeLine=/^[\t \x21-\x7e\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+$/;
export function visibleCharacterCount(text:string):number {
  // Ignore serialization-only line separators and whitespace-only paragraphs.
  // Each displayed grapheme (including spaces inside nonempty lines) counts once.
  let count=0;
  for(const line of text.split(/\r\n|[\n\r\u2028\u2029]/)){
    if(!line.trim())continue;
    if(simpleGraphemeLine.test(line)){count+=line.length;continue;}
    if(segmenter){const it=segmenter.segment(line)[Symbol.iterator]();while(!it.next().done)count++;}
    else{const it=line[Symbol.iterator]();while(!it.next().done)count++;}
  }
  return count;
}
