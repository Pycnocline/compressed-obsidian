import {Component,MarkdownView,TFile,TFolder,Notice,type App} from "obsidian";
import {VersionWatch} from "./sync-watch";
import {hasRetryableDeferred} from "./sync-traffic";
import {observeDocuments} from "./workspace-documents";
import {conflictCount} from "./sync-report";
import {SyncEngine,type SyncReport,type Resolution} from "./sync-engine";
import {ObsidianSyncSource} from "./sync-source";
import {SnapshotRepository} from "./sync-storage";
import {RemoteChanged,RemoteThrottle} from "./sync-remote";
import type {CloudKind} from "./sync-cloud";
import {pluginKey} from "./sync-plugin-model";
import {INDEX_KEY,archiveUrl,normalizeRemoteUrl,limitBytes,readSyncConfig,type SyncConfig,type Change,type ConflictChoice} from "./sync-model";
import {isSyncRecovery} from "./workspace-model";
import type {WorkspaceStore} from "./workspace-store";
import {tr} from "./settings";
import {clearRoomCryptoCache,realtimeUrl} from "./collaboration-session";
import type {NoteEditor} from "./obsidian-editor";
import {SyncScheduler} from "./sync-scheduler";
import {SyncTransportRegistry,raceWithTimeout} from "./sync-transports";
import {SyncCollaborationManager,type CollaborationViewInfo} from "./sync-collaboration";
import {evaluateServerCompatibility,isPermanentVersionError,mergeServerCapabilities,type ServerCapabilities} from "./protocol-compat";

export {raceWithTimeout};

export class SyncController extends Component{
  readonly engine:SyncEngine;
  readonly source:ObsidianSyncSource;
  private readonly scheduler:SyncScheduler;
  private readonly transports:SyncTransportRegistry;
  private readonly collab:SyncCollaborationManager;
  private disposed=false;
  private jobRunning=false;
  private storageExclusiveRunning=false;
  private fileSyncRunning=false;
  fileSyncError="";
  private scheduling=false;
  cancelled=false;
  private ready=false;
  private config:SyncConfig;
  private lastGcAttempt=0;
  pluginFingerprint?:string;
  versionWatch?:VersionWatch;
  private notifiedVersion?:string;
  private watchEpoch=0;
  listeners=new Set<()=>void>();
  private syncConfigEpoch=0;
  private versionProbedEpoch=-1;

  message="";
  done=0;total=0;
  report?:SyncReport;
  error="";
  lastRemoteCheck=0;
  lastCompletedSync=0;
  serverCapabilities?:ServerCapabilities;

  constructor(
    private readonly app:App,
    initial:SyncConfig,
    private readonly workspaceStore:()=>WorkspaceStore|undefined,
    private readonly editor:(view:MarkdownView)=>NoteEditor|undefined,
    private readonly collaborationChanged:()=>void=()=>{},
    private readonly pluginVersion="",
  ){
    super();
    this.config=readSyncConfig(initial);
    const check=()=>{if(this.disposed||this.cancelled)throw Error("Job cancelled");};
    const checkDisposed=()=>{if(this.disposed)throw Error("Job cancelled");};
    const updateCapabilities=(caps:Partial<ServerCapabilities>)=>{
      const next=mergeServerCapabilities(this.serverCapabilities,caps);
      const changed=JSON.stringify(this.serverCapabilities)!==JSON.stringify(next);
      this.serverCapabilities=next;
      if(changed)this.emit();
    };
    this.transports=new SyncTransportRegistry(app,{
      isDisposed:()=>this.disposed,
      isJobRunning:()=>this.jobRunning,
      isCancelled:()=>this.cancelled,
      isReady:()=>this.ready,
      getConfig:()=>this.settings,
      onServerCapabilities:updateCapabilities,
      onCredentialsChanged:purpose=>{
        if(purpose==="sync")this.closeVersionWatch();
        clearRoomCryptoCache();
        this.scheduler.reschedule(true);
        this.emit();
        void this.transports.startPeerHosts();
      },
    });
    this.scheduler=new SyncScheduler(
      ()=>this.config,
      ()=>void this.tick(),
      {
        isHidden:()=>this.app.workspace.rootSplit.doc.visibilityState!=="visible",
        isWatching:()=>!!this.versionWatch?.ready,
        isAppliedVersion:etag=>this.transports.hasAppliedVersion(etag),
      },
    );
    const viewIds=new WeakMap<MarkdownView,string>();
    let nextViewId=0;
    const viewId=(view:MarkdownView)=>{
      let id=viewIds.get(view);
      if(!id){id="view-"+(++nextViewId);viewIds.set(view,id);}
      return id;
    };
    const toViewInfo=(view:MarkdownView):CollaborationViewInfo=>({
      id:viewId(view),
      path:view.file?.path??"",
      collaborationReady:!!this.editor(view)?.collaborationReady,
      richActive:!!this.editor(view)?.richActive,
      mode:view.getMode(),
    });
    this.collab=new SyncCollaborationManager(
      {
        configDir:app.vault.configDir,
        getConfig:()=>this.settings,
        isDisposed:()=>this.disposed,
        isReady:()=>this.ready,
        isStorageExclusiveRunning:()=>this.storageExclusiveRunning,
        checkpointLoaded:()=>this.engine.checkpointLoaded,
        initialSyncPending:()=>this.initialSyncPending,
        syncBaselineUrl:cfg=>this.transports.syncBaselineUrl(cfg??this.config),
        publishedEntry:(url,path)=>this.engine.publishedEntry(url,path),
        hasPublishedPath:(url,path)=>this.engine.hasPublishedPath(url,path),
        inspectEngine:async()=>{await this.engine.inspect();},
        protectNote:key=>this.engine.protectNote(key),
        protectRoomProjection:(key,markdown)=>this.engine.protectRoomProjection(key,markdown),
        getCredentials:(cfg,purpose)=>this.transports.credentials(cfg,purpose,false,false),
        resolveProbeCredentials:async(cfg,password,passphrase,syncPassword,syncPhrase)=>{
          const custom=cfg.collaborationMode==="server",purpose=custom?"collaboration":"sync";
          const old=await this.transports.credentials(cfg,purpose,true);
          const secret=(custom?password:syncPassword)||old.password;
          const phrase=!custom&&this.transports.managedKey(cfg,"sync")
            ?await this.transports.serverKey(cfg,"sync",secret,cfg.initialSyncMode!=="join")
            :(custom?passphrase:syncPhrase)||old.passphrase;
          return {
            url:custom?cfg.collaborationUrl:cfg.url,
            allowHttp:cfg.allowHttp,
            username:custom?cfg.collaborationUsername:cfg.username,
            password:secret,
            passphrase:phrase,
          };
        },
        getServerCapabilities:()=>this.serverCapabilities,
        onServerCapabilities:updateCapabilities,
        adapter:app.vault.adapter,
        getEditingViews:path=>this.editingViews(path).map(toViewInfo),
        getActiveNote:()=>{
          const view=this.app.workspace.getActiveViewOfType(MarkdownView);
          return view?.file?toViewInfo(view):undefined;
        },
        markDirty:key=>this.engine.mark(key),
        queueChange:()=>this.queueChange(),
        onChange:()=>this.collaborationChanged(),
        onEmit:()=>this.emit(),
        reportError:e=>{new Notice(tr("Collaboration: ","协作：")+String(e),8000);},
      },
      {translate:tr},
    );
    this.source=new ObsidianSyncSource(
      app,
      this.workspaceStore,
      check,
      ()=>({ids:this.config.profilePlugins,data:this.config.profileData}),
      (view,previous,next)=>{
        const p=view.file?.path??"";
        return !this.isCollaborating(p)&&!this.collab.joining.has(p)&&!this.collab.paused.has(p)&&!!this.editor(view)?.applySyncedEdit(previous,next);
      },
      ()=>limitBytes(this.config.maxFileMiB),
      checkDisposed,
    );
    // No file reads, hashing, directory creation, network or checkpoint load in constructor.
    this.engine=new SyncEngine(
      this.source,
      new SnapshotRepository(app.vault.adapter,app.vault.configDir+"/plugins/compressed-obsidian/sync-store"),
      (message,done=0,total=0)=>{this.message=message;this.done=done;this.total=total;this.emit();},
      check,
      ()=>this.config,
      checkDisposed,
    );
  }

  get paused(){return this.collab.paused;}
  get suspended(){return this.collab.suspended;}
  loadPaused(){return this.collab.loadPaused();}
  persistPaused(){return this.collab.persistPaused();}
  get autoJoinFailures(){return this.collab.autoJoinFailures;}
  get graceUntil(){return this.scheduler.graceUntil;}
  get serverVersion():string|null{return this.serverCapabilities?.version??null;}
  get serverCompatibility(){return evaluateServerCompatibility(this.pluginVersion,this.serverCapabilities);}
  retryCollaborationCompatibility(){this.collab.clearCompatibilityBlock();}
  get peers(){return this.transports.peers;}
  get settings(){return {...this.config};}
  get busy(){return this.jobRunning||this.engine.busy;}
  get fileSyncStatus():{phase:"off"|"syncing"|"error"|"conflict"|"pending"|"synced";label:string;detail:string}{
    const last=this.lastCompletedSync?tr("Last completed: ","上次完成：")+new Date(this.lastCompletedSync).toLocaleString():"";
    if(!this.config.url)return {phase:"off",label:tr("Not configured","未配置同步"),detail:""};
    if(this.fileSyncRunning)return {phase:"syncing",label:tr("Synchronizing files","正在同步文件"),detail:this.total?this.done+"/"+this.total:""};
    if(this.fileSyncError||this.report?.errors.length)return {phase:"error",label:tr("Synchronization error","同步错误"),detail:(this.fileSyncError||this.report?.errors[0]||"").slice(0,300)};
    if(this.report?.conflicts.length)return {phase:"conflict",label:tr("Conflicts to resolve","存在冲突")+" ("+conflictCount(this.report)+")",detail:last};
    if(this.initialSyncPending)return {phase:"pending",label:tr("Initial synchronization pending","等待首次同步"),detail:last};
    if(this.report?.deferred.length)return {phase:"pending",label:tr("Changes pending","待同步变更")+" ("+this.report.deferred.length+")",detail:last};
    if(this.report?.followup||this.report?.joining||this.engine.pendingChanges||!this.lastCompletedSync)return {phase:"pending",label:this.config.autoSync?tr("Waiting for synchronization","等待同步"):tr("Manual synchronization pending","等待手动同步"),detail:last};
    return {phase:"synced",label:tr("Last synchronization completed","上次同步已完成"),detail:last};
  }
  get initialSyncPending(){
    if(!this.config.url)return false;
    try{return this.engine.initialPending(this.transports.syncBaselineUrl(this.config),this.config.initialSyncMode);}catch{return true;}
  }
  private get archiveAutomatically(){return this.config.autoBackup&&this.config.archiveScheduled&&!!this.config.backupUrl;}
  private get liveSync(){return this.config.autoSync&&this.config.liveSync&&!!this.config.url;}

  subscribe(listener:()=>void){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
  private emit(){for(const fn of this.listeners)fn();}
  private editingViews(path:string){
    return this.app.workspace.getLeavesOfType("markdown").map(l=>l.view).filter((v):v is MarkdownView=>v instanceof MarkdownView&&v.file?.path===path&&v.getMode()==="source");
  }
  private remote(purpose:"sync"|"backup"="sync"){return this.transports.remote(purpose);}

  canCollaborate(path:string){return this.collab.canCollaborate(path);}
  isCollaborating(path:string){return this.collab.isCollaborating(path);}
  collaborationPaused(path:string){return this.collab.collaborationPaused(path);}
  collaborationFor(path:string){return this.collab.collaborationFor(path);}
  collaborationStatus(path:string,view?:MarkdownView){
    return this.collab.status(path,view?{mode:view.getMode(),collaborationReady:!!this.editor(view)?.collaborationReady}:undefined);
  }
  scheduleAutoCollaboration(delay=180){this.collab.scheduleAutoCollaboration(delay);}
  toggleCollaboration(path:string){return this.collab.toggleCollaboration(path);}
  agentEditAccess(path:string){return this.collab.agentEditAccess(path);}
  protectedNoteState(path:string){return this.collab.protectedNoteState(path,!!this.app.vault.getFileByPath(path));}
  hasOpenSyncNote(path:string){return this.app.workspace.getLeavesOfType("markdown").some(l=>l.getViewState()?.state?.file===path);}

  async replaceProtectedNote(choice:ConflictChoice,keep:"local"|"remote"){
    const path=choice.path.slice(6);
    const valid=()=>this.report?.deferredDetails?.some(d=>d.choice===choice)&&this.collab.paused.has(path)&&!this.collab.sessions.has(path)&&!this.collab.joining.has(path);
    await this.job(tr("Recovering protected note","正在恢复受保护笔记"),async()=>{
      if(!valid())throw Error(tr("The issue changed. Sync again.","问题状态已变化，请重新同步。"));
      await this.closeSyncNote(path);
      const remote=await this.remote();
      if(!valid())throw Error(tr("The issue changed. Sync again.","问题状态已变化，请重新同步。"));
      const document=this.collab.paused.get(path)!;
      await this.engine.replaceProtected(remote,choice,keep,this.config.syncBackend==="selfhost"&&this.config.collaborationMode!=="server");
      this.collab.paused.delete(path);
      try{await this.collab.persistPaused();}catch(error){this.collab.paused.set(path,document);throw error;}
      this.collab.suspended.delete(path);this.collab.autoJoinFailures.delete(path);
      this.engine.mark(choice.path);this.queueChange();
    },true,true);
    return this.sync();
  }

  async releaseProtectedNote(path:string){
    await this.collab.loadPaused();
    if(this.collab.sessions.has(path)||this.collab.joining.has(path))throw Error(tr("Leave collaboration before releasing a protected note","请先退出该笔记的协作房间"));
    if(!this.collab.paused.has(path))return;
    this.collab.suspended.add(path);
    await this.job(tr("Protecting note before release","释放保护前备份笔记"),async()=>{
      const key="vault/"+path;
      if(this.app.vault.getFileByPath(path)){
        await this.engine.protectNote(key);
      }else{
        const remote=await this.remote(),head=await remote.head(),entry=head.entries.find(e=>e.path===key);
        if(!entry)throw Error(tr("The protected file is missing locally and remotely. Restore a backup or recover the room before releasing protection.","本地和远端均没有该受保护文件。请先恢复备份或协作房间，避免丢失尚未确认的修改。"));
        const data=await remote.getBlob(entry,head.salt);
        if(!await this.source.apply({path:key,target:entry,data}))throw Error(tr("The file appeared or changed during recovery. Retry after reviewing it.","恢复期间文件已出现或发生变化，请检查后重试。"));
        await this.engine.protectNote(key);
      }
      this.collab.paused.delete(path);await this.collab.persistPaused();this.engine.mark(key);this.queueChange();
    });
  }

  async resumeProtectedCollaboration(path:string){
    await this.collab.loadPaused();
    const file=this.app.vault.getFileByPath(path);
    if(!file||this.config.collaborationMode==="off")throw Error(tr("Enable collaboration and make sure the note exists.","请先启用实时协作并确认笔记存在。"));
    this.collab.suspended.delete(path);this.collab.autoJoinFailures.delete(path);
    const leaf=this.app.workspace.getLeavesOfType("markdown").find(l=>l.getViewState()?.state?.file===path)??this.app.workspace.getLeaf("tab");
    await leaf.openFile(file,{state:{mode:"source",source:false}});
    this.app.workspace.setActiveLeaf(leaf,{focus:false});
    this.scheduleAutoCollaboration(0);this.emit();
  }

  async closeSyncNote(path:string){
    if(this.collab.sessions.has(path))await this.toggleCollaboration(path);
    for(const leaf of this.app.workspace.getLeavesOfType("markdown")){
      if(leaf.getViewState()?.state?.file!==path)continue;
      if(leaf.view instanceof MarkdownView&&leaf.view.getMode()==="source")await leaf.view.save();
      leaf.detach();
    }
  }

  syncIssueTitle(key:string){
    if(key===INDEX_KEY)return tr("Workspace index","工作台索引");
    const path=key.startsWith("vault/")?key.slice(6):key,store=this.workspaceStore?.();
    return store?.resourceAt(path)?.title??path;
  }

  onload(){
    const vault=this.app.vault;
    const mark=(f:unknown)=>{
      if(!this.ready)return;
      if(f instanceof TFile){
        if(isSyncRecovery(f.path))return;
        this.engine.mark("vault/"+f.path);
        if(this.collab.ownsPublishedFile(f.path,this.transports.remotes.get("sync")?.repo.url))return;
      }else if(f instanceof TFolder){
        if(isSyncRecovery(f.path))return;
        this.engine.invalidate();
      }
      this.queueChange();
    };
    this.registerEvent(vault.on("create",mark));
    this.registerEvent(vault.on("modify",mark));
    this.registerEvent(vault.on("delete",f=>{if(!this.ready)return;if(f instanceof TFile&&!isSyncRecovery(f.path)){this.engine.mark("vault/"+f.path);this.queueChange();}else mark(f);}));
    this.registerEvent(vault.on("rename",(file,old)=>{
      if(!this.ready)return;
      if(isSyncRecovery(old)||isSyncRecovery(file.path)){
        if(file instanceof TFile){if(!isSyncRecovery(old))this.engine.mark("vault/"+old);if(!isSyncRecovery(file.path))this.engine.mark("vault/"+file.path);}else this.engine.invalidate();
        this.queueChange();return;
      }
      const move=(from:string,to:string)=>{
        this.engine.rename("vault/"+from,"vault/"+to);
        this.collab.handleRename(from,to);
      };
      if(file instanceof TFile)move(old,file.path);
      else if(file instanceof TFolder){
        const root=file.path,walk=(folder:TFolder)=>{
          for(const child of folder.children){
            if(child instanceof TFolder)walk(child);
            else if(child instanceof TFile&&child.path.startsWith(root+"/"))move(old+child.path.slice(root.length),child.path);
          }
        };
        walk(file);this.engine.invalidate();
      }
      this.queueChange();
    }));
    this.registerEvent(this.app.workspace.on("editor-change",(_editor,info)=>{
      const path=info.file?.path;
      if(this.ready&&path&&this.isCollaborating(path)){
        this.engine.mark("vault/"+path);
        if(!this.collab.ownsPublishedFile(path,this.transports.remotes.get("sync")?.repo.url))this.queueChange();
      }
    }));
    this.registerEvent(this.app.workspace.on("layout-change",()=>{if(hasRetryableDeferred(this.report))this.queueChange();this.scheduleAutoCollaboration();}));
    this.registerEvent(this.app.workspace.on("file-open",()=>{if(hasRetryableDeferred(this.report))this.queueChange();this.scheduleAutoCollaboration();}));
    this.registerEvent(this.app.workspace.on("active-leaf-change",()=>this.scheduleAutoCollaboration()));
    observeDocuments(this,this.app,doc=>{
      const focusout=()=>{if(hasRetryableDeferred(this.report))this.queueChange();};
      const visibility=()=>{if(doc.visibilityState==="visible"&&this.liveSync)this.scheduler.onVisibilityVisible();};
      doc.addEventListener("focusout",focusout);doc.addEventListener("visibilitychange",visibility);
      return ()=>{doc.removeEventListener("focusout",focusout);doc.removeEventListener("visibilitychange",visibility);};
    });
    this.app.workspace.onLayoutReady(()=>{
      if(this.disposed)return;
      this.ready=true;
      this.scheduler.start();
      void this.transports.startPeerHosts();
      this.scheduleAutoCollaboration();
    });
  }

  onunload(){
    this.disposed=true;
    this.closeVersionWatch();
    this.cancelled=true;
    this.scheduler.dispose();
    this.collab.dispose();
    this.transports.clearAll();
    this.listeners.clear();
    clearRoomCryptoCache();
  }

  configure(config:SyncConfig){
    config=readSyncConfig(config);
    if(JSON.stringify(config)===JSON.stringify(this.config))return;
    const old=this.config;
    this.config={...config};
    const syncEndpointChanged=old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp||old.syncBackend!==config.syncBackend||old.s3Region!==config.s3Region||old.s3AddressStyle!==config.s3AddressStyle||old.p2pTopology!==config.p2pTopology||old.p2pRole!==config.p2pRole||old.p2pStun!==config.p2pStun||old.p2pRelayOnly!==config.p2pRelayOnly;
    const syncDisabled=!config.url;
    const syncScheduleChanged=syncEndpointChanged||syncDisabled||old.autoSync!==config.autoSync||old.liveSync!==config.liveSync||old.syncMinutes!==config.syncMinutes||old.pollSeconds!==config.pollSeconds||JSON.stringify(old.profilePlugins)!==JSON.stringify(config.profilePlugins)||old.profileData!==config.profileData;
    const backupEndpointChanged=old.backupUrl!==config.backupUrl||old.backupUsername!==config.backupUsername||old.allowHttp!==config.allowHttp||old.backupBackend!==config.backupBackend||old.backupS3Region!==config.backupS3Region||old.backupS3AddressStyle!==config.backupS3AddressStyle||old.backupP2pTopology!==config.backupP2pTopology||old.backupP2pRole!==config.backupP2pRole||old.backupP2pStun!==config.backupP2pStun||old.backupP2pRelayOnly!==config.backupP2pRelayOnly;
    const backupScheduleChanged=backupEndpointChanged||old.autoBackup!==config.autoBackup||old.archiveScheduled!==config.archiveScheduled||old.backupMinutes!==config.backupMinutes||old.backupKeep!==config.backupKeep;
    if(old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp||old.syncBackend!==config.syncBackend||!this.liveSync)this.closeVersionWatch();
    if(JSON.stringify(old.profilePlugins)!==JSON.stringify(config.profilePlugins)||old.profileData!==config.profileData)this.pluginFingerprint=undefined;
    if(syncEndpointChanged||syncDisabled){
      this.syncConfigEpoch++;
      if(this.fileSyncRunning){this.cancelled=true;this.transports.abortPendingRequests();}
      else if(!this.jobRunning&&this.scheduling)this.transports.abortPendingRequests();
      if(syncEndpointChanged){this.transports.resetSyncEndpoint();clearRoomCryptoCache();}
      this.report=undefined;this.lastRemoteCheck=0;this.lastCompletedSync=0;this.fileSyncError="";this.serverCapabilities=undefined;this.versionProbedEpoch=-1;
      if(syncDisabled&&(!this.jobRunning||this.fileSyncRunning))this.error="";
    }
    if(backupEndpointChanged)this.transports.resetBackupEndpoint();
    if(old.syncBackend!==config.syncBackend||old.collaborationMode!==config.collaborationMode||old.collaborationUrl!==config.collaborationUrl||old.collaborationUsername!==config.collaborationUsername||old.collaborationName!==config.collaborationName||old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp){
      clearRoomCryptoCache();
      this.collab.invalidateAll();
    }
    if(old.url!==config.url||old.remoteHistoryKeep!==config.remoteHistoryKeep||old.syncBackend!==config.syncBackend)this.lastGcAttempt=0;
    this.scheduler.reschedule({sync:syncScheduleChanged,backup:backupScheduleChanged});
    this.emit();
    void this.transports.startPeerHosts();
    this.scheduleAutoCollaboration();
  }

  private closeVersionWatch(){
    this.watchEpoch++;
    this.versionWatch?.close();
    this.versionWatch=undefined;
    this.notifiedVersion=undefined;
  }

  private async ensureVersionWatch(){
    if(this.disposed||!this.liveSync||this.config.syncBackend!=="selfhost"||this.versionWatch||this.serverCompatibility.fileSyncBlocked)return;
    const config=this.settings,epoch=this.watchEpoch;
    try{
      const credentials=await this.transports.credentials(config,"sync");
      if(this.disposed||epoch!==this.watchEpoch||!this.liveSync||this.versionWatch)return;
      const changed=(etag?:string)=>{
        if(this.disposed||epoch!==this.watchEpoch)return;
        if(!this.scheduler.onVersionNotified(etag))return;
        this.notifiedVersion=etag;
      };
      this.versionWatch=new VersionWatch(realtimeUrl(config.url,config.allowHttp),config.username,credentials.password,changed,()=>{
        if(this.disposed||epoch!==this.watchEpoch)return;
        if(!this.versionWatch?.ready)this.scheduler.onWatchDisconnected();
      });
      this.versionWatch.start();
    }catch{/* The normal polling path owns credential and connection errors. */}
  }

  private queueChange(){
    if(this.config.url)this.emit();
    this.scheduler.queueChange();
  }

  private async tick(){
    if(this.disposed)return;
    if(this.busy||this.scheduling){this.scheduler.scheduleBusyRetry();return;}
    this.scheduling=true;
    let syncEpoch=this.syncConfigEpoch;
    try{
      const state=await this.engine.inspect();
      if(this.disposed||this.busy)return;
      let now=Date.now();
      if(this.config.autoBackup&&now>=this.scheduler.nextBackup){
        const interval=this.config.backupMinutes*60000;
        this.scheduler.nextBackup=state.lastBackup?Math.max(now,state.lastBackup+interval):now;
        if(now>=this.scheduler.nextBackup){
          this.scheduler.nextBackup=now+interval;
          try{
            await this.backup("scheduled");
            if(this.archiveAutomatically)this.scheduler.nextArchive=Date.now();
          }catch(e){console.warn("Compressed backup:",String(e));}
        }
      }
      now=Date.now();
      syncEpoch=this.syncConfigEpoch;
      const syncStale=()=>this.disposed||syncEpoch!==this.syncConfigEpoch||!this.config.autoSync||!this.config.url||this.serverCompatibility.fileSyncBlocked;
      if(!syncStale()){
        const interval=this.config.syncMinutes*60000;
        let due=now>=this.scheduler.nextSync;
        const local=this.liveSync&&now>=this.scheduler.nextChange;
        const retry=this.liveSync&&now>=this.scheduler.nextRetry;
        if(due&&!this.liveSync){
          const known=state.baselines.some(b=>b.url===normalizeRemoteUrl(this.config.url,this.config.allowHttp));
          this.scheduler.nextSync=known&&state.lastSync?Math.max(now,state.lastSync+interval):now;
          due=now>=this.scheduler.nextSync;
        }
        if(local){this.scheduler.nextChange=Infinity;this.scheduler.traffic.consumeChange();}
        if(retry)this.scheduler.nextRetry=Infinity;
        let remoteChanged=false,pluginChanged=false;
        if(this.liveSync&&this.config.profilePlugins.length&&now>=this.scheduler.nextProfile){
          this.scheduler.nextProfile=Math.max(now+this.config.pollSeconds*1000,this.scheduler.retryDelay>5000&&Number.isFinite(this.scheduler.nextRetry)?this.scheduler.nextRetry:0);
          const fingerprint=await this.source.profiles.fingerprint(this.config.profilePlugins,this.config.profileData);
          if(syncStale())return;
          pluginChanged=this.pluginFingerprint!==undefined&&this.pluginFingerprint!==fingerprint;
          this.pluginFingerprint=fingerprint;
          if(pluginChanged&&this.scheduler.retryDelay>5000&&Number.isFinite(this.scheduler.nextRetry)&&now<this.scheduler.nextRetry){
            this.scheduler.nextChange=Math.min(this.scheduler.nextChange,this.scheduler.nextRetry);
            pluginChanged=false;
          }
        }
        if(!syncStale()&&this.liveSync&&now>=this.scheduler.nextPoll){
          const notified=this.notifiedVersion;this.notifiedVersion=undefined;
          this.scheduler.nextPoll=now+this.scheduler.pollInterval();
          if(!due&&!local&&!retry&&!pluginChanged&&!this.busy){
            const remote=await this.remote();
            if(syncStale())return;
            remoteChanged=notified!==undefined&&remote.isAppliedVersion(notified)?false:await remote.changed();
            if(syncStale())return;
            if(remoteChanged)this.scheduler.traffic.activity();else this.scheduler.traffic.unchanged();
            this.scheduler.nextPoll=this.notifiedVersion?Date.now():Date.now()+this.scheduler.pollInterval();
            this.lastRemoteCheck=Date.now();this.fileSyncError="";this.emit();
          }
        }
        if(!syncStale()&&!this.busy&&(due||local||retry||remoteChanged||pluginChanged)){
          this.scheduler.nextSync=now+interval;
          try{
            const report=await this.sync(undefined,false,!due);
            if(syncStale())return;
            if(this.liveSync){
              if(report.pushed||report.pulled||report.merged)this.scheduler.traffic.activity();
              this.scheduler.nextPoll=Date.now()+this.scheduler.pollInterval();
              if(this.notifiedVersion&&!this.transports.hasAppliedVersion(this.notifiedVersion))this.scheduler.nextPoll=Date.now();
              else this.notifiedVersion=undefined;
              if(hasRetryableDeferred(report)||report.errors.length)this.scheduler.nextRetry=Date.now()+30000;
              if(report.followup)this.scheduler.nextChange=Date.now()+this.scheduler.debounceMs;
            }
            this.scheduler.recordSuccess();
            if(this.liveSync)void this.ensureVersionWatch();
          }catch(e){
            if(syncEpoch!==this.syncConfigEpoch)return;
            console.warn("Compressed sync:",String(e));
            if(isPermanentVersionError(e)){this.scheduler.pauseAutomaticSync();this.closeVersionWatch();}
            else this.scheduler.recordFailure(e instanceof RemoteThrottle?e.retryAt:0);
          }
        }
      }
      if(!this.disposed&&this.archiveAutomatically&&Date.now()>=this.scheduler.nextArchive){
        this.scheduler.nextArchive=Infinity;
        try{
          const backup=await this.engine.inspect(),url=archiveUrl(this.config),keep=this.config.backupKeep;
          const archived=backup.archive;
          if(backup.scheduledId&&(!archived||archived.url!==url||archived.snapshot!==backup.scheduledId||archived.keep!==keep))
            await this.job(tr("Archiving scheduled backups","上传定时备份"),async()=>this.engine.archiveScheduled(await this.remote("backup"),keep),false,true);
        }catch(error){
          this.scheduler.nextArchive=Math.max(Date.now()+60000,error instanceof RemoteThrottle?error.retryAt:0);
          console.warn("Compressed encrypted backup:",String(error));
        }
      }
    }catch(e){
      if(syncEpoch!==this.syncConfigEpoch&&!this.config.url)return;
      this.error=e instanceof Error?e.message:String(e);
      if(this.config.autoSync&&this.config.url)this.fileSyncError=this.error;
      this.emit();
      const now=Date.now();
      if(this.config.autoBackup)this.scheduler.nextBackup=now+this.config.backupMinutes*60000;
      if(this.archiveAutomatically)this.scheduler.nextArchive=now+60000;
      if(isPermanentVersionError(e)){this.scheduler.pauseAutomaticSync();this.closeVersionWatch();}
      else this.scheduler.recordFailure(e instanceof RemoteThrottle?e.retryAt:0);
    }finally{
      this.scheduling=false;
      this.scheduler.reschedule();
      this.scheduleAutoCollaboration(50);
    }
  }

  credentials(config:SyncConfig,purpose:"sync"|"backup"|"collaboration",optional=false,cancellable=true){
    return this.transports.credentials(config,purpose,optional,cancellable);
  }
  setCredentials(password:string,passphrase:string,purpose:"sync"|"backup"|"collaboration"="sync"){
    return this.transports.setCredentials(this.settings,password,passphrase,purpose);
  }
  initializeCloudRepository(kind:CloudKind,url:string,secret:string,purpose:"sync"|"backup",existingOnly=false){
    return this.job(tr("Preparing cloud repository","准备云端仓库"),()=>this.transports.initializeCloudRepository(kind,url,secret,purpose,existingOnly));
  }
  recoverCloudHistory(){
    return this.job(tr("Recovering cloud history","恢复云端历史"),()=>this.transports.recoverCloudHistory());
  }
  listSelfHostRepositories(config:SyncConfig,purpose:"sync"|"backup",password=""){
    return this.transports.listSelfHostRepositories(config,purpose,password);
  }
  testConfiguration(config:SyncConfig,purpose:"sync"|"backup",password="",passphrase=""){
    return this.job(tr("Testing connection","测试连接"),()=>this.transports.testConfiguration(config,purpose,password,passphrase,async url=>{
      await this.engine.inspect();
      return this.engine.initialPending(url,config.initialSyncMode);
    }));
  }
  testCollaboration(config:SyncConfig,password="",passphrase="",syncPassword="",syncPhrase=""){
    return this.job(tr("Testing collaboration service","测试实时协作服务"),()=>this.collab.testCollaboration(config,password,passphrase,syncPassword,syncPhrase));
  }

  private checkCancelled(){if(this.disposed||this.cancelled)throw Error("Job cancelled");}
  cancel(){if(!this.busy)return;this.cancelled=true;this.message=tr("Stopping after the current operation","当前操作结束后停止");this.transports.abortPendingRequests();this.emit();}
  private async job<T>(message:string,run:()=>Promise<T>,fileSync=false,exclusiveStorage=false){
    if(this.busy)throw Error(tr("A job is already running.","已有任务正在运行。"));
    const syncEpoch=this.syncConfigEpoch;
    this.jobRunning=true;this.storageExclusiveRunning=exclusiveStorage;this.fileSyncRunning=fileSync;if(fileSync)this.fileSyncError="";this.cancelled=false;this.error="";this.message=message;this.done=0;this.total=0;this.emit();
    try{const result=await run();this.message=tr("Finished","完成");return result;}
    catch(e){
      if(fileSync&&syncEpoch!==this.syncConfigEpoch){this.message="";}
      else{
        this.error=e instanceof Error?e.message:String(e);
        if(fileSync){this.fileSyncError=this.error;if(isPermanentVersionError(e)){this.scheduler.pauseAutomaticSync();this.closeVersionWatch();}}
        this.message=tr("Stopped","已停止");
      }
      throw e;
    }
    finally{this.jobRunning=false;this.storageExclusiveRunning=false;this.fileSyncRunning=false;if(!this.disposed)this.cancelled=false;this.emit();this.scheduleAutoCollaboration(50);}
  }
  async backup(reason="manual",force=false){const c=this.settings;return this.job(tr("Creating backup","创建备份"),()=>this.engine.backup({config:c.backupConfig||c.backupPlugins,plugins:c.backupPlugins},reason,force,this.archiveAutomatically?0:c.backupKeep),false,true);}
  async list(){return this.job(tr("Reading backup history","读取备份历史"),()=>this.engine.list());}
  async snapshotInfo(id:string){return this.job(tr("Reading backup","读取备份"),()=>this.engine.snapshotInfo(id));}
  async verify(id:string){return this.job(tr("Verifying backup","验证备份"),()=>this.engine.verify(id));}
  async restore(id:string,path?:string){return this.job(tr("Restoring backup","恢复备份"),()=>this.engine.restore(id,path),false,true);}
  async importData(data:ArrayBuffer){return this.job(tr("Importing backup","导入备份"),()=>this.engine.importData(data),false,true);}
  async exportData(id:string){return this.job(tr("Preparing backup ZIP","准备备份 ZIP"),()=>this.engine.exportData(id));}
  async prune(keep:number){return this.job(tr("Pruning old backups","清理旧备份"),()=>this.engine.prune(keep),false,true);}
  async test(purpose:"sync"|"backup"="sync"){return this.job(tr("Testing connection","测试连接"),async()=>{const remote=await this.remote(purpose);await remote.check();await remote.head();});}
  async sync(resolution?:Resolution,force=false,incremental=false){
    const config=this.settings,syncEpoch=this.syncConfigEpoch;
    return this.job(tr("Synchronizing","同步中"),async()=>{
      await this.collab.loadPaused();
      const remote=await this.remote();
      if(this.cancelled||this.disposed||syncEpoch!==this.syncConfigEpoch||!this.config.url)throw Error("Job cancelled");
      await this.engine.inspect();
      if(config.initialSyncMode==="join"&&this.engine.initialPending(remote.url,config.initialSyncMode)&&this.collab.sessions.size)throw Error(tr("Close active collaboration before joining a repository.","接入仓库前请结束当前实时协作。"));
      const initialJoin=config.initialSyncMode==="join"&&this.engine.initialPending(remote.url,config.initialSyncMode);
      const scope={config:config.syncConfig,plugins:false,profiles:config.profilePlugins,profileData:config.profileData};
      const run=async(selected?:Resolution,full=false,delta=false)=>{
        for(let retry=0;;retry++){
          try{
            return await this.engine.sync(
              remote,
              scope,
              selected,
              full,
              delta,
              config.mergeNotes,
              ()=>false,
              key=>key.startsWith("vault/")&&(this.collab.paused.has(key.slice(6))||this.collab.joining.has(key.slice(6))),
              config.initialSyncMode,
              key=>this.collab.paused.has(key.slice(6))&&!this.collab.sessions.has(key.slice(6))&&!this.collab.joining.has(key.slice(6)),
            );
          }catch(error){
            if(selected||!(error instanceof RemoteChanged)||retry>=2)throw error;
            this.checkCancelled();delta=true;full=false;
          }
        }
      };
      const report=await run(resolution,force,incremental);
      if(report.followup&&!report.deferred.length&&!report.errors.length&&!report.conflicts.length){
        const next=await run(undefined,false,true);
        report.pushed+=next.pushed;report.pulled+=next.pulled;report.merged+=next.merged;
        report.conflicts=next.conflicts;report.deferred=next.deferred;report.deferredDetails=next.deferredDetails;report.errors=next.errors;report.followup=next.followup;report.joining=next.joining;
      }
      if(!initialJoin&&!report.joining&&this.transports.isGcSupported(config)&&config.remoteHistoryKeep>0&&!report.conflicts.length&&!report.deferred.length&&!report.errors.length&&Date.now()-this.lastGcAttempt>=86400000){
        this.lastGcAttempt=Date.now();
        try{
          this.checkCancelled();this.message=tr("Cleaning remote history","清理远端历史");this.emit();
          await remote.garbageCollect(config.remoteHistoryKeep,()=>this.checkCancelled());
        }catch(error){if(error instanceof RemoteThrottle)throw error;if(!(error instanceof RemoteChanged))report.errors.push(tr("Remote cleanup failed: ","远端清理失败：")+String(error));}
      }
      if(syncEpoch!==this.syncConfigEpoch||!this.config.url)throw Error("Job cancelled");
      if(!report.joining)remote.acknowledgeAppliedVersion();
      this.lastRemoteCheck=Date.now();
      if(!report.joining&&!report.deferred.length&&!report.conflicts.length&&!report.errors.length&&!report.followup)this.lastCompletedSync=this.lastRemoteCheck;
      this.report=report;
      if(config.syncBackend==="selfhost"&&!this.serverCapabilities&&this.versionProbedEpoch!==this.syncConfigEpoch){
        this.versionProbedEpoch=this.syncConfigEpoch;
        void this.transports.probeSelfHostVersion(config);
      }
      return report;
    },true);
  }
  async garbageCollect(){
    const config=this.settings;
    if(!this.transports.isGcSupported(config)||!config.remoteHistoryKeep)throw Error(tr("Enable remote history retention for a supported repository first.","请先为支持清理的仓库启用远端历史保留策略。"));
    return this.job(tr("Cleaning remote history","清理远端历史"),async()=>{
      const result=await (await this.remote()).garbageCollect(config.remoteHistoryKeep,()=>this.checkCancelled());
      this.lastGcAttempt=Date.now();return result;
    });
  }
  async resolve(change:Change,keep:"local"|"remote"|"base"){
    const group=change.group?this.report?.conflicts.filter(c=>c.group===change.group):undefined;
    return this.sync({path:change.path,local:change.local,remote:change.remote,keep,...(group?{group:group.map(c=>({path:c.path,local:c.local,remote:c.remote}))}:{})});
  }
  async conflictVersions(change:Change){return this.job(tr("Reading conflict versions","读取冲突版本"),async()=>this.engine.conflictVersions(await this.remote(),change));}
  installedPlugins(){return this.source.profiles.installedIds();}
  async remotePlugins(){return this.job(tr("Reading remote plugin profiles","读取远端插件配置"),async()=>{
    const remote=await this.remote(),head=await remote.head();
    return [...new Set(head.entries.flatMap(e=>{const p=pluginKey(e.path);return p?.kind==="metadata"?[p.id]:[]}))].sort();
  });}
  async archive(id:string){return this.job(tr("Uploading encrypted backup","上传加密备份"),async()=>this.engine.archive(await this.remote("backup"),id));}
  async archiveList(){return this.job(tr("Reading encrypted backups","读取加密备份"),async()=>this.engine.archiveList(await this.remote("backup")));}
  async downloadArchive(id:string){return this.job(tr("Downloading encrypted backup","下载加密备份"),async()=>this.engine.downloadArchive(await this.remote("backup"),id));}
  async remoteHistory(cursor?:string){return this.job(tr("Reading remote versions","读取远端版本"),async()=>this.engine.remoteHistory(await this.remote(),cursor));}
  async saveRemoteSnapshot(id:string){return this.job(tr("Saving remote version as backup","保存远端版本为备份"),async()=>this.engine.saveRemoteSnapshot(await this.remote(),id));}
}
