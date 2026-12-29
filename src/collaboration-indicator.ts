import {domInstance} from "./dom-types";
import {MarkdownView,Menu,Notice,Platform,type App,type TFile} from "obsidian";
import type {CollaborationSession} from "./collaboration-session";
import type {SyncController} from "./sync-controller";
import {tr,type EditorSettings} from "./settings";

export interface CollaborationIndicatorOptions {
  openSyncSettings?:()=>Promise<void>|void;
  openIssues?:()=>Promise<void>|void;
  sendToGemini?:(file?:TFile)=>Promise<void>|void;
  refreshEditors?:()=>void;
}

/** Keep connection state visible even before presence is established. */
export class CollaborationIndicator {
  private readonly phone:HTMLElement;
  private header?:HTMLElement;
  private readonly phoneFull:HTMLElement;
  private readonly phoneCompact:HTMLElement;
  private view?:MarkdownView;
  private session?:CollaborationSession;
  private unsubscribe?:()=>void;
  private unsubscribeController:()=>void;
  private observer:MutationObserver;
  private headerObserver:MutationObserver;
  private toolbarObserver:MutationObserver;
  private toolbar?:HTMLElement;
  private widthObserver:ResizeObserver;
  private frame?:number;
  private lastPhoneFitSig="";
  private disposed=false;
  constructor(
    private app:App,
    private desktop:HTMLElement,
    private settings:()=>EditorSettings,
    private controller:SyncController,
    private options?:CollaborationIndicatorOptions,
  ){
    this.desktop.addClass("compressed-collab-indicator");
    this.desktop.hidden=true;
    this.phone=desktop.ownerDocument.createElement("span");
    this.phone.className="compressed-collab-indicator compressed-collab-indicator-phone";
    this.phone.hidden=true;
    this.phoneFull=this.phone.createSpan({cls:"compressed-collab-full"});
    this.phoneCompact=this.phone.createSpan({cls:"compressed-collab-compact"});
    this.phoneFull.setAttribute("aria-hidden","true");this.phoneCompact.setAttribute("aria-hidden","true");
    for(const el of [desktop,this.phone]){
      el.setAttribute("role","button");el.tabIndex=0;
      el.addEventListener("click",this.showDetails);
      el.addEventListener("keydown",this.keyDetails);
    }
    this.unsubscribeController=controller.subscribe(this.schedule);
    this.observer=new MutationObserver(this.schedule);
    this.headerObserver=new MutationObserver(this.headerLayoutChanged);
    this.toolbarObserver=new MutationObserver(this.headerLayoutChanged);
    this.widthObserver=new ResizeObserver(()=>this.fitPhoneLabel());
    this.widthObserver.observe(this.phone);
    this.observer.observe(desktop.ownerDocument.body,{attributes:true,attributeFilter:["class"]});
  }
  private readonly schedule=()=>{
    if(this.disposed||this.frame!==undefined)return;
    this.frame=window.requestAnimationFrame(()=>{this.frame=undefined;this.refresh();});
  };
  /** Header edits are delivered in a microtask, before the next paint. A
   * ResizeObserver/animation frame alone is too late when the editor moves
   * its toolbar into the header or toggles its visibility. */
  private readonly headerLayoutChanged=(records:MutationRecord[])=>{
    if(this.disposed)return;
    if(records.length&&records.every(r=>r.target===this.phone||(r.type==="childList"&&[...r.addedNodes,...r.removedNodes].every(n=>n===this.phone))))return;
    this.watchToolbar();
    this.fitPhoneLabel();
    this.schedule();
  };
  private watchToolbar(){
    const toolbar=this.header?.querySelector<HTMLElement>(":scope > .compressed-toolbar-slot")??undefined;
    if(toolbar===this.toolbar)return;
    this.toolbarObserver.disconnect();this.toolbar=toolbar;
    if(toolbar)this.toolbarObserver.observe(toolbar,{attributes:true,attributeFilter:["hidden","class"]});
  }
  private readonly showDetails=(event?:Event)=>{
    const view=this.view,file=view?.file,path=file?.path;
    if(!path)return;
    const state=this.controller.collaborationStatus(path,view);
    const anchor=domInstance(event?.currentTarget,HTMLElement)?event.currentTarget:(this.phone.hidden?this.desktop:this.phone);
    const menu=new Menu();menu.setUseNativeMenu(false);
    menu.addItem(i=>i.setTitle(tr("Collaboration","实时协作")+" · "+state.label).setIsLabel(true));
    if(state.detail)menu.addItem(i=>i.setTitle(state.detail).setIsLabel(true));
    const members=this.controller.collaborationFor(path)?.members??[];
    if(members.length){
      const names=members.map(m=>m.name+(m.local?tr(" (you)","（你）"):"")).join(", ");
      menu.addItem(i=>i.setTitle(tr("Participants: ","在线成员：")+names).setIsLabel(true));
    }
    const collaborating=this.controller.isCollaborating(path);
    if(this.controller.canCollaborate(path)){
      menu.addItem(i=>i.setTitle(collaborating?tr("Pause collaboration","暂停协作"):tr("Resume collaboration","恢复协作"))
        .setIcon(collaborating?"pause":"play")
        .onClick(()=>{
          void this.controller.toggleCollaboration(path).then(joined=>{
            this.options?.refreshEditors?.();
            new Notice(joined?tr("Connecting rich-text collaboration","正在连接富文本实时协作"):tr("Collaboration paused until the note is reopened","当前笔记协作已暂停，重新打开时自动恢复"));
          }).catch(e=>new Notice(String(e),8000));
        }));
    }
    const protection=this.controller.protectedNoteState(path);
    if(protection.protected&&!protection.active){
      menu.addItem(i=>i.setTitle(tr("Back up interrupted note and resume file sync","备份中断协作的笔记并恢复普通同步"))
        .setIcon("shield-check")
        .onClick(()=>{
          void this.controller.releaseProtectedNote(path)
            .then(()=>new Notice(tr("Note protected with a backup; normal synchronization resumed.","已备份当前笔记并恢复普通同步。")))
            .catch(e=>new Notice(String(e),8000));
        }));
    }
    if(state.state==="incompatible"){
      menu.addItem(i=>i.setTitle(tr("Retry compatibility check","重新检测兼容性"))
        .setIcon("refresh-cw")
        .onClick(()=>{
          this.controller.retryCollaborationCompatibility();
          this.options?.refreshEditors?.();
        }));
    }
    if(this.options?.sendToGemini&&file){
      menu.addItem(i=>i.setTitle(tr("Send note to Gemini (MCP)","发送笔记到 Gemini（MCP）"))
        .setIcon("sparkles")
        .onClick(()=>void this.options?.sendToGemini?.(file)));
    }
    if(this.options?.openIssues){
      menu.addItem(i=>i.setTitle(tr("Sync details","同步详情")).setIcon("list-checks").onClick(()=>void this.options?.openIssues?.()));
    }
    if(this.options?.openSyncSettings){
      menu.addItem(i=>i.setTitle(tr("Synchronization settings","同步设置")).setIcon("settings").onClick(()=>void this.options?.openSyncSettings?.()));
    }
    const rect=anchor.getBoundingClientRect();
    const y=anchor===this.desktop?rect.top:rect.bottom;
    menu.showAtPosition({x:rect.left,y},anchor.ownerDocument);
  };
  private readonly keyDetails=(event:KeyboardEvent)=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();this.showDetails(event);}};
  refresh(){
    if(this.disposed)return;
    this.view=this.app.workspace.getActiveViewOfType(MarkdownView)??undefined;
    const view=this.view,session=view?.file?this.controller.collaborationFor(view.file.path):undefined;
    if(this.session!==session){this.unsubscribe?.();this.session=session;this.unsubscribe=session?.subscribe(this.schedule);}
    const header=view?.containerEl.querySelector<HTMLElement>(":scope > .view-header");
    if(this.header!==header){
      this.headerObserver.disconnect();this.header?.classList.remove("compressed-collab-header");this.phone.remove();this.header=header??undefined;this.lastPhoneFitSig="";
      if(header)this.headerObserver.observe(header,{childList:true,attributes:true,attributeFilter:["class"]});
      this.watchToolbar();
    }
    this.render();
  }
  private fitPhoneLabel(){
    if(this.disposed||this.phone.hidden||!this.phone.isConnected)return;
    const sig=(this.phoneFull.textContent??"")+":"+this.phone.clientWidth;
    if(sig===this.lastPhoneFitSig)return;
    this.lastPhoneFitSig=sig;
    // Measure the real localized text rather than imposing a fixed width or
    // guessing from character count. Keep the whole remaining flex slot.
    this.phone.classList.remove("compressed-collab-short");
    if(this.phoneFull.scrollWidth>this.phoneFull.clientWidth+1)this.phone.classList.add("compressed-collab-short");
  }
  private render(){
    const view=this.view,path=view?.file?.path;
    const config=this.settings().sync;
    const visible=!!path&&config.showCollaborationStatus&&(config.collaborationMode!=="off"||!!config.url);
    const doc=this.desktop.ownerDocument,mobile=Platform.isMobile||doc.body.classList.contains("is-mobile");
    const atHeader=visible&&mobile&&!!this.header;
    const atDesktop=visible&&!mobile;
    const state=path?this.controller.collaborationStatus(path,view):undefined;
    const set=(el:HTMLElement,show:boolean)=>{
      el.hidden=!show;
      if(show&&state){
        if(el===this.phone){
          if(this.phoneFull.textContent!==state.label)this.phoneFull.textContent=state.label;
          const short:Record<string,string>={
            online:Math.max(1,this.session?.members.length??1)+tr(" online"," 人在线"),
            connecting:tr("Connecting","连接中"),offline:tr("Reconnecting","重连中"),
            error:tr("Failed","连接失败"),paused:tr("Paused","已暂停"),
            incompatible:tr("Update needed","需更新"),
            idle:tr("Idle","协作待机"),off:tr("Off","协作关闭")
          };
          const label=short[state.state]??state.label;
          if(this.phoneCompact.textContent!==label)this.phoneCompact.textContent=label;
        }else if(el.textContent!==state.label)el.textContent=state.label;
        const detail=state.label+(state.detail?"\n"+state.detail:"");
        if(el.title!==detail)el.title=detail;
        if(el.dataset.state!==state.state)el.dataset.state=state.state;
        el.setAttribute("aria-label",detail);
      }
    };
    set(this.desktop,atDesktop);set(this.phone,atHeader);
    // The indicator owns the same bounded slot in both reading and editing
    // modes. Header reconstruction or toolbar relocation must not change it.
    this.header?.classList.toggle("compressed-collab-header",!!atHeader);
    if(atHeader){
      const anchor=this.header?.querySelector(":scope > .compressed-toolbar-slot:not([hidden])")??this.header?.querySelector(":scope > .view-actions");
      if(anchor&&this.phone.nextElementSibling!==anchor)anchor.before(this.phone);
      else if(!anchor&&this.phone.parentElement!==this.header)this.header?.append(this.phone);
      this.fitPhoneLabel();
    }else this.phone.remove();
  }
  dispose(){
    this.disposed=true;if(this.frame!==undefined)window.cancelAnimationFrame(this.frame);
    this.unsubscribe?.();this.unsubscribeController();this.observer.disconnect();this.headerObserver.disconnect();this.toolbarObserver.disconnect();this.widthObserver.disconnect();
    this.header?.classList.remove("compressed-collab-header");this.phone.remove();this.desktop.remove();
  }
}
