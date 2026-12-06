import { ItemView, Modal, Notice, setIcon, type WorkspaceMobileDrawer, type App, type Plugin, type WorkspaceLeaf } from "obsidian";
import { tr } from "./settings";
import { installSwipeBack } from "./swipe-back";

type Surface="workspace"|"editor";
const ACTION_VIEW="compressed-action-drawer";
const WORKSPACE_VIEW="compressed-workspace";
const activePanels=new WeakMap<App,InlinePanel>();

/** Mobile operations are real host leaves inside Obsidian's own drawer.
 * In particular, never position an editor action over the phone's root
 * editor, whose coordinate origin can be above the native view header. */
class ActionDrawerView extends ItemView {
  release?:()=>void;
  constructor(leaf:WorkspaceLeaf){super(leaf);}
  getViewType(){return ACTION_VIEW;}
  getDisplayText(){return tr("Resource actions","资源操作");}
  getIcon(){return "sliders-horizontal";}
  async onOpen(){this.contentEl.addClass("cw-action-drawer-host");}
  async onClose(){const release=this.release;this.release=undefined;release?.();this.contentEl.empty();}
}
export function registerInlinePanels(plugin:Plugin){
  const app=plugin.app;
  plugin.registerView(ACTION_VIEW,leaf=>new ActionDrawerView(leaf));
  app.workspace.onLayoutReady(()=>{
    // A process can have been terminated with a transient drawer open.
    for(const leaf of app.workspace.getLeavesOfType(ACTION_VIEW)){
      if(!activePanels.has(app))leaf.detach();
    }
  });
  plugin.register(()=>{
    activePanels.get(app)?.close(false);
    for(const leaf of app.workspace.getLeavesOfType(ACTION_VIEW))leaf.detach();
  });
}
function isMobileDrawer(value:unknown):value is WorkspaceMobileDrawer {
  const drawer=value as {containerEl?:HTMLElement;collapsed?:boolean;collapse?:()=>void;expand?:()=>void}|undefined;
  // The host does not export the drawer constructor even when its type is
  // declared by obsidian.d.ts. Identify the native drawer by its own element
  // and public collapse/expand contract instead.
  return !!drawer?.containerEl?.classList.contains("workspace-drawer")&&typeof drawer.collapsed==="boolean"&&typeof drawer.collapse==="function"&&typeof drawer.expand==="function";
}
function visible(el:HTMLElement){
  const r=el.getBoundingClientRect(),win=el.ownerDocument.defaultView!;
  return r.width>80&&r.height>80&&r.right>0&&r.bottom>0&&r.left<win.innerWidth&&r.top<win.innerHeight&&win.getComputedStyle(el).visibility!=="hidden";
}
export class InlinePanel {
  readonly modalEl:HTMLElement;
  readonly contentEl:HTMLElement;
  private titleEl:HTMLElement;
  private headerEl:HTMLElement;
  private host?:HTMLElement;
  private observer?:MutationObserver;
  private actionObserver?:MutationObserver;
  private previous?:HTMLElement;
  private ownedLeaf?:WorkspaceLeaf;
  private desktopModal?:Modal;
  private drawer?:WorkspaceMobileDrawer;
  private drawerEl?:HTMLElement;
  private wasCollapsed=false;
  private restoreTab?:WorkspaceLeaf;
  private restoreLeft?:WorkspaceMobileDrawer;
  private swipeCleanup?:()=>void;
  private closed=true;
  private mounted=false;
  private key=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.isComposing){e.preventDefault();e.stopPropagation();this.back();}};
  constructor(readonly app:App,private surface:Surface="workspace"){
    this.modalEl=activeDocument.createElement("section");this.modalEl.className="cw-action-page";
    const header=this.headerEl=this.modalEl.createDiv({cls:"cw-action-header"});
    const back=header.createEl("button",{cls:"cw-action-back",attr:{"aria-label":tr("Back","返回"),type:"button"}});setIcon(back,"chevron-left");back.onclick=()=>this.back();
    this.titleEl=header.createEl("h3");
    this.contentEl=this.modalEl.createDiv({cls:"cw-action-content"});
  }
  setTitle(title:string){this.titleEl.textContent=title;this.desktopModal?.setTitle(title);}
  open(){
    if(!this.closed)return;
    activePanels.get(this.app)?.close(false);
    this.closed=false;this.modalEl.classList.remove("cw-action-returning");activePanels.set(this.app,this);
    const active=this.modalEl.ownerDocument.activeElement;
    this.previous=active?.instanceOf(HTMLElement)?active:undefined;
    void this.openSurface().catch(error=>{
      console.warn("Compressed Obsidian: cannot open action page",error);
      this.close(false);new Notice(tr("Could not open the action page.","无法打开操作页。"));
    });
  }
  private async openSurface(){
    const workspace=this.app.workspace;
    const right=workspace.rightSplit;
    if(!isMobileDrawer(right)){
      // Use the host's own focus trap, escape and backdrop handling on
      // desktop. Keep the same action page content and editor selection.
      const openPanel=(modal:Modal)=>{modal.modalEl.addClass("cw-desktop-action-modal");this.modalEl.classList.add("cw-desktop-panel");this.headerEl.hidden=true;modal.setTitle(this.titleEl.textContent||tr("Resource actions","资源操作"));this.mount(modal.contentEl);};
      const closePanel=()=>{this.desktopModal=undefined;this.close();};
      const modal=new class extends Modal {
        onOpen(){
          openPanel(this);
        }
        onClose(){closePanel();this.contentEl.empty();}
      }(this.app);
      this.desktopModal=modal;modal.shouldRestoreSelection=false;modal.open();return;
    }
    if(this.surface==="editor"&&isMobileDrawer(right)){
      this.drawer=right;this.wasCollapsed=right.collapsed;
      const left=workspace.leftSplit;
      if(isMobileDrawer(left)&&!left.collapsed)this.restoreLeft=left;
      workspace.iterateAllLeaves(leaf=>{
        if(leaf.parent===right&&leaf.view.containerEl.closest(".workspace-drawer-active-tab-content")&&visible(leaf.view.containerEl))this.restoreTab=leaf;
      });
      const leaf=workspace.getRightLeaf(false);
      if(!leaf||!isMobileDrawer(leaf.parent))throw Error("Native drawer unavailable");
      this.ownedLeaf=leaf;
      await leaf.setViewState({type:ACTION_VIEW,active:false});
      if(this.closed){leaf.detach();return;}
      await workspace.revealLeaf(leaf);await leaf.loadIfDeferred();
      if(this.closed){leaf.detach();return;}
      const view=leaf.view;if(!(view instanceof ActionDrawerView))throw Error("Action drawer view unavailable");
      view.release=()=>{this.ownedLeaf=undefined;this.close(false);};
      const host=view.containerEl.querySelector<HTMLElement>(".cw-action-drawer-host");
      if(!host)throw Error("Action drawer host unavailable");
      this.mount(host);return;
    }
    const view=workspace.getActiveViewOfType(ItemView);
    const doc=this.modalEl.ownerDocument;
    const hosts=[...doc.querySelectorAll<HTMLElement>(".compressed-workspace-host")].filter(visible);
    let host=this.surface==="workspace"?hosts[0]:undefined;
    if(!host&&this.surface==="workspace"){
      const leaf=workspace.getLeavesOfType(WORKSPACE_VIEW)[0];
      if(leaf){await workspace.revealLeaf(leaf);await leaf.loadIfDeferred();if(this.closed)return;host=leaf.view.containerEl.querySelector<HTMLElement>(".compressed-workspace-host")||undefined;}
    }
    const fallback=view?.containerEl.querySelector<HTMLElement>(".view-content");
    host=host||(fallback&&visible(fallback)?fallback:undefined)||hosts[0]||doc.querySelector<HTMLElement>(".workspace-leaf.mod-active .view-content")||undefined;
    if(!host)throw Error("No available work surface");
    this.mount(host);
  }
  private mount(host:HTMLElement){
    if(this.closed)return;
    this.host=host;this.mounted=true;
    this.drawerEl=host.closest<HTMLElement>(".workspace-drawer")||undefined;
    // Preserve the original view and its scroll/selection beneath the page.
    if(!this.desktopModal)host.classList.add("cw-has-action");host.append(this.modalEl);
    this.modalEl.classList.toggle("cw-in-drawer",!!this.drawerEl);
    if(!this.desktopModal)this.modalEl.addEventListener("keydown",this.key);
    if(this.drawerEl)this.swipeCleanup=installSwipeBack(this.modalEl,()=>!this.closed,()=>this.back());
    this.observer=new MutationObserver(()=>{
      if(!this.modalEl.isConnected||!host.isConnected||this.drawer?.collapsed||this.drawerEl?.style.display==="none")this.close(false);
    });
    // Watch native dismissal and tab changes, not just removal of our page.
    this.observer.observe(host,{childList:true});
    if(this.drawerEl)this.observer.observe(this.drawerEl,{childList:true,subtree:true,attributes:true,attributeFilter:["style","class"]});
    this.onOpen();
    this.normalizeActionButtons();
    this.actionObserver=new MutationObserver(()=>this.normalizeActionButtons());
    this.actionObserver.observe(this.contentEl,{subtree:true,childList:true});
  }
  /** An unlabeled row containing only action buttons is a native modal
   * button group, not a settings form control. This also covers dynamically
   * rebuilt pages such as project editors, confirmation and export. */
  private normalizeActionButtons(){
    for(const row of this.contentEl.querySelectorAll<HTMLElement>(".setting-item")){
      const info=row.querySelector<HTMLElement>(":scope > .setting-item-info"),control=row.querySelector<HTMLElement>(":scope > .setting-item-control");
      if(!control)continue;
      const group=!info?.textContent?.trim()&&control.children.length>0&&Array.from(control.children).every(e=>e.instanceOf(HTMLButtonElement)&&!e.classList.contains("clickable-icon"));
      row.classList.toggle("cw-action-buttons",!!group);
      control.classList.toggle("modal-button-container",!!group);
      if(group)for(const button of control.querySelectorAll("button"))button.classList.toggle("mod-cancel",button.textContent?.trim()===tr("Cancel","取消"));
    }
  }
  private back(){
    if(this.closed||this.modalEl.classList.contains("cw-action-returning"))return;
    const win=this.modalEl.ownerDocument.defaultView;
    if(!this.drawerEl||this.desktopModal||win?.matchMedia("(prefers-reduced-motion: reduce)").matches){this.close();return;}
    // Animate the actual outgoing page to the right, not the incoming
    // previous page from the right. Keep the surface mounted until settled.
    this.swipeCleanup?.();this.swipeCleanup=undefined;
    const animation=this.modalEl.animate([{opacity:1,transform:"translateX(0)"},{opacity:0,transform:"translateX(64px)"}],{duration:170,easing:"ease-out"});
    this.modalEl.classList.add("cw-action-returning");
    void animation.finished.catch(()=>{}).then(()=>this.close());
  }
  close(restore=true){
    if(this.closed)return;this.closed=true;
    if(activePanels.get(this.app)===this)activePanels.delete(this.app);
    this.observer?.disconnect();this.observer=undefined;this.actionObserver?.disconnect();this.actionObserver=undefined;this.swipeCleanup?.();this.swipeCleanup=undefined;
    this.modalEl.removeEventListener("keydown",this.key);this.modalEl.remove();
    this.host?.classList.remove("cw-has-action");
    const modal=this.desktopModal;this.desktopModal=undefined;modal?.close();
    if(this.mounted){this.mounted=false;this.onClose();}
    const leaf=this.ownedLeaf,drawer=this.drawer,left=this.restoreLeft;
    this.ownedLeaf=undefined;this.drawer=undefined;this.restoreLeft=undefined;
    if(leaf){
      const view=leaf.view;if(view instanceof ActionDrawerView)view.release=undefined;
      // Do not collapse an unrelated tab if the user already switched away.
      const ownTab=!!this.host?.closest(".workspace-drawer-active-tab-content");
      if(drawer&&!drawer.collapsed&&ownTab&&this.wasCollapsed)drawer.collapse();
      leaf.detach();
      if(restore&&drawer&&!drawer.collapsed&&!this.wasCollapsed&&this.restoreTab?.parent===drawer)void this.app.workspace.revealLeaf(this.restoreTab);
      else if(restore&&ownTab&&left?.collapsed)left.expand();
    }
    if(restore&&this.previous?.isConnected&&this.previous!==this.modalEl.ownerDocument.body)this.previous.focus({preventScroll:true});
  }
  onOpen(){}
  onClose(){this.contentEl.empty();}
}
export class InlinePicker<T> extends InlinePanel {
  private placeholder="";
  constructor(app:App,surface:Surface="workspace"){super(app,surface);}
  setPlaceholder(value:string){this.placeholder=value;this.setTitle(value);}
  getItems():T[]{return [];}
  getItemText(_item:T):string{return "";}
  onChooseItem(_item:T):void{}
  onOpen(){
    const search=this.contentEl.createEl("input",{cls:"cw-picker-search",attr:{type:"search",placeholder:this.placeholder,"aria-label":this.placeholder}});
    const list=this.contentEl.createDiv({cls:"cw-picker-results"});let limit=80;
    const render=()=>{
      list.empty();const terms=search.value.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
      const entries=this.getItems().filter(item=>{const text=this.getItemText(item).toLocaleLowerCase();return terms.every(t=>text.includes(t));});
      for(const item of entries.slice(0,limit)){
        const button=list.createEl("button",{cls:"cw-picker-item",text:this.getItemText(item),attr:{type:"button"}});
        button.onclick=()=>{this.close();this.onChooseItem(item);};
      }
      if(entries.length>limit){const more=list.createEl("button",{cls:"cw-picker-more",text:tr("Show more","显示更多")});more.onclick=()=>{limit+=80;render();};}
      if(!entries.length)list.createEl("p",{cls:"cw-empty-text",text:tr("No matching resources","暂无匹配资源")});
    };
    search.addEventListener("input",()=>{limit=80;render();});render();
    if(!this.modalEl.classList.contains("cw-in-drawer"))search.focus({preventScroll:true});
  }
}
