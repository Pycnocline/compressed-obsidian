const targets=".cw-tile-wrap,.cw-collection-row,.cw-nav-row,.cw-archived-row,.cw-physical-heading";
export function installWorkspaceLongPress(root:HTMLElement){
  const doc=root.ownerDocument,win=doc.defaultView!;
  let hold:{id:number;target:HTMLElement;x:number;y:number;since:number;context:boolean}|undefined;
  let suppressed:{target:HTMLElement;until:number}|undefined;
  let dispatching=false;
  const clear=()=>{hold=undefined;};
  const open=(h:NonNullable<typeof hold>)=>{
    if(!h.target.isConnected)return;
    suppressed={target:h.target,until:Date.now()+1200};
    // Open after the originating touchend, so the native menu's outside-tap
    // listener cannot close the newly opened menu on that same gesture.
    win.setTimeout(()=>{
      if(!h.target.isConnected)return;
      dispatching=true;
      try{h.target.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:h.x,clientY:h.y,button:2}));}finally{dispatching=false;}
    },0);
  };
  const start=(e:TouchEvent)=>{
    clear();
    if(e.touches.length!==1)return;
    const el=e.target as Element|null;
    if(!el||el.closest("input,textarea,select,[contenteditable],.cw-icon,.cw-reorder-handle,.cw-canvas-handle"))return;
    const target=el.closest<HTMLElement>(targets);
    if(!target||!root.contains(target))return;
    const t=e.changedTouches[0];if(!t)return;
    suppressed=undefined;
    hold={id:t.identifier,target,x:t.clientX,y:t.clientY,since:Date.now(),context:false};
  };
  const move=(e:TouchEvent)=>{
    if(!hold)return;
    if(e.touches.length!==1){clear();return;}
    const t=Array.from(e.touches).find(t=>t.identifier===hold?.id);
    if(!t||Math.hypot(t.clientX-hold.x,t.clientY-hold.y)>10)clear();
  };
  const end=(e:TouchEvent)=>{
    const h=hold;clear();
    if(!h||!Array.from(e.changedTouches).some(t=>t.identifier===h.id)||Date.now()-h.since<500)return;
    if(e.cancelable)e.preventDefault();
    e.stopImmediatePropagation();
    open(h);
  };
  const cancel=()=>{const h=hold;clear();if(h?.context&&Date.now()-h.since>=400)open(h);};
  const context=(e:MouseEvent)=>{
    if(dispatching)return;
    const target=e.target as Node;
    if(suppressed&&Date.now()<suppressed.until&&suppressed.target.contains(target)){e.preventDefault();e.stopImmediatePropagation();return;}
    // A browser-generated touch context event may arrive before touchend.
    // Defer it to the same release path; normal mouse context menus remain.
    if(hold&&hold.target.contains(target)){hold.context=true;e.preventDefault();e.stopImmediatePropagation();}
  };
  const click=(e:MouseEvent)=>{if(suppressed&&Date.now()<suppressed.until&&suppressed.target.contains(e.target as Node)){suppressed=undefined;e.preventDefault();e.stopImmediatePropagation();}};
  root.addEventListener("touchstart",start,{capture:true,passive:true});
  doc.addEventListener("touchmove",move,{capture:true,passive:true});
  doc.addEventListener("touchend",end,{capture:true,passive:false});
  doc.addEventListener("touchcancel",cancel,true);
  root.addEventListener("contextmenu",context,true);root.addEventListener("click",click,true);
  return()=>{clear();root.removeEventListener("touchstart",start,true);doc.removeEventListener("touchmove",move,true);doc.removeEventListener("touchend",end,true);doc.removeEventListener("touchcancel",cancel,true);root.removeEventListener("contextmenu",context,true);root.removeEventListener("click",click,true);};
}
