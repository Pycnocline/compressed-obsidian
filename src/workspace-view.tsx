import { ItemView, Menu, Notice, Platform, TFile, type WorkspaceLeaf } from "obsidian";
import { createRoot, type Root } from "react-dom/client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type PointerEvent, type ReactNode } from "react";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";
import { groupKey, VIEW_MODES, visibleResources, type CollectionRecord, type GroupMode, type Resource, type SortMode, type ViewConfig, type ViewMode } from "./workspace-model";
import { ARCHIVED_SCOPE, COLLECTION_SCOPE, PHYSICAL_SCOPE, PROPERTY_SCOPE, RECENT_SCOPE, ROOT_SCOPE, TAG_SCOPE, UNREFERENCED_SCOPE, RESOURCE_DRAG_TYPE, WorkspaceStore } from "./workspace-store";
import { CollectionEditor, CollectionPicker, ConfirmPrompt, kindLabel, kinds, ResourcePicker, runWorkspace, TextPrompt } from "./workspace-dialogs";

export const WORKSPACE_VIEW = "compressed-workspace";
const dragType = RESOURCE_DRAG_TYPE;
const viewLabels: Record<ViewMode,[string,string]> = {
  tree:["Tree","树形"],list:["Compact list","紧凑列表"],summary:["Summary list","摘要列表"],cards:["Cards","卡片"],gallery:["Gallery","图库"],table:["Table","表格"],board:["Board","看板"],timeline:["Timeline","时间线"],canvas:["Canvas","自由画布"]
};
const sortLabels:Record<SortMode,[string,string]>={name:["Name","名称"],modified:["Modified","修改时间"],created:["Created","创建时间"],type:["Type","类型"],manual:["Manual","手动排列"]};
const groupLabels:Record<GroupMode,[string,string]>={none:["No grouping","不分组"],type:["Type","类型"],date:["Date","日期"],status:["Status","状态"],tag:["Tag","标签"]};
const typeIcons:Record<Resource["kind"],string>={note:"file-text",image:"image",video:"film",audio:"music",pdf:"file-type",other:"file"};
const collectionIcon=(c:CollectionRecord)=>c.kind==="project"?"briefcase-business":c.kind==="query"?"filter":"folder";
const iconLabel=(en:string,zh:string)=>tr(en,zh);
function IconButton({icon,label,onClick,disabled=false,extra=""}: {icon:string;label:string;onClick:()=>void;disabled?:boolean;extra?:string}){
  return <button type="button" className={"clickable-icon cw-icon "+extra} aria-label={label} title={label} disabled={disabled} onClick={onClick}><EditorIcon name={icon}/></button>;
}
function showMenu(element:HTMLElement,build:(menu:Menu)=>void){
  const menu=new Menu();build(menu);const rect=element.getBoundingClientRect();menu.showAtPosition({x:rect.left,y:rect.bottom});
}
function addMenu(menu:Menu,title:string,icon:string,action:()=>unknown|Promise<unknown>){
  menu.addItem(item=>item.setTitle(title).setIcon(icon).onClick(()=>runWorkspace(action)));
}
function useSize<T extends HTMLElement>() {
  const ref=useRef<T>(null);const [size,setSize]=useState({width:0,height:0});
  useLayoutEffect(()=>{const el=ref.current;if(!el)return;const update=()=>setSize(s=>s.width===el.clientWidth&&s.height===el.clientHeight?s:{width:el.clientWidth,height:el.clientHeight});update();const ro=new ResizeObserver(update);ro.observe(el);return()=>ro.disconnect();},[]);
  return [ref,size] as const;
}
function ResourceSummary({store,r}: {store:WorkspaceStore;r:Resource}){
  const [summary,setSummary]=useState("");
  useEffect(()=>{let alive=true;setSummary("");void store.summary(r).then(s=>{if(alive)setSummary(s);}).catch(()=>{});return()=>{alive=false;};},[store,r.id,r.modified]);
  return <span className="cw-summary">{summary||r.extension.toUpperCase()}</span>;
}
function ResourceThumbnail({store,r}: {store:WorkspaceStore;r:Resource}){
  const file=store.fileFor(r.id);
  const [failed,setFailed]=useState(false);
  useEffect(()=>setFailed(false),[r.id,r.modified]);
  return <span className="cw-thumbnail">{r.kind==="image"&&file&&!failed?<img src={store.app.vault.getResourcePath(file)} alt="" loading="lazy" decoding="async" onError={()=>setFailed(true)}/>:<EditorIcon name={typeIcons[r.kind]}/>}</span>;
}
function ResourceTile({store,r,mode,view,onOpen,onMenu,depth=0,expanded,onExpand}:{
  store:WorkspaceStore;r:Resource;mode:ViewMode;view:ViewConfig;onOpen:()=>void;onMenu:(element:HTMLElement)=>void;
  depth?:number;expanded?:boolean;onExpand?:()=>void;
}){
  const selected=view.selected===r.id;
  const detail=mode==="summary"||mode==="cards";
  const image=mode==="gallery"||mode==="cards";
  const children=r.kind==="note"?store.children(r.id).length:0;
  return <div className={"cw-resource cw-resource-"+mode+(selected?" is-active":"")} data-resource-id={r.id} data-resource-kind={r.kind}
    style={{"--cw-depth":depth} as CSSProperties} draggable={!Platform.isMobile}
    onDragStart={event=>{event.dataTransfer.setData(dragType,r.id);event.dataTransfer.effectAllowed="link";}}>
    {onExpand&&children>0&&<IconButton icon={expanded?"chevron-down":"chevron-right"} label={tr("Referenced attachments","引用附件")} onClick={onExpand}/>}
    <button className="cw-resource-open" title={r.title||r.path} onClick={onOpen}>
      {image?<ResourceThumbnail store={store} r={r}/>:<EditorIcon name={typeIcons[r.kind]}/>}
      <span className="cw-resource-text"><span className="cw-resource-title">{r.title||r.path}</span>
        {detail&&<ResourceSummary store={store} r={r}/>}
        {(mode==="list"||mode==="tree")&&children>0&&<span className="cw-secondary">{children} {tr("attachments","个附件")}</span>}
      </span>
      {mode==="table"&&<><span className="cw-table-type">{kindLabel(r.kind)}</span><span className="cw-table-date">{new Date(r.modified).toLocaleDateString()}</span><span className="cw-table-tags">{r.tags.join(" ")||"—"}</span></>}
      {view.pinned.includes(r.id)&&<span className="cw-pin"><EditorIcon name="pin"/></span>}
    </button>
    <button type="button" className="clickable-icon cw-item-menu" aria-label={tr("Resource options","资源操作")} onClick={e=>onMenu(e.currentTarget)}><EditorIcon name="ellipsis"/></button>
  </div>;
}
type Unit={key:string;height:number;items?:{resource:Resource;depth:number}[];heading?:string};
/** Row virtualization supports variable section heights and responsive grids.
 * Text summaries and image resources are mounted only in the visible window. */
function VirtualRows({units,initial=0,columns=1,onScrollPosition,render,header}:{
  units:Unit[];initial?:number;columns?:number;onScrollPosition?:(value:number)=>void;
  render:(resource:Resource,depth:number)=>ReactNode;header?:ReactNode;
}){
  const [ref,size]=useSize<HTMLDivElement>();const [scroll,setScroll]=useState(initial);
  const offsets=useMemo(()=>{const result=[0];for(const unit of units)result.push(result[result.length-1]!+unit.height);return result;},[units]);
  useLayoutEffect(()=>{if(ref.current){ref.current.scrollTop=initial;setScroll(ref.current.scrollTop);}},[]);
  const startAt=(y:number)=>{let l=0,r=units.length;while(l<r){const m=(l+r)>>1;if(offsets[m+1]!<y)l=m+1;else r=m;}return l;};
  const first=startAt(Math.max(0,scroll-320)),last=Math.min(units.length,startAt(scroll+Math.max(size.height,200)+320)+1);
  return <div ref={ref} className="cw-virtual-scroll" onScroll={e=>{const y=e.currentTarget.scrollTop;setScroll(y);onScrollPosition?.(y);}}>
    {header}
    <div className="cw-virtual-surface" style={{height:offsets[offsets.length-1]}}>
      {units.slice(first,last).map((unit,i)=><div key={unit.key} className={"cw-virtual-unit"+(unit.heading!==undefined?" cw-group-heading":"")} style={{top:offsets[first+i],height:unit.height,gridTemplateColumns:"repeat("+columns+",minmax(0,1fr))"}}>
        {unit.heading!==undefined?<span>{unit.heading}</span>:unit.items?.map(({resource,depth})=><div key={resource.id+":"+depth} className="cw-tile-cell">{render(resource,depth)}</div>)}
      </div>)}
    </div>
  </div>;
}
function makeUnits(resources:Resource[],mode:ViewMode,view:ViewConfig,columns:number,store:WorkspaceStore,expanded:Set<string>):Unit[]{
  const rows:Unit[]=[];
  const height=mode==="summary"?78:mode==="cards"?160:mode==="gallery"?138:mode==="table"?38:mode==="timeline"?54:44;
  const group=mode==="timeline"?"date":view.group;
  const groups=new Map<string,Resource[]>();
  for(const r of resources){const key=groupKey(r,group);const list=groups.get(key);if(list)list.push(r);else groups.set(key,[r]);}
  let entries=[...groups.entries()];if(mode==="timeline")entries=entries.sort(([a],[b])=>b.localeCompare(a));
  for(const [key,list] of entries){
    if(key)rows.push({key:"heading:"+key,height:32,heading:group==="type"?kindLabel(key):key});
    const items:{resource:Resource;depth:number}[]=[];
    for(const r of list){
      items.push({resource:r,depth:0});
      if((mode==="tree"||mode==="list"||mode==="summary")&&expanded.has(r.id)){
        for(const child of store.children(r.id))items.push({resource:child,depth:1});
      }
    }
    for(let i=0;i<items.length;i+=columns)rows.push({key:key+":"+i+":"+items[i]?.resource.id,height,items:items.slice(i,i+columns)});
  }
  return rows;
}
function CanvasView({resources,view,update,render}:{
  resources:Resource[];view:ViewConfig;update:(patch:Partial<ViewConfig>)=>void;render:(r:Resource)=>ReactNode
}){
  const [ref,size]=useSize<HTMLDivElement>();const [scroll,setScroll]=useState({x:0,y:0});
  const [drag,setDrag]=useState<{id:string;x:number;y:number}|null>(null);
  const dragging=useRef<{id:string;clientX:number;clientY:number;x:number;y:number;pointer:number}|null>(null);
  const nodeWidth=180,nodeHeight=90;
  const positions=useMemo(()=>resources.map((r,i)=>({r,...(view.positions[r.id]||{x:20+(i%4)*200,y:20+Math.floor(i/4)*110})})),[resources,view.positions]);
  const width=positions.reduce((max,p)=>Math.max(max,p.x+nodeWidth+24),500),height=positions.reduce((max,p)=>Math.max(max,p.y+nodeHeight+24),360);
  const visible=positions.filter(p=>p.r.id===drag?.id||(p.x+nodeWidth>scroll.x-220&&p.x<scroll.x+Math.max(size.width,200)+220&&p.y+nodeHeight>scroll.y-140&&p.y<scroll.y+Math.max(size.height,200)+140));
  const begin=(event:PointerEvent<HTMLButtonElement>,p:{r:Resource;x:number;y:number})=>{
    event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);
    dragging.current={id:p.r.id,clientX:event.clientX,clientY:event.clientY,x:p.x,y:p.y,pointer:event.pointerId};setDrag({id:p.r.id,x:p.x,y:p.y});
  };
  const move=(event:PointerEvent<HTMLButtonElement>)=>{const d=dragging.current;if(!d||d.pointer!==event.pointerId)return;setDrag({id:d.id,x:Math.max(0,Math.min(100000,d.x+event.clientX-d.clientX)),y:Math.max(0,Math.min(100000,d.y+event.clientY-d.clientY))});};
  const finish=(event:PointerEvent<HTMLButtonElement>,save:boolean)=>{const d=dragging.current;if(!d||d.pointer!==event.pointerId)return;dragging.current=null;if(save)update({positions:{...view.positions,[d.id]:{x:Math.max(0,Math.min(100000,d.x+event.clientX-d.clientX)),y:Math.max(0,Math.min(100000,d.y+event.clientY-d.clientY))}}});setDrag(null);};
  return <div className="cw-canvas-scroll" ref={ref} onScroll={e=>setScroll({x:e.currentTarget.scrollLeft,y:e.currentTarget.scrollTop})}>
    <div className="cw-canvas-surface" style={{width,height}}>
      {visible.map(p=><div key={p.r.id} className="cw-canvas-node" style={{left:drag?.id===p.r.id?drag.x:p.x,top:drag?.id===p.r.id?drag.y:p.y,width:nodeWidth,height:nodeHeight}}>
        <button className="cw-canvas-handle" aria-label={tr("Move resource","移动资源")} onPointerDown={e=>begin(e,p)} onPointerMove={move} onPointerUp={e=>finish(e,true)} onPointerCancel={e=>finish(e,false)}><EditorIcon name="grip-horizontal"/></button>
        {render(p.r)}
      </div>)}
    </div>
  </div>;
}
export class ResourceWorkspaceView extends ItemView {
  private root:Root|undefined;
  private initialScope=ROOT_SCOPE;
  private initialPane:"nav"|"list"="nav";
  constructor(leaf:WorkspaceLeaf,readonly store:WorkspaceStore){super(leaf);}
  getViewType(){return WORKSPACE_VIEW;}
  getDisplayText(){return tr("Resource workspace","资源工作台");}
  getIcon(){return "folders";}
  getState(){return {scope:this.initialScope,pane:this.initialPane};}
  async setState(state:unknown,result:{history:boolean}){
    const value=state as {scope?:unknown;pane?:unknown}|undefined;
    if(typeof value?.scope==="string")this.initialScope=value.scope;
    if(value?.pane==="list"||value?.pane==="nav")this.initialPane=value.pane;
    await super.setState(state,result);this.render();
  }
  async onOpen(){this.contentEl.addClass("compressed-workspace-host");this.render();}
  async onClose(){this.root?.unmount();this.root=undefined;this.contentEl.empty();}
  private render(){
    this.root??=createRoot(this.contentEl);
    this.root.render(<WorkspacePanel store={this.store} leaf={this.leaf} initialScope={this.initialScope} initialPane={this.initialPane}
      onNavigate={(scope,pane)=>{if(this.initialScope!==scope||this.initialPane!==pane){this.initialScope=scope;this.initialPane=pane;void this.app.workspace.requestSaveLayout();}}}/>);
  }
}
function WorkspacePanel({store,leaf,initialScope,initialPane,onNavigate}:{
  store:WorkspaceStore;leaf:WorkspaceLeaf;initialScope:string;initialPane:"nav"|"list";onNavigate:(scope:string,pane:"nav"|"list")=>void
}){
  const revision=useSyncExternalStore(store.subscribe,store.getSnapshot);
  const [scope,setScope]=useState(initialScope);
  const [pane,setPane]=useState(initialPane);
  const [ref,size]=useSize<HTMLDivElement>();
  const [listRef,listSize]=useSize<HTMLDivElement>();
  const [expanded,setExpanded]=useState<Set<string>>(new Set());
  const [closed,setClosed]=useState<Set<string>>(new Set());
  const [section,setSection]=useState<Set<string>>(new Set());
  const scrollRef=useRef(0);
  const scrollTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const input=useRef<HTMLInputElement>(null);
  const wide=size.width>=570;
  const c=store.collection(scope),view=store.view(scope);
  const resources=useMemo(()=>store.entries(scope),[store,scope,revision]);
  const title=c?.title||(scope===ROOT_SCOPE?tr("All resources","全部资源"):scope===RECENT_SCOPE?tr("Recent","最近打开"):scope===UNREFERENCED_SCOPE?tr("Unreferenced attachments","未引用附件"):scope===ARCHIVED_SCOPE?tr("Archived projects","已归档"):scope.startsWith(TAG_SCOPE)?"#"+scope.slice(TAG_SCOPE.length).replace(/^#/,""):scope.startsWith(PHYSICAL_SCOPE)?scope.slice(PHYSICAL_SCOPE.length):scope.startsWith(PROPERTY_SCOPE)?scope.slice(PROPERTY_SCOPE.length).replace("\u0000"," = "):scope);
  const activeCollections=useMemo(()=>store.listCollections(),[store,revision]);
  const archiveCollections=useMemo(()=>store.listCollections(true).filter(c=>store.isArchived(c.id)),[store,revision]);
  const mode=view.mode;
  const columns=mode==="cards"||mode==="gallery"?Math.max(1,Math.floor(Math.max(listSize.width,180)/(mode==="gallery"?128:180))):1;
  const units=useMemo(()=>makeUnits(resources,mode,view,columns,store,expanded),[resources,mode,view,columns,store,expanded]);
  useEffect(()=>{store.setScope(scope);scrollRef.current=store.view(scope).scroll;onNavigate(scope,pane);},[scope,pane]);
  const update=(patch:Partial<ViewConfig>)=>runWorkspace(()=>store.setView(scope,patch));
  const rememberScroll=()=>{clearTimeout(scrollTimer.current);if(scrollRef.current!==store.view(scope).scroll&&!store.storageBlocked)update({scroll:scrollRef.current});};
  useEffect(()=>()=>{clearTimeout(scrollTimer.current);},[]);
  const onScrollPosition=(y:number)=>{
    scrollRef.current=y;clearTimeout(scrollTimer.current);
    scrollTimer.current=setTimeout(()=>{if(!store.storageBlocked&&store.view(scope).scroll!==y)runWorkspace(()=>store.setView(scope,{scroll:y}));},400);
  };
  const navigate=(next:string,nextPane:"nav"|"list"="list")=>{
    rememberScroll();if(next!==scope)runWorkspace(()=>store.captureSession(scope));setScope(next);setPane(nextPane);setExpanded(new Set());store.setScope(next);onNavigate(next,nextPane);
  };
  const openFile=async(r:Resource,targetScope=scope)=>{
    const file=store.fileFor(r.id);if(!file)return;
    store.setScope(targetScope);
    const current=store.view(targetScope);
    if(!store.storageBlocked)store.setView(targetScope,{selected:r.id,session:[r.id,...current.session.filter(x=>x!==r.id)].slice(0,40)});
    const target=store.app.workspace.getLeaf(false);await target.openFile(file);store.app.workspace.setActiveLeaf(target,{focus:false});
  };
  const createNote=(targetScope=scope,body="")=>new TextPrompt(store.app,tr("New note","新建笔记"),"",async name=>{
    const file=await store.createNote(name,targetScope,body);await openFile(store.resourceFor(file),targetScope);
  }).open();
  const createCollection=(parent?:string)=>new CollectionEditor(store,undefined,parent,next=>navigate(COLLECTION_SCOPE+next.id)).open();
  const importFiles=async(files:File[])=>{for(const file of files)await store.importFile(file,scope);new Notice(tr("Resources imported","资源已导入"));};
  const relation=(r:Resource,folder:CollectionRecord)=>{store.addMembers(folder.id,[r.id]);};
  const resourceMenu=(r:Resource,element:HTMLElement)=>showMenu(element,menu=>{
    addMenu(menu,tr("Open","打开"),"file",()=>openFile(r));
    addMenu(menu,tr("Rename display name","修改显示名称"),"pencil",()=>new TextPrompt(store.app,tr("Resource name","资源名称"),r.title||r.path,name=>store.renameResource(r.id,name)).open());
    addMenu(menu,tr("Add to folder or project","加入文件夹或项目"),"folder-plus",()=>new CollectionPicker(store,folder=>relation(r,folder)).open());
    if(c?.members.includes(r.id))addMenu(menu,tr("Remove from this folder","从当前文件夹移除"),"folder-minus",()=>store.removeMember(c.id,r.id));
    addMenu(menu,view.pinned.includes(r.id)?tr("Unpin","取消置顶"):tr("Pin","置顶"),"pin",()=>store.setView(scope,{pinned:view.pinned.includes(r.id)?view.pinned.filter(x=>x!==r.id):[...view.pinned,r.id]}));
    if(view.sort==="manual"){
      for(const [direction,label,icon] of [[-1,tr("Move up","上移"),"arrow-up"],[1,tr("Move down","下移"),"arrow-down"]] as const)addMenu(menu,label,icon,()=>{
        const visible=resources.map(r=>r.id),i=visible.indexOf(r.id),j=i+direction;if(i<0||j<0||j>=visible.length)return;const order=visibleResources(store.baseResources(scope),{...view,filter:"",kind:"all",descending:false}).map(r=>r.id),a=order.indexOf(r.id),b=order.indexOf(visible[j]!);if(a>=0&&b>=0){[order[a],order[b]]=[order[b]!,order[a]!];store.setView(scope,{order,descending:false});}
      });
    }
    if(r.kind==="note"&&c)addMenu(menu,tr("Set as folder homepage","设为文件夹首页"),"home",()=>store.setHome(c.id,r.id));
    if(r.kind==="note")addMenu(menu,tr("Set status","设置状态"),"list-checks",()=>new TextPrompt(store.app,tr("Status","状态"),String(r.properties.status??""),async status=>{
      const file=store.fileFor(r.id);if(file)await store.setProperty(file,"status",status);
    },true).open());
    if(r.kind!=="note")addMenu(menu,tr("Show referencing notes","查看引用笔记"),"link",()=>{
      const parents=store.references(r.id);if(!parents.length){new Notice(tr("No indexed references","暂无已索引引用"));return;}
      showMenu(element,m=>parents.forEach(p=>addMenu(m,p.title||p.path,"file-text",()=>openFile(p))));
    });
    addMenu(menu,tr("Copy resource link","复制资源链接"),"copy",async()=>{
      const file=store.fileFor(r.id);if(file)await navigator.clipboard.writeText(store.link(file,store.app.workspace.getActiveFile()?.path||"",r.kind!=="note"));
    });
    addMenu(menu,tr("Show physical file path","显示实际文件路径"),"info",()=>new Notice(r.path,6000));
    addMenu(menu,tr("Move actual file to trash","将实际文件移入回收站"),"trash-2",()=>new ConfirmPrompt(store.app,tr("Trash resource","移入回收站"),
      tr("This removes the actual file from every collection and may break references. Unreferenced files are never deleted automatically.","这将移除所有入口对应的实际文件，并可能导致引用失效。系统不会自动删除未引用文件。"),async()=>{const file=store.fileFor(r.id);if(file)await store.app.fileManager.trashFile(file);}).open());
  });
  const collectionMenu=(folder:CollectionRecord,element:HTMLElement)=>showMenu(element,menu=>{
    addMenu(menu,tr("Edit folder and rules","编辑文件夹及规则"),"settings",()=>new CollectionEditor(store,folder).open());
    addMenu(menu,tr("New subfolder or subproject","新建子文件夹或子项目"),"folder-plus",()=>createCollection(folder.id));
    addMenu(menu,tr("New homepage","新建首页"),"home",()=>new TextPrompt(store.app,tr("Homepage title","首页标题"),folder.title,async name=>{
      const body=folder.kind==="project"?tr("# Goals\n\n## Tasks\n\n- [ ] \n\n## Plan\n\n## Records\n","# 目标\n\n## 任务\n\n- [ ] \n\n## 计划\n\n## 记录\n"):"";
      const file=await store.createNote(name,COLLECTION_SCOPE+folder.id,body);store.setHome(folder.id,store.resourceFor(file).id);await openFile(store.resourceFor(file),COLLECTION_SCOPE+folder.id);
    }).open());
    addMenu(menu,tr("Choose existing homepage","选择已有首页"),"file-check",()=>new ResourcePicker(store,r=>store.setHome(folder.id,r.id),true).open());
    if(folder.home)addMenu(menu,tr("Clear homepage","取消首页"),"x",()=>store.setHome(folder.id,undefined));
    addMenu(menu,tr("Link another project or folder","关联其他项目或文件夹"),"link",()=>new CollectionPicker(store,other=>store.updateCollection(folder.id,{related:[...new Set([...folder.related,other.id])]}),folder.id).open());
    if(folder.related.length)addMenu(menu,tr("Clear linked projects","清除关联项目"),"unlink",()=>store.updateCollection(folder.id,{related:[]}));
    addMenu(menu,tr("Save editor session","保存编辑器会话"),"save",()=>store.captureSession(COLLECTION_SCOPE+folder.id));
    addMenu(menu,tr("Restore editor session","恢复编辑器会话"),"panels-top-left",async()=>{
      navigate(COLLECTION_SCOPE+folder.id);store.setScope(COLLECTION_SCOPE+folder.id);
      await store.restoreSession(COLLECTION_SCOPE+folder.id);
    });
    addMenu(menu,folder.archived?tr("Restore project","恢复项目"):tr("Archive project","归档项目"),folder.archived?"archive-restore":"archive",()=>{store.updateCollection(folder.id,{archived:!folder.archived});if(!folder.archived)navigate(ARCHIVED_SCOPE);});
    addMenu(menu,tr("Remove virtual folder","移除虚拟文件夹"),"trash-2",()=>new ConfirmPrompt(store.app,tr("Remove folder","移除文件夹"),tr("Only the virtual organization is removed. All real files and subfolders are kept.","仅移除虚拟组织关系；实际文件及子文件夹全部保留。"),()=>{store.removeCollection(folder.id);navigate(ROOT_SCOPE);}).open());
  });
  const renderTile=(r:Resource,depth=0,override:ViewMode=mode)=><ResourceTile store={store} r={r} mode={override} depth={depth} view={view} onOpen={()=>runWorkspace(()=>openFile(r))} onMenu={el=>resourceMenu(r,el)}
    expanded={expanded.has(r.id)} onExpand={["list","tree","summary"].includes(override)?()=>setExpanded(old=>{const next=new Set(old);if(next.has(r.id))next.delete(r.id);else next.add(r.id);return next;}):undefined}/>;
  const navigationRow=(id:string,label:string,icon:string,depth=0)=> <button key={id} className={"cw-nav-row"+(scope===id?" is-active":"")} style={{"--cw-depth":depth} as CSSProperties} onClick={()=>navigate(id)}><EditorIcon name={icon}/><span>{label}</span></button>;
  const tree=useMemo(()=>{
    const byParent=new Map<string,CollectionRecord[]>();
    const ids=new Set(activeCollections.map(c=>c.id));
    for(const folder of activeCollections){const parent=folder.parent&&ids.has(folder.parent)?folder.parent:"";const list=byParent.get(parent)||[];list.push(folder);byParent.set(parent,list);}
    for(const list of byParent.values())list.sort((a,b)=>a.title.localeCompare(b.title));
    const rows:{folder:CollectionRecord;depth:number;children:boolean}[]=[],visited=new Set<string>();
    const walk=(parent:string,depth:number)=>{for(const folder of byParent.get(parent)||[]){if(visited.has(folder.id))continue;visited.add(folder.id);const children=!!byParent.get(folder.id)?.length;rows.push({folder,depth,children});if(!closed.has(folder.id)&&depth<100)walk(folder.id,depth+1);}};
    walk("",0);return rows;
  },[activeCollections,closed]);
  const toggleSection=(key:string)=>setSection(old=>{const next=new Set(old);if(next.has(key))next.delete(key);else next.add(key);return next;});
  const propertyKeys=useMemo(()=>section.has("properties")?store.propertyKeys():[],[store,revision,section]);
  const tags=useMemo(()=>section.has("tags")?store.tags():[],[store,revision,section]);
  const physical=useMemo(()=>section.has("physical")?store.physicalFolders():[],[store,revision,section]);
  const sectionHeader=(key:string,label:string,icon:string)=> <button className="cw-nav-row cw-section" onClick={()=>toggleSection(key)}><EditorIcon name={section.has(key)?"chevron-down":"chevron-right"}/><EditorIcon name={icon}/><span>{label}</span></button>;
  return <div className={"cw-workspace"+(wide?" cw-wide":"")+(pane==="nav"?" cw-show-nav":" cw-show-list")} ref={ref}>
    <div className="cw-nav-pane">
      <div className="cw-pane-heading"><strong>{tr("Workspace","工作台")}</strong><IconButton icon="folder-plus" label={tr("New folder or project","新建文件夹或项目")} onClick={()=>createCollection(undefined)} disabled={store.storageBlocked}/></div>
      <div className="cw-nav-scroll">
        {navigationRow(ROOT_SCOPE,tr("All resources","全部资源"),"layers")}
        {navigationRow(RECENT_SCOPE,tr("Recent","最近打开"),"clock")}
        {navigationRow(UNREFERENCED_SCOPE,tr("Unreferenced attachments","未引用附件"),"paperclip")}
        <div className="cw-nav-divider">{tr("Organization","组织")}</div>
        {tree.map(({folder,depth,children})=><div key={folder.id} className={"cw-collection-row"+(scope===COLLECTION_SCOPE+folder.id?" is-active":"")} style={{"--cw-depth":depth} as CSSProperties}
          data-collection-id={folder.id} onDragOver={e=>{if(e.dataTransfer.types.includes(dragType)){e.preventDefault();e.dataTransfer.dropEffect="link";}}} onDrop={e=>{const id=e.dataTransfer.getData(dragType);if(id){e.preventDefault();runWorkspace(()=>store.addMembers(folder.id,[id]));}}}>
          {children?<IconButton icon={closed.has(folder.id)?"chevron-right":"chevron-down"} label={tr("Expand folder","展开文件夹")} onClick={()=>setClosed(old=>{const n=new Set(old);if(n.has(folder.id))n.delete(folder.id);else n.add(folder.id);return n;})}/>:<span className="cw-nav-spacer"/>}
          <button className="cw-collection-open" onClick={()=>navigate(COLLECTION_SCOPE+folder.id)}><EditorIcon name={collectionIcon(folder)}/><span>{folder.title}</span></button>
          <button className="clickable-icon cw-item-menu" aria-label={tr("Folder options","文件夹操作")} onClick={e=>collectionMenu(folder,e.currentTarget)}><EditorIcon name="ellipsis"/></button>
        </div>)}
        {sectionHeader("tags",tr("Tags","标签"),"tags")}
        {tags.map(tag=>navigationRow(TAG_SCOPE+tag,tag,"hash",1))}
        {sectionHeader("properties",tr("Properties","属性"),"list-tree")}
        {propertyKeys.map(key=><div className="cw-property-row" key={key}>{navigationRow(PROPERTY_SCOPE+key,key,"list-filter",1)}<IconButton icon="filter" label={tr("Filter property value","筛选属性值")} onClick={()=>new TextPrompt(store.app,key,"",v=>navigate(PROPERTY_SCOPE+key+"\u0000"+v),true).open()}/></div>)}
        {sectionHeader("physical",tr("Original folders","原始目录"),"hard-drive")}
        {physical.map(path=>navigationRow(PHYSICAL_SCOPE+path,path,"folder",1))}
        {navigationRow(ARCHIVED_SCOPE,tr("Archived","已归档"),"archive")}
      </div>
    </div>
    <div className="cw-list-pane" ref={listRef}>
      <div className="cw-pane-heading cw-list-heading">
        {!wide&&<IconButton icon="chevron-left" label={tr("Back to navigation","返回导航")} onClick={()=>navigate(scope,"nav")}/>}
        <strong title={title}>{title}</strong>
        {c&&<button className="clickable-icon cw-icon" aria-label={tr("Folder options","文件夹操作")} onClick={e=>collectionMenu(c,e.currentTarget)}><EditorIcon name="ellipsis"/></button>}
        <button className="clickable-icon cw-icon" aria-label={tr("Add resource","添加资源")} disabled={store.storageBlocked} onClick={e=>showMenu(e.currentTarget,menu=>{
          addMenu(menu,tr("New note","新建笔记"),"file-plus",()=>createNote());
          addMenu(menu,tr("New folder or project","新建文件夹或项目"),"folder-plus",()=>createCollection(c?.id));
          if(c)addMenu(menu,tr("Add existing resource","加入已有资源"),"link",()=>new ResourcePicker(store,r=>store.addMembers(c.id,[r.id])).open());
          addMenu(menu,tr("Import files","导入文件"),"upload",()=>input.current?.click());
        })}><EditorIcon name="plus"/></button>
        <input hidden ref={input} type="file" multiple onChange={e=>{const files=Array.from(e.currentTarget.files||[]);e.currentTarget.value="";if(files.length)runWorkspace(()=>importFiles(files));}}/>
      </div>
      {store.storageBlocked&&<div className="cw-warning">{tr("Workspace metadata could not be loaded. Files are read-only here until it is restored.","工作台元数据无法加载，恢复前此处仅浏览文件。")}</div>}
      {c?.home&&store.resources.get(c.home)?.available&&<button className="cw-home" onClick={()=>runWorkspace(()=>openFile(store.resources.get(c.home!)!))}><EditorIcon name="home"/><span>{store.resources.get(c.home)?.title}</span></button>}
      {c?.related.length? <div className="cw-related">{c.related.map(id=>store.collections.get(id)).filter((x):x is CollectionRecord=>!!x&&!x.deleted).map(other=><button key={other.id} onClick={()=>navigate(COLLECTION_SCOPE+other.id)}><EditorIcon name="link"/>{other.title}</button>)}</div>:null}
      {scope===ARCHIVED_SCOPE?<div className="cw-archive">{archiveCollections.map(folder=><div key={folder.id}><button onClick={()=>navigate(COLLECTION_SCOPE+folder.id)}><EditorIcon name={collectionIcon(folder)}/>{folder.title}</button><button className="clickable-icon" aria-label={tr("Folder options","文件夹操作")} onClick={e=>collectionMenu(folder,e.currentTarget)}><EditorIcon name="ellipsis"/></button></div>)}</div>:<>
      <div className="cw-search"><EditorIcon name="search"/><input aria-label={tr("Search resources","搜索资源")} placeholder={tr("Search resources","搜索资源")} value={view.filter} onChange={e=>update({filter:e.currentTarget.value})}/>{view.filter&&<IconButton icon="x" label={tr("Clear search","清除搜索")} onClick={()=>update({filter:""})}/>}</div>
      <div className="cw-list-tools">
        <select aria-label={tr("Display mode","展示方式")} value={mode} onChange={e=>{rememberScroll();update({mode:e.currentTarget.value as ViewMode,scroll:0});}}>{VIEW_MODES.map(m=><option key={m} value={m}>{tr(...viewLabels[m])}</option>)}</select>
        <select aria-label={tr("Sort resources","排序")} value={view.sort} onChange={e=>{const sort=e.currentTarget.value as SortMode;update({sort,...(sort==="manual"?{order:visibleResources(store.baseResources(scope),{...view,filter:"",kind:"all"}).map(r=>r.id)}:{})});}}>{Object.entries(sortLabels).map(([key,label])=><option value={key} key={key}>{tr(...label)}</option>)}</select>
        <IconButton icon={view.descending?"arrow-down-wide-narrow":"arrow-up-narrow-wide"} label={tr("Reverse sort","反转排序")} onClick={()=>update({descending:!view.descending})}/>
        <select aria-label={tr("Group resources","分组")} value={view.group} onChange={e=>update({group:e.currentTarget.value as GroupMode})}>{Object.entries(groupLabels).map(([key,label])=><option value={key} key={key}>{tr(...label)}</option>)}</select>
        <select aria-label={tr("Filter type","类型筛选")} value={view.kind} onChange={e=>update({kind:e.currentTarget.value as ViewConfig["kind"]})}>{kinds.map(([key,en,zh])=><option value={key} key={key}>{tr(en,zh)}</option>)}</select>
      </div>
      <div className="cw-count">{resources.length} {tr("resources","项资源")}{!store.initialized&&<span> · {tr("Loading organization","正在加载组织")}</span>}{scope===UNREFERENCED_SCOPE&&!store.referencesReady&&<span> · {tr("Indexing references","正在索引引用")}</span>}</div>
      <div className="cw-view-body" onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();e.dataTransfer.dropEffect="copy";}}} onDrop={e=>{const files=Array.from(e.dataTransfer.files);if(files.length){e.preventDefault();runWorkspace(()=>importFiles(files));}}}>
        {!resources.length?<div className="cw-empty"><EditorIcon name="folder-open"/><span>{tr("No matching resources","暂无匹配资源")}</span></div>:
          mode==="canvas"?<CanvasView resources={resources} view={view} update={update} render={r=>renderTile(r,0,"list")}/>:
          mode==="board"?<div className="cw-board">{Object.entries(resources.reduce<Record<string,Resource[]>>((groups,r)=>{const k=groupKey(r,view.group==="none"?"status":view.group);(groups[k]??=[]).push(r);return groups;},Object.create(null))).map(([group,items])=><div className="cw-board-column" key={group} onDragOver={e=>{if(e.dataTransfer.types.includes(dragType)&&(view.group==="none"||view.group==="status"))e.preventDefault();}} onDrop={e=>{const id=e.dataTransfer.getData(dragType),file=store.fileFor(id);if(file?.extension==="md"&&(view.group==="none"||view.group==="status")){e.preventDefault();runWorkspace(()=>store.setProperty(file,"status",group==="—"?"":group));}}}>
            <div className="cw-board-heading">{view.group==="type"?kindLabel(group):group} <span>{items.length}</span></div>
            <VirtualRows units={makeUnits(items,"summary",{...view,group:"none"},1,store,new Set())} render={r=>renderTile(r,0,"summary")}/>
          </div>)}</div>:
          <VirtualRows key={scope+":"+mode} units={units} initial={view.scroll} columns={columns} render={renderTile} onScrollPosition={onScrollPosition}
            header={mode==="table"?<div className="cw-table-header"><span>{tr("Name","名称")}</span><span>{tr("Type","类型")}</span><span>{tr("Modified","修改时间")}</span><span>{tr("Tags","标签")}</span></div>:undefined}/>}
      </div>
      </>}
    </div>
  </div>;
}
