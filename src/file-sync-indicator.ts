import {conflictCount,needsResolution,syncResultText} from "./sync-report";
import {Component,Menu,Notice,setIcon,setTooltip,type App,type EventRef} from "obsidian";
import type {SyncController} from "./sync-controller";
import {tr} from "./settings";
type CorePlugins={getEnabledPluginById?:(id:string)=>unknown;on?:(event:"change",cb:()=>void)=>EventRef};
type Drawer={containerEl?:HTMLElement;headerEl?:HTMLElement;addHeaderButton?:(icon:string,callback:(event:MouseEvent)=>void)=>HTMLElement};
/** Use the exact mobile right drawer slot used by Obsidian Sync. Do not
 * replace or disable native Sync, and never mix CRDT presence with file sync. */
export class FileSyncIndicator extends Component{
  private button?:HTMLElement;private drawer?:Drawer;private unsubscribe?:()=>void;private queued=false;private disposed=false;private previous="";
  constructor(private app:App,private sync:SyncController,private openSettings:()=>Promise<void>,private openIssues:()=>Promise<void>){super();}
  onload(){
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
  private refresh(){
    const core=(this.app as App&{internalPlugins?:CorePlugins}).internalPlugins;
    const drawer=this.app.workspace.rightSplit as unknown as Drawer;
    if(!core||typeof core.getEnabledPluginById!=="function"||core.getEnabledPluginById("sync")||!drawer?.containerEl?.classList.contains("workspace-drawer")||typeof drawer.addHeaderButton!=="function"){this.remove();return;}
    // A host can change mobile layout without reloading the plugin.
    if(this.drawer!==drawer||!this.button?.isConnected){
      this.remove();this.drawer=drawer;
      const button=this.button=drawer.addHeaderButton("sync-small",event=>this.menu(event));
      button.addClass("sync-status-icon","compressed-file-sync-indicator");
      button.setAttribute("role","button");button.tabIndex=0;
      button.addEventListener("contextmenu",this.menu);
      button.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();this.menu();}});
    }
    const {phase,label,detail}=this.sync.fileSyncStatus;
    const sig=JSON.stringify([phase,label,detail]);if(sig===this.previous)return;this.previous=sig;
    const button=this.button;
    button.removeClass("mod-success","mod-working","mod-error");
    button.dataset.syncPhase=phase;
    const icon=phase==="synced"?"check-small":phase==="off"?"refresh-cw-off":phase==="pending"?"clock":phase==="conflict"?"alert-circle":"sync-small";
    setIcon(button,icon);
    if(phase==="synced")button.addClass("mod-success");
    else if(phase==="error"||phase==="conflict")button.addClass("mod-error");
    else if(phase==="syncing")button.addClass("mod-working");
    button.setAttribute("aria-label",tr("File synchronization: ","文件同步：")+label);
    setTooltip(button,label+(detail?"\n"+detail:""),{placement:"top"});
  }
  private readonly menu=(event?:MouseEvent)=>{
    if(!this.button)return;event?.preventDefault();
    const {label,detail}=this.sync.fileSyncStatus;
    const menu=new Menu();menu.setUseNativeMenu(false);
    menu.addItem(i=>i.setTitle(tr("File synchronization","文件同步")+" · "+label).setIsLabel(true));
    if(detail)menu.addItem(i=>i.setTitle(detail).setIsLabel(true));
    const config=this.sync.settings;
    if(config.url)menu.addItem(i=>i.setTitle(tr("Synchronize now","立即同步")).setIcon("refresh-cw").setDisabled(this.sync.busy).onClick(async()=>{
      try{const r=await this.sync.sync();new Notice(syncResultText(r,tr));if(needsResolution(r))await this.openIssues();}catch(error){new Notice(String(error),8000);}
    }));
    const report=this.sync.report,counts=report?[report.deferred.length?tr("Pending ","待同步 ")+report.deferred.length:"",report.conflicts.length?tr("Conflicts ","冲突 ")+conflictCount(report):"",report.errors.length?tr("Errors ","错误 ")+report.errors.length:""].filter(Boolean):[];
    menu.addItem(i=>i.setTitle(tr("Sync details","同步详情")+(counts.length?" · "+counts.join(" · "):"")).setIcon("list-checks").onClick(()=>this.openIssues()));
    menu.addItem(i=>i.setTitle(tr("Synchronization settings","同步设置")).setIcon("settings").onClick(()=>this.openSettings()));
    const rect=this.button.getBoundingClientRect();menu.showAtPosition({x:rect.left,y:rect.bottom},this.button.ownerDocument);
  };
  onunload(){this.disposed=true;this.unsubscribe?.();this.remove();}
}
