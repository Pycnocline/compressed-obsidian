import {MarkdownView,Platform,type App} from "obsidian";
import type {CollaborationSession} from "./collaboration-session";
import {tr,type EditorSettings} from "./settings";

export class CollaborationIndicator {
  private readonly phone:HTMLElement;
  private header?:HTMLElement;
  private session?:CollaborationSession;
  private unsubscribe?:()=>void;
  private observer:MutationObserver;
  constructor(private app:App,private desktop:HTMLElement,private settings:()=>EditorSettings,private sessionFor:(path:string)=>CollaborationSession|undefined){
    this.desktop.addClass("compressed-collab-indicator");
    this.desktop.hidden=true;
    this.phone=desktop.ownerDocument.createElement("span");
    this.phone.className="compressed-collab-indicator compressed-collab-indicator-phone";
    this.phone.hidden=true;
    this.phone.setAttribute("role","status");
    desktop.setAttribute("role","status");
    this.observer=new MutationObserver(()=>this.refresh());
    this.observer.observe(desktop.ownerDocument.body,{attributes:true,attributeFilter:["class"]});
  }
  refresh(){
    const view=this.app.workspace.getActiveViewOfType(MarkdownView);
    const session=view?.file&&view.getMode()==="source"?this.sessionFor(view.file.path):undefined;
    if(this.session!==session){this.unsubscribe?.();this.session=session;this.unsubscribe=session?.subscribe(()=>this.render());}
    const header=view?.containerEl.querySelector<HTMLElement>(":scope > .view-header");
    if(this.header!==header){this.header?.classList.remove("compressed-collab-header");this.phone.remove();this.header=header??undefined;}
    this.render();
  }
  private render(){
    const remote=this.session?.members.filter(m=>!m.local)??[];
    const visible=!!this.session?.editable&&this.settings().sync.showCollaborationStatus&&remote.length>0;
    const doc=this.desktop.ownerDocument,mobile=Platform.isMobile||doc.body.classList.contains("is-mobile");
    const phone=mobile&&(Platform.isPhone||doc.body.classList.contains("is-phone"));
    const atHeader=visible&&phone&&this.settings().mobileToolbarPosition==="keyboard"&&!!this.header;
    const atDesktop=visible&&!mobile;
    const status=this.session?.status;
    const label=(status!=="online"?tr("Reconnecting","重连"):this.session?.adopted||this.session?.draftConnected?tr("Collaboration","协作"):tr("Joining","接入中"))+" · "+(remote.length+1)+tr(" participants"," 人");
    const detail=remote.map(m=>m.name).join(", ");
    const set=(el:HTMLElement,show:boolean)=>{
      el.hidden=!show;
      if(show){
        if(el.textContent!==label)el.textContent=label;
        if(el.title!==detail)el.title=detail;
        if(el.dataset.state!==status)el.dataset.state=status;
      }
    };
    set(this.desktop,atDesktop);set(this.phone,atHeader);
    this.header?.classList.toggle("compressed-collab-header",atHeader);
    if(atHeader){
      const actions=this.header?.querySelector(":scope > .view-actions");
      if(actions&&this.phone.nextElementSibling!==actions)actions.before(this.phone);
    }else this.phone.remove();
  }
  dispose(){this.unsubscribe?.();this.observer.disconnect();this.header?.classList.remove("compressed-collab-header");this.phone.remove();this.desktop.remove();}
}
