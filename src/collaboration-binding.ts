import {realmPlugin,addTopAreaChild$,setMarkdown$,readOnly$,rootEditor$,useCellValue,usePublisher} from "@mdxeditor/editor";
import {createBinding,createUndoManager,initLocalState,setLocalStateFocus,syncCursorPositions,syncLexicalUpdateToYjs,syncYjsChangesToLexical} from "@lexical/yjs";
import {$createParagraphNode,$getRoot,FOCUS_COMMAND,BLUR_COMMAND,UNDO_COMMAND,REDO_COMMAND,CAN_UNDO_COMMAND,CAN_REDO_COMMAND,COMMAND_PRIORITY_CRITICAL,SKIP_COLLAB_TAG,type LexicalEditor} from "lexical";
import {useEffect} from "react";
import {UndoManager,type Transaction,type YEvent,type XmlText} from "yjs";
import type {CollaborationSession} from "./collaboration-session";

type Options={session:CollaborationSession;source:string;overlay:HTMLElement;onError:(error:unknown)=>void};
export const collaborativeRichPlugin=realmPlugin<Options>({
  init(realm,options){
    if(options)realm.pub(addTopAreaChild$,()=>CollaborationMount(options));
  }
});
function CollaborationMount(options:Options){
  const editor=useCellValue(rootEditor$);
  const setMarkdown=usePublisher(setMarkdown$);
  const setReadOnly=usePublisher(readOnly$);
  useEffect(()=>{
    if(!editor)return;
      const {session,source,overlay,onError}=options;
      const {doc,provider}=session;
      const docMap=new Map([[session.config.document,doc]]);
      const binding=createBinding(editor,provider,session.config.document,doc,docMap);
      const shared=binding.root.getSharedType();
      const cursorContainer=overlay.ownerDocument.createElement("div");cursorContainer.className="compressed-collab-cursors";
      overlay.append(cursorContainer);binding.cursorsContainer=cursorContainer;
      const color="#"+((doc.clientID*2654435761>>>0)&0x7f7f7f|0x404040).toString(16).padStart(6,"0");
      const name=session.config.displayName.slice(0,80)||"Collaborator";
      initLocalState(provider,name,color,false,{});
      const renderCursors=()=>syncCursorPositions(binding,provider,{getAwarenessStates:(_binding,source)=>new Map([...source.awareness.getStates()].map(([id,state])=>[id,{...state,focusing:state.focusing||state.anchorPos!==null&&state.focusPos!==null}]))});
      const awareness=()=>{try{renderCursors();}catch(error){console.warn("Compressed collaboration cursor",error);}};
      overlay.addEventListener("scroll",awareness,true);overlay.ownerDocument.defaultView?.addEventListener("resize",awareness);
      provider.awareness.on("update",awareness);
      let disposed=false;
      const observer=(events:YEvent<XmlText>[],transaction:Transaction)=>{
        if(transaction.origin===binding)return;
        syncYjsChangesToLexical(binding,provider,events,transaction.origin instanceof UndoManager,renderCursors);
      };
      shared.observeDeep(observer);
      const unlisten=editor.registerUpdateListener(({prevEditorState,editorState,dirtyLeaves,dirtyElements,normalizedNodes,tags})=>{
        if(tags.has(SKIP_COLLAB_TAG)||disposed)return;
        syncLexicalUpdateToYjs(binding,provider,prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
      });
      const focus=editor.registerCommand(FOCUS_COMMAND,()=>{setLocalStateFocus(provider,name,color,true,{});return false;},COMMAND_PRIORITY_CRITICAL);
      const blur=editor.registerCommand(BLUR_COMMAND,()=>{setLocalStateFocus(provider,name,color,false,{});return false;},COMMAND_PRIORITY_CRITICAL);
      const undo=createUndoManager(binding,shared);
      const undoCommand=editor.registerCommand(UNDO_COMMAND,()=>{undo.undo();return true;},COMMAND_PRIORITY_CRITICAL);
      const redoCommand=editor.registerCommand(REDO_COMMAND,()=>{undo.redo();return true;},COMMAND_PRIORITY_CRITICAL);
      const undoStatus=()=>{editor.dispatchCommand(CAN_UNDO_COMMAND,undo.undoStack.length>0);editor.dispatchCommand(CAN_REDO_COMMAND,undo.redoStack.length>0);};
      undo.on("stack-item-added",undoStatus);undo.on("stack-item-popped",undoStatus);undo.on("stack-cleared",undoStatus);
      const boot=()=>new Promise<void>((resolve,reject)=>{
        if(disposed){reject(Error("Collaborative editor closed"));return;}
        if(!source.trim()){editor.update(()=>$getRoot().append($createParagraphNode()),{discrete:true});resolve();return;}
        // MDXEditor imports the original Markdown using its complete registered
        // visitor set. No duplicate node tree is created by later participants.
        const timeout=setTimeout(()=>{release();reject(Error("Initial rich-text import did not complete"));},5000);
        const release=editor.registerUpdateListener(()=>{if(shared.length){clearTimeout(timeout);release();undo.clear();resolve();}});
        setMarkdown(source);
      });
      void session.start(boot,()=>{
        if(disposed)return;
        setReadOnly(!session.editable);
        if(session.status==="error")console.warn("Compressed collaboration: "+session.error);
      }).catch(onError);
      return ()=>{
        disposed=true;shared.unobserveDeep(observer);unlisten();focus();blur();undoCommand();redoCommand();undo.destroy();
        provider.awareness.off("update",awareness);overlay.removeEventListener("scroll",awareness,true);overlay.ownerDocument.defaultView?.removeEventListener("resize",awareness);cursorContainer.remove();session.dispose();
      };
  },[editor,options.session]);
  return null;
}
