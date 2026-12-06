import {domInstance} from "./dom-types";
/** Horizontal navigation without stealing text input, horizontal scrolling,
 * multi-touch, or ordinary vertical scrolling. Stop the host drawer gesture
 * only once a gesture has been classified as a back swipe. */
export function installSwipeBack(root:HTMLElement,canGoBack:()=>boolean,back:(direction:"left"|"right")=>void,direction:"right"|"both"="right"){
  let start:{id:number;x:number;y:number;target:Element;locked:boolean}|undefined;
  let suppressUntil=0;
  const ignore=(target:Element)=>{const excluded=target.closest("input,textarea,select,[contenteditable=true],.cw-related,.cw-board,.cw-canvas-scroll,.cw-resize-nav,.cw-swatches,.cw-icon-grid,[data-cw-no-swipe]");return !!excluded&&excluded!==root;};
  const scrollable=(target:Element)=>{
    for(let el=target;el&&el!==root;el=el.parentElement!){
      const style=getComputedStyle(el);
      if(/auto|scroll/.test(style.overflowX)&&el.scrollWidth>el.clientWidth+2)return true;
    }
    return false;
  };
  const begin=(e:TouchEvent)=>{
    start=undefined;
    if(e.touches.length!==1||!canGoBack()||!(domInstance(e.target,Element))||ignore(e.target)||scrollable(e.target))return;
    const touch=e.touches[0]!;start={id:touch.identifier,x:touch.clientX,y:touch.clientY,target:e.target,locked:false};
  };
  const move=(e:TouchEvent)=>{
    if(!start||e.touches.length!==1){reset();return;}
    const t=Array.from(e.touches).find(t=>t.identifier===start!.id);if(!t){reset();return;}
    const dx=t.clientX-start.x,dy=t.clientY-start.y;
    if(!start.locked&&Math.abs(dy)>12&&Math.abs(dy)>Math.abs(dx)){start=undefined;return;}
    if(!start.locked&&direction==="right"&&dx< -14&&Math.abs(dx)>Math.abs(dy)*1.6){start=undefined;return;}
    if(start.locked||(direction==="both"?Math.abs(dx):dx)>14&&Math.abs(dx)>Math.abs(dy)*1.6){
      start.locked=true;if(e.cancelable)e.preventDefault();e.stopPropagation();
      root.classList.add("cw-swiping");
      const limit=Math.max(72,root.clientWidth*.42);
      root.style.setProperty("--cw-swipe-x",(direction==="both"?Math.sign(dx)*Math.min(Math.abs(dx)*.72,limit):Math.max(0,Math.min(dx*.72,limit)))+"px");
    }
  };
  const reset=()=>{start=undefined;root.classList.remove("cw-swiping");root.style.removeProperty("--cw-swipe-x");};
  const end=(e:TouchEvent)=>{
    const s=start;reset();if(!s||!canGoBack())return;
    const t=Array.from(e.changedTouches).find(t=>t.identifier===s.id);if(!t)return;
    const dx=t.clientX-s.x,dy=t.clientY-s.y;
    if((direction==="both"?Math.abs(dx):dx)>=55&&Math.abs(dx)>Math.abs(dy)*1.65){
      if(e.cancelable)e.preventDefault();e.stopPropagation();suppressUntil=performance.now()+350;back(dx<0?"left":"right");
    }else if(s.locked){if(e.cancelable)e.preventDefault();e.stopPropagation();suppressUntil=performance.now()+250;}
  };
  const click=(e:MouseEvent)=>{if(performance.now()<suppressUntil){e.preventDefault();e.stopImmediatePropagation();}};
  root.addEventListener("touchstart",begin,{capture:true,passive:true});
  root.addEventListener("touchmove",move,{capture:true,passive:false});
  root.addEventListener("touchend",end,{capture:true,passive:false});
  root.addEventListener("touchcancel",reset,{capture:true,passive:true});
  root.addEventListener("click",click,true);
  return ()=>{reset();root.removeEventListener("touchstart",begin,true);root.removeEventListener("touchmove",move,true);root.removeEventListener("touchend",end,true);root.removeEventListener("touchcancel",reset,true);root.removeEventListener("click",click,true);};
}
