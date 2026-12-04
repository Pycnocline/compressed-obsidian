import {$getRoot,$getSelection,$createRangeSelection,$setSelection,$isRangeSelection,$isTextNode,$isElementNode,$getNodeByKey,SKIP_SCROLL_INTO_VIEW_TAG,type LexicalEditor,type LexicalNode,type RangeSelection} from "lexical";
import type {LexicalVisitor} from "@mdxeditor/editor";
import {editorChanges} from "./sync-text";

type Position={key:string;offset:number};
type SourceRange={anchor:number;head:number};
type Export=(visitors?:LexicalVisitor[])=>string;
type Marker=Position&{token:string};

// Exact projection: inject markers into the export visitor's read-only view
// of text nodes, not into Lexical/Yjs. Accept only when stripping markers
// reproduces the unmodified serialization byte for byte.
function markedExport(exportMarkdown:Export,visitors:LexicalVisitor[],marks:Marker[]){
  const byKey=new Map<string,Marker[]>();
  for(const m of marks){const list=byKey.get(m.key)??[];list.push(m);byKey.set(m.key,list);}
  return exportMarkdown(visitors.map(v=>({...v,visitLexicalNode:args=>{
    const node=args.lexicalNode as LexicalNode,list=byKey.get(node.getKey());
    if(!list||!$isTextNode(node)){v.visitLexicalNode?.(args);return;}
    let text=node.getTextContent();
    for(const m of [...list].sort((a,b)=>b.offset-a.offset))text=text.slice(0,m.offset)+m.token+text.slice(m.offset);
    const proxy=new Proxy(node,{get(target,key,receiver){return key==="getTextContent"?()=>text:Reflect.get(target,key,receiver);}});
    v.visitLexicalNode?.({...args,lexicalNode:proxy} as typeof args);
  }})));
}
function positions(exportMarkdown:Export,visitors:LexicalVisitor[],points:Position[]){
  const plain=exportMarkdown(),prefix="CWSelection"+crypto.randomUUID().replace(/-/g,"")+"Z";
  const marks=points.map((p,i)=>({...p,token:prefix+i+"Z"}));
  if(plain.includes(prefix))return;
  const marked=markedExport(exportMarkdown,visitors,marks);
  const ordered=marks.map((m,i)=>({i,token:m.token,at:marked.indexOf(m.token)}));
  if(ordered.some(m=>m.at<0||marked.indexOf(m.token,m.at+m.token.length)>=0))return;
  ordered.sort((a,b)=>a.at-b.at);
  let stripped="",at=0;const offsets:number[]=[];
  for(const m of ordered){stripped+=marked.slice(at,m.at);offsets[m.i]=stripped.length;at=m.at+m.token.length;}
  stripped+=marked.slice(at);
  if(stripped!==plain)return;
  return {plain,offsets};
}
// Map between canonical Markdown and the original formatting. An endpoint
// inside an altered syntax token has no exact correspondence.
export function mapToolbarOffset(from:string,to:string,offset:number):number|undefined{
  if(offset<0||offset>from.length)return;
  if(from===to)return offset;
  const edits=editorChanges(from,to);if(!edits)return;
  let delta=0;
  for(const e of edits){
    if(offset<e.from)break;
    if(offset===e.from&&e.from===e.to){
      if(e.from===from.length&&/^\s*$/.test(e.insert))return offset+delta;
      if(e.from===0&&/^\s*$/.test(e.insert)){delta+=e.insert.length;continue;}
      return;
    }
    if(offset===e.from)return offset+delta;
    if(offset<e.to)return;
    delta+=e.insert.length-(e.to-e.from);
  }
  return offset+delta;
}
function point(p:RangeSelection["anchor"]):Position|undefined{
  const n=p.getNode();
  if(p.type==="text"&&$isTextNode(n))return {key:n.getKey(),offset:p.offset};
  if(!$isElementNode(n))return;
  const after=n.getChildAtIndex(p.offset),before=n.getChildAtIndex(p.offset-1);
  const first=after&&($isTextNode(after)?after:$isElementNode(after)?after.getAllTextNodes()[0]:undefined);
  if(first)return {key:first.getKey(),offset:0};
  const last=before&&($isTextNode(before)?before:$isElementNode(before)?before.getAllTextNodes().slice(-1)[0]:undefined);
  if(last)return {key:last.getKey(),offset:last.getTextContentSize()};
}
export function captureToolbarSelection(editor:LexicalEditor,saved:RangeSelection|null,exportMarkdown:Export,visitors:LexicalVisitor[],source:string):SourceRange|undefined{
  return editor.getEditorState().read(()=>{
    const selection=$getSelection()??saved;
    if(!source.trim())return {anchor:0,head:0};
    if(!$isRangeSelection(selection))return;
    if(!$getNodeByKey(selection.anchor.key)||!$getNodeByKey(selection.focus.key))return;
    const a=point(selection.anchor),b=point(selection.focus);if(!a||!b)return;
    const result=positions(exportMarkdown,visitors,[a,b]);if(!result)return;
    const anchor=mapToolbarOffset(result.plain,source,result.offsets[0]!),head=mapToolbarOffset(result.plain,source,result.offsets[1]!);
    if(anchor===undefined||head===undefined)return;
    return {anchor,head};
  });
}
/** Restore the requested selection when it corresponds exactly to text.
 * Never guess a position inside markup or a decorator. */
export function restoreToolbarSelection(editor:LexicalEditor,exportMarkdown:Export,visitors:LexicalVisitor[],source:string,range:SourceRange){
  let mapped:[Position,Position]|undefined;
  editor.getEditorState().read(()=>{
    const nodes=$getRoot().getAllTextNodes();if(!nodes.length||nodes.length>512)return;
    const points=nodes.flatMap(n=>[{key:n.getKey(),offset:0},{key:n.getKey(),offset:n.getTextContentSize()}]);
    const projection=positions(exportMarkdown,visitors,points);if(!projection)return;
    const offsets=[range.anchor,range.head].map(x=>mapToolbarOffset(source,projection.plain,x));
    const find=(offset:number|undefined):Position|undefined=>{
      if(offset===undefined)return;
      for(let i=0;i<nodes.length;i++){
        const start=projection.offsets[2*i]!,end=projection.offsets[2*i+1]!,node=nodes[i]!;
        if(offset<start||offset>end)continue;
        const content=node.getTextContent(),encoded=projection.plain.slice(start,end);
        const position=mapToolbarOffset(encoded,content,offset-start);
        if(position!==undefined)return {key:node.getKey(),offset:position};
      }
    };
    const a=find(offsets[0]),b=find(offsets[1]);if(a&&b)mapped=[a,b];
  });
  if(!mapped)return false;
  const [a,b]=mapped;
  editor.update(()=>{
    const current=$getSelection(),selection=$isRangeSelection(current)?current:$createRangeSelection();
    selection.anchor.set(a.key,a.offset,"text");selection.focus.set(b.key,b.offset,"text");
    if(selection!==current)$setSelection(selection);
  },{discrete:true,tag:SKIP_SCROLL_INTO_VIEW_TAG});
  return true;
}
