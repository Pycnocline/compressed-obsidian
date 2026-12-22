import {parseRecord,optionalRecord,isList} from "./data-validation.ts";
import * as Y from "yjs";
import type {Binding,ExcludedProperties} from "@lexical/yjs";
import {$getNodeByKey,$isDecoratorNode,COLLABORATION_TAG,HISTORIC_TAG,SKIP_COLLAB_TAG,SKIP_DOM_SELECTION_TAG,type EditorState,type LexicalEditor,type LexicalNode} from "lexical";
import {DecoratorDocument,normalizeField,sameField,sameInline,type Json} from "./collaboration-fields.ts";
import {flushLocalPendingUpdates,hasCollaborationPendingUpdate} from "./collaboration-sync.ts";

const BASE="__cw_decorator_base",ID="__cw_decorator_id";
const UPDATE_MAP="compressed-decorator-updates-v2";
const CHECKPOINT_UPDATES=32;
const UPDATE_CHUNK_BYTES=256;
const LEGACY_UPDATE_CHECKPOINT_BYTES=128*1024;
const fields:Record<string,string[]>={
  table:["__mdastNode"],
  codeblock:["__code","__language","__meta"],
  frontmatter:["__yaml"],
  image:["__src","__altText","__title","__width","__height","__rest"],
  directive:["__mdastNode"],
  "mdx-jsx":["__mdastNode"],
  "compressed-wiki-link":["raw"],
  "compressed-markdown-embed":["image"]
};
const runtime=["focusEmitter","__focusEmitter","setCode","setMeta","setLanguage","select"];
type Dict=Record<string,Json>;
const props=(node:LexicalNode,names:string[]):Dict=>{
  const out:Dict={};for(const name of names){const value=normalizeField((node as unknown as Record<string,unknown>)[name]);if(value!==undefined)out[name]=value;}return out;
};
/** Apply a verified Markdown draft to an existing decorator, so the
 * normal field-level CRDT diff keeps its table/code/image identity. */
export function patchDraftDecorator(previous:LexicalNode,next:LexicalNode){
  if(!$isDecoratorNode(previous)||!$isDecoratorNode(next)||previous.getType()!==next.getType())return false;
  const names=fields[previous.getType()];if(!names)return false;
  const before=props(previous,names),after=props(next,names);
  if(sameField(before,after))return true;
  const writable=previous.getWritable() as unknown as Record<string,unknown>;
  for(const name of names){
    if(sameField(before[name],after[name]))continue;
    // The parser produced a valid instance of the same registered class.
    // Copy only its data fields, never runtime functions or focus state.
    const value=(next as unknown as Record<string,unknown>)[name];
    writable[name]=value===undefined?undefined:structuredClone(value);
  }
  return true;
}
function idOf(element:Y.XmlElement){
  const id=Y.createRelativePositionFromTypeIndex(element,0).type;
  if(!id)throw Error("Collaborative decorator has no stable identity");
  return id.client+":"+id.clock;
}
export function decoratorExclusions(editor:LexicalEditor):ExcludedProperties{
  const result:ExcludedProperties=new Map();
  for(const [type,info] of editor._nodes){
    const names=fields[type];
    if(names)result.set(info.klass,new Set([...names,...runtime,BASE,ID]));
  }
  return result;
}
export type NestedSnapshot={id:string;kind:"code"|"cell";row?:string;col?:string;snapshot:Uint8Array;visible:unknown;clientId:number};
const active=new WeakMap<LexicalEditor,DecoratorBinding>();
export const decoratorBindingFor=(editor:LexicalEditor)=>active.get(editor);
type State={model:DecoratorDocument;id:string;key:string;type:string;applied:Map<string,Uint8Array>;chunkKey?:string};
export class DecoratorBinding{
  private readonly updates:Y.Map<Uint8Array>;
  private states=new Map<string,State>();
  private readonly byId=new Map<string,Map<string,Uint8Array>>();
  private nextUpdate=0;
  private disposed=false;
  constructor(private binding:Binding,private registerUndo?:(manager:Y.UndoManager,run:(redo:boolean)=>boolean)=>void){
    active.set(binding.editor,this);
    this.updates=binding.doc.getMap<Uint8Array>(UPDATE_MAP);
    for(const [key,value] of this.updates)this.index(key,value);
    this.updates.observe(this.onUpdates);
  }
  private index(key:string,value:Uint8Array|undefined){
    const slash=key.indexOf("/");
    if(slash<0)return;
    const id=key.slice(0,slash),list=this.byId.get(id);
    if(!(value instanceof Uint8Array)){
      list?.delete(key);this.states.get(id)?.applied.delete(key);
      if(list&&!list.size)this.byId.delete(id);
      return;
    }
    if(list)list.set(key,value);
    else this.byId.set(id,new Map([[key,value]]));
  }
  private onUpdates=(event:Y.YMapEvent<Uint8Array>)=>{
    for(const key of event.keysChanged){if(typeof key==="string")this.index(key,this.updates.get(key));}
  };
  private ensure(key:string,type:string,element:Y.XmlElement,local?:LexicalNode){
    const original=idOf(element),stored=element.getAttribute(ID),id=typeof stored==="string"&&/^\d+:\d+$/.test(stored)?stored:original;
    if(local&&stored!==id)element.setAttribute(ID,id);
    let state=this.states.get(id);
    if(!state){
      const raw=element.getAttribute(BASE),names=fields[type]!;
      let base:Dict={};
      if(typeof raw==="string"){
        const value=parseRecord(raw);
        for(const name of names){const v=normalizeField(value[name]);if(v!==undefined)base[name]=v;}
      }else{
        // Legacy rooms stored decorator properties atomically. Freeze that
        // existing snapshot as the deterministic seed, without replacing the
        // document or modifying its old encrypted history.
        for(const name of names){const value=normalizeField(element.getAttribute(name));if(value!==undefined)base[name]=value;}
        if(!Object.keys(base).length&&local)base=props(local,names);
        if(type==="codeblock"&&base.__code===undefined)base.__code="";
        if(type==="table"&&!base.__mdastNode)throw Error("Collaborative table base missing");
        if(local)element.setAttribute(BASE,JSON.stringify(base));
      }
      state={id,key,type,model:new DecoratorDocument(type,base),applied:new Map()};
      this.states.set(id,state);
      const current=state;
      this.registerUndo?.(state.model.undoManager,redo=>{
        const update=current.model.undoChange(redo);
        if(!update)return false;
        this.binding.doc.transact(()=>this.publish(current,update),this.binding);
        this.project(false,true);return true;
      });
    }
    state.key=key;
    for(const [updateId,update] of this.byId.get(id)??[]){
      if(state.applied.get(updateId)===update)continue;
      state.model.apply(update);state.applied.set(updateId,update);
    }
    return state;
  }
  capture(previous:EditorState,next:EditorState,tags:Set<string>,dirtyLeaves:ReadonlySet<string>):boolean{
    if(this.disposed||tags.has(SKIP_COLLAB_TAG)||tags.has(COLLABORATION_TAG)||tags.has(HISTORIC_TAG))return false;
    let changed=false;
    // Lexical decorator nodes are leaves. Selection-only updates have none.
    for(const key of dirtyLeaves){
      const collab=this.binding.collabNodeMap.get(key);
      if(!collab)continue;
      const node=next._nodeMap.get(key);
      if(!node||!$isDecoratorNode(node))continue;
      const type=node.getType(),names=fields[type];
      const element=collab.getSharedType();
      if(!names||!(element instanceof Y.XmlElement))continue;
      const old=previous._nodeMap.get(key);
      if(!old){this.ensure(key,type,element,node);changed=true;continue;}
      if(old===node)continue;
      const state=this.ensure(key,type,element,node);
      const before=props(old,names),after=props(node,names);
      if(sameField(before,after))continue;
      const update=state.model.patch(before,after);
      this.publish(state,update);
      changed=true;
    }
    return changed;
  }
  private publish(state:State,update:Uint8Array){
    const history=this.byId.get(state.id);
    const compact=history&&(history.size>=CHECKPOINT_UPDATES||[...history].some(([key,value])=>
      value.byteLength>=LEGACY_UPDATE_CHECKPOINT_BYTES&&key.indexOf("/",state.id.length+1)<0));
    // Reuse a small chunk to avoid creating a new map key for each keystroke.
    // A checkpoint retires only records already included in this model.
    const retired=compact?[...history].filter(([key,value])=>state.applied.get(key)===value).map(([key])=>key):[];
    const previous=state.chunkKey?this.updates.get(state.chunkKey):undefined;
    const append=!compact&&previous&&previous.byteLength+update.byteLength<=UPDATE_CHUNK_BYTES;
    const key=append?state.chunkKey!:state.id+"/"+this.binding.doc.clientID+"/"+(++this.nextUpdate);
    const data=compact?state.model.checkpoint():append?Y.mergeUpdates([previous,update]):update;
    state.chunkKey=compact?undefined:key;
    this.updates.set(key,data);state.applied.set(key,data);this.index(key,data);
    for(const old of retired){this.updates.delete(old);this.index(old,undefined);}
  }
  private stateByKey(key:string){return [...this.states.values()].find(state=>state.key===key);}
  codeBase(key:string,visible:string,clientId?:number):NestedSnapshot|undefined{
    const state=this.stateByKey(key);if(!state||state.type!=="codeblock"||state.model.codeValue()!==visible)return;
    return {id:state.id,kind:"code",snapshot:state.model.snapshot(),visible,clientId:clientId??newClientId()};
  }
  cellBase(key:string,rowIndex:number,colIndex:number,visible:unknown,clientId?:number):NestedSnapshot|undefined{
    const state=this.stateByKey(key);if(!state||state.type!=="table")return;
    const projected=optionalRecord(state.model.value().__mdastNode),rows=isList(projected.children)?projected.children:[],rowData=optionalRecord(rows[rowIndex]),cells=isList(rowData.children)?rowData.children:[],cell=optionalRecord(cells[colIndex]);
    if(!cell||typeof cell.__cacheKey!=="string"||!sameInline(cell.children,visible))return;
    const [row,col]=cell.__cacheKey.split(":");if(!row||!col)return;
    return {id:state.id,kind:"cell",row,col,snapshot:state.model.snapshot(),visible:normalizeField(visible),clientId:clientId??newClientId()};
  }
  editNested(base:NestedSnapshot,next:unknown):NestedSnapshot{
    const state=this.states.get(base.id);
    if(!state||this.disposed)throw Error("Collaborative nested editor is not attached");
    const updated=state.model.patchNested(base.snapshot,base.kind,base.visible,next,base.row,base.col,base.clientId);
    this.binding.doc.transact(()=>this.publish(state,updated.update),this.binding);
    this.project();return {...base,snapshot:updated.snapshot,visible:normalizeField(next)};
  }
  relative(base:NestedSnapshot,index:number){
    return this.states.get(base.id)?.model.relative(base.kind,index,base.row,base.col,base.snapshot);
  }
  absolute(base:NestedSnapshot,position:unknown){
    return this.states.get(base.id)?.model.absolute(base.kind,position,base.row,base.col);
  }
  hasTransactionChanges(transaction:Y.Transaction):boolean{
    return (transaction.changedParentTypes as ReadonlyMap<unknown,unknown>).has(this.updates);
  }
  private hasKnownDecorators(scanAll:boolean):boolean{
    if(this.states.size>0)return true;
    if(!scanAll)return false;
    for(const collab of this.binding.collabNodeMap.values()){
      if(collab.getSharedType() instanceof Y.XmlElement)return true;
    }
    return false;
  }
  private entryHasChanges(state:EditorState,key:string,collab:NonNullable<ReturnType<Binding["collabNodeMap"]["get"]>>):boolean{
    const element=collab.getSharedType();
    if(!(element instanceof Y.XmlElement))return false;
    const node=state._nodeMap.get(key);
    if(!node||!$isDecoratorNode(node))return false;
    const type=node.getType(),names=fields[type];
    if(!names)return false;
    const decState=this.ensure(key,type,element),value=decState.model.value(),current=node as unknown as Record<string,unknown>;
    for(const name of names){
      const next=value[name];
      const keysChanged=type==="table"&&name==="__mdastNode"&&tableKeys(current[name])!==tableKeys(next);
      if(!sameField(current[name],next)||keysChanged)return true;
    }
    return false;
  }
  private hasPendingChanges(state:EditorState,scanAll:boolean):boolean{
    if(scanAll){
      for(const [key,collab] of this.binding.collabNodeMap){
        if(this.entryHasChanges(state,key,collab))return true;
      }
      return false;
    }
    for(const decState of this.states.values()){
      const collab=this.binding.collabNodeMap.get(decState.key);
      if(collab&&this.entryHasChanges(state,decState.key,collab))return true;
    }
    return false;
  }
  /** Runs inside the editor update immediately after the structural Yjs
   * observer. The upstream renderer never sees a half-initialized table. */
  project(scanAll=false,historic=false){
    if(this.disposed)return;
    const editor=this.binding.editor;
    flushLocalPendingUpdates(editor);
    const collabPending=hasCollaborationPendingUpdate(editor);
    if(collabPending||editor._updating){
      if(!this.hasKnownDecorators(scanAll))return;
    }else if(!this.hasPendingChanges(editor.getEditorState(),scanAll)){
      return;
    }
    const tags=(historic||(collabPending||editor._updating)&&editor._updateTags.has(HISTORIC_TAG))?[HISTORIC_TAG]:[COLLABORATION_TAG,SKIP_DOM_SELECTION_TAG];
    const apply=(key:string,collab:NonNullable<ReturnType<Binding["collabNodeMap"]["get"]>>)=>{
      const node=$getNodeByKey(key);
      if(!node||!$isDecoratorNode(node))return;
      const type=node.getType(),names=fields[type],element=collab.getSharedType();
      if(!names||!(element instanceof Y.XmlElement))return;
      const state=this.ensure(key,type,element),value=state.model.value(),current=node as unknown as Record<string,unknown>;
      for(const name of names){
        const next=value[name];
        // Table cells need stable React keys across row/column insertions.
        const keysChanged=type==="table"&&name==="__mdastNode"&&tableKeys(current[name])!==tableKeys(next);
        if(sameField(current[name],next)&&!keysChanged)continue;
        (node.getWritable() as unknown as Record<string,unknown>)[name]=structuredClone(next);
      }
    };
    editor.update(()=>{
      if(scanAll){
        for(const [key,collab] of this.binding.collabNodeMap){
          if(collab.getSharedType() instanceof Y.XmlElement)apply(key,collab);
        }
      }else{
        for(const state of this.states.values()){
          const collab=this.binding.collabNodeMap.get(state.key);
          if(collab)apply(state.key,collab);
        }
      }
    },{tag:tags,skipTransforms:true,discrete:true});
  }
  dispose(){
    this.disposed=true;if(active.get(this.binding.editor)===this)active.delete(this.binding.editor);this.updates.unobserve(this.onUpdates);
    for(const state of this.states.values())state.model.destroy();
    this.states.clear();this.byId.clear();
  }
}
function newClientId(){return crypto.getRandomValues(new Uint32Array(1))[0]||1;}
function tableKeys(value:unknown){
  const children=optionalRecord(value).children;
  return isList(children)?JSON.stringify(children.map(row=>{const cells=optionalRecord(row).children;return isList(cells)?cells.map(cell=>optionalRecord(cell).__cacheKey??null):[];})):"";
}
