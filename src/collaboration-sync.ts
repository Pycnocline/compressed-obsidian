import {syncLexicalUpdateToYjs,type Binding,type Provider} from "@lexical/yjs";
import {COLLABORATION_TAG,HISTORIC_TAG,type EditorState,type LexicalEditor,type LexicalNode} from "lexical";

type InternalNode=LexicalNode&{
  __parent?:string|null;
  __prev?:string|null;
  __next?:string|null;
  __first?:string|null;
  __last?:string|null;
  __size?:number;
  __text?:string;
};

type CollabNodeLike={
  _key:string;
  _type?:string;
  _text?:string;
  _children?:CollabNodeLike[];
  splice?:(binding:Binding,index:number,delCount:number)=>void;
};

type NodeMap=ReadonlyMap<string,LexicalNode>;

/** True when Lexical has an uncommitted local update that is not tagged as
 * coming from collaboration or undo/redo history. */
export function hasLocalPendingUpdate(editor:LexicalEditor):boolean{
  return editor._pendingEditorState!==null&&
    !editor._updateTags.has(COLLABORATION_TAG)&&
    !editor._updateTags.has(HISTORIC_TAG);
}

/** True when Lexical has an uncommitted update carrying collaboration or
 * undo/redo tags that could merge into a subsequent local edit. */
export function hasCollaborationPendingUpdate(editor:LexicalEditor):boolean{
  return editor._pendingEditorState!==null&&
    (editor._updateTags.has(COLLABORATION_TAG)||editor._updateTags.has(HISTORIC_TAG));
}

/** Commit any queued local Lexical updates before applying a tagged
 * collaboration or decorator update, so Lexical never merges the tag into
 * a pending local edit such as a Markdown shortcut replacement. */
export function flushLocalPendingUpdates(editor:LexicalEditor):void{
  if(editor._updating)return;
  for(let i=0;i<16&&hasLocalPendingUpdate(editor);i++){
    const before=editor._pendingEditorState;
    editor.update(()=>{},{discrete:true});
    if(editor._pendingEditorState===before)break;
  }
}

/** Commit a pending collaboration/history update before returning control to
 * the event loop, so the next local edit starts with a clean tag set. */
export function flushCollaborationPendingUpdates(editor:LexicalEditor):void{
  if(editor._updating)return;
  if(hasCollaborationPendingUpdate(editor)){
    editor.update(()=>{},{discrete:true});
  }
}

/** Verify that a CollabElementNode tree's keys and child order match the
 * given Lexical node map. Zero-allocation walk for fast invariant checks. */
export function collabElementMatchesNodeMap(collab:CollabNodeLike,nodeMap:NodeMap,lexicalKey:string):boolean{
  if(collab._key!==lexicalKey)return false;
  const lexicalNode:InternalNode|undefined=nodeMap.get(lexicalKey);
  if(!lexicalNode)return false;
  const children=collab._children;
  if(children===undefined)return true;
  if(lexicalNode.__size!==children.length)return false;
  let childKey=lexicalNode.__first??null;
  for(let i=0;i<children.length;i++){
    const child=children[i];
    if(!child||childKey===null||child._key!==childKey)return false;
    if(child._children!==undefined&&!collabElementMatchesNodeMap(child,nodeMap,childKey))return false;
    const childNode:InternalNode|undefined=nodeMap.get(childKey);
    childKey=childNode?.__next??null;
  }
  return childKey===null;
}

function shallowCloneNode(node:LexicalNode):InternalNode{
  const proto=Object.getPrototypeOf(node) as object|null;
  return Object.assign(Object.create(proto),node) as InternalNode;
}

function pruneAndBuildNodeMap(
  binding:Binding,
  collab:CollabNodeLike,
  parentKey:string|null,
  nextNodeMap:NodeMap,
  prevNodeMap:NodeMap,
  lastNodeMap:NodeMap|null,
  out:Map<string,LexicalNode>
):InternalNode|null{
  const nextNode=nextNodeMap.get(collab._key);
  const prevCandidate:InternalNode|undefined=prevNodeMap.get(collab._key);
  const lastCandidate:InternalNode|undefined=lastNodeMap?.get(collab._key);
  const sourceNode=prevCandidate&&(collab._text===undefined||prevCandidate.__text===collab._text)?prevCandidate:lastCandidate;
  if(!nextNode||!sourceNode)return null;
  if(nextNode.getType()!==sourceNode.getType())return null;
  if(collab._type!==undefined&&collab._type!==sourceNode.getType())return null;
  if(collab._text!==undefined&&sourceNode.__text!==collab._text)return null;

  const clone=shallowCloneNode(sourceNode);
  clone.__parent=parentKey;
  clone.__prev=null;
  clone.__next=null;

  const children=collab._children;
  if(children!==undefined){
    const surviving:InternalNode[]=[];
    for(let i=children.length-1;i>=0;i--){
      const child=children[i];
      if(!child)continue;
      const built=pruneAndBuildNodeMap(binding,child,collab._key,nextNodeMap,prevNodeMap,lastNodeMap,out);
      if(built){
        surviving.push(built);
      }else{
        collab.splice?.(binding,i,1);
      }
    }
    surviving.reverse();
    for(let i=0;i<surviving.length;i++){
      const current=surviving[i]!;
      current.__prev=i>0?surviving[i-1]!.__key:null;
      current.__next=i+1<surviving.length?surviving[i+1]!.__key:null;
      out.set(current.__key,current);
    }
    clone.__first=surviving.length>0?surviving[0]!.__key:null;
    clone.__last=surviving.length>0?surviving[surviving.length-1]!.__key:null;
    clone.__size=surviving.length;
  }

  out.set(clone.__key,clone);
  return clone;
}

function buildAlignedPrevState(
  binding:Binding,
  nextEditorState:EditorState,
  prevEditorState:EditorState,
  lastSyncedState:EditorState|null
):EditorState{
  const out=new Map<string,LexicalNode>();
  const root=binding.root as unknown as CollabNodeLike;
  const builtRoot=pruneAndBuildNodeMap(
    binding,
    root,
    null,
    nextEditorState._nodeMap,
    prevEditorState._nodeMap,
    lastSyncedState?._nodeMap??null,
    out
  );
  if(!builtRoot){
    const fallbackRoot=prevEditorState._nodeMap.get("root")??nextEditorState._nodeMap.get("root");
    if(fallbackRoot){
      const children=root._children;
      if(children){
        for(let i=children.length-1;i>=0;i--)root.splice?.(binding,i,1);
      }
      const clone=shallowCloneNode(fallbackRoot);
      clone.__parent=null;
      clone.__prev=null;
      clone.__next=null;
      clone.__first=null;
      clone.__last=null;
      clone.__size=0;
      out.set("root",clone);
    }
  }
  return {_nodeMap:out,_selection:null} as unknown as EditorState;
}

/** Wrap syncLexicalUpdateToYjs with a tree-alignment invariant guard so a
 * skipped or desynced node replacement can never enter @lexical/yjs's
 * getPrevNode() === null blind-append loop. */
export function createSafeLexicalToYjsSync(binding:Binding,provider:Provider){
  let lastSyncedState:EditorState|null=null;
  let warnedRecovery=false;
  const root=binding.root as unknown as CollabNodeLike;
  return (
    prevEditorState:EditorState,
    editorState:EditorState,
    dirtyElements:Map<string,boolean>,
    dirtyLeaves:Set<string>,
    normalizedNodes:Set<string>,
    tags:Set<string>
  ):void=>{
    if(tags.has(COLLABORATION_TAG)||tags.has(HISTORIC_TAG)){
      syncLexicalUpdateToYjs(binding,provider,prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
      if(collabElementMatchesNodeMap(root,editorState._nodeMap,"root"))lastSyncedState=editorState;
      return;
    }
    let effectivePrev=prevEditorState;
    if(dirtyElements.has("root")&&!collabElementMatchesNodeMap(root,prevEditorState._nodeMap,"root")){
      if(!warnedRecovery){
        warnedRecovery=true;
        console.warn("Compressed collaboration: recovered desynced Yjs tree before syncing local update");
      }
      if(lastSyncedState!==null&&collabElementMatchesNodeMap(root,lastSyncedState._nodeMap,"root")){
        effectivePrev=lastSyncedState;
      }else{
        effectivePrev=buildAlignedPrevState(binding,editorState,prevEditorState,lastSyncedState);
      }
    }
    syncLexicalUpdateToYjs(binding,provider,effectivePrev,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
    if(collabElementMatchesNodeMap(root,editorState._nodeMap,"root"))lastSyncedState=editorState;
  };
}
