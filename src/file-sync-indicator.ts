import {conflictCount,needsResolution,syncResultText} from "./sync-report";
import {Component,Menu,Notice,Platform,setIcon,setTooltip,type App,type EventRef} from "obsidian";
import type {SyncController} from "./sync-controller";
import {tr} from "./settings";
type CorePlugins={getEnabledPluginById?:(id:string)=>unknown;on?:(event:"change",cb:()=>void)=>EventRef};
type Drawer={containerEl?:HTMLElement;headerEl?:HTMLElement;addHeaderButton?:(icon:string,callback:(event:MouseEvent)=>void)=>HTMLElement};
type SyncPhase="off"|"syncing"|"error"|"conflict"|"pending"|"synced";

const phaseIcon=(phase:SyncPhase)=>phase==="synced"?"check-small":phase==="off"?"refresh-cw-off":phase==="pending"?"clock":phase==="conflict"?"alert-circle":phase==="error"?"alert-triangle":"sync-small";
const phaseShort=(phase:SyncPhase)=>({
  synced:tr("Synced","已同步"),
  syncing:tr("Syncing","同步中"),
  pending:tr("Pending","待同步"),
  conflict:tr("Conflict","冲突"),
  error:tr("Sync error","同步错误"),
  off:tr("Off","未配置"),
})[phase];

/** Use the exact mobile right drawer slot used by Obsidian Sync, plus an optional
 * desktop status bar pill. Do not replace or disable native Sync, and never mix
 * CRDT presence with file sync. */
export class FileSyncIndicator extends Component{
  private button?:HTMLElement;
  private drawer?:Drawer;
  private desktopIcon?:HTMLElement;
  private desktopLabel?:HTMLElement;
  private unsubscribe?:()=>void;
  private queued=false;
  private disposed=false;
  private previous="";
  private previousDesktop="";

  constructor(
    private app:App,
    private sync:SyncController,
    private openSettings:()=>Promise<void>,
    private openIssues:()=>Promise<void>,
    private desktopSlot?:HTMLElement,
    private openGemini?:()=>Promise<void>|void,
  ){super();}

  onload(){
    if(this.desktopSlot){
      this.desktopSlot.addClass("compressed-desktop-sync-pill");
      this.desktopSlot.hidden=true;
      this.desktopSlot.setAttribute("role","button");
      this.desktopSlot.tabIndex=0;
      this.desktopIcon=this.desktopSlot.createSpan({cls:"compressed-desktop-sync-icon"});
      this.desktopLabel=this.desktopSlot.createSpan({cls:"compressed-desktop-sync-label"});
      this.desktopSlot.addEventListener("click",this.desktopMenu);
      this.desktopSlot.addEventListener("contextmenu",this.desktopMenu);
      this.desktopSlot.addEventListener("keydown",this.desktopKey);
    }
    this.unsubscribe=this.sync.subscribe(this.schedule);
    this.registerEvent(this.app.workspace.on("layout-change",this.schedule));
    const core=(this.app as App&{internalPlugins?:CorePlugins}).internalPlugins;
    if(core?.on)this.registerEvent(core.on("change",this.schedule));
    this.app.workspace.onLayoutReady(this.schedule);
  }

  private readonly schedule=()=>{
    if(this.queued||this.disposed)return;this.queued=true;
    window.requestAnimationFrame(()=>{this.queued=false;if(!this.disposed)this.refresh();});
  };

  private remove(){this.button?.remove();this.button=undefined;this.drawer=undefined;this.previous="";}

  private hideDesktop(){
    if(!this.desktopSlot)return;
    this.desktopSlot.hidden=true;
    this.previousDesktop="";
  }

  private refresh(){
    const core=(this.app as App&{internalPlugins?:CorePlugins}).internalPlugins;
    const nativeSync=!core||typeof core.getEnabledPluginById!=="function"||Boolean(core.getEnabledPluginById("sync"));
    const status=this.sync.fileSyncStatus;
    this.refreshDesktop(nativeSync,status);
    const drawer=this.app.workspace.rightSplit as unknown as Drawer;
    if(nativeSync||!drawer?.containerEl?.classList.contains("workspace-drawer")||typeof drawer.addHeaderButton!=="function"){this.remove();return;}
    // A host can change mobile layout without reloading the plugin.
    if(this.drawer!==drawer||!this.button?.isConnected){
      this.remove();this.drawer=drawer;
      const button=this.button=drawer.addHeaderButton("sync-small",event=>this.menu(event));
      button.addClass("sync-status-icon","compressed-file-sync-indicator");
      button.setAttribute("role","button");button.tabIndex=0;
      button.addEventListener("contextmenu",this.menu);
      button.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();this.menu();}});
    }
    const {phase,label,detail}=status;
    const sig=JSON.stringify([phase,label,detail]);if(sig===this.previous)return;this.previous=sig;
    const button=this.button;
    button.removeClass("mod-success","mod-working","mod-error");
    button.dataset.syncPhase=phase;
    setIcon(button,phaseIcon(phase));
    if(phase==="synced")button.addClass("mod-success");
    else if(phase==="error"||phase==="conflict")button.addClass("mod-error");
    else if(phase==="syncing")button.addClass("mod-working");
    button.setAttribute("aria-label",tr("File synchronization: ","文件同步：")+label);
    setTooltip(button,label+(detail?"\n"+detail:""),{placement:"top"});
  }

  private refreshDesktop(nativeSync:boolean,status:{phase:SyncPhase;label:string;detail:string}){
    const slot=this.desktopSlot;
    if(!slot)return;
    const mobile=Platform.isMobile||slot.ownerDocument.body.classList.contains("is-mobile");
    if(nativeSync||mobile||status.phase==="off"){this.hideDesktop();return;}
    slot.hidden=false;
    const sig=JSON.stringify([status.phase,status.label,status.detail]);
    if(sig===this.previousDesktop)return;
    this.previousDesktop=sig;
    slot.removeClass("mod-success","mod-working","mod-error","mod-pending");
    slot.dataset.syncPhase=status.phase;
    if(status.phase==="synced")slot.addClass("mod-success");
    else if(status.phase==="error"||status.phase==="conflict")slot.addClass("mod-error");
    else if(status.phase==="syncing")slot.addClass("mod-working");
    else if(status.phase==="pending")slot.addClass("mod-pending");
    if(this.desktopIcon)setIcon(this.desktopIcon,phaseIcon(status.phase));
    if(this.desktopLabel)this.desktopLabel.textContent=phaseShort(status.phase);
    const full=tr("File synchronization: ","文件同步：")+status.label+(status.detail?"\n"+status.detail:"");
    slot.setAttribute("aria-label",full);
    setTooltip(slot,full,{placement:"top"});
  }

  private readonly desktopKey=(event:KeyboardEvent)=>{
    if(event.key==="Enter"||event.key===" "){event.preventDefault();this.desktopMenu();}
  };

  private readonly desktopMenu=(event?:MouseEvent)=>{
    if(!this.desktopSlot)return;
    event?.preventDefault();
    this.showMenu(this.desktopSlot,"above");
  };

  private readonly menu=(event?:MouseEvent)=>{
    if(!this.button)return;event?.preventDefault();
    this.showMenu(this.button,"below");
  };

  private showMenu(anchor:HTMLElement,placement:"above"|"below"){
    const {label,detail}=this.sync.fileSyncStatus;
    const menu=new Menu();menu.setUseNativeMenu(false);
    menu.addItem(i=>i.setTitle(tr("File synchronization","文件同步")+" · "+label).setIsLabel(true));
    if(detail)menu.addItem(i=>i.setTitle(detail).setIsLabel(true));
    const config=this.sync.settings;
    if(config.url)menu.addItem(i=>i.setTitle(tr("Synchronize now","立即同步")).setIcon("refresh-cw").setDisabled(this.sync.busy).onClick(async()=>{
      try{const r=await this.sync.sync();new Notice(syncResultText(r,tr));if(needsResolution(r))await this.openIssues();}catch(error){new Notice(String(error),8000);}
    }));
    if(config.url||config.backupUrl)menu.addItem(i=>i.setTitle(tr("Create backup now","立即创建备份")).setIcon("archive").setDisabled(this.sync.busy).onClick(async()=>{
      try{const s=await this.sync.backup();new Notice(tr("Backup saved: ","备份已保存：")+s.entries.length+tr(" files"," 个文件"));}catch(error){new Notice(String(error),8000);}
    }));
    const report=this.sync.report,counts=report?[report.deferred.length?tr("Pending ","待同步 ")+report.deferred.length:"",report.conflicts.length?tr("Conflicts ","冲突 ")+conflictCount(report):"",report.errors.length?tr("Errors ","错误 ")+report.errors.length:""].filter(Boolean):[];
    menu.addItem(i=>i.setTitle(tr("Sync details","同步详情")+(counts.length?" · "+counts.join(" · "):"")).setIcon("list-checks").onClick(()=>this.openIssues()));
    menu.addItem(i=>i.setTitle(tr("Synchronization settings","同步设置")).setIcon("settings").onClick(()=>this.openSettings()));
    if(this.openGemini)menu.addItem(i=>i.setTitle(tr("Open Gemini sidebar","打开 Gemini 侧边栏")).setIcon("sparkles").onClick(()=>void this.openGemini?.()));
    const rect=anchor.getBoundingClientRect();
    menu.showAtPosition({x:rect.left,y:placement==="above"?rect.top:rect.bottom},anchor.ownerDocument);
  }

  onunload(){
    this.disposed=true;
    this.unsubscribe?.();
    this.remove();
    if(this.desktopSlot){
      this.desktopSlot.removeEventListener("click",this.desktopMenu);
      this.desktopSlot.removeEventListener("contextmenu",this.desktopMenu);
      this.desktopSlot.removeEventListener("keydown",this.desktopKey);
      this.desktopSlot.remove();
    }
  }
}
