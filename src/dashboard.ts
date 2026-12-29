import {observeDocuments} from "./workspace-documents";
import {domInstance} from "./dom-types";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {Component,Setting,setIcon,Notice,type App,type WorkspaceLeaf,type Command,type EventRef} from "obsidian";
import {InlinePanel} from "./inline-panel";
import {tr,type EditorSettings} from "./settings";
import {cardKinds,moveCard,readCards,defaultCards,type CardKind,type DashboardCard} from "./dashboard-model";
import {COLLECTION_SCOPE,ROOT_SCOPE,type WorkspaceStore} from "./workspace-store";
import type {WorkspaceController} from "./workspace-controller";
import type {NoteCreation} from "./note-creation";
import {openDocumentResource} from "./document-view";
import {runWorkspace} from "./workspace-dialogs";
import {newId,type Resource} from "./workspace-model";

const labels:Record<CardKind,[string,string,string]>={
  new:["New note","新建笔记","file-plus"],daily:["Today's note","今日日记","calendar-days"],search:["Find a file","查找文件","search"],workspace:["Resource workspace","资源工作台","folders"],
  gemini:["Gemini","Gemini 网页 AI","sparkles"],
  recent:["Recent files","最近打开","clock"],projects:["Projects","项目","briefcase-business"],shortcuts:["Shortcuts","快捷入口","bookmark"],
  command:["Command","命令","terminal"],resource:["Resource","资源","file"],collection:["Folder or project","文件夹或项目","folder"]
};
export interface DashboardOptions {
  openGemini?:()=>Promise<void>|void;
  isGeminiEnabled?:()=>boolean;
  getSyncStatus?:()=>{phase:string;label:string;detail:string};
  openSync?:()=>Promise<void>|void;
}
const syncPillIcon=(phase:string)=>phase==="synced"?"check-small":phase==="pending"?"clock":phase==="conflict"?"alert-circle":phase==="error"?"alert-triangle":"refresh-cw";
type CommandHost={commands?:Record<string,Command>;executeCommandById?:(id:string)=>boolean};
const commands=(app:App)=>(app as App&{commands?:CommandHost}).commands;
const label=(kind:CardKind)=>tr(labels[kind][0],labels[kind][1]);
const actionButton=(host:HTMLElement,title:string,icon:string,action:()=>unknown,css="")=>{
  const button=host.createEl("button",{cls:css,attr:{type:"button","aria-label":title}});
  if(icon)setIcon(button.createSpan({cls:"cwd-icon"}),icon);
  button.createSpan({text:title});
  button.onclick=()=>runWorkspace(action);return button;
};
type Mounted={root:HTMLElement;native:HTMLElement;leaf:WorkspaceLeaf;edit:boolean;signature:string;observer?:ResizeObserver;holdUntil:number;refreshTimer?:ReturnType<typeof scheduleTimeout>;release?:()=>void};
export class Dashboard extends Component{
  private mounted=new Map<WorkspaceLeaf,Mounted>();
  private queued=false;private disposed=false;private unsubscribe?:()=>void;
  constructor(private app:App,private workspace:WorkspaceController,private notes:NoteCreation,private settings:()=>EditorSettings,private save:(patch:Partial<EditorSettings>)=>Promise<void>,private options?:DashboardOptions){super();}
  private get store(){return this.workspace.store;}
  onload(){
    this.registerEvent(this.app.workspace.on("layout-change",this.schedule));
    this.registerEvent(this.app.workspace.on("active-leaf-change",this.schedule));
    this.registerEvent(this.app.workspace.on("file-open",this.schedule));
    const internal=(this.app as App&{internalPlugins?:{on?:(event:string,cb:()=>void)=>EventRef}}).internalPlugins;
    if(internal?.on)this.registerEvent(internal.on("change",this.schedule));
    observeDocuments(this,this.app,doc=>{
      const click=(event:MouseEvent)=>{
        if(!this.settings().dashboardEnabled||!doc.body.classList.contains("is-mobile")||!domInstance(event.target,Element)||!event.target.closest(".mobile-navbar-action-new-tab"))return;
        const workspace=this.app.workspace,active=workspace.getMostRecentLeaf(workspace.rootSplit);
        if(active?.getViewState().type!=="empty"||!active.view.containerEl.querySelector(".cwd-dashboard"))return;
        const parent=active.parent as unknown as import("obsidian").WorkspaceSplit&{children?:unknown[]};
        if(!Array.isArray(parent.children)||!parent.children.includes(active))return;
        event.preventDefault();event.stopImmediatePropagation();
        runWorkspace(async()=>{
          const leaf=workspace.createLeafInParent(parent,parent.children!.length);
          await workspace.revealLeaf(leaf);workspace.setActiveLeaf(leaf,{focus:false});this.schedule();
        });
      };
      doc.addEventListener("click",click,true);
      return ()=>doc.removeEventListener("click",click,true);
    });
    this.unsubscribe=this.store.subscribe(this.schedule);
    this.app.workspace.onLayoutReady(this.schedule);
  }
  readonly schedule=()=>{
    if(this.queued||this.disposed)return;this.queued=true;
    window.requestAnimationFrame(()=>{this.queued=false;if(!this.disposed)this.refresh();});
  };
  private unmount(entry:Mounted){entry.observer?.disconnect();entry.release?.();cancelTimeout(entry.refreshTimer);entry.root.remove();entry.native.classList.remove("cwd-native-hidden");}
  private layout(entry:Mounted){
    const host=entry.root.parentElement,header=entry.leaf.view.containerEl.querySelector<HTMLElement>(".view-header");
    if(!host||!header)return;
    // Native EmptyView is absolutely positioned on desktop too; bound the scrolling region
    // below the measured header instead of merely padding its contents.
    const a=host.getBoundingClientRect(),b=header.getBoundingClientRect();
    if(a.height>0)entry.root.style.setProperty("--cwd-header-inset",Math.max(0,b.height>0?b.bottom-a.top:0)+"px");
  }
  private signature(entry:Mounted){
    const sync=this.options?.getSyncStatus?.();
    return JSON.stringify([
      this.settings().dashboardCards,
      this.store.enabled,
      this.store.revision,
      entry.edit,
      Boolean(this.options?.isGeminiEnabled?.()),
      sync?.phase??"off",
      sync?.label??"",
    ]);
  }
  private refresh(){
    const enabled=this.settings().dashboardEnabled;
    const leaves=new Set(enabled?this.app.workspace.getLeavesOfType("empty"):[]);
    for(const [leaf,entry] of this.mounted)if(!leaves.has(leaf)||!entry.root.isConnected||!entry.native.isConnected){this.unmount(entry);this.mounted.delete(leaf);}
    for(const leaf of leaves){
      // Keep the actual native EmptyView: native new-tab navigation, reuse,
      // drag-and-drop and layout persistence are unaffected. Unknown views
      // and temporary/side drawer views must never be replaced.
      const container=leaf.view.containerEl.querySelector<HTMLElement>(".view-content > .empty-state");
      if(!container||container.closest(".workspace-drawer,.workspace-sidedock"))continue;
      const native=container.querySelector<HTMLElement>(":scope > .empty-state-container");
      if(!native)continue;
      let entry=this.mounted.get(leaf);
      if(!entry){
        const root=container.createDiv({cls:"cwd-dashboard"});
        native.classList.add("cwd-native-hidden");
        entry={root,native,leaf,edit:false,signature:"",holdUntil:0};this.mounted.set(leaf,entry);
        const mounted=entry;
        const hold=()=>{mounted.holdUntil=performance.now()+750;cancelTimeout(mounted.refreshTimer);mounted.refreshTimer=scheduleTimeout(this.schedule,800);};
        const release=()=>{mounted.holdUntil=performance.now()+200;cancelTimeout(mounted.refreshTimer);mounted.refreshTimer=scheduleTimeout(this.schedule,250);};
        root.addEventListener("pointerdown",hold,true);
        root.addEventListener("pointerup",release,true);
        root.addEventListener("pointercancel",release,true);
        mounted.release=()=>{root.removeEventListener("pointerdown",hold,true);root.removeEventListener("pointerup",release,true);root.removeEventListener("pointercancel",release,true);};
        mounted.observer=new ResizeObserver(()=>this.layout(mounted));mounted.observer.observe(container);const header=leaf.view.containerEl.querySelector(".view-header");if(header)mounted.observer.observe(header);
      }
      this.layout(entry);
      const signature=this.signature(entry);
      // Editing controls should retain focus even while the index updates.
      if(entry.signature&&(performance.now()<entry.holdUntil||entry.edit))continue;
      if(signature!==entry.signature){entry.signature=signature;this.render(entry);}
    }
  }
  private async update(cards:DashboardCard[]){
    await this.save({dashboardCards:readCards(cards)});
    for(const e of this.mounted.values()){e.signature="";this.render(e);}
  }
  private render(entry:Mounted){
    entry.signature=this.signature(entry);
    const {root,leaf}=entry;
    const scroll=root.scrollTop;root.empty();
    root.classList.toggle("is-editing",entry.edit);
    const header=root.createDiv({cls:"cwd-header"});
    header.createEl("h2",{text:tr("New tab","新标签页")});
    const controls=header.createDiv({cls:"cwd-header-controls"});
    actionButton(controls,entry.edit?tr("Done","完成"):tr("Customize","自定义"),entry.edit?"check":"sliders-horizontal",()=>{entry.edit=!entry.edit;entry.signature="";this.render(entry);},"cwd-edit-toggle");
    if(entry.edit)actionButton(controls,tr("Add card","添加卡片"),"plus",()=>this.configureCard(entry),"mod-cta");
    if(!entry.edit){
      const quick=root.createDiv({cls:"cwd-quickbar"});
      actionButton(quick,tr("New note","新建笔记"),"file-plus",()=>this.notes.create(leaf),"cwd-quick-pill");
      actionButton(quick,tr("Today's note","今日日记"),"calendar-days",async()=>{const f=await this.notes.getDaily(new Date());await openDocumentResource(this.app,f,leaf);},"cwd-quick-pill");
      if(this.options?.isGeminiEnabled?.()&&this.options.openGemini){
        actionButton(quick,tr("Gemini","Gemini"),"sparkles",()=>this.options?.openGemini?.(),"cwd-quick-pill cwd-quick-gemini");
      }
      const sync=this.options?.getSyncStatus?.();
      if(sync&&sync.phase!=="off"&&this.options?.openSync){
        const pill=actionButton(quick,sync.label,syncPillIcon(sync.phase),()=>this.options?.openSync?.(),"cwd-quick-pill cwd-quick-sync");
        pill.dataset.syncPhase=sync.phase;
        if(sync.detail)pill.title=sync.label+"\n"+sync.detail;
      }
    }
    const grid=root.createDiv({cls:"cwd-grid"}),cards=this.settings().dashboardCards;
    for(const [index,card] of cards.entries()){
      const cell=grid.createDiv({cls:"cwd-card"+(card.wide?" is-wide":"")});cell.dataset.cardId=card.id;cell.dataset.cardKind=card.kind;
      const top=cell.createDiv({cls:"cwd-card-title"});setIcon(top.createSpan({cls:"cwd-icon"}),labels[card.kind][2]);
      top.createSpan({text:this.title(card)});
      if(entry.edit){
        const tools=cell.createDiv({cls:"cwd-card-controls"});
        actionButton(tools,tr("Edit card","编辑卡片"),"pencil",()=>this.configureCard(entry,card));
        actionButton(tools,tr("Move up","上移"),"arrow-up",()=>this.update(moveCard(cards,card.id,-1))).disabled=index===0;
        actionButton(tools,tr("Move down","下移"),"arrow-down",()=>this.update(moveCard(cards,card.id,1))).disabled=index===cards.length-1;
        actionButton(tools,tr("Remove card","移除卡片"),"trash-2",()=>this.update(cards.filter(x=>x.id!==card.id)),"mod-warning");
        continue;
      }
      this.renderCard(cell,card,leaf);
    }
    if(!cards.length)grid.createDiv({cls:"cwd-empty",text:tr("Add cards to personalize this page.","添加卡片以自定义此页面。")});
    if(entry.edit)actionButton(root,tr("Restore default cards","恢复默认卡片"),"rotate-ccw",()=>new DashboardReset(this.app,()=>this.update(readCards(defaultCards))).open(),"cwd-reset");
    root.scrollTop=scroll;
  }
  private title(card:DashboardCard){
    if(card.title)return card.title;
    if(card.kind==="command")return commands(this.app)?.commands?.[card.target]?.name||label(card.kind);
    if(card.kind==="resource"){const r=this.store.resources.get(card.target);return r?.title||r?.path||label(card.kind);}
    if(card.kind==="collection")return this.store.collections.get(card.target)?.title||label(card.kind);
    return label(card.kind);
  }
  private async openResource(id:string,leaf:WorkspaceLeaf){
    const file=this.store.fileFor(id);if(!file)throw Error(tr("Resource no longer available.","资源已不可用。"));
    await openDocumentResource(this.app,file,leaf);
  }
  private command(id:string){if(!commands(this.app)?.executeCommandById?.(id))new Notice(tr("Command unavailable.","命令不可用。"));}
  private renderCard(host:HTMLElement,card:DashboardCard,leaf:WorkspaceLeaf){
    const list=host.createDiv({cls:"cwd-card-body"});
    const action=(title:string,icon:string,fn:()=>unknown)=>actionButton(list,title,icon,fn,"cwd-card-action");
    const resource=(r:Resource)=>action(r.title||r.path,"file-text",()=>this.openResource(r.id,leaf));
    const collections=(ids:string[])=>{for(const id of ids){const c=this.store.collections.get(id);if(c&&!c.deleted&&!this.store.isArchived(id))action(c.title,c.icon||"folder",()=>this.workspace.openScope(COLLECTION_SCOPE+id));}};
    const empty=()=>list.createDiv({cls:"cwd-empty",text:tr("No available items","暂无可用内容")});
    switch(card.kind){
      case "new":action(tr("Create","创建"),"plus",()=>this.notes.create(leaf));break;
      case "daily":action(tr("Open today","打开今日"),"calendar",async()=>{const f=await this.notes.getDaily(new Date());await openDocumentResource(this.app,f,leaf);});break;
      case "search":action(tr("Search","搜索"),"search",()=>this.command("switcher:open")).disabled=!commands(this.app)?.commands?.["switcher:open"];break;
      case "workspace":action(tr("Open workspace","打开工作台"),"folders",()=>this.workspace.open()).disabled=!this.store.enabled;break;
      case "gemini":action(tr("Open Gemini","打开 Gemini"),"sparkles",()=>this.options?.openGemini?.()).disabled=!this.options?.isGeminiEnabled?.()||!this.options?.openGemini;break;
      case "recent":for(const r of this.store.recentResources().slice(0,8))resource(r);break;
      case "projects":collections(this.store.listCollections().filter(c=>c.kind==="project").slice(0,8).map(c=>c.id));break;
      case "shortcuts":for(const id of this.store.view(ROOT_SCOPE).shortcutIds.slice(0,12)){if(id.startsWith("resource:")){const r=this.store.resources.get(id.slice(9));if(r?.available&&!r.archived)resource(r);}else if(id.startsWith("collection:"))collections([id.slice(11)]);}break;
      case "command":action(tr("Run command","执行命令"),"play",()=>this.command(card.target)).disabled=!commands(this.app)?.commands?.[card.target];break;
      case "resource":action(tr("Open resource","打开资源"),"file",()=>this.openResource(card.target,leaf)).disabled=!this.store.fileFor(card.target);break;
      case "collection":collections([card.target]);break;
    }
    if(!list.childElementCount)empty();
  }
  private configureCard(entry:Mounted,old?:DashboardCard){
    new CardEditor(this.app,this.store,old,card=>{
      const cards=this.settings().dashboardCards;
      return this.update(old?cards.map(x=>x.id===old.id?card:x):[...cards,card]);
    }).open();
  }
  onunload(){this.disposed=true;this.unsubscribe?.();for(const entry of this.mounted.values())this.unmount(entry);this.mounted.clear();}
}
class DashboardReset extends InlinePanel{
  constructor(app:App,private reset:()=>Promise<void>){super(app,"editor");}
  onOpen(){
    this.setTitle(tr("Restore default cards","恢复默认卡片"));
    this.contentEl.createEl("p",{text:tr("Replace the custom dashboard with its default cards?","将自定义面板恢复为默认卡片？")});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>this.close())).addButton(b=>b.setButtonText(tr("Restore defaults","恢复默认值")).setCta().onClick(()=>{this.close();runWorkspace(this.reset);}));
  }
}
class CardEditor extends InlinePanel{
  private draft:DashboardCard;
  constructor(app:App,private store:WorkspaceStore,old:DashboardCard|undefined,private save:(c:DashboardCard)=>Promise<void>){
    super(app,"editor");this.draft=old?{...old}:{id:newId(),kind:"new",title:"",target:"",wide:false};
  }
  onOpen(){this.setTitle(tr("Customize card","自定义卡片"));this.render();}
  private render(){
    const d=this.draft;this.contentEl.empty();
    new Setting(this.contentEl).setName(tr("Card type","卡片类型")).addDropdown(control=>{
      for(const k of cardKinds)control.addOption(k,label(k));
      control.setValue(d.kind).onChange(k=>{d.kind=k as CardKind;d.target="";this.render();});
    });
    let titleInput:HTMLInputElement|undefined,targetInput:HTMLSelectElement|undefined;
    new Setting(this.contentEl).setName(tr("Custom title","自定义标题")).addText(t=>{titleInput=t.inputEl;t.setValue(d.title).onChange(v=>d.title=v.slice(0,240));});
    new Setting(this.contentEl).setName(tr("Full width","整行显示")).addToggle(t=>t.setValue(d.wide).onChange(v=>d.wide=v));
    if(d.kind==="command"||d.kind==="resource"||d.kind==="collection"){
      const choices=d.kind==="command"?Object.entries(commands(this.app)?.commands??{}).map(([id,c])=>[id,c.name]):d.kind==="resource"?this.store.all.filter(r=>!r.archived).map(r=>[r.id,r.title||r.path]):this.store.listCollections().map(c=>[c.id,c.title]);
      const list=choices.sort((a,b)=>a[1]!.localeCompare(b[1]!));
      const row=new Setting(this.contentEl).setName(tr("Target","目标"));
      const search=this.contentEl.createEl("input",{type:"search",placeholder:tr("Filter targets","筛选目标")});
      search.className="cwd-target-search";
      let control:import("obsidian").DropdownComponent;
      const populate=()=>{
        control.selectEl.empty();control.addOption("",tr("Choose target","选择目标"));
        const term=search.value.trim().toLocaleLowerCase();
        for(const [id,title] of list.filter(([id,title])=>id===d.target||title!.toLocaleLowerCase().includes(term)||id!.toLocaleLowerCase().includes(term)).slice(0,300))control.addOption(id!,title!);
        if(d.target&&!Array.from(control.selectEl.options).some(o=>o.value===d.target))control.addOption(d.target,tr("Unavailable target","目标不可用"));
        control.setValue(d.target);
      };
      row.addDropdown(c=>{control=c;targetInput=c.selectEl;c.onChange(v=>d.target=v);populate();});
      search.addEventListener("input",populate);
    }
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>this.close())).addButton(b=>b.setButtonText(tr("Save","保存")).setCta().onClick(()=>{
      if(titleInput)d.title=titleInput.value.slice(0,240);if(targetInput)d.target=targetInput.value;
      if(["command","resource","collection"].includes(d.kind)&&!d.target){new Notice(tr("Choose a card target.","请选择卡片目标。"));return;}
      this.close();runWorkspace(()=>this.save({...d}));
    }));
  }
}
