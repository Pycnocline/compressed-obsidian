import {domInstance} from "./dom-types";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { $createRangeSelection, $getNearestNodeFromDOMNode, $getNodeByKey, $isElementNode, $isTextNode, $setSelection, HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, type LexicalEditor } from "lexical";
import { setIcon } from "obsidian";
import { tr } from "./settings";
import type { ImageAttributes } from "./image-attributes";

type Size = Pick<ImageAttributes,"width"|"height">;
type Corner = "nw"|"ne"|"sw"|"se";
const tags=[HISTORY_PUSH_TAG,SKIP_DOM_SELECTION_TAG,SKIP_SCROLL_INTO_VIEW_TAG];
/** Move the existing decorator, not its exported Markdown or a dragged image
 * file. A single Lexical transaction is undoable and never duplicates bytes. */
function moveImage(editor:LexicalEditor,key:string,x:number,y:number){
  const root=editor.getRootElement();if(!root||!editor.isEditable())return;
  const doc=root.ownerDocument,hit=doc.elementFromPoint(x,y),source=editor.getElementByKey(key);
  if(!hit||!root.contains(hit)||source?.contains(hit))return;
  const range=doc.caretRangeFromPoint?.(x,y);
  if(!range||!root.contains(range.startContainer)||source?.contains(range.startContainer))return;
  editor.update(()=>{
    const image=$getNodeByKey(key),target=$getNearestNodeFromDOMNode(range.startContainer);
    if(!image||!image.isAttached()||!target||target===image||image.isParentOf(target))return;
    if($isTextNode(target)||$isElementNode(target)){
      const type=$isTextNode(target)?"text":"element";
      const offset=Math.max(0,Math.min(range.startOffset,$isTextNode(target)?target.getTextContentSize():target.getChildrenSize()));
      const selection=$createRangeSelection();selection.anchor.set(target.getKey(),offset,type);selection.focus.set(target.getKey(),offset,type);
      $setSelection(selection);selection.insertNodes([image]);
      // Do not leave a native text selection or summon the mobile keyboard.
      $setSelection(null);
    }else{
      const r=editor.getElementByKey(target.getKey())?.getBoundingClientRect();
      if(!r)return;
      if(y>r.top+r.height/2||x>r.left+r.width/2)target.insertAfter(image);else target.insertBefore(image);
      $setSelection(null);
    }
  },{tag:tags,discrete:true});
}

export function useImageGestures(ref:RefObject<HTMLElement|null>,editor:LexicalEditor,key:string,findHost:(element:HTMLElement)=>HTMLElement|null,resize:(size:Size)=>void){
  const latest=useRef({resize,findHost});latest.current={resize,findHost};
  useLayoutEffect(()=>{
    const anchor=ref.current,host=anchor&&latest.current.findHost(anchor);
    if(!host)return;
    const doc=host.ownerDocument,win=doc.defaultView;if(!win)return;
    let img:HTMLImageElement|null=null,overlay:HTMLElement|null=null,parent:HTMLElement|null=null;
    let oldPosition="",selected=false,locked=true,suppress=0,timer:number|undefined;
    let gesture:{kind:"mouse"|"touch";id:number;x:number;y:number;armed:boolean;moved:boolean}|null=null;
    let resizing:{id:number;corner:Corner;x:number;y:number;w:number;h:number;ratio:number;max:number;oldWidth:string;oldHeight:string;oldRatio:string;oldFit:string;next?:Size}|null=null;
    let ghost:HTMLElement|null=null,indicator:HTMLElement|null=null;
    const removeGhost=()=>{ghost?.remove();indicator?.remove();ghost=indicator=null;};
    const clearTimer=()=>{if(timer!==undefined)win.clearTimeout(timer);timer=undefined;};
    const layout=()=>{
      if(!img||!overlay||!parent||!selected||overlay.hidden)return;
      const r=img.getBoundingClientRect(),p=parent.getBoundingClientRect();
      Object.assign(overlay.style,{left:(r.left-p.left-parent.clientLeft+parent.scrollLeft)+"px",top:(r.top-p.top-parent.clientTop+parent.scrollTop)+"px",width:r.width+"px",height:r.height+"px"});
    };
    const select=(value:boolean)=>{
      selected=value;
      if(value)host.dispatchEvent(new CustomEvent("compressed-image-selected",{bubbles:true,detail:key}));
      if(overlay){overlay.hidden=!value;if(value)layout();}
    };
    const otherSelected=(e:Event)=>{if((e as CustomEvent).detail!==key&&selected&&!gesture&&!resizing)select(false);};
    const stop=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();};
    const mark=(x:number,y:number)=>{
      if(!img)return;
      if(!ghost){
        ghost=doc.createElement("div");ghost.className="compressed-image-drag-ghost";
        const clone=img.cloneNode(false) as HTMLImageElement;clone.removeAttribute("id");clone.draggable=false;ghost.append(clone);doc.body.append(ghost);
        indicator=doc.createElement("div");indicator.className="compressed-image-drop-indicator";doc.body.append(indicator);
      }
      Object.assign(ghost.style,{left:(x+12)+"px",top:(y+12)+"px"});
      const root=editor.getRootElement(),range=doc.caretRangeFromPoint?.(x,y);
      const valid=range&&root?.contains(range.startContainer)&&!editor.getElementByKey(key)?.contains(range.startContainer);
      const r=valid?range.getBoundingClientRect():null;
      if(indicator){indicator.hidden=!r;if(r)Object.assign(indicator.style,{left:r.left+"px",top:r.top+"px",height:Math.max(18,r.height)+"px"});}
    };
    let touchActive=false,mouseActive=false,resizeActive=false;
    const detachTouch=()=>{
      if(!touchActive)return;touchActive=false;
      win.removeEventListener("touchmove",touchMove,true);
      win.removeEventListener("touchend",touchEnd,true);
      win.removeEventListener("touchcancel",cancel,true);
    };
    const attachTouch=()=>{
      if(touchActive)return;touchActive=true;
      win.addEventListener("touchmove",touchMove,{capture:true,passive:false});
      win.addEventListener("touchend",touchEnd,{capture:true,passive:false});
      win.addEventListener("touchcancel",cancel,true);
    };
    const detachMouse=()=>{
      if(!mouseActive)return;mouseActive=false;
      doc.removeEventListener("pointermove",mouseMove,true);
      doc.removeEventListener("pointerup",mouseUp,true);
      doc.removeEventListener("pointercancel",pointerCancel,true);
    };
    const attachMouse=()=>{
      if(mouseActive)return;mouseActive=true;
      doc.addEventListener("pointermove",mouseMove,true);
      doc.addEventListener("pointerup",mouseUp,true);
      doc.addEventListener("pointercancel",pointerCancel,true);
    };
    const detachResize=()=>{
      if(!resizeActive)return;resizeActive=false;
      doc.removeEventListener("pointermove",resizeMove,true);
      doc.removeEventListener("pointerup",resizeEnd,true);
      doc.removeEventListener("pointercancel",pointerCancel,true);
    };
    const attachResize=()=>{
      if(resizeActive)return;resizeActive=true;
      doc.addEventListener("pointermove",resizeMove,true);
      doc.addEventListener("pointerup",resizeEnd,true);
      doc.addEventListener("pointercancel",pointerCancel,true);
    };
    const start=(kind:"mouse"|"touch",id:number,x:number,y:number)=>{
      if(!editor.isEditable()||resizing)return;
      clearTimer();gesture={kind,id,x,y,armed:kind==="mouse",moved:false};
      if(kind==="mouse"){select(true);attachMouse();}
      else{attachTouch();timer=win.setTimeout(()=>{if(gesture?.kind==="touch"){gesture.armed=true;select(true);suppress=performance.now()+700;}},420);}
    };
    const motion=(kind:"mouse"|"touch",id:number,x:number,y:number,e:Event)=>{
      const g=gesture;if(!g||g.kind!==kind||g.id!==id)return;
      const distance=Math.hypot(x-g.x,y-g.y);
      if(!g.armed){if(distance>10){clearTimer();gesture=null;if(kind==="touch")detachTouch();}return;}
      if(distance>6)g.moved=true;
      if(g.moved){stop(e);mark(x,y);}
      else if(kind==="touch")stop(e);
    };
    const end=(kind:"mouse"|"touch",id:number,x:number,y:number,e:Event)=>{
      const g=gesture;if(!g||g.kind!==kind||g.id!==id)return;
      gesture=null;clearTimer();removeGhost();
      if(kind==="mouse")detachMouse();else detachTouch();
      if(g.moved||kind==="touch"&&g.armed){stop(e);suppress=performance.now()+600;if(g.moved){select(false);moveImage(editor,key,x,y);}else select(true);}
    };
    const hover=(e:PointerEvent)=>{if(e.pointerType==="mouse"&&editor.isEditable()&&!gesture&&!resizing)select(true);};
    const mouseDown=(e:PointerEvent)=>{if(e.pointerType==="mouse"&&e.button===0){e.preventDefault();start("mouse",e.pointerId,e.clientX,e.clientY);}};
    const mouseMove=(e:PointerEvent)=>{if(e.pointerType==="mouse")motion("mouse",e.pointerId,e.clientX,e.clientY,e);};
    const mouseUp=(e:PointerEvent)=>{if(e.pointerType==="mouse")end("mouse",e.pointerId,e.clientX,e.clientY,e);};
    const touchStart=(e:TouchEvent)=>{
      if(!(domInstance(e.target,Node))||!img)return;
      const handle=overlay?.contains(e.target);
      if(e.target!==img&&!handle)return;
      if(e.touches.length!==1){clearTimer();gesture=null;detachTouch();return;}
      // Keep Obsidian's horizontal drawer gesture from claiming touches
      // that begin on an image or resize control. Native vertical panning
      // is still permitted until the long press completes.
      e.stopImmediatePropagation();
      if(handle)return;
      const t=e.touches[0]!;start("touch",t.identifier,t.clientX,t.clientY);
    };
    const touchMove=(e:TouchEvent)=>{if(resizing){stop(e);return;}if(e.touches.length!==1){clearTimer();gesture=null;removeGhost();detachTouch();return;}const t=e.touches[0]!;motion("touch",t.identifier,t.clientX,t.clientY,e);};
    const touchEnd=(e:TouchEvent)=>{for(const t of Array.from(e.changedTouches))end("touch",t.identifier,t.clientX,t.clientY,e);if(!gesture&&!resizing)detachTouch();};
    const cancel=()=>{gesture=null;clearTimer();removeGhost();detachTouch();detachMouse();if(resizing&&img){img.style.width=resizing.oldWidth;img.style.height=resizing.oldHeight;img.style.aspectRatio=resizing.oldRatio;img.style.objectFit=resizing.oldFit;resizing=null;detachResize();layout();}else{resizing=null;detachResize();}};
    const pointerCancel=(e:PointerEvent)=>{if(resizing?.id===e.pointerId||gesture?.kind==="mouse"&&gesture.id===e.pointerId)cancel();};
    const click=(e:MouseEvent)=>{if(performance.now()<suppress)stop(e);};
    const context=(e:MouseEvent)=>{if(gesture?.kind==="touch"||performance.now()<suppress)stop(e);};
    const drag=(e:DragEvent)=>{if(domInstance(e.target,Node)&&img&&host.contains(e.target))stop(e);};
    const outside=(e:PointerEvent)=>{if(domInstance(e.target,Node)&&!host.contains(e.target)&&!gesture&&!resizing)select(false);};
    const resizeStart=(corner:Corner,e:PointerEvent)=>{
      if(!img||!editor.isEditable()||e.button!==0)return;
      stop(e);gesture=null;clearTimer();detachTouch();detachMouse();const r=img.getBoundingClientRect(),root=editor.getRootElement();
      if(!r.width||!r.height)return;
      const max=Math.max(24,root?.clientWidth||r.width);
      resizing={id:e.pointerId,corner,x:e.clientX,y:e.clientY,w:r.width,h:r.height,ratio:r.width/r.height,max,oldWidth:img.style.width,oldHeight:img.style.height,oldRatio:img.style.aspectRatio,oldFit:img.style.objectFit};
      attachResize();attachTouch();
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    };
    const resizeMove=(e:PointerEvent)=>{
      const r=resizing;if(!img||!r||r.id!==e.pointerId)return;stop(e);
      const dx=(e.clientX-r.x)*(r.corner.endsWith("w")?-1:1),dy=(e.clientY-r.y)*(r.corner.startsWith("n")?-1:1);
      const keep=locked!==e.shiftKey;
      let w=r.w+dx,h=r.h+dy;
      if(keep){const delta=Math.abs(dx/r.w)>Math.abs(dy/r.h)?dx:dy*r.ratio;w=r.w+delta;w=Math.max(24,Math.min(r.max,w));h=w/r.ratio;}
      else {w=Math.max(24,Math.min(r.max,w));h=Math.max(24,Math.min(100000,h));}
      w=Math.round(w);h=Math.round(h);
      // Explicit height preserves a previously distorted ratio; natural
      // aspect-locked images can remain portable width-only embeds.
      const natural=img.naturalWidth/img.naturalHeight;
      r.next={width:w,height:keep&&Math.abs(r.ratio-natural)<.015?undefined:h};
      img.style.width=w+"px";img.style.height="";img.classList.add("cw-image-auto");img.style.aspectRatio=w+" / "+h;img.style.objectFit="";img.classList.add("cw-image-stretched");layout();
    };
    const resizeEnd=(e:PointerEvent)=>{
      const r=resizing;if(!r||r.id!==e.pointerId)return;
      stop(e);resizing=null;detachResize();detachTouch();suppress=performance.now()+500;
      if(r.next)latest.current.resize(r.next);
      else if(img){img.style.width=r.oldWidth;img.style.height=r.oldHeight;img.style.aspectRatio=r.oldRatio;img.style.objectFit=r.oldFit;img.classList.remove("cw-image-stretched");}
      layout();
    };
    const ro=new ResizeObserver(()=>{if(selected&&overlay&&!overlay.hidden)layout();});
    const detachImage=()=>{
      if(img){ro.unobserve(img);img.removeEventListener("pointerenter",hover);img.removeEventListener("pointerdown",mouseDown,true);img.removeEventListener("click",click,true);img.removeEventListener("contextmenu",context,true);img.classList.remove("compressed-gesture-image");}
      if(overlay){overlay.remove();overlay=null;}
      if(parent){ro.unobserve(parent);parent.style.position=oldPosition;parent.classList.remove("cw-position-relative");}parent=null;img=null;
    };
    const attachImage=()=>{
      const next=host.querySelector<HTMLImageElement>("img");
      if(next===img){layout();return;}
      detachImage();if(!next||!next.parentElement)return;
      img=next;parent=next.parentElement;oldPosition=parent.style.position;
      if(win.getComputedStyle(parent).position==="static")parent.classList.add("cw-position-relative");
      img.classList.add("compressed-gesture-image");img.draggable=false;
      img.addEventListener("pointerenter",hover);img.addEventListener("pointerdown",mouseDown,true);img.addEventListener("click",click,true);img.addEventListener("contextmenu",context,true);
      overlay=doc.createElement("span");overlay.className="compressed-image-resize-overlay";overlay.contentEditable="false";overlay.hidden=!selected;
      for(const corner of ["nw","ne","sw","se"] as const){
        const handle=doc.createElement("button");handle.type="button";handle.className="compressed-image-resize-handle corner-"+corner;handle.dataset.corner=corner;handle.setAttribute("aria-label",tr("Resize image","调整图片尺寸")+" "+corner);handle.addEventListener("pointerdown",e=>resizeStart(corner,e));handle.addEventListener("click",stop);overlay.append(handle);
      }
      const lock=doc.createElement("button");lock.type="button";lock.className="clickable-icon compressed-image-ratio-toggle";
      const label=()=>{lock.setAttribute("aria-pressed",String(locked));lock.setAttribute("aria-label",locked?tr("Keep aspect ratio","保持宽高比"):tr("Free aspect ratio","自由宽高比"));lock.title=lock.getAttribute("aria-label")!;setIcon(lock,locked?"lock":"lock-open");};label();
      lock.addEventListener("pointerdown",e=>{e.preventDefault();e.stopPropagation();});lock.addEventListener("click",e=>{stop(e);locked=!locked;label();});overlay.append(lock);
      parent.append(overlay);ro.observe(img);ro.observe(parent);if(selected)layout();
    };
    attachImage();const observer=new MutationObserver(attachImage);observer.observe(host,{childList:true,subtree:true});
    host.addEventListener("dragstart",drag,true);
    doc.addEventListener("compressed-image-selected",otherSelected);
    doc.addEventListener("pointerdown",outside,true);
    win.addEventListener("touchstart",touchStart,{capture:true,passive:true});
    return()=>{cancel();observer.disconnect();ro.disconnect();detachImage();host.removeEventListener("dragstart",drag,true);doc.removeEventListener("compressed-image-selected",otherSelected);doc.removeEventListener("pointerdown",outside,true);win.removeEventListener("touchstart",touchStart,true);};
  },[ref,editor,key]);
}
