import {observeDocuments} from "./workspace-documents";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {App,ButtonComponent,Component,DropdownComponent,ItemView,MarkdownView,Notice,Plugin,SearchComponent,TFile,TextAreaComponent,WorkspaceLeaf,setIcon} from "obsidian";
import {diffLines} from "diff";
import {AgentTransport} from "./agent-transport";
import {AgentVault} from "./agent-vault";
import {AGENT_MAX_FILES,type AgentSettings,type AgentState,type AgentProvider,type AgentSummary,type AgentNoteRef,type AgentChange} from "./agent-config";
import {workspaceStore,collectionId} from "./workspace-store";
import {tr} from "./settings";

export const AGENT_VIEW="compressed-agent-workspace";
const label=(status:string)=>({
  starting:tr("Connecting","正在连接"),ready:tr("Ready","就绪"),running:tr("Working","正在执行"),
  stopping:tr("Stopping","正在停止"),error:tr("Error","错误"),pending:tr("Pending","等待"),in_progress:tr("Running","执行中"),
  completed:tr("Completed","完成"),failed:tr("Failed","失败")
}[status]??status);
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error);
function action(parent:HTMLElement,name:string,icon:string,run:()=>void,cls="cw-agent-action"){
  const component=new ButtonComponent(parent).setTooltip(name);
  const button=component.buttonEl;
  button.addClass("cw-agent-action");button.setAttribute("aria-label",name);button.type="button";
  if(cls.includes("mod-cta"))component.setCta();
  if(icon)setIcon(button.createSpan({cls:"cw-agent-button-icon"}),icon);
  button.createSpan({text:name});component.onClick(run);return button;
}
type Selection={ref:AgentNoteRef;text:string};
export class AgentWorkspace extends Component{
  transport:AgentTransport;
  readonly vault:AgentVault;
  private readonly listeners=new Set<()=>void>();
  private timer?:ReturnType<typeof scheduleTimeout>;private disposed=false;private polling=false;private generation=0;private nextList=0;
  providers:AgentProvider[]=[];sessions:AgentSummary[]=[];selected="";state?:AgentState;
  attached=new Map<string,AgentNoteRef>();selection?:Selection;current?:AgentNoteRef;selectionAttached?:Selection;
  busy=false;error="";draft="";provider="";
  private configKey:string;
  contextMode:"auto"|"current"|"project"|"manual"="auto";
  private opening?:Promise<WorkspaceLeaf|undefined>;
  constructor(plugin:Plugin,readonly app:App,private config:()=>AgentSettings,vault:AgentVault,private readonly syncUrl:()=>string,private enabled:boolean){
    super();this.vault=vault;this.transport=this.makeTransport();this.configKey=JSON.stringify(config());
    plugin.registerView(AGENT_VIEW,leaf=>new AgentWorkspaceView(leaf,this));
  }
  private makeTransport(){return new AgentTransport(this.app,async ref=>{const f=(await this.vault.snapshot([ref]))[0];if(!f)throw Error("Note is unavailable");return f;},this.syncUrl);}
  setEnabled(enabled:boolean){
    if(this.disposed||enabled===this.enabled)return;
    this.enabled=enabled;
    if(!enabled){
      this.disconnect();this.transport.dispose();this.transport=this.makeTransport();
      this.current=undefined;this.selection=undefined;
      this.app.workspace.detachLeavesOfType(AGENT_VIEW);
      this.app.workspace.requestSaveLayout();
    }else{
      const file=this.app.workspace.getActiveFile();if(file)this.track(file);
      this.app.workspace.onLayoutReady(()=>{if(this.enabled&&!this.disposed)void this.ensurePanel().catch(error=>new Notice(errorText(error)));});
    }
  }
  onload(){
    this.registerEvent(this.app.workspace.on("file-open",file=>{if(file)this.track(file);else if(!this.app.workspace.getActiveFile()){this.current=undefined;this.selection=undefined;this.emit();}}));
    this.registerEvent(this.app.workspace.on("active-leaf-change",leaf=>{if(leaf?.view instanceof MarkdownView&&leaf.view.file)this.track(leaf.view.file);}));
    observeDocuments(this,this.app,doc=>{doc.addEventListener("selectionchange",this.trackSelection);return ()=>doc.removeEventListener("selectionchange",this.trackSelection);});
    const store=workspaceStore(this.app);if(store)this.register(store.subscribe(()=>{if(this.listeners.size)this.emit();}));
    this.app.workspace.onLayoutReady(()=>{
      if(this.disposed)return;
      if(!this.enabled){this.app.workspace.detachLeavesOfType(AGENT_VIEW);return;}
      const file=this.app.workspace.getActiveFile();if(file)this.track(file);
      // Let the existing left-workspace initialization finish first. Restore
      // an existing tab without forcing a previously collapsed sidebar open.
      window.requestAnimationFrame(()=>{
        if(this.disposed||!this.enabled)return;
        void this.ensurePanel().catch(error=>console.warn("Compressed Obsidian: could not initialize agent sidebar",error));
      });
    });
  }
  onunload(){
    this.disposed=true;this.generation++;cancelTimeout(this.timer);this.transport.dispose();this.listeners.clear();
    this.app.workspace.detachLeavesOfType(AGENT_VIEW);
  }
  settingsChanged(){
    const next=JSON.stringify(this.config());if(next===this.configKey)return;
    this.configKey=next;this.transport.resetNative();this.disconnect();this.error=tr("Runner settings changed. Connect again.","运行端设置已修改，请重新连接。");this.emit();
  }
  subscribe(fn:()=>void){
    this.listeners.add(fn);this.schedule(0);
    return ()=>{this.listeners.delete(fn);if(!this.listeners.size)cancelTimeout(this.timer);};
  }
  private emit(){if(!this.disposed)for(const fn of this.listeners)fn();}
  private track(file:TFile){
    if(!this.enabled)return;
    if(!this.vault.allowed(file)){this.current=undefined;this.selection=undefined;this.emit();return;}
    if(this.current?.path===file.path)return;
    this.current=this.vault.reference(file);this.selection=undefined;this.emit();
  }
  private readonly trackSelection=()=>{
    if(!this.enabled||!this.listeners.size)return;
    const view=this.app.workspace.getActiveViewOfType(MarkdownView);
    if(!view?.file||!this.vault.allowed(view.file))return;
    const selected=view.containerEl.ownerDocument.getSelection();
    const text=selected?.anchorNode&&view.containerEl.contains(selected.anchorNode)&&selected.focusNode&&view.containerEl.contains(selected.focusNode)?selected.toString():view.editor?.getSelection()||"";
    if(text.trim()&&text.length<=32000){
      const ref=this.vault.reference(view.file);
      if(this.selection?.text!==text||this.selection?.ref.path!==ref.path){this.current=ref;this.selection={ref,text};this.emit();}
    }else if(this.selection&&selected?.anchorNode&&view.containerEl.contains(selected.anchorNode)){this.selection=undefined;this.emit();}
  };
  private ensurePanel():Promise<WorkspaceLeaf|undefined>{
    if(this.opening)return this.opening;
    const operation=async()=>{
      if(this.disposed||!this.enabled||!this.app.workspace.layoutReady)return;
      const workspace=this.app.workspace;
      const existing=workspace.getLeavesOfType(AGENT_VIEW)[0];
      if(existing)return existing;
      const leaf=workspace.getRightLeaf(false);
      if(!leaf)throw Error(tr("The right sidebar is unavailable.","右侧栏不可用。"));
      try{
        await leaf.setViewState({type:AGENT_VIEW,active:false});
        if(this.disposed||!this.enabled){leaf.detach();return;}
        await workspace.revealLeaf(leaf);
        if(this.disposed||!this.enabled){leaf.detach();return;}
        await leaf.loadIfDeferred();
        return leaf;
      }catch(error){if(!this.disposed)leaf.detach();throw error;}
    };
    const pending=operation();this.opening=pending;
    void pending.finally(()=>{if(this.opening===pending)this.opening=undefined;}).catch(()=>{});
    return pending;
  }
  async open(){
    if(this.disposed||!this.enabled)return;
    const file=this.app.workspace.getActiveFile();if(file)this.track(file);
    if(!this.app.workspace.layoutReady){
      this.app.workspace.onLayoutReady(()=>{if(!this.disposed)void this.open().catch(e=>new Notice(errorText(e)));});
      return;
    }
    const leaf=await this.ensurePanel();
    if(!leaf||this.disposed||!this.enabled)return;
    await this.app.workspace.revealLeaf(leaf);
    await leaf.loadIfDeferred();
  }
  get isEnabled(){return this.enabled&&!this.disposed;}
  get connected(){return this.transport.connected;}
  get location(){const mode=this.config().location;return mode==="local"&&!this.localAvailable?"native":mode;}
  get nativeMode(){return this.location==="native";}
  get localAvailable(){return this.transport.local.available;}
  private disconnect(){
    this.generation++;cancelTimeout(this.timer);this.transport.disconnect();this.state=undefined;this.selected="";this.sessions=[];this.providers=[];this.provider="";this.draft="";this.attached.clear();this.selectionAttached=undefined;this.busy=false;this.emit();
  }
  async connect(){
    if(!this.enabled||this.busy)return;
    this.disconnect();const generation=this.generation;this.busy=true;this.error="";this.emit();
    try{
      const providers=await this.transport.connect(this.config());
      if(this.disposed||generation!==this.generation)return;
      this.providers=providers;this.provider=providers.find(p=>p.id==="claude")?.id||providers[0]?.id||"";
      await this.refreshList();
      if(this.sessions[0])this.selected=this.sessions[0].id;
      else if(this.transport.inProcess){const session=await this.transport.create(this.provider,[]);this.sessions=[session];this.selected=session.id;}
      this.nextList=Date.now()+3000;
    }catch(error){if(generation===this.generation)this.error=errorText(error);}
    finally{if(generation===this.generation){this.busy=false;this.emit();this.schedule(0);}}
  }
  private schedule(delay=600){
    cancelTimeout(this.timer);
    if(this.disposed||!this.enabled||!this.connected||!this.listeners.size)return;
    this.timer=scheduleTimeout(()=>void this.poll(),delay);
  }
  private async refreshList(){
    const generation=this.generation,list=await this.transport.list();
    if(generation!==this.generation||this.disposed)return;
    this.sessions=list;
    if(this.selected&&!list.some(s=>s.id===this.selected)){this.selected="";this.state=undefined;this.attached.clear();}
  }
  private async poll(){
    if(this.polling||this.busy){this.schedule();return;}
    if(this.disposed||!this.connected)return;
    this.polling=true;const generation=this.generation,id=this.selected;
    let changed=false;
    try{
      if(Date.now()>=this.nextList){await this.refreshList();this.nextList=Date.now()+3000;changed=true;}
      if(this.selected&&this.selected===id){
        const result=await this.transport.state(id,this.state?.id===id?this.state.revision:0);
        if(generation!==this.generation||this.selected!==id)return;
        if(!("unchanged" in result)){
          this.state=result;changed=true;
          const index=this.sessions.findIndex(s=>s.id===id);if(index>=0)this.sessions[index]=result;
          for(const ref of result.files)this.attached.delete(ref.resourceId||ref.path);
        }
      }
      if(this.error.startsWith("Connection: ")){this.error="";changed=true;}
    }catch(error){if(generation===this.generation){this.error="Connection: "+errorText(error);this.nextList=0;changed=true;}}
    finally{
      this.polling=false;
      if(generation===this.generation){if(changed)this.emit();this.schedule(this.error.startsWith("Connection: ")?2500:this.state?.status==="running"||this.state?.status==="starting"||this.state?.status==="stopping"?450:1200);}
      else this.schedule(0);
    }
  }
  async select(id:string){
    if(this.busy||id===this.selected)return;
    this.selected=id;this.state=undefined;this.error="";this.attached.clear();this.selectionAttached=undefined;this.draft="";this.emit();this.schedule(0);
  }
  private async run(fn:()=>Promise<void>){
    if(this.busy||this.disposed||!this.enabled)return;
    const generation=this.generation;this.busy=true;this.error="";this.emit();
    try{await fn();}catch(error){if(generation===this.generation)this.error=errorText(error);}
    finally{if(generation===this.generation){this.busy=false;this.emit();this.schedule(0);}}
  }
  async create(){
    if(!this.provider)return;
    await this.run(async()=>{
      const session=await this.transport.create(this.provider,[]);
      this.selected=session.id;this.state=undefined;this.sessions=[session,...this.sessions];this.draft="";
    });
  }
  async removeSession(){
    const id=this.selected;if(!id)return;
    await this.run(async()=>{await this.transport.close(id);this.selected="";this.state=undefined;this.attached.clear();this.selectionAttached=undefined;this.draft="";await this.refreshList();});
  }
  setProvider(id:string){this.provider=id;}
  attach(ref:AgentNoteRef){
    if(this.state?.files.some(f=>f.resourceId&&f.resourceId===ref.resourceId||f.path===ref.path))return;
    if(this.attached.size+(this.state?.files.length||0)>=AGENT_MAX_FILES){this.error=tr("A session can share up to 64 notes.","每个会话最多共享 64 篇笔记。");this.emit();return;}
    this.attached.set(ref.resourceId||ref.path,ref);this.emit();
  }
  attachFile(file:TFile){try{this.attach(this.vault.reference(file));}catch(e){this.error=errorText(e);this.emit();}}
  get currentCollection(){
    const store=workspaceStore(this.app),id=store&&collectionId(store.scope);
    const selected=id?store?.collections.get(id):undefined;
    if(selected&&!selected.archived&&(this.contextMode==="project"||!this.current||selected.members.includes(this.current.resourceId)))return selected;
    if(!store||!this.current?.resourceId)return undefined;
    const projects=store.listCollections().filter(c=>c.kind==="project"&&c.members.includes(this.current!.resourceId));
    return projects.length===1?projects[0]:undefined;
  }
  setContextMode(mode:"auto"|"current"|"project"|"manual"){this.contextMode=mode;this.emit();}
  private contextCatalog(){
    const store=workspaceStore(this.app),collection=this.currentCollection;
    const refs=new Map<string,AgentNoteRef>();
    const add=(ref:AgentNoteRef)=>refs.set(ref.resourceId||ref.path,ref);
    if(this.contextMode!=="manual"&&this.current)add(this.current);
    if(this.contextMode!=="manual"&&this.contextMode!=="current"&&collection&&store){
      for(const r of store.baseResources("collection:"+collection.id)){
        if(refs.size>=5000)break;
        if(r.kind!=="note")continue;
        const f=store.fileFor(r.id);if(f&&this.vault.allowed(f))add(this.vault.reference(f));
      }
    }
    for(const ref of this.attached.values())add(ref);
    return [...refs.values()];
  }
  attachCollection(){
    const store=workspaceStore(this.app),collection=this.currentCollection;
    if(!store||!collection)return;
    const files=store.baseResources("collection:"+collection.id).filter(r=>r.kind==="note").map(r=>store.fileFor(r.id)).filter((f):f is TFile=>!!f&&this.vault.allowed(f));
    const refs=files.map(f=>this.vault.reference(f)).filter(ref=>!this.state?.files.some(f=>f.resourceId===ref.resourceId||f.path===ref.path)&&!this.attached.has(ref.resourceId||ref.path));
    if(refs.length+this.attached.size+(this.state?.files.length||0)>AGENT_MAX_FILES){this.error=tr("This virtual folder exceeds the session's note limit. Attach individual notes instead.","此虚拟文件夹超出会话笔记上限，请单独附加笔记。");this.emit();return;}
    for(const ref of refs)this.attached.set(ref.resourceId||ref.path,ref);
    this.emit();
  }
  attachSelection(){if(this.selection){this.selectionAttached=this.selection;this.emit();}}
  removeAttachment(id:string){this.attached.delete(id);this.emit();}
  removeSelection(){this.selectionAttached=undefined;this.emit();}
  listNotes(query:string){
    const q=query.trim().toLocaleLowerCase(),store=workspaceStore(this.app);
    const files=this.app.vault.getMarkdownFiles().filter(file=>this.vault.allowed(file));
    return files.filter(file=>!q||file.path.toLocaleLowerCase().includes(q)||(store?.titleFor(file)||file.basename).toLocaleLowerCase().includes(q)).slice(0,100).map(file=>({file,title:store?.titleFor(file)||file.basename}));
  }
  async send(){
    const transport=this.transport,generation=this.generation;
    const id=this.selected,state=this.state,prompt=this.draft.trim();if(!id||state?.id!==id||state.status!=="ready"||!prompt)return;
    await this.run(async()=>{
      const refs=new Map<string,AgentNoteRef>();
      for(const ref of [...state.files,...this.attached.values()])refs.set(ref.resourceId||ref.path,ref);
      const catalog=this.contextCatalog();
      if(this.contextMode!=="manual"&&this.current)refs.set(this.current.resourceId||this.current.path,this.current);
      // Native tools discover/read the project lazily. An external ACP
      // process receives a staged snapshot only when project scope is
      // explicitly selected; automatic mode sends just the current note.
      if(!this.transport.inProcess&&this.contextMode==="project")for(const ref of catalog)refs.set(ref.resourceId||ref.path,ref);
      const snapshot=await this.vault.snapshot([...refs.values()]);
      if(!this.enabled||this.generation!==generation)return;
      const selected=this.selectionAttached??(this.contextMode!=="manual"?this.selection:undefined);
      const message=prompt+(selected?"\n\n[Explicitly shared selection from "+selected.ref.title+" ("+selected.ref.path+")]\n"+selected.text:"");
      await transport.prompt(id,message,snapshot,catalog);
      if(!this.enabled||this.generation!==generation)return;
      this.draft="";this.attached.clear();this.selectionAttached=undefined;
      this.state={...state,status:"running"};
    });
  }
  async stop(){if(this.selected)await this.run(async()=>{await this.transport.cancel(this.selected);if(this.state)this.state={...this.state,status:"stopping"};});}
  async permission(requestId:string,option:string|null){if(this.selected)await this.run(async()=>{await this.transport.permission(this.selected,requestId,option);if(this.state)this.state={...this.state,permissions:this.state.permissions.filter(p=>p.id!==requestId)};});}
  async setConfig(id:string,value:string){if(this.selected)await this.run(async()=>{await this.transport.config(this.selected,id,value);});}
  async review(change:AgentChange,accept:boolean){
    const transport=this.transport,generation=this.generation;
    const id=this.selected;if(!id)return;
    await this.run(async()=>{
      const current=await transport.state(id,0);
      if(!this.enabled||this.generation!==generation)return;
      if("unchanged" in current||current.status==="starting"||current.status==="stopping"||!accept&&current.status==="running")throw Error(tr("Wait for the current operation before reviewing changes.","请等待当前操作完成后审查修改。"));
      const latest=current.changes.find(c=>c.id===change.id&&c.path===change.path&&c.resourceId===change.resourceId&&c.base===change.base&&c.next===change.next);if(!latest)throw Error(tr("The proposed change has changed. Refresh and review again.","待审查的修改已变化，请刷新后重新核对。"));
      if(accept){
        const {lease}=await transport.claim(id,latest.id);
        if(!this.enabled||this.generation!==generation){await transport.finishClaim(id,lease,false).catch(()=>{});return;}
        let result;
        try{result=await this.vault.apply(latest);}
        catch(error){await transport.finishClaim(id,lease,false).catch(()=>{});throw error;}
        try{await transport.finishClaim(id,lease,true);}
        catch(error){throw Error(tr("Applied to the note, but runner acknowledgement failed. Check the note before retrying: ","已应用至笔记，但运行端确认失败。重试前请核对笔记：")+errorText(error));}
        new Notice(result.merged?tr("Agent change merged with your independent edits.","已合并智能体修改与本地独立修改。"):tr("Agent change applied.","已应用智能体修改。"));
      }else await transport.review(id,latest.id,false);
      if(this.state)this.state={...this.state,changes:this.state.changes.filter(c=>c.id!==latest.id)};
    });
  }
  async openNote(ref:Pick<AgentNoteRef,"path"|"resourceId">){
    try{const file=this.vault.resolve(ref),leaf=this.app.workspace.getLeaf(false);await leaf.openFile(file);}
    catch(error){new Notice(errorText(error));}
  }
}

class AgentWorkspaceView extends ItemView{
  private unsubscribe?:()=>void;private layoutObserver?:ResizeObserver;private statusObserver?:MutationObserver;private statusBar?:HTMLElement;private layoutFrame?:number;private stopLayout?:()=>void;
  private root!:HTMLElement;private connection!:HTMLElement;private sessionBar!:HTMLElement;private context!:HTMLDetailsElement;private feed!:HTMLElement;private reviews!:HTMLElement;private footer!:HTMLElement;private prompt!:HTMLTextAreaElement;private send!:HTMLButtonElement;private stop!:HTMLButtonElement;
  private sessionKey="";private contextKey="";private feedKey="";private reviewKey="";private connectionKey="";private query="";
  private notePicker?:HTMLSelectElement;private previousDraft="";
  private expandedTools=new Set<string>();private expandedChanges=new Set<string>();
  constructor(leaf:WorkspaceLeaf,private hub:AgentWorkspace){super(leaf);}
  getViewType(){return AGENT_VIEW;}
  getDisplayText(){return tr("Agent collaboration","智能体协作");}
  getIcon(){return "bot";}
  async onOpen(){
    // Saved layouts from releases without an enable switch can restore
    // the agent leaf before the layout-ready cleanup has run.
    if(!this.hub.isEnabled){
      this.contentEl.empty();
      this.contentEl.ownerDocument.defaultView?.requestAnimationFrame(()=>{
        if(!this.hub.isEnabled&&this.leaf.view===this)this.leaf.detach();
      });
      return;
    }
    this.sessionKey=this.contextKey=this.feedKey=this.reviewKey=this.connectionKey="";
    this.contentEl.empty();this.contentEl.addClass("cw-agent-host");
    this.root=this.contentEl.createDiv({cls:"cw-agent-root"});
    const doc=this.contentEl.ownerDocument,win=doc.defaultView!;
    const header=this.containerEl.querySelector<HTMLElement>(".view-header");
    const measure=()=>{
      this.layoutFrame=undefined;
      const status=doc.querySelector<HTMLElement>(".status-bar");
      if(status!==this.statusBar){if(this.statusBar)this.layoutObserver?.unobserve(this.statusBar);this.statusBar=status??undefined;if(status)this.layoutObserver?.observe(status);}
      const r=this.contentEl.getBoundingClientRect(),h=header?.getBoundingClientRect(),b=status?.getBoundingClientRect();
      const top=Math.max(0,h&&h.height>0?h.bottom-r.top:0);
      const bottom=!doc.body.classList.contains("is-mobile")&&b&&b.height>0&&b.width>0&&r.right>b.left&&r.left<b.right&&r.bottom>b.top&&r.top<b.bottom?Math.max(0,r.bottom-b.top):0;
      this.contentEl.style.setProperty("--cw-agent-header-inset",top+"px");
      this.contentEl.style.setProperty("--cw-agent-status-inset",bottom+"px");
    };
    const layout=()=>{if(this.layoutFrame===undefined)this.layoutFrame=win.requestAnimationFrame(measure);};
    this.layoutObserver=new ResizeObserver(layout);this.layoutObserver.observe(this.contentEl);if(header)this.layoutObserver.observe(header);
    this.statusObserver=new MutationObserver(layout);this.statusObserver.observe(doc.body,{attributes:true,attributeFilter:["class"]});
    const status=doc.querySelector(".status-bar");if(status)this.statusObserver.observe(status,{attributes:true,childList:true,subtree:true,attributeFilter:["class","style","hidden"]});
    win.addEventListener("resize",layout);this.stopLayout=()=>win.removeEventListener("resize",layout);measure();
    this.connection=this.root.createDiv({cls:"cw-agent-connection"});this.sessionBar=this.root.createDiv({cls:"cw-agent-sessionbar"});
    this.context=this.root.createEl("details",{cls:"cw-agent-context"});this.context.open=!this.hub.nativeMode;
    this.feed=this.root.createDiv({cls:"cw-agent-feed",attr:{role:"log","aria-live":"off"}});
    this.reviews=this.root.createDiv({cls:"cw-agent-reviews"});
    this.footer=this.root.createDiv({cls:"cw-agent-footer"});
    const composer=new TextAreaComponent(this.footer).setPlaceholder(tr("Describe what the agent should do…","描述希望智能体完成的任务…"));
    this.prompt=composer.inputEl;this.prompt.addClass("cw-agent-prompt");this.prompt.rows=3;this.prompt.setAttribute("aria-label",tr("Agent prompt","智能体指令"));
    this.prompt.value=this.hub.draft;this.previousDraft=this.hub.draft;
    this.prompt.oninput=()=>{this.hub.draft=this.prompt.value;this.previousDraft=this.prompt.value;this.refreshButtons();};
    this.prompt.onkeydown=e=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();if(!this.send.disabled)void this.hub.send();}};
    const actions=this.footer.createDiv({cls:"cw-agent-row"});
    this.stop=action(actions,tr("Stop","停止"),"square",()=>void this.hub.stop());this.send=action(actions,tr("Send","发送"),"send",()=>void this.hub.send(),"cw-agent-action mod-cta");
    this.unsubscribe=this.hub.subscribe(this.render);
    this.render();
  }
  async onClose(){this.layoutObserver?.disconnect();this.statusObserver?.disconnect();this.stopLayout?.();if(this.layoutFrame!==undefined)this.contentEl.ownerDocument.defaultView?.cancelAnimationFrame(this.layoutFrame);this.layoutFrame=undefined;this.unsubscribe?.();this.unsubscribe=undefined;this.contentEl.empty();}
  private readonly render=()=>{
    const h=this.hub,s=h.state,ready=h.connected&&s?.status==="ready"&&!h.busy;
    if(this.previousDraft!==h.draft&&this.prompt.value!==h.draft)this.prompt.value=h.draft;
    this.previousDraft=h.draft;
    const connectionKey=JSON.stringify([h.connected,h.location,h.busy,h.error,s?.error,s?.status]);
    if(connectionKey!==this.connectionKey){
      this.connectionKey=connectionKey;this.connection.empty();
      const row=this.connection.createDiv({cls:"cw-agent-row cw-agent-nav"});
      row.createSpan({cls:"cw-agent-state",text:h.connected?(s?label(s.status):tr("Connected","已连接")):tr("Not connected","未连接")});
      const connect=action(row,h.connected?tr("Reconnect","重新连接"):tr("Connect","连接"),"plug",()=>void h.connect());connect.disabled=h.busy;
      if(!h.connected){
        this.connection.createDiv({cls:"cw-agent-muted",text:h.nativeMode?tr("Runs in Obsidian on this device. Configure a model API and key in settings.","在本机 Obsidian 中运行，请先配置模型 API 和密钥。"):h.location==="local"&&h.localAvailable?tr("Start the locally installed agent runner. Install the ACP adapters and sign in on this computer first.","启动本机运行端。请先在本机安装 ACP 适配器并登录。"):tr("Configure a trusted remote runner in plugin settings.","请在插件的智能体协作设置中配置可信远程运行端。")});
      }
      if(h.error||s?.error)this.connection.createDiv({cls:"cw-agent-error",text:h.error||s?.error});
    }
    const sessionKey=JSON.stringify([h.connected,h.busy,h.providers,h.sessions.map(x=>[x.id,x.title,x.status]),h.selected,s?.configs,s?.status]);
    if(sessionKey!==this.sessionKey){
      this.sessionKey=sessionKey;this.sessionBar.empty();this.sessionBar.hidden=!h.connected;
      if(h.connected){
        const row=this.sessionBar.createDiv({cls:"cw-agent-row"});
        const sessions=new DropdownComponent(row).selectEl;sessions.addClass("cw-agent-session-select");sessions.setAttribute("aria-label",tr("Agent session","智能体会话"));
        sessions.createEl("option",{text:tr("Select a session","选择会话"),value:""});
        for(const item of h.sessions)sessions.createEl("option",{text:item.agentName+" · "+item.title+" · "+label(item.status),value:item.id});
        sessions.value=h.selected;sessions.disabled=h.busy;sessions.onchange=()=>void h.select(sessions.value);
        const close=action(row,tr("Close session","结束会话"),"x",()=>{
          // Destruction of staged content requires a second explicit click.
          if(close.dataset.confirm==="true"){void h.removeSession();return;}
          close.dataset.confirm="true";close.lastElementChild!.textContent=tr("Confirm close","确认结束");scheduleTimeout(()=>{if(close.isConnected){close.dataset.confirm="false";close.lastElementChild!.textContent=tr("Close session","结束会话");}},5000);
        });close.disabled=h.busy||!h.selected;
        const add=this.sessionBar.createDiv({cls:"cw-agent-row"});
        const provider=new DropdownComponent(add).selectEl;provider.setAttribute("aria-label",tr("Agent provider","智能体类型"));
        for(const p of h.providers)provider.createEl("option",{text:p.name,value:p.id});
        provider.value=h.provider;provider.disabled=h.busy;provider.onchange=()=>h.setProvider(provider.value);
        const create=action(add,tr("New session","新会话"),"plus",()=>void h.create());create.disabled=h.busy||!h.provider;
        for(const config of s?.configs??[]){
          const configRow=this.sessionBar.createDiv({cls:"cw-agent-config"});configRow.createSpan({text:config.name});
          const select=new DropdownComponent(configRow).selectEl;select.setAttribute("aria-label",config.name);
          for(const opt of config.options)select.createEl("option",{value:opt.value,text:opt.name});
          select.value=config.currentValue;select.disabled=!ready;select.onchange=()=>void h.setConfig(config.id,select.value);
        }
      }
    }
    const contextKey=JSON.stringify([h.connected,h.selected,h.busy,s?.files,h.attached.size,[...h.attached.keys()],h.current,h.selection?.ref.path,h.selection?.text.length,h.selectionAttached?.text,h.currentCollection?.id,h.nativeMode,h.contextMode]);
    if(contextKey!==this.contextKey){
      this.contextKey=contextKey;this.renderContext();
    }
    const feedKey=JSON.stringify([s?.id,s?.revision,h.selected,h.connected,h.busy]);
    if(feedKey!==this.feedKey){this.feedKey=feedKey;this.renderFeed();}
    const reviewKey=JSON.stringify([s?.id,s?.changes.map(c=>[c.id,c.stable,c.claimed]),s?.status,h.busy]);
    if(reviewKey!==this.reviewKey){this.reviewKey=reviewKey;this.renderReviews();}
    this.refreshButtons();
  };
  private refreshButtons(){
    const h=this.hub,s=h.state,ready=h.connected&&s?.status==="ready"&&!h.busy;
    this.prompt.disabled=!h.connected||!h.selected;
    this.send.disabled=!ready||!h.draft.trim();this.stop.hidden=s?.status!=="running"&&s?.status!=="stopping";this.stop.disabled=h.busy||s?.status!=="running";
  }
  private renderContext(){
    const h=this.hub,s=h.state,open=this.context.open;
    this.context.empty();this.context.hidden=!h.connected;
    this.context.createEl("summary",{text:tr("Context","工作区上下文")+" · "+(h.contextMode==="manual"?tr("Manual","手动"):h.contextMode==="current"||!h.nativeMode&&h.contextMode==="auto"?h.current?.title||tr("Current note","当前笔记"):h.currentCollection?.title||h.current?.title||tr("Automatic","自动"))});
    this.context.open=open;
    const body=this.context.createDiv({cls:"cw-agent-context-body"});
    {
      const mode=new DropdownComponent(body).selectEl;mode.setAttribute("aria-label",tr("Context scope","上下文范围"));
      for(const [value,name] of [["auto",h.nativeMode?tr("Automatic (note and project)","自动（当前笔记与项目）"):tr("Automatic (current note)","自动（当前笔记）")],["current",tr("Current note","当前笔记")],["project",tr("Current virtual workspace","当前虚拟工作区")],["manual",tr("Manual attachments","手动附加")]])mode.createEl("option",{value,text:name});
      mode.value=h.contextMode;mode.onchange=()=>h.setContextMode(mode.value as typeof h.contextMode);mode.disabled=h.busy;
      body.createDiv({cls:"cw-agent-muted",text:h.nativeMode?tr("The local agent reads relevant notes on demand within this scope. Read contents are sent to your configured model API; previously shared notes remain in the session.","本机智能体在此范围按需读取相关笔记，读取的正文会发送给配置的模型 API；此前共享的笔记保留在会话中。"):tr("Automatic mode stages the current note; selecting the project stages its notes. Manual mode sends only attached notes. Previously shared notes remain in the session.","自动模式共享当前笔记；选择项目时共享其中的笔记。手动模式仅发送附加笔记。此前共享的笔记保留在会话中。")});
    }
    const row=body.createDiv({cls:"cw-agent-row"});
    const current=action(row,tr("Attach current note","附加当前笔记"),"file-plus",()=>{if(h.current)h.attach(h.current);});current.disabled=!h.current||h.busy;
    const selection=action(row,tr("Attach selection","附加选区"),"text-select",()=>h.attachSelection());selection.disabled=!h.selection||h.busy;
    if(h.current)body.createDiv({cls:"cw-agent-muted cw-agent-current",text:h.current.title});
    if(h.currentCollection){const collection=action(body,tr("Attach virtual folder: ","附加虚拟文件夹：")+h.currentCollection.title,"folder-plus",()=>h.attachCollection());collection.disabled=h.busy;}
    const picker=body.createDiv({cls:"cw-agent-row"});
    const search=new SearchComponent(picker).setPlaceholder(tr("Find note","查找笔记")).inputEl;search.setAttribute("aria-label",tr("Find note","查找笔记"));search.value=this.query;
    this.notePicker=new DropdownComponent(picker).selectEl;this.notePicker.setAttribute("aria-label",tr("Note to attach","待附加笔记"));
    const update=()=>{this.query=search.value;this.notePicker!.empty();this.notePicker!.createEl("option",{value:"",text:tr("Choose note","选择笔记")});for(const {file,title} of h.listNotes(this.query))this.notePicker!.createEl("option",{value:file.path,text:title});};
    search.oninput=update;search.onfocus=update;if(this.context.open||this.query)update();else this.notePicker.createEl("option",{value:"",text:tr("Choose note","选择笔记")});
    const attach=action(picker,tr("Add","添加"),"plus",()=>{const file=this.app.vault.getFileByPath(this.notePicker?.value||"");if(file)h.attachFile(file);});attach.disabled=h.busy;
    for(const ref of s?.files??[]){
      const item=body.createDiv({cls:"cw-agent-file"});const link=item.createEl("button",{cls:"cw-agent-note-link",text:ref.title,attr:{type:"button",title:ref.virtualPath||ref.path}});
      link.onclick=()=>void h.openNote(ref);item.createSpan({cls:"cw-agent-muted",text:tr("Shared","已共享")});
    }
    for(const [id,ref] of h.attached){
      const item=body.createDiv({cls:"cw-agent-file"});item.createSpan({text:ref.title,attr:{title:ref.virtualPath||ref.path}});
      action(item,tr("Remove","移除"),"x",()=>h.removeAttachment(id)).disabled=h.busy;
    }
    if(h.selectionAttached){
      const item=body.createDiv({cls:"cw-agent-file"});item.createSpan({text:tr("Selection: ","选区：")+h.selectionAttached.ref.title,attr:{title:h.selectionAttached.text}});
      action(item,tr("Remove","移除"),"x",()=>h.removeSelection()).disabled=h.busy;
    }
  }
  private renderFeed(){
    const h=this.hub,s=h.state;
    const bottom=this.feed.scrollHeight-this.feed.clientHeight-this.feed.scrollTop<70;
    const oldScroll=this.feed.scrollTop;
    for(const detail of Array.from(this.feed.querySelectorAll<HTMLDetailsElement>("details[data-tool]"))){
      if(detail.open)this.expandedTools.add(detail.dataset.tool||"");else this.expandedTools.delete(detail.dataset.tool||"");
    }
    this.feed.empty();
    if(!s){this.feed.createDiv({cls:"cw-agent-empty",text:h.connected?tr("Start or select an agent session.","新建或选择一个智能体会话。"):tr("Connect an agent runner to get started.","连接智能体运行端后开始协作。")});return;}
    if(s.plan.length){
      const plan=this.feed.createDiv({cls:"cw-agent-plan"});plan.createEl("strong",{text:tr("Plan","执行计划")});
      for(const item of s.plan){const row=plan.createDiv({cls:"cw-agent-plan-row"});setIcon(row.createSpan(),item.status==="completed"?"check":item.status==="in_progress"?"loader-circle":"circle");row.createSpan({text:item.content});}
    }
    for(const message of s.messages){
      const item=this.feed.createDiv({cls:"cw-agent-message cw-agent-"+message.role});
      if(message.role==="thought"){
        const details=item.createEl("details");details.createEl("summary",{text:tr("Agent thinking","智能体思考")});details.createEl("pre",{text:message.text});
      }else{
        item.createDiv({cls:"cw-agent-message-role",text:message.role==="user"?tr("You","用户"):message.role==="assistant"?s.agentName:tr("Status","状态")});
        // Tool and model content is untrusted. Render as text, never HTML,
        // executable Markdown embeds, or an automatically followed link.
        item.createEl("pre",{text:message.text});
      }
    }
    for(const tool of s.tools){
      const item=this.feed.createEl("details",{cls:"cw-agent-tool",attr:{"data-tool":tool.id}});
      item.open=this.expandedTools.has(tool.id);
      const summary=item.createEl("summary");
      summary.createSpan({text:tool.title});summary.createSpan({cls:"cw-agent-muted",text:label(tool.status)});
      if(tool.detail)item.createEl("pre",{text:tool.detail});
    }
    for(const p of s.permissions){
      const card=this.feed.createDiv({cls:"cw-agent-permission"});
      card.createEl("strong",{text:tr("Permission required","等待授权")});card.createEl("pre",{text:p.tool});
      if(p.tooLarge)card.createDiv({cls:"cw-agent-error",text:tr("Operation details are incomplete or too large to review completely; approval is disabled.","操作详情不完整或过长，无法完整审查，已禁止批准。")});
      const row=card.createDiv({cls:"cw-agent-row"});
      for(const opt of p.options){const b=action(row,opt.name,"",()=>void h.permission(p.id,opt.id),opt.kind==="allow_once"?"cw-agent-action mod-cta":"cw-agent-action");b.disabled=h.busy;}
      action(row,tr("Cancel request","取消请求"),"x",()=>void h.permission(p.id,null)).disabled=h.busy;
    }
    if(s.status==="starting"||s.status==="running"||s.status==="stopping")this.feed.createDiv({cls:"cw-agent-muted",text:label(s.status)+"…"});
    this.feed.scrollTop=bottom||s.permissions.length?this.feed.scrollHeight:oldScroll;
  }
  private renderReviews(){
    const h=this.hub,s=h.state;
    for(const detail of Array.from(this.reviews.querySelectorAll<HTMLDetailsElement>("details[data-change]"))){
      if(detail.open)this.expandedChanges.add(detail.dataset.change||"");else this.expandedChanges.delete(detail.dataset.change||"");
    }
    this.reviews.empty();this.reviews.hidden=!s?.changes.length;
    if(!s?.changes.length)return;
    const details=this.reviews.createEl("details",{cls:"cw-agent-change-list",attr:{open:""}});
    details.createEl("summary",{text:tr("Proposed note changes","待审查笔记修改")+" ("+s.changes.length+")"});
    const waiting=s.status==="running"||s.status==="stopping"||s.status==="starting";
    if(waiting)details.createDiv({cls:"cw-agent-muted",text:tr("Stable changes can be applied during the turn. Reject after it ends.","稳定的修改可在执行期间直接应用；执行结束后可拒绝。")});
    for(const change of s.changes){
      const card=details.createEl("details",{cls:"cw-agent-change",attr:{"data-change":change.id}});
      card.open=this.expandedChanges.has(change.id);
      const type=change.next===null?tr("Deletion (not applied)","删除（不应用）"):change.base===null?tr("New note","新建笔记"):tr("Edit","修改");
      card.createEl("summary",{text:type+" · "+change.title,attr:{title:change.path}});
      const diff=card.createDiv({cls:"cw-agent-diff"});
      const show=()=>{
        if(diff.childElementCount)return;
        const parts=diffLines(change.base??"",change.next??"",{timeout:200,maxEditLength:12000});
        if(!parts){diff.createEl("pre",{text:"---\n"+(change.base??"")+"\n+++\n"+(change.next??"")});return;}
        for(const part of parts)diff.createEl("pre",{cls:part.added?"is-added":part.removed?"is-removed":"is-context",text:part.value});
      };
      card.ontoggle=()=>{if(card.open)show();};if(card.open)show();
      const row=card.createDiv({cls:"cw-agent-row"});
      if(change.base!==null)action(row,tr("Open note","打开笔记"),"file-text",()=>void h.openNote(change));
      const reject=action(row,tr("Reject","拒绝"),"x",()=>void h.review(change,false));reject.disabled=h.busy||waiting||!!change.claimed;
      const apply=action(row,tr("Apply","应用"),"check",()=>void h.review(change,true),"cw-agent-action mod-cta");apply.disabled=h.busy||s.status==="starting"||s.status==="stopping"||!change.stable||!!change.claimed||change.next===null;
    }
  }
}
