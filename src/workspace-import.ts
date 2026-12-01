import { createRootEditorSubscription$, insertMarkdown$, realmPlugin } from "@mdxeditor/editor";
import { $createRangeSelection, $getNearestNodeFromDOMNode, $getNodeByKey, $getRoot, $getSelection, $isElementNode, $isRangeSelection, $isTextNode, $setSelection, SKIP_SCROLL_INTO_VIEW_TAG, type RangeSelection } from "lexical";
import { Notice, type App, type MarkdownView } from "obsidian";
import { RESOURCE_DRAG_TYPE, workspaceStore } from "./workspace-store";
import { tr } from "./settings";

export const workspaceImportPlugin=realmPlugin<{app:App;view:MarkdownView;path:string}>({
  init(realm,options){
    if(!options)return;
    const {app,view,path}=options;
    realm.pub(createRootEditorSubscription$,editor=>{
      let root:HTMLElement|null=null;
      const handler=(event:ClipboardEvent|DragEvent)=>{
        const store=workspaceStore(app);
        if(!store?.enabled)return;
        const transfer="clipboardData" in event?event.clipboardData:event.dataTransfer;
        const files=Array.from(transfer?.files||[]),resource=transfer?.getData(RESOURCE_DRAG_TYPE);
        if((!files.length&&!resource)||!root)return;
        event.preventDefault();event.stopImmediatePropagation();
        const currentRoot=root;
        let range:RangeSelection|null=null;
        const original=view.editor.getValue();
        // Drop at the actual hit-tested caret rather than the prior selection.
        if("clientX" in event){
          const doc=currentRoot.ownerDocument;
          const position=doc.caretRangeFromPoint?.(event.clientX,event.clientY);
          if(position&&currentRoot.contains(position.startContainer)){
            editor.update(()=>{
              const node=$getNearestNodeFromDOMNode(position.startContainer);
              if($isTextNode(node)||$isElementNode(node)){
                const offset=Math.min(position.startOffset,$isTextNode(node)?node.getTextContentSize():node.getChildrenSize());
                const type=$isTextNode(node)?"text":"element";
                const next=$createRangeSelection();next.anchor.set(node.getKey(),offset,type);next.focus.set(node.getKey(),offset,type);
                $setSelection(next);range=next.clone();
              }
            },{discrete:true,tag:SKIP_SCROLL_INTO_VIEW_TAG});
          }
        }
        if(!range)range=editor.getEditorState().read(()=>{const selection=$getSelection();return $isRangeSelection(selection)?selection.clone():null;});
        void (async()=>{
          try{
            const links:string[]=[];
            const existing=resource?store.fileFor(resource):null;if(existing)links.push(store.link(existing,path,existing.extension!=="md"));
            for(const f of files){const saved=await store.importFile(f);links.push(store.link(saved,path,true));}
            if(!currentRoot.isConnected||view.file?.path!==path||view.editor.getValue()!==original){
              new Notice(tr("Files saved. The original note changed; insert them from the workspace.","文件已保存，但原笔记已变化，请从工作台插入。"));return;
            }
            if(!links.length)return;
            currentRoot.focus({preventScroll:true});
            editor.update(()=>{
              if(range&&$getNodeByKey(range.anchor.key)&&$getNodeByKey(range.focus.key))$setSelection(range.clone());
              else $getRoot().selectEnd();
            },{discrete:true,tag:SKIP_SCROLL_INTO_VIEW_TAG});
            realm.pub(insertMarkdown$,links.join("\n\n"));
          }catch(error){
            console.warn("Compressed Obsidian: attachment import failed",error);
            new Notice(tr("Attachment import failed.","附件导入失败。"));
          }
        })();
      };
      const dragover=(event:DragEvent)=>{if(workspaceStore(app)?.enabled&&event.dataTransfer?.types.some(t=>t==="Files"||t===RESOURCE_DRAG_TYPE)){event.preventDefault();event.dataTransfer.dropEffect="copy";}};
      const detach=()=>{root?.removeEventListener("paste",handler,true);root?.removeEventListener("drop",handler,true);root?.removeEventListener("dragover",dragover,true);};
      const remove=editor.registerRootListener(element=>{
        detach();root=element;
        root?.addEventListener("paste",handler,true);root?.addEventListener("drop",handler,true);root?.addEventListener("dragover",dragover,true);
      });
      return()=>{detach();remove();};
    });
  }
});
