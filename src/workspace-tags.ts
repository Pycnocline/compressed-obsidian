import {parseYaml,stringifyYaml} from "obsidian";
import {parseNote,visitNote,applySourceEdits} from "./note-ast";

export function tagValues(...values:unknown[]):string[]{
  const tags=new Set<string>();
  const add=(value:unknown)=>{
    if(Array.isArray(value)){value.forEach(add);return;}
    if(typeof value!=="string")return;
    for(const raw of value.split(/[\s,]+/)){
      const tag=raw.replace(/^#+/,"");
      if(tag&&/^[\p{L}\p{N}_\-/]+$/u.test(tag)&&/[\p{L}_\-/]/u.test(tag))tags.add("#"+tag);
    }
  };
  values.forEach(add);return [...tags];
}

/** Read Markdown tags from parsed prose and YAML, not fenced code, escaped
 * hashes, link destinations or comment/HTML payloads. Used for verified
 * recovery copies, which Obsidian intentionally does not index. */
export function sourceTags(source:string):string[]{
  const tags=new Set<string>();
  visitNote(parseNote(source),node=>{
    if(node.type==="yaml"){
      const fm=parseYaml(node.value);if(fm&&typeof fm==="object"&&!Array.isArray(fm))for(const tag of tagValues(fm.tags,fm.tag))tags.add(tag);
      return false;
    }
    if(["code","inlineCode","html","definition","image","imageReference","link","linkReference","obsidianWikiLink"].includes(node.type))return false;
    if(node.type==="text"){
      const start=node.position?.start.offset,end=node.position?.end.offset;
      if(start===undefined||end===undefined)return;
      const raw=source.slice(start,end).replace(/%%[^]*?%%/g,"");
      for(const match of raw.matchAll(/(?<![\\\p{L}\p{N}_#\/])#([\p{L}\p{N}_\-/]+)/gu))for(const tag of tagValues(match[1]))tags.add(tag);
    }
  });
  return [...tags];
}

/** Add only the missing tags to the current note; leave its body unchanged.
 * Keep unrecognized property values instead of silently dropping them. */
export function addSourceTags(source:string,missing:string[]):string{
  if(!missing.length)return source;
  const yaml=parseNote(source).children.find(n=>n.type==="yaml");
  const properties=yaml?parseYaml(yaml.value):{};
  if(properties!=null&&(typeof properties!=="object"||Array.isArray(properties)))throw Error("Invalid note properties");
  const fm={...(properties||{})},old=Array.isArray(fm.tags)?fm.tags:fm.tags==null?[]:[fm.tags];
  const tags=tagValues(fm.tags,fm.tag),known=new Set(tags.map(t=>t.toLocaleLowerCase()));
  const added=missing.filter(t=>!known.has(t.toLocaleLowerCase())).map(t=>t.replace(/^#/,""));
  if(!added.length)return source;
  fm.tags=[...old,...added];
  const body="---\n"+stringifyYaml(fm).trimEnd()+"\n---";
  if(!yaml)return body+"\n\n"+source;
  const from=yaml.position?.start.offset,to=yaml.position?.end.offset;
  if(from===undefined||to===undefined)throw Error("Cannot locate note properties");
  return applySourceEdits(source,[{from,to,text:body}]);
}
