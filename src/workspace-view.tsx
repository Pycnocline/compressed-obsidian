import {domInstance} from "./dom-types";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {NoteTagsPanel} from "./workspace-note-tags";
import { partitionToolbar,type ToolbarAction } from "./workspace-toolbar";
import { initialRowMetrics,resourceRowHeight,type RowMetrics } from "./workspace-row-height";
import { orderedIds,replaceOrderSubset,treeOrder } from "./manual-order";
import { ReorderHandle,useReorderDrag } from "./reorder-drag";
import { installSwipeBack } from "./swipe-back";
import {createPhysicalUntitled,openCreatedNote,noteCreation} from "./note-creation";
import {dayKey} from "./dashboard-model";
import {installWorkspaceLongPress} from "./workspace-long-press";
import {PhysicalFiles,PhysicalFolderPicker,PhysicalNamePrompt,protectedPhysical} from "./workspace-physical";
import { linkService } from "./link/main";
import { parseShortcut } from "./link/shortcut";
import { openDocumentResource } from "./document-view";
import {externalOpenLabel,openExternalFile} from "./external-file";
import { ItemView, Menu, Notice, Platform, TFile, TFolder, setTooltip, type WorkspaceLeaf } from "obsidian";
import { createRoot, type Root } from "react-dom/client";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type PointerEvent, type ReactNode } from "react";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";
import { groupKey, VIEW_MODES, visibleResources, validTitle, isMetadata, survivingCollection, defaultProject, PROJECT_STATUSES, type ProjectStatus, type CollectionRecord, type GroupMode, type Resource, type SortMode, type ViewConfig, type ViewMode } from "./workspace-model";
import { ARCHIVED_SCOPE, COLLECTION_SCOPE, PHYSICAL_SCOPE, PROPERTY_SCOPE, RECENT_SCOPE, ROOT_SCOPE, TAG_SCOPE, UNREFERENCED_SCOPE, RESOURCE_DRAG_TYPE, TAG_DRAG_TYPE, SHORTCUT_SCOPE, UNTAGGED_SCOPE, WorkspaceStore } from "./workspace-store";
import { AppearancePanel, ViewOptionsPanel, CollectionEditor, CollectionPicker, ConfirmPrompt, kindLabel, kinds, ResourcePicker, runWorkspace } from "./workspace-dialogs";

const dateFormatter = new Intl.DateTimeFormat();

export const WORKSPACE_VIEW = "compressed-workspace";
const dragType = RESOURCE_DRAG_TYPE;
const memberDragType="application/x-compressed-membership";
const viewLabels: Record<ViewMode,[string,string]> = {
  tree:["Tree","树形"],list:["Compact list","紧凑列表"],summary:["Summary list","摘要列表"],cards:["Cards","卡片"],gallery:["Gallery","图库"],table:["Table","表格"],board:["Board","看板"],timeline:["Timeline","时间线"],canvas:["Canvas","自由画布"]
};
const sortLabels:Record<SortMode,[string,string]>={name:["Name","名称"],modified:["Modified","修改时间"],created:["Created","创建时间"],type:["Resource type","资源类型"],manual:["Manual ordering","手动排列"]};
const groupLabels:Record<GroupMode,[string,string]>={none:["No grouping","不分组"],type:["Type","类型"],date:["Date","日期"],status:["Status","状态"],tag:["Tag","标签"],folder:["Folder","目录"],property:["Property","属性"]};
const typeIcons:Record<Resource["kind"],string>={note:"file-text",image:"image",video:"film",audio:"music",pdf:"file-type",other:"file"};
const resourceIcon=(r:Resource)=>r.icon||(r.extension==="link"?"link":typeIcons[r.kind]);
const collectionIcon=(c:CollectionRecord)=>c.icon||(c.kind==="project"?"briefcase-business":c.kind==="query"?"filter":"folder");

function IconButton({icon,label,onClick,disabled=false,extra="",expanded}: {icon:string;label:string;onClick:()=>void;disabled?:boolean;extra?:string;expanded?:boolean}){
  return <button type="button" className={"clickable-icon cw-icon "+extra} aria-label={label} aria-expanded={expanded} title={label} disabled={disabled} onClick={onClick}><EditorIcon name={icon}/></button>;
}
/** Keep the native input DOM in control of its caret and IME composition.
 * The store only receives committed text, never interim phonetic input. */
function ResourceSearch({value,commit,disabled,fullSearch}:{value:string;commit:(value:string)=>void;disabled:boolean;fullSearch?: (query:string)=>void}){
  const input=useRef<HTMLInputElement>(null),composing=useRef(false),applied=useRef(value);
  useLayoutEffect(()=>{
    if(composing.current)return;
    applied.current=value;
    const el=input.current;
    if(el&&el.value!==value){
      const start=el.selectionStart,end=el.selectionEnd,direction=el.selectionDirection;
      el.value=value;
      if(el.ownerDocument.activeElement===el&&start!==null&&end!==null)el.setSelectionRange(Math.min(start,value.length),Math.min(end,value.length),direction??undefined);
    }
  },[value]);
  const apply=(next:string)=>{
    if(disabled||next===applied.current)return;
    applied.current=next;commit(next);
  };
  return <div className="cw-search"><EditorIcon name="search"/>
    <input ref={input} type="text" aria-label={tr("Search resources","搜索资源")} placeholder={tr("Filter current list","筛选当前列表")} defaultValue={value} disabled={disabled}
      onCompositionStart={()=>{composing.current=true;}}
      onCompositionEnd={e=>{composing.current=false;apply(e.currentTarget.value);}}
      onInput={e=>{if(!composing.current&&!(e.nativeEvent).isComposing)apply(e.currentTarget.value);}}
      onKeyDown={e=>e.stopPropagation()} onKeyUp={e=>e.stopPropagation()}/>
    {fullSearch&&<IconButton icon="file-search" label={tr("Full-text search","全文搜索")} extra="cw-full-search" disabled={disabled} onClick={()=>fullSearch(input.current?.value??value)}/>}
    {value&&<IconButton icon="x" label={tr("Clear search","清除搜索")} disabled={disabled} onClick={()=>{composing.current=false;if(input.current)input.current.value="";apply("");}}/>}
  </div>;
}
/** Obsidian's floating menu on touch may adjust scroll during touchend,
 * before Chromium dispatches the compatibility mouse click. Keep the
 * intended item identity from touchstart, while leaving scrolling native. */
function stabilizeMenuTaps(root:HTMLElement){
  let tap:{id:number;item:HTMLElement;x:number;y:number;moved:boolean}|undefined;
  const start=(e:TouchEvent)=>{
    tap=undefined;if(e.touches.length!==1)return;
    const item=(e.target as Element|null)?.closest<HTMLElement>(".menu-item");
    if(!item||item.classList.contains("is-disabled")||item.classList.contains("is-label"))return;
    const t=e.touches[0]!;tap={id:t.identifier,item,x:t.clientX,y:t.clientY,moved:false};
  };
  const move=(e:TouchEvent)=>{
    if(!tap)return;
    const t=Array.from(e.touches).find(t=>t.identifier===tap!.id);
    if(!t||e.touches.length!==1||Math.hypot(t.clientX-tap.x,t.clientY-tap.y)>9)tap.moved=true;
  };
  const end=(e:TouchEvent)=>{
    const current=tap;tap=undefined;
    if(!current||current.moved||!current.item.isConnected||!e.cancelable)return;
    const t=Array.from(e.changedTouches).find(t=>t.identifier===current.id);
    if(!t||Math.hypot(t.clientX-current.x,t.clientY-current.y)>9)return;
    e.preventDefault();e.stopImmediatePropagation();current.item.click();
  };
  const cancel=()=>{tap=undefined;};
  root.addEventListener("touchstart",start,{capture:true,passive:true});
  root.addEventListener("touchmove",move,{capture:true,passive:true});
  root.addEventListener("touchend",end,{capture:true,passive:false});
  root.addEventListener("touchcancel",cancel,true);
  return()=>{root.removeEventListener("touchstart",start,true);root.removeEventListener("touchmove",move,true);root.removeEventListener("touchend",end,true);root.removeEventListener("touchcancel",cancel,true);};
}
function showMenu(element:HTMLElement,build:(menu:Menu)=>void){
  const doc=element.ownerDocument,before=new Set(doc.querySelectorAll(".menu"));
  const menu=new Menu();menu.setUseNativeMenu(false);build(menu);
  const rect=element.getBoundingClientRect();menu.showAtPosition({x:rect.left,y:rect.bottom},doc);
  const root=[...doc.querySelectorAll<HTMLElement>(".menu")].reverse().find(e=>!before.has(e));
  if(root){root.classList.add("cw-workspace-menu");const release=stabilizeMenuTaps(root);menu.onHide(release);}
}
function addMenu(menu:Menu,title:string,icon:string,action:()=>unknown,disabled=false){
  menu.addItem(item=>item.setTitle(title).setIcon(icon).setWarning(icon==="trash-2"||icon==="trash").setDisabled(disabled).onClick(()=>runWorkspace(action)));
}
type LayoutMode="auto"|"single"|"double";
const LAYOUT_KEY="compressed-workspace-layout";
const validLayout=(value:unknown):value is LayoutMode=>value==="auto"||value==="single"||value==="double";
const layoutLabels:Record<LayoutMode,[string,string]>={auto:["Automatic layout","自动布局"],single:["Single column","单栏"],double:["Two columns","双栏"]};
const layoutIcons:Record<LayoutMode,string>={auto:"columns-2",single:"panel-top",double:"panel-left"};
const viewIcons:Record<ViewMode,string>={tree:"list-tree",list:"list",summary:"align-left",cards:"layout-grid",gallery:"images",table:"table",board:"kanban",timeline:"calendar-clock",canvas:"workflow"};
const sortIcons:Record<SortMode,string>={name:"text",modified:"calendar-clock",created:"calendar-plus",type:"file-type",manual:"list-ordered"};
const groupIcons:Record<GroupMode,string>={none:"x",type:"file-type",date:"calendar",status:"list-checks",tag:"tags",folder:"folder",property:"list-filter"};
function menuLabel(menu:Menu,label:string){menu.addItem(item=>item.setTitle(label).setIsLabel(true));}
function menuChoice(menu:Menu,label:string,icon:string,checked:boolean,action:()=>unknown,disabled=false){
  menu.addItem(item=>item.setTitle(label).setIcon(icon).setChecked(checked).setDisabled(disabled).onClick(()=>runWorkspace(action)));
}
interface HeaderAction {
  id:ToolbarAction;label:string;icon:string;title?:string;extra?:string;active?:boolean;checked?:boolean;disabled?:boolean;
  data?:Record<string,string|boolean>;run?:()=>unknown;build?:(menu:Menu,anchor:HTMLElement)=>void;
}
function HeaderActions({actions,pinned,width,mobile,back=false,label,scope}:{actions:HeaderAction[];pinned:readonly ToolbarAction[];width:number;mobile:boolean;back?:boolean;label:string;scope:"nav"|"list"}){
  // Header padding, title's minimum space, required back button, and the
  // exact control width + flex gap match the scoped CSS below.
  const narrow=width<=265,slot=mobile?(narrow?30:36):(narrow?26:28);
  const capacity=Math.max(1,Math.floor((width-(scope==="nav"?14:(narrow?8:16))-(scope==="nav"?32:52)-(back?slot:0))/slot));
  const {external,overflow}=partitionToolbar(actions.map(a=>a.id),pinned,capacity);
  const map=new Map(actions.map(a=>[a.id,a]));
  const launch=(a:HeaderAction,anchor:HTMLElement)=>{
    if(a.disabled)return;
    if(a.build)showMenu(anchor,menu=>a.build!(menu,anchor));
    else if(a.run)runWorkspace(a.run);
  };
  return <>
    {external.map(id=>{const a=map.get(id)!;return <button key={id} type="button" className={"clickable-icon cw-icon cw-header-action "+(a.extra||"")+(a.active?" is-active":"")} data-cw-action-id={id} {...a.data}
      aria-label={a.label} aria-pressed={a.checked} title={a.title||a.label} disabled={a.disabled} onClick={e=>launch(a,e.currentTarget)}><EditorIcon name={a.icon}/></button>;})}
    {!!overflow.length&&<button type="button" className="clickable-icon cw-icon cw-header-action cw-header-more" data-cw-header-more={scope} aria-label={label} title={label} onClick={e=>{
      const anchor=e.currentTarget;
      showMenu(anchor,menu=>{
        for(const id of overflow){const a=map.get(id)!;
          const fragment=anchor.ownerDocument.createDocumentFragment(),span=anchor.ownerDocument.createElement("span");span.dataset.cwActionId=id;span.textContent=a.label;fragment.append(span);
          menu.addItem(item=>item.setTitle(fragment).setIcon(a.icon).setDisabled(!!a.disabled).setChecked(a.checked??null).onClick(()=>{
            // Close the parent menu before opening the next native menu;
            // keep the anchor mounted in the toolbar, not the disposed item.
            if(a.build){
              const parent=span.closest(".menu"),win=anchor.ownerDocument.defaultView;
              // A mobile sheet remains mounted while its exit animation runs.
              // Wait for its removal rather than creating a second visible menu.
              if(win){const start=win.performance.now();const next=()=>{
                if(!anchor.isConnected)return;
                if(parent?.isConnected&&parent.getBoundingClientRect().height>0&&win.performance.now()-start<1500){win.requestAnimationFrame(next);return;}
                launch(a,anchor);
              };win.requestAnimationFrame(next);}
            }
            else if(a.run)runWorkspace(a.run);
          }));
        }
      });
    }}><EditorIcon name="ellipsis"/></button>}
  </>;
}
function useRowMetrics(){
  const ref=useRef<HTMLDivElement>(null),[metrics,setMetrics]=useState(initialRowMetrics);
  useLayoutEffect(()=>{
    const node=ref.current;if(!node)return;
    const update=()=>{
      const sizes=Array.from(node.children).map(el=>el.getBoundingClientRect().height);
      if(sizes.length!==4||sizes.some(h=>h<=0))return;
      const next={title:sizes[0]!,preview:sizes[1]!,meta:sizes[2]!,control:sizes[3]!};
      setMetrics(old=>Object.keys(next).every(k=>old[k as keyof RowMetrics]===next[k as keyof RowMetrics])?old:next);
    };
    const ro=new ResizeObserver(update);for(const el of Array.from(node.children))ro.observe(el);update();return()=>ro.disconnect();
  },[]);
  return [ref,metrics] as const;
}
function useSize<T extends HTMLElement>(layoutKey?: string) {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setSize(s => s.width === el.clientWidth && s.height === el.clientHeight ? s : { width: el.clientWidth, height: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A React-driven single/double-pane switch changes widths in the same
  // commit. Measure before paint when layoutKey changes without forcing layout on scroll ticks.
  useLayoutEffect(() => {
    if (layoutKey === undefined) return;
    const el = ref.current;
    if (!el) return;
    const width = el.clientWidth, height = el.clientHeight;
    setSize(s => s.width === width && s.height === height ? s : { width, height });
  }, [layoutKey]);
  return [ref, size] as const;
}
function ResourceSummary({store,r}: {store:WorkspaceStore;r:Resource}){
  const [summary,setSummary]=useState("");
  useEffect(()=>{let alive=true;setSummary("");void store.summary(r).then(s=>{if(alive)setSummary(s);}).catch(()=>{});return()=>{alive=false;};},[store,r.id,r.modified]);
  return <span className="cw-summary">{summary||r.extension.toUpperCase()}</span>;
}
function useShortcutCover(store:WorkspaceStore,r:Resource){
  const [cover,setCover]=useState<string>();
  useEffect(()=>{
    let alive=true;setCover(undefined);if(r.extension!=="link")return;
    const file=store.fileFor(r.id);if(!file||file.stat.size>131072)return;
    void store.app.vault.cachedRead(file).then(raw=>{
      const path=parseShortcut(raw).cover,source=path?store.app.vault.getFileByPath(path):null;
      if(alive&&source)setCover(store.app.vault.getResourcePath(source));
    }).catch(()=>{});
    return()=>{alive=false;};
  },[store,r.id,r.modified,r.extension]);
  return cover;
}
function ResourceThumbnail({store,r,compact=false}: {store:WorkspaceStore;r:Resource;compact?:boolean}){
  const image=r.kind==="note"?store.children(r.id).find(x=>x.kind==="image"):r;
  const file=image?store.fileFor(image.id):null;
  const cover=useShortcutCover(store,r);
  const src=cover||(image?.kind==="image"&&file?store.app.vault.getResourcePath(file):undefined);
  const [failed,setFailed]=useState(false);
  useEffect(()=>setFailed(false),[src]);
  return <span className={compact?"cw-shortcut-thumbnail":"cw-thumbnail"}>{src&&!failed?<img src={src} alt="" loading="lazy" decoding="async" onError={()=>setFailed(true)}/>:<EditorIcon name={resourceIcon(r)}/>}</span>;
}
type InlineEdit={where:"resource"|"collection"|"pane";id?:string;label:string;initial:string;allowEmpty?:boolean;apply:(value:string)=>unknown};
function InlineField({edit,close,compact=false}:{edit:InlineEdit;close:()=>void;compact?:boolean}){
  const input=useRef<HTMLInputElement>(null),finished=useRef(false);
  useLayoutEffect(()=>{input.current?.focus({preventScroll:true});input.current?.select();},[]);
  const submit=(commit:boolean)=>{
    if(finished.current)return;
    const next=(input.current?.value??edit.initial).trim();
    if(commit&&!edit.allowEmpty&&!validTitle(next)){if(compact){finished.current=true;close();}else{new Notice(tr("Enter a valid name.","请输入有效名称。"));input.current?.focus();}return;}
    finished.current=true;close();if(commit)runWorkspace(()=>edit.apply(next));
  };
  return <div className={"cw-inline-field"+(compact?" cw-inline-compact":"")} onClick={e=>e.stopPropagation()} onContextMenu={e=>e.stopPropagation()}>
    {!compact&&<label>{edit.label}</label>}
    <div className="cw-inline-controls"><input ref={input} type="text" aria-label={edit.label} placeholder={edit.label} maxLength={240} defaultValue={edit.initial} onBlur={e=>{
      // Closing the native menu can briefly focus the document instead of another control.
      if(compact&&(e.currentTarget.value!==edit.initial||(e.relatedTarget&&e.relatedTarget!==e.currentTarget.ownerDocument.body)))submit(true);
    }} onKeyDownCapture={e=>{e.stopPropagation();if(e.nativeEvent.isComposing||e.key==="Process")return;if(e.key==="Enter"||e.key==="Escape"){e.preventDefault();submit(e.key==="Enter");}}} enterKeyHint="done"/>
    {!compact&&<><button type="button" className="cw-icon" aria-label={tr("Apply","应用")} onMouseDown={e=>e.preventDefault()} onClick={()=>submit(true)}><EditorIcon name="check"/></button><button type="button" className="cw-icon" aria-label={tr("Cancel","取消")} onMouseDown={e=>e.preventDefault()} onClick={()=>submit(false)}><EditorIcon name="x"/></button></>}</div>
  </div>;
}
/** Accept only the dedicated workspace tag payload on a writable Markdown
 * resource. Never route a tag drag through attachment import or resource
 * move/link handling. Check the current setting again at drop time. */
function tagDropHandlers(store:WorkspaceStore,id:string|undefined){
  const eligible=(e:DragEvent<HTMLElement>)=>!!id&&store.tagDragEnabled&&!store.storageBlocked&&e.dataTransfer.types.includes(TAG_DRAG_TYPE)&&store.fileFor(id)?.extension==="md";
  const reset=(e:DragEvent<HTMLElement>)=>e.currentTarget.classList.remove("cw-tag-drop-target");
  return {
    onDragOver:(e:DragEvent<HTMLElement>)=>{if(!eligible(e))return;e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect="copy";e.currentTarget.classList.add("cw-tag-drop-target");},
    onDragLeave:(e:DragEvent<HTMLElement>)=>{if(!(domInstance(e.relatedTarget,Node))||!e.currentTarget.contains(e.relatedTarget))reset(e);},
    onDrop:(e:DragEvent<HTMLElement>)=>{
      reset(e);if(!eligible(e))return;
      e.preventDefault();e.stopPropagation();const tag=e.dataTransfer.getData(TAG_DRAG_TYPE);
      // A stale or external payload cannot invent a different tag.
      if(tag&&store.tags().includes(tag))runWorkspace(()=>store.addTag(id!,tag));
    },
  };
}
const tagLabel=(tag:string)=>tag.replace(/^#+/,"");
const ResourceTile = memo(function ResourceTile({store,r,mode,view,selected,title,tagDragEnabled,attachmentKey,onOpen,depth=0,expanded,onExpand,edit,closeEdit,sourceCollection}:{
  store:WorkspaceStore;r:Resource;mode:ViewMode;view:ViewConfig;selected:boolean;title:string;tagDragEnabled:boolean;attachmentKey:string;onOpen:(r:Resource)=>void;
  depth?:number;expanded?:boolean;onExpand?:(id:string)=>void;edit?:InlineEdit;closeEdit:()=>void;sourceCollection?:string;
}){
  const detail=mode==="summary"||mode==="cards";
  const attachments=r.kind==="note"&&attachmentKey?store.children(r.id).filter(x=>!x.archived):[];
  const image=mode==="gallery"||mode==="cards"||(mode==="summary"&&view.showImages&&(r.kind==="image"||attachments.some(x=>x.kind==="image")));
  const children=attachments.length;
  const hasMeta=view.showDate||!!r.tasks?.total||view.showTags&&r.tags.length>0;
  const attachmentMarker=mode==="list"&&children>0;
  const attachmentLabel=attachmentMarker?[children+" "+tr(children===1?"attachment":"attachments","个附件"),...attachments.map(a=>store.displayTitle(a))].join("\n"):"";
  // The marker uses only Obsidian's tooltip; the note title is a separate
  // sibling so neither the native title nor another tooltip is inherited.
  const attachmentTip=useCallback((el:HTMLSpanElement|null)=>{if(el)setTooltip(el,attachmentLabel,{placement:"top",classes:["cw-attachment-tooltip"]});},[attachmentLabel]);
  const dropProps=tagDragEnabled&&r.kind==="note"?tagDropHandlers(store,r.id):{};
  return <div className={"cw-resource cw-resource-"+mode+(selected?" is-active":"")} data-resource-id={r.id} data-resource-kind={r.kind} {...dropProps}
    style={{"--cw-depth":depth,"--cw-custom-color":r.color,"--cw-custom-background":r.backgroundColor,"--cw-title-lines":view.titleLines,"--cw-preview-lines":view.previewLines} as CSSProperties} draggable={!Platform.isMobile}
    onDragStart={event=>{event.dataTransfer.setData(dragType,r.id);if(sourceCollection)event.dataTransfer.setData(memberDragType,sourceCollection);event.dataTransfer.effectAllowed="all";}}>
    {mode==="tree"&&depth===0&&(onExpand&&children>0?<IconButton icon={expanded?"chevron-down":"chevron-right"} label={tr("Referenced attachments","引用附件")} expanded={!!expanded} onClick={()=>onExpand(r.id)}/>:<span className="cw-resource-tree-spacer"/>)}
    {mode==="summary"&&onExpand&&children>0&&<IconButton icon={expanded?"chevron-down":"chevron-right"} label={tr("Referenced attachments","引用附件")} onClick={()=>onExpand(r.id)}/>}
    {edit?<div className="cw-resource-open cw-resource-editing"><span className="cw-custom-icon"><EditorIcon name={resourceIcon(r)}/></span><InlineField edit={edit} close={closeEdit} compact/></div>:<button className="cw-resource-open" title={attachmentMarker?undefined:title} onClick={()=>onOpen(r)}>
      {image?<ResourceThumbnail store={store} r={r}/>:r.extension==="link"?<ResourceThumbnail store={store} r={r} compact/>:<span className="cw-custom-icon"><EditorIcon name={resourceIcon(r)}/></span>}
      <span className="cw-resource-text"><span className="cw-resource-title" title={attachmentMarker?title:undefined}>{title}</span>
        {detail&&view.previewLines>0&&<ResourceSummary store={store} r={r}/>}
        {(detail||mode==="timeline")&&hasMeta&&<span className="cw-resource-meta">{view.showDate&&<span>{dateFormatter.format(r.modified)}</span>}{r.tasks&&r.tasks.total>0&&<span className="cw-task-progress">{r.tasks.done}/{r.tasks.total}</span>}{view.showTags&&r.tags.slice(0,3).map(tag=><span key={tag} className="cw-tag-chip">{tag}</span>)}</span>}

      </span>
      {mode==="table"&&<><span className="cw-table-type">{kindLabel(r.kind)}</span><span className="cw-table-date">{dateFormatter.format(r.modified)}</span><span className="cw-table-tags">{r.tags.join(" ")||"—"}</span></>}
      {attachmentMarker&&<span className="cw-attachment-marker" role="img" aria-label={attachmentLabel} ref={attachmentTip}><EditorIcon name="paperclip"/></span>}
      {view.pinned.includes(r.id)&&<span className="cw-pin"><EditorIcon name="pin"/></span>}
    </button>}
  </div>;
});
type Unit={key:string;height:number;items?:{resource:Resource;depth:number}[];heading?:string};
function calcVirtualRange(scrollTop:number,height:number,offsets:number[],count:number){
  const startAt=(y:number)=>{let l=0,r=count;while(l<r){const m=(l+r)>>1;if(offsets[m+1]!<y)l=m+1;else r=m;}return l;};
  const first=startAt(Math.max(0,scrollTop-320));
  const last=Math.min(count,startAt(scrollTop+Math.max(height,200)+320)+1);
  return {first,last};
}
/** Row virtualization supports variable section heights and responsive grids.
 * Text summaries and image resources are mounted only in the visible window. */
function VirtualRows({units,initial=0,columns=1,onScrollPosition,render,header}:{
  units:Unit[];initial?:number;columns?:number;onScrollPosition?:(value:number)=>void;
  render:(resource:Resource,depth:number)=>ReactNode;header?:ReactNode;
}){
  const [ref,size]=useSize<HTMLDivElement>();
  const scrollTopRef=useRef(initial);
  const scrollRafRef=useRef<number|undefined>(undefined);
  const offsets=useMemo(()=>{const result=[0];for(const unit of units)result.push(result[result.length-1]!+unit.height);return result;},[units]);
  const offsetsRef=useRef(offsets);offsetsRef.current=offsets;
  const heightRef=useRef(size.height);heightRef.current=size.height;
  const countRef=useRef(units.length);countRef.current=units.length;
  const [,setRange]=useState(()=>calcVirtualRange(initial,0,offsets,units.length));
  useLayoutEffect(()=>{
    if(ref.current){
      ref.current.scrollTop=initial;
      scrollTopRef.current=ref.current.scrollTop;
      const next=calcVirtualRange(scrollTopRef.current,ref.current.clientHeight||heightRef.current,offsetsRef.current,countRef.current);
      setRange(prev=>prev.first===next.first&&prev.last===next.last?prev:next);
    }
  },[]);
  useEffect(()=>()=>{if(scrollRafRef.current!==undefined){window.cancelAnimationFrame(scrollRafRef.current);scrollRafRef.current=undefined;}},[]);
  const {first,last}=calcVirtualRange(scrollTopRef.current,size.height,offsets,units.length);
  const scheduleRange=()=>{
    if(scrollRafRef.current!==undefined)return;
    scrollRafRef.current=window.requestAnimationFrame(()=>{
      scrollRafRef.current=undefined;
      const next=calcVirtualRange(scrollTopRef.current,heightRef.current,offsetsRef.current,countRef.current);
      setRange(prev=>prev.first===next.first&&prev.last===next.last?prev:next);
    });
  };
  return <div ref={ref} className="cw-virtual-scroll" onScroll={e=>{const y=e.currentTarget.scrollTop;scrollTopRef.current=y;onScrollPosition?.(y);scheduleRange();}}>
    {header}
    <div className="cw-virtual-surface" style={{height:offsets[offsets.length-1]}}>
      {units.slice(first,last).map((unit,i)=><div key={unit.key} className={"cw-virtual-unit"+(unit.heading!==undefined?" cw-group-heading":"")} style={{top:offsets[first+i],height:unit.height,gridTemplateColumns:"repeat("+columns+",minmax(0,1fr))"}}>
        {unit.heading!==undefined?<span>{unit.heading}</span>:unit.items?.map(({resource,depth})=><div key={resource.id+":"+depth} className="cw-tile-cell">{render(resource,depth)}</div>)}
      </div>)}
    </div>
  </div>;
}
function makeUnits(resources:Resource[],mode:ViewMode,view:ViewConfig,columns:number,store:WorkspaceStore,expanded:Set<string>,metrics:RowMetrics):Unit[]{
  const rows:Unit[]=[];
  const height=resourceRowHeight(mode,view,metrics);
  const group=mode==="timeline"?"date":view.group;
  const groups=new Map<string,Resource[]>();
  for(const r of resources){const key=groupKey(r,group,view.propertyKey);const list=groups.get(key);if(list)list.push(r);else groups.set(key,[r]);}
  let entries=[...groups.entries()];if(mode==="timeline")entries=entries.sort(([a],[b])=>b.localeCompare(a));
  for(const [key,list] of entries){
    if(key)rows.push({key:"heading:"+key,height:32,heading:group==="type"?kindLabel(key):key});
    const items:{resource:Resource;depth:number}[]=[];
    for(const r of list){
      items.push({resource:r,depth:0});
      if((mode==="tree"||mode==="summary")&&expanded.has(r.id)){
        for(const child of store.children(r.id).filter(x=>!x.archived))items.push({resource:child,depth:1});
      }
    }
    for(let i=0;i<items.length;i+=columns){
      const chunk=items.slice(i,i+columns);
      rows.push({key:key+":"+i+":"+items[i]?.resource.id,height,items:chunk});
    }
  }
  return rows;
}
function CanvasView({resources,view,update,render}:{
  resources:Resource[];view:ViewConfig;update:(patch:Partial<ViewConfig>)=>void;render:(r:Resource)=>ReactNode
}){
  const [ref,size]=useSize<HTMLDivElement>();const [scroll,setScroll]=useState({x:0,y:0});
  const scrollPosRef=useRef({x:0,y:0});
  const scrollRafRef=useRef<number|undefined>(undefined);
  useEffect(()=>()=>{if(scrollRafRef.current!==undefined){window.cancelAnimationFrame(scrollRafRef.current);scrollRafRef.current=undefined;}},[]);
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
  return <div className="cw-canvas-scroll" ref={ref} onScroll={e=>{scrollPosRef.current={x:e.currentTarget.scrollLeft,y:e.currentTarget.scrollTop};if(scrollRafRef.current===undefined){scrollRafRef.current=window.requestAnimationFrame(()=>{scrollRafRef.current=undefined;const next=scrollPosRef.current;setScroll(prev=>prev.x===next.x&&prev.y===next.y?prev:next);});}}}>
    <div className="cw-canvas-surface" style={{width,height}}>
      {visible.map(p=><div key={p.r.id} className="cw-canvas-node" style={{left:drag?.id===p.r.id?drag.x:p.x,top:drag?.id===p.r.id?drag.y:p.y,width:nodeWidth,height:nodeHeight}}>
        <button className="cw-canvas-handle" aria-label={tr("Move resource","移动资源")} onPointerDown={e=>begin(e,p)} onPointerMove={move} onPointerUp={e=>finish(e,true)} onPointerCancel={e=>finish(e,false)}><EditorIcon name="grip-horizontal"/></button>
        {render(p.r)}
      </div>)}
    </div>
  </div>;
}
function useTreeMotion(ref: {current:HTMLElement|null},selector:string){
  type Snapshot={rect:DOMRect;clone:HTMLElement};
  const pending=useRef<Map<string,Snapshot>|null>(null);
  const running=useRef<Animation[]>([]);
  const ghosts=useRef<HTMLElement[]>([]);
  const clear=()=>{for(const a of running.current)a.cancel();running.current=[];for(const e of ghosts.current)e.remove();ghosts.current=[];};
  const capture=()=>{
    const root=ref.current;if(!root||root.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    clear();
    const bounds=root.getBoundingClientRect(),rows=new Map<string,Snapshot>();
    for(const el of root.querySelectorAll<HTMLElement>(selector)){
      const rect=el.getBoundingClientRect(),key=el.dataset.motionKey||el.dataset.collectionId||el.dataset.navId||el.dataset.path||el.dataset.shortcutId||el.dataset.section;
      if(!key||!rect.height||rect.bottom<bounds.top||rect.top>bounds.bottom)continue;
      rows.set(key,{rect,clone:el.cloneNode(true) as HTMLElement});
    }
    pending.current=rows;
  };
  useLayoutEffect(()=>{
    const old=pending.current,root=ref.current;pending.current=null;if(!old||!root)return;
    const bounds=root.getBoundingClientRect(),options={duration:180,easing:"cubic-bezier(.2,.75,.25,1)"};
    for(const el of root.querySelectorAll<HTMLElement>(selector)){
      const key=el.dataset.motionKey||el.dataset.collectionId||el.dataset.navId||el.dataset.path||el.dataset.shortcutId||el.dataset.section;
      const rect=el.getBoundingClientRect();if(!key||!rect.height)continue;
      const before=old.get(key);old.delete(key);
      if(rect.bottom<bounds.top||rect.top>bounds.bottom)continue;
      if(before){const dy=before.rect.top-rect.top;if(Math.abs(dy)>1)running.current.push(el.animate([{transform:`translateY(${dy}px)`},{transform:"translateY(0)"}],options));}
      else running.current.push(el.animate([{opacity:0,transform:"translateY(-5px)"},{opacity:1,transform:"translateY(0)"}],options));
    }
    for(const {rect,clone} of old.values()){
      // Clamp to the scrolling viewport. A removed row never covers the
      // calendar, toolbar or other pane and cannot receive input.
      const top=Math.max(bounds.top,rect.top),bottom=Math.min(bounds.bottom,rect.bottom);
      if(bottom<=top)continue;
      const layer=root.ownerDocument.createElement("div");layer.className="cw-tree-exit-ghost";
      layer.inert=true;layer.setAttribute("aria-hidden","true");
      Object.assign(layer.style,{position:"absolute",top:(top-bounds.top+root.scrollTop)+"px",left:(rect.left-bounds.left+root.scrollLeft)+"px",width:rect.width+"px",height:(bottom-top)+"px",overflow:"hidden",pointerEvents:"none",zIndex:"20"});
      Object.assign(clone.style,{position:"absolute",top:(rect.top-top)+"px",width:"100%",height:rect.height+"px"});
      // Append in the themed workspace root so row CSS and tokens apply.
      for(const e of [clone,...clone.querySelectorAll<HTMLElement>("*")]){for(const k of ["data-motion-key","data-collection-id","data-nav-id","data-path","data-shortcut-id","data-recent-id","data-section","data-cw-reorder-id","data-cw-reorder-group","data-cw-reorder-axis","id","aria-label"])e.removeAttribute(k);}
      layer.append(clone);root.append(layer);ghosts.current.push(layer);
      const animation=layer.animate([{opacity:1,transform:"translateY(0)"},{opacity:0,transform:"translateY(-6px)"}],options);
      running.current.push(animation);animation.finished.then(()=>layer.remove()).catch(()=>layer.remove());
    }
  });
  useEffect(()=>clear,[]);
  return capture;
}
/** Browse the actual vault tree, including empty folders and managed
 * storage. Logical titles, membership, attachment grouping and resource
 * filters are deliberately not involved in this view. */
function PhysicalDirectory({store,open,initialPath,revision}:{store:WorkspaceStore;open:(file:TFile,created?:boolean)=>void;initialPath:string;revision:number}){
  const motionRef=useRef<HTMLDivElement>(null);
  const capture=useTreeMotion(motionRef,".cw-physical-row[data-path]");
  const [expanded,setExpanded]=useState<Set<string>>(()=>new Set(initialPath.split("/").filter(Boolean).map((_,i,parts)=>parts.slice(0,i+1).join("/"))));
  const rows=useMemo(()=>{
    const items:{file:TFile|TFolder;depth:number}[]=[];
    const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:"base"});
    const walk=(folder:TFolder,depth:number)=>{
      const children=[...folder.children].sort((a,b)=>Number(b instanceof TFolder)-Number(a instanceof TFolder)||collator.compare(a.name,b.name));
      for(const file of children){
        if(!(file instanceof TFile||file instanceof TFolder))continue;
        items.push({file,depth});
        if(file instanceof TFolder&&expanded.has(file.path))walk(file,depth+1);
      }
    };
    walk(store.app.vault.getRoot(),0);return items;
  },[store,expanded,revision]);
  const toggle=(path:string)=>{capture();setExpanded(old=>{const next=new Set(old);if(next.has(path))next.delete(path);else next.add(path);return next;});};
  const ops=useMemo(()=>new PhysicalFiles(store.app,()=>!store.storageBlocked),[store]);
  const importInput=useRef<HTMLInputElement>(null),importTarget=useRef<TFolder>(store.app.vault.getRoot());
  const root=store.app.vault.getRoot();
  const physicalDrag="application/x-compressed-physical-file";
  const expand=(folder:TFolder)=>{if(!folder.isRoot()){capture();setExpanded(old=>new Set([...old,folder.path]));}};
  const importHere=(folder:TFolder)=>{importTarget.current=folder;importInput.current?.click();};
  const createHere=(folder:TFolder,kind:"note"|"folder"|"file")=>new PhysicalNamePrompt(store.app,kind==="note"?tr("New note","新建笔记"):kind==="folder"?tr("New physical folder","新建实际目录"):tr("New file","新建文件"),"",async name=>{const item=await ops.create(folder,name,kind);expand(folder);if(item instanceof TFile)open(item);else expand(item);}).open();
  const folderActions=(menu:Menu,folder:TFolder)=>{
    const disabled=store.storageBlocked||(!folder.isRoot()&&folder.path.split("/").some(p=>p.startsWith(".")));
    addMenu(menu,tr("New note here","在此新建笔记"),"file-plus",async()=>{const file=await createPhysicalUntitled(store.app,folder);expand(folder);open(file,true);},disabled);
    addMenu(menu,tr("New file here","在此新建文件"),"file-plus-2",()=>createHere(folder,"file"),disabled);
    addMenu(menu,tr("New physical folder","新建实际目录"),"folder-plus",()=>createHere(folder,"folder"),disabled);
    addMenu(menu,tr("Import files here","导入文件至此"),"upload",()=>importHere(folder),disabled);
  };
  const actualMenu=(file:TFile|TFolder,element:HTMLElement)=>showMenu(element,menu=>{
    const locked=store.storageBlocked||protectedPhysical(file.path);
    if(file instanceof TFolder){
      folderActions(menu,file);
      if(!file.isRoot())menu.addSeparator();
    }else{
      addMenu(menu,tr("Open","打开"),"file",()=>open(file));
      addMenu(menu,tr("Open in new tab","在新标签页打开"),"external-link",()=>isMetadata(file.path)?store.app.workspace.getLeaf("tab").openFile(file):openDocumentResource(store.app,file,store.app.workspace.getLeaf("tab")));
      if(!isMetadata(file.path)){
        addMenu(menu,externalOpenLabel(),"arrow-up-right",()=>openExternalFile(store.app,file));
        addMenu(menu,tr("Export and share","导出并共享"),"share-2",async()=>{const {openResourceExport}=await import("./export-note");openResourceExport(store.app,[file],PHYSICAL_SCOPE+(file.parent?.path||""));});
        addMenu(menu,tr("Add to folder or project","加入文件夹或项目"),"folder-plus",()=>new CollectionPicker(store,c=>store.addMembers(c.id,[store.resourceFor(file).id])).open(),locked);
        addMenu(menu,tr("Copy resource link","复制资源链接"),"link",()=>navigator.clipboard.writeText(store.link(file,store.app.workspace.getActiveFile()?.path||"",false)));
      }
    }
    addMenu(menu,tr("Copy actual path","复制实际路径"),"copy",()=>navigator.clipboard.writeText(file.path));
    if(file instanceof TFolder&&file.isRoot())return;
    menu.addSeparator();
    addMenu(menu,tr("Rename actual file or folder","重命名实际文件或目录"),"pencil",()=>new PhysicalNamePrompt(store.app,tr("Rename actual file or folder","重命名实际文件或目录"),file.name,async name=>{await ops.rename(file,name);if(file instanceof TFolder)expand(file);}).open(),locked);
    addMenu(menu,tr("Move to original folder","移动至实际目录"),"folder-input",()=>new PhysicalFolderPicker(ops,file,async folder=>{await ops.move(file,folder);expand(folder);}).open(),locked);
    addMenu(menu,tr("Copy to original folder","复制至实际目录"),"copy",()=>new PhysicalFolderPicker(ops,file,async folder=>{await ops.copy(file,folder);expand(folder);}).open(),locked);
    addMenu(menu,tr("Duplicate actual file or folder","创建实际副本"),"copy-plus",async()=>{await ops.duplicate(file);},locked);
    addMenu(menu,tr("Move actual file to trash","将实际文件移入回收站"),"trash-2",()=>new ConfirmPrompt(store.app,tr("Trash file or folder","移入回收站"),tr("The actual file or folder and its contents will be moved to the trash. Existing links and collection membership may be affected.","实际文件或目录及其内容将被移入回收站，可能影响现有引用及组织关系。"),()=>ops.trash(file)).open(),locked);
  });
  const dropHandlers=(folder:TFolder)=>({
    onDragOver:(e:DragEvent<HTMLElement>)=>{if(!store.storageBlocked&&(e.dataTransfer.types.includes(physicalDrag)||e.dataTransfer.types.includes("Files"))){e.preventDefault();e.dataTransfer.dropEffect=e.dataTransfer.types.includes(physicalDrag)?"move":"copy";}},
    onDrop:(e:DragEvent<HTMLElement>)=>{if(store.storageBlocked)return;const files=Array.from(e.dataTransfer.files),path=e.dataTransfer.getData(physicalDrag);if(!files.length&&!path)return;e.preventDefault();e.stopPropagation();runWorkspace(async()=>{if(files.length)await ops.import(folder,files);else {const item=store.app.vault.getAbstractFileByPath(path);if(item)await ops.move(item,folder);}expand(folder);});}
  });
  return <div className="cw-physical-tree" aria-label={tr("Original directory tree","原始目录树")}>
    <input hidden ref={importInput} type="file" multiple onChange={e=>{const files=Array.from(e.currentTarget.files||[]);e.currentTarget.value="";const folder=importTarget.current;runWorkspace(async()=>{await ops.import(folder,files);expand(folder);});}}/>
    <div className="cw-physical-heading" {...dropHandlers(root)} onContextMenu={e=>{e.preventDefault();actualMenu(root,e.currentTarget);}}><span>{tr("Vault root","仓库根目录")} /</span><button type="button" className="clickable-icon cw-icon" aria-label={tr("New actual file or folder","新建实际文件或目录")} onClick={e=>showMenu(e.currentTarget,menu=>folderActions(menu,root))}><EditorIcon name="plus"/></button><IconButton icon="list-tree" label={tr("Expand all folders","展开全部目录")} onClick={()=>{capture();setExpanded(new Set(store.app.vault.getAllLoadedFiles().filter(f=>f instanceof TFolder).map(f=>f.path)));}}/><IconButton icon="fold-vertical" label={tr("Collapse all folders","折叠全部目录")} onClick={()=>{capture();setExpanded(new Set());}}/></div>
    <div ref={motionRef} className="cw-physical-scroll" role="tree" {...dropHandlers(root)}>
      {rows.map(({file,depth})=>{
        const folder=file instanceof TFolder;
        const isOpen=folder&&expanded.has(file.path);
        return <button key={file.path} role="treeitem" aria-level={depth+1} aria-expanded={folder?isOpen:undefined} className="cw-nav-row cw-physical-row" data-path={file.path} data-depth={depth} {...tagDropHandlers(store,file instanceof TFile&&file.extension==="md"&&!isMetadata(file.path)?store.resourceAt(file.path)?.id:undefined)} {...(folder?dropHandlers(file):{})} draggable={!Platform.isMobile&&!protectedPhysical(file.path)&&!store.storageBlocked} onDragStart={e=>{e.dataTransfer.setData(physicalDrag,file.path);e.dataTransfer.effectAllowed="move";}} onContextMenu={e=>{e.preventDefault();e.stopPropagation();actualMenu(file,e.currentTarget);}} style={{"--cw-depth":Math.min(depth,12)} as CSSProperties} title={file.path} onClick={()=>folder?toggle(file.path):open(file)}>
          <span className="cw-nav-disclosure">{folder&&<EditorIcon name={isOpen?"chevron-down":"chevron-right"}/>}</span>
          <span className="cw-custom-icon"><EditorIcon name={folder?(isOpen?"folder-open":"folder"):"file"}/></span><span className="cw-nav-label">{file.name}</span>
        </button>;
      })}
      {!rows.length&&<div className="cw-empty">{tr("Empty vault","空仓库")}</div>}
    </div>
  </div>;
}

function ProjectOverview({store,project,open}:{store:WorkspaceStore;project:CollectionRecord;open:(r:Resource)=>void}){
  const details=project.project||defaultProject(),[show,setShow]=useState(false),[task,setTask]=useState("");
  const [goal,setGoal]=useState(details.goal);
  useEffect(()=>setGoal(details.goal),[details.goal]);
  const done=details.tasks.filter(t=>t.done).length;
  const update=(patch:Partial<import("./workspace-model").ProjectDetails>)=>runWorkspace(()=>store.updateProject(project.id,patch));
  const labels:Record<ProjectStatus,string>={planned:tr("Planned","待开始"),active:tr("Active","进行中"),paused:tr("Paused","暂停"),completed:tr("Completed","已完成")};
  const createTask=()=>{if(!validTitle(task.trim()))return;runWorkspace(()=>{store.addProjectTask(project.id,task);setTask("");});};
  return <div className="cw-project-overview" data-project-id={project.id}>
    <button className="cw-project-heading" aria-expanded={show} onClick={()=>setShow(v=>!v)}><EditorIcon name="briefcase-business"/><span>{tr("Project overview","项目概览")}</span><span className="cw-project-status">{labels[details.status]} · {done}/{details.tasks.length}</span><EditorIcon name={show?"chevron-down":"chevron-right"}/></button>
    <div className={"cw-disclosure"+(show?" is-open":"")} inert={!show}><div className="cw-disclosure-inner"><div className="cw-project-content">
      <label>{tr("Goal","目标")}<textarea aria-label={tr("Project goal","项目目标")} rows={2} value={goal} onChange={e=>setGoal(e.currentTarget.value)} onBlur={()=>{if(goal!==details.goal)update({goal});}}/></label>
      <div className="cw-project-fields"><label>{tr("Status","状态")}<button type="button" className="cw-native-action cw-project-status-choice" aria-label={tr("Project status","项目状态")} onClick={e=>showMenu(e.currentTarget,menu=>{
        menuLabel(menu,tr("Project status","项目状态"));
        for(const status of PROJECT_STATUSES)menuChoice(menu,labels[status],status==="completed"?"check-circle":status==="paused"?"pause":status==="active"?"play-circle":"circle",details.status===status,()=>update({status}));
      })}><span>{labels[details.status]}</span><EditorIcon name="chevron-down"/></button></label><label>{tr("Due date","截止日期")}<input type="date" aria-label={tr("Project due date","项目截止日期")} value={details.due} onChange={e=>update({due:e.currentTarget.value})}/></label></div>
      <div className="cw-project-plan"><button type="button" className="cw-native-action" onClick={()=>runWorkspace(async()=>{const file=await store.openProjectPlan(project.id);open(store.resourceFor(file));})}><EditorIcon name="file-text"/>{details.plan&&store.fileFor(details.plan)?tr("Open plan","打开计划"):tr("Create plan","创建计划")}</button><button type="button" className="cw-native-action" onClick={()=>runWorkspace(()=>store.restoreSession(COLLECTION_SCOPE+project.id))}>{tr("Restore session","恢复会话")}</button></div>
      <div className="cw-project-progress"><span>{tr("Tasks","任务")} · {done}/{details.tasks.length}</span><progress max={Math.max(1,details.tasks.length)} value={done}/></div>
      <div className="cw-project-tasks">{details.tasks.map(t=><div className="cw-project-task" key={t.id}><input type="checkbox" checked={t.done} aria-label={t.title} onChange={e=>runWorkspace(()=>store.updateProjectTask(project.id,t.id,{done:e.currentTarget.checked}))}/><span className={t.done?"is-done":""}>{t.title}</span><IconButton icon="x" label={tr("Remove task","移除任务")} onClick={()=>runWorkspace(()=>store.updateProjectTask(project.id,t.id,null))}/></div>)}</div>
      <div className="cw-project-add"><input type="text" value={task} aria-label={tr("New project task","新建项目任务")} placeholder={tr("Add a task","添加任务")} onChange={e=>setTask(e.currentTarget.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing){e.preventDefault();createTask();}}}/><button type="button" className="mod-cta cw-native-action" disabled={!validTitle(task.trim())} onClick={createTask}>{tr("Add","添加")}</button></div>
    </div></div></div>
  </div>;
}
export class ResourceWorkspaceView extends ItemView {
  private root:Root|undefined;
  private navigationRevision=0;
  private initialScope=ROOT_SCOPE;
  private initialPane:"nav"|"list"="nav";
  private initialLayout:LayoutMode="auto";
  constructor(leaf:WorkspaceLeaf,readonly store:WorkspaceStore){super(leaf);const saved:unknown=this.app.loadLocalStorage(LAYOUT_KEY);if(validLayout(saved))this.initialLayout=saved;}
  getViewType(){return WORKSPACE_VIEW;}
  getDisplayText(){return tr("Resource workspace","资源工作台");}
  getIcon(){return "folders";}
  getState(){return {scope:this.initialScope,pane:this.initialPane,layout:this.initialLayout};}
  async setState(state:unknown,result:{history:boolean}){
    const value=state as {scope?:unknown;pane?:unknown;layout?:unknown}|undefined;
    if(typeof value?.scope==="string")this.initialScope=value.scope;
    if(value?.pane==="list"||value?.pane==="nav")this.initialPane=value.pane;
    const saved:unknown=this.app.loadLocalStorage(LAYOUT_KEY);
    if(validLayout(saved))this.initialLayout=saved;
    else if(validLayout(value?.layout)){this.initialLayout=value.layout;this.app.saveLocalStorage(LAYOUT_KEY,this.initialLayout);}
    await super.setState(state,result);this.render();
  }
  async onOpen(){this.contentEl.addClass("compressed-workspace-host");this.render();}
  async onClose(){this.root?.unmount();this.root=undefined;this.contentEl.empty();}
  navigateTo(scope:string){
    this.initialScope=scope;this.initialPane="list";this.navigationRevision++;this.store.setScope(scope);this.render();void this.app.workspace.requestSaveLayout();
  }
  private render(){
    this.root??=createRoot(this.contentEl);
    this.root.render(<WorkspacePanel key={this.navigationRevision} store={this.store} leaf={this.leaf} initialScope={this.initialScope} initialPane={this.initialPane} initialLayout={this.initialLayout}
      onLayout={mode=>{this.initialLayout=mode;this.app.saveLocalStorage(LAYOUT_KEY,mode);void this.app.workspace.requestSaveLayout();}}
      onNavigate={(scope,pane)=>{if(this.initialScope!==scope||this.initialPane!==pane){this.initialScope=scope;this.initialPane=pane;void this.app.workspace.requestSaveLayout();}}}/>);
  }
}
function WorkspacePanel({store,leaf,initialScope,initialPane,initialLayout,onNavigate,onLayout}:{
  store:WorkspaceStore;leaf:WorkspaceLeaf;initialScope:string;initialPane:"nav"|"list";initialLayout:LayoutMode;onLayout:(mode:LayoutMode)=>void;onNavigate:(scope:string,pane:"nav"|"list")=>void
}){
  const revision=useSyncExternalStore(store.subscribe,store.getSnapshot);
  const [scope,setScope]=useState(initialScope);
  const [pane,setPane]=useState(initialPane);
  const [layoutMode,setLayoutMode]=useState(initialLayout);
  const [metricRef,rowMetrics]=useRowMetrics();
  useEffect(()=>setLayoutMode(initialLayout),[initialLayout]);
  const changeLayout=(mode:LayoutMode)=>{setLayoutMode(mode);onLayout(mode);};
  const sizeKey=layoutMode+":"+pane;
  const [ref,size]=useSize<HTMLDivElement>(sizeKey);
  useEffect(()=>{const el=ref.current;if(el)return installWorkspaceLongPress(el);},[]);
  const [listRef,listSize]=useSize<HTMLDivElement>(sizeKey);
  const [navRef,navSize]=useSize<HTMLDivElement>(sizeKey);
  const [expanded,setExpanded]=useState<Set<string>>(new Set());
  const navMotionRef=useRef<HTMLDivElement>(null);
  const captureNavigation=useTreeMotion(navMotionRef,".cw-collection-row[data-collection-id],.cw-nav-row[data-nav-id]:not(.cw-shortcut-row .cw-nav-row),.cw-section[data-section],.cw-shortcut-row[data-shortcut-id],.cw-recent-row[data-motion-key]");
  const rootView=store.view(ROOT_SCOPE);
  const shortcuts=useMemo(()=>store.visibleShortcutIds(),[store,revision]);
  const showShortcuts=!store.hideEmptyShortcuts||shortcuts.length>0;
  const showUnreferenced=!store.hideEmptyUnreferenced||store.hasUnreferencedAttachments();
  const closed=useMemo(()=>new Set(rootView.navClosed),[rootView.navClosed]);
  const section=useMemo(()=>new Set(rootView.navSections),[rootView.navSections]);
  const setClosed=(fn:(old:Set<string>)=>Set<string>)=>{captureNavigation();runWorkspace(()=>store.setView(ROOT_SCOPE,{navClosed:[...fn(new Set(store.view(ROOT_SCOPE).navClosed))]}));};
  const setSection=(fn:(old:Set<string>)=>Set<string>)=>{captureNavigation();runWorkspace(()=>store.setView(ROOT_SCOPE,{navSections:[...fn(new Set(store.view(ROOT_SCOPE).navSections))]}));};
  const [selection,setSelection]=useState<Set<string>>(new Set());
  const [selecting,setSelecting]=useState(false);
  const [navReorder,setNavReorder]=useState(false);
  const [editing,setEditing]=useState<InlineEdit|null>(null);
  const closeEdit=useCallback(()=>setEditing(null),[]);
  const editField=(label:string,initial:string,apply:InlineEdit["apply"],allowEmpty=false)=>setEditing({where:"pane",label,initial,apply,allowEmpty});
  const renameResource=(r:Resource)=>setEditing({where:"resource",id:r.id,label:tr("Resource name","资源名称"),initial:store.displayTitle(r),apply:name=>{if(name!==(store.displayTitle(r)))return store.renameResource(r.id,name);}});
  const renameCollection=(folder:CollectionRecord)=>{
    if(scope===ARCHIVED_SCOPE||(!wide&&pane==="list"&&scope!==COLLECTION_SCOPE+folder.id))navigate(COLLECTION_SCOPE+folder.id);
    setEditing({where:"collection",id:folder.id,label:tr("Organization name","组织名称"),initial:folder.title,apply:name=>{if(name!==folder.title)return store.updateCollection(folder.id,{title:name});}});
  };

  const [calendar,setCalendar]=useState(false);
  const [month,setMonth]=useState(()=>new Date(new Date().getFullYear(),new Date().getMonth(),1));
  const monthDirection=useRef(1),calendarRef=useRef<HTMLDivElement>(null),monthGrid=useRef<HTMLDivElement>(null),outgoingMonth=useRef<HTMLElement|null>(null);
  const shiftMonth=(direction:number)=>{
    outgoingMonth.current?.remove();outgoingMonth.current=null;
    const grid=monthGrid.current;
    if(grid&&!grid.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches){
      const clone=grid.cloneNode(true) as HTMLElement;
      clone.classList.add("cw-calendar-outgoing");clone.inert=true;clone.setAttribute("aria-hidden","true");
      grid.parentElement?.append(clone);outgoingMonth.current=clone;
    }
    monthDirection.current=direction;setMonth(m=>new Date(m.getFullYear(),m.getMonth()+direction,1));
  };
  useLayoutEffect(()=>{
    const root=calendarRef.current;if(!root||!calendar)return;
    return installSwipeBack(root,()=>true,direction=>shiftMonth(direction==="left"?1:-1),"both");
  },[calendar,store.calendarPosition]);
  const lastMonth=useRef(+month);
  useLayoutEffect(()=>{
    if(lastMonth.current===+month)return;lastMonth.current=+month;
    const grid=monthGrid.current;if(!grid||grid.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const direction=monthDirection.current,options={duration:220,easing:"cubic-bezier(.2,.75,.25,1)"};
    const a=grid.animate([{transform:`translateX(${direction*100}%)`},{transform:"translateX(0)"}],options);
    const outgoing=outgoingMonth.current;
    const exit=outgoing?.animate([{transform:"translateX(0)"},{transform:`translateX(${-direction*100}%)`}],options);
    const cleanup=()=>{outgoing?.remove();if(outgoingMonth.current===outgoing)outgoingMonth.current=null;};
    exit?.finished.then(cleanup).catch(cleanup);
    return()=>{a.cancel();exit?.cancel();cleanup();};
  },[month]);
  const history=useRef<string[]>([]);
  const historyIndex=useRef(-1);
  const scrollRef=useRef(0);
  const scrollTimer=useRef<ReturnType<typeof scheduleTimeout>|undefined>(undefined);
  const input=useRef<HTMLInputElement>(null);
  const mobile=!!ref.current?.ownerDocument.body.classList.contains("is-mobile");
  const wide=layoutMode==="double"||layoutMode==="auto"&&size.width>=store.layoutWidth;
  const physicalScope=scope.startsWith(PHYSICAL_SCOPE);
  useEffect(()=>{
    const doc=ref.current?.ownerDocument;if(!doc)return;
    const clear=()=>ref.current?.querySelectorAll(".cw-tag-drop-target").forEach(el=>el.classList.remove("cw-tag-drop-target"));
    if(!store.tagDragEnabled)clear();
    doc.addEventListener("dragend",clear);doc.addEventListener("drop",clear);
    return()=>{doc.removeEventListener("dragend",clear);doc.removeEventListener("drop",clear);clear();};
  },[store.tagDragEnabled]);
  const c=store.collection(scope),view=store.view(scope);
  const resources=useMemo(()=>store.entries(scope),[store,scope,revision]);
  const title=c?.title||(scope===ROOT_SCOPE?tr("All resources","全部资源"):scope===RECENT_SCOPE?tr("Recent","最近打开"):scope===SHORTCUT_SCOPE?tr("Shortcuts","快捷入口"):scope===UNTAGGED_SCOPE?tr("Untagged","未标记"):scope===UNREFERENCED_SCOPE?tr("Unreferenced attachments","未引用附件"):scope===ARCHIVED_SCOPE?tr("Archived","已归档"):scope.startsWith(TAG_SCOPE)?"#"+scope.slice(TAG_SCOPE.length).replace(/^#/,""):scope.startsWith(PHYSICAL_SCOPE)?tr("Original folders","原始目录"):scope.startsWith(PROPERTY_SCOPE)?scope.slice(PROPERTY_SCOPE.length).replace("\u0000"," = "):scope);
  const activeCollections=useMemo(()=>store.listCollections().filter(c=>rootView.showHidden||!c.hidden),[store,revision]);

  const archiveCollections=useMemo(()=>store.listCollections(true).filter(c=>store.isArchived(c.id)),[store,revision]);
  const mode=view.mode;
  const columns=mode==="cards"||mode==="gallery"?Math.max(1,Math.floor(Math.max(listSize.width,180)/(mode==="gallery"?128:180))):1;
  const units=useMemo(()=>makeUnits(resources,mode,view,columns,store,expanded,rowMetrics),[resources,mode,view,columns,store,expanded,rowMetrics]);
  useEffect(()=>{store.setScope(scope);scrollRef.current=store.view(scope).scroll;onNavigate(scope,pane);},[scope,pane]);
  const update=(patch:Partial<ViewConfig>)=>runWorkspace(()=>store.setView(scope,patch));
  const rememberScroll=()=>{cancelTimeout(scrollTimer.current);if(scope.startsWith(COLLECTION_SCOPE)&&!store.collection(scope))return;if(scrollRef.current!==store.view(scope).scroll&&!store.storageBlocked)update({scroll:scrollRef.current});};
  useEffect(()=>()=>{cancelTimeout(scrollTimer.current);},[]);
  const onScrollPosition=(y:number)=>{
    scrollRef.current=y;cancelTimeout(scrollTimer.current);
    scrollTimer.current=scheduleTimeout(()=>{if(!store.storageBlocked&&store.view(scope).scroll!==y)runWorkspace(()=>store.setView(scope,{scroll:y}));},400);
  };
  const navigate=(next:string,nextPane:"nav"|"list"="list",record=true,openHome=false)=>{
    if(record&&next!==scope){history.current=history.current.slice(0,historyIndex.current+1);if(historyIndex.current<0)history.current.push(scope);history.current.push(next);historyIndex.current=history.current.length-1;}
    setSelection(new Set());setSelecting(false);setEditing(null);
    rememberScroll();if(next!==scope&&store.collection(scope)?.kind==="project")runWorkspace(()=>store.captureSession(scope));setScope(next);setPane(nextPane);setExpanded(new Set());store.setScope(next);onNavigate(next,nextPane);
    if(openHome&&nextPane==="list"){
      const home=store.collection(next)?.home,r=home?store.resources.get(home):undefined;
      if(r?.available&&!r.archived&&r.kind==="note")runWorkspace(()=>openFile(r,next));
    }
  };
  const backToNavigation=()=>navigate(scope,"nav",false);
  // Keep the original navigation panel mounted, including scroll position.
  // Return only with a rightward swipe; horizontal content remains independent.
  useEffect(()=>{
    const el=ref.current;if(!el||wide||pane!=="list")return;
    return installSwipeBack(el,()=>pane==="list",backToNavigation);
  },[wide,pane,scope]);
  const lastNavigation=useRef({scope,pane});
  useLayoutEffect(()=>{
    const previous=lastNavigation.current;lastNavigation.current={scope,pane};
    if(previous.scope===scope&&previous.pane===pane||!ref.current||window.matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const target=ref.current.querySelector<HTMLElement>(wide||pane==="list"?".cw-list-pane":".cw-nav-pane");
    if(!target)return;
    const back=!wide&&pane==="nav";
    const amplitude=mobile?Math.max(64,Math.min(132,target.clientWidth*.28)):22;
    const distance=back?-amplitude:amplitude;
    const animation=target.animate([{opacity:.55,transform:`translateX(${distance}px)`},{opacity:1,transform:"translateX(0)"}],{duration:mobile?290:180,easing:"cubic-bezier(.2,.75,.25,1)"});
    return()=>animation.cancel();
  },[scope,pane,wide,mobile]);
  const openFile=async(r:Resource,targetScope=scope,created=false)=>{
    const file=store.fileFor(r.id);if(!file)return;
    store.setScope(targetScope);
    if(!store.storageBlocked)store.recordOpen(targetScope,r.id);
    const target=store.app.workspace.getLeaf(false);if(created)await openCreatedNote(store.app,file,target);else{await openDocumentResource(store.app,file,target);store.app.workspace.setActiveLeaf(target,{focus:false});}
  };
  const recoverScope=(value:string)=>{
    if(!value.startsWith(COLLECTION_SCOPE))return value;
    const id=survivingCollection(value.slice(COLLECTION_SCOPE.length),store.collections);
    return id?COLLECTION_SCOPE+id:ROOT_SCOPE;
  };
  useEffect(()=>{
    const recovered=recoverScope(scope);
    if(recovered!==scope){cancelTimeout(scrollTimer.current);setScope(recovered);store.setScope(recovered);onNavigate(recovered,pane);}
  },[revision,scope,pane]);
  const stepHistory=(direction:number)=>{let index=historyIndex.current+direction;while(index>=0&&index<history.current.length){const target=recoverScope(history.current[index]!);if(target!==scope){historyIndex.current=index;navigate(target,"list",false);return;}index+=direction;}};
  const createNote=async(targetScope=scope)=>{
    const file=await store.createUntitledNote(targetScope);await openFile(store.resourceFor(file),targetScope,true);
  };
  const openMigration=async()=>{const {MigrationPanel}=await import("./workspace-migration");new MigrationPanel(store,id=>navigate(COLLECTION_SCOPE+id)).open();};
  const createCollection=(parent?:string)=>new CollectionEditor(store,undefined,parent,next=>navigate(COLLECTION_SCOPE+next.id)).open();
  const importFiles=async(files:File[])=>{for(const file of files)await store.importFile(file,scope);new Notice(tr("Resources imported","资源已导入"));};
  const relation=(r:Resource,folder:CollectionRecord)=>{store.addMembers(folder.id,[r.id]);};
  const exportResources=async(ids:string[],name?:string)=>{const files=ids.map(id=>store.fileFor(id)).filter((file):file is TFile=>!!file);const {openResourceExport}=await import("./export-note");openResourceExport(store.app,files,scope,name);};
  const tagParent=(tag:string)=>tag.includes("/")?tag.slice(0,tag.lastIndexOf("/")):"";
  const folderParent=(folder:CollectionRecord)=>folder.parent||"";
  const collectionDragType="application/x-compressed-collection";
  const collectionDrag=useRef<string|undefined>(undefined);
  const clearCollectionDrop=()=>ref.current?.querySelectorAll(".cw-folder-drop-inside,.cw-folder-drop-before,.cw-folder-drop-after").forEach(el=>el.classList.remove("cw-folder-drop-inside","cw-folder-drop-before","cw-folder-drop-after"));
  const dropPosition=(e:DragEvent<HTMLElement>)=>{
    const rect=e.currentTarget.getBoundingClientRect(),y=(e.clientY-rect.top)/Math.max(1,rect.height);
    return y<.25?"before":y>.75?"after":"inside";
  };
  const collectionDrop=(e:DragEvent<HTMLElement>,folder?:CollectionRecord,finish=false)=>{
    if(!e.dataTransfer.types.includes(collectionDragType)||store.storageBlocked)return false;
    const id=collectionDrag.current||e.dataTransfer.getData(collectionDragType);
    const position=folder?dropPosition(e):"inside",parent=position==="inside"?folder?.id:folder?.parent;
    clearCollectionDrop();
    if(!id||id===folder?.id||!store.canMoveCollection(id,parent))return true;
    e.preventDefault();e.stopPropagation();e.dataTransfer.dropEffect="move";
    if(finish){collectionDrag.current=undefined;runWorkspace(()=>{captureNavigation();store.moveCollection(id,parent,position==="inside"?undefined:folder?.id,position==="after");});}
    else e.currentTarget.classList.add("cw-folder-drop-"+position);
    return true;
  };

  const tagGroup=(tag:string)=>"tag-siblings:"+tagParent(tag);
  const propertyGroup=(id:string)=>"property-siblings:"+(id.includes("\u0000")?id.slice(0,id.indexOf("\u0000")):"");
  const folderGroup=(folder:CollectionRecord)=>"folder-siblings:"+folderParent(folder);
  const currentNavOrder=(group:string):string[]=>{
    const all=store.listCollections();
    if(group.startsWith("folder-siblings:")){
      const parent=group.slice("folder-siblings:".length);
      return orderedIds(all.filter(f=>folderParent(f)===parent).sort((a,b)=>a.title.localeCompare(b.title)).map(f=>f.id),store.view(ROOT_SCOPE).navOrder);
    }
    if(group.startsWith("tag-siblings:")){
      const parent=group.slice("tag-siblings:".length);
      return orderedIds(store.tags().filter(t=>tagParent(t)===parent).map(t=>TAG_SCOPE+t),store.view(ROOT_SCOPE).navOrder);
    }
    if(group.startsWith("property-siblings:")){
      const key=group.slice("property-siblings:".length);
      const ids=key?store.propertyValues(key.slice(PROPERTY_SCOPE.length)).map(value=>key+"\u0000"+value):store.propertyKeys().map(key=>PROPERTY_SCOPE+key);
      return orderedIds(ids,store.view(ROOT_SCOPE).navOrder);
    }
    return group==="shortcuts"?store.view(ROOT_SCOPE).shortcutIds:[];
  };
  const orderGroup=(r:Resource,config:ViewConfig)=>JSON.stringify([config.pinned.includes(r.id),groupKey(r,config.mode==="timeline"?"date":config.mode==="board"&&config.group==="none"?"status":config.group,config.propertyKey)]);
  const resourceGroup=(r:Resource)=>"resource-siblings:"+orderGroup(r,view);
  const resourceOrder=(group:string)=>resources.filter(r=>resourceGroup(r)===group).map(r=>r.id);
  const reorder=(source:string,target:string,after:boolean,group:string)=>{
    if(store.storageBlocked)return;
    if(group.startsWith("resource-siblings:")){
      const config=store.view(scope);if(config.sort!=="manual"||config.mode==="canvas")return;
      const visible=resourceOrder(group);
      const all=visibleResources(store.baseResources(scope),{...config,filter:"",kind:"all",showHidden:true}).map(r=>r.id);
      const next=replaceOrderSubset(all,visible,source,target,after);
      if(next){const order=config.descending?[...next].reverse():next,ids=new Set(order);store.setView(scope,{order:[...order,...config.order.filter(id=>!ids.has(id))]});}
      return;
    }
    const current=currentNavOrder(group),root=store.view(ROOT_SCOPE);
    const saved=group==="shortcuts"?root.shortcutIds:root.navOrder;
    const next=replaceOrderSubset(saved,current,source,target,after);
    if(next){captureNavigation();store.setView(ROOT_SCOPE,group==="shortcuts"?{shortcutIds:next}:{navOrder:next});}
  };
  const moveStep=(id:string,group:string,offset:-1|1)=>{
    const list=group.startsWith("resource-siblings:")?resourceOrder(group):currentNavOrder(group);
    const index=list.indexOf(id),other=list[index+offset];
    if(index>=0&&other)reorder(id,other,offset===1,group);
  };
  const dragReorder=useReorderDrag(ref,(source,target,after,group,inside)=>runWorkspace(()=>{
    if(group.startsWith("folder-siblings:")){
      const dest=target?store.collections.get(target):undefined;
      if(target&&(!dest||dest.deleted))return;
      const parent=inside?dest?.id:dest?.parent;
      if(!store.canMoveCollection(source,parent))return;
      if(inside||group!==("folder-siblings:"+(parent||""))){captureNavigation();store.moveCollection(source,parent,inside?undefined:target,after);return;}
    }
    reorder(source,target,after,group);
  }));
  const dragAttrs=(id:string,group:string,enabled:boolean,horizontal=false)=>enabled?{"data-cw-reorder-id":id,"data-cw-reorder-group":group,"data-cw-reorder-axis":horizontal?"x":"y"}:{};
  const handle=(id:string,group:string,label:string)=><ReorderHandle drag={dragReorder} label={label} onStep={offset=>runWorkspace(()=>moveStep(id,group,offset))}/>;
  const navEnabled=navReorder&&!store.storageBlocked;
  const navMenu=(menu:Menu,id:string,group:string)=>{
    for(const [offset,label,icon] of [[-1,tr("Move up","上移"),"arrow-up"],[1,tr("Move down","下移"),"arrow-down"]] as const)addMenu(menu,label,icon,()=>moveStep(id,group,offset));
    if(group!=="shortcuts")addMenu(menu,tr("Reset sibling order","恢复同级默认排序"),"list-restart",()=>{
      const siblings=new Set(currentNavOrder(group));captureNavigation();store.setView(ROOT_SCOPE,{navOrder:store.view(ROOT_SCOPE).navOrder.filter(id=>!siblings.has(id))});
    });
  };
  const resourceMenu=(r:Resource,element:HTMLElement)=>showMenu(element,menu=>{
    addMenu(menu,tr("Open","打开"),"file",()=>openFile(r));
    menu.addItem(item=>item.setTitle(r.archived?tr("Restore from archive","取消归档"):r.kind==="note"?tr("Archive note","归档笔记"):tr("Archive resource","归档资源")).setIcon(r.archived?"archive-restore":"archive").setDisabled(store.storageBlocked).onClick(()=>runWorkspace(()=>store.setResourceArchived(r.id,!r.archived))));
    const service=linkService(store.app),file=store.fileFor(r.id);
    if(service&&file){
      if(file.extension==="link")addMenu(menu,tr("Edit interface shortcut","编辑界面快捷方式"),"pencil",()=>service.editShortcut(file));
      else addMenu(menu,tr("Create interface shortcut for file","为此文件创建界面快捷方式"),"link",()=>service.createFromFile(file,scope));
    }
    if(file)addMenu(menu,externalOpenLabel(),"arrow-up-right",()=>openExternalFile(store.app,file));
    addMenu(menu,tr("Export and share","导出并共享"),"share-2",()=>exportResources([r.id]));
    addMenu(menu,tr("Open in new tab","在新标签页打开"),"external-link",async()=>{const file=store.fileFor(r.id);if(file)await openDocumentResource(store.app,file,store.app.workspace.getLeaf("tab"));});
    addMenu(menu,tr("Icon and color","图标与颜色"),"palette",()=>new AppearancePanel(store.app,store.displayTitle(r),r,patch=>store.resourceAppearance(r.id,patch)).open());
    addMenu(menu,rootView.shortcutIds.includes("resource:"+r.id)?tr("Remove shortcut","移除快捷入口"):tr("Add shortcut","加入快捷入口"),"bookmark",()=>store.toggleShortcut("resource:"+r.id));
    addMenu(menu,r.hidden?tr("Show resource","取消隐藏"):tr("Hide resource","隐藏资源"),"eye-off",()=>store.resourceAppearance(r.id,{hidden:!r.hidden}));
    addMenu(menu,tr("Duplicate note or reuse attachment","复制笔记或复用附件"),"copy-plus",async()=>{const f=await store.duplicateResource(r.id,scope);await openFile(store.resourceFor(f));});
    if(r.kind==="note")addMenu(menu,tr("Edit note tags","编辑笔记标签"),"tags",()=>{const file=store.fileFor(r.id);if(file)new NoteTagsPanel(store,file,"workspace").open();});
    if(r.kind==="note")addMenu(menu,tr("Add tag","添加标签"),"tag",()=>editField(tr("Tag","标签"),"",tag=>store.addTag(r.id,tag)));
    if(r.kind==="note"&&r.tags.length)addMenu(menu,tr("Remove frontmatter tag","移除属性标签"),"tag",()=>editField(tr("Remove tag","移除标签"),r.tags[0]||"",tag=>store.removeTag(r.id,tag)));
    addMenu(menu,tr("Rename display name","修改显示名称"),"pencil",()=>renameResource(r));
    addMenu(menu,tr("Add to folder or project","加入文件夹或项目"),"folder-plus",()=>new CollectionPicker(store,folder=>relation(r,folder)).open());
    if(c?.members.includes(r.id))addMenu(menu,tr("Remove from this folder","从当前文件夹移除"),"folder-minus",()=>store.removeMember(c.id,r.id));
    addMenu(menu,view.pinned.includes(r.id)?tr("Unpin","取消置顶"):tr("Pin","置顶"),"pin",()=>store.setView(scope,{pinned:view.pinned.includes(r.id)?view.pinned.filter(x=>x!==r.id):[...view.pinned,r.id]}));
    if(view.sort==="manual"&&mode!=="canvas"){
      for(const [offset,label,icon] of [[-1,tr("Move up","上移"),"arrow-up"],[1,tr("Move down","下移"),"arrow-down"]] as const)addMenu(menu,label,icon,()=>moveStep(r.id,resourceGroup(r),offset));
    }
    if(r.kind==="note"&&c)addMenu(menu,tr("Set as folder homepage","设为文件夹首页"),"home",()=>store.setHome(c.id,r.id));
    if(r.kind==="note")addMenu(menu,tr("Set status","设置状态"),"list-checks",()=>editField(tr("Status","状态"),typeof r.properties.status==="string"?r.properties.status:"",async status=>{
      const file=store.fileFor(r.id);if(file)await store.setProperty(file,"status",status);
    },true));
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
  const deleteCollection=(folder:CollectionRecord,recursive=false)=>new ConfirmPrompt(store.app,recursive?tr("Remove folder and all subfolders","移除文件夹及全部子层级"):tr("Remove folder","移除文件夹"),recursive?tr("Remove this virtual folder and all its descendants. Actual files and other memberships are kept.","移除此虚拟文件夹及全部子层级；实际文件及其他组织中的成员关系保留。"):tr("Only this virtual folder is removed. Its children move to the parent level; actual files are kept.","仅移除此虚拟文件夹，子层级提升至父级，实际文件保留。"),()=>store.removeCollection(folder.id,recursive)).open();
  const deleteResources=(ids:string[],membershipOnly=false)=>{
    const targets=[...new Set(ids)].filter(id=>!!store.fileFor(id));if(!targets.length)return;
    if(membershipOnly&&c){
      const members=targets.filter(id=>c.members.includes(id));if(!members.length){new Notice(tr("These resources are included by a query or attachment reference. Use Shift+Delete to trash actual files.","这些资源通过查询规则或附件引用显示。若需删除实际文件，请使用 Shift+Delete。"));return;}
      new ConfirmPrompt(store.app,tr("Remove from folder","从文件夹移除"),tr("Remove the selected memberships without deleting the files.","移除所选资源的组织关系，保留实际文件。"),async()=>{for(const id of members)store.removeMember(c.id,id);await store.flush();setSelection(new Set());}).open();
      return;
    }
    new ConfirmPrompt(store.app,tr("Trash resources","将资源移入回收站"),targets.length+" "+tr("files will be moved to the Obsidian trash and removed from all organizations.","个实际文件将移入 Obsidian 回收站，并从所有组织入口消失。"),async()=>{for(const id of targets){const f=store.fileFor(id);if(f)await store.app.fileManager.trashFile(f);}setSelection(new Set());}).open();
  };
  const buildCollectionMenu=(folder:CollectionRecord,menu:Menu,header=false)=>{
    addMenu(menu,tr("Export and share organization","导出并共享组织"),"share-2",()=>exportResources(store.baseResources(COLLECTION_SCOPE+folder.id).map(r=>r.id),folder.title));
    addMenu(menu,tr("Icon and color","图标与颜色"),"palette",()=>new AppearancePanel(store.app,folder.title,folder,patch=>store.updateCollection(folder.id,patch)).open());
    if(!header)addMenu(menu,tr("View preferences","视图偏好"),"sliders-horizontal",()=>new ViewOptionsPanel(store,COLLECTION_SCOPE+folder.id).open());
    addMenu(menu,rootView.shortcutIds.includes(COLLECTION_SCOPE+folder.id)?tr("Remove shortcut","移除快捷入口"):tr("Add shortcut","加入快捷入口"),"bookmark",()=>store.toggleShortcut(COLLECTION_SCOPE+folder.id));
    addMenu(menu,folder.hidden?tr("Show organization","取消隐藏"):tr("Hide organization","隐藏组织"),"eye-off",()=>store.updateCollection(folder.id,{hidden:!folder.hidden}));
    navMenu(menu,folder.id,folderGroup(folder));
    if(folder.home)addMenu(menu,tr("Browse folder contents","浏览文件夹内容"),"folder-open",()=>navigate(COLLECTION_SCOPE+folder.id));
    addMenu(menu,tr("Set note template","设置笔记模板"),"file-text",()=>new ResourcePicker(store,r=>store.updateCollection(folder.id,{template:r.id}),true).open());
    if(folder.template)addMenu(menu,tr("Clear template","取消模板"),"x",()=>store.updateCollection(folder.id,{template:undefined}));
    addMenu(menu,tr("Rename organization","修改组织名称"),"pencil",()=>renameCollection(folder));
    addMenu(menu,tr("Edit folder and rules","编辑文件夹及规则"),"settings",()=>new CollectionEditor(store,folder).open());
    if(!header)addMenu(menu,tr("New subfolder or subproject","新建子文件夹或子项目"),"folder-plus",()=>createCollection(folder.id));
    addMenu(menu,tr("New homepage","新建首页"),"home",()=>editField(tr("Homepage title","首页标题"),folder.title,async name=>{
      const body=folder.kind==="project"?tr("# Goals\n\n## Tasks\n\n- [ ] \n\n## Plan\n\n## Records\n","# 目标\n\n## 任务\n\n- [ ] \n\n## 计划\n\n## 记录\n"):"";
      const file=await store.createNote(name,COLLECTION_SCOPE+folder.id,body);store.setHome(folder.id,store.resourceFor(file).id);await openFile(store.resourceFor(file),COLLECTION_SCOPE+folder.id);
    }));
    addMenu(menu,tr("Choose existing homepage","选择已有首页"),"file-check",()=>new ResourcePicker(store,r=>store.setHome(folder.id,r.id),true).open());
    if(folder.home)addMenu(menu,tr("Clear homepage","取消首页"),"x",()=>store.setHome(folder.id,undefined));
    addMenu(menu,tr("Link another project or folder","关联其他项目或文件夹"),"link",()=>new CollectionPicker(store,other=>store.updateCollection(folder.id,{related:[...new Set([...folder.related,other.id])]}),folder.id).open());
    if(folder.related.length)addMenu(menu,tr("Clear linked projects","清除关联项目"),"unlink",()=>store.updateCollection(folder.id,{related:[]}));
    if(folder.kind==="project"){addMenu(menu,tr("Save editor session","保存编辑器会话"),"save",()=>store.captureSession(COLLECTION_SCOPE+folder.id));
    addMenu(menu,tr("Restore editor session","恢复编辑器会话"),"panels-top-left",async()=>{
      navigate(COLLECTION_SCOPE+folder.id);store.setScope(COLLECTION_SCOPE+folder.id);
      await store.restoreSession(COLLECTION_SCOPE+folder.id);
    });}
    if(!folder.archived&&store.isArchived(folder.id))menu.addItem(item=>item.setTitle(tr("Archived with parent organization","随父级组织归档")).setIcon("archive").setDisabled(true));
    else menu.addItem(item=>item.setTitle(folder.archived?tr("Restore organization","取消归档组织"):tr("Archive organization","归档组织")).setIcon(folder.archived?"archive-restore":"archive").setDisabled(store.storageBlocked).onClick(()=>runWorkspace(()=>{
      store.updateCollection(folder.id,{archived:!folder.archived});if(!folder.archived)navigate(ARCHIVED_SCOPE);
    })));
    addMenu(menu,tr("Remove virtual folder","移除虚拟文件夹"),"trash-2",()=>deleteCollection(folder));
    if(store.collectionDescendants(folder.id).length)addMenu(menu,tr("Remove folder and all subfolders","移除文件夹及全部子层级"),"trash-2",()=>deleteCollection(folder,true));
    if(folder.parent)addMenu(menu,tr("Move to top level","移至顶层"),"arrow-up",()=>store.moveCollection(folder.id));
    addMenu(menu,tr("Move to another folder","移动到其他文件夹"),"folder-input",()=>new CollectionPicker(store,target=>{if(store.canMoveCollection(folder.id,target.id))store.moveCollection(folder.id,target.id);else new Notice(tr("Cannot move into itself or a descendant.","不能移动到自身或子级。"));},folder.id).open());

  };
  const collectionMenu=(folder:CollectionRecord,element:HTMLElement)=>showMenu(element,menu=>buildCollectionMenu(folder,menu));
  const toggleSelection=(id:string)=>setSelection(old=>{const next=new Set(old);if(next.has(id))next.delete(id);else next.add(id);return next;});
  const openRef=useRef<(r:Resource)=>void>(()=>{});
  openRef.current=(r:Resource)=>{if(selecting)toggleSelection(r.id);else runWorkspace(()=>openFile(r));};
  const onOpenTile=useCallback((r:Resource)=>openRef.current(r),[]);
  const onToggleExpand=useCallback((id:string)=>setExpanded(old=>{const next=new Set(old);if(next.has(id))next.delete(id);else next.add(id);return next;}),[]);
  const renderTile=(r:Resource,depth=0,override:ViewMode=mode)=>{
    const enabled=view.sort==="manual"&&mode!=="canvas"&&depth===0&&!store.storageBlocked&&!selecting&&!editing;
    const group=resourceGroup(r);
    const title=store.displayTitle(r);
    const attachmentKey=r.kind==="note"?store.children(r.id).filter(x=>!x.archived).map(a=>a.id+":"+a.kind+":"+store.displayTitle(a)).join("\n"):"";
    return <div className={"cw-tile-wrap"+(selecting?" cw-selecting":"")} {...dragAttrs(r.id,group,enabled,mode==="cards"||mode==="gallery")} onContextMenu={e=>{e.preventDefault();resourceMenu(r,e.currentTarget);}}>
    {selecting&&<input type="checkbox" checked={selection.has(r.id)} aria-label={title} onChange={()=>toggleSelection(r.id)}/>}
    <ResourceTile store={store} r={r} mode={override} depth={depth} sourceCollection={c?.members.includes(r.id)?c.id:undefined} view={view} selected={view.selected===r.id} title={title} tagDragEnabled={store.tagDragEnabled} attachmentKey={attachmentKey} edit={editing?.where==="resource"&&editing.id===r.id?editing:undefined} closeEdit={closeEdit} onOpen={onOpenTile}
    expanded={expanded.has(r.id)} onExpand={["tree","summary"].includes(override)?onToggleExpand:undefined}/>
    {enabled&&handle(r.id,group,title)}</div>;
  };
  const navigationRow=(id:string,label:string,icon:string,depth=0,shortcut=false)=> {
    const organization=store.collection(id),appearance=organization||store.view(id),tag=id.startsWith(TAG_SCOPE)?id.slice(TAG_SCOPE.length):undefined;
    const group=shortcut?undefined:tag?tagGroup(tag):id.startsWith(PROPERTY_SCOPE)?propertyGroup(id):undefined;
    const draggable=!!tag&&store.tagDragEnabled&&!store.storageBlocked&&!mobile&&!navReorder;
    const button=<button key={id} draggable={draggable}
    onDragStart={e=>{if(!draggable||!store.tagDragEnabled||store.storageBlocked||!tag){e.preventDefault();return;}e.dataTransfer.setData(TAG_DRAG_TYPE,tag);e.dataTransfer.effectAllowed="copy";}} data-nav-id={id} data-depth={depth} className={"cw-nav-row"+(scope===id?" is-active":"")} style={{"--cw-depth":Math.min(depth,12),"--cw-custom-color":appearance.color,"--cw-custom-background":appearance.backgroundColor} as CSSProperties} onClick={()=>navigate(id,"list",true,true)}
    onContextMenu={e=>{e.preventDefault();showMenu(e.currentTarget,menu=>{addMenu(menu,tr("Icon and color","图标与颜色"),"palette",()=>new AppearancePanel(store.app,label,appearance,patch=>organization?store.updateCollection(organization.id,patch):store.setView(id,patch)).open());if(id!==SHORTCUT_SCOPE)addMenu(menu,shortcut?tr("Remove shortcut","移除快捷入口"):tr("Toggle shortcut","切换快捷入口"),"bookmark",()=>store.toggleShortcut(id));addMenu(menu,tr("View preferences","视图偏好"),"sliders-horizontal",()=>new ViewOptionsPanel(store,id).open());if(group)navMenu(menu,id,group);if(organization?.home)addMenu(menu,tr("Browse folder contents","浏览文件夹内容"),"folder-open",()=>navigate(id));});}}
    onDragOver={e=>{if((id.startsWith(TAG_SCOPE)||id.startsWith(PROPERTY_SCOPE)||id===SHORTCUT_SCOPE)&&e.dataTransfer.types.includes(dragType)){e.preventDefault();e.dataTransfer.dropEffect="link";}}}
    onDrop={e=>{const rid=e.dataTransfer.getData(dragType);if(!rid)return;if(id.startsWith(TAG_SCOPE)){e.preventDefault();runWorkspace(()=>store.addTag(rid,id.slice(TAG_SCOPE.length)));}else if(id===SHORTCUT_SCOPE){e.preventDefault();runWorkspace(()=>{if(!rootView.shortcutIds.includes("resource:"+rid))store.toggleShortcut("resource:"+rid);});}else if(id.startsWith(PROPERTY_SCOPE)){const [key,value]=id.slice(PROPERTY_SCOPE.length).split("\u0000");const file=store.fileFor(rid);if(file?.extension==="md"&&key&&value!==undefined){e.preventDefault();runWorkspace(()=>store.setProperty(file,key,value));}}}}>
    <span className="cw-nav-disclosure"/><span className="cw-custom-icon"><EditorIcon name={appearance.icon||icon}/></span><span className="cw-nav-label">{label}</span></button>;
    return navEnabled&&group?<div key={id} className="cw-reorder-nav-row" {...dragAttrs(id,group,true)}>{button}{handle(id,group,label)}</div>:button;
  };
  const resourceNavRow=(r:Resource,targetScope:string)=> <button className="cw-nav-row" data-depth={1} style={{"--cw-depth":1,"--cw-custom-color":r.color,"--cw-custom-background":r.backgroundColor} as CSSProperties} title={store.displayTitle(r)}
    {...tagDropHandlers(store,r.kind==="note"?r.id:undefined)}
    onContextMenu={e=>{e.preventDefault();resourceMenu(r,e.currentTarget);}}
    onClick={()=>runWorkspace(()=>openFile(r,targetScope))}>
    <span className="cw-nav-disclosure"/>{r.extension==="link"?<ResourceThumbnail store={store} r={r} compact/>:<span className="cw-custom-icon"><EditorIcon name={resourceIcon(r)}/></span>}<span className="cw-nav-label">{store.displayTitle(r)}</span>
  </button>;
  const recentOpen=section.has("recent");
  const recentResources=useMemo(()=>recentOpen?store.recentResources().filter(r=>rootView.showHidden||!r.hidden):[],[store,revision,recentOpen,rootView.showHidden]);
  const tree=useMemo(()=>{
    const byParent=new Map<string,CollectionRecord[]>();
    const ids=new Set(activeCollections.map(c=>c.id));
    for(const folder of activeCollections){const parent=folder.parent&&ids.has(folder.parent)?folder.parent:"";const list=byParent.get(parent)||[];list.push(folder);byParent.set(parent,list);}
    const order=new Map(rootView.navOrder.map((id,i)=>[id,i]));for(const list of byParent.values())list.sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity)||a.title.localeCompare(b.title));
    const rows:{folder:CollectionRecord;depth:number;children:boolean}[]=[],visited=new Set<string>();
    const walk=(parent:string,depth:number)=>{for(const folder of byParent.get(parent)||[]){if(visited.has(folder.id))continue;visited.add(folder.id);const children=!!byParent.get(folder.id)?.length;rows.push({folder,depth,children});if(!closed.has(folder.id)&&depth<100)walk(folder.id,depth+1);}};
    walk("",0);return rows;
  },[activeCollections,closed,rootView.navOrder]);
  const collectionCounts=useMemo(()=>new Map(tree.map(({folder})=>[folder.id,store.collectionCount(folder.id)])),[store,revision,tree]);
  const toggleSection=(key:string)=>setSection(old=>{const next=new Set(old);if(next.has(key))next.delete(key);else next.add(key);return next;});
  const propertyKeys=useMemo(()=>section.has("properties")?orderedIds(store.propertyKeys().map(key=>PROPERTY_SCOPE+key),rootView.navOrder).map(id=>id.slice(PROPERTY_SCOPE.length)):[],[store,revision,section,rootView.navOrder]);
  const tags=useMemo(()=>section.has("tags")?treeOrder(store.tags(),tag=>TAG_SCOPE+tag,tag=>tagParent(tag)?TAG_SCOPE+tagParent(tag):"",rootView.navOrder):[],[store,revision,section,rootView.navOrder]);

  const sectionHeader=(key:string,label:string,icon:string)=> <button className="cw-nav-row cw-section" data-section={key} data-depth={0} aria-expanded={section.has(key)} onClick={()=>toggleSection(key)}><span className="cw-nav-disclosure cw-section-chevron"><EditorIcon name="chevron-right"/></span><span className="cw-custom-icon"><EditorIcon name={icon}/></span><span className="cw-nav-label">{label}</span></button>;
  const dateKey=dayKey;
  const openDay=async(day:Date)=>{
    const previous=store.findDailyNote(day);
    const file=previous??await (noteCreation(store.app)?.getDaily(day,scope)??store.dailyNote(day,scope));
    await openFile(store.resourceFor(file),previous?scope:store.dailyScope(scope),!previous);
  };
  const resizeNav=(e:PointerEvent<HTMLDivElement>)=>{const el=e.currentTarget,start=e.clientX,width=rootView.navWidth;el.setPointerCapture(e.pointerId);const move=(ev:globalThis.PointerEvent)=>{const w=Math.max(160,Math.min(500,width+ev.clientX-start));if(ref.current)ref.current.style.setProperty("--cw-nav-width",w+"px");};const end=(ev:globalThis.PointerEvent)=>{el.removeEventListener("pointermove",move);el.removeEventListener("pointerup",end);el.removeEventListener("pointercancel",end);runWorkspace(()=>store.setView(ROOT_SCOPE,{navWidth:Math.max(160,Math.min(500,width+ev.clientX-start))}));};el.addEventListener("pointermove",move);el.addEventListener("pointerup",end);el.addEventListener("pointercancel",end);};
  const onKeys=(e:import("react").KeyboardEvent<HTMLDivElement>)=>{
    const target=e.target as HTMLElement;
    if(e.nativeEvent.isComposing||e.key==="Process"||target.closest("input:not([type=checkbox]),select,textarea,[contenteditable=true]"))return;
    const focused=target.closest(".cw-resource")??target.closest(".cw-tile-wrap")?.querySelector(".cw-resource"),id=focused?.getAttribute("data-resource-id")??target.closest("[data-recent-id]")?.getAttribute("data-recent-id")??undefined;
    const folderId=target.closest("[data-collection-id]")?.getAttribute("data-collection-id"),folder=folderId?store.collections.get(folderId):undefined;
    const stop=()=>{e.preventDefault();e.stopPropagation();};
    if(e.key==="Delete"||e.key==="Backspace"&&(e.metaKey||e.ctrlKey)){
      if(store.storageBlocked)return;
      if(folder&&!folder.deleted){stop();deleteCollection(folder,e.shiftKey);return;}
      const shortcut=target.closest("[data-shortcut-id]")?.getAttribute("data-shortcut-id");
      if(shortcut&&!e.shiftKey){stop();runWorkspace(()=>store.toggleShortcut(shortcut));return;}
      const ids=selection.size?[...selection]:id?[id]:[];
      if(ids.length){stop();deleteResources(ids,!!c&&!e.shiftKey&&!!target.closest(".cw-list-pane"));}return;
    }
    if(e.key==="Escape"&&(selecting||editing)){stop();setSelecting(false);setSelection(new Set());setEditing(null);return;}
    if(e.key==="F2"&&(id||folder)){stop();if(folder)renameCollection(folder);else{const r=store.resources.get(id!);if(r)renameResource(r);}return;}
    if((e.metaKey||e.ctrlKey)&&id&&view.sort==="manual"&&mode!=="canvas"&&(e.key==="ArrowUp"||e.key==="ArrowDown")){
      stop();const r=store.resources.get(id);if(r){runWorkspace(()=>moveStep(id,resourceGroup(r),e.key==="ArrowUp"?-1:1));const container=e.currentTarget;window.requestAnimationFrame(()=>[...container.querySelectorAll<HTMLElement>(".cw-resource-open")].find(el=>el.closest(".cw-resource")?.getAttribute("data-resource-id")===id)?.focus({preventScroll:true}));}
    }else if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="a"&&target.closest(".cw-list-pane")){stop();setSelecting(true);setSelection(new Set(resources.map(r=>r.id)));}
    else if(["ArrowDown","ArrowUp","Home","End"].includes(e.key)){const container=target.closest(".cw-nav-pane,.cw-list-pane")??e.currentTarget;const buttons=[...container.querySelectorAll<HTMLElement>(".cw-resource-open,.cw-nav-row,.cw-collection-open")].filter(el=>el.getBoundingClientRect().height>0);const index=buttons.indexOf(target);const next=e.key==="Home"?0:e.key==="End"?buttons.length-1:Math.max(0,Math.min(buttons.length-1,index+(e.key==="ArrowDown"?1:-1)));if(buttons[next]){stop();buttons[next]?.focus();}}
    else if(e.key==="ArrowLeft"&&!wide){stop();navigate(scope,"nav");}else if(e.key==="ArrowRight"&&!wide&&pane==="nav"){stop();navigate(scope,"list");}
  };
  const changeSort=(sort:SortMode)=>update({sort,...(sort==="manual"&&!view.order.length?{order:visibleResources(store.baseResources(scope),{...view,filter:"",kind:"all",showHidden:true,descending:false}).map(r=>r.id)}:{})});
  const toggleSelectionMode=()=>{setSelecting(!selecting);setSelection(new Set());};
  const buildViewMenu=(menu:Menu,el:HTMLElement)=>{
    const blocked=store.storageBlocked;
    const title=el.ownerDocument.createDocumentFragment(),marker=el.ownerDocument.createElement("span");
    marker.className="cw-view-menu-marker";marker.textContent=tr("Display mode","展示方式");title.append(marker);
    menu.addItem(item=>item.setTitle(title).setIsLabel(true));
    for(const m of VIEW_MODES)menuChoice(menu,tr(...viewLabels[m]),viewIcons[m],mode===m,()=>{rememberScroll();update({mode:m,scroll:0});},blocked);
    menu.addSeparator();menuLabel(menu,tr("Sort by","排序依据"));
    for(const sort of Object.keys(sortLabels) as SortMode[])menuChoice(menu,tr(...sortLabels[sort]),sortIcons[sort],view.sort===sort,()=>changeSort(sort),blocked);
    menu.addSeparator();menuChoice(menu,tr("Ascending","升序"),"arrow-up-narrow-wide",!view.descending,()=>update({descending:false}),blocked);
    menuChoice(menu,tr("Descending","降序"),"arrow-down-wide-narrow",view.descending,()=>update({descending:true}),blocked);
    menu.addSeparator();menuLabel(menu,tr("Group by","分组依据"));
    for(const group of Object.keys(groupLabels) as GroupMode[])menuChoice(menu,tr(...groupLabels[group]),groupIcons[group],view.group===group,()=>update({group}),blocked);
    menu.addSeparator();menuLabel(menu,tr("Filter by type","类型筛选"));
    for(const [kind,en,zh] of kinds)menuChoice(menu,tr(en,zh),kind==="all"?"layers":typeIcons[kind],view.kind===kind,()=>update({kind}),blocked);
    menu.addSeparator();menuChoice(menu,tr("Show hidden resources","显示隐藏资源"),"eye",scope===ARCHIVED_SCOPE||view.showHidden,()=>update({showHidden:!view.showHidden}),blocked||scope===ARCHIVED_SCOPE);
    addMenu(menu,tr("View preferences","视图偏好"),"sliders-horizontal",()=>new ViewOptionsPanel(store,scope).open());
    addMenu(menu,tr("Reset filters","重置筛选"),"filter-x",()=>update({filter:"",kind:"all",group:"none"}));
  };
  const layoutAction:HeaderAction={id:"layout",label:tr("Workspace layout","工作台布局"),icon:layoutIcons[layoutMode],title:tr(...layoutLabels[layoutMode]),extra:"cw-layout-toggle",data:{"data-layout":layoutMode},build:menu=>{
    menuLabel(menu,tr("Workspace layout","工作台布局"));
    for(const mode of ["auto","single","double"] as const)menuChoice(menu,tr(...layoutLabels[mode]),layoutIcons[mode],mode===layoutMode,()=>changeLayout(mode));
  }};
  const toggleReorder=()=>{setNavReorder(!navReorder);if(!navReorder)setSection(old=>new Set([...old,"tags","properties"]));};
  const navActions:HeaderAction[]=[
    {id:"reorder",label:navEnabled?tr("Finish navigation reordering","结束导航排序"):tr("Reorder navigation","重排导航"),icon:navEnabled?"check":"list-ordered",extra:"cw-nav-reorder-toggle",checked:navEnabled,active:navEnabled,disabled:store.storageBlocked,run:toggleReorder},
    {id:"calendar",label:tr("Calendar","日历"),icon:"calendar-days",extra:"cw-nav-calendar-action",checked:calendar,active:calendar,run:()=>setCalendar(!calendar)},
    {id:"newOrganization",label:tr("New folder or project","新建文件夹或项目"),icon:"folder-plus",extra:"cw-nav-new-action",disabled:store.storageBlocked,run:()=>createCollection(undefined)},
    {id:"collapse",label:tr("Collapse or expand all","折叠或展开全部"),icon:"list-tree",run:()=>setClosed(old=>old.size?new Set():new Set(activeCollections.map(c=>c.id)))},
    {id:"hidden",label:tr("Toggle hidden resources","显示或隐藏资源"),icon:rootView.showHidden?"eye":"eye-off",checked:rootView.showHidden,disabled:store.storageBlocked,run:()=>store.setView(ROOT_SCOPE,{showHidden:!rootView.showHidden})},
    {id:"migration",label:tr("Migrate existing vault","迁移现有仓库"),icon:"folder-input",disabled:store.storageBlocked,run:openMigration}
  ];
  const listActions:HeaderAction[]=[
    ...(!wide?[layoutAction]:[]),
    ...(!physicalScope?([
      {id:"view",label:tr("View and filters","视图与筛选"),icon:"list-filter",extra:"cw-view-menu-button",active:!!(view.filter||view.kind!=="all"||view.group!=="none"),data:{"data-mode":mode,"data-sort":view.sort,"data-group":view.group,"data-kind":view.kind,"data-descending":view.descending},build:buildViewMenu},
      {id:"select",label:tr("Select resources","选择资源"),icon:"list-checks",extra:"cw-select-action",checked:selecting,active:selecting,run:toggleSelectionMode},
      {id:"add",label:tr("Add resource","添加资源"),icon:"plus",disabled:store.storageBlocked,build:menu=>{
        addMenu(menu,tr("New note","新建笔记"),"file-plus",()=>createNote());
        const service=linkService(store.app);if(service)addMenu(menu,tr("New interface shortcut","新建界面快捷方式"),"link",()=>service.pickTarget("Compressed Workspace/links",scope));
        addMenu(menu,tr("New folder or project","新建文件夹或项目"),"folder-plus",()=>createCollection(c?.id));
        if(c)addMenu(menu,tr("Add existing resource","加入已有资源"),"link",()=>new ResourcePicker(store,r=>store.addMembers(c.id,[r.id])).open());
        addMenu(menu,tr("Import files","导入文件"),"upload",()=>input.current?.click());
      }},
      ...(c?[{id:"organization",label:tr("Folder options","文件夹操作"),icon:"folder-cog",build:(menu:Menu)=>buildCollectionMenu(c,menu,true)} as HeaderAction]:[])
    ] satisfies HeaderAction[]):[]),
    ...(wide?([
      {id:"previous",label:tr("Previous location","上一个位置"),icon:"chevron-left",extra:"cw-history-action",disabled:historyIndex.current<=0,run:()=>stepHistory(-1)},
      {id:"next",label:tr("Next location","下一个位置"),icon:"chevron-right",extra:"cw-history-action",disabled:historyIndex.current>=history.current.length-1,run:()=>stepHistory(1)}
    ] satisfies HeaderAction[]):[])
  ];
  const archiveHeading=scope===ARCHIVED_SCOPE&&archiveCollections.length>0?<div className="cw-archive-organizations"><div className="cw-group-heading">{tr("Archived organizations","已归档组织")}</div>{archiveCollections.map(folder=><div key={folder.id} className="cw-archived-row" style={{"--cw-custom-color":folder.color,"--cw-custom-background":folder.backgroundColor} as CSSProperties} onContextMenu={e=>{e.preventDefault();collectionMenu(folder,e.currentTarget);}}><button type="button" onClick={()=>navigate(COLLECTION_SCOPE+folder.id,"list",true,true)}><EditorIcon name={collectionIcon(folder)}/><span>{folder.title}</span></button></div>)}</div>:null;
  const calendarNotes=useMemo(()=>calendar?new Set(store.all.filter(r=>r.kind==="note").flatMap(r=>[r.title,typeof r.properties.date==="string"?r.properties.date:""]).filter(Boolean)):new Set(),[store,revision,calendar]);
  const calendarPanel=<div className={"cw-disclosure cw-calendar-wrap"+(calendar?" is-open":"")} inert={!calendar}><div className="cw-disclosure-inner"><div ref={calendarRef} data-cw-no-swipe="" className={"cw-calendar cw-calendar-"+store.calendarPosition}><div className="cw-calendar-heading"><IconButton icon="chevron-left" label={tr("Previous month","上个月")} onClick={()=>shiftMonth(-1)}/><strong>{month.toLocaleDateString(undefined,{year:"numeric",month:"long"})}</strong><IconButton icon="chevron-right" label={tr("Next month","下个月")} onClick={()=>shiftMonth(1)}/></div><div className="cw-calendar-month-viewport"><div className="cw-calendar-grid" ref={monthGrid}>{Array.from({length:42},(_,i)=>{const day=new Date(month.getFullYear(),month.getMonth(),i-(month.getDay()+6)%7+1);const key=dateKey(day);const has=calendarNotes.has(key);return <button key={key} className={(day.getMonth()===month.getMonth()?"":"cw-other-month ")+(key===dateKey(new Date())?"cw-today ":"")+(has?"cw-has-note":"")} onClick={()=>runWorkspace(()=>openDay(day))}>{day.getDate()}</button>;})}</div></div></div></div></div>;
  return <div className={"cw-workspace"+(wide?" cw-wide":"")+(pane==="nav"?" cw-show-nav":" cw-show-list")} ref={ref} data-layout-mode={layoutMode} style={{"--cw-nav-width":rootView.navWidth+"px"} as CSSProperties} onKeyDown={onKeys}>
    <div className="cw-row-metrics" ref={metricRef} aria-hidden="true"><span className="cw-resource-title">M</span><span className="cw-summary">M</span><span className="cw-resource-meta">M</span><span className="cw-metric-control"/></div>
    <div className="cw-nav-pane" ref={navRef}>
      <div className="cw-pane-heading cw-nav-heading"><button type="button" className="clickable-icon cw-icon cw-header-action cw-layout-toggle" data-cw-action-id="layout" data-layout={layoutMode} aria-label={layoutAction.label} title={layoutAction.title} onClick={e=>{const anchor=e.currentTarget;showMenu(anchor,menu=>layoutAction.build!(menu,anchor));}}><EditorIcon name={layoutAction.icon}/></button><div className="cw-nav-header-spacer"/><HeaderActions actions={navActions} pinned={store.toolbarPreferences.nav} width={navSize.width||size.width} mobile={mobile} label={tr("Workspace options","工作台操作")} scope="nav"/></div>
      {editing?.where==="pane"&&!wide&&pane==="nav"&&<InlineField key={editing.label} edit={editing} close={closeEdit}/>}
      {store.calendarPosition==="top"&&calendarPanel}
      <div ref={navMotionRef} className="cw-nav-scroll">

        {showShortcuts&&<div className="cw-shortcuts" data-section="shortcuts">
          <div className="cw-shortcuts-heading">
            <IconButton icon="chevron-right" extra="cw-tree-chevron" expanded={!closed.has("section:shortcuts")} label={tr("Toggle shortcuts","折叠或展开快捷入口")} onClick={()=>setClosed(old=>{const next=new Set(old);if(next.has("section:shortcuts"))next.delete("section:shortcuts");else next.add("section:shortcuts");return next;})}/>
            {navigationRow(SHORTCUT_SCOPE,tr("Shortcuts","快捷入口"),"bookmark")}
          </div>
          {!closed.has("section:shortcuts")&&<div className="cw-shortcut-children">{shortcuts.map(id=>{
            if(id.startsWith("resource:")){
              const r=store.resources.get(id.slice(9));return r?.available&&!r.archived?<div key={id} className="cw-shortcut-row" data-shortcut-id={id} {...dragAttrs(id,"shortcuts",navEnabled)}>
                {resourceNavRow(r,scope)}
                {navEnabled&&handle(id,"shortcuts",store.displayTitle(r))}<IconButton icon="x" label={tr("Remove shortcut","移除快捷入口")} onClick={()=>runWorkspace(()=>store.toggleShortcut(id))}/>
              </div>:null;
            }
            const item=store.collection(id);
            if(id.startsWith(COLLECTION_SCOPE)&&(!item||store.isArchived(item.id)))return null;
            const label=item?.title||(id===ROOT_SCOPE?tr("All resources","全部资源"):id===RECENT_SCOPE?tr("Recent","最近打开"):id===UNTAGGED_SCOPE?tr("Untagged","未标记"):id===UNREFERENCED_SCOPE?tr("Unreferenced attachments","未引用附件"):id===ARCHIVED_SCOPE?tr("Archived","已归档"):id.startsWith(PHYSICAL_SCOPE)?tr("Original folders","原始目录"):id.replace(/^tag:#*/,"").replace(/^property:/,"").replace("\u0000"," = "));
            return <div key={id} className="cw-shortcut-row" data-shortcut-id={id} {...dragAttrs(id,"shortcuts",navEnabled)}>{navigationRow(id,label,item?collectionIcon(item):"bookmark",1,true)}{navEnabled&&handle(id,"shortcuts",label)}<IconButton icon="x" label={tr("Remove shortcut","移除快捷入口")} onClick={()=>runWorkspace(()=>store.toggleShortcut(id))}/></div>;
          })}</div>}
        </div>}
        {navigationRow(ROOT_SCOPE,tr("All resources","全部资源"),"layers")}
        <div className="cw-recent" data-section="recent">
          <div className="cw-recent-heading">
            <IconButton icon="chevron-right" extra="cw-tree-chevron" expanded={recentOpen} label={tr("Toggle recent files","折叠或展开最近打开")} onClick={()=>toggleSection("recent")}/>
            {navigationRow(RECENT_SCOPE,tr("Recent","最近打开"),"clock")}
          </div>
          {recentOpen&&<div className="cw-recent-children">
            {recentResources.map(r=><div key={r.id} className="cw-recent-row" data-motion-key={"recent:"+r.id} data-recent-id={r.id}>{resourceNavRow(r,scope)}</div>)}
            {!recentResources.length&&<div className="cw-nav-empty">{tr("No recent files","暂无最近打开的文件")}</div>}
          </div>}
        </div>
        {showUnreferenced&&navigationRow(UNREFERENCED_SCOPE,tr("Unreferenced attachments","未引用附件"),"paperclip")}
        <div className="cw-nav-divider cw-organization-root" onDragOver={e=>collectionDrop(e)} onDrop={e=>collectionDrop(e,undefined,true)} onDragLeave={clearCollectionDrop} title={tr("Drop a folder here to move it to the top level","将文件夹拖到这里移至顶层")}>{tr("Organization","组织")}</div>
        {tree.map(({folder,depth,children})=><div key={folder.id} className={"cw-collection-row"+(scope===COLLECTION_SCOPE+folder.id?" is-active":"")} style={{"--cw-depth":Math.min(depth,12),"--cw-custom-color":folder.color||activeCollections.find(c=>c.id===folder.parent)?.color,"--cw-custom-background":folder.backgroundColor} as CSSProperties}
          data-collection-id={folder.id} data-depth={depth} {...dragAttrs(folder.id,folderGroup(folder),navEnabled)} draggable={!mobile&&!store.storageBlocked&&!navReorder&&!editing}
          onDragStart={e=>{if(mobile||store.storageBlocked||navReorder||editing){e.preventDefault();return;}collectionDrag.current=folder.id;e.dataTransfer.setData(collectionDragType,folder.id);e.dataTransfer.effectAllowed="move";}}
          onDragEnd={()=>{collectionDrag.current=undefined;clearCollectionDrop();}}
          onDragLeave={e=>{if(!(domInstance(e.relatedTarget,Node))||!e.currentTarget.contains(e.relatedTarget))clearCollectionDrop();}}
          onContextMenu={e=>{e.preventDefault();collectionMenu(folder,e.currentTarget);}} onDragOver={e=>{if(collectionDrop(e,folder))return;if(e.dataTransfer.types.includes(dragType)&&!store.storageBlocked){e.preventDefault();e.dataTransfer.dropEffect=e.dataTransfer.types.includes(memberDragType)&&!e.ctrlKey&&!e.metaKey&&!e.altKey?"move":"link";}}} onDrop={e=>{if(collectionDrop(e,folder,true))return;const id=e.dataTransfer.getData(dragType);if(id&&!store.storageBlocked&&store.fileFor(id)){e.preventDefault();const origin=e.dataTransfer.getData(memberDragType),copy=e.ctrlKey||e.metaKey||e.altKey;runWorkspace(()=>store.moveMember(id,folder.id,copy?undefined:origin));}}}>
          {children?<IconButton icon="chevron-right" extra="cw-tree-chevron" expanded={!closed.has(folder.id)} label={closed.has(folder.id)?tr("Expand folder","展开文件夹"):tr("Collapse folder","折叠文件夹")} onClick={()=>setClosed(old=>{const n=new Set(old);if(n.has(folder.id))n.delete(folder.id);else n.add(folder.id);return n;})}/>:<span className="cw-nav-spacer"/>}
          {editing?.where==="collection"&&editing.id===folder.id&&(wide||pane==="nav")?<div className="cw-collection-open"><span className="cw-custom-icon"><EditorIcon name={collectionIcon(folder)}/></span><InlineField edit={editing} close={closeEdit} compact/></div>:<button className="cw-collection-open" onClick={()=>navigate(COLLECTION_SCOPE+folder.id,"list",true,true)}><span className="cw-custom-icon"><EditorIcon name={collectionIcon(folder)}/></span><span className="cw-nav-label">{folder.title}</span><span className="cw-nav-count">{collectionCounts.get(folder.id)||""}</span></button>}
          {navEnabled?handle(folder.id,folderGroup(folder),folder.title):null}
        </div>)}
        {sectionHeader("tags",tr("Tags","标签"),"tags")}
        {section.has("tags")&&navigationRow(UNTAGGED_SCOPE,tr("Untagged","未标记"),"tag",1)}
        {tags.map(tag=>navigationRow(TAG_SCOPE+tag,tagLabel(tag.slice(tag.lastIndexOf("/")+1)||tag),"hash",tag.split("/").length))}
        {sectionHeader("properties",tr("Properties","属性"),"list-tree")}
        {propertyKeys.map(key=><div key={key}><div className="cw-property-row">{navigationRow(PROPERTY_SCOPE+key,key,"list-filter",1)}<IconButton icon={section.has("prop:"+key)?"chevron-down":"chevron-right"} label={tr("Property values","属性值")} onClick={()=>toggleSection("prop:"+key)}/></div>{section.has("prop:"+key)&&orderedIds(store.propertyValues(key).map(value=>PROPERTY_SCOPE+key+"\u0000"+value),rootView.navOrder).map(id=>navigationRow(id,id.slice(id.indexOf("\u0000")+1),"list-filter",2))}</div>)}
        {navigationRow(PHYSICAL_SCOPE,tr("Original folders","原始目录"),"hard-drive")}
        {navigationRow(ARCHIVED_SCOPE,tr("Archived","已归档"),"archive")}
      </div>
      {store.calendarPosition==="bottom"&&calendarPanel}
    </div>
    {wide&&<div role="separator" aria-orientation="vertical" tabIndex={0} aria-valuemin={160} aria-valuemax={500} aria-valuenow={rootView.navWidth} aria-label={tr("Resize navigation","调整导航宽度")} className="cw-resize-nav" onPointerDown={resizeNav} onKeyDown={e=>{if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight")return;e.preventDefault();e.stopPropagation();runWorkspace(()=>store.setView(ROOT_SCOPE,{navWidth:Math.max(160,Math.min(500,rootView.navWidth+(e.key==="ArrowLeft"?-10:10)))}));}}><span className="cw-resize-nav-hit"/></div>}
    <div className="cw-list-pane" ref={listRef} data-mode={mode} data-sort={view.sort} data-group={view.group} data-kind={view.kind} data-descending={view.descending}>
      <div className="cw-pane-heading cw-list-heading" onContextMenu={e=>{if(c){e.preventDefault();collectionMenu(c,e.currentTarget);}}}>
        {!wide&&<IconButton icon="chevron-left" label={tr("Back to navigation","返回导航")} onClick={()=>backToNavigation()}/>}
        {editing?.where==="collection"&&c?.id===editing.id&&(!wide&&pane==="list"||!tree.some(x=>x.folder.id===editing.id))?<InlineField edit={editing} close={closeEdit} compact/>:<div className="cw-list-title" style={{color:c?.color||view.color}}><span className="cw-list-title-icon"><EditorIcon name={c?collectionIcon(c):view.icon||(scope===ARCHIVED_SCOPE?"archive":scope.startsWith(TAG_SCOPE)?"hash":scope.startsWith(PROPERTY_SCOPE)?"list-filter":physicalScope?"hard-drive":scope===RECENT_SCOPE?"clock":scope===SHORTCUT_SCOPE?"bookmark":scope===UNREFERENCED_SCOPE?"paperclip":scope===UNTAGGED_SCOPE?"tag":"layers")}/></span><strong title={title}>{title}</strong></div>}
        <HeaderActions actions={listActions} pinned={store.toolbarPreferences.list} width={listSize.width||size.width} mobile={mobile} back={!wide} label={tr("More list actions","更多列表操作")} scope="list"/>
        <input hidden ref={input} type="file" multiple onChange={e=>{const files=Array.from(e.currentTarget.files||[]);e.currentTarget.value="";if(files.length)runWorkspace(()=>importFiles(files));}}/>
      </div>
      {editing?.where==="pane"&&(wide||pane==="list")&&<InlineField key={editing.label} edit={editing} close={closeEdit}/>}
      {store.storageBlocked&&<div className="cw-warning">{tr("Workspace metadata could not be loaded. Files are read-only here until it is restored.","工作台元数据无法加载，恢复前此处仅浏览文件。")}</div>}
      <div className="cw-list-context">
      {c?.kind==="project"&&<ProjectOverview key={c.id} store={store} project={c} open={r=>runWorkspace(()=>openFile(r))}/>}
      {c?.home&&store.resources.get(c.home)?.available&&!store.resources.get(c.home)?.archived&&<button className="cw-home" onClick={()=>runWorkspace(()=>openFile(store.resources.get(c.home!)!))}><EditorIcon name="home"/><span>{store.resources.get(c.home)?.title}</span></button>}
      {c?.related.length? <div className="cw-related">{c.related.map(id=>store.collections.get(id)).filter((x):x is CollectionRecord=>!!x&&!x.deleted).map(other=><button key={other.id} style={{color:other.color}} onClick={()=>navigate(COLLECTION_SCOPE+other.id,"list",true,true)}><EditorIcon name={collectionIcon(other)}/>{other.title}</button>)}</div>:null}
      {!physicalScope&&<ResourceSearch key={scope} value={view.filter} commit={filter=>update({filter})} disabled={store.storageBlocked} fullSearch={query=>store.openSearch?.(query,"content")}/>}
      </div>
      {physicalScope?<PhysicalDirectory key={scope} store={store} revision={revision} initialPath={scope.slice(PHYSICAL_SCOPE.length)} open={(file,created)=>runWorkspace(async()=>{
        // Even internal metadata files remain visible in the physical tree.
        // Do not create an indexed ResourceRecord for those files.
        if(isMetadata(file.path)){await store.app.workspace.getLeaf(false).openFile(file);return;}
        await openFile(store.resourceFor(file),scope,created);
      })}/>:<>
      {selecting&&<div className="cw-batch-bar"><span>{selection.size} {tr("selected","项已选")}</span><IconButton icon="check-check" label={tr("Select all","全选")} onClick={()=>setSelection(new Set(resources.map(r=>r.id)))}/><IconButton icon="folder-plus" label={tr("Add selected to organization","将所选加入组织")} disabled={!selection.size} onClick={()=>new CollectionPicker(store,f=>store.addMembers(f.id,[...selection])).open()}/><IconButton icon="share-2" label={tr("Export selected","导出所选")} disabled={!selection.size} onClick={()=>runWorkspace(()=>exportResources([...selection],title))}/><IconButton icon="bookmark" label={tr("Add selected shortcuts","添加所选快捷入口")} disabled={!selection.size} onClick={()=>runWorkspace(()=>{for(const id of selection)if(!store.view(ROOT_SCOPE).shortcutIds.includes("resource:"+id))store.toggleShortcut("resource:"+id);})}/>{c&&<IconButton icon="folder-minus" label={tr("Remove selected from organization","将所选从组织移除")} disabled={!selection.size} onClick={()=>runWorkspace(()=>{for(const id of selection)store.removeMember(c.id,id);setSelection(new Set());})}/>}<IconButton icon="x" label={tr("Cancel selection","取消选择")} onClick={()=>{setSelecting(false);setSelection(new Set());}}/></div>}
      {archiveHeading}
      <div className="cw-count">{resources.length} {tr("resources","项资源")}{!store.initialized&&<span> · {tr("Loading organization","正在加载组织")}</span>}{scope===UNREFERENCED_SCOPE&&!store.referencesReady&&<span> · {tr("Indexing references","正在索引引用")}</span>}</div>
      <div className="cw-view-body" onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();e.dataTransfer.dropEffect="copy";}}} onDrop={e=>{const files=Array.from(e.dataTransfer.files);if(files.length){e.preventDefault();runWorkspace(()=>importFiles(files));}}}>
        {!resources.length?<div className="cw-empty"><EditorIcon name="folder-open"/><span>{tr("No matching resources","暂无匹配资源")}</span></div>:
          mode==="canvas"?<CanvasView resources={resources} view={view} update={update} render={r=>renderTile(r,0,"list")}/>:
          mode==="board"?<div className="cw-board">{Object.entries(resources.reduce<Record<string,Resource[]>>((groups,r)=>{const k=groupKey(r,view.group==="none"?"status":view.group,view.propertyKey);(groups[k]??=[]).push(r);return groups;},Object.create(null) as Record<string,Resource[]>)).map(([group,items])=><div className="cw-board-column" key={group} onDragOver={e=>{if(e.dataTransfer.types.includes(dragType)&&(view.group==="none"||view.group==="status"))e.preventDefault();}} onDrop={e=>{const id=e.dataTransfer.getData(dragType),file=store.fileFor(id);if(file?.extension==="md"&&(view.group==="none"||view.group==="status")){e.preventDefault();runWorkspace(()=>store.setProperty(file,"status",group==="—"?"":group));}}}>
            <div className="cw-board-heading">{view.group==="type"?kindLabel(group):group} <span>{items.length}</span></div>
            <VirtualRows units={makeUnits(items,"summary",{...view,group:"none"},1,store,new Set(),rowMetrics)} render={r=>renderTile(r,0,"summary")}/>
          </div>)}</div>:
          <VirtualRows key={scope+":"+mode} units={units} initial={view.scroll} columns={columns} render={renderTile} onScrollPosition={onScrollPosition}
            header={mode==="table"?<div className="cw-table-header"><span>{tr("Name","名称")}</span><span>{tr("Type","类型")}</span><span>{tr("Modified","修改时间")}</span><span>{tr("Tags","标签")}</span></div>:undefined}/>}
      </div>
      </>}
    </div>
  </div>;
}
