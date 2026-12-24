import * as Y from "yjs";
import {Awareness,applyAwarenessUpdate,encodeAwarenessUpdate} from "y-protocols/awareness";
import {randomBytes,randomUUID} from "node:crypto";
import {ConflictError,deriveRoomCrypto,sha256Hex} from "./vault-crypto.mjs";

const PROJECTION_MAP="compressed-markdown-projections-v1";
const DECORATOR_UPDATE_MAP="compressed-decorator-updates-v2";
const DECORATOR_BASE="__cw_decorator_base";
const DECORATOR_ID="__cw_decorator_id";

const IS_BOLD=1;
const IS_ITALIC=2;
const IS_STRIKETHROUGH=4;
const IS_CODE=16;
const IS_HIGHLIGHT=128;

const DECORATOR_FIELDS={
  table:["__mdastNode"],
  codeblock:["__code","__language","__meta"],
  frontmatter:["__yaml"],
  image:["__src","__altText","__title","__width","__height","__rest"],
  directive:["__mdastNode"],
  "mdx-jsx":["__mdastNode"],
  "compressed-wiki-link":["raw"],
  "compressed-markdown-embed":["image"],
};

const ATOMIC_STRINGS=new Set(["type","name","url","src","lang","language","__language","__src","__width","__height","align"]);

export const normalizeProjection=value=>String(value??"").replace(/\r\n?/g,"\n").trimEnd();
export const projectionHash=value=>sha256Hex(normalizeProjection(value));

const plainObj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const childArray=v=>Array.isArray(v)?v.filter(plainObj):[];

function normalizeField(value){
  if(value===undefined||value===null||typeof value==="boolean"||typeof value==="string")return value;
  if(typeof value==="number")return Number.isFinite(value)?value:null;
  if(Array.isArray(value))return value.map(v=>normalizeField(v)??null);
  if(typeof value!=="object")return null;
  const out={};
  for(const k of Object.keys(value).sort()){
    if(["position","__cacheKey","__proto__","constructor","prototype"].includes(k))continue;
    const norm=normalizeField(value[k]);
    if(norm!==undefined)out[k]=norm;
  }
  return out;
}

function shareField(value,key=""){
  if(typeof value==="string"&&!ATOMIC_STRINGS.has(key)){
    const text=new Y.Text();
    if(value)text.insert(0,value);
    return text;
  }
  if(Array.isArray(value)){
    const arr=new Y.Array();
    if(value.length)arr.insert(0,value.map(v=>shareField(v,key)));
    return arr;
  }
  if(plainObj(value)){
    const map=new Y.Map();
    for(const k of Object.keys(value).sort()){
      if(value[k]!==undefined)map.set(k,shareField(value[k],k));
    }
    return map;
  }
  return value??null;
}

function readSharedField(value){
  if(value instanceof Y.Text)return value.toJSON();
  if(value instanceof Y.Map){
    const out={};
    for(const [k,v] of [...value.entries()].sort(([a],[b])=>a.localeCompare(b)))out[k]=readSharedField(v);
    return out;
  }
  if(value instanceof Y.Array)return value.toArray().map(readSharedField);
  return normalizeField(value);
}

function tokensFromMdast(nodes,marks={}){
  const result=[];
  for(const node of nodes){
    const type=node.type;
    if(type==="text"||type==="inlineCode"){
      for(const ch of typeof node.value==="string"?node.value:""){
        result.push({value:ch,marks:type==="inlineCode"?{...marks,code:true}:marks});
      }
    }else if(type==="strong"||type==="emphasis"||type==="delete"){
      result.push(...tokensFromMdast(childArray(node.children),{...marks,[type]:true}));
    }else if(type==="link"){
      result.push(...tokensFromMdast(childArray(node.children),{...marks,link:{url:node.url??"",title:node.title??null}}));
    }else{
      result.push({value:node,marks});
    }
  }
  return result;
}

function insertTokens(yText,index,values){
  let buf="",marks={};
  const markEq=(a,b)=>JSON.stringify(normalizeField(a))===JSON.stringify(normalizeField(b));
  const flush=()=>{if(buf){yText.insert(index,buf,marks);index+=buf.length;buf="";}};
  for(const t of values){
    if(typeof t.value!=="string"){flush();yText.insertEmbed(index,t.value,t.marks);index++;continue;}
    if(!markEq(marks,t.marks)){flush();marks=t.marks;}
    buf+=t.value;
  }
  flush();
}

function tableCellMarkdown(yText){
  let out="";
  const delta=yText.toDelta();
  for(const part of Array.isArray(delta)?delta:[]){
    if(!part||typeof part!=="object")continue;
    const attrs=plainObj(part.attributes)?part.attributes:{};
    let text="";
    if(typeof part.insert==="string")text=part.insert;
    else if(plainObj(part.insert)&&typeof part.insert.value==="string")text=part.insert.value;
    if(!text)continue;
    if(attrs.code)text="`"+text+"`";
    if(attrs.delete)text="~~"+text+"~~";
    if(attrs.strong)text="**"+text+"**";
    if(attrs.emphasis)text="*"+text+"*";
    if(plainObj(attrs.link)&&typeof attrs.link.url==="string")text="["+text+"]("+attrs.link.url+")";
    out+=text;
  }
  return out.replace(/\r?\n/g," ").replace(/\|/g,"\\|");
}

function buildDecoratorSubDoc(type,el,updatesMap){
  const names=DECORATOR_FIELDS[type];
  if(!names)return null;
  const stored=el.getAttribute(DECORATOR_ID);
  let id=typeof stored==="string"&&/^\d+:\d+$/.test(stored)?stored:"";
  if(!id){
    try{
      const rel=Y.createRelativePositionFromTypeIndex(el,0).type;
      if(rel)id=rel.client+":"+rel.clock;
    }catch{}
  }
  const rawBase=el.getAttribute(DECORATOR_BASE);
  const base={};
  if(typeof rawBase==="string"){
    try{
      const parsed=JSON.parse(rawBase);
      if(plainObj(parsed)){
        for(const name of names){
          const v=normalizeField(parsed[name]);
          if(v!==undefined)base[name]=v;
        }
      }
    }catch{}
  }else{
    for(const name of names){
      const v=normalizeField(el.getAttribute(name));
      if(v!==undefined)base[name]=v;
    }
    if(type==="codeblock"&&base.__code===undefined)base.__code="";
  }

  const seed=new Y.Doc();
  seed.clientID=0;
  seed.transact(()=>{
    const props=seed.getMap("properties");
    for(const k of Object.keys(base).sort()){
      if(type==="table"&&k==="__mdastNode"){
        const table=plainObj(base[k])?base[k]:{};
        const cells=childArray(table.children).map(row=>childArray(row.children));
        const r=cells.map((_,i)=>"r"+i);
        const c=(cells[0]??[]).map((_,i)=>"c"+i);
        const rowsArr=seed.getArray("rows");
        const colsArr=seed.getArray("cols");
        const alignMap=seed.getMap("alignment");
        if(r.length)rowsArr.insert(0,r);
        if(c.length)colsArr.insert(0,c);
        for(let i=0;i<r.length;i++){
          for(let j=0;j<c.length;j++){
            insertTokens(seed.getText("cell:"+r[i]+":"+c[j]),0,tokensFromMdast(childArray(cells[i]?.[j]?.children)));
          }
        }
        const marks=Array.isArray(table.align)?table.align:[];
        marks.forEach((m,i)=>{if(c[i]&&m!==null&&m!==undefined)alignMap.set(c[i],m);});
      }else if(base[k]!==undefined){
        props.set(k,shareField(base[k],k));
      }
    }
  });
  const subDoc=new Y.Doc();
  Y.applyUpdate(subDoc,Y.encodeStateAsUpdate(seed));
  seed.destroy();
  if(id&&updatesMap){
    const prefix=id+"/";
    for(const [k,v] of updatesMap.entries()){
      if(typeof k==="string"&&k.startsWith(prefix)&&v instanceof Uint8Array){
        try{Y.applyUpdate(subDoc,v,"remote");}catch{}
      }
    }
  }
  return {id,subDoc,props:subDoc.getMap("properties")};
}

function readDecoratorMarkdown(el,updatesMap){
  const type=el.getAttribute("__type");
  if(type==="horizontalrule"||type==="thematicbreak")return "---";
  const built=buildDecoratorSubDoc(type,el,updatesMap);
  if(!built)return "";
  try{
    const {subDoc,props}=built;
    if(type==="frontmatter"){
      const yaml=String(readSharedField(props.get("__yaml"))??"");
      return "---\n"+yaml.replace(/\n$/,"")+"\n---";
    }
    if(type==="codeblock"){
      const code=String(readSharedField(props.get("__code"))??"");
      const lang=String(readSharedField(props.get("__language"))??"");
      const meta=String(readSharedField(props.get("__meta"))??"").trim();
      const fence=code.includes("```")?"````":"```";
      return fence+lang+(meta?" "+meta:"")+"\n"+code+"\n"+fence;
    }
    if(type==="table"){
      const rows=[...new Set(subDoc.getArray("rows").toArray())];
      const cols=[...new Set(subDoc.getArray("cols").toArray())];
      const alignMap=subDoc.getMap("alignment");
      if(!rows.length||!cols.length)return "";
      const renderRow=r=>"| "+cols.map(c=>tableCellMarkdown(subDoc.getText("cell:"+r+":"+c))).join(" | ")+" |";
      const lines=[renderRow(rows[0])];
      lines.push("| "+cols.map(c=>{
        const a=alignMap.get(c);
        if(a==="center")return ":---:";
        if(a==="right")return "---:";
        if(a==="left")return ":---";
        return "---";
      }).join(" | ")+" |");
      for(let i=1;i<rows.length;i++)lines.push(renderRow(rows[i]));
      return lines.join("\n");
    }
    if(type==="image"){
      const src=String(readSharedField(props.get("__src"))??"");
      const alt=String(readSharedField(props.get("__altText"))??"");
      const title=String(readSharedField(props.get("__title"))??"");
      return "!["+alt+"]("+src+(title?' "'+title+'"':"")+")";
    }
    if(type==="compressed-wiki-link"){
      return String(readSharedField(props.get("raw"))??"");
    }
    if(type==="compressed-markdown-embed"){
      const img=readSharedField(props.get("image"));
      if(plainObj(img))return "!["+(img.alt??"")+"]("+(img.url??"")+")";
      return "";
    }
    return "";
  }finally{
    built.subDoc.destroy();
  }
}

function wrapInlineFormat(text,format){
  if(!text||!format)return text;
  let out=text;
  if(format&IS_CODE)return "`"+out+"`";
  if(format&IS_HIGHLIGHT)out="=="+out+"==";
  if(format&IS_STRIKETHROUGH)out="~~"+out+"~~";
  if(format&IS_BOLD)out="**"+out+"**";
  if(format&IS_ITALIC)out="*"+out+"*";
  return out;
}

function readInlineDelta(xmlText,updatesMap){
  const delta=xmlText.toDelta();
  let out="";
  let currentFormat=0;
  for(const part of delta){
    if(typeof part.insert==="string"){
      out+=wrapInlineFormat(part.insert,currentFormat);
    }else if(part.insert instanceof Y.Map){
      const t=part.insert.get("__type");
      if(t==="linebreak"){
        out+="\n";
        currentFormat=0;
      }else{
        currentFormat=Number(part.insert.get("__format")??0)||0;
      }
    }else if(part.insert instanceof Y.XmlText){
      const t=part.insert.getAttribute("__type");
      if(t==="link"||t==="autolink"){
        const url=String(part.insert.getAttribute("__url")??"");
        const inner=readInlineDelta(part.insert,updatesMap);
        out+="["+inner+"]("+url+")";
      }else{
        out+=readInlineDelta(part.insert,updatesMap);
      }
      currentFormat=0;
    }else if(part.insert instanceof Y.XmlElement){
      out+=readDecoratorMarkdown(part.insert,updatesMap);
      currentFormat=0;
    }
  }
  return out;
}

function readBlockMarkdown(item,updatesMap,indent=0){
  if(item instanceof Y.XmlElement){
    return readDecoratorMarkdown(item,updatesMap);
  }
  if(!(item instanceof Y.XmlText))return "";
  const type=item.getAttribute("__type");
  if(type==="heading"){
    const tag=String(item.getAttribute("__tag")??"h1");
    const level=Math.max(1,Math.min(6,Number(tag.slice(1))||1));
    return "#".repeat(level)+" "+readInlineDelta(item,updatesMap);
  }
  if(type==="quote"){
    const text=readInlineDelta(item,updatesMap);
    return text.split("\n").map(line=>"> "+line).join("\n");
  }
  if(type==="list"){
    const listType=String(item.getAttribute("__listType")??"bullet");
    const start=Number(item.getAttribute("__start")??1)||1;
    const lines=[];
    let num=start;
    for(const part of item.toDelta()){
      if(!(part.insert instanceof Y.XmlText))continue;
      const li=part.insert;
      if(li.getAttribute("__type")!=="listitem")continue;
      const nestedList=li.toDelta().find(d=>d.insert instanceof Y.XmlText&&d.insert.getAttribute("__type")==="list");
      const prefix="  ".repeat(indent);
      if(nestedList&&li.toDelta().every(d=>d.insert===nestedList.insert)){
        lines.push(readBlockMarkdown(nestedList.insert,updatesMap,indent+1));
        continue;
      }
      let marker;
      if(listType==="number")marker=(num++)+". ";
      else if(listType==="check")marker=li.getAttribute("__checked")?"- [x] ":"- [ ] ";
      else marker="- ";
      const textParts=[];
      for(const d of li.toDelta()){
        if(d.insert instanceof Y.XmlText&&d.insert.getAttribute("__type")==="list"){
          textParts.push("\n"+readBlockMarkdown(d.insert,updatesMap,indent+1));
        }else if(typeof d.insert==="string"){
          textParts.push(d.insert);
        }else if(d.insert instanceof Y.Map){
          if(d.insert.get("__type")==="linebreak")textParts.push("\n");
        }else if(d.insert instanceof Y.XmlText){
          const ct=d.insert.getAttribute("__type");
          if(ct==="link"||ct==="autolink"){
            textParts.push("["+readInlineDelta(d.insert,updatesMap)+"]("+String(d.insert.getAttribute("__url")??"")+")");
          }else{
            textParts.push(readInlineDelta(d.insert,updatesMap));
          }
        }else if(d.insert instanceof Y.XmlElement){
          textParts.push(readDecoratorMarkdown(d.insert,updatesMap));
        }
      }
      // Preserve inline formatting inside list items when no nested list interferes.
      const hasNested=li.toDelta().some(d=>d.insert instanceof Y.XmlText&&d.insert.getAttribute("__type")==="list");
      const body=hasNested?textParts.join(""):readInlineDelta(li,updatesMap);
      lines.push(prefix+marker+body);
    }
    return lines.join("\n");
  }
  return readInlineDelta(item,updatesMap);
}

function rootItems(doc){
  const root=doc.get("root",Y.XmlText);
  const items=[];
  for(const part of root.toDelta()){
    if(part.insert instanceof Y.XmlText||part.insert instanceof Y.XmlElement){
      items.push(part.insert);
    }
  }
  return items;
}

export function yDocToMarkdown(doc){
  const updatesMap=doc.getMap(DECORATOR_UPDATE_MAP);
  const blocks=rootItems(doc).map(item=>readBlockMarkdown(item,updatesMap));
  return blocks.join("\n\n");
}

function appendTextNode(parent,offset,text,format=0){
  const map=new Y.Map();
  parent.insertEmbed(offset,map);
  map.set("__type","text");
  map.set("__format",format);
  map.set("__detail",0);
  map.set("__mode",0);
  map.set("__style","");
  if(text)parent.insert(offset+1,text);
  return offset+1+text.length;
}

function appendWikiLink(parent,offset,raw){
  const el=new Y.XmlElement();
  parent.insertEmbed(offset,el);
  el.setAttribute("__type","compressed-wiki-link");
  el.setAttribute(DECORATOR_BASE,JSON.stringify({raw}));
  const rel=Y.createRelativePositionFromTypeIndex(el,0).type;
  if(rel)el.setAttribute(DECORATOR_ID,rel.client+":"+rel.clock);
  return offset+1;
}

function appendInlineMarkdown(parent,startOffset,text){
  let offset=startOffset;
  const re=/(!?\[\[[^\]\r\n]+\]\])|(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(==[^=\n]+==)|(~~[^~\n]+~~)|(\*[^*\n]+\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let last=0;
  let match;
  while((match=re.exec(text))!==null){
    if(match.index>last){
      offset=appendTextNode(parent,offset,text.slice(last,match.index),0);
    }
    if(match[1]){
      offset=appendWikiLink(parent,offset,match[1]);
    }else if(match[2]){
      offset=appendTextNode(parent,offset,match[2].slice(1,-1),IS_CODE);
    }else if(match[3]){
      offset=appendTextNode(parent,offset,match[3].slice(2,-2),IS_BOLD);
    }else if(match[4]){
      offset=appendTextNode(parent,offset,match[4].slice(2,-2),IS_HIGHLIGHT);
    }else if(match[5]){
      offset=appendTextNode(parent,offset,match[5].slice(2,-2),IS_STRIKETHROUGH);
    }else if(match[6]){
      offset=appendTextNode(parent,offset,match[6].slice(1,-1),IS_ITALIC);
    }else if(match[7]){
      const link=new Y.XmlText();
      parent.insertEmbed(offset,link);
      link.setAttribute("__type","link");
      link.setAttribute("__url",match[9]);
      link.setAttribute("__target",null);
      link.setAttribute("__rel","noreferrer");
      link.setAttribute("__format",0);
      link.setAttribute("__indent",0);
      link.setAttribute("__dir",null);
      appendTextNode(link,0,match[8],0);
      offset+=1;
    }
    last=match.index+match[0].length;
  }
  if(last<text.length){
    offset=appendTextNode(parent,offset,text.slice(last),0);
  }
  return offset;
}

function parseMarkdownBlocks(markdown){
  const src=normalizeProjection(markdown);
  if(!src)return [];
  const lines=src.split("\n");
  const blocks=[];
  let i=0;
  if(lines[0]==="---"){
    let end=-1;
    for(let j=1;j<lines.length;j++){
      if(lines[j]==="---"){end=j;break;}
    }
    if(end>0){
      blocks.push({type:"frontmatter",yaml:lines.slice(1,end).join("\n")});
      i=end+1;
    }
  }
  while(i<lines.length){
    const line=lines[i];
    if(!line.trim()){i++;continue;}
    const fence=/^(`{3,}|~{3,})([^\s`]*)(?:\s+(.*))?$/.exec(line);
    if(fence){
      const marker=fence[1];
      const lang=fence[2]||"";
      const meta=fence[3]||"";
      const codeLines=[];
      i++;
      while(i<lines.length&&!lines[i].startsWith(marker)){codeLines.push(lines[i]);i++;}
      if(i<lines.length)i++;
      blocks.push({type:"codeblock",language:lang,meta,code:codeLines.join("\n")});
      continue;
    }
    if(/^(?:---+|\*\*\*+|___+)\s*$/.test(line)){
      blocks.push({type:"horizontalrule"});
      i++;
      continue;
    }
    const heading=/^(#{1,6})\s+(.*)$/.exec(line);
    if(heading){
      blocks.push({type:"heading",tag:"h"+heading[1].length,text:heading[2]});
      i++;
      continue;
    }
    if(/^>\s?/.test(line)){
      const quoteLines=[];
      while(i<lines.length&&/^>\s?/.test(lines[i])){quoteLines.push(lines[i].replace(/^>\s?/,""));i++;}
      blocks.push({type:"quote",text:quoteLines.join("\n")});
      continue;
    }
    if(/^[-*+]\s+\[( |x|X)\]\s+/.test(line)){
      const items=[];
      while(i<lines.length&&/^[-*+]\s+\[( |x|X)\]\s+/.test(lines[i])){
        const m=/^[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(lines[i]);
        items.push({checked:m[1].toLowerCase()==="x",text:m[2]});
        i++;
      }
      blocks.push({type:"list",listType:"check",start:1,items});
      continue;
    }
    if(/^[-*+]\s+/.test(line)){
      const items=[];
      while(i<lines.length&&/^[-*+]\s+/.test(lines[i])){
        items.push({text:lines[i].replace(/^[-*+]\s+/,"")});
        i++;
      }
      blocks.push({type:"list",listType:"bullet",start:1,items});
      continue;
    }
    const ol=/^(\d+)\.\s+/.exec(line);
    if(ol){
      const start=Number(ol[1])||1;
      const items=[];
      while(i<lines.length&&/^\d+\.\s+/.test(lines[i])){
        items.push({text:lines[i].replace(/^\d+\.\s+/,"")});
        i++;
      }
      blocks.push({type:"list",listType:"number",start,items});
      continue;
    }
    const para=[];
    while(i<lines.length&&lines[i].trim()&&!/^(`{3,}|~{3,}|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i])){
      para.push(lines[i]);
      i++;
    }
    blocks.push({type:"paragraph",text:para.join("\n")});
  }
  return blocks;
}

function setElementDefaults(el,type){
  el.setAttribute("__type",type);
  el.setAttribute("__format",0);
  el.setAttribute("__indent",0);
  el.setAttribute("__dir",null);
}

function insertBlockAt(root,offset,block){
  if(block.type==="frontmatter"){
    const el=new Y.XmlElement();
    root.insertEmbed(offset,el);
    el.setAttribute("__type","frontmatter");
    el.setAttribute(DECORATOR_BASE,JSON.stringify({__yaml:block.yaml}));
    const rel=Y.createRelativePositionFromTypeIndex(el,0).type;
    if(rel)el.setAttribute(DECORATOR_ID,rel.client+":"+rel.clock);
    return;
  }
  if(block.type==="codeblock"){
    const el=new Y.XmlElement();
    root.insertEmbed(offset,el);
    el.setAttribute("__type","codeblock");
    el.setAttribute(DECORATOR_BASE,JSON.stringify({__code:block.code,__language:block.language,__meta:block.meta}));
    const rel=Y.createRelativePositionFromTypeIndex(el,0).type;
    if(rel)el.setAttribute(DECORATOR_ID,rel.client+":"+rel.clock);
    return;
  }
  if(block.type==="horizontalrule"){
    const el=new Y.XmlElement();
    root.insertEmbed(offset,el);
    el.setAttribute("__type","horizontalrule");
    return;
  }
  if(block.type==="heading"){
    const el=new Y.XmlText();
    root.insertEmbed(offset,el);
    setElementDefaults(el,"heading");
    el.setAttribute("__tag",block.tag);
    appendInlineMarkdown(el,0,block.text);
    return;
  }
  if(block.type==="quote"){
    const el=new Y.XmlText();
    root.insertEmbed(offset,el);
    setElementDefaults(el,"quote");
    appendInlineMarkdown(el,0,block.text);
    return;
  }
  if(block.type==="list"){
    const el=new Y.XmlText();
    root.insertEmbed(offset,el);
    setElementDefaults(el,"list");
    el.setAttribute("__listType",block.listType);
    el.setAttribute("__start",block.start);
    el.setAttribute("__tag",block.listType==="number"?"ol":"ul");
    for(let idx=0;idx<block.items.length;idx++){
      const item=block.items[idx];
      const li=new Y.XmlText();
      el.insertEmbed(idx,li);
      setElementDefaults(li,"listitem");
      li.setAttribute("__value",block.start+idx);
      if(block.listType==="check")li.setAttribute("__checked",!!item.checked);
      appendInlineMarkdown(li,0,item.text);
    }
    return;
  }
  const p=new Y.XmlText();
  root.insertEmbed(offset,p);
  setElementDefaults(p,"paragraph");
  const lines=block.text.split("\n");
  let pos=0;
  for(let idx=0;idx<lines.length;idx++){
    if(idx>0){
      const lb=new Y.Map();
      p.insertEmbed(pos,lb);
      lb.set("__type","linebreak");
      pos+=1;
    }
    pos=appendInlineMarkdown(p,pos,lines[idx]);
  }
}

function commonPrefixSuffixDiff(previous,next){
  let start=0;
  while(start<previous.length&&start<next.length&&previous[start]===next[start])start++;
  let oldEnd=previous.length;
  let newEnd=next.length;
  while(oldEnd>start&&newEnd>start&&previous[oldEnd-1]===next[newEnd-1]){
    oldEnd--;
    newEnd--;
  }
  return {index:start,delLen:oldEnd-start,insert:next.slice(start,newEnd)};
}

// Only called with a hash computed from the authenticated file head.
function knowsPublishedProjection(map,hash){
  if(map.has(hash))return true;
  const item=map._map?.get(hash);
  return !!item?.deleted&&item.parent===map&&item.parentSub===hash;
}

function recordProjectionInDoc(doc,markdown){
  const map=doc.getMap(PROJECTION_MAP);
  const hash=projectionHash(markdown);
  if(!map.has(hash))map.set(hash,Date.now());
  if(map.size>512){
    const entries=[...map.entries()].filter(([k])=>k!==hash).sort(([a,x],[b,y])=>x-y||a.localeCompare(b));
    for(const [k] of entries.slice(0,Math.max(0,map.size-512)))map.delete(k);
  }
}

function collectTextRuns(xmlText){
  const runs=[];
  const delta=xmlText.toDelta();
  let offset=0;
  for(let i=0;i<delta.length;i++){
    const part=delta[i];
    if(part.insert instanceof Y.Map&&part.insert.get("__type")==="text"){
      const next=delta[i+1];
      if(next&&typeof next.insert==="string"){
        runs.push({xmlText,textOffset:offset+1,text:next.insert});
      }
      offset+=1;
    }else if(part.insert instanceof Y.XmlText){
      runs.push(...collectTextRuns(part.insert));
      offset+=1;
    }else if(typeof part.insert==="string"){
      offset+=part.insert.length;
    }else{
      offset+=1;
    }
  }
  return runs;
}

function tryInlineReplace(doc,oldText,newText,replaceAll){
  if(!oldText||oldText.includes("\n")||newText.includes("\n"))return {handled:false};
  if(/[*_`~=#[\]|>]/.test(oldText)||/[*_`~=#[\]|>]/.test(newText))return {handled:false};
  const items=rootItems(doc);
  const matches=[];
  for(const item of items){
    if(!(item instanceof Y.XmlText))continue;
    for(const run of collectTextRuns(item)){
      let from=0;
      while(true){
        const idx=run.text.indexOf(oldText,from);
        if(idx<0)break;
        matches.push({run,idx});
        from=idx+oldText.length;
      }
    }
  }
  if(!matches.length)return {handled:false};
  if(!replaceAll&&matches.length>1){
    throw Object.assign(Error(`Found ${matches.length} matches for old_text. Provide more surrounding context or set replace_all: true.`),{status:400});
  }
  const diff=commonPrefixSuffixDiff(oldText,newText);
  // Group matches by parent Y.XmlText and apply from end to start so earlier offsets remain exact.
  const byParent=new Map();
  for(const m of matches){
    let group=byParent.get(m.run.xmlText);
    if(!group){group=[];byParent.set(m.run.xmlText,group);}
    group.push(m);
  }
  for(const [xmlText,group] of byParent){
    group.sort((a,b)=>(b.run.textOffset+b.idx)-(a.run.textOffset+a.idx));
    for(const m of group){
      const pos=m.run.textOffset+m.idx+diff.index;
      if(diff.delLen>0)xmlText.delete(pos,diff.delLen);
      if(diff.insert)xmlText.insert(pos,diff.insert);
    }
  }
  return {handled:true,count:matches.length};
}

function tryDecoratorReplace(doc,oldText,newText,replaceAll){
  if(!oldText)return {handled:false};
  const updatesMap=doc.getMap(DECORATOR_UPDATE_MAP);
  const candidates=[];
  for(const item of rootItems(doc)){
    if(!(item instanceof Y.XmlElement))continue;
    const type=item.getAttribute("__type");
    if(type!=="codeblock"&&type!=="frontmatter")continue;
    const fieldName=type==="codeblock"?"__code":"__yaml";
    const built=buildDecoratorSubDoc(type,item,updatesMap);
    if(!built||!built.id)continue;
    const yText=built.props.get(fieldName);
    if(yText instanceof Y.Text){
      const current=yText.toJSON();
      let from=0,count=0;
      while(true){
        const idx=current.indexOf(oldText,from);
        if(idx<0)break;
        count++;
        from=idx+oldText.length;
      }
      if(count>0)candidates.push({built,yText,current,count});
      else built.subDoc.destroy();
    }else built.subDoc.destroy();
  }
  if(!candidates.length)return {handled:false};
  const total=candidates.reduce((sum,c)=>sum+c.count,0);
  if(!replaceAll&&total>1){
    for(const c of candidates)c.built.subDoc.destroy();
    throw Object.assign(Error(`Found ${total} matches for old_text. Provide more surrounding context or set replace_all: true.`),{status:400});
  }
  let seq=0;
  try{
    for(const c of candidates){
      const next=replaceAll?c.current.split(oldText).join(newText):c.current.replace(oldText,newText);
      const updates=[];
      const cap=u=>updates.push(u);
      c.built.subDoc.on("update",cap);
      try{
        c.built.subDoc.transact(()=>{
          const diff=commonPrefixSuffixDiff(c.current,next);
          if(diff.delLen>0)c.yText.delete(diff.index,diff.delLen);
          if(diff.insert)c.yText.insert(diff.index,diff.insert);
        },"local");
      }finally{
        c.built.subDoc.off("update",cap);
      }
      if(updates.length){
        const merged=updates.length===1?updates[0]:Y.mergeUpdates(updates);
        updatesMap.set(c.built.id+"/"+doc.clientID+"/"+(Date.now()+"-"+(++seq)),merged);
      }
    }
  }finally{
    for(const c of candidates)c.built.subDoc.destroy();
  }
  return {handled:true,count:total};
}

function findHeadingInsertIndex(items,updatesMap,heading){
  const target=heading.replace(/^#+\s*/,"").trim().toLowerCase();
  let targetIdx=-1;
  let targetLevel=0;
  for(let i=0;i<items.length;i++){
    const item=items[i];
    if(!(item instanceof Y.XmlText)||item.getAttribute("__type")!=="heading")continue;
    const tag=String(item.getAttribute("__tag")??"h1");
    const level=Number(tag.slice(1))||1;
    const text=readInlineDelta(item,updatesMap).trim().toLowerCase();
    if(targetIdx<0&&text===target){
      targetIdx=i;
      targetLevel=level;
      continue;
    }
    if(targetIdx>=0&&level<=targetLevel)return i;
  }
  if(targetIdx>=0)return items.length;
  return -1;
}

export function applyEditToMarkdown(markdown,editOp){
  const src=String(markdown??"");
  if(editOp.mode==="update"){
    return String(editOp.content??"");
  }
  if(editOp.mode==="replace"){
    const oldText=String(editOp.oldText??"");
    const newText=String(editOp.newText??"");
    if(!oldText)throw Object.assign(Error("old_text must not be empty"),{status:400});
    let count=0,from=0;
    while(true){
      const idx=src.indexOf(oldText,from);
      if(idx<0)break;
      count++;
      from=idx+oldText.length;
    }
    if(!count)throw Object.assign(Error("old_text not found in note"),{status:400});
    if(!editOp.replaceAll&&count>1){
      throw Object.assign(Error(`Found ${count} matches for old_text. Provide more surrounding context or set replace_all: true.`),{status:400});
    }
    return editOp.replaceAll?src.split(oldText).join(newText):src.replace(oldText,newText);
  }
  if(editOp.mode==="append"){
    const chunk=normalizeProjection(editOp.content??"");
    if(!chunk)throw Object.assign(Error("content must not be empty"),{status:400});
    if(editOp.heading){
      const target=editOp.heading.replace(/^#+\s*/,"").trim().toLowerCase();
      const lines=src.replace(/\r\n?/g,"\n").split("\n");
      let inFence=false,targetLine=-1,targetLevel=0,insertAt=lines.length;
      for(let i=0;i<lines.length;i++){
        if(/^(`{3,}|~{3,})/.test(lines[i]))inFence=!inFence;
        if(inFence)continue;
        const m=/^(#{1,6})\s+(.*)$/.exec(lines[i]);
        if(!m)continue;
        const level=m[1].length;
        const title=m[2].trim().toLowerCase();
        if(targetLine<0&&title===target){targetLine=i;targetLevel=level;continue;}
        if(targetLine>=0&&level<=targetLevel){insertAt=i;break;}
      }
      if(targetLine>=0){
        while(insertAt>targetLine+1&&!lines[insertAt-1].trim())insertAt--;
        const before=lines.slice(0,insertAt).join("\n");
        const after=lines.slice(insertAt).join("\n").replace(/^\n+/,"");
        return before+"\n\n"+chunk+(after?"\n\n"+after:"\n");
      }
      const normalized=src.replace(/\r\n?/g,"\n").trimEnd();
      return (normalized?normalized+"\n\n":"")+"## "+editOp.heading.replace(/^#+\s*/,"").trim()+"\n\n"+chunk+"\n";
    }
    const normalized=src.replace(/\r\n?/g,"\n").trimEnd();
    return (normalized?normalized+"\n\n":"")+chunk+"\n";
  }
  throw Object.assign(Error("Unsupported edit mode"),{status:400});
}

export function applyEditToYDoc(doc,editOp){
  const before=yDocToMarkdown(doc);
  const updates=[];
  const capture=u=>updates.push(u);
  let after=before;
  let strategy="block-diff";
  doc.on("update",capture);
  try{
    doc.transact(()=>{
      const root=doc.get("root",Y.XmlText);
      const updatesMap=doc.getMap(DECORATOR_UPDATE_MAP);
      if(editOp.mode==="replace"){
        const oldText=String(editOp.oldText??"");
        const newText=String(editOp.newText??"");
        if(!oldText)throw Object.assign(Error("old_text must not be empty"),{status:400});
        if(!editOp.replaceAll){
          let count=0,from=0;
          while(true){
            const idx=before.indexOf(oldText,from);
            if(idx<0)break;
            count++;
            from=idx+oldText.length;
          }
          if(count>1){
            throw Object.assign(Error(`Found ${count} matches for old_text. Provide more surrounding context or set replace_all: true.`),{status:400});
          }
        }
        const inlineRes=tryInlineReplace(doc,oldText,newText,!!editOp.replaceAll);
        if(inlineRes.handled){
          strategy="inline-splice";
          after=yDocToMarkdown(doc);
          recordProjectionInDoc(doc,after);
          return;
        }
        const decoRes=tryDecoratorReplace(doc,oldText,newText,!!editOp.replaceAll);
        if(decoRes.handled){
          strategy="decorator-patch";
          after=yDocToMarkdown(doc);
          recordProjectionInDoc(doc,after);
          return;
        }
      }
      if(editOp.mode==="append"){
        const blocks=parseMarkdownBlocks(editOp.content??"");
        if(!blocks.length)throw Object.assign(Error("content must not be empty"),{status:400});
        const items=rootItems(doc);
        let insertIdx=items.length;
        if(editOp.heading){
          const idx=findHeadingInsertIndex(items,updatesMap,editOp.heading);
          if(idx>=0)insertIdx=idx;
          else blocks.unshift({type:"heading",tag:"h2",text:editOp.heading.replace(/^#+\s*/,"").trim()});
        }
        for(let i=0;i<blocks.length;i++)insertBlockAt(root,insertIdx+i,blocks[i]);
        strategy="append-blocks";
        after=yDocToMarkdown(doc);
        recordProjectionInDoc(doc,after);
        return;
      }
      // General path: diff existing root blocks against target Markdown blocks.
      const targetMd=applyEditToMarkdown(before,editOp);
      const beforeItems=rootItems(doc);
      const beforeBlockMd=beforeItems.map(item=>readBlockMarkdown(item,updatesMap));
      const newBlocks=parseMarkdownBlocks(targetMd);
      const renderTemp=b=>{
        if(b.type==="frontmatter")return "---\n"+b.yaml.replace(/\n$/,"")+"\n---";
        if(b.type==="codeblock"){const f=b.code.includes("```")?"````":"```";return f+b.language+(b.meta?" "+b.meta:"")+"\n"+b.code+"\n"+f;}
        if(b.type==="horizontalrule")return "---";
        if(b.type==="heading")return "#".repeat(Number(b.tag.slice(1)))+" "+b.text;
        if(b.type==="quote")return b.text.split("\n").map(l=>"> "+l).join("\n");
        if(b.type==="list")return b.items.map((it,idx)=>(b.listType==="number"?(b.start+idx)+". ":b.listType==="check"?(it.checked?"- [x] ":"- [ ] "):"- ")+it.text).join("\n");
        return b.text;
      };
      const nextBlockMd=newBlocks.map(renderTemp);
      let prefix=0;
      while(prefix<beforeBlockMd.length&&prefix<nextBlockMd.length&&beforeBlockMd[prefix]===nextBlockMd[prefix])prefix++;
      let oldEnd=beforeBlockMd.length,newEnd=nextBlockMd.length;
      while(oldEnd>prefix&&newEnd>prefix&&beforeBlockMd[oldEnd-1]===nextBlockMd[newEnd-1]){oldEnd--;newEnd--;}
      if(oldEnd>prefix)root.delete(prefix,oldEnd-prefix);
      for(let i=prefix;i<newEnd;i++)insertBlockAt(root,i,newBlocks[i]);
      after=yDocToMarkdown(doc);
      recordProjectionInDoc(doc,after);
    },"mcp-agent");
  }finally{
    doc.off("update",capture);
  }
  return {
    before,
    after,
    strategy,
    update:updates.length?Y.mergeUpdates(updates):null,
  };
}

let awarenessClock=1;
function encodeAgentAwareness(clientId,{name,color="#4f46e5"}){
  const tempDoc=new Y.Doc();
  tempDoc.clientID=clientId;
  const awareness=new Awareness(tempDoc);
  try{
    awareness.meta.set(clientId,{clock:++awarenessClock,lastUpdated:Date.now()});
    awareness.setLocalState({name:String(name||"AI Agent").slice(0,80),color,focusing:true});
    return encodeAwarenessUpdate(awareness,[clientId]);
  }finally{
    awareness.destroy();
    tempDoc.destroy();
  }
}

function decodeAwarenessFrames(roomCrypto,frames){
  const participants=[];
  const seen=new Set();
  for(const frame of frames||[]){
    try{
      const raw=roomCrypto.open(frame.data,"awareness",65536);
      const doc=new Y.Doc();
      const awareness=new Awareness(doc);
      try{
        applyAwarenessUpdate(awareness,raw,"remote");
        for(const [clientId,state] of awareness.getStates()){
          if(!state||typeof state.name!=="string"||!state.name.trim())continue;
          const key=frame.peer+":"+clientId;
          if(seen.has(key))continue;
          seen.add(key);
          participants.push({
            peer:frame.peer,
            clientId,
            name:state.name.slice(0,80),
            color:typeof state.color==="string"&&/^#[a-f0-9]{6}$/i.test(state.color)?state.color:"#888888",
          });
        }
      }finally{
        awareness.destroy();
        doc.destroy();
      }
    }catch{}
  }
  return participants;
}

function loadDocFromFrames(roomCrypto,frames){
  const doc=new Y.Doc();
  doc.clientID=randomBytes(4).readUInt32BE(0)||1;
  for(const frame of frames){
    const plain=roomCrypto.open(frame.data,"update");
    Y.applyUpdate(doc,plain,"replay");
  }
  return doc;
}

export function normalizeNotePath(path){
  if(typeof path!=="string")return "";
  let p=path.trim().replace(/\\/g,"/").replace(/^\/+/,"");
  if(p.startsWith("vault/"))p=p.slice(6);
  return p;
}

export function createCollabBridge({realtime,vaultStore}){
  const roomPathCache=new Map();

  function cacheRoomPath(namespace,roomId,notePath){
    let map=roomPathCache.get(namespace);
    if(!map){map=new Map();roomPathCache.set(namespace,map);}
    map.set(roomId,notePath);
  }

  function roomDocument(head,path){
    const room=head.entries?.find(e=>e.path==="vault/"+path)?.room;
    return room?path+"\n"+room:path;
  }

  async function resolveRoom(namespace,head,notePath){
    const clean=normalizeNotePath(notePath);
    if(!head?.key)throw Object.assign(Error("Vault has no server-side repository key"),{status:409});
    const roomCrypto=await deriveRoomCrypto(head.key,namespace,roomDocument(head,clean));
    cacheRoomPath(namespace,roomCrypto.room,clean);
    return {notePath:clean,roomCrypto};
  }

  async function resolvePathForRoom(namespace,roomId){
    const cached=roomPathCache.get(namespace)?.get(roomId);
    if(cached)return cached;
    try{
      const head=await vaultStore.readHead(namespace);
      if(!head.key||!head.exists)return null;
      for(const entry of head.entries){
        if(!entry.path.startsWith("vault/")||!/\.md$/i.test(entry.path))continue;
        const notePath=entry.path.slice(6);
        const rc=await deriveRoomCrypto(head.key,namespace,entry.room?notePath+"\n"+entry.room:notePath);
        cacheRoomPath(namespace,rc.room,notePath);
        if(rc.room===roomId)return notePath;
      }
    }catch{}
    return null;
  }

  async function readNote(namespace,rawPath){
    const notePath=normalizeNotePath(rawPath);
    const key="vault/"+notePath;
    const head=await vaultStore.readHead(namespace);
    const entry=head.entries.find(e=>e.path===key);
    if(!entry)throw Object.assign(Error("Note not found: "+notePath),{status:404});
    const headMarkdown=(await vaultStore.readBlob(namespace,head,entry)).toString("utf8");
    const wsIndex=await vaultStore.readWorkspaceIndex(namespace,head);
    const meta=wsIndex?.byPath.get(notePath);
    const {roomCrypto}=await resolveRoom(namespace,head,notePath);
    const room=await realtime.inspectRoom(namespace,roomCrypto.room);
    if(room.seq>0){
      const doc=loadDocFromFrames(roomCrypto,room.frames);
      try{
        const projections=doc.getMap(PROJECTION_MAP);
        const headHash=projectionHash(headMarkdown);
        const roomMd=yDocToMarkdown(doc);
        const participants=decodeAwarenessFrames(roomCrypto,room.awareness);
        if(room.active){
          return {
            vault:namespace,
            path:notePath,
            title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
            source:"live-room",
            collaborating:true,
            roomId:roomCrypto.room,
            seq:room.seq,
            participants,
            markdown:roomMd,
            sha256:sha256Hex(roomMd),
          };
        }
        if(knowsPublishedProjection(projections,headHash)&&projectionHash(roomMd)!==headHash){
          return {
            vault:namespace,
            path:notePath,
            title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
            source:"collab-room",
            collaborating:false,
            roomId:roomCrypto.room,
            seq:room.seq,
            participants,
            markdown:roomMd,
            sha256:sha256Hex(roomMd),
          };
        }
      }finally{
        doc.destroy();
      }
    }
    return {
      vault:namespace,
      path:notePath,
      title:meta?.title||notePath.split("/").pop().replace(/\.md$/i,""),
      source:"vault",
      collaborating:false,
      roomId:roomCrypto.room,
      seq:room.seq,
      participants:[],
      markdown:headMarkdown,
      sha256:sha256Hex(headMarkdown),
    };
  }

  async function editNote(namespace,rawPath,editOp,{agentName="AI Agent",peerId="mcp-"+randomUUID(),color="#4f46e5",clientId}={}){
    const notePath=normalizeNotePath(rawPath);
    const key="vault/"+notePath;
    const assignedClient=clientId||(parseInt(sha256Hex(peerId).slice(0,8),16)||1);
    for(let attempt=0;attempt<3;attempt++){
      const head=await vaultStore.readHead(namespace);
      const entry=head.entries.find(e=>e.path===key);
      if(!entry)throw Object.assign(Error("Note not found: "+notePath),{status:404});
      const headMarkdown=(await vaultStore.readBlob(namespace,head,entry)).toString("utf8");
      const {roomCrypto}=await resolveRoom(namespace,head,notePath);
      const room=await realtime.inspectRoom(namespace,roomCrypto.room);

      if(room.seq>0&&room.active){
        // Live human collaboration room: join directly with awareness + minimal CRDT delta!
        const awBytes=encodeAgentAwareness(assignedClient,{name:agentName,color});
        const encAw=roomCrypto.seal(awBytes,"awareness");
        await realtime.setVirtualAwareness(namespace,roomCrypto.room,{peerId,clientId:assignedClient,encryptedData:encAw,ttlMs:45000});
        const doc=loadDocFromFrames(roomCrypto,room.frames);
        let result;
        try{
          result=applyEditToYDoc(doc,editOp);
        }finally{
          doc.destroy();
        }
        if(result.update){
          const encUpdate=roomCrypto.seal(result.update,"update");
          const pub=await realtime.publishVirtualUpdate(namespace,roomCrypto.room,encUpdate,{requireActive:true});
          if(pub){
            const refreshed=await realtime.inspectRoom(namespace,roomCrypto.room);
            return {
              mode:"realtime-collab",
              strategy:result.strategy,
              vault:namespace,
              path:notePath,
              roomId:roomCrypto.room,
              seq:pub.seq,
              participants:decodeAwarenessFrames(roomCrypto,refreshed.awareness),
              markdown:result.after,
              sha256:sha256Hex(result.after),
            };
          }
          // Room closed concurrently; retry loop falls back cleanly to State B/C.
          continue;
        }
        return {
          mode:"realtime-collab",
          strategy:"no-op",
          vault:namespace,
          path:notePath,
          roomId:roomCrypto.room,
          seq:room.seq,
          participants:decodeAwarenessFrames(roomCrypto,room.awareness),
          markdown:result.after,
          sha256:sha256Hex(result.after),
        };
      }

      if(room.seq>0&&!room.active){
        // Dormant room on disk: update room ONLY if it still matches head.json projection.
        const doc=loadDocFromFrames(roomCrypto,room.frames);
        let matchesHead=false;
        let result=null;
        try{
          const projections=doc.getMap(PROJECTION_MAP);
          const headHash=projectionHash(headMarkdown);
          matchesHead=knowsPublishedProjection(projections,headHash)||projectionHash(yDocToMarkdown(doc))===headHash;
          if(matchesHead)result=applyEditToYDoc(doc,editOp);
        }finally{
          doc.destroy();
        }
        if(matchesHead&&result){
          const buf=Buffer.from(result.after,"utf8");
          const hash=sha256Hex(buf);
          const nextEntries=head.entries.map(e=>e.path===key?{...e,hash,size:buf.length}:e);
          let committed;
          try{
            committed=await vaultStore.commitEntries(namespace,head,nextEntries,new Map([[hash,buf]]));
          }catch(err){
            if(err instanceof ConflictError&&attempt<2)continue;
            throw err;
          }
          let seq=room.seq;
          if(result.update){
            const encUpdate=roomCrypto.seal(result.update,"update");
            const pub=await realtime.publishVirtualUpdate(namespace,roomCrypto.room,encUpdate);
            if(pub)seq=pub.seq;
          }
          return {
            mode:"collab-and-vault",
            strategy:result.strategy,
            vault:namespace,
            path:notePath,
            roomId:roomCrypto.room,
            seq,
            etag:committed.etag,
            markdown:result.after,
            sha256:hash,
          };
        }
      }

      // No room or diverged dormant room: commit straight to encrypted head.json.
      const nextMd=applyEditToMarkdown(headMarkdown,editOp);
      const buf=Buffer.from(nextMd,"utf8");
      const hash=sha256Hex(buf);
      const nextEntries=head.entries.map(e=>e.path===key?{...e,hash,size:buf.length}:e);
      try{
        const committed=await vaultStore.commitEntries(namespace,head,nextEntries,new Map([[hash,buf]]));
        return {
          mode:"vault",
          strategy:"vault-commit",
          vault:namespace,
          path:notePath,
          etag:committed.etag,
          markdown:nextMd,
          sha256:hash,
        };
      }catch(err){
        if(err instanceof ConflictError&&attempt<2)continue;
        throw err;
      }
    }
    throw new ConflictError("Concurrent edits exceeded retry limit");
  }

  async function setPresence(namespace,rawPath,action,{agentName="AI Agent",peerId="mcp-"+randomUUID(),color="#4f46e5",clientId,ttlMs=45000}={}){
    const notePath=normalizeNotePath(rawPath);
    const head=await vaultStore.readHead(namespace);
    const {roomCrypto}=await resolveRoom(namespace,head,notePath);
    if(action==="leave"){
      const cleared=await realtime.clearVirtualAwareness(namespace,roomCrypto.room,peerId);
      return {left:cleared,roomId:roomCrypto.room,path:notePath};
    }
    const assignedClient=clientId||(parseInt(sha256Hex(peerId).slice(0,8),16)||1);
    const awBytes=encodeAgentAwareness(assignedClient,{name:agentName,color});
    const encAw=roomCrypto.seal(awBytes,"awareness");
    const joined=await realtime.setVirtualAwareness(namespace,roomCrypto.room,{peerId,clientId:assignedClient,encryptedData:encAw,ttlMs});
    const room=await realtime.inspectRoom(namespace,roomCrypto.room);
    return {
      joined,
      active:room.active,
      roomId:roomCrypto.room,
      path:notePath,
      participants:decodeAwarenessFrames(roomCrypto,room.awareness),
    };
  }

  async function listActiveCollaborations(namespace){
    const activeRooms=realtime.listActiveRooms(namespace);
    const out=[];
    for(const r of activeRooms){
      const notePath=await resolvePathForRoom(r.namespace,r.roomId);
      let participants=[];
      let title=notePath?notePath.split("/").pop().replace(/\.md$/i,""):undefined;
      try{
        const head=await vaultStore.readHead(r.namespace);
        if(notePath&&head.key){
          const rc=await deriveRoomCrypto(head.key,r.namespace,roomDocument(head,notePath));
          participants=decodeAwarenessFrames(rc,r.awareness);
          const wsIndex=await vaultStore.readWorkspaceIndex(r.namespace,head);
          const meta=wsIndex?.byPath.get(notePath);
          if(meta?.title)title=meta.title;
        }
      }catch{}
      out.push({
        vault:r.namespace,
        roomId:r.roomId,
        path:notePath,
        title,
        seq:r.seq,
        humanClients:r.humanClients,
        virtualPeers:r.virtualPeers,
        participants,
      });
    }
    return out;
  }

  return {readNote,editNote,setPresence,listActiveCollaborations,resolveRoom};
}
