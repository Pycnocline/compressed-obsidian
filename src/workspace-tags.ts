import {isRecord,isList,optionalRecord} from "./data-validation.ts";
import {scanMatches,previousCharacter} from "./regex-scan";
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
      const fm:unknown=parseYaml(node.value);if(isRecord(fm))for(const tag of tagValues(fm.tags,fm.tag))tags.add(tag);
      return false;
    }
    if(["code","inlineCode","html","definition","image","imageReference","link","linkReference","obsidianWikiLink"].includes(node.type))return false;
    if(node.type==="text"){
      const start=node.position?.start.offset,end=node.position?.end.offset;
      if(start===undefined||end===undefined)return;
      const raw=source.slice(start,end).replace(/%%[^]*?%%/g,"");
      for(const match of scanMatches(raw,/#([\p{L}\p{N}_\-/]+)/gu,match=>!/[\\\p{L}\p{N}_#/]/u.test(previousCharacter(raw,match.index))))for(const tag of tagValues(match[1]))tags.add(tag);
    }
  });
  return [...tags];
}

/** Add only the missing tags to the current note; leave its body unchanged.
 * Keep unrecognized property values instead of silently dropping them. */
export function addSourceTags(source:string,missing:string[]):string{
  if(!missing.length)return source;
  return editSourceProperties(source,fm=>{
    const old=isList(fm.tags)?fm.tags:fm.tags==null?[]:[fm.tags];
    const tags=tagValues(fm.tags,fm.tag),known=new Set(tags.map(t=>t.toLocaleLowerCase()));
    const added=missing.filter(t=>!known.has(t.toLocaleLowerCase())).map(t=>t.replace(/^#/,""));
    if(!added.length)return false;
    fm.tags=[...old,...added];
  });
}

export function editSourceProperties(source:string,edit:(fm:Record<string,unknown>)=>false|void):string{
  const yaml=parseNote(source).children.find(n=>n.type==="yaml");
  const properties:unknown=yaml?parseYaml(yaml.value):{};
  if(properties!=null&&!isRecord(properties))throw Error("Invalid note properties");
  const fm={...optionalRecord(properties)};
  if(edit(fm)===false)return source;
  const body="---\n"+stringifyYaml(fm).trimEnd()+"\n---";
  if(!yaml)return body+"\n\n"+source;
  const from=yaml.position?.start.offset,to=yaml.position?.end.offset;
  if(from===undefined||to===undefined)throw Error("Cannot locate note properties");
  return applySourceEdits(source,[{from,to,text:body}]);
}

export function propertySourceTags(source:string):string[]{
  const yaml=parseNote(source).children.find(n=>n.type==="yaml");if(!yaml)return [];
  const fm:unknown=parseYaml(yaml.value);return isRecord(fm)?tagValues(fm.tags,fm.tag):[];
}
/** Edit YAML tags without replacing Markdown prose or dropping unrelated
 * properties. Inline body tags remain untouched. */
export function editSourceTag(source:string,tag:string,remove=false):string{
  const normalized=tagValues(tag);
  if(normalized.length!==1||normalized[0]!==("#"+tag.trim().replace(/^#+/,"")))throw Error("Invalid tag");
  const wanted=normalized[0],same=(a:string)=>a.toLocaleLowerCase()===wanted.toLocaleLowerCase();
  if(!remove)return addSourceTags(source,[wanted]);
  const yaml=parseNote(source).children.find(n=>n.type==="yaml");if(!yaml)return source;
  const properties:unknown=parseYaml(yaml.value);
  if(!isRecord(properties))throw Error("Invalid note properties");
  let changed=false;
  for(const key of ["tags","tag"]){
    if(!(key in properties))continue;
    const value=properties[key],values=isList(value)?value:[value],remaining:unknown[]=[];
    for(const item of values){
      const parsed=tagValues(item);
      if(!parsed.some(same)){remaining.push(item);continue;}
      changed=true;remaining.push(...parsed.filter(t=>!same(t)).map(t=>t.slice(1)));
    }
    if(remaining.length)properties[key]=remaining;else delete properties[key];
  }
  if(!changed)return source;
  const from=yaml.position?.start.offset,to=yaml.position?.end.offset;
  if(from===undefined||to===undefined)throw Error("Cannot locate note properties");
  return applySourceEdits(source,[{from,to,text:"---\n"+stringifyYaml(properties).trimEnd()+"\n---"}]);
}
