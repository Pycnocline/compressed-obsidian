import {domInstance} from "./dom-types";
import { useEffect, useRef, type RefObject, type PointerEvent } from "react";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";

type Drop = (source:string,target:string,after:boolean,group:string,inside?:boolean)=>void;
const rowSelector="[data-cw-reorder-id][data-cw-reorder-group]";
type Gesture={pointer:number;handle:HTMLButtonElement;source:HTMLElement;group:string;id:string;target?:HTMLElement;after:boolean;x:number;y:number;frame:number;scroll:HTMLElement|null;horizontal:boolean;inside?:boolean};
export function useReorderDrag(root:RefObject<HTMLDivElement|null>,drop:Drop){
  const active=useRef<Gesture|null>(null),callback=useRef(drop);callback.current=drop;
  const detachRef=useRef<(()=>void)|null>(null);
  const clearTarget=(g:Gesture)=>{g.target?.classList.remove("cw-drop-before","cw-drop-after","cw-drop-horizontal","cw-folder-drop-inside");g.target=undefined;};
  const cleanup=()=>{
    const g=active.current;if(!g)return;active.current=null;
    detachRef.current?.();detachRef.current=null;
    const win=g.handle.ownerDocument.defaultView;win?.cancelAnimationFrame(g.frame);
    clearTarget(g);g.source.classList.remove("cw-reorder-source");root.current?.classList.remove("cw-reordering-active");
    if(g.handle.hasPointerCapture(g.pointer))g.handle.releasePointerCapture(g.pointer);
  };
  const locate=(g:Gesture)=>{
    const under=g.handle.ownerDocument.elementFromPoint(g.x,g.y);
    const folder=g.group.startsWith("folder-siblings:");
    const hit=under?.closest<HTMLElement>(folder?rowSelector+",.cw-organization-root":rowSelector);
    const rootTarget=!!hit?.classList.contains("cw-organization-root");
    const valid=!!hit&&root.current?.contains(hit)&&(folder?(rootTarget||!!hit.dataset.cwReorderGroup?.startsWith("folder-siblings:")):hit.dataset.cwReorderGroup===g.group)&&hit.dataset.cwReorderId!==g.id;
    if(!valid||!hit){clearTarget(g);return;}
    const r=hit.getBoundingClientRect(),fraction=(g.y-r.top)/Math.max(1,r.height);
    const inside=folder&&(rootTarget||fraction>=.28&&fraction<=.72);
    const after=g.horizontal?g.x>(r.left+r.right)/2:g.y>(r.top+r.bottom)/2;
    const marker=inside?"cw-folder-drop-inside":after?"cw-drop-after":"cw-drop-before";
    if(g.target===hit&&g.after===after&&g.inside===inside&&hit.classList.contains(marker))return;
    clearTarget(g);g.after=after;g.inside=inside;
    g.target=hit;hit.classList.add(marker);if(g.horizontal)hit.classList.add("cw-drop-horizontal");

  };
  const frame=(g:Gesture)=>{
    if(active.current!==g)return;
    if(g.scroll){
      const r=g.scroll.getBoundingClientRect(),edge=Math.min(48,r.height/4);
      if(g.x>=r.left&&g.x<=r.right&&g.y>=r.top-20&&g.y<=r.bottom+20){
        const delta=g.y<r.top+edge?-Math.min(18,(r.top+edge-g.y)/3):g.y>r.bottom-edge?Math.min(18,(g.y-r.bottom+edge)/3):0;
        if(delta)g.scroll.scrollTop+=delta;
      }
    }
    locate(g);g.frame=g.handle.ownerDocument.defaultView!.requestAnimationFrame(()=>frame(g));
  };
  const move=(e:globalThis.PointerEvent)=>{const g=active.current;if(!g||g.pointer!==e.pointerId)return;e.preventDefault();e.stopImmediatePropagation();g.x=e.clientX;g.y=e.clientY;locate(g);};
  const end=(e:globalThis.PointerEvent)=>{
    const g=active.current;if(!g||g.pointer!==e.pointerId)return;e.preventDefault();e.stopImmediatePropagation();
    g.x=e.clientX;g.y=e.clientY;locate(g);const target=g.target?.classList.contains("cw-organization-root")?"":g.target?.dataset.cwReorderId;cleanup();if(target!==undefined)callback.current(g.id,target,g.after,g.group,g.inside);
  };
  const start=(e:PointerEvent<HTMLButtonElement>)=>{
    if(e.button!==0||active.current)return;
    const handle=e.currentTarget,source=handle.closest<HTMLElement>(rowSelector);if(!source)return;
    const win=handle.ownerDocument.defaultView;if(!win)return;
    e.preventDefault();e.stopPropagation();
    const id=source.dataset.cwReorderId!,group=source.dataset.cwReorderGroup!;
    const g:Gesture={pointer:e.pointerId,handle,source,group,id,after:false,x:e.clientX,y:e.clientY,frame:0,scroll:source.closest<HTMLElement>(".cw-virtual-scroll,.cw-nav-scroll"),horizontal:source.dataset.cwReorderAxis==="x"};
    const touchMove=(ev:TouchEvent)=>{if(active.current){if(ev.cancelable)ev.preventDefault();ev.stopImmediatePropagation();}};
    const pointerCancel=(ev:globalThis.PointerEvent)=>{if(active.current?.pointer===ev.pointerId)cleanup();};
    const keydown=(ev:KeyboardEvent)=>{if(active.current&&ev.key==="Escape"){ev.preventDefault();ev.stopImmediatePropagation();cleanup();}};
    win.addEventListener("keydown",keydown,true);
    win.addEventListener("pointermove",move,true);
    win.addEventListener("pointerup",end,true);
    win.addEventListener("pointercancel",pointerCancel,true);
    win.addEventListener("touchmove",touchMove,{capture:true,passive:false});
    win.addEventListener("blur",cleanup);
    detachRef.current=()=>{
      win.removeEventListener("keydown",keydown,true);
      win.removeEventListener("pointermove",move,true);
      win.removeEventListener("pointerup",end,true);
      win.removeEventListener("pointercancel",pointerCancel,true);
      win.removeEventListener("touchmove",touchMove,true);
      win.removeEventListener("blur",cleanup);
    };
    active.current=g;source.classList.add("cw-reorder-source");root.current?.classList.add("cw-reordering-active");frame(g);
  };
  useEffect(()=>{
    const win=root.current?.ownerDocument.defaultView;if(!win)return;
    // The host's drawer swipe recognizer must not see a touch that starts on
    // a reorder handle. All other touches (including list scrolling) are native.
    const touchStart=(e:TouchEvent)=>{if(domInstance(e.target,Element)&&root.current?.contains(e.target)&&e.target.closest(".cw-reorder-handle"))e.stopImmediatePropagation();};
    win.addEventListener("touchstart",touchStart,{capture:true,passive:true});
    return()=>{cleanup();win.removeEventListener("touchstart",touchStart,true);};
  },[root]);
  return {start};
}
export function ReorderHandle({drag,label,onStep}:{drag:ReturnType<typeof useReorderDrag>;label:string;onStep:(offset:-1|1)=>void}){
  return <button type="button" className="clickable-icon cw-reorder-handle" data-cw-no-swipe="" aria-label={tr("Reorder ","调整顺序：")+label}
    title={tr("Drag to reorder; use Up/Down keys","拖动调整顺序；也可使用上下方向键")}
    onPointerDown={drag.start}
    onClick={e=>{e.preventDefault();e.stopPropagation();}}
    onKeyDown={e=>{if(e.key==="ArrowUp"||e.key==="ArrowDown"){e.preventDefault();e.stopPropagation();onStep(e.key==="ArrowUp"?-1:1);}}}>
    <EditorIcon name="grip-vertical"/>
  </button>;
}
