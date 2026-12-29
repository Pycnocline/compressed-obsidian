import {diffArrays} from "diff";
import {$getRoot,$createParagraphNode,$isDecoratorNode,$isElementNode,$isTextNode,$getSelection,$isRangeSelection,SKIP_SCROLL_INTO_VIEW_TAG,SKIP_DOM_SELECTION_TAG,HISTORIC_TAG,type ElementNode,type LexicalNode,type LexicalEditor,type SerializedLexicalNode} from "lexical";
import {editorChanges,mergeNoteText} from "./sync-text.ts";

type Json=undefined|null|boolean|number|string|Json[]|{[key:string]:Json};
type Dict={[key:string]:Json};
function normalizeField(value:unknown):Json{
  if(value===undefined||value===null||typeof value==="boolean"||typeof value==="string")return value;
  if(typeof value==="number")return Number.isFinite(value)?value:null;
  if(Array.isArray(value))return value.map(v=>normalizeField(v)??null);
  if(typeof value!=="object")throw Error("Unsupported decorator field");
  const result:Dict={};
  for(const fieldKey of Object.keys(value).sort()){
    if(["position","__cacheKey","__proto__","constructor","prototype"].includes(fieldKey))continue;
    const normalized=normalizeField((value as Record<string,unknown>)[fieldKey]);
    if(normalized!==undefined)result[fieldKey]=normalized;
  }
  return result;
}
const sameField=(a:unknown,b:unknown)=>JSON.stringify(normalizeField(a))===JSON.stringify(normalizeField(b));
const decoratorFields:Record<string,string[]>={
  table:["__mdastNode"],
  codeblock:["__code","__language","__meta"],
  frontmatter:["__yaml"],
  image:["__src","__altText","__title","__width","__height","__rest"],
  directive:["__mdastNode"],
  "mdx-jsx":["__mdastNode"],
  "compressed-wiki-link":["raw"],
  "compressed-markdown-embed":["image"],
};
const readDecoratorProps=(node:LexicalNode,names:string[]):Dict=>{
  const out:Dict={};
  for(const name of names){
    const value=normalizeField((node as unknown as Record<string,unknown>)[name]);
    if(value!==undefined)out[name]=value;
  }
  return out;
};
function patchDraftDecorator(previous:LexicalNode,next:LexicalNode):boolean{
  if(!$isDecoratorNode(previous)||!$isDecoratorNode(next)||previous.getType()!==next.getType())return false;
  const names=decoratorFields[previous.getType()];
  if(!names)return false;
  const before=readDecoratorProps(previous,names),after=readDecoratorProps(next,names);
  if(sameField(before,after))return true;
  const writable=previous.getWritable() as unknown as Record<string,unknown>;
  for(const name of names){
    if(sameField(before[name],after[name]))continue;
    const value=(next as unknown as Record<string,unknown>)[name];
    writable[name]=value===undefined?undefined:structuredClone(value);
  }
  return true;
}

export const canonicalDraft=(markdown:string)=>markdown.replace(/\r\n?/g,"\n").trimEnd();
/** Pending local changes are merged against the exact projection from which
 * they were made, never against an unverified remote file. */
export function mergeDraft(base:string,local:string,room:string){
  return mergeNoteText(canonicalDraft(base),canonicalDraft(local),canonicalDraft(room),true);
}
type Tree=SerializedLexicalNode&{children?:Tree[];indent?:number;value?:number};
// List item indentation is computed from attached ancestors, and item values
// are recomputed by Lexical from the enclosing list's start and child order.
// Detached Markdown imports have neither of those computed values yet. The
// parent/child structure, list start/type and task checked state are compared
// in full; only these redundant derived fields must not participate.
function projectionJSON(node:LexicalNode):Tree{
  const value={...node.exportJSON()} as Tree;
  if(node.getType()==="listitem"){delete value.indent;delete value.value;}
  return value;
}
function tree(node:LexicalNode):Tree{
  const value=projectionJSON(node);
  if($isElementNode(node))return {...value,children:node.getChildren().map(tree)};
  return value;
}
const key=(node:LexicalNode)=>JSON.stringify(normalizeField(tree(node)));
const attributes=(node:LexicalNode)=>{const {children,...props}=projectionJSON(node);return JSON.stringify(normalizeField(props));};
/** Update existing text nodes (and their Yjs identities), preserving
 * unchanged blocks/decorators. Insertions and deletions are actual tree
 * edits, rather than clearing and re-importing the shared root. */
function reconcileNode(old:LexicalNode,next:LexicalNode):LexicalNode{
  if(key(old)===key(next))return old;
  if(old.getType()!==next.getType())return next;
  if($isTextNode(old)&&$isTextNode(next)){
    const previous=old.getTextContent(),target=next.getTextContent();
    const changes=editorChanges(previous,target);
    if(changes){
      const selection=$getSelection(),points=$isRangeSelection(selection)?[selection.anchor,selection.focus].filter(p=>p.type==="text"&&p.key===old.getKey()):[];
      const offsets=points.map(p=>{let delta=0;for(const change of changes){if(p.offset<change.from)break;if(p.offset<=change.to)return change.from+delta+change.insert.length;delta+=change.insert.length-(change.to-change.from);}return p.offset+delta;});
      for(const change of [...changes].reverse())old.spliceText(change.from,change.to-change.from,change.insert,false);
      old.setFormat(next.getFormat()).setDetail(next.getDetail()).setMode(next.getMode()).setStyle(next.getStyle());
      for(const [i,point] of points.entries())point.set(old.getKey(),Math.min(target.length,offsets[i]!),"text");
      return old;
    }
    return next;
  }
  if($isElementNode(old)&&$isElementNode(next)&&attributes(old)===attributes(next)){
    reconcileChildren(old,next.getChildren());return old;
  }
  if(patchDraftDecorator(old,next))return old;
  if(old.getType()==="linebreak")return old;
  return next;
}
function reconcileChildren(parent:ElementNode,desired:LexicalNode[]){
  const previous=parent.getChildren();
  const before=previous.map(node=>({node,key:key(node)})),after=desired.map(node=>({node,key:key(node)}));
  const diff=diffArrays(before,after,{comparator:(a,b)=>a.key===b.key,timeout:150,maxEditLength:12000});
  if(!diff)throw Error("Draft structure is too complex to merge safely");
  const result:LexicalNode[]=[];
  let index=0,removed:LexicalNode[]=[],added:LexicalNode[]=[];
  const flush=()=>{
    // Retain the IDs of edited blocks and runs, including same-line edits.
    // Unchanged blocks are aligned by the exact semantic diff above.
    for(let i=0;i<added.length;i++){
      const a=added[i]!,r=removed[i];
      result.push(r?reconcileNode(r,a):a);
    }
    removed=[];added=[];
  };
  for(const part of diff){
    if(part.removed){removed.push(...previous.slice(index,index+part.value.length));index+=part.value.length;}
    else if(part.added)added.push(...part.value.map(x=>x.node));
    else {flush();result.push(...previous.slice(index,index+part.value.length));index+=part.value.length;}
  }
  flush();
  const keep=new Set(result.map(n=>n.getKey()));
  for(const node of previous)if(!keep.has(node.getKey()))node.remove(true);
  // Do not detach or move existing nodes whose relative positions already
  // match. This is important for nested editors and the native keyboard.
  // Lexical stores siblings as a linked list. The retained nodes are in
  // diff order, so insertions leave the current sibling in place.
  let current=parent.getFirstChild();
  for(const next of result){
    if(current?.getKey()===next.getKey()){current=current.getNextSibling();continue;}
    if(current)current.insertBefore(next);else parent.append(next);
  }
}
export type DraftBridge={
  markdown:()=>string;
  patch:(expected:string,next:string,mirror:boolean)=>string|undefined;
  canMirror:()=>boolean;
  sourceSelection?:(source:string)=>{anchor:number;head:number}|undefined;
  restoreSourceSelection?:(source:string,range:{anchor:number;head:number})=>boolean;
};
/** The supplied importer uses the exact MDXEditor visitors already registered
 * for this note. Parse into a detached container before touching any live
 * content. Discrete transactions make the source check and merge atomic. */
export function makeDraftBridge(editor:LexicalEditor,markdown:()=>string,parse:(root:ElementNode,markdown:string)=>void):DraftBridge{
  return {
    markdown,
    canMirror:()=>{
      const root=editor.getRootElement(),active=root?.ownerDocument.activeElement;
      return !editor.isComposing()&&(!root?.contains(active??null)||active===root);
    },
    patch(expected,next,mirror){
      if(canonicalDraft(markdown())!==canonicalDraft(expected)||editor.isComposing())return;
      if(canonicalDraft(expected)===canonicalDraft(next))return markdown();
      let applied=false;
      editor.update(()=>{
        const parsed=$createParagraphNode();
        parse(parsed,next);
        const children=parsed.getChildren(),expectedTree=children.map(key);
        reconcileChildren($getRoot(),children);
        const actualTree=$getRoot().getChildren().map(key);
        if(expectedTree.length!==actualTree.length||expectedTree.some((value,i)=>value!==actualTree[i]))throw Error("Draft projection could not be reproduced");
        applied=true;
      },{discrete:true,tag:mirror?[HISTORIC_TAG,SKIP_DOM_SELECTION_TAG,SKIP_SCROLL_INTO_VIEW_TAG]:[SKIP_DOM_SELECTION_TAG,SKIP_SCROLL_INTO_VIEW_TAG]});
      return applied?markdown():undefined;
    }
  };
}
