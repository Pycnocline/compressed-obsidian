import {useEffect} from "react";
import {useLexicalComposerContext} from "@lexical/react/LexicalComposerContext";
import {exportLexicalTreeToMdast,exportVisitors$,jsxComponentDescriptors$,jsxIsAvailable$,rootEditor$,useCellValue} from "@mdxeditor/editor";
import {$getRoot,$getNearestNodeFromDOMNode,COLLABORATION_TAG,HISTORIC_TAG,SKIP_COLLAB_TAG,type EditorState} from "lexical";
import {decoratorBindingFor,type NestedSnapshot} from "./collaboration-decorators";
import {sameInline} from "./collaboration-fields";
export function CollaborativeTableCell(){
  const [cellEditor]=useLexicalComposerContext(),rootEditor=useCellValue(rootEditor$);
  const visitors=useCellValue(exportVisitors$),jsx=useCellValue(jsxComponentDescriptors$),jsxAvailable=useCellValue(jsxIsAvailable$);
  useEffect(()=>{
    if(!rootEditor)return;
    let base:NestedSnapshot|undefined;
    const contents=(state:EditorState)=>state.read(()=>exportLexicalTreeToMdast({root:$getRoot(),visitors,jsxComponentDescriptors:jsx,jsxIsAvailable:jsxAvailable,addImportStatements:false}).children.find(n=>n.type==="paragraph")?.children??[],{editor:cellEditor});
    const locate=()=>{
      const element=cellEditor.getRootElement()?.closest<HTMLTableCellElement>("td,th"),row=element?.parentElement,body=row?.parentElement,table=body?.closest("table");
      if(!element||!row||!body||!table||body.tagName!=="TBODY")return;
      const y=Array.from(body.children).indexOf(row),x=Array.from(row.children).filter(c=>!c.hasAttribute("data-tool-cell")).indexOf(element);
      if(x<0||y<0)return;
      const key=rootEditor.getEditorState().read(()=>{const node=$getNearestNodeFromDOMNode(table);return node?.getType()==="table"?node.getKey():undefined;},{editor:rootEditor});
      if(key)return {key,x,y};
    };
    const refresh=(value:unknown)=>{
      const manager=decoratorBindingFor(rootEditor),location=locate();
      if(manager&&location){const found=manager.cellBase(location.key,location.y,location.x,value,base?.clientId);if(found)base=found;}
    };
    const unregister=cellEditor.registerUpdateListener(({prevEditorState,editorState,dirtyElements,dirtyLeaves,tags})=>{
      if(!dirtyElements.size&&!dirtyLeaves.size)return;
      const manager=decoratorBindingFor(rootEditor);
      if(!manager)return;
      const next=contents(editorState);
      if(tags.has(HISTORIC_TAG)||tags.has(COLLABORATION_TAG)||tags.has(SKIP_COLLAB_TAG)){refresh(next);return;}
      const previous=contents(prevEditorState);
      if(sameInline(previous,next)){refresh(next);return;}
      if(!base||!sameInline(base.visible,previous))refresh(previous);
      if(!base||!sameInline(base.visible,previous))throw Error("Collaborative table cell could not bind its previous state");
      base=manager.editNested(base,next);
    });
    const rootUpdate=rootEditor.registerUpdateListener(()=>refresh(contents(cellEditor.getEditorState())));
    const mounted=cellEditor.registerRootListener(()=>refresh(contents(cellEditor.getEditorState())));
    refresh(contents(cellEditor.getEditorState()));
    return ()=>{unregister();rootUpdate();mounted();};
  },[cellEditor,rootEditor,visitors,jsx,jsxAvailable]);
  return null;
}
