import { Component, FileView, Notice, type App, type Plugin, type View, type WorkspaceLeaf, type ViewState } from "obsidian";
import { WorkspaceStore } from "./workspace-store";
import { ResourceWorkspaceView, WORKSPACE_VIEW } from "./workspace-view";
import { TextPrompt, runWorkspace } from "./workspace-dialogs";
import { isManagedNote, managedAssetHash, isMetadata } from "./workspace-model";
import { tr } from "./settings";

type TitleBinding={element:HTMLElement;view:FileView;originalEditable:string|null;originalRole:string|null;originalTab:string|null;observer:MutationObserver;dispose:()=>void};
type HostView=FileView & {leaf:WorkspaceLeaf};
type HostLeaf=WorkspaceLeaf & {tabHeaderEl?:HTMLElement;updateHeader?:()=>void};
/** Swap only the file-explorer view; core file operations and other views stay
 * installed. The original explorer is restored when the replacement is disabled. */
export class WorkspaceController extends Component {
  readonly store:WorkspaceStore;
  private originals=new Map<WorkspaceLeaf,ViewState>();
  private titles=new Map<HTMLElement,TitleBinding>();
  private displayMethods=new Map<FileView,()=>string>();
  private tabTitles=new Map<HTMLElement,FileView>();
  private observer:MutationObserver|undefined;
  private unsubscribe:()=>void=()=>{};
  private queued=false;
  private replacing=false;
  private disposed=false;
  private enabled:boolean;
  constructor(private readonly plugin:Plugin,private readonly app:App,enabled:boolean){
    super();
    this.enabled=enabled;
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
    this.app.workspace.onLayoutReady(()=>{
      if(this.disposed)return;
      const root=document.querySelector(".workspace");
      if(root){
        this.observer=new MutationObserver(changes=>{
          if(changes.some(change=>[...change.addedNodes].some(node=>node instanceof HTMLElement&&(node.matches(".inline-title,.view-header-title,.workspace-tab-header-inner-title,.view-content")||node.querySelector(".inline-title,.view-header-title,.workspace-tab-header-inner-title")))))this.schedule();
        });
        this.observer.observe(root,{subtree:true,childList:true});
      }
      this.schedule();
    });
  }
  setEnabled(enabled:boolean){
    if(this.enabled===enabled)return;
    this.enabled=enabled;this.store.enabled=enabled;
    if(enabled)this.schedule();
    else{this.restoreTitles();void this.restoreExplorers();}
  }
  private readonly schedule=()=>{
    if(this.disposed||this.queued||!this.enabled)return;
    this.queued=true;
    requestAnimationFrame(()=>{this.queued=false;if(!this.disposed&&this.enabled){this.syncTitles();void this.replaceExplorers().catch(error=>console.warn("Compressed Obsidian: could not replace explorer",error));}});
  };
  private async replaceExplorers(){
    if(this.replacing||!this.enabled||!this.app.workspace.layoutReady)return;
    this.replacing=true;
    try{
      for(const leaf of this.app.workspace.getLeavesOfType("file-explorer")){
        if(!this.enabled||this.disposed)break;
        this.originals.set(leaf,leaf.getViewState());
        await leaf.setViewState({type:WORKSPACE_VIEW,state:{scope:"all",pane:"nav"}});
      }
    }finally{this.replacing=false;}
  }
  async open(){
    if(!this.enabled)return;
    await this.replaceExplorers();
    let leaf=this.app.workspace.getLeavesOfType(WORKSPACE_VIEW)[0];
    if(!leaf){
      leaf=this.app.workspace.getLeftLeaf(true)??undefined;
      if(!leaf)return;
      this.originals.set(leaf,leaf.getViewState());
      await leaf.setViewState({type:WORKSPACE_VIEW,state:{scope:"all",pane:"nav"}});
    }
    await this.app.workspace.revealLeaf(leaf);
    await leaf.loadIfDeferred();
  }
  private async restoreExplorers(){
    for(const leaf of this.app.workspace.getLeavesOfType(WORKSPACE_VIEW)){
      const original=this.originals.get(leaf);
      try{await leaf.setViewState(original&&original.type!==WORKSPACE_VIEW?original:{type:"file-explorer",state:{}});}
      catch(error){console.warn("Compressed Obsidian: restore file explorer",error);}
    }
    this.originals.clear();
  }
  private desired(view:FileView):string|undefined{
    if(!view.file||isMetadata(view.file.path))return;
    const title=this.store.titleFor(view.file);
    if(isManagedNote(view.file.path)||managedAssetHash(view.file.path)||title!==view.file.basename&&title!==view.file.name)return title;
  }
  private syncTitles(){
    const seen=new Set<HTMLElement>(),views=new Set<FileView>(),tabs=new Set<HTMLElement>();
    this.app.workspace.iterateAllLeaves(leaf=>{
      const view=leaf.view;
      if(!(view instanceof FileView))return;
      const title=this.desired(view);
      if(!title)return;
      views.add(view);
      if(!this.displayMethods.has(view)){
        const original=view.getDisplayText;
        this.displayMethods.set(view,original);
        view.getDisplayText=()=>this.desired(view)||original.call(view);
      }
      for(const element of view.containerEl.querySelectorAll<HTMLElement>(".inline-title,.view-header-title")){
        seen.add(element);
        const existing=this.titles.get(element);
        if(existing&&existing.view!==view){existing.dispose();this.titles.delete(element);}
        if(!this.titles.has(element))this.bindTitle(element,view);
        if(element.textContent!==title)element.textContent=title;
        if(element.getAttribute("contenteditable")!=="false")element.setAttribute("contenteditable","false");
      }
      const tab=(leaf as HostLeaf).tabHeaderEl?.querySelector<HTMLElement>(".workspace-tab-header-inner-title");
      if(tab){tabs.add(tab);this.tabTitles.set(tab,view);if(tab.textContent!==title)tab.textContent=title;}
    });
    for(const [element,binding] of this.titles)if(!seen.has(element)){binding.dispose();this.titles.delete(element);}
    for(const [view,method] of this.displayMethods)if(!views.has(view)){view.getDisplayText=method;this.displayMethods.delete(view);}
    for(const [el,view] of this.tabTitles)if(!tabs.has(el)){if(el.isConnected)el.textContent=view.file?.basename||view.getDisplayText();this.tabTitles.delete(el);}
  }
  private bindTitle(element:HTMLElement,view:FileView){
    const originalEditable=element.getAttribute("contenteditable"),originalRole=element.getAttribute("role"),originalTab=element.getAttribute("tabindex");
    const apply=()=>{const text=this.desired(view);if(text&&element.textContent!==text)element.textContent=text;};
    const rename=()=>{
      if(!view.file)return;const resource=this.store.resourceFor(view.file);
      new TextPrompt(this.app,tr("Resource name","资源名称"),resource.title||view.file.basename,name=>this.store.renameResource(resource.id,name),false,"editor").open();
    };
    const down=(event:Event)=>{event.preventDefault();event.stopImmediatePropagation();};
    const click=(event:MouseEvent)=>{down(event);rename();};
    const key=(event:KeyboardEvent)=>{if(event.key==="Enter"||event.key===" "){down(event);rename();}};
    element.setAttribute("contenteditable","false");element.setAttribute("role","button");element.setAttribute("tabindex","0");element.classList.add("cw-logical-title");
    element.addEventListener("mousedown",down,true);
    element.addEventListener("click",click,true);element.addEventListener("keydown",key,true);
    const observer=new MutationObserver(apply);observer.observe(element,{childList:true,characterData:true,subtree:true});
    const restore=(name:string,value:string|null)=>{if(value===null)element.removeAttribute(name);else element.setAttribute(name,value);};
    const dispose=()=>{
      observer.disconnect();element.removeEventListener("mousedown",down,true);element.removeEventListener("click",click,true);element.removeEventListener("keydown",key,true);
      element.classList.remove("cw-logical-title");restore("contenteditable",originalEditable);restore("role",originalRole);restore("tabindex",originalTab);
      if(element.isConnected&&view.file)element.textContent=view.file.basename;
    };
    this.titles.set(element,{element,view,originalEditable,originalRole,originalTab,observer,dispose});apply();
  }
  private restoreTitles(){
    for(const b of this.titles.values())b.dispose();this.titles.clear();
    for(const [view,method] of this.displayMethods)view.getDisplayText=method;this.displayMethods.clear();
    for(const [element,view] of this.tabTitles)if(element.isConnected)element.textContent=view.file?.basename||view.getDisplayText();this.tabTitles.clear();
  }
  onunload(){
    this.disposed=true;this.enabled=false;this.store.enabled=false;this.observer?.disconnect();this.unsubscribe();this.restoreTitles();
    void this.restoreExplorers();
  }
}
