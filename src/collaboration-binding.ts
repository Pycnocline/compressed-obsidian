import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {realmPlugin,addTopAreaChild$,addTableCellEditorChild$,setMarkdown$,readOnly$,rootEditor$,markdown$,useCellValue,usePublisher} from "@mdxeditor/editor";
import {createBinding,createUndoManager,initLocalState,setLocalStateFocus,syncCursorPositions,syncYjsChangesToLexical} from "@lexical/yjs";
import {$createParagraphNode,$getRoot,FOCUS_COMMAND,BLUR_COMMAND,UNDO_COMMAND,REDO_COMMAND,COMMAND_PRIORITY_CRITICAL,SKIP_COLLAB_TAG} from "lexical";
import {useEffect} from "react";
import {UndoManager,type Transaction,type YEvent,type XmlText} from "yjs";
import {CollaborativeTableCell} from "./collaboration-nested";
import {DecoratorBinding,decoratorExclusions} from "./collaboration-decorators";
import {createSafeLexicalToYjsSync,flushCollaborationPendingUpdates,flushLocalPendingUpdates} from "./collaboration-sync.ts";
import type {CollaborationSession} from "./collaboration-session";

type Options={session:CollaborationSession;source:string;overlay:HTMLElement;onError:(error:unknown)=>void;onProjection:(markdown:string)=>void};
export const collaborativeRichPlugin=realmPlugin<Options>({
  init(realm,options){
    if(options){realm.pub(addTopAreaChild$,()=>CollaborationMount(options,()=>realm.getValue(markdown$)));realm.pub(addTableCellEditorChild$,CollaborativeTableCell);}
  }
});
function CollaborationMount(options:Options,currentMarkdown:()=>string){
  const editor=useCellValue(rootEditor$);
  const setMarkdown=usePublisher(setMarkdown$);
  const setReadOnly=usePublisher(readOnly$);
  useEffect(()=>{
    if(!editor)return;
      const {session,source,overlay,onError}=options;
      const {doc,provider}=session;
      const docMap=new Map([[session.config.document,doc]]);
      const binding=createBinding(editor,provider,session.config.document,doc,docMap,decoratorExclusions(editor));
      const shared=binding.root.getSharedType();
      const undo=createUndoManager(binding,shared),managers=new Map<UndoManager,(redo:boolean)=>boolean>();
      let order=0;
      const stamp=Symbol("compressed-collab-undo-order");
      const undoStatus=()=>{
        const history=[...managers.keys()];
        session.setHistoryAvailability(history.some(manager=>manager.undoStack.length>0),history.some(manager=>manager.redoStack.length>0));
      };
      const registerUndo=(manager:UndoManager,run:(redo:boolean)=>boolean)=>{
        managers.set(manager,run);
        const changed=({stackItem}:{stackItem:{meta:Map<unknown,unknown>}})=>{
          if(!manager.undoing&&!manager.redoing){
            // New local changes invalidate redo across all field documents.
            for(const other of managers.keys())if(other!==manager){other.clear(false,true);other.stopCapturing();}
          }
          stackItem.meta.set(stamp,++order);undoStatus();
        };
        manager.on("stack-item-added",changed);manager.on("stack-item-updated",changed);
        manager.on("stack-item-popped",undoStatus);manager.on("stack-cleared",undoStatus);
      };
      registerUndo(undo,redo=>!!(redo?undo.redo():undo.undo()));
      const decorators=new DecoratorBinding(binding,registerUndo);
      const performUndo=(redo:boolean)=>{
        const sorted=[...managers].filter(([manager])=>(redo?manager.redoStack:manager.undoStack).length).sort(([a],[b])=>{
          const aa=redo?a.redoStack:a.undoStack,bb=redo?b.redoStack:b.undoStack;
          return Number(bb[bb.length-1]?.meta.get(stamp)??0)-Number(aa[aa.length-1]?.meta.get(stamp)??0);
        });
        for(const [,run] of sorted)if(run(redo))break;
        undoStatus();return true;
      };
      const cursorContainer=overlay.ownerDocument.createElement("div");cursorContainer.className="compressed-collab-cursors";
      overlay.append(cursorContainer);binding.cursorsContainer=cursorContainer;
      const color="#"+((doc.clientID*2654435761>>>0)&0x7f7f7f|0x404040).toString(16).padStart(6,"0");
      const name=session.config.displayName.slice(0,80)||"Collaborator";
      initLocalState(provider,name,color,false,{});
      const win=overlay.ownerDocument.defaultView;
      const renderCursors=()=>{
        if(provider.awareness.getStates().size<=1&&!cursorContainer.childElementCount)return;
        syncCursorPositions(binding,provider,{getAwarenessStates:(_binding,source)=>new Map([...source.awareness.getStates()].map(([id,state])=>[id,{...state,focusing:state.focusing||state.anchorPos!==null&&state.focusPos!==null}]))});
      };
      let cursorFrame:number|undefined;
      const awareness=()=>{
        if(cursorFrame!==undefined)return;
        if(provider.awareness.getStates().size<=1&&!cursorContainer.childElementCount)return;
        const run=()=>{cursorFrame=undefined;try{renderCursors();}catch(error){console.warn("Compressed collaboration cursor",error);}};
        if(win)cursorFrame=win.requestAnimationFrame(run);else run();
      };
      overlay.addEventListener("scroll",awareness,{capture:true,passive:true});win?.addEventListener("resize",awareness,{passive:true});
      provider.awareness.on("update",awareness);
      let disposed=false;
      let projectQueued=false;
      const syncToYjs=createSafeLexicalToYjsSync(binding,provider);
      const scheduleDecoratorProject=()=>{
        if(projectQueued||disposed)return;
        projectQueued=true;
        queueMicrotask(()=>{
          projectQueued=false;
          if(!disposed)decorators.project(false);
        });
      };
      const observer=(events:YEvent<XmlText>[],transaction:Transaction)=>{
        if(transaction.origin===binding)return;
        flushLocalPendingUpdates(editor);
        syncYjsChangesToLexical(binding,provider,events,transaction.origin instanceof UndoManager,renderCursors);
      };
      shared.observeDeep(observer);
      const afterTransaction=(transaction:Transaction)=>{
        if(transaction.origin===binding)return;
        const sharedChanged=(transaction.changedParentTypes as ReadonlyMap<unknown,unknown>).has(shared);
        const decoratorsChanged=decorators.hasTransactionChanges(transaction);
        if(!sharedChanged&&!decoratorsChanged)return;
        decorators.project(sharedChanged,transaction.origin instanceof UndoManager);
        flushCollaborationPendingUpdates(editor);
      };
      doc.on("afterTransaction",afterTransaction);
      const unlisten=editor.registerUpdateListener(({prevEditorState,editorState,dirtyLeaves,dirtyElements,normalizedNodes,tags})=>{
        if(tags.has(SKIP_COLLAB_TAG)||disposed)return;
        let decoratorDirty=false;
        doc.transact(()=>{
          syncToYjs(prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
          decoratorDirty=decorators.capture(prevEditorState,editorState,tags,dirtyLeaves);
        },binding);
        if(decoratorDirty)scheduleDecoratorProject();
      });
      const focus=editor.registerCommand(FOCUS_COMMAND,()=>{setLocalStateFocus(provider,name,color,true,{});return false;},COMMAND_PRIORITY_CRITICAL);
      const blur=editor.registerCommand(BLUR_COMMAND,()=>{setLocalStateFocus(provider,name,color,false,{});return false;},COMMAND_PRIORITY_CRITICAL);
      const undoCommand=editor.registerCommand(UNDO_COMMAND,()=>performUndo(false),COMMAND_PRIORITY_CRITICAL);
      const redoCommand=editor.registerCommand(REDO_COMMAND,()=>performUndo(true),COMMAND_PRIORITY_CRITICAL);
      const boot=()=>new Promise<void>((resolve,reject)=>{
        if(disposed){reject(Error("Collaborative editor closed"));return;}
        if(!source.trim()){editor.update(()=>$getRoot().append($createParagraphNode()),{discrete:true});resolve();return;}
        // MDXEditor imports the original Markdown using its complete registered
        // visitor set. No duplicate node tree is created by later participants.
        const timeout=scheduleTimeout(()=>{release();reject(Error("Initial rich-text import did not complete"));},5000);
        const release=editor.registerUpdateListener(()=>{if(shared.length){cancelTimeout(timeout);release();for(const manager of managers.keys())manager.clear();resolve();}});
        setMarkdown(source);
      });
      const flushAndExport=()=>{
        try{editor.update(()=>{},{discrete:true});}catch{/* editor may already be closing */}
        return currentMarkdown();
      };
      let projectionDelivered=false,lastReadOnly=!session.editable;
      void session.start(boot,()=>{
        if(disposed)return;
        if(session.editable&&!projectionDelivered){
          projectionDelivered=true;options.onProjection(flushAndExport());
        }
        // Presence, acknowledgements and cursor changes must never toggle
        // Lexical editability or reset the focused contenteditable on iOS.
        const readOnly=!session.editable;
        if(lastReadOnly!==readOnly){lastReadOnly=readOnly;setReadOnly(readOnly);}
        if(session.status==="error")console.warn("Compressed collaboration: "+session.error);
      },source,flushAndExport).catch(onError);
      return ()=>{
        disposed=true;if(cursorFrame!==undefined)win?.cancelAnimationFrame(cursorFrame);doc.off("afterTransaction",afterTransaction);decorators.dispose();shared.unobserveDeep(observer);unlisten();focus();blur();undoCommand();redoCommand();undo.destroy();
        provider.awareness.off("update",awareness);overlay.removeEventListener("scroll",awareness,true);win?.removeEventListener("resize",awareness);cursorContainer.remove();session.detach();
      };
  },[editor,options.session]);
  return null;
}
