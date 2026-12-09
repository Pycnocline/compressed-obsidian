import {isRecord,isList,optionalRecord} from "./data-validation.ts";
import * as Y from "yjs";
import {encodeCollaborationSnapshot} from "./collaboration-state.ts";
import {diffArrays,diffChars} from "diff";

export type Json=undefined|null|boolean|number|string|Json[]|{[key:string]:Json};
type Dict={ [key:string]:Json };
const plain=(v:Json):v is Dict=>v!==null&&typeof v==="object"&&!Array.isArray(v);
export function normalizeField(value:unknown):Json{
  if(value===undefined||value===null||typeof value==="boolean"||typeof value==="string")return value;
  if(typeof value==="number")return Number.isFinite(value)?value:null;
  if(Array.isArray(value))return value.map(v=>normalizeField(v)??null);
  if(typeof value!=="object")throw Error("Unsupported collaborative field");
  const result:Dict={};
  for(const key of Object.keys(value).sort()){
    if(["position","__cacheKey","__proto__","constructor","prototype"].includes(key))continue;
    const normalized=normalizeField((value as Record<string,unknown>)[key]);
    if(normalized!==undefined)result[key]=normalized;
  }
  return result;
}
export const sameField=(a:unknown,b:unknown)=>JSON.stringify(normalizeField(a))===JSON.stringify(normalizeField(b));
const atomicStrings=new Set(["type","name","url","src","lang","language","__language","__src","__width","__height","align"]);
function shared(value:Json,key=""):unknown{
  if(typeof value==="string"&&!atomicStrings.has(key)){const text=new Y.Text();if(value)text.insert(0,value);return text;}
  if(Array.isArray(value)){const a=new Y.Array<unknown>();if(value.length)a.insert(0,value.map(v=>shared(v,key)));return a;}
  if(plain(value)){const m=new Y.Map<unknown>();for(const k of Object.keys(value).sort())if(value[k]!==undefined)m.set(k,shared(value[k],k));return m;}
  return value??null;
}
function read(value:unknown):Json{
  if(value instanceof Y.Text)return value.toJSON();
  if(value instanceof Y.Map){const result:Dict={};for(const [k,v] of [...value.entries()].sort(([a],[b])=>a.localeCompare(b)))result[k]=read(v);return result;}
  if(value instanceof Y.Array)return value.toArray().map(read);
  return normalizeField(value);
}
function patchText(text:Y.Text,previous:string,next:string){
  if(text.toJSON()!==previous)throw Error("Collaborative text view is stale");
  let index=0;
  for(const part of diffChars(previous,next)){
    if(part.removed)text.delete(index,part.value.length);
    else if(part.added){text.insert(index,part.value);index+=part.value.length;}
    else index+=part.value.length;
  }
}
// Match unchanged array items first. Within a replacement run preserve the
// old identity for items that remain at the same logical position.
function align<T>(previous:T[],next:T[],equal:(a:T,b:T)=>boolean):Array<number|undefined>{
  if(previous.length===next.length)return next.map((_,i)=>i);
  const parts=diffArrays(previous,next,{comparator:equal}),result:Array<number|undefined>=[];
  let index=0,removed:number[]=[],added=0;
  const flush=()=>{for(let i=0;i<added;i++)result.push(removed[i]);removed=[];added=0;};
  for(const part of parts){
    if(part.removed){for(let i=0;i<part.value.length;i++)removed.push(index++);}
    else if(part.added)added+=part.value.length;
    else {flush();for(let i=0;i<part.value.length;i++)result.push(index++);}
  }
  flush();return result;
}
function patchValue(current:unknown,previous:Json,next:Json,key:string,replace:(v:unknown)=>void){
  if(sameField(previous,next))return;
  if(current instanceof Y.Text&&typeof previous==="string"&&typeof next==="string"&&!atomicStrings.has(key)){patchText(current,previous,next);return;}
  if(current instanceof Y.Map&&plain(previous)&&plain(next)){
    for(const k of Object.keys(previous))if(!Object.prototype.hasOwnProperty.call(next,k))current.delete(k);
    for(const k of Object.keys(next).sort()){
      if(next[k]===undefined){current.delete(k);continue;}
      patchValue(current.get(k),previous[k],next[k],k,v=>current.set(k,v));
    }
    return;
  }
  if(current instanceof Y.Array&&Array.isArray(previous)&&Array.isArray(next)){
    if(current.length!==previous.length)throw Error("Collaborative sequence view is stale");
    const mapping=align(previous,next,sameField),keep=new Set(mapping.filter((i):i is number=>i!==undefined));
    for(let i=previous.length-1;i>=0;i--)if(!keep.has(i))current.delete(i,1);
    for(let i=0;i<next.length;i++){
      const old=mapping[i];
      if(old===undefined)current.insert(i,[shared(next[i],key)]);
      else patchValue(current.get(i),previous[old],next[i],key,value=>{current.delete(i,1);current.insert(i,[value]);});
    }
    return;
  }
  replace(shared(next,key));
}

type Inline=Dict;
type MarkValue=boolean|string|Dict;
type Marks=Record<string,MarkValue>;
type Token={value:string|Dict;marks:Marks};
const childArray=(v:Json):Inline[]=>Array.isArray(v)?v.filter(plain):[];
function tokens(nodes:Inline[],marks:Marks={}):Token[]{
  const result:Token[]=[];
  for(const node of nodes){
    const type=node.type;
    if(type==="text"||type==="inlineCode"){
      for(const char of (typeof node.value==="string"?node.value:""))result.push({value:char,marks:type==="inlineCode"?{...marks,code:true}:marks});
    }else if(type==="strong"||type==="emphasis"||type==="delete"){
      result.push(...tokens(childArray(node.children),{...marks,[type]:true}));
    }else if(type==="link"){
      const link:Dict={url:node.url??"",title:node.title??null};
      result.push(...tokens(childArray(node.children),{...marks,link}));
    }else result.push({value:node,marks});
  }
  return result;
}
const width=(token:Token)=>typeof token.value==="string"?token.value.length:1;
export const sameInline=(a:unknown,b:unknown)=>sameField(tokens(childArray(normalizeField(a))),tokens(childArray(normalizeField(b))));
const markEq=(a:Marks,b:Marks)=>sameField(a,b);
function insertTokens(text:Y.Text,index:number,values:Token[]){
  let buffer="",marks:Marks={};
  const flush=()=>{if(buffer){text.insert(index,buffer,marks);index+=buffer.length;buffer="";}};
  for(const token of values){
    if(typeof token.value!=="string"){flush();text.insertEmbed(index,token.value,token.marks);index++;continue;}
    if(!markEq(marks,token.marks)){flush();marks=token.marks;}
    buffer+=token.value;
  }
  flush();
}
function deltaTokens(text:Y.Text):Token[]{
  const result:Token[]=[];
  const delta:unknown=text.toDelta();
  for(const part of isList(delta)?delta:[]){
    if(!isRecord(part))continue;
    const marks:Marks={};
    for(const [key,value] of Object.entries(optionalRecord(part.attributes))){const mark=normalizeField(value);if(typeof mark==="boolean"||typeof mark==="string"||plain(mark))marks[key]=mark;}
    if(typeof part.insert==="string")for(const char of part.insert)result.push({value:char,marks});
    else if(isRecord(part.insert)){const value=normalizeField(part.insert);if(plain(value))result.push({value,marks});}
  }
  return result;
}
function inlineNodes(text:Y.Text):Inline[]{
  const result:Inline[]=[];
  let buffer="",marks:Marks={};
  const wrap=(node:Inline,m:Marks)=>{
    if(plain(m.link))node={type:"link",...m.link,children:[node]};
    for(const type of ["delete","strong","emphasis"])if(m[type])node={type,children:[node]};
    result.push(node);
  };
  const flush=()=>{if(buffer){wrap({type:marks.code?"inlineCode":"text",value:buffer},marks);buffer="";}};
  for(const token of deltaTokens(text)){
    if(typeof token.value!=="string"){flush();wrap(normalizeField(token.value) as Inline,token.marks);continue;}
    if(!markEq(marks,token.marks)){flush();marks=token.marks;}
    buffer+=token.value;
  }
  flush();return result;
}
function patchInline(text:Y.Text,previous:Inline[],next:Inline[]){
  const before=tokens(previous),after=tokens(next),actual=deltaTokens(text);
  if(!sameField(before,actual))throw Error("Collaborative table cell view is stale");
  let index=0,oldIndex=0,newIndex=0;
  for(const part of diffArrays(before,after,{comparator:(a,b)=>sameField(a.value,b.value)})){
    const len=part.value.reduce((n,t)=>n+width(t),0);
    if(part.removed){text.delete(index,len);oldIndex+=part.value.length;}
    else if(part.added){const add=after.slice(newIndex,newIndex+part.value.length);insertTokens(text,index,add);index+=len;newIndex+=part.value.length;}
    else{
      // Change only marks that the local operation actually modified.
      // Concurrent formatting of another mark remains independent.
      for(let i=0;i<part.value.length;i++){
        const old=before[oldIndex++]!,next=after[newIndex++]!,changes:Record<string,unknown>={};
        for(const key of new Set([...Object.keys(old.marks),...Object.keys(next.marks)]))
          if(!sameField(old.marks[key],next.marks[key]))changes[key]=next.marks[key]??null;
        if(Object.keys(changes).length)text.format(index,width(next),changes);
        index+=width(next);
      }
    }
  }
}
function matrix(value:Json):Inline[][]{
  const table=plain(value)?value:{};
  return childArray(table.children).map(row=>childArray(row.children));
}
function cellNodes(cell:Inline|undefined){return childArray(cell?.children);}
class TableState{
  readonly rows:Y.Array<string>;readonly cols:Y.Array<string>;readonly align:Y.Map<unknown>;
  constructor(private doc:Y.Doc){
    this.rows=doc.getArray<string>("rows");this.cols=doc.getArray<string>("cols");this.align=doc.getMap("alignment");
  }
  cell(r:string,c:string){return this.doc.getText("cell:"+r+":"+c);}
  seed(value:Json){
    const cells=matrix(value),r=cells.map((_,i)=>"r"+i),c=(cells[0]??[]).map((_,i)=>"c"+i);
    if(r.length)this.rows.insert(0,r);if(c.length)this.cols.insert(0,c);
    for(let i=0;i<r.length;i++)for(let j=0;j<c.length;j++)insertTokens(this.cell(r[i]!,c[j]!),0,tokens(cellNodes(cells[i]?.[j])));
    const marks=plain(value)&&Array.isArray(value.align)?value.align:[];
    marks.forEach((m,i)=>{if(c[i]&&m!==null&&m!==undefined)this.align.set(c[i],m);});
  }
  project():Dict{
    const cols=[...new Set(this.cols.toArray())],rows=[...new Set(this.rows.toArray())];
    // Concurrent removal of the last row/column leaves a valid empty cell,
    // rather than letting an upstream table renderer dereference undefined.
    const safeRows=rows.length?rows:["empty-r"],safeCols=cols.length?cols:["empty-c"];
    const value:Dict={type:"table",children:safeRows.map(r=>({type:"tableRow",children:safeCols.map(c=>({type:"tableCell",__cacheKey:r+":"+c,children:inlineNodes(this.cell(r,c))}))}))};
    if(safeCols.some(c=>this.align.has(c)))value.align=safeCols.map(c=>normalizeField(this.align.get(c))??null);
    return value;
  }
  private changeAxis(axis:Y.Array<string>,mapping:Array<number|undefined>){
    const old=axis.toArray(),keep=new Set(mapping.filter((i):i is number=>i!==undefined));
    for(let i=old.length-1;i>=0;i--)if(!keep.has(i))axis.delete(i,1);
    for(let i=0;i<mapping.length;i++)if(mapping[i]===undefined)axis.insert(i,[crypto.randomUUID()]);
    return axis.toArray();
  }
  patch(previous:Json,next:Json):void{
    const unique=(axis:Y.Array<string>)=>{
      const seen=new Set<string>(),ids=axis.toArray(),duplicates:number[]=[];
      ids.forEach((id,index)=>{if(seen.has(id))duplicates.push(index);else seen.add(id);});
      for(const index of duplicates.reverse())axis.delete(index,1);
    };
    unique(this.rows);unique(this.cols);
    const old=matrix(previous),fresh=matrix(next),oldRows=this.rows.toArray(),oldCols=this.cols.toArray();
    if(!oldRows.length||!oldCols.length){
      if(!oldRows.length)this.rows.insert(0,["empty-r"]);if(!oldCols.length)this.cols.insert(0,["empty-c"]);
      return this.patch(previous,next);
    }
    if(oldRows.length!==old.length||oldCols.length!==(old[0]?.length??0))throw Error("Collaborative table view is stale");
    const rm=align(old,fresh,sameField);
    const oldWidth=oldCols.length,newWidth=fresh[0]?.length??0;
    const oldColumns=Array.from({length:oldWidth},(_,c)=>rm.filter((r):r is number=>r!==undefined).map(r=>old[r]?.[c]??{}));
    const newColumns=Array.from({length:newWidth},(_,c)=>fresh.filter((_,i)=>rm[i]!==undefined).map(r=>r[c]??{}));
    const cm=align(oldColumns,newColumns,sameField),rows=this.changeAxis(this.rows,rm),cols=this.changeAxis(this.cols,cm);
    for(let r=0;r<rows.length;r++)for(let c=0;c<cols.length;c++){
      const previousCell=rm[r]===undefined||cm[c]===undefined?[]:cellNodes(old[rm[r]!]?.[cm[c]!]);
      const nextCell=cellNodes(fresh[r]?.[c]);if(!sameField(previousCell,nextCell))patchInline(this.cell(rows[r]!,cols[c]!),previousCell,nextCell);
    }
    const pa=plain(previous)&&Array.isArray(previous.align)?previous.align:[],na=plain(next)&&Array.isArray(next.align)?next.align:[];
    for(let c=0;c<cols.length;c++){
      const oldIndex=cm[c],before=oldIndex===undefined?undefined:pa[oldIndex],after=na[c];
      if(sameField(before??null,after??null))continue;
      if(after===undefined||after===null)this.align.delete(cols[c]!);else this.align.set(cols[c]!,after);
    }
  }
}
function transactionUpdate(doc:Y.Doc,change:()=>void):Uint8Array{
  const updates:Uint8Array[]=[];
  const capture=(update:Uint8Array)=>updates.push(update);
  doc.on("update",capture);
  try{change();}
  finally{doc.off("update",capture);}
  return updates.length===1?updates[0]!:Y.mergeUpdates(updates);
}
/** A decorator's base is immutable; each field document has its own client
 * ID namespace. Generate identical initial structs with reserved client ID 0,
 * then edit using a randomly assigned ID. No concurrent map-value seeding race. */
export class DecoratorDocument{
  readonly doc:Y.Doc;
  readonly undoManager:Y.UndoManager;
  private table?:TableState;
  private props:Y.Map<unknown>;
  private readonly seedVector:Uint8Array;
  private snapshotCache?:Uint8Array;
  constructor(readonly type:string,base:Dict){
    const seed=new Y.Doc();seed.clientID=0;
    seed.transact(()=>{
      const props=seed.getMap("properties");
      for(const k of Object.keys(base).sort()){
        if(type==="table"&&k==="__mdastNode")new TableState(seed).seed(base[k]);
        else if(base[k]!==undefined)props.set(k,shared(base[k],k));
      }
    });
    this.seedVector=Y.encodeStateVector(seed);
    this.doc=new Y.Doc();Y.applyUpdate(this.doc,Y.encodeStateAsUpdate(seed));seed.destroy();
    this.props=this.doc.getMap("properties");if(type==="table")this.table=new TableState(this.doc);
    this.doc.on("update",()=>{this.snapshotCache=undefined;});
    this.undoManager=new Y.UndoManager(this.doc,{trackedOrigins:new Set(["local"]),captureTimeout:500});
  }
  value():Dict{
    const result=read(this.props) as Dict;
    if(this.table)result.__mdastNode=this.table.project();
    return result;
  }
  patch(previous:Dict,next:Dict):Uint8Array{
    return transactionUpdate(this.doc,()=>this.doc.transact(()=>{
      for(const k of new Set([...Object.keys(previous),...Object.keys(next)])){
        if(sameField(previous[k],next[k]))continue;
        if(this.table&&k==="__mdastNode")this.table.patch(previous[k],next[k]);
        else if(next[k]===undefined)this.props.delete(k);
        else patchValue(this.props.get(k),previous[k],next[k],k,v=>this.props.set(k,v));
      }
    },"local"));
  }
  checkpoint(){
    // Keep the live UndoManager's private history out of the published state.
    // All recipients already recreate the same actor-0 base.
    return encodeCollaborationSnapshot(this.doc,this.seedVector);
  }
  snapshot(){return this.snapshotCache??=Y.encodeStateAsUpdate(this.doc);}
  codeValue(){return read(this.props.get("__code"));}
  cellValue(row:string,col:string){if(!this.table)throw Error("Not a collaborative table");return inlineNodes(this.table.cell(row,col));}
  relative(kind:"code"|"cell",index:number,row?:string,col?:string,source?:Uint8Array){
    const fork=source?new Y.Doc():undefined,doc=fork??this.doc;
    try{
      if(fork)Y.applyUpdate(fork,source!);
      const text=kind==="code"?doc.getMap("properties").get("__code"):doc.getText("cell:"+row+":"+col);
      if(!(text instanceof Y.Text))return;
      const position:unknown=Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text,Math.max(0,Math.min(text.length,index))));
      return position;
    }finally{fork?.destroy();}
  }
  absolute(kind:"code"|"cell",position:unknown,row?:string,col?:string){
    if(!position||typeof position!=="object")return;
    try{
      const resolved=Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(position),this.doc);
      const target=kind==="code"?this.props.get("__code"):this.table?.cell(row!,col!);
      if(resolved&&resolved.type===target)return resolved.index;
    }catch{/* Invalid or stale relative position. */}
  }
  patchNested(source:Uint8Array,kind:"code"|"cell",previous:unknown,next:unknown,row?:string,col?:string,clientId?:number){
    const fork=new Y.Doc();
    try{
      Y.applyUpdate(fork,source);if(clientId)fork.clientID=clientId;
      const update=transactionUpdate(fork,()=>fork.transact(()=>{
        if(kind==="code"){
          const text=fork.getMap("properties").get("__code");
          if(!(text instanceof Y.Text)||typeof previous!=="string"||typeof next!=="string")throw Error("Invalid collaborative code field");
          patchText(text,previous,next);
        }else{
          const text=fork.getText("cell:"+row+":"+col);
          patchInline(text,childArray(normalizeField(previous)),childArray(normalizeField(next)));
        }
      },"local"));
      const snapshot=Y.encodeStateAsUpdate(fork);
      Y.applyUpdate(this.doc,update,"local");return {update,snapshot};
    }finally{fork.destroy();}
  }
  apply(update:Uint8Array){Y.applyUpdate(this.doc,update,"remote");}
  undoChange(redo=false){
    let changed=false;
    const update=transactionUpdate(this.doc,()=>{changed=!!(redo?this.undoManager.redo():this.undoManager.undo());});
    return changed?update:undefined;
  }
  destroy(){this.undoManager.destroy();this.doc.destroy();}
}
