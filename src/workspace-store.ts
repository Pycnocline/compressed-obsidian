import {isList,type DataRecord} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {isStorageIdentifier,type SearchMode} from "./workspace-search-model";
import { Component, Notice, TFile, TFolder, getAllTags, getLinkpath, type App, type Editor, type MarkdownFileInfo, type MarkdownView, type WorkspaceLeaf } from "obsidian";
import { ASSET_ROOT, INDEX_PATH, NOTE_ROOT, WORKSPACE_ROOT, collectionResources, contentHash, defaultProject, readProject, defaultQuery, defaultView, hasQuery, isManagedNote, isMetadata, isSyncRecovery, legacyId, managedAssetHash, managedId, matchesRule, mergeIndex, newId, readIndex, resourceKind, safeExtension, safeName, validTitle, visibleResources, wouldCycle, type Appearance, type CollectionKind, type CollectionRecord, type ProjectDetails, type ProjectTask, type Resource, type ResourceRecord, type ScopeRecord, type SessionState, type ViewConfig, type WorkspaceIndex } from "./workspace-model";
import {dayKey} from "./dashboard-model";
import {tagValues,editSourceTag,editSourceProperties} from "./workspace-tags";
import { parseShortcut } from "./link/shortcut";
import { defaults, tr, type EditorSettings } from "./settings";

const stores = new WeakMap<App, WorkspaceStore>();
export const workspaceStore = (app:App) => stores.get(app);
const openingScopes=new WeakMap<WorkspaceLeaf,{file:TFile;scope:string}>();
export function rememberResourceOpen(leaf:WorkspaceLeaf,file:TFile,scope:string){openingScopes.set(leaf,{file,scope});}
export function resourceOpenScope(leaf:WorkspaceLeaf,file:TFile){const entry=openingScopes.get(leaf);return entry?.file===file?entry.scope:undefined;}

const unique = (ids:string[]) => [...new Set(ids)];
const sameStringArray=(a:readonly string[]|undefined,b:readonly string[]|undefined)=>a===b||(!!a&&!!b&&a.length===b.length&&a.every((v,i)=>v===b[i]));
const sameViewField=(a:unknown,b:unknown)=>Object.is(a,b)||(a!==null&&b!==null&&typeof a==="object"&&typeof b==="object"&&JSON.stringify(a)===JSON.stringify(b));
function collectTags(cache:NonNullable<ReturnType<App["metadataCache"]["getFileCache"]>>):string[]{
  return unique([...(getAllTags(cache)??[]),...tagValues(cache.frontmatter?.tags,cache.frontmatter?.tag)]);
}
export const RESOURCE_DRAG_TYPE="application/x-compressed-resource";
export const TAG_DRAG_TYPE="application/x-compressed-tag";
export const ROOT_SCOPE = "all";
export const UNREFERENCED_SCOPE = "unreferenced";
export const RECENT_SCOPE = "recent";
export const SHORTCUT_SCOPE = "shortcuts";
export const UNTAGGED_SCOPE = "untagged";
export const ARCHIVED_SCOPE = "archived";
export const PHYSICAL_SCOPE = "physical:";
export const TAG_SCOPE = "tag:";
export const PROPERTY_SCOPE = "property:";
export const COLLECTION_SCOPE = "collection:";
export const collectionId = (scope:string) => scope.startsWith(COLLECTION_SCOPE)?scope.slice(COLLECTION_SCOPE.length):undefined;

export class WorkspaceStore extends Component {
  readonly resources = new Map<string, Resource>();
  readonly collections = new Map<string, CollectionRecord>();
  private readonly paths = new Map<string,string>();
  private readonly pendingMetadata=new Set<string>();
  private readonly records = new Map<string,ResourceRecord>();
  private readonly scopes = new Map<string,ScopeRecord>();
  private readonly refs = new Map<string,Set<string>>();
  private readonly shortcutReferenceReads=new Map<string,symbol>();
  private readonly parents = new Map<string,Set<string>>();
  private readonly listeners = new Set<()=>void>();
  private readonly summaries = new Map<string,{modified:number,text:string}>();
  private readonly pendingResources = new Map<string,ResourceRecord>();
  private readonly pendingDaily=new Map<string,Promise<TFile>>();
  private readonly pendingProjectPlans=new Map<string,Promise<TFile>>();
  private readonly pendingCollections = new Map<string,CollectionRecord>();
  private readonly pendingScopes = new Map<string,ScopeRecord>();
  private readonly imports = new Map<string,Promise<TFile>>();
  private readonly hashes = new Map<string,Set<string>>();
  private readonly derivedChildren = new Map<string,Set<string>>();
  private readonly folders = new Map<string,Promise<void>>();
  private timer: ReturnType<typeof scheduleTimeout>|undefined;
  private frame: number|undefined;
  private writes = Promise.resolve();
  private disposed = false;
  private blocked = false;
  private replacingIndex=false;
  private clock = 0;
  private generation=0;
  private dataVersion=0;
  private metaVersion=0;
  private cachedAll?:{v:number;all:Resource[];active:Resource[]};
  private cachedTags?:{v:number;value:string[]};
  private cachedPropKeys?:{v:number;value:string[]};
  private cachedUnref?:{v:number;value:boolean};
  private readonly childrenCache=new Map<string,Resource[]>();
  private readonly cachedCollectionCounts=new Map<string,number>();
  private readonly localScroll=new Map<string,number>();
  private readonly localSelected=new Map<string,string|undefined>();
  private readonly localSession=new Map<string,string[]>();
  private readonly viewCache=new Map<string,{base:ViewConfig;scroll:number;selected?:string;recent?:string[];session?:string[];value:ViewConfig}>();
  private recentTimer:ReturnType<typeof scheduleTimeout>|undefined;
  private readonly recentStorageKey="compressed-workspace-recent";
  private lastWrittenIndex?:string;
  private indexReady=false;
  private refReady=false;
  private refScan=0;
  private recentIds:string[]=[];
  private activeScope = ROOT_SCOPE;
  private readonly defaultViewConfig=defaultView();
  enabled = true;
  openSearch?:(query:string,mode:SearchMode)=>void;
  layoutWidth=defaults.workspaceTwoColumnWidth;
  dailyNoteScope=defaults.dailyNoteScope;
  toolbarPreferences=defaults.workspaceToolbar;
  calendarPosition:EditorSettings["workspaceCalendarPosition"]=defaults.workspaceCalendarPosition;
  tagDragEnabled=defaults.workspaceTagDragEnabled;
  hideEmptyUnreferenced=defaults.workspaceHideEmptyUnreferenced;
  hideEmptyShortcuts=defaults.workspaceHideEmptyShortcuts;
  hideLinkExtension=defaults.hideLinkExtension;
  private markMetaChanged(){
    this.metaVersion++;
    this.childrenCache.clear();
    this.cachedCollectionCounts.clear();
  }
  private markDataChanged(){
    this.dataVersion++;
    this.markMetaChanged();
  }
  setLayoutSettings(settings:EditorSettings){
    this.dailyNoteScope=settings.dailyNoteScope;
    if(JSON.stringify(this.toolbarPreferences)!==JSON.stringify(settings.workspaceToolbar)||this.layoutWidth!==settings.workspaceTwoColumnWidth||this.calendarPosition!==settings.workspaceCalendarPosition||this.tagDragEnabled!==settings.workspaceTagDragEnabled||this.hideLinkExtension!==settings.hideLinkExtension||this.hideEmptyUnreferenced!==settings.workspaceHideEmptyUnreferenced||this.hideEmptyShortcuts!==settings.workspaceHideEmptyShortcuts){
      this.toolbarPreferences=settings.workspaceToolbar;this.layoutWidth=settings.workspaceTwoColumnWidth;this.calendarPosition=settings.workspaceCalendarPosition;this.tagDragEnabled=settings.workspaceTagDragEnabled;this.hideLinkExtension=settings.hideLinkExtension;this.hideEmptyUnreferenced=settings.workspaceHideEmptyUnreferenced;this.hideEmptyShortcuts=settings.workspaceHideEmptyShortcuts;this.markDataChanged();this.changed();
    }
  }
  readonly ready:Promise<void>;

  constructor(readonly app:App) {
    super();
    // resourceFor can resolve an individual open file immediately. The full
    // inventory is built once, after the persisted identities are loaded.
    // Do not construct a provisional inventory just to replace it.
    stores.set(app,this);
    this.ready=this.initialize();
  }
  get revision(){return this.generation;}
  get initialized(){return this.indexReady;}
  get referencesReady(){return this.refReady;}
  get storageBlocked(){return this.blocked;}
  get scope(){return this.activeScope;}
  setScope(scope:string){if(this.activeScope===scope)return;this.activeScope=scope;this.changed();}
  notifyResourceOpen(){this.changed();}
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>this.listeners.delete(fn);};
  getSnapshot=()=>this.generation;
  private changed(){
    if(this.disposed||this.frame!==undefined)return;
    this.frame=window.requestAnimationFrame(()=>{this.frame=undefined;this.generation++;for(const listener of this.listeners)listener();});
  }
  private tick(){this.clock=Math.max(Date.now(),this.clock+1);return this.clock;}
  private report(error:unknown){
    console.error("Compressed Obsidian: workspace",error);
    if(error instanceof SchemaVersionError){
      new Notice(tr(
        `Workspace index uses newer schema version v${error.foundVersion} (supported v${error.supportedVersion}). Existing files are preserved read-only; please update the plugin.`,
        `工作台索引使用了更新的数据格式 v${error.foundVersion}（当前插件支持 v${error.supportedVersion}）。已保留现有文件并转为只读保护，请更新插件。`,
      ),10000);
      return;
    }
    new Notice(tr("Workspace metadata could not be saved. Existing files were kept.","工作台元数据无法保存，已保留实际文件。"));
  }
  private flushLocalRecent(){
    if(this.recentTimer!==undefined){cancelTimeout(this.recentTimer);this.recentTimer=undefined;}
    try{this.app.saveLocalStorage?.(this.recentStorageKey,this.recentIds);}catch{/* Local storage may be unavailable in restricted contexts. */}
  }
  private persistLocalRecent(){
    if(this.disposed||this.recentTimer!==undefined)return;
    this.recentTimer=scheduleTimeout(()=>{this.recentTimer=undefined;this.flushLocalRecent();},1000);
  }
  private async initialize(){
    try{
      const file=this.app.vault.getFileByPath(INDEX_PATH);
      if(file){const raw=await this.app.vault.read(file);this.lastWrittenIndex=raw;this.applyIndex(readIndex(raw),false);}
      else if(await this.app.vault.adapter.exists(INDEX_PATH)){const raw=await this.app.vault.adapter.read(INDEX_PATH);this.lastWrittenIndex=raw;this.applyIndex(readIndex(raw),false);}
      this.indexReady=true;
      this.blocked=false;
    }catch(error){this.blocked=true;this.report(error);}
    try{
      const stored:unknown=this.app.loadLocalStorage?.(this.recentStorageKey);
      if(Array.isArray(stored)&&stored.every((x):x is string=>typeof x==="string"))this.recentIds=unique(stored).slice(0,100);
    }catch{/* Ignore unreadable local recent history. */}
    if(!this.recentIds.length){
      const seeded=this.scopes.get(ROOT_SCOPE)?.view.recentIds;
      if(seeded?.length)this.recentIds=unique(seeded).slice(0,100);
    }
    // Reconcile files that arrived while loading the index without reading them.
    this.reindex();
    this.changed();
    void this.scanReferences();
  }
  private markUnavailable(path:string){
    for(const [p,id] of [...this.paths])if(p===path||p.startsWith(path+"/")){
      const r=this.resources.get(id);if(r){this.resources.set(id,{...r,available:false});this.saveResource({...r,updated:this.tick()});}
      this.clearReferences(id);
    }
    this.markDataChanged();this.changed();
  }
  onload(){
    const {vault,metadataCache,workspace}=this.app;
    this.registerEvent(vault.on("create",file=>{
      if(isSyncRecovery(file.path))return;
      if(file instanceof TFile&&!isMetadata(file.path)){this.indexFile(file);if(file.extension==="link")void this.indexShortcutReferences(file);this.changed();}
      if(file instanceof TFile&&isMetadata(file.path))void this.reloadIndex();
      if(file instanceof TFolder)this.changed();
    }));
    this.registerEvent(vault.on("modify",file=>{
      if(isSyncRecovery(file.path))return;
      if(!(file instanceof TFile))return;
      if(isMetadata(file.path)){void this.reloadIndex();return;}
      const r=this.indexFile(file);if(file.extension==="link")void this.indexShortcutReferences(file);this.changed();
      if(r.hash&&this.records.has(r.id))void this.refreshHash(file,r.id).catch(error=>console.warn("Compressed Obsidian: cannot refresh attachment hash",error));
    }));
    this.registerEvent(vault.on("rename",(file,oldPath)=>{
      if(isSyncRecovery(file.path)){if(!isSyncRecovery(oldPath))this.markUnavailable(oldPath);return;}
      if(isSyncRecovery(oldPath)){this.reindex();this.changed();return;}
      if(file instanceof TFile){
        if(isMetadata(oldPath)||isMetadata(file.path)){this.blocked=true;this.changed();return;}
        this.renamePath(oldPath,file);
      }else if(file instanceof TFolder){
        // Preserve identity for every descendant even if a folder is renamed
        // rather than individual file events being emitted.
        for(const [path,id] of [...this.paths])if(path.startsWith(oldPath+"/")){
          const moved=vault.getFileByPath(file.path+path.slice(oldPath.length));
          if(moved)this.renamePath(path,moved,id);
        }
      }
      this.changed();
    }));
    this.registerEvent(vault.on("delete",file=>{
      if(isSyncRecovery(file.path))return;
      if(isMetadata(file.path)){this.blocked=true;this.changed();return;}
      this.markUnavailable(file.path);
    }));
    this.registerEvent(metadataCache.on("changed",file=>{
      if(isMetadata(file.path))return;
      const before=this.resources.get(this.paths.get(file.path)||"");
      const r=this.indexFile(file);
      let titleUpdated=false;
      const title=r.properties.title;
      if(typeof title==="string"&&title.trim()&&title.trim()!==r.title&&this.records.has(r.id)&&!this.blocked){
        const next={...r,title:title.trim(),updated:this.tick()};this.resources.set(r.id,next);this.markDataChanged();this.saveResource(next);titleUpdated=true;
      }
      const refsChanged=this.indexReferences(file);
      if(r!==before||titleUpdated||refsChanged)this.changed();
    }));
    this.registerEvent(metadataCache.on("resolve",file=>{if(isMetadata(file.path))return;if(this.indexReferences(file))this.changed();}));
    this.registerEvent(metadataCache.on("resolved",()=>{
      for(const path of [...this.pendingMetadata]){
        const file=vault.getFileByPath(path);if(!file){this.pendingMetadata.delete(path);continue;}
        if(metadataCache.getFileCache(file))this.indexFile(file);
      }
      this.changed();if(!this.refReady)void this.scanReferences();
    }));
    this.registerEvent(workspace.on("file-open",file=>{
      if(!this.enabled||!file||isMetadata(file.path))return;
      const r=this.resourceFor(file);
      let didChange=false;
      if(this.recentIds[0]!==r.id){
        this.recentIds=[r.id,...this.recentIds.filter(id=>id!==r.id)].slice(0,100);
        this.persistLocalRecent();
        didChange=true;
      }
      const id=collectionId(this.activeScope),c=id?this.collections.get(id):undefined;
      if(c&&!c.archived&&!c.deleted&&!this.blocked){
        const view=this.view(this.activeScope);
        if(view.selected!==r.id||!view.session.includes(r.id)){
          this.localSelected.set(this.activeScope,r.id);
          this.localSession.set(this.activeScope,unique([r.id,...view.session]).slice(0,40));
          didChange=true;
        }
      }
      if(didChange)this.changed();
    }));
  }
  onunload(){
    this.disposed=true;this.refScan++;
    if(this.frame!==undefined)window.cancelAnimationFrame(this.frame);
    if(this.timer!==undefined)cancelTimeout(this.timer);
    if(this.recentTimer!==undefined)this.flushLocalRecent();
    this.listeners.clear();
    if(stores.get(this.app)===this)stores.delete(this.app);
    void this.flush().catch(error=>this.report(error));
  }
  private reindex(){
    const files=this.app.vault.getFiles().filter(f=>!isMetadata(f.path));
    const present=new Set(files.map(f=>f.path));
    for(const [id,r] of this.resources)if(!present.has(r.path))this.resources.set(id,{...r,available:false});
    for(const f of files)this.indexFile(f);
    this.markDataChanged();
  }
  private applyIndex(index:WorkspaceIndex,refreshFiles=true){
    const previous=new Map(this.records);
    const merged=mergeIndex(index,{version:1,resources:[...this.records.values()],collections:[...this.collections.values()],scopes:[...this.scopes.values()]});
    this.records.clear();this.collections.clear();this.scopes.clear();
    for(const r of merged.resources){this.records.set(r.id,r);this.clock=Math.max(this.clock,r.updated);}
    for(const c of merged.collections){this.collections.set(c.id,c);this.clock=Math.max(this.clock,c.updated);}
    for(const s of merged.scopes){this.scopes.set(s.id,s);this.clock=Math.max(this.clock,s.updated);}
    for(const r of this.records.values())if(!r.deleted){
      const before=previous.get(r.id);
      if(before?.path!==r.path&&before&&this.paths.get(before.path)===r.id)this.paths.delete(before.path);
      const old=this.paths.get(r.path);
      if(old&&old!==r.id){this.resources.delete(old);this.clearReferences(old);}
      this.paths.set(r.path,r.id);
      if(refreshFiles&&(old!==r.id||before?.updated!==r.updated)){
        const file=this.app.vault.getFileByPath(r.path);
        if(file)this.indexFile(file);
        else if(this.resources.has(r.id))this.resources.set(r.id,{...this.resources.get(r.id)!,...r,available:false});
      }
    }
    this.markDataChanged();
  }
  private async reloadIndex(){
    if(this.disposed||this.replacingIndex)return;
    try{
      const file=this.app.vault.getFileByPath(INDEX_PATH);if(!file)return;
      const raw=await this.app.vault.read(file);
      if(this.replacingIndex||this.disposed)return;
      if(raw===this.lastWrittenIndex){this.blocked=false;this.indexReady=true;return;}
      const disk=readIndex(raw);
      if(this.replacingIndex||this.disposed)return;
      this.applyIndex(disk);this.blocked=false;this.indexReady=true;this.changed();
    }catch(error){this.blocked=true;this.report(error);this.changed();}
  }
  /** Apply a verified historical index as an exact replacement, not LWW
   * merge with old in-memory records. Guard against unsaved local changes. */
  async replaceIndexFromBackup(raw:string,expected?:string):Promise<boolean>{
    const restored=readIndex(raw);
    await this.flush();await this.writes;
    if(this.disposed||this.replacingIndex||this.pendingResources.size||this.pendingCollections.size||this.pendingScopes.size)return false;
    const previousBlocked=this.blocked;
    this.replacingIndex=true;this.blocked=true;
    let committed=false;
    try{
      const file=this.app.vault.getFileByPath(INDEX_PATH);
      if(file){
        if(expected===undefined)return false;
        await this.app.vault.process(file,current=>{if(current!==expected)throw Error("Workspace changed during restore");return raw;});
      }else{
        if(expected!==undefined)return false;
        await this.ensureFolder(WORKSPACE_ROOT);
        await this.app.vault.create(INDEX_PATH,raw);
      }
      this.lastWrittenIndex=raw;
      committed=true;
      const oldRecords=new Map(this.records),oldPaths=new Map(this.paths);
      const nextLivePaths=new Map<string,string>();
      for(const r of restored.resources)if(!r.deleted)nextLivePaths.set(r.path,r.id);
      let identitiesChanged=!this.refReady;
      if(!identitiesChanged){
        for(const [path,id] of nextLivePaths)if(oldPaths.get(path)!==id){identitiesChanged=true;break;}
      }
      if(!identitiesChanged){
        for(const [id,rec] of oldRecords)if(!rec.deleted&&!nextLivePaths.has(rec.path)){
          const f=this.app.vault.getFileByPath(rec.path);
          if(f){
            const cache=this.app.metadataCache.getFileCache(f);
            const declaredId=isManagedNote(f.path)&&typeof cache?.frontmatter?.["compressed-id"]==="string"?cache.frontmatter["compressed-id"]:undefined;
            if((declaredId||managedId(f.path)||legacyId(f.path))!==id){identitiesChanged=true;break;}
          }
        }
      }
      this.viewCache.clear();
      if(identitiesChanged){
        // Clear data derived from the old metadata before indexing again.
        this.refScan++;this.refReady=false;this.records.clear();this.collections.clear();this.scopes.clear();
        this.resources.clear();this.paths.clear();this.hashes.clear();this.derivedChildren.clear();this.refs.clear();this.parents.clear();
        this.summaries.clear();this.shortcutReferenceReads.clear();
        this.applyIndex(restored);this.reindex();this.indexReady=true;
        this.blocked=false;this.changed();void this.scanReferences();return true;
      }
      this.records.clear();this.collections.clear();this.scopes.clear();
      for(const r of restored.resources){this.records.set(r.id,r);this.clock=Math.max(this.clock,r.updated);}
      for(const c of restored.collections){this.collections.set(c.id,c);this.clock=Math.max(this.clock,c.updated);}
      for(const s of restored.scopes){this.scopes.set(s.id,s);this.clock=Math.max(this.clock,s.updated);}
      for(const [id,rec] of this.records){
        const prevRec=oldRecords.get(id);
        if(prevRec&&JSON.stringify(prevRec)===JSON.stringify(rec))continue;
        if(rec.deleted){
          const f=this.app.vault.getFileByPath(rec.path);
          if(f)this.indexFile(f);
          else{
            const res=this.resources.get(id);
            if(res)this.setResource({...res,available:false,deleted:true,updated:rec.updated});
          }
        }else{
          const res=this.resources.get(id);
          if(res)this.setResource({...res,title:rec.title??res.title,names:rec.names,derivedFrom:rec.derivedFrom,hash:rec.hash??res.hash,icon:rec.icon,color:rec.color,backgroundColor:rec.backgroundColor,hidden:rec.hidden,archived:rec.archived,deleted:rec.deleted,updated:rec.updated});
          else{const f=this.app.vault.getFileByPath(rec.path);if(f)this.indexFile(f);}
        }
      }
      for(const [id,oldRec] of oldRecords)if(!this.records.has(id)){
        const f=this.app.vault.getFileByPath(oldRec.path);
        if(f)this.indexFile(f);
        else{this.resources.delete(id);if(this.paths.get(oldRec.path)===id)this.paths.delete(oldRec.path);}
      }
      this.indexReady=true;this.blocked=false;this.markDataChanged();this.changed();return true;
    }finally{
      this.replacingIndex=false;
      if(!committed)this.blocked=previousBlocked;
    }
  }
  private requireWritable(){if(this.blocked)throw Error(tr("Workspace index is invalid or missing. Restore it before changing organization.","工作台索引无效或丢失，请先恢复索引。"));}
  private indexFile(file:TFile):Resource{
    const cache=this.app.metadataCache.getFileCache(file);
    const prior=this.resources.get(this.paths.get(file.path)||"");
    const properties:Record<string,unknown>=cache?{...cache.frontmatter}:{...prior?.properties};delete properties.position;
    if(file.extension==="md"&&!cache)this.pendingMetadata.add(file.path);else this.pendingMetadata.delete(file.path);
    const storedId=this.paths.get(file.path);
    const declaredId=isManagedNote(file.path)&&typeof properties["compressed-id"]==="string"?properties["compressed-id"]:undefined;
    const id=storedId||declaredId||managedId(file.path)||legacyId(file.path);
    let record=this.records.get(id);
    // If a file arrives at a previously renamed path, give it its own identity.
    const key=record&&record.path!==file.path?newId():id;
    if(key!==id)record=undefined;
    const declared=typeof properties.title==="string"&&properties.title.trim()?properties.title.trim():undefined;
    const title=record?.title||(file.extension==="md"?declared:undefined)||(isManagedNote(file.path)?tr("Untitled note","未命名笔记"):file.extension==="md"?file.basename:file.name);
    const r:Resource={...record,id:key,path:file.path,title,updated:record?.updated??0,
      hash:record?.hash||managedAssetHash(file.path),kind:resourceKind(file.extension),extension:file.extension,
      created:file.stat.ctime,modified:file.stat.mtime,size:file.stat.size,tags:cache?collectTags(cache):prior?.tags??[],properties,available:true, tasks:cache?{total:cache.listItems?.filter(x=>x.task!==undefined).length||0,done:cache.listItems?.filter(x=>x.task!==undefined&&x.task!==" ").length||0}:prior?.tasks??{total:0,done:0}};
    this.paths.set(file.path,key);
    return this.setResource(r)?r:(this.resources.get(key)??r);
  }
  private setResource(resource:Resource):boolean{
    const old=this.resources.get(resource.id);
    const metaChanged=!old||old.path!==resource.path||old.title!==resource.title||old.available!==resource.available||old.archived!==resource.archived||old.hidden!==resource.hidden||old.kind!==resource.kind||old.extension!==resource.extension||old.hash!==resource.hash||old.icon!==resource.icon||old.color!==resource.color||old.backgroundColor!==resource.backgroundColor||old.updated!==resource.updated||old.tasks?.total!==resource.tasks?.total||old.tasks?.done!==resource.tasks?.done||!sameStringArray(old.tags,resource.tags)||!sameStringArray(old.derivedFrom,resource.derivedFrom)||!sameStringArray(old.names,resource.names)||JSON.stringify(old.properties)!==JSON.stringify(resource.properties);
    const statChanged=!old||old.modified!==resource.modified||old.size!==resource.size||old.created!==resource.created;
    if(!metaChanged&&!statChanged)return false;
    this.resources.set(resource.id,resource);
    if(metaChanged){
      if(old?.hash&&old.hash!==resource.hash){const ids=this.hashes.get(old.hash);ids?.delete(old.id);if(!ids?.size)this.hashes.delete(old.hash);}
      for(const parent of old?.derivedFrom||[]){const children=this.derivedChildren.get(parent);children?.delete(resource.id);if(children&&!children.size)this.derivedChildren.delete(parent);}
      for(const parent of resource.derivedFrom||[]){let children=this.derivedChildren.get(parent);if(!children)this.derivedChildren.set(parent,children=new Set());children.add(resource.id);}
      if(resource.hash){let ids=this.hashes.get(resource.hash);if(!ids)this.hashes.set(resource.hash,ids=new Set());ids.add(resource.id);}
      this.markDataChanged();
    }else{
      this.dataVersion++;
    }
    return true;
  }
  private async refreshHash(file:TFile,id:string){
    const stamp=file.stat.mtime,bytes=await this.app.vault.readBinary(file),hash=await contentHash(bytes);
    if(this.disposed||file.stat.mtime!==stamp||this.paths.get(file.path)!==id)return;
    const r=this.resources.get(id);if(!r||r.hash===hash)return;
    const next={...r,hash,updated:this.tick()};this.setResource(next);this.saveResource(next);this.changed();
  }
  resourceFor(file:TFile):Resource{return this.resources.get(this.paths.get(file.path)||"")??this.indexFile(file);}
  resourceAt(path:string):Resource|undefined{const id=this.paths.get(path);return id?this.resources.get(id):undefined;}
  titleFor(file:TFile):string{return this.displayTitle(this.resourceFor(file));}
  displayTitle(r:Resource):string{
    const managed=isManagedNote(r.path)||!!managedAssetHash(r.path);
    const aliases=isList(r.properties.aliases)?r.properties.aliases:typeof r.properties.aliases==="string"?[r.properties.aliases]:[];
    const logical=[r.title,r.properties.title,...(r.names??[]),...aliases].find((value):value is string=>typeof value==="string"&&!!value.trim()&&(!managed||!isStorageIdentifier(value)));
    const title=logical||(managed?(r.extension==="md"?tr("Untitled note","未命名笔记"):tr("Untitled attachment","未命名附件")):r.path);
    return r.extension==="link"&&this.hideLinkExtension?title.replace(/\.link$/i,""):title;
  }

  fileFor(id:string):TFile|null{const r=this.resources.get(id);return r?.available?this.app.vault.getFileByPath(r.path):null;}
  private saveResource(r:ResourceRecord){
    if(this.replacingIndex)return;
    const record:ResourceRecord={id:r.id,path:r.path,title:r.title,names:r.names,derivedFrom:r.derivedFrom,hash:r.hash,icon:r.icon,color:r.color,backgroundColor:r.backgroundColor,hidden:r.hidden,updated:r.updated,deleted:r.deleted,archived:r.archived};
    this.records.set(record.id,record);this.pendingResources.set(record.id,record);this.queueWrite();
  }
  private renamePath(oldPath:string,file:TFile,knownId?:string){
    const id=knownId||this.paths.get(oldPath);
    if(!id){this.indexFile(file);return;}
    const old=this.resources.get(id);
    this.paths.delete(oldPath);this.pendingMetadata.delete(oldPath);
    const transient=this.paths.get(file.path);
    if(transient&&transient!==id){this.resources.delete(transient);this.clearReferences(transient);}
    this.paths.set(file.path,id);
    if(old){
      const title=this.records.get(id)?.title||((file.extension==="md")?file.basename:file.name);
      if(this.enabled||this.records.has(id))this.saveResource({...old,path:file.path,title,updated:this.tick()});
    }
    this.indexFile(file);
    this.markDataChanged();this.changed();
  }
  private queueWrite(){
    if(this.disposed||this.blocked)return;
    if(this.timer!==undefined)cancelTimeout(this.timer);
    this.timer=scheduleTimeout(()=>{this.timer=undefined;void this.flush().catch(error=>this.report(error));},180);
  }
  async flush():Promise<void>{
    if(!this.pendingResources.size&&!this.pendingCollections.size&&!this.pendingScopes.size)return;
    if(this.timer!==undefined){cancelTimeout(this.timer);this.timer=undefined;}
    const run=async()=>{
      this.requireWritable();
      const patch:WorkspaceIndex={version:1,resources:[...this.pendingResources.values()],collections:[...this.pendingCollections.values()],scopes:[...this.pendingScopes.values()]};
      if(!patch.resources.length&&!patch.collections.length&&!patch.scopes.length)return;
      await this.ensureFolder(WORKSPACE_ROOT);
      let file=this.app.vault.getFileByPath(INDEX_PATH);
      const serialize=(index:WorkspaceIndex)=>JSON.stringify(index,null,2)+"\n";
      let previousWritten=this.lastWrittenIndex;
      if(!file){
        try{const initial=serialize(patch);this.lastWrittenIndex=initial;previousWritten=initial;file=await this.app.vault.create(INDEX_PATH,initial);}
        catch(error){previousWritten=undefined;file=this.app.vault.getFileByPath(INDEX_PATH);if(!file)throw error;}
      }
      let written:WorkspaceIndex|undefined,diskUnchanged=false;
      await this.app.vault.process(file,raw=>{diskUnchanged=previousWritten!==undefined&&raw===previousWritten;written=mergeIndex(readIndex(raw),patch);const out=serialize(written);this.lastWrittenIndex=out;return out;});
      const clear=<T extends {id:string}>(pending:Map<string,T>,done:T[])=>{for(const r of done)if(pending.get(r.id)===r)pending.delete(r.id);};
      clear(this.pendingResources,patch.resources);clear(this.pendingCollections,patch.collections);clear(this.pendingScopes,patch.scopes);
      if(written&&!diskUnchanged)this.applyIndex(written);
    };
    const task=this.writes.then(run);
    this.writes=task.catch(()=>undefined);
    return task;
  }
  ensureFolder(path:string):Promise<void>{
    if(!path)return Promise.resolve();
    const existing=this.app.vault.getAbstractFileByPath(path);
    if(existing instanceof TFolder)return Promise.resolve();
    if(existing)return Promise.reject(Error("Storage path is occupied by a file: "+path));
    const pending=this.folders.get(path);if(pending)return pending;
    const task=(async()=>{
      const parent=path.includes("/")?path.slice(0,path.lastIndexOf("/")):"";
      if(parent)await this.ensureFolder(parent);
      try{await this.app.vault.createFolder(path);}catch(error){if(!(this.app.vault.getAbstractFileByPath(path) instanceof TFolder))throw error;}
    })();
    this.folders.set(path,task);
    void task.finally(()=>this.folders.delete(path)).catch(()=>{});
    return task;
  }
  listCollections(includeArchived=false):CollectionRecord[]{
    return [...this.collections.values()].filter(c=>!c.deleted&&(includeArchived||!this.isArchived(c.id)));
  }
  isArchived(id:string):boolean{
    const seen=new Set<string>();let c=this.collections.get(id);
    while(c&&!seen.has(c.id)){if(c.archived)return true;seen.add(c.id);c=c.parent?this.collections.get(c.parent):undefined;}
    return false;
  }
  collection(scope:string):CollectionRecord|undefined{const id=collectionId(scope);const c=id?this.collections.get(id):undefined;return c&&!c.deleted?c:undefined;}
  createCollection(title:string,kind:CollectionKind,parent?:string):CollectionRecord{
    this.requireWritable();if(!validTitle(title))throw Error("Invalid title");
    if(parent&&!this.listCollections(true).some(c=>c.id===parent))throw Error("Invalid parent");
    const c:CollectionRecord={id:newId(),title:title.trim(),kind,parent,members:[],query:defaultQuery(),view:defaultView(),related:[],project:kind==="project"?defaultProject():undefined,archived:false,updated:this.tick()};
    this.saveCollection(c);return c;
  }
  private saveCollection(c:CollectionRecord){this.collections.set(c.id,c);this.pendingCollections.set(c.id,c);this.markDataChanged();this.queueWrite();this.changed();}
  updateCollection(id:string,patch:Partial<Omit<CollectionRecord,"id"|"updated">>){
    this.requireWritable();const current=this.collections.get(id);if(!current||current.deleted)throw Error("Unknown collection");
    const next={...current,...patch,updated:this.tick()};
    if(next.kind==="project"&&!next.project)next.project=defaultProject();
    if(!validTitle(next.title)||wouldCycle(id,next.parent,this.listCollections(true)))throw Error(tr("Invalid name or circular folder relationship.","名称无效或文件夹关系形成循环。"));
    this.saveCollection(next);return next;
  }
  collectionDescendants(id:string):string[]{
    const children=new Map<string,string[]>();
    for(const c of this.listCollections(true))if(c.parent){const list=children.get(c.parent)??[];list.push(c.id);children.set(c.parent,list);}
    const seen=new Set([id]),queue=[id];
    for(let i=0;i<queue.length;i++)for(const child of children.get(queue[i]!)??[])if(!seen.has(child)){seen.add(child);queue.push(child);}
    return queue.slice(1);
  }
  canMoveCollection(id:string,parent?:string):boolean{
    const c=this.collections.get(id),p=parent?this.collections.get(parent):undefined;
    return !!c&&!c.deleted&&(!parent||!!p&&!p.deleted)&&!wouldCycle(id,parent,this.listCollections(true));
  }
  moveCollection(id:string,parent?:string,target?:string,after=false){
    this.requireWritable();if(!this.canMoveCollection(id,parent))throw Error(tr("Cannot move a folder into itself or a descendant.","不能将文件夹移入自身或子级。"));
    const c=this.collections.get(id)!;
    if(c.parent!==parent)this.updateCollection(id,{parent});
    const root=this.view(ROOT_SCOPE),order=new Map(root.navOrder.map((id,i)=>[id,i]));
    const siblings=this.listCollections(true).filter(x=>x.parent===parent&&x.id!==id).sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity)||a.title.localeCompare(b.title)).map(x=>x.id);
    const index=target?siblings.indexOf(target):-1;siblings.splice(index<0?siblings.length:index+(after?1:0),0,id);
    const set=new Set(siblings);
    this.setView(ROOT_SCOPE,{navOrder:[...root.navOrder.filter(x=>!set.has(x)),...siblings],navClosed:parent?root.navClosed.filter(x=>x!==parent):root.navClosed});
  }
  removeCollection(id:string,recursive=false){
    this.requireWritable();
    const c=this.collections.get(id);if(!c||c.deleted)return;
    const removed=new Set([id,...(recursive?this.collectionDescendants(id):[])]);
    if(!recursive)for(const child of this.listCollections(true))if(child.parent===id)this.updateCollection(child.id,{parent:c.parent});
    for(const rid of removed)this.updateCollection(rid,{deleted:true});
    for(const item of this.listCollections(true))if(item.related.some(x=>removed.has(x)))this.updateCollection(item.id,{related:item.related.filter(x=>!removed.has(x))});
    const root=this.view(ROOT_SCOPE);
    this.setView(ROOT_SCOPE,{shortcutIds:root.shortcutIds.filter(x=>!x.startsWith(COLLECTION_SCOPE)||!removed.has(x.slice(COLLECTION_SCOPE.length))),navClosed:root.navClosed.filter(x=>!removed.has(x)),navOrder:root.navOrder.filter(x=>!removed.has(x))});
  }
  updateProject(id:string,patch:Partial<ProjectDetails>){
    const c=this.collection(COLLECTION_SCOPE+id);
    if(c?.kind!=="project")throw Error(tr("Not a project","不是项目"));
    return this.updateCollection(id,{project:readProject({...c.project||defaultProject(),...patch})});
  }
  addProjectTask(id:string,title:string){
    const c=this.collection(COLLECTION_SCOPE+id);if(!validTitle(title))throw Error(tr("Enter a valid task name.","请输入有效任务名称。"));
    const task:ProjectTask={id:newId(),title:title.trim(),done:false};this.updateProject(id,{tasks:[...c?.project?.tasks||[],task]});return task;
  }
  updateProjectTask(id:string,taskId:string,patch:Partial<Pick<ProjectTask,"title"|"done">>|null){
    const c=this.collection(COLLECTION_SCOPE+id);
    const tasks=c?.project?.tasks||[];if(!tasks.some(t=>t.id===taskId))return;
    if(patch?.title!==undefined&&!validTitle(patch.title))throw Error(tr("Enter a valid task name.","请输入有效任务名称。"));
    this.updateProject(id,{tasks:patch===null?tasks.filter(t=>t.id!==taskId):tasks.map(t=>t.id===taskId?{...t,...patch}:t)});
  }
  async openProjectPlan(id:string):Promise<TFile>{
    const c=this.collection(COLLECTION_SCOPE+id);if(c?.kind!=="project")throw Error(tr("Not a project","不是项目"));
    const existing=c.project?.plan?this.fileFor(c.project.plan):undefined;if(existing)return existing;
    const pending=this.pendingProjectPlans.get(id);if(pending)return pending;
    const operation=(async()=>{
      const file=await this.createNote(c.title.slice(0,220)+" – "+tr("Plan","计划"),COLLECTION_SCOPE+id,tr("## Milestones\n\n## Next steps\n","## 里程碑\n\n## 下一步\n"));
      this.updateProject(id,{plan:this.resourceFor(file).id});await this.flush();return file;
    })();
    this.pendingProjectPlans.set(id,operation);
    try{return await operation;}finally{if(this.pendingProjectPlans.get(id)===operation)this.pendingProjectPlans.delete(id);}
  }
  addMembers(id:string,ids:string[]){
    const c=this.collections.get(id);if(!c||c.deleted)throw Error("Unknown collection");
    const members=unique([...c.members,...ids]);
    const membership={...Object.fromEntries(c.members.map(id=>[id,{present:true,updated:c.updated}])),...c.membership};
    for(const id of ids)Object.defineProperty(membership,id,{value:{present:true,updated:this.tick()},enumerable:true,configurable:true,writable:true});
    for(const rid of ids){const r=this.resources.get(rid);if(r)this.saveResource({...r,updated:this.tick()});}
    this.updateCollection(id,{members,membership});
  }
  moveMember(rid:string,target:string,origin?:string){
    this.requireWritable();if(!this.fileFor(rid)||!this.collection(COLLECTION_SCOPE+target))return;
    if(origin===target)return;
    const source=origin?this.collection(COLLECTION_SCOPE+origin):undefined;
    if(!this.collections.get(target)?.members.includes(rid))this.addMembers(target,[rid]);
    if(source?.members.includes(rid))this.removeMember(source.id,rid);
  }
  removeMember(id:string,rid:string){
    const c=this.collections.get(id);if(!c)return;
    const membership={...Object.fromEntries(c.members.map(id=>[id,{present:true,updated:c.updated}])),...c.membership,[rid]:{present:false,updated:this.tick()}};
    this.updateCollection(id,{members:c.members.filter(x=>x!==rid),membership,home:c.home===rid?undefined:c.home,project:c.project?.plan===rid?{...c.project,plan:undefined}:c.project});
  }
  setHome(id:string,rid:string|undefined){
    if(rid){const r=this.resources.get(rid);if(r?.kind!=="note")throw Error("Homepage must be a note");this.addMembers(id,[rid]);}
    this.updateCollection(id,{home:rid});
  }
  view(scope:string):ViewConfig{
    const base=this.collection(scope)?.view||this.scopes.get(scope)?.view||this.defaultViewConfig;
    const scroll=this.localScroll.has(scope)?this.localScroll.get(scope)!:base.scroll;
    const selected=this.localSelected.has(scope)?this.localSelected.get(scope):base.selected;
    const recent=scope===ROOT_SCOPE&&this.recentIds.length?this.recentIds:base.recentIds;
    const session=this.localSession.get(scope)??base.session;
    if(scroll===base.scroll&&selected===base.selected&&recent===base.recentIds&&session===base.session)return base;
    const cached=this.viewCache.get(scope);
    if(cached&&cached.base===base&&cached.scroll===scroll&&cached.selected===selected&&cached.recent===recent&&cached.session===session)return cached.value;
    const value:ViewConfig={...base,scroll,selected,recentIds:recent,session};
    this.viewCache.set(scope,{base,scroll,selected,recent,session,value});
    return value;
  }
  recordOpen(scope:string,id:string){
    const current=this.view(scope);
    const nextSession=[id,...current.session.filter(x=>x!==id)].slice(0,40);
    if(current.selected===id&&sameStringArray(current.session,nextSession))return;
    this.localSelected.set(scope,id);
    this.localSession.set(scope,nextSession);
    this.changed();
  }
  setView(scope:string,patch:Partial<ViewConfig>){
    this.requireWritable();
    const base=this.collection(scope)?.view||this.scopes.get(scope)?.view||this.defaultViewConfig;
    const previous=this.view(scope);
    let uiChanged=false;
    if("scroll" in patch){
      const nextScroll=patch.scroll??0;
      if(nextScroll!==previous.scroll)this.localScroll.set(scope,nextScroll);
    }
    const entries=Object.entries(patch).filter(([key])=>key!=="scroll"&&key!=="selected");
    const hasOtherDurable=entries.length>0;
    if("selected" in patch&&patch.selected!==previous.selected){
      this.localSelected.set(scope,patch.selected);
      uiChanged=true;
    }
    const durablePatch=Object.fromEntries(hasOtherDurable&&"selected" in patch?[...entries,["selected",patch.selected]]:entries) as Partial<ViewConfig>;
    const durableChanged=Object.entries(durablePatch).some(([key,value])=>!sameViewField(base[key as keyof ViewConfig],value));
    if(!durableChanged){
      if(uiChanged)this.changed();
      return;
    }
    if("recentIds" in durablePatch&&scope===ROOT_SCOPE&&Array.isArray(durablePatch.recentIds)){
      this.recentIds=durablePatch.recentIds;
      this.persistLocalRecent();
    }
    if("session" in durablePatch)this.localSession.delete(scope);
    if("selected" in durablePatch)this.localSelected.delete(scope);
    const view={...base,...durablePatch};
    const c=this.collection(scope);
    if(c){this.updateCollection(c.id,{view});return;}
    const item:ScopeRecord={id:scope,view,updated:this.tick()};
    this.scopes.set(scope,item);this.pendingScopes.set(scope,item);this.markDataChanged();this.queueWrite();this.changed();
  }
  captureSession(scope:string){
    const c=this.collection(scope);if(!c||this.blocked)return;
    const current=this.view(scope),ids=new Set([...current.session,...this.baseResources(scope).map(r=>r.id)]);
    const states:Record<string,SessionState>={...current.sessionStates};
    const session:string[]=[];
    for(const leaf of this.app.workspace.getLeavesOfType("markdown")){
      const view=leaf.view as MarkdownView;if(!view.file)continue;
      const r=this.resourceFor(view.file);if(!ids.has(r.id))continue;
      const state=leaf.getViewState().state as {mode?:"source"|"preview";source?:boolean}|undefined;
      const ephemeral=leaf.getEphemeralState() as {scroll?:number}|undefined;
      const cursor=view.getMode()==="source"?view.editor.getCursor():undefined;
      states[r.id]={mode:state?.mode,source:state?.source,line:cursor?.line,ch:cursor?.ch,scroll:typeof ephemeral?.scroll==="number"?ephemeral.scroll:undefined};
      session.push(r.id);
    }
    const selected=this.app.workspace.getActiveFile();
    const selectedId=selected?this.resourceFor(selected).id:current.selected;
    this.setView(scope,{session:unique([...session,...current.session]).slice(0,40),sessionStates:states,selected:selectedId&&ids.has(selectedId)?selectedId:current.selected});
  }
  async restoreSession(scope:string){
    const config=this.view(scope);
    for(const id of [...config.session].reverse()){
      const file=this.fileFor(id);if(!file)continue;
      const session=config.sessionStates[id];
      let leaf=this.app.workspace.getLeavesOfType("markdown").find(l=>(l.view as MarkdownView).file===file);
      if(!leaf){leaf=this.app.workspace.getLeaf("tab");await leaf.openFile(file,{active:false,state:session?.mode?{mode:session.mode,source:session.source}:undefined});}
      if(session&&file.extension==="md"){
        const state=leaf.getViewState();
        if(session.mode)await leaf.setViewState({...state,state:{...state.state,mode:session.mode,source:session.source}});
        const view=leaf.view as MarkdownView;
        if(view.getMode()==="source"&&typeof session.line==="number")view.editor.setCursor({line:session.line,ch:session.ch||0});
        if(typeof session.scroll==="number")leaf.setEphemeralState({...leaf.getEphemeralState(),scroll:session.scroll});
      }
      if(id===config.selected)this.app.workspace.setActiveLeaf(leaf,{focus:false});
    }
  }
  private availableResources(){
    if(this.cachedAll?.v===this.dataVersion)return this.cachedAll;
    const all:Resource[]=[],active:Resource[]=[];
    for(const r of this.resources.values()){
      if(!r.available)continue;
      all.push(r);
      if(!r.archived)active.push(r);
    }
    this.cachedAll={v:this.dataVersion,all,active};
    return this.cachedAll;
  }
  get all(){return this.availableResources().all;}
  private isUnreferencedAttachment(r:Resource){return r.available&&!r.archived&&r.kind!=="note"&&!this.parents.get(r.id)?.size&&!r.derivedFrom?.length;}
  hasUnreferencedAttachments(){
    if(!this.refReady)return false;
    if(this.cachedUnref?.v===this.metaVersion)return this.cachedUnref.value;
    let value=false;
    for(const r of this.resources.values())if(this.isUnreferencedAttachment(r)){value=true;break;}
    this.cachedUnref={v:this.metaVersion,value};
    return value;
  }
  visibleShortcutIds(){
    return this.view(ROOT_SCOPE).shortcutIds.filter(id=>{
      if(id===SHORTCUT_SCOPE)return false;
      if(id.startsWith("resource:")){const r=this.resources.get(id.slice(9));return !!r?.available&&!r.archived;}
      if(id.startsWith(COLLECTION_SCOPE)){const c=this.collection(id);return !!c&&!this.isArchived(c.id);}
      return true;
    });
  }
  baseResources(scope:string):Resource[]{
    const {all:every,active:all}=this.availableResources();
    if(scope===ARCHIVED_SCOPE)return every.filter(r=>r.archived);
    const c=this.collection(scope);
    if(c){
      if(c.kind!=="query"&&!hasQuery(c.query)&&!c.view.descendants){
        const ids=new Set<string>();
        for(const id of c.members){
          const r=this.resources.get(id);
          if(!r?.available||r.archived)continue;
          ids.add(r.id);
          if(r.kind==="note")for(const child of this.children(r.id))if(!child.archived)ids.add(child.id);
        }
        const result:Resource[]=[];
        for(const id of ids){const r=this.resources.get(id);if(r?.available&&!r.archived)result.push(r);}
        return result;
      }
      const descendants=new Set([c.id]);
      if(c.view.descendants){let changed=true;while(changed){changed=false;for(const item of this.listCollections())if(item.parent&&descendants.has(item.parent)&&!descendants.has(item.id)){descendants.add(item.id);changed=true;}}}
      const directIds=new Set<string>();for(const id of descendants){const folder=this.collections.get(id);if(folder)for(const r of collectionResources(folder,all))directIds.add(r.id);}
      const direct=all.filter(r=>directIds.has(r.id));
      const ids=new Set(direct.map(r=>r.id));
      for(const resource of direct)if(resource.kind==="note")for(const child of this.children(resource.id))ids.add(child.id);
      return all.filter(r=>ids.has(r.id));
    }
    if(scope===UNREFERENCED_SCOPE)return this.refReady?all.filter(r=>this.isUnreferencedAttachment(r)):[];
    if(scope===RECENT_SCOPE)return this.recentResources();
    if(scope===SHORTCUT_SCOPE){const ids=new Set(this.view(ROOT_SCOPE).shortcutIds.filter(x=>x.startsWith("resource:")).map(x=>x.slice(9)));return all.filter(r=>ids.has(r.id));}
    if(scope===UNTAGGED_SCOPE)return all.filter(r=>r.kind==="note"&&!r.tags.length);
    if(scope.startsWith(PHYSICAL_SCOPE)){const path=scope.slice(PHYSICAL_SCOPE.length);return all.filter(r=>!path||r.path.startsWith(path+"/"));}
    if(scope.startsWith(TAG_SCOPE))return all.filter(r=>matchesRule(r,{...defaultQuery(),tag:scope.slice(TAG_SCOPE.length)}));
    if(scope.startsWith(PROPERTY_SCOPE)){
      const [property,value]=scope.slice(PROPERTY_SCOPE.length).split("\u0000");
      return all.filter(r=>matchesRule(r,{...defaultQuery(),property:property||"",value:value||""}));
    }
    return all;
  }
  entries(scope:string,sort=true){
    const view=scope===ARCHIVED_SCOPE?{...this.view(scope),showHidden:true,hiddenPattern:""}:this.view(scope),base=this.baseResources(scope);
    const c=this.collection(scope);
    let candidates=base;
    if(scope!==ARCHIVED_SCOPE&&["tree","list","summary"].includes(view.mode)&&view.kind==="all"&&!view.filter&&base.some(r=>r.kind!=="note")){
      const visibleNotes=new Set(visibleResources(base.filter(r=>r.kind==="note"),view,false).map(r=>r.id));
      const nested=(r:Resource)=>[...this.parents.get(r.id)||[],...r.derivedFrom||[]].some(id=>visibleNotes.has(id));
      if(view.mode==="tree"||view.mode==="list"&&scope!==RECENT_SCOPE&&scope!==SHORTCUT_SCOPE)candidates=base.filter(r=>r.kind==="note"||!nested(r));
      else if(c&&view.mode==="summary"){
        const explicit=new Set(collectionResources(c,this.availableResources().all).map(r=>r.id));
        candidates=base.filter(r=>r.kind==="note"||explicit.has(r.id)||!nested(r));
      }
    }
    return visibleResources(candidates,view,sort);
  }
  recentResources():Resource[]{
    // Opening history is already bounded and ordered newest first. Use
    // resource IDs directly rather than scanning and sorting the vault.
    const ids=this.recentIds.length?this.recentIds:this.view(ROOT_SCOPE).recentIds;
    return ids.map(id=>this.resources.get(id)).filter((r):r is Resource=>!!r?.available&&!r.archived);
  }
  refreshMigratedMetadata(){
    this.reindex();
    this.changed();void this.scanReferences();
  }
  collectionCount(id:string):number{
    const cached=this.cachedCollectionCounts.get(id);
    if(cached!==undefined)return cached;
    const count=this.entries(COLLECTION_SCOPE+id,false).length;
    this.cachedCollectionCounts.set(id,count);
    return count;
  }
  tags():string[]{
    if(this.cachedTags?.v===this.metaVersion)return this.cachedTags.value;
    const value=unique(this.availableResources().active.flatMap(r=>r.tags.flatMap(t=>{const parts=t.split("/");return parts.map((_,i)=>parts.slice(0,i+1).join("/"));}))).sort((a,b)=>a.localeCompare(b));
    this.cachedTags={v:this.metaVersion,value};
    return value;
  }
  propertyValues(key:string):string[]{return unique(this.availableResources().active.flatMap(r=>{const value=r.properties[key];return value===undefined||value===null?[]:(Array.isArray(value)?value:[value]).filter(x=>typeof x==="string"||typeof x==="number"||typeof x==="boolean").map(String);})).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));}
  async setResourceArchived(id:string,archived:boolean){
    this.requireWritable();
    const r=this.resources.get(id);if(!r?.available||!!r.archived===archived)return;
    const next={...r,archived,updated:this.tick()};this.setResource(next);this.saveResource(next);this.changed();await this.flush();
  }
  async resourceAppearance(id:string,patch:Appearance){
    this.requireWritable();const r=this.resources.get(id);if(!r)return;
    const next={...r,...patch,updated:this.tick()};this.setResource(next);this.saveResource(next);await this.flush();this.changed();
  }
  toggleShortcut(id:string){const list=this.view(ROOT_SCOPE).shortcutIds;this.setView(ROOT_SCOPE,{shortcutIds:list.includes(id)?list.filter(x=>x!==id):[...list,id]});}
  propertyMutation?:(file:TFile,edit:(source:string)=>string)=>Promise<void>;
  private async updateTag(id:string,tag:string,remove:boolean){
    this.requireWritable();const file=this.fileFor(id);if(!file||file.extension!=="md")throw Error("Missing Markdown note");
    const edit=(source:string)=>editSourceTag(source,tag,remove);
    if(this.propertyMutation)await this.propertyMutation(file,edit);
    else{
      for(const leaf of this.app.workspace.getLeavesOfType("markdown")){const v=leaf.view as MarkdownView;if(v.file===file)await v.save();}
      await this.app.vault.process(file,edit);
    }
    // Native cache changes are asynchronous. The file is authoritative.
    this.changed();
  }
  async addTag(id:string,tag:string){await this.updateTag(id,tag,false);}
  async removeTag(id:string,tag:string){await this.updateTag(id,tag,true);}
  async duplicateResource(id:string,scope=this.activeScope):Promise<TFile>{
    const file=this.fileFor(id);if(!file)throw Error("Missing resource");
    if(file.extension==="md"){
      const original=await this.app.vault.cachedRead(file);
      const copy=await this.createNote(this.titleFor(file)+" "+tr("copy","副本"),scope,original.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,""));
      await this.app.fileManager.processFrontMatter(copy,(fm:DataRecord)=>{const properties=this.resourceFor(file).properties;for(const [key,value] of Object.entries(properties))if(!["title","compressed-id","aliases"].includes(key))fm[key]=value;});
      return copy;
    }
    const c=this.collection(scope);if(c)this.addMembers(c.id,[id]);return file;
  }
  propertyKeys():string[]{
    if(this.cachedPropKeys?.v===this.metaVersion)return this.cachedPropKeys.value;
    const value=unique(this.availableResources().active.flatMap(r=>Object.keys(r.properties))).filter(k=>!["compressed-id","title","aliases","tags"].includes(k)).sort();
    this.cachedPropKeys={v:this.metaVersion,value};
    return value;
  }
  physicalFolders():string[]{return this.app.vault.getAllLoadedFiles().filter((f):f is TFolder=>f instanceof TFolder&&!f.isRoot()&&f.path!==WORKSPACE_ROOT&&!f.path.startsWith(WORKSPACE_ROOT+"/")).map(f=>f.path).sort();}
  private clearReferences(id:string){
    const existing=this.refs.get(id);
    if(!existing)return;
    for(const target of existing){const parents=this.parents.get(target);parents?.delete(id);if(!parents?.size)this.parents.delete(target);}
    this.refs.delete(id);
    this.markDataChanged();
  }
  private async indexShortcutReferences(file:TFile){
    if(file.extension!=="link"||isMetadata(file.path))return;
    const id=this.resourceFor(file).id,token=Symbol();this.shortcutReferenceReads.set(id,token);
    const targets=new Set<string>();
    try{
      if(file.stat.size<=131072){
        const doc=parseShortcut(await this.app.vault.cachedRead(file));
        const paths=[doc.cover,doc.target.kind==="file"?doc.target.path:undefined,doc.target.kind==="view"&&typeof doc.target.state.file==="string"?doc.target.state.file:undefined];
        for(const path of paths){const dest=path?this.app.vault.getFileByPath(path):null;if(dest&&!isMetadata(dest.path))targets.add(this.resourceFor(dest).id);}
      }
    }catch{/* Invalid shortcuts are displayed as repairable resources. */}
    if(this.disposed||this.shortcutReferenceReads.get(id)!==token)return;
    this.shortcutReferenceReads.delete(id);
    if(this.fileFor(id)!==file)return;
    if(this.setReferenceTargets(id,targets))this.changed();
  }
  private setReferenceTargets(source:string,targets:Set<string>):boolean{
    const prev=this.refs.get(source);
    if(prev&&prev.size===targets.size){
      let same=true;
      for(const t of targets)if(!prev.has(t)){same=false;break;}
      if(same)return false;
    }
    if(prev)for(const target of prev){const parents=this.parents.get(target);parents?.delete(source);if(!parents?.size)this.parents.delete(target);}
    this.refs.set(source,targets);
    for(const target of targets){let parents=this.parents.get(target);if(!parents)this.parents.set(target,parents=new Set());parents.add(source);}
    this.markDataChanged();
    return true;
  }
  private indexReferences(file:TFile):boolean{
    if(file.extension!=="md"||isMetadata(file.path))return false;
    const source=this.resourceFor(file).id;
    const cache=this.app.metadataCache.getFileCache(file);
    const links=cache?[...(cache.links||[]),...(cache.embeds||[])]:[];
    const targets=new Set<string>();
    for(const link of links){
      const dest=this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link),file.path);
      if(dest&&!isMetadata(dest.path))targets.add(this.resourceFor(dest).id);
    }
    // Resolved references also include links from properties supported by host.
    for(const path of Object.keys(this.app.metadataCache.resolvedLinks[file.path]||{})){
      const dest=this.app.vault.getFileByPath(path);if(dest&&!isMetadata(path))targets.add(this.resourceFor(dest).id);
    }
    return this.setReferenceTargets(source,targets);
  }
  private async scanReferences(){
    if(!this.indexReady&&!this.blocked)return;
    const serial=++this.refScan;
    await new Promise<void>(r=>scheduleTimeout(r,0));
    if(this.disposed||serial!==this.refScan)return;
    const files=this.app.vault.getMarkdownFiles();
    for(let i=0;i<files.length;i+=200){
      if(this.disposed||serial!==this.refScan)return;
      for(const f of files.slice(i,i+200))this.indexReferences(f);
      if(i+200<files.length)await new Promise<void>(r=>scheduleTimeout(r,0));
    }
    for(const file of this.app.vault.getFiles().filter(f=>f.extension==="link")){if(this.disposed||serial!==this.refScan)return;await this.indexShortcutReferences(file);}
    if(!this.disposed&&serial===this.refScan){this.refReady=files.every(f=>this.app.metadataCache.getFileCache(f)!==null);this.changed();}
  }
  children(id:string):Resource[]{
    const cached=this.childrenCache.get(id);
    if(cached)return cached;
    const ids=new Set<string>();
    for(const x of this.refs.get(id)||[])ids.add(x);
    for(const x of this.derivedChildren.get(id)||[])ids.add(x);
    const out:Resource[]=[];
    for(const x of ids){const r=this.resources.get(x);if(r?.available&&r.kind!=="note")out.push(r);}
    this.childrenCache.set(id,out);
    return out;
  }
  async addDerived(file:TFile,sources:string[],scope?:string){
    const r=this.resourceFor(file),next={...r,derivedFrom:unique([...(r.derivedFrom||[]),...sources]),updated:this.tick()};
    this.setResource(next);this.saveResource(next);
    const c=scope?this.collection(scope):undefined;if(c)this.addMembers(c.id,[r.id]);
    await this.flush();this.changed();
  }
  references(id:string):Resource[]{return [...new Set([...(this.parents.get(id)||[]),...(this.resources.get(id)?.derivedFrom||[])])].map(x=>this.resources.get(x)).filter((r):r is Resource=>!!r?.available);}
  async summary(r:Resource):Promise<string>{
    if(r.kind!=="note"||r.size>512*1024)return "";
    const cached=this.summaries.get(r.id);if(cached?.modified===r.modified)return cached.text;
    const file=this.fileFor(r.id);if(!file)return "";
    const text=(await this.app.vault.cachedRead(file)).replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/,"").replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g,"").replace(/^[#>*\s-]+/gm,"").replace(/\s+/g," ").trim().slice(0,1024);
    this.summaries.set(r.id,{modified:r.modified,text});
    while(this.summaries.size>128)this.summaries.delete(this.summaries.keys().next().value!);
    return text;
  }
  async createUntitledNote(scope=this.activeScope):Promise<TFile>{
    await this.ready;this.requireWritable();
    // Reserve titles even when several create commands execute together.
    const base=tr("Untitled","未命名"),used=new Set([...this.all.map(r=>(r.title||r.path).toLocaleLowerCase()),...this.untitledReservations]);
    let title=base,i=1;
    while(used.has(title.toLocaleLowerCase()))title=base+" "+i++;
    this.untitledReservations.add(title.toLocaleLowerCase());
    try{return await this.createNote(title,scope);}finally{this.untitledReservations.delete(title.toLocaleLowerCase());}
  }
  private untitledReservations=new Set<string>();
  dailyScope(current=this.activeScope){
    const selected=this.dailyNoteScope==="current"?current:this.dailyNoteScope;
    const c=this.collection(selected);
    return c&&c.kind!=="query"&&!this.isArchived(c.id)?COLLECTION_SCOPE+c.id:ROOT_SCOPE;
  }
  findDailyNote(day:Date){
    const key=dayKey(day);
    const r=this.all.find(r=>r.kind==="note"&&!r.archived&&(r.properties.date===key||r.title===key));
    return r?this.fileFor(r.id):undefined;
  }
  async organizeDaily(file:TFile,day:Date,scope=this.activeScope){
    await this.ready;if(!this.enabled||this.storageBlocked)return file;
    const r=this.resourceFor(file),c=this.collection(this.dailyScope(scope));
    if(c)this.addMembers(c.id,[r.id]);
    // The native daily note template may already define a date property.
    if(r.properties.date===undefined)await this.setProperty(file,"date",dayKey(day));
    await this.flush();return file;
  }
  dailyNote(day:Date,scope=this.activeScope):Promise<TFile>{
    const key=dayKey(day),existing=this.pendingDaily.get(key);
    if(existing)return existing;
    const pending=(async()=>{
      await this.ready;
      const found=this.findDailyNote(day);if(found)return found;
      const file=await this.createNote(key,this.dailyScope(scope));await this.setProperty(file,"date",key);await this.flush();return file;
    })();
    this.pendingDaily.set(key,pending);
    void pending.finally(()=>{if(this.pendingDaily.get(key)===pending)this.pendingDaily.delete(key);}).catch(()=>{});
    return pending;
  }
  async createNote(title:string,scope=this.activeScope,body=""):Promise<TFile>{
    await this.ready;this.requireWritable();if(!validTitle(title))throw Error("Invalid title");
    const id=newId();await this.ensureFolder(NOTE_ROOT);
    const c=this.collection(scope);
    if(!body&&c){let folder:CollectionRecord|undefined=c;const seen=new Set<string>();while(folder&&!seen.has(folder.id)){seen.add(folder.id);if(folder.template){const file=this.fileFor(folder.template);if(file){body=(await this.app.vault.cachedRead(file)).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,"").replace(/\{\{title\}\}/g,title.trim()).replace(/\{\{date\}\}/g,new Date().toLocaleDateString("en-CA")).replace(/\{\{cursor\}\}/g,"");}break;}folder=folder.parent?this.collections.get(folder.parent):undefined;}}
    const content="---\ncompressed-id: "+JSON.stringify(id)+"\ntitle: "+JSON.stringify(title.trim())+"\naliases:\n  - "+JSON.stringify(title.trim())+"\n---\n\n"+body;
    const file=await this.app.vault.create(NOTE_ROOT+"/"+id+".md",content);
    const r=this.indexFile(file);const record={...r,title:title.trim(),updated:this.tick()};
    this.setResource(record);this.saveResource(record);
    if(c)this.addMembers(c.id,[r.id]);
    if(scope.startsWith(TAG_SCOPE))await this.addTag(r.id,scope.slice(TAG_SCOPE.length));
    await this.flush();return file;
  }
  async adoptMigrated(file:TFile,id:string,title:string,hash?:string){
    this.requireWritable();const previous=this.resources.get(id),current=this.resourceFor(file);
    if(current.id!==id){this.resources.delete(current.id);this.paths.set(file.path,id);}
    const next={...current,...previous,id,path:file.path,title,hash:hash||previous?.hash,available:true,updated:this.tick()};
    this.setResource(next);this.saveResource(next);this.paths.set(file.path,id);this.markDataChanged();this.changed();
  }
  async mergeMigratedResource(from:string,to:string){
    if(from===to)return;
    const old=this.resources.get(from),target=this.resources.get(to);
    if(!old||!target)throw Error("Unknown resource in migration merge");
    const replace=(ids:string[])=>unique(ids.map(x=>x===from?to:x));
    const next={...target,names:unique([...(target.names||[]),...(old.names||[]),old.title||old.path]),derivedFrom:replace([...(target.derivedFrom||[]),...(old.derivedFrom||[])]),updated:this.tick()};
    this.setResource(next);this.saveResource(next);
    const view=(v:ViewConfig):ViewConfig=>{
      const positions={...v.positions};if(positions[from]&&!positions[to])positions[to]=positions[from]!;delete positions[from];
      const sessionStates={...v.sessionStates};if(sessionStates[from]&&!sessionStates[to])sessionStates[to]=sessionStates[from]!;delete sessionStates[from];
      return {...v,pinned:replace(v.pinned),order:replace(v.order),session:replace(v.session),selected:v.selected===from?to:v.selected,positions,sessionStates,recentIds:replace(v.recentIds),shortcutIds:unique(v.shortcutIds.map(x=>x==="resource:"+from?"resource:"+to:x))};
    };
    for(const c of this.listCollections(true)){
      if(c.members.includes(from)){this.addMembers(c.id,[to]);this.removeMember(c.id,from);}
      this.updateCollection(c.id,{view:view(this.view(COLLECTION_SCOPE+c.id)),home:c.home===from?to:c.home,template:c.template===from?to:c.template,project:c.project?.plan===from?{...c.project,plan:to}:c.project});
    }
    for(const scope of this.scopes.keys())this.setView(scope,view(this.view(scope)));
    for(const r of this.resources.values())if(r.derivedFrom?.includes(from)){const next={...r,derivedFrom:replace(r.derivedFrom),updated:this.tick()};this.setResource(next);this.saveResource(next);}
  }
  async restoreMigrationIndex(raw:string){
    const index=readIndex(raw);
    await this.writes;cancelTimeout(this.timer);
    this.pendingResources.clear();this.pendingCollections.clear();this.pendingScopes.clear();this.records.clear();this.collections.clear();this.scopes.clear();this.resources.clear();this.paths.clear();this.hashes.clear();this.derivedChildren.clear();this.refs.clear();this.parents.clear();
    this.applyIndex(index);this.reindex();this.blocked=false;this.indexReady=true;await this.ensureFolder(WORKSPACE_ROOT);
    const file=this.app.vault.getFileByPath(INDEX_PATH);
    this.lastWrittenIndex=raw;
    if(file)await this.app.vault.modify(file,raw);else await this.app.vault.create(INDEX_PATH,raw);
    this.markDataChanged();this.changed();void this.scanReferences();
  }
  async setProperty(file:TFile,key:string,value:string){
    this.requireWritable();
    for(const leaf of this.app.workspace.getLeavesOfType("markdown")){
      const view=leaf.view as MarkdownView;if(view.file===file)await view.save();
    }
    await this.app.fileManager.processFrontMatter(file,(frontmatter:DataRecord)=>{
      if(value)frontmatter[key]=value;else delete frontmatter[key];
    });
  }
  async renameResource(id:string,title:string){
    await this.ready;this.requireWritable();if(!validTitle(title))throw Error("Invalid title");
    const r=this.resources.get(id),file=this.fileFor(id);if(!r||!file)throw Error("Resource unavailable");
    const value=title.trim();
    if(file.extension==="md"){
      const edit=(source:string)=>editSourceProperties(source,frontmatter=>{
        const old=typeof frontmatter.title==="string"?frontmatter.title:r.title;
        const aliases=isList(frontmatter.aliases)?frontmatter.aliases:typeof frontmatter.aliases==="string"?[frontmatter.aliases]:[];
        frontmatter.title=value;
        frontmatter.aliases=unique([...aliases.filter((x:unknown):x is string=>typeof x==="string"),...(old?[old]:[]),value]);
      });
      if(this.propertyMutation)await this.propertyMutation(file,edit);
      else await this.app.vault.process(file,edit);
    }
    const current=this.resources.get(id)||r;
    const updated={...current,title:value,updated:this.tick()};
    this.setResource(updated);this.saveResource(updated);await this.flush();this.changed();
  }
  async importFile(file:File,scope?:string):Promise<TFile>{
    await this.ready;this.requireWritable();
    const bytes=await file.arrayBuffer(),hash=await contentHash(bytes);
    let task=this.imports.get(hash);
    if(!task){
      task=(async()=>{
        for(const candidateId of [...(this.hashes.get(hash)||[])]) {
          const existing=this.fileFor(candidateId);
          if(!existing)continue;
          const actual=await contentHash(await this.app.vault.readBinary(existing));
          if(actual===hash)return existing;
          const r=this.resources.get(candidateId);
          if(r){const next={...r,hash:actual,updated:this.tick()};this.setResource(next);this.saveResource(next);}
        }
        const ext=safeExtension(file.name),dir=ASSET_ROOT+"/"+hash.slice(0,2);await this.ensureFolder(dir);
        let path=dir+"/"+hash+(ext?"."+ext:"");
        // A user may edit an attachment in another app. Keep that file and
        // its links; allocate a new identity instead of overwriting it.
        const present=this.app.vault.getFileByPath(path);
        if(present){
          if(await contentHash(await this.app.vault.readBinary(present))===hash)return present;
          path=dir+"/"+hash+"-"+newId()+(ext?"."+ext:"");
        }
        try{return await this.app.vault.createBinary(path,bytes);}
        catch(error){const other=this.app.vault.getFileByPath(path);if(other&&await contentHash(await this.app.vault.readBinary(other))===hash)return other;throw error;}
      })();
      this.imports.set(hash,task);
      void task.finally(()=>this.imports.delete(hash)).catch(()=>{});
    }
    const saved=await task;
    const r=this.resourceFor(saved),name=safeName(file.name),old=this.records.get(r.id);
    const record={...r,title:old?.title||name,names:unique([...(old?.names||[]),name]),hash,updated:this.tick()};
    this.setResource(record);this.saveResource(record);
    if(scope){const c=this.collection(scope);if(c)this.addMembers(c.id,[r.id]);}
    await this.flush();this.changed();return saved;
  }
  link(file:TFile,sourcePath:string,embed:boolean):string{
    const r=this.resourceFor(file);
    const target=this.app.metadataCache.fileToLinktext(file,sourcePath,file.extension==="md").replace(/[\\\]]/g,"\\$&");
    const title=(r.title||file.basename).replace(/[|[\]\r\n\\]/g,"_");
    // Images keep their caption free for user-editable image attributes.
    const alias=!embed&&title!==file.basename?"|"+title:"";
    return (embed?"!":"")+"[["+target+alias+"]]";
  }
  async importIntoNative(event:ClipboardEvent|DragEvent,editor:Editor,info:MarkdownFileInfo|MarkdownView){
    if(!this.enabled)return;
    const data="clipboardData" in event?event.clipboardData:event.dataTransfer;
    const files=Array.from(data?.files||[]),resource=data?.getData(RESOURCE_DRAG_TYPE);if((!files.length&&!resource)||!info.file)return;
    if(event.defaultPrevented)return;
    event.preventDefault();const path=info.file.path,original=editor.getValue(),cursor=editor.getCursor();
    try{
      const links:string[]=[];
      const existing=resource?this.fileFor(resource):null;if(existing)links.push(this.link(existing,path,existing.extension!=="md"));
      for(const file of files){const saved=await this.importFile(file);links.push(this.link(saved,path,true));}
      if(info.file?.path!==path||editor.getValue()!==original){new Notice(tr("Attachments saved. The note changed; insert them from the workspace.","附件已保存，但原笔记已变化，请从工作台插入。"));return;}
      if(links.length)editor.replaceRange(links.join("\n\n"),cursor);
    }catch(error){this.report(error);}
  }
}
