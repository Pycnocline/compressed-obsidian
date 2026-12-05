import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {Component,ItemView,TFile,MarkdownView,setIcon,type Plugin,type App,type WorkspaceLeaf,type ViewState} from "obsidian";
import {WorkspaceStore,ROOT_SCOPE,rememberResourceOpen} from "./workspace-store";
import {virtualCollectionPath,isMetadata,isManagedNote,managedAssetHash,type Resource} from "./workspace-model";
import {openDocumentResource} from "./document-view";
import {tr} from "./settings";
import {searchTerms,searchDocument,searchBody,isStorageIdentifier,type SearchMode} from "./workspace-search-model";

export const SEARCH_VIEW="compressed-search";
const normalizePath=(key:string)=>{try{return decodeURIComponent(key).toLowerCase();}catch{return key.toLowerCase();}};
type Hit={resource:Resource;score:number;snippet:string;folder:string};
class SearchView extends ItemView{
  private query="";private mode:SearchMode="all";private input?:HTMLInputElement;private modes?:HTMLElement;private result?:HTMLElement;private status?:HTMLElement;
  private generation=0;private timer?:ReturnType<typeof scheduleTimeout>;private unsubscribe?:()=>void;private composing=false;private closed=false;
  private cache=new Map<string,{stamp:number;size:number;body:string}>();private cacheSize=0;
  constructor(leaf:WorkspaceLeaf,private store:WorkspaceStore){super(leaf);}
  getViewType(){return SEARCH_VIEW;}getDisplayText(){return tr("Search","搜索");}getIcon(){return "search";}
  getState(){return {...super.getState(),query:this.query,mode:this.mode};}
  async setState(state:Record<string,unknown>,result:import("obsidian").ViewStateResult){
    await super.setState(state,result);this.query=typeof state.query==="string"?state.query:"";
    this.mode=state.mode==="title"||state.mode==="content"?state.mode:"all";if(this.input)this.input.value=this.query;this.updateModes();this.schedule();
  }
  setQuery(query?:string,mode?:SearchMode){if(mode){this.mode=mode;this.updateModes();}if(query!==undefined){this.query=query;if(this.input)this.input.value=query;}this.schedule();this.input?.focus();}
  private updateModes(){for(const button of this.modes?.querySelectorAll<HTMLButtonElement>("button")??[])button.setAttribute("aria-pressed",String(button.dataset.mode===this.mode));}
  getQuery(){return this.query;}
  async onOpen(){
    this.closed=false;this.contentEl.empty();this.contentEl.addClass("cw-global-search");
    const controls=this.contentEl.createDiv({cls:"cw-global-search-controls"});
    const row=controls.createDiv({cls:"cw-global-search-input"});setIcon(row.createSpan(),"search");
    this.input=row.createEl("input",{type:"text",value:this.query,placeholder:tr("Search titles, tags, and note text","搜索标题、标签与正文"),attr:{"aria-label":tr("Search all resources","搜索全部资源")}});
    const clear=row.createEl("button",{cls:"clickable-icon",attr:{type:"button","aria-label":tr("Clear search","清除搜索")}});setIcon(clear,"x");clear.onclick=()=>this.setQuery("");
    this.input.addEventListener("compositionstart",()=>{this.composing=true;cancelTimeout(this.timer);this.generation++;});
    const commit=()=>{if(this.input&&this.query!==this.input.value){this.query=this.input.value;this.schedule();}};
    this.input.addEventListener("compositionend",()=>{this.composing=false;commit();});
    this.input.addEventListener("input",e=>{if(!this.composing&&!(e as InputEvent).isComposing)commit();});
    this.input.addEventListener("keydown",e=>{e.stopPropagation();if(e.key==="Enter"&&!this.composing&&!e.isComposing){e.preventDefault();commit();this.schedule();}});this.input.addEventListener("keyup",e=>e.stopPropagation());
    this.modes=controls.createDiv({cls:"cw-search-modes",attr:{role:"group","aria-label":tr("Search scope","搜索范围")}});
    for(const [value,label] of [["all",tr("All fields","全部")],["title",tr("Title","标题")],["content",tr("Full text","全文")]] as const){
      const button=this.modes.createEl("button",{text:label,attr:{type:"button","data-mode":value,"aria-pressed":String(value===this.mode)}});
      button.onclick=()=>{this.mode=value;this.updateModes();this.schedule();};
    }
    controls.createDiv({cls:"setting-item-description",text:tr('Use title:, content:, tag:, folder:, quotes, or -term.','支持 title:、content:、tag:、folder:、引号短语与 -排除词。')});
    this.status=controls.createDiv({cls:"cw-global-search-status",attr:{role:"status","aria-live":"polite"}});
    this.result=this.contentEl.createDiv({cls:"cw-global-search-results"});
    this.unsubscribe=this.store.subscribe(()=>{if(!this.composing)this.schedule();});
    const invalidate=(f:unknown,old?:string)=>{if(f instanceof TFile){this.drop(f.path);if(old)this.drop(old);if(!this.composing)this.schedule();}};
    this.registerEvent(this.app.vault.on("modify",invalidate));this.registerEvent(this.app.vault.on("rename",invalidate));this.registerEvent(this.app.vault.on("delete",invalidate));
    this.schedule();
  }
  private drop(path:string){const item=this.cache.get(path);if(item){this.cacheSize-=item.body.length;this.cache.delete(path);}}
  private async body(file:TFile){
    const previous=this.cache.get(file.path),stamp=file.stat.mtime,size=file.stat.size;
    const view=this.app.workspace.getLeavesOfType("markdown").map(l=>l.view).find((v):v is MarkdownView=>v instanceof MarkdownView&&v.file===file&&v.getMode()==="source");
    if(!view&&previous&&previous.stamp===stamp&&previous.size===size){this.cache.delete(file.path);this.cache.set(file.path,previous);return previous.body;}
    this.drop(file.path);
    const source=view?.editor.getValue()??await this.app.vault.cachedRead(file);
    const body=source;
    if(!view&&body.length<=2*1024*1024&&stamp===file.stat.mtime&&size===file.stat.size){
      this.cache.set(file.path,{stamp,size,body});this.cacheSize+=body.length;
      while(this.cacheSize>8*1024*1024){const first=this.cache.keys().next().value;if(first===undefined)break;this.drop(first);}
    }
    return body;
  }
  private schedule(){cancelTimeout(this.timer);const seq=++this.generation;if(!this.closed)this.timer=scheduleTimeout(()=>void this.run(seq).catch(()=>{if(seq===this.generation&&this.status)this.status.textContent=tr("Search failed; retry.","搜索失败，请重试。");}),130);}
  private async run(seq:number){
    const alive=()=>!this.closed&&seq===this.generation&&!!this.result&&!!this.status;
    await this.store.ready;if(!alive())return;
    const terms=searchTerms(this.query,this.mode);
    if(!terms.length){this.result!.empty();this.status!.textContent=tr("Enter a search query","输入搜索内容");return;}
    const candidates=this.store.all.filter(r=>!r.hidden&&!r.archived&&!r.deleted&&!isMetadata(r.path));
    const needsContent=terms.some(t=>t.field==="all"||t.field==="content"),collections=this.store.listCollections();
    const storage=new Map<string,string>();
    for(const resource of this.store.all){
      if(!isManagedNote(resource.path)&&!managedAssetHash(resource.path))continue;
      const title=this.store.displayTitle(resource),name=resource.path.split("/").pop()??"";
      for(const key of [resource.path,name,name.replace(/\.[^.]+$/,"")])storage.set(normalizePath(key),title);
    }
    const resolve=(key:string)=>storage.get(normalizePath(key));
    const hits:Hit[]=[];let failed=0,done=0;
    this.status!.textContent=tr("Searching…","正在搜索…");
    for(let start=0;start<candidates.length;start+=8){
      if(!alive())return;
      const rows=await Promise.all(candidates.slice(start,start+8).map(async resource=>{
        const file=this.store.fileFor(resource.id);if(!file)return null;
        let content="";
        if(needsContent&&file.extension==="md"){try{content=searchBody(await this.body(file),resolve);}catch{failed++;}}
        const aliases=[...(resource.names??[]),...(Array.isArray(resource.properties.aliases)?resource.properties.aliases.filter((x):x is string=>typeof x==="string"):typeof resource.properties.aliases==="string"?[resource.properties.aliases]:[])];
        const folder=virtualCollectionPath(resource,collections,undefined,this.store.references(resource.id)).map(p=>isStorageIdentifier(p)?resolve(p)||"":p).filter(Boolean).join(" / ");
        const match=searchDocument({title:this.store.displayTitle(resource),aliases:aliases.filter(a=>!isStorageIdentifier(a)),tags:resource.tags,folder,content},terms);
        return match?{resource,folder,...match}:null;
      }));
      if(!alive())return;for(const hit of rows)if(hit)hits.push(hit);
      done+=rows.length;this.status!.textContent=tr("Searching ","正在搜索 ")+done+" / "+candidates.length;
      if(start%32===0)await new Promise(r=>scheduleTimeout(r,0));
    }
    if(!alive())return;
    hits.sort((a,b)=>b.score-a.score||b.resource.modified-a.resource.modified||this.store.displayTitle(a.resource).localeCompare(this.store.displayTitle(b.resource)));
    this.result!.empty();
    this.status!.textContent=hits.length+tr(" results"," 条结果")+(failed?" · "+failed+tr(" unreadable notes"," 篇笔记读取失败"):"");
    const root=this.result!;let rendered=0;
    const more=root.createEl("button",{cls:"cw-search-more",text:tr("Show more","显示更多")});
    const append=()=>{
      more.remove();
      for(const hit of hits.slice(rendered,rendered+100)){
        const button=root.createEl("button",{cls:"cw-search-hit",attr:{type:"button","data-resource-id":hit.resource.id}});
        const title=button.createDiv({cls:"cw-search-hit-title"});setIcon(title.createSpan(),"file-text");title.createSpan({text:this.store.displayTitle(hit.resource)});
        if(hit.folder)button.createDiv({cls:"cw-search-hit-folder",text:hit.folder});
        if(hit.snippet)button.createDiv({cls:"cw-search-hit-snippet",text:hit.snippet});
        if(hit.resource.tags.length)button.createDiv({cls:"cw-search-hit-tags",text:hit.resource.tags.join(" ")});
        button.onclick=()=>{const f=this.store.fileFor(hit.resource.id);if(!f)return;const leaf=this.app.workspace.getLeaf(false);this.store.setScope(ROOT_SCOPE);rememberResourceOpen(leaf,f,ROOT_SCOPE);void openDocumentResource(this.app,f,leaf).then(()=>this.app.workspace.setActiveLeaf(leaf,{focus:false}));};
      }
      rendered+=100;if(rendered<hits.length)root.append(more);
    };more.onclick=append;append();
  }
  async onClose(){this.closed=true;this.generation++;cancelTimeout(this.timer);this.unsubscribe?.();this.cache.clear();this.cacheSize=0;this.contentEl.empty();}
}

type NativeSearch={openGlobalSearch?:(query?:string)=>unknown;getGlobalSearchQuery?:()=>string};
type NativeSwitcher={onOpen?:()=>void;activeModal?:object|null;QuickSwitcherModal?:{prototype:{open?:()=>unknown}}};
type SearchHost={commands?:{commands?:Record<string,{callback?:()=>unknown}>};internalPlugins?:{plugins?:Record<string,{instance?:unknown}>}};
export class WorkspaceSearch extends Component{
  private enabled:boolean;private disposed=false;private autoPending=true;private pending?:Promise<WorkspaceLeaf|undefined>;private undo:(()=>void)[]=[];private patched=new WeakMap<object,Map<string,unknown>>();private old=new Map<WorkspaceLeaf,ViewState>();private owned=new Set<WorkspaceLeaf>();
  constructor(private plugin:Plugin,private store:WorkspaceStore,enabled:boolean){
    super();this.enabled=enabled;plugin.registerView(SEARCH_VIEW,leaf=>new SearchView(leaf,store));
    plugin.addCommand({id:"search-resources",name:tr("Search all resources","搜索全部资源"),checkCallback:checking=>{if(!this.enabled)return false;if(!checking)void this.open(undefined,"all");return true;}});
    plugin.addCommand({id:"search-content",name:tr("Search note full text","全文搜索"),checkCallback:checking=>{if(!this.enabled)return false;if(!checking)void this.open(undefined,"content");return true;}});
    store.openSearch=(query,mode)=>{void this.open(query,mode);};
  }
  onload(){this.registerEvent(this.plugin.app.workspace.on("layout-change",()=>this.schedule()));this.plugin.app.workspace.onLayoutReady(()=>this.schedule());}
  setEnabled(enabled:boolean){if(this.enabled===enabled)return;this.enabled=enabled;if(enabled){this.autoPending=true;this.schedule();}else{this.autoPending=false;void this.restore();}}
  private patch<T extends object,K extends keyof T>(target:T|undefined,key:K,make:(original:NonNullable<T[K]>)=>T[K]){
    const current=target?.[key];if(!target||typeof current!=="function")return;
    const keys=this.patched.get(target)??new Map<string,unknown>();this.patched.set(target,keys);
    if(keys.get(String(key))===current)return;
    const own=Object.prototype.hasOwnProperty.call(target,key),replacement=make(current);
    target[key]=replacement;keys.set(String(key),replacement);
    this.undo.push(()=>{if(target[key]===replacement){if(own)target[key]=current;else delete target[key];}});
  }
  private hook(){
    const app=this.plugin.app as App&SearchHost,commands=app.commands?.commands,plugins=app.internalPlugins?.plugins;
    const native=plugins?.["global-search"]?.instance as NativeSearch|undefined;
    const switcher=plugins?.switcher?.instance as NativeSwitcher|undefined;
    this.patch(commands?.["global-search:open"],"callback",()=>()=>void this.open(undefined,"all"));
    this.patch(native,"openGlobalSearch",()=>query=>this.open(query,"all"));
    this.patch(native,"getGlobalSearchQuery",original=>()=>{const v=app.workspace.getLeavesOfType(SEARCH_VIEW)[0]?.view;return v instanceof SearchView?v.getQuery():original.call(native);});
    this.patch(commands?.["switcher:open"],"callback",()=>()=>void this.open(undefined,"all"));
    this.patch(switcher,"onOpen",()=>()=>void this.open(undefined,"all"));
    // The native ribbon stores a bound onOpen at registration time. Patch
    // only its specific modal prototype (not the common Modal base).
    const openSearch=()=>void this.open(undefined,"all");
    this.patch(switcher?.QuickSwitcherModal?.prototype,"open",()=>function(this:object){
      if(switcher?.activeModal===this)switcher.activeModal=null;
      openSearch();
    });
  }
  private schedule(){
    if(this.disposed||!this.enabled||!this.plugin.app.workspace.layoutReady)return;
    this.hook();
    // Hot reload unregisters our custom leaf before native restore can
    // finish. Recreate a single search tab at startup when core search is
    // enabled, without revealing it or repeatedly reopening closed tabs.
    const app=this.plugin.app as App&SearchHost;
    const create=this.autoPending&&!!app.internalPlugins?.plugins?.["global-search"]?.instance;
    if(this.autoPending)this.autoPending=false;
    if(create||app.workspace.getLeavesOfType("search").length)void this.ensure(create).catch(console.warn);
  }
  private ensure(create:boolean){
    if(this.pending)return this.pending;
    const app=this.plugin.app,run=async()=>{
      if(this.disposed||!this.enabled)return;
      let current=app.workspace.getLeavesOfType(SEARCH_VIEW)[0];
      for(const leaf of app.workspace.getLeavesOfType("search")){
        if(current&&current!==leaf){this.old.set(leaf,leaf.getViewState());await leaf.setViewState({type:SEARCH_VIEW,state:{query:""},active:false});continue;}
        const previous=leaf.getViewState();this.old.set(leaf,previous);
        await leaf.setViewState({type:SEARCH_VIEW,state:{query:typeof previous.state?.query==="string"?previous.state.query:""},active:false});current=leaf;
      }
      if(!current&&create){current=app.workspace.getLeftLeaf(false)??undefined;if(current){this.owned.add(current);await current.setViewState({type:SEARCH_VIEW,active:false});}}
      return current;
    };
    const work=Promise.resolve().then(run);this.pending=work;void work.finally(()=>{if(this.pending===work)this.pending=undefined;}).catch(()=>{});return work;
  }
  async open(query?:string,mode?:SearchMode){
    if(!this.enabled||this.disposed)return;
    let leaf=await this.ensure(true);if(!leaf)leaf=await this.ensure(true);if(!leaf||!this.enabled)return;
    await this.plugin.app.workspace.revealLeaf(leaf);await leaf.loadIfDeferred();if(leaf.view instanceof SearchView)leaf.view.setQuery(query,mode);
  }
  private async restore(){
    for(const f of this.undo.splice(0).reverse())f();this.patched=new WeakMap();
    for(const leaf of this.plugin.app.workspace.getLeavesOfType(SEARCH_VIEW)){
      if(this.owned.delete(leaf)){leaf.detach();continue;}
      await leaf.setViewState(this.old.get(leaf)??{type:"search",state:{query:""},active:false}).catch(()=>{});
    }
    this.old.clear();if(this.enabled&&!this.disposed){this.autoPending=true;this.schedule();}
  }
  onunload(){this.disposed=true;this.enabled=false;this.store.openSearch=undefined;void this.restore();}
}
