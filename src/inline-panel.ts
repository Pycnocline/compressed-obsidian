import { setIcon, type App } from "obsidian";
import { tr } from "./settings";

type Surface="workspace"|"editor";
const activePanels=new WeakMap<HTMLElement,InlinePanel>();
function visible(el:HTMLElement){
  const r=el.getBoundingClientRect(),win=el.ownerDocument.defaultView!;
  return r.width>80&&r.height>80&&r.right>0&&r.bottom>0&&r.left<win.innerWidth&&r.top<win.innerHeight&&getComputedStyle(el).visibility!=="hidden";
}
/** A transient page inside the existing pane. No modal/backdrop, no second
 * workspace leaf, and no replacement of the underlying editor/selection. */
export class InlinePanel {
  readonly modalEl:HTMLElement;
  readonly contentEl:HTMLElement;
  private titleEl:HTMLElement;
  private host?:HTMLElement;
  private observer?:MutationObserver;
  private previous?:HTMLElement;
  private closed=true;
  private key=(e:KeyboardEvent)=>{if(e.key==="Escape"&&!e.isComposing){e.preventDefault();e.stopPropagation();this.close();}};
  constructor(readonly app:App,private surface:Surface="workspace"){
    this.modalEl=document.createElement("section");this.modalEl.className="cw-action-page";
    const header=this.modalEl.createDiv({cls:"cw-action-header"});
    const back=header.createEl("button",{cls:"cw-action-back",attr:{"aria-label":tr("Back","返回"),type:"button"}});setIcon(back,"chevron-left");back.onclick=()=>this.close();
    this.titleEl=header.createEl("h3");
    this.contentEl=this.modalEl.createDiv({cls:"cw-action-content"});
  }
  setTitle(title:string){this.titleEl.textContent=title;}
  open(){
    if(!this.closed)return;
    const view=this.app.workspace.activeLeaf?.view;
    const hosts=[...document.querySelectorAll<HTMLElement>(".compressed-workspace-host")].filter(visible);
    const target=this.surface==="workspace"?hosts[0]:undefined;
    const fallback=view?.containerEl.querySelector<HTMLElement>(".view-content");
    const host=target||(fallback&&visible(fallback)?fallback:undefined)||hosts[0]||document.querySelector<HTMLElement>(".workspace-leaf.mod-active .view-content");
    if(!host)throw Error("No available work surface");
    this.previous=host.ownerDocument.activeElement instanceof HTMLElement?host.ownerDocument.activeElement:undefined;
    activePanels.get(host)?.close(false);
    this.host=host;this.closed=false;activePanels.set(host,this);
    host.classList.add("cw-has-action");host.append(this.modalEl);
    this.modalEl.addEventListener("keydown",this.key);
    this.observer=new MutationObserver(()=>{if(!this.modalEl.isConnected)this.close(false);});
    this.observer.observe(host,{childList:true});
    this.onOpen();
  }
  close(restore=true){
    if(this.closed)return;this.closed=true;
    this.observer?.disconnect();this.observer=undefined;
    this.modalEl.removeEventListener("keydown",this.key);this.modalEl.remove();
    if(this.host&&activePanels.get(this.host)===this){activePanels.delete(this.host);this.host.classList.remove("cw-has-action");}
    this.onClose();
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
    search.addEventListener("input",()=>{limit=80;render();});render();search.focus({preventScroll:true});
  }
}
