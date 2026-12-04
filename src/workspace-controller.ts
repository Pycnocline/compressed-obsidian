import { Component, FileView, Notice, setIcon, type App, type Plugin, type View, type WorkspaceLeaf, type ViewState } from "obsidian";
import { WorkspaceStore,collectionId,resourceOpenScope } from "./workspace-store";
import { ResourceWorkspaceView, WORKSPACE_VIEW } from "./workspace-view";
import { runWorkspace, reportWorkspaceError } from "./workspace-dialogs";
import { isManagedNote, managedAssetHash, isMetadata, validTitle, virtualCollectionPath } from "./workspace-model";
import { tr } from "./settings";

type TitleBinding={element:HTMLElement;view:FileView;file:import("obsidian").TFile|null;originalEditable:string|null;originalRole:string|null;originalTab:string|null;observer:MutationObserver;apply:()=>void;dispose:()=>void};
type HostView=FileView & {leaf:WorkspaceLeaf};
type HostLeaf=WorkspaceLeaf & {id?:string;tabHeaderEl?:HTMLElement;updateHeader?:()=>void};
const LEFT_OWNER="compressed-workspace-left-owner";
/** Swap only the file-explorer view; core file operations and other views stay
 * installed. The original explorer is restored when the replacement is disabled. */
export class WorkspaceController extends Component {
  readonly store:WorkspaceStore;
  private originals=new Map<WorkspaceLeaf,ViewState>();
  private titles=new Map<HTMLElement,TitleBinding>();
  private displayMethods=new Map<FileView,()=>string>();
  private tabTitles=new Map<HTMLElement,FileView>();
  private breadcrumbs=new Map<HTMLElement,{element:HTMLElement;file:import("obsidian").TFile;scope?:string}>();
  private observer:MutationObserver|undefined;
  private unsubscribe:()=>void=()=>{};
  private queued=false;
  private ensuring:Promise<WorkspaceLeaf|undefined>|undefined;
  private autoOpenPending=true;
  private createdLeaves=new Set<WorkspaceLeaf>();
  private disposed=false;
  private enabled:boolean;
  openTags?:(file:import("obsidian").TFile)=>void;
  private drawerTitles=new Map<HTMLElement,string>();
  private tagButtons=new Map<FileView,HTMLElement>();
  constructor(private readonly plugin:Plugin,private readonly app:App,enabled:boolean){
    super();
    this.enabled=enabled;
    document.body.classList.toggle("cw-title-initializing",enabled);
    this.store=this.addChild(new WorkspaceStore(app));this.store.enabled=enabled;
    plugin.registerView(WORKSPACE_VIEW,leaf=>new ResourceWorkspaceView(leaf,this.store));
    plugin.addCommand({id:"open-resource-workspace",name:tr("Open resource workspace","打开资源工作台"),checkCallback:checking=>{
      if(!this.enabled)return false;if(!checking)runWorkspace(()=>this.open());return true;
    }});
    plugin.addRibbonIcon("folders",tr("Resource workspace","资源工作台"),()=>{if(this.enabled)runWorkspace(()=>this.open());else new Notice(tr("Enable the resource workspace in settings.","请在设置中启用资源工作台。"));});
  }
  onload(){
    this.registerEvent(this.app.workspace.on("layout-change",this.schedule));
    this.registerEvent(this.app.workspace.on("active-leaf-change",this.schedule));
    this.registerEvent(this.app.workspace.on("file-open",this.schedule));
    this.registerEvent(this.app.vault.on("rename",this.schedule));
    this.registerEvent(this.app.workspace.on("editor-paste",(event,editor,info)=>{if(this.enabled)void this.store.importIntoNative(event,editor,info);}));
    this.registerEvent(this.app.workspace.on("editor-drop",(event,editor,info)=>{if(this.enabled)void this.store.importIntoNative(event,editor,info);}));
    this.unsubscribe=this.store.subscribe(this.schedule);
    const root=document.body;
    this.observer=new MutationObserver(changes=>{
      if(!this.enabled||this.disposed)return;
      const selector=".inline-title,.view-header-title,.workspace-tab-header-inner-title,.workspace-drawer-header-name-text,.metadata-container,.workspace-leaf-content,.view-header,.compressed-title-slot";
      if(changes.some(change=>{
        const target=change.target instanceof HTMLElement?change.target:change.target.parentElement;
        return !!target?.closest(".inline-title,.view-header-title,.workspace-tab-header-inner-title,.workspace-drawer-header-name-text")||[...change.addedNodes].some(node=>node instanceof HTMLElement&&(node.matches(selector)||!!node.querySelector(selector)));
      }))this.syncTitles();
    });
    this.observer.observe(root,{subtree:true,childList:true,characterData:true});
    this.app.workspace.onLayoutReady(()=>{
      if(this.disposed)return;
      void this.store.ready.then(()=>{
        if(this.disposed||!this.enabled)return;
        this.syncTitles();document.body.classList.remove("cw-title-initializing");
        this.schedule();
      });
      this.schedule();
    });
  }
  setEnabled(enabled:boolean){
    if(this.enabled===enabled)return;
    this.enabled=enabled;this.store.enabled=enabled;
    if(enabled){this.autoOpenPending=true;document.body.classList.add("cw-title-initializing");void this.store.ready.then(()=>{if(this.enabled&&!this.disposed){this.syncTitles();document.body.classList.remove("cw-title-initializing");}});this.schedule();}
    else{this.autoOpenPending=false;document.body.classList.remove("cw-title-initializing");this.restoreTitles();void this.restoreExplorers();}
  }
  private readonly schedule=()=>{
    if(this.disposed||this.queued||!this.enabled)return;
    this.queued=true;
    requestAnimationFrame(()=>{
      this.queued=false;if(this.disposed||!this.enabled)return;
      this.syncTitles();
      if(this.autoOpenPending&&this.app.workspace.layoutReady){
        this.autoOpenPending=false;
        void this.ensureWorkspace(true).catch(error=>console.warn("Compressed Obsidian: could not open workspace",error));
      }
    });
  };
  private ensureWorkspace(revealNew:boolean):Promise<WorkspaceLeaf|undefined>{
    if(this.ensuring)return this.ensuring;
    const operation=async()=>{
      if(this.disposed||!this.enabled||!this.app.workspace.layoutReady)return;
      const workspace=this.app.workspace;
      const left:WorkspaceLeaf[]=[];
      workspace.iterateAllLeaves(leaf=>{
        let item:import("obsidian").WorkspaceItem|null=leaf;
        while(item){if(item===workspace.leftSplit){left.push(leaf);break;}item=item.parent;}
      });
      const ownedId=this.app.loadLocalStorage(LEFT_OWNER);
      const owned=left.find(l=>(l as HostLeaf).id===ownedId);
      const workspaces=left.filter(l=>l.getViewState().type===WORKSPACE_VIEW);
      const empty=left.filter(l=>l.getViewState().type==="empty"&&!l.isDeferred&&!Object.keys(l.getViewState().state??{}).length);
      // Native hot reload may leave a former custom leaf as an EmptyView.
      // Reuse it rather than adding another tab. Never detach a content view
      // or a deferred view of an unrelated plugin.
      const existing=workspaces.find(l=>l===owned)||workspaces[0];
      if(existing){
        for(const duplicate of workspaces)if(duplicate!==existing)duplicate.detach();
        for(const stale of empty)if(stale!==existing)stale.detach();
        this.app.saveLocalStorage(LEFT_OWNER,(existing as HostLeaf).id??null);
        return existing;
      }
      const explorer=left.find(l=>l.getViewState().type==="file-explorer");
      const placeholder=empty.find(l=>l===owned)||empty[0];
      const leaf=explorer||placeholder||workspace.getLeftLeaf(false)||undefined;
      if(!leaf)return;
      if(explorer)this.originals.set(leaf,leaf.getViewState());
      else if(!placeholder)this.createdLeaves.add(leaf);
      // Empty left-dock placeholders have no note state; they are remnants
      // of closed/unregistered side views. Keep actual search/bookmark tabs.
      for(const stale of empty)if(stale!==leaf)stale.detach();
      this.app.saveLocalStorage(LEFT_OWNER,(leaf as HostLeaf).id??null);
      await leaf.setViewState({type:WORKSPACE_VIEW,state:{scope:"all",pane:"nav"},active:false});
      if(this.disposed||!this.enabled){await this.restoreExplorer(leaf);return;}
      if(revealNew){await workspace.revealLeaf(leaf);await leaf.loadIfDeferred();}
      return leaf;
    };
    const pending=operation();this.ensuring=pending;
    void pending.finally(()=>{if(this.ensuring===pending)this.ensuring=undefined;}).catch(()=>{});
    return pending;
  }
  async open(){
    if(!this.enabled||this.disposed)return;
    const leaf=await this.ensureWorkspace(false);
    if(!leaf||!this.enabled||this.disposed)return;
    await this.app.workspace.revealLeaf(leaf);await leaf.loadIfDeferred();
  }
  async openScope(scope:string){
    const leaf=await this.ensureWorkspace(false);
    if(!leaf||!this.enabled||this.disposed)return;
    await this.app.workspace.revealLeaf(leaf);await leaf.loadIfDeferred();
    if(leaf.view instanceof ResourceWorkspaceView)leaf.view.navigateTo(scope);
  }
  private async restoreExplorer(leaf:WorkspaceLeaf){
    const original=this.originals.get(leaf);
    if(this.createdLeaves.delete(leaf)){leaf.detach();return;}
    try{await leaf.setViewState(original&&original.type!==WORKSPACE_VIEW?original:{type:"file-explorer",state:{}});}
    catch(error){console.warn("Compressed Obsidian: restore file explorer",error);}
    this.originals.delete(leaf);
  }
  private async restoreExplorers(){
    for(const leaf of this.app.workspace.getLeavesOfType(WORKSPACE_VIEW))await this.restoreExplorer(leaf);
    this.originals.clear();this.createdLeaves.clear();
  }
  private desired(view:FileView):string|undefined{
    if(!view.file||isMetadata(view.file.path)||["backlink","outgoing-link","outline","local-properties","properties"].includes(view.getViewType()))return;
    const title=this.store.titleFor(view.file);
    if(isManagedNote(view.file.path)||managedAssetHash(view.file.path)||title!==view.file.basename&&title!==view.file.name)return title;
  }
  private syncTitles(){
    const seen=new Set<HTMLElement>(),views=new Set<FileView>(),tabs=new Set<HTMLElement>(),paths=new Set<HTMLElement>();
    this.app.workspace.iterateAllLeaves(leaf=>{
      const view=leaf.view;
      if(!(view instanceof FileView))return;
      const file=view.file,container=view.containerEl.querySelector<HTMLElement>(".view-header-title-container");
      if(file&&file.extension!=="md"&&!isMetadata(file.path)&&container){
        paths.add(container);
        const state=view.getState(),opening=resourceOpenScope(leaf,file);
        const selected=typeof state.virtualScope==="string"?state.virtualScope:opening;
        let entry=this.breadcrumbs.get(container);
        if(entry&&entry.file!==file){entry.element.remove();this.breadcrumbs.delete(container);entry=undefined;}
        if(!entry){
          const scope=collectionId(selected??this.store.scope);
          const element=container.ownerDocument.createElement("span");element.className="cw-virtual-path";
          entry={element,file,scope};this.breadcrumbs.set(container,entry);
        }
        if(selected!==undefined)entry.scope=collectionId(selected);
        const resource=this.store.resourceFor(file);
        const parts=virtualCollectionPath(resource,this.store.listCollections(),entry.scope,this.store.references(resource.id));
        const label=(parts.length?parts.join(" / "):tr("All resources","全部资源"))+" /";
        if(entry.element.textContent!==label){entry.element.textContent=label;entry.element.title=label;}
        if(entry.element.parentElement!==container)container.insertBefore(entry.element,container.querySelector(".view-header-title"));
        container.classList.add("cw-virtual-path-active");
      }
      const title=this.desired(view),ready=this.store.initialized||this.store.storageBlocked;
      // CSS guards each mobile title until it has been classified. Native
      // files get a ready marker too, so disabling replacement is seamless.
      const chrome=view.containerEl.querySelectorAll<HTMLElement>(".inline-title,.view-header-title");
      if(ready)for(const el of chrome)el.classList.add("cw-title-ready");
      const tab=(leaf as HostLeaf).tabHeaderEl?.querySelector<HTMLElement>(".workspace-tab-header-inner-title");
      if(tab&&ready)tab.classList.add("cw-title-ready");
      if(file?.extension==="md"&&!isMetadata(file.path)&&view.getViewType()==="markdown"&&ready){
        const inline=view.containerEl.querySelector<HTMLElement>(".compressed-title-slot:has(.inline-title)");
        const host=inline??view.containerEl.querySelector<HTMLElement>(".view-header > .view-actions");
        if(host){
          let button=this.tagButtons.get(view);
          if(!button){button=host.ownerDocument.createElement("button");button.className="cw-note-tags-button clickable-icon";button.setAttribute("type","button");button.setAttribute("aria-label",tr("Edit note tags","编辑笔记标签"));button.title=tr("Edit note tags","编辑笔记标签");setIcon(button,"tags");button.onclick=()=>{if(view.file)this.openTags?.(view.file);};this.tagButtons.set(view,button);}
          if(button.parentElement!==host)host.append(button);
        }
      }
      if(!title||!ready)return;
      views.add(view);
      if(!this.displayMethods.has(view)){
        const original=view.getDisplayText;
        this.displayMethods.set(view,original);
        view.getDisplayText=()=>this.desired(view)||original.call(view);
      }
      for(const element of view.containerEl.querySelectorAll<HTMLElement>(".inline-title,.view-header-title")){
        seen.add(element);
        const existing=this.titles.get(element);
        if(existing&&(existing.view!==view||existing.file!==view.file)){existing.dispose();this.titles.delete(element);}
        if(!this.titles.has(element))this.bindTitle(element,view);
        this.titles.get(element)?.apply();
      }
      if(tab){tabs.add(tab);this.tabTitles.set(tab,view);if(tab.textContent!==title)tab.textContent=title;}
    });
    const active=this.app.workspace.getActiveFile();
    if((this.store.initialized||this.store.storageBlocked)&&active){
      for(const el of document.querySelectorAll<HTMLElement>(".workspace-drawer-header-name-text")){
        if(!this.drawerTitles.has(el))this.drawerTitles.set(el,el.textContent??"");
        const title=this.store.titleFor(active);
        if(el.textContent!==title)el.textContent=title;el.classList.add("cw-title-ready");
      }
    }
    // Drawer tab selectors for non-file views do not need logical titles.
    for(const el of document.querySelectorAll<HTMLElement>(".workspace-tab-header-inner-title"))if(!el.closest(".workspace-tab-header[data-type=markdown]")&&this.store.initialized)el.classList.add("cw-title-ready");
    for(const [view,button] of this.tagButtons)if(!view.containerEl.isConnected||!view.file||view.file.extension!=="md"){button.remove();this.tagButtons.delete(view);}
    for(const [container,entry] of this.breadcrumbs)if(!paths.has(container)){entry.element.remove();container.classList.remove("cw-virtual-path-active");this.breadcrumbs.delete(container);}
    for(const [element,binding] of this.titles)if(!seen.has(element)){binding.dispose();this.titles.delete(element);}
    for(const [view,method] of this.displayMethods)if(!views.has(view)){view.getDisplayText=method;this.displayMethods.delete(view);}
    for(const [el,view] of this.tabTitles)if(!tabs.has(el)){if(el.isConnected)el.textContent=view.file?.basename||view.getDisplayText();this.tabTitles.delete(el);}
  }
  private bindTitle(element:HTMLElement,view:FileView){
    const originalEditable=element.getAttribute("contenteditable"),originalRole=element.getAttribute("role"),originalTab=element.getAttribute("tabindex");
    let input:HTMLInputElement|undefined,saving=false,disposed=false;
    const apply=()=>{
      if(disposed||input||saving)return;
      const title=this.desired(view);
      if(title&&element.textContent!==title)element.textContent=title;
    };
    const rename=()=>{
      if(input||saving||!view.file||this.store.storageBlocked)return;
      const file=view.file,resource=this.store.resourceFor(file),initial=resource.title||file.basename;
      const field=element.ownerDocument.createElement("input");
      field.className="cw-title-input";field.type="text";field.value=initial;field.maxLength=240;
      field.setAttribute("aria-label",tr("Resource name","资源名称"));field.autocomplete="off";
      field.setAttribute("enterkeyhint","done");
      input=field;element.classList.add("cw-title-editing");element.replaceChildren(field);
      let ended=false;
      const finish=(commit:boolean)=>{
        if(ended)return;ended=true;
        const value=field.value.trim();input=undefined;element.classList.remove("cw-title-editing");
        if(disposed||!element.isConnected||view.file!==file){apply();return;}
        if(!commit||value===initial||!validTitle(value)){
          if(commit&&value!==initial&&!validTitle(value))new Notice(tr("Enter a valid name.","请输入有效名称。"));
          apply();return;
        }
        saving=true;element.textContent=value;
        void this.store.renameResource(resource.id,value).catch(reportWorkspaceError).finally(()=>{
          saving=false;apply();this.schedule();
        });
      };
      field.addEventListener("blur",()=>finish(true),{once:true});
      field.addEventListener("keydown",event=>{
        event.stopPropagation();
        if(event.isComposing||event.keyCode===229)return;
        if(event.key==="Enter"||event.key==="Escape"){
          event.preventDefault();
          finish(event.key==="Enter");
        }
      });
      for(const name of ["beforeinput","input","change","paste","cut","compositionstart","compositionupdate","compositionend","mousedown","pointerdown","click","focusin","focusout"]){
        field.addEventListener(name,event=>event.stopPropagation());
      }
      // Focus synchronously in the original tap handler for iOS keyboards.
      field.focus({preventScroll:true});field.setSelectionRange(initial.length,initial.length);
    };
    const down=(event:Event)=>{if(event.target===input)return;event.preventDefault();event.stopImmediatePropagation();};
    const click=(event:MouseEvent)=>{if(event.target===input)return;down(event);rename();};
    const key=(event:KeyboardEvent)=>{if(event.target===input)return;if(event.key==="Enter"||event.key===" "){down(event);rename();}};
    element.setAttribute("contenteditable","false");element.setAttribute("role","button");element.setAttribute("tabindex","0");element.classList.add("cw-logical-title");
    element.addEventListener("mousedown",down,true);
    element.addEventListener("click",click,true);element.addEventListener("keydown",key,true);
    const observer=new MutationObserver(()=>{
      if(input&&!element.contains(input)){
        // Obsidian may refresh its title while metadata changes. Keep the
        // active field and draft instead of replacing it with the file UUID.
        element.replaceChildren(input);input.focus({preventScroll:true});
      }else apply();
    });observer.observe(element,{childList:true,characterData:true,subtree:true});
    const restore=(name:string,value:string|null)=>{if(value===null)element.removeAttribute(name);else element.setAttribute(name,value);};
    const dispose=()=>{
      disposed=true;input=undefined;observer.disconnect();element.removeEventListener("mousedown",down,true);element.removeEventListener("click",click,true);element.removeEventListener("keydown",key,true);
      element.classList.remove("cw-logical-title","cw-title-editing");restore("contenteditable",originalEditable);restore("role",originalRole);restore("tabindex",originalTab);
      if(element.isConnected&&view.file)element.textContent=view.file.basename;
    };
    this.titles.set(element,{element,view,file:view.file,originalEditable,originalRole,originalTab,observer,apply,dispose});apply();
  }

  private restoreTitles(){
    for(const [el,old] of this.drawerTitles){if(el.isConnected){el.textContent=this.app.workspace.getActiveFile()?.basename??old;el.classList.remove("cw-title-ready");}}this.drawerTitles.clear();
    for(const button of this.tagButtons.values())button.remove();this.tagButtons.clear();
    document.querySelectorAll(".cw-title-ready").forEach(el=>el.classList.remove("cw-title-ready"));

    for(const [container,entry] of this.breadcrumbs){entry.element.remove();container.classList.remove("cw-virtual-path-active");}this.breadcrumbs.clear();
    for(const b of this.titles.values())b.dispose();this.titles.clear();
    for(const [view,method] of this.displayMethods)view.getDisplayText=method;this.displayMethods.clear();
    for(const [element,view] of this.tabTitles)if(element.isConnected)element.textContent=view.file?.basename||view.getDisplayText();this.tabTitles.clear();
  }
  onunload(){
    this.disposed=true;this.enabled=false;document.body.classList.remove("cw-title-initializing");this.store.enabled=false;this.observer?.disconnect();this.unsubscribe();this.restoreTitles();
    void this.restoreExplorers();
  }
}
