/** Native mobile keyboards require a direct user activation. Lexical's
 * scheduled editor updates are too late for WKWebView in particular.
 * Never synthesize typing or focus on a scroll, long press, link or widget. */
const excluded="button,a,input,textarea,select,[role=button],[contenteditable=false],.compressed-code-header,.compressed-embed-surface,.compressed-image-resize-overlay,.compressed-toolbar-slot,[data-lexical-decorator]";
export function installMobileEditorTap(host:HTMLElement,mount:HTMLElement,isMobile:()=>boolean,keyboardVisible:()=>boolean,realMobile:()=>boolean,onTap:()=>void){
  const doc=host.ownerDocument,win=doc.defaultView!;
  let touch:{id:number;x:number;y:number;since:number;editable:HTMLElement}|undefined;
  let recoveredAt=-Infinity;
  const editableAt=(target:EventTarget|null)=>{
    if(!(target instanceof win.Element)||(!mount.contains(target)&&!target.closest(".compressed-note-page"))||!host.contains(target)||target.closest(".compressed-title-slot")||target.closest(excluded)||target.closest(".compressed-editor-staging"))return;
    const edit=target.closest<HTMLElement>("[contenteditable=true],[contenteditable=plaintext-only]")??mount.querySelector<HTMLElement>(".compressed-editor-surface:not(.compressed-editor-staging) .compressed-note-content[contenteditable=true]");
    if(edit&&edit.isContentEditable&&!edit.closest("[contenteditable=false]"))return edit;
    // A table/code cell may live in a non-editable Lexical decorator; let
    // its own editor handle the gesture rather than focusing the root.
  };
  let touchendBound=false;
  const unbindEnd=()=>{
    if(!touchendBound)return;touchendBound=false;
    doc.removeEventListener("touchend",end,true);
    host.removeEventListener("touchcancel",reset,true);
  };
  const reset=()=>{touch=undefined;unbindEnd();};
  const start=(e:TouchEvent)=>{
    reset();if(!isMobile()||e.touches.length!==1)return;
    const editable=editableAt(e.target),t=e.changedTouches[0];if(!editable||!t)return;
    touch={id:t.identifier,x:t.clientX,y:t.clientY,since:performance.now(),editable};
    touchendBound=true;
    doc.addEventListener("touchend",end,{capture:true,passive:false});
    host.addEventListener("touchcancel",reset,true);
  };
  const move=(e:TouchEvent)=>{
    if(!touch)return;
    const t=Array.from(e.touches).find(t=>t.identifier===touch?.id);
    if(e.touches.length!==1||!t||Math.hypot(t.clientX-touch.x,t.clientY-touch.y)>12)reset();
  };
  const focus=(edit:HTMLElement,x:number,y:number)=>{
    if(!edit.isConnected||!edit.isContentEditable)return false;
    onTap();
    const active=doc.activeElement===edit;
    if(active&&(!realMobile()||keyboardVisible()))return false;
    const selection=doc.getSelection();
    // Compute the user's actual caret before any focus-induced layout shift.
    const legacy=doc as Document&{caretRangeFromPoint?:(x:number,y:number)=>Range|null;caretPositionFromPoint?:(x:number,y:number)=>{offsetNode:Node;offset:number}|null};
    let caret=legacy.caretRangeFromPoint?.(x,y)??undefined;
    if(!caret){
      const p=legacy.caretPositionFromPoint?.(x,y);
      if(p){caret=doc.createRange();caret.setStart(p.offsetNode,p.offset);caret.collapse(true);}
    }
    if(caret&&!edit.contains(caret.startContainer))caret=undefined;
    if(!caret&&selection?.anchorNode&&edit.contains(selection.anchorNode)&&selection.isCollapsed&&selection.rangeCount)caret=selection.getRangeAt(0).cloneRange();
    // On iOS a dismissed keyboard can leave the DOM focused. Re-arm the
    // keyboard on the next actual tap, synchronously within touchend.
    if(active)edit.blur();
    // Plain focus is intentional: WKWebView must process this during the
    // trusted touch event, not a later Lexical transaction or animation.
    edit.focus();
    if(caret&&edit.contains(caret.startContainer)&&selection){selection.removeAllRanges();selection.addRange(caret);}
    else if(!selection?.anchorNode||!edit.contains(selection.anchorNode)){const end=doc.createRange();end.selectNodeContents(edit);end.collapse(false);selection?.removeAllRanges();selection?.addRange(end);}
    return doc.activeElement===edit;
  };
  const end=(e:TouchEvent)=>{
    const gesture=touch;reset();
    if(!gesture||performance.now()-gesture.since>450)return;
    const t=Array.from(e.changedTouches).find(t=>t.identifier===gesture.id);
    if(!t||Math.hypot(t.clientX-gesture.x,t.clientY-gesture.y)>12)return;
    // If explicit recovery succeeded, suppress the synthetic click and
    // subsequent host touch handlers that could focus the hidden CM view.
    // Normal taps, selection, scroll, widgets and long presses stay native.
    if(focus(gesture.editable,t.clientX,t.clientY)){recoveredAt=performance.now();if(e.cancelable)e.preventDefault();e.stopPropagation();}
  };
  const click=(e:MouseEvent)=>{
    // Some mobile shells deliver only a trusted click (including VoiceOver
    // activation). Recover there too, without double-focusing the same tap
    // or interrupting multi-click text selection.
    if(!isMobile()||!e.isTrusted||e.detail>1||performance.now()-recoveredAt<400)return;
    const edit=editableAt(e.target);
    const selection=doc.getSelection();
    if(!edit||selection&&!selection.isCollapsed&&edit.contains(selection.anchorNode))return;
    if(focus(edit,e.clientX,e.clientY)){recoveredAt=performance.now();if(e.cancelable)e.preventDefault();e.stopPropagation();}
  };
  host.addEventListener("touchstart",start,{capture:true,passive:true});
  host.addEventListener("touchmove",move,{capture:true,passive:true});
  host.addEventListener("click",click,true);
  return()=>{reset();host.removeEventListener("touchstart",start,true);host.removeEventListener("touchmove",move,true);host.removeEventListener("click",click,true);};
}
