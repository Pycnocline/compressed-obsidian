import {VersionWatch} from "./sync-watch";
import {TrafficSchedule,hasRetryableDeferred} from "./sync-traffic";
import {observeDocuments} from "./workspace-documents";
import {parseRecord,isList,isRecord,isString} from "./data-validation.ts";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {readDeviceSecret,writeDeviceSecret} from "./device-secrets";
import {conflictCount} from "./sync-report";
import {Component,MarkdownView,TFile,TFolder,Notice,requestUrl,type App} from "obsidian";
import {SyncEngine,type SyncReport,type Resolution} from "./sync-engine";
import {ObsidianSyncSource} from "./sync-source";
import {SnapshotRepository} from "./sync-storage";
import {WebDavRepository,RemoteChanged,RemoteThrottle,type Credentials,type Transport,type HttpRequest} from "./sync-remote";
import {PeerLink,PeerObjectStore} from "./sync-peer";
import {ReplicatedPeerTransport} from "./sync-peer-replica";
import {cloudTransport,cloudFolder,initializeCloud,recoverCloudGc,type CloudKind} from "./sync-cloud";
import {webdavMaintenance} from "./sync-webdav";
import {s3Transport,s3Maintenance} from "./sync-s3";
import {pluginKey} from "./sync-plugin-model";
import {INDEX_KEY,archiveUrl,normalizeRemoteUrl,selfHostBase,limitBytes,sha256,textBytes,validKey,readSyncConfig,type SyncConfig,type Change,type ConflictChoice} from "./sync-model";
import {isSyncRecovery} from "./workspace-model";
import type {WorkspaceStore} from "./workspace-store";
import {tr} from "./settings";
import {CollaborationSession,clearRoomCryptoCache,realtimeUrl,type ConnectionPhase,type ConnectionFailure} from "./collaboration-session";
import type {NoteEditor} from "./obsidian-editor";
const STARTUP_GRACE=20000;
const METADATA_TIMEOUT_MS=15000;
const TRANSFER_TIMEOUT_MS=60000;
export async function raceWithTimeout<T>(task:Promise<T>,ms:number,label="Remote network request timed out"):Promise<T>{
  let timer:ReturnType<typeof scheduleTimeout>|undefined;
  try{
    return await Promise.race([
      task,
      new Promise<never>((_,reject)=>{timer=scheduleTimeout(()=>reject(Error(label)),ms);}),
    ]);
  }finally{cancelTimeout(timer);}
}
type ActivePeer={close():void;transport:Transport;start():void};
export class SyncController extends Component{
  readonly engine:SyncEngine;
  readonly source:ObsidianSyncSource;
  private disposed=false;
  private jobRunning=false;
  private storageExclusiveRunning=false;
  private fileSyncRunning=false;
  private fileSyncError="";
  private scheduling=false;
  private cancelled=false;
  private ready=false;
  private timer?:ReturnType<typeof scheduleTimeout>;
  private graceUntil=Infinity;
  private config:SyncConfig;
  private nextBackup=Infinity;
  private nextArchive=Infinity;
  private nextSync=Infinity;
  private nextPoll=Infinity;
  private nextProfile=Infinity;
  private nextChange=Infinity;
  private nextRetry=Infinity;
  private retryDelay=5000;
  private lastGcAttempt=0;
  private pluginFingerprint?:string;
  private readonly debounce=1800;
  private readonly traffic=new TrafficSchedule();
  private versionWatch?:VersionWatch;
  private notifiedVersion?:string;
  private watchEpoch=0;
  private session=new Map<string,Credentials>();
  private peers=new Map<"sync"|"backup",{key:string;link:ActivePeer}>();
  private peerStarts=new Map<"sync"|"backup",{key:string;promise:Promise<ActivePeer>}>();
  private remotes=new Map<"sync"|"backup",{key:string;password:string;passphrase:string;repo:WebDavRepository}>();
  private listeners=new Set<()=>void>();
  private collaboration=new Map<string,CollaborationSession>();
  private paused=new Map<string,string>();
  private pausedLoaded?:Promise<void>;
  private pausedWrites=Promise.resolve();
  private joining=new Set<string>();
  private suspended=new Set<string>();
  private autoJoinTimer?:ReturnType<typeof scheduleTimeout>;
  private autoJoinAt=Infinity;
  private autoJoinFailures=new Map<string,{until:number;attempt:number;reason?:string}>();
  private collaborationGeneration=0;
  private syncConfigEpoch=0;
  private pendingCancelRejects=new Set<()=>void>();
  private abortPendingRequests(){const callbacks=[...this.pendingCancelRejects];this.pendingCancelRejects.clear();for(const abort of callbacks)abort();}
  private get collaborationDir(){return this.app.vault.configDir+"/plugins/compressed-obsidian/collaboration";}
  private async ensureCollaborationDir(){
    const a=this.app.vault.adapter,dir=this.collaborationDir;
    if(!await a.exists(dir))try{await a.mkdir(dir);}catch(e){if(!await a.exists(dir))throw e;}
  }
  private loadPaused(){
    return this.pausedLoaded??= (async()=>{
      const a=this.app.vault.adapter,path=this.collaborationDir+"/paused.json";
      if(!await a.exists(path))return;
      const raw:unknown=JSON.parse(await a.read(path));
      if(!isList(raw)||raw.length>10000||!raw.every((x):x is [string,string]=>isList(x)&&x.length===2&&typeof x[0]==="string"&&validKey("vault/"+x[0])&&typeof x[1]==="string"&&x[1].length<=4096))throw Error("Invalid protected collaboration records");
      this.paused=new Map(raw);
    })();
  }
  private persistPaused(){
    const content=JSON.stringify([...this.paused]);
    this.pausedWrites=this.pausedWrites.catch(()=>{}).then(async()=>{
      await this.ensureCollaborationDir();await this.app.vault.adapter.write(this.collaborationDir+"/paused.json",content);
    });
    return this.pausedWrites;
  }
  private reportCollaborationError(e:unknown){new Notice(tr("Collaboration: ","协作：")+String(e),8000);}

  message="";
  done=0;total=0;
  report?:SyncReport;
  error="";
  lastRemoteCheck=0;
  lastCompletedSync=0;
  serverVersion:string|null=null;
  constructor(private app:App,initial:SyncConfig,private workspaceStore:()=>WorkspaceStore|undefined,private editor:(view:MarkdownView)=>NoteEditor|undefined,private collaborationChanged:()=>void=()=>{}){
    super();this.config=readSyncConfig(initial);
    const check=()=>{if(this.disposed||this.cancelled)throw Error("Job cancelled");};
    const checkDisposed=()=>{if(this.disposed)throw Error("Job cancelled");};
    this.source=new ObsidianSyncSource(app,this.workspaceStore,check,()=>({ids:this.config.profilePlugins,data:this.config.profileData}),
      (view,previous,next)=>{const p=view.file?.path??"";return !this.isCollaborating(p)&&!this.joining.has(p)&&!this.paused.has(p)&&!!this.editor(view)?.applySyncedEdit(previous,next);},()=>limitBytes(this.config.maxFileMiB),checkDisposed);
    // No file reads, hashing, directory creation, network or checkpoint load
    // in construction or onload. The feature is opt-in and lazy.
    this.engine=new SyncEngine(this.source,new SnapshotRepository(app.vault.adapter,app.vault.configDir+"/plugins/compressed-obsidian/sync-store"),(message,done=0,total=0)=>{this.message=message;this.done=done;this.total=total;this.emit();},check,()=>this.config,checkDisposed);
  }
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

  subscribe(listener:()=>void){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
  private emit(){for(const fn of this.listeners)fn();}
  private syncBaselineUrl(config=this.config){
    const url=normalizeRemoteUrl(config.url,config.allowHttp);
    return config.syncBackend==="p2p"&&config.p2pTopology==="replicated"?new URL("peer-meta/",url).href:url;
  }
  get initialSyncPending(){
    if(!this.config.url)return false;
    try{return this.engine.initialPending(this.syncBaselineUrl(),this.config.initialSyncMode);}catch{return true;}
  }
  private get collaborationBlockedByInitialSync():boolean{
    return this.config.collaborationMode==="sync"&&this.initialSyncPending;
  }
  private collaborationConfigured(path:string){
    return this.config.collaborationMode!=="off"&&!!(this.config.collaborationMode==="server"?this.config.collaborationUrl:this.config.url)&&/\.md$/i.test(path)&&validKey("vault/"+path);
  }
  canCollaborate(path:string){return this.isCollaborating(path)||((!this.engine.checkpointLoaded||!this.collaborationBlockedByInitialSync)&&!this.joining.has(path)&&this.collaborationConfigured(path));}
  isCollaborating(path:string){return this.collaboration.has(path);}
  collaborationPaused(path:string){return this.suspended.has(path);}
  collaborationFor(path:string){const session=this.collaboration.get(path);return session?.closing?undefined:session;}
  collaborationStatus(path:string,view?:MarkdownView):{state:string;label:string;detail:string}{
    const session=this.collaboration.get(path),failure=this.autoJoinFailures.get(path),members=session?.members??[];
    const detail=members.map(m=>m.name+(m.local?tr(" (this device)","（本机）"):"")).join(", ");
    if(session?.closing)return {state:"connecting",label:tr("Finishing collaboration","正在结束协作"),detail};
    if(session){
      const stages:Record<ConnectionPhase,string>={
        prepare:tr("Preparing encryption and cached room","正在准备加密和协作缓存"),
        connect:tr("Opening WebSocket","正在连接 WebSocket 服务"),
        authenticate:tr("Authenticating with the service","正在验证服务账户"),
        replay:tr("Receiving and decrypting room history","正在接收并解密协作历史"),
        waiting:tr("Waiting for another member to initialize the room","等待其他成员初始化房间"),
        bootstrap:tr("Initializing and publishing the room","正在初始化并发布协作房间"),
        online:tr("Connected; applying room to the editor","连接已建立，正在接入编辑器"),
      };
      const failures:Record<ConnectionFailure,string>={
        connect:tr("The WebSocket service could not be reached. Check network access, service URL and whether a temporary test server has expired.","无法建立 WebSocket 连接。请检查网络、服务地址，以及临时测试服务器是否已经到期。"),
        authenticate:tr("The server did not complete authentication. Check service compatibility and connection settings.","服务未完成身份验证。请检查服务版本和连接设置。"),
        replay:tr("Room history stopped arriving. Reconnecting without discarding the local draft.","协作历史接收停滞，正在重连，本地草稿仍保留。"),
        waiting:tr("Room initialization did not progress. Reconnecting to retry.","房间初始化没有进展，正在重连重试。"),
        bootstrap:tr("The room was not confirmed by the server. Reconnecting to retry.","房间尚未得到服务端确认，正在重连重试。"),
        interrupted:tr("The network connection was interrupted. Local edits are retained.","网络连接中断，本地编辑仍保留。"),
      };
      const endpoint=new URL(realtimeUrl(session.config.url,session.config.allowHttp)).host;
      const diagnostic=[session.connectionFailure?failures[session.connectionFailure]:undefined,stages[session.phase],tr("Service: ","服务：")+endpoint,detail].filter(Boolean).join("\n");
      if(session.status==="online"&&(session.adopted||session.draftConnected))return {state:"online",label:tr("Collaboration","协作")+" · "+Math.max(1,members.length)+tr(" online"," 人在线"),detail};
      if(session.status==="offline")return {state:"offline",label:tr("Reconnecting","协作重连中"),detail:diagnostic};
      if(session.status==="error")return {state:"error",label:tr("Connection failed","协作连接失败"),detail:session.error};
      return {state:"connecting",label:tr("Joining collaboration","正在接入协作"),detail:diagnostic};
    }
    if(this.config.collaborationMode==="off")return {state:"off",label:tr("Collaboration off","协作未启用"),detail:tr("Enable real-time collaboration in synchronization settings.","在同步设置中启用实时协作。")};
    if(this.engine.checkpointLoaded&&this.collaborationBlockedByInitialSync)return {state:"idle",label:tr("Waiting for initial sync","等待首次同步"),detail:tr("Complete the initial repository synchronization before joining collaboration.","请先完成仓库首次同步，再加入实时协作。")};
    if(this.joining.has(path))return {state:"connecting",label:tr("Joining collaboration","正在接入协作"),detail:""};
    if(this.suspended.has(path)||this.paused.has(path)&&view?.getMode()!=="source")return {state:"paused",label:tr("Collaboration paused","协作已暂停"),detail:tr("Local content is retained. Reopen in rich-text editing mode or choose Continue collaboration. You can also back up and resume normal file sync.","本地内容已保留。重新以富文本编辑模式打开，或选择继续协作；也可备份后恢复普通同步。")};
    if(failure)return {state:"error",label:tr("Retrying collaboration","协作连接失败，重试中"),detail:failure.reason??""};
    if(view?.getMode()!=="source")return {state:"idle",label:tr("Collaboration: reading","协作 · 阅读模式"),detail:tr("Switch to rich-text editing to join the room.","切换到富文本编辑模式即可进入房间。")};
    if(this.editingViews(path).length!==1)return {state:"paused",label:tr("Collaboration: multiple panes","协作 · 多窗格"),detail:tr("Keep only one editing pane for this note.","请只保留一个该笔记的编辑窗格。")};
    if(!view||!this.editor(view)?.richActive)return {state:"idle",label:tr("Collaboration: local editor","协作 · 本地编辑"),detail:tr("Collaboration requires the replacement rich-text editor.","实时协作需要使用替换后的富文本编辑器。")};
    return {state:"connecting",label:tr("Waiting to join","等待加入协作"),detail:""};
  }
  private editingViews(path:string){
    return this.app.workspace.getLeavesOfType("markdown").map(l=>l.view).filter((v):v is MarkdownView=>v instanceof MarkdownView&&v.file?.path===path&&v.getMode()==="source");
  }
  /** Join only the visible rich editor. Inactive tabs are not used to open
   * new rooms; an attached room is retained until its editor actually unmounts. */
  scheduleAutoCollaboration(delay=180){
    if(this.disposed||!this.ready||this.config.collaborationMode==="off")return;
    const target=Date.now()+Math.max(0,delay);
    if(this.autoJoinTimer!==undefined){
      if(target>=this.autoJoinAt)return;
      cancelTimeout(this.autoJoinTimer);
    }
    this.autoJoinAt=target;
    this.autoJoinTimer=scheduleTimeout(()=>{this.autoJoinTimer=undefined;this.autoJoinAt=Infinity;void this.autoJoinActive();},Math.max(0,delay));
  }
  private async autoJoinActive(){
    if(this.disposed||!this.ready||this.config.collaborationMode==="off")return;
    for(const path of this.suspended)if(!this.editingViews(path).length){this.suspended.delete(path);this.autoJoinFailures.delete(path);}
    const view=this.app.workspace.getActiveViewOfType(MarkdownView),path=view?.file?.path;
    if(!path||!view||view.getMode()!=="source"||!this.editor(view)?.richActive||this.suspended.has(path)||this.collaboration.has(path)||!this.canCollaborate(path)||this.editingViews(path).length!==1)return;
    const failure=this.autoJoinFailures.get(path);
    if(failure&&Date.now()<failure.until){this.scheduleAutoCollaboration(failure.until-Date.now());return;}
    if(this.storageExclusiveRunning){this.scheduleAutoCollaboration(300);return;}
    try{const joined=await this.joinCollaboration(path,true);if(!joined)this.scheduleAutoCollaboration(300);}
    catch(error){
      if(this.disposed||!this.canCollaborate(path))return;
      const attempt=(failure?.attempt??0)+1,delay=Math.min(60000,2000*2**Math.min(5,attempt-1));
      this.autoJoinFailures.set(path,{until:Date.now()+delay,attempt,reason:String(error)});this.emit();
      if(attempt===1)this.reportCollaborationError(error);
      this.scheduleAutoCollaboration(delay);
    }
  }
  async toggleCollaboration(path:string){
    const existing=this.collaboration.get(path);
    if(existing){
      this.suspended.add(path);
      // No user edits have entered an unadopted candidate. A user can stop
      // its connection retries without waiting for an unreachable server.
      // The existing onDispose policy preserves any pre-existing protection.
      if(!existing.adopted&&!existing.hasMergedDraft&&!existing.draftConnected){
        existing.dispose();this.collaborationChanged();this.emit();return false;
      }
      try{await existing.flush();}catch(error){this.suspended.delete(path);throw error;}
      this.collaboration.delete(path);this.paused.delete(path);
      await this.persistPaused();existing.dispose();this.engine.mark("vault/"+path);this.queueChange();this.collaborationChanged();this.emit();return false;
    }
    this.suspended.delete(path);this.autoJoinFailures.delete(path);
    return this.joinCollaboration(path,false);
  }
  private async joinCollaboration(path:string,automatic:boolean){
    if(this.collaboration.has(path)||this.joining.has(path))return true;
    if(!this.collaborationConfigured(path))throw Error(tr("Configure a collaboration service first.","请先配置实时协作服务。"));
    this.joining.add(path);this.emit();
    const generation=this.collaborationGeneration;
    try{
      if(this.config.collaborationMode==="sync"&&this.config.url)await this.engine.inspect();
      if(this.disposed||generation!==this.collaborationGeneration)return false;
      if(this.collaborationBlockedByInitialSync)throw Error(tr("Complete the initial synchronization first.","请先完成仓库首次同步。"));
      await this.loadPaused();
      const views=this.editingViews(path);
      if(views.length!==1||!this.editor(views[0]!)?.richActive)throw Error(tr("Open the note in exactly one rich-text editing pane.","请在单个富文本编辑窗格中打开笔记。"));
      const view=views[0]!,config=this.settings,custom=config.collaborationMode==="server";
      const purpose=custom?"collaboration":"sync",url=custom?config.collaborationUrl:config.url,username=custom?config.collaborationUsername:config.username;
      realtimeUrl(url,config.allowHttp);
      const credentials=await this.credentials(config,purpose,false,false);
      const published=custom?undefined:this.engine.publishedEntry(this.syncBaselineUrl(config),"vault/"+path);
      const room=published?.room;
      const document=this.paused.get(path)||(room?path+"\n"+room:path);
      const valid=()=>!this.disposed&&generation===this.collaborationGeneration&&this.editingViews(path).length===1&&this.editingViews(path)[0]===view&&!!this.editor(view)?.richActive&&(!automatic||this.app.workspace.getActiveViewOfType(MarkdownView)===view);
      if(!valid())return false;
      if(this.storageExclusiveRunning){if(automatic)return false;throw Error(tr("A job is already running.","已有任务正在运行。"));}
      await this.engine.protectNote("vault/"+path);
      if(!valid())return false;
      const hadProtection=this.paused.has(path);
      this.paused.set(path,document);await this.persistPaused();
      if(!valid()){
        if(!hadProtection){this.paused.delete(path);await this.persistPaused();}
        return false;
      }
      const session=new CollaborationSession({url,allowHttp:config.allowHttp,username,password:credentials.password,passphrase:credentials.passphrase,document,publishedHash:published?.hash,displayName:config.collaborationName||username},room=>{
        const cache=this.collaborationDir+"/"+room+".state",a=this.app.vault.adapter;
        return {read:async()=>await a.exists(cache)?a.read(cache):undefined,write:async data=>{await this.ensureCollaborationDir();await a.write(cache,data);}};
      });
      session.onSourceMismatch=async markdown=>{
        try{await this.engine.protectRoomProjection("vault/"+path,markdown);}
        catch(error){this.reportCollaborationError(tr("Could not back up the collaboration version: ","无法备份协作版本：")+String(error));}
      };
      const previousAttempt=this.autoJoinFailures.get(path)?.attempt??0;
      this.autoJoinFailures.delete(path);
      session.onDispose=confirmed=>{
        if(this.collaboration.get(path)!==session)return;
        this.collaboration.delete(path);
        if(session.sourceMismatch||session.suspendOnFailure){
          this.suspended.add(path);
          this.reportCollaborationError(session.sourceMismatch?tr("Local Markdown differs from the recorded collaboration revisions. The local note was retained; automatic collaboration is paused for this note.","本地笔记与协作记录不一致，已暂停协作并保留本地笔记。请同步后在「同步问题」中选择版本。"):tr("The local editor remains available. Collaboration paused: ","本地编辑器仍可使用，协作已暂停：")+session.failure);
        }else if(session.failure){
          const attempt=(session.initialized?0:previousAttempt)+1,delay=Math.min(60000,2000*2**Math.min(5,attempt-1));
          this.autoJoinFailures.set(path,{until:Date.now()+delay,attempt,reason:session.failure});
          if(attempt===1)this.reportCollaborationError(tr("The local editor remains available. Collaboration connection failed: ","本地编辑器仍可使用，协作连接失败：")+session.failure);
        }else this.autoJoinFailures.delete(path);
        if(confirmed||!session.adopted&&!session.hasMergedDraft&&!hadProtection&&(!session.sourceMismatch||custom)){this.paused.delete(path);void this.persistPaused().catch(e=>this.reportCollaborationError(e));}
        this.engine.mark("vault/"+path);this.queueChange();this.collaborationChanged();this.emit();this.scheduleAutoCollaboration();
      };
      this.collaboration.set(path,session);this.collaborationChanged();this.emit();return true;
    }finally{this.joining.delete(path);this.emit();}
  }
  async replaceProtectedNote(choice:ConflictChoice,keep:"local"|"remote"){
    const path=choice.path.slice(6);
    const valid=()=>this.report?.deferredDetails?.some(d=>d.choice===choice)&&this.paused.has(path)&&!this.collaboration.has(path)&&!this.joining.has(path);
    await this.job(tr("Recovering protected note","正在恢复受保护笔记"),async()=>{
      if(!valid())throw Error(tr("The issue changed. Sync again.","问题状态已变化，请重新同步。"));
      await this.closeSyncNote(path);
      const remote=await this.remote();
      if(!valid())throw Error(tr("The issue changed. Sync again.","问题状态已变化，请重新同步。"));
      const document=this.paused.get(path)!;
      await this.engine.replaceProtected(remote,choice,keep,this.config.syncBackend==="selfhost"&&this.config.collaborationMode!=="server");
      this.paused.delete(path);
      try{await this.persistPaused();}catch(error){this.paused.set(path,document);throw error;}
      this.suspended.delete(path);this.autoJoinFailures.delete(path);
      this.engine.mark(choice.path);this.queueChange();
    },true,true);
    return this.sync();
  }
  async releaseProtectedNote(path:string){
    await this.loadPaused();
    if(this.collaboration.has(path)||this.joining.has(path))throw Error(tr("Leave collaboration before releasing a protected note","请先退出该笔记的协作房间"));
    if(!this.paused.has(path))return;
    // Keep the CRDT cache. An interrupted marker must not make a missing
    // file permanently inaccessible, nor accidentally publish its deletion.
    this.suspended.add(path);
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
      this.paused.delete(path);await this.persistPaused();this.engine.mark(key);this.queueChange();
    });
  }
  async resumeProtectedCollaboration(path:string){
    await this.loadPaused();
    const file=this.app.vault.getFileByPath(path);
    if(!file||this.config.collaborationMode==="off")throw Error(tr("Enable collaboration and make sure the note exists.","请先启用实时协作并确认笔记存在。"));
    this.suspended.delete(path);this.autoJoinFailures.delete(path);
    const leaf=this.app.workspace.getLeavesOfType("markdown").find(l=>l.getViewState()?.state?.file===path)??this.app.workspace.getLeaf("tab");
    await leaf.openFile(file,{state:{mode:"source",source:false}});
    this.app.workspace.setActiveLeaf(leaf,{focus:false});
    this.scheduleAutoCollaboration(0);this.emit();
  }
  async agentEditAccess(path:string):Promise<"ordinary"|"collaboration"|"protected">{
    await this.loadPaused();
    const session=this.collaborationFor(path);
    if(session?.adopted&&session.editable&&!session.closing)return "collaboration";
    return this.joining.has(path)||this.collaboration.has(path)||this.paused.has(path)?"protected":"ordinary";
  }
  protectedNoteState(path:string){return {protected:this.paused.has(path),active:this.collaboration.has(path),exists:!!this.app.vault.getFileByPath(path)};}
  hasOpenSyncNote(path:string){return this.app.workspace.getLeavesOfType("markdown").some(l=>l.getViewState()?.state?.file===path);}
  async closeSyncNote(path:string){
    if(this.collaboration.has(path))await this.toggleCollaboration(path);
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
      if(f instanceof TFile){if(isSyncRecovery(f.path))return;this.engine.mark("vault/"+f.path);if(this.collaborationOwnsPublishedFile(f.path))return;}else if(f instanceof TFolder){if(isSyncRecovery(f.path))return;this.engine.invalidate();}
      this.queueChange();
    };
    this.registerEvent(vault.on("create",mark));this.registerEvent(vault.on("modify",mark));
    this.registerEvent(vault.on("delete",f=>{if(!this.ready)return;if(f instanceof TFile&&!isSyncRecovery(f.path)){this.engine.mark("vault/"+f.path);this.queueChange();}else mark(f);}));
    this.registerEvent(vault.on("rename",(file,old)=>{
      if(!this.ready)return;
      if(isSyncRecovery(old)||isSyncRecovery(file.path)){
        if(file instanceof TFile){if(!isSyncRecovery(old))this.engine.mark("vault/"+old);if(!isSyncRecovery(file.path))this.engine.mark("vault/"+file.path);}else this.engine.invalidate();
        this.queueChange();return;
      }
      const move=(from:string,to:string)=>{
        this.engine.rename("vault/"+from,"vault/"+to);
        const session=this.collaboration.get(from);
        if(session){this.collaboration.delete(from);session.dispose();}
        const room=this.paused.get(from);
        if(room){this.paused.delete(from);this.paused.set(to,room);void this.persistPaused().catch(e=>this.reportCollaborationError(e));}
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
      if(this.ready&&path&&this.isCollaborating(path)){this.engine.mark("vault/"+path);if(!this.collaborationOwnsPublishedFile(path))this.queueChange();}
    }));
    this.registerEvent(this.app.workspace.on("layout-change",()=>{if(hasRetryableDeferred(this.report))this.queueChange();this.scheduleAutoCollaboration();}));
    this.registerEvent(this.app.workspace.on("file-open",()=>{if(hasRetryableDeferred(this.report))this.queueChange();this.scheduleAutoCollaboration();}));
    this.registerEvent(this.app.workspace.on("active-leaf-change",()=>this.scheduleAutoCollaboration()));
    observeDocuments(this,this.app,doc=>{
      const focusout=()=>{if(hasRetryableDeferred(this.report))this.queueChange();};
      const visibility=()=>{if(doc.visibilityState==="visible"&&this.liveSync){this.traffic.activity();this.nextPoll=Math.max(this.graceUntil,Date.now(),this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0);this.reschedule();}};
      doc.addEventListener("focusout",focusout);doc.addEventListener("visibilitychange",visibility);
      return ()=>{doc.removeEventListener("focusout",focusout);doc.removeEventListener("visibilitychange",visibility);};
    });
    this.app.workspace.onLayoutReady(()=>{if(this.disposed)return;this.ready=true;this.graceUntil=Date.now()+STARTUP_GRACE;this.reschedule(true);void this.startPeerHosts();this.scheduleAutoCollaboration();});
  }
  onunload(){this.disposed=true;this.closeVersionWatch();this.cancelled=true;this.abortPendingRequests();cancelTimeout(this.autoJoinTimer);this.autoJoinAt=Infinity;this.collaborationGeneration++;if(this.timer!==undefined)cancelTimeout(this.timer);for(const session of this.collaboration.values())session.dispose();this.collaboration.clear();this.listeners.clear();this.remotes.clear();for(const p of this.peers.values())p.link.close();this.peers.clear();this.peerStarts.clear();this.session.clear();clearRoomCryptoCache();}
  configure(config:SyncConfig){
    config=readSyncConfig(config);
    const changed=JSON.stringify(config)!==JSON.stringify(this.config);
    if(!changed)return;
    const old=this.config;this.config={...config};
    const syncEndpointChanged=old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp||old.syncBackend!==config.syncBackend||old.s3Region!==config.s3Region||old.s3AddressStyle!==config.s3AddressStyle||old.p2pTopology!==config.p2pTopology||old.p2pRole!==config.p2pRole||old.p2pStun!==config.p2pStun||old.p2pRelayOnly!==config.p2pRelayOnly;
    const syncDisabled=!config.url;
    const syncScheduleChanged=syncEndpointChanged||syncDisabled||old.autoSync!==config.autoSync||old.liveSync!==config.liveSync||old.syncMinutes!==config.syncMinutes||old.pollSeconds!==config.pollSeconds||JSON.stringify(old.profilePlugins)!==JSON.stringify(config.profilePlugins)||old.profileData!==config.profileData;
    const backupScheduleChanged=old.backupUrl!==config.backupUrl||old.backupUsername!==config.backupUsername||old.allowHttp!==config.allowHttp||old.backupBackend!==config.backupBackend||old.backupS3Region!==config.backupS3Region||old.backupS3AddressStyle!==config.backupS3AddressStyle||old.backupP2pTopology!==config.backupP2pTopology||old.backupP2pRole!==config.backupP2pRole||old.backupP2pStun!==config.backupP2pStun||old.backupP2pRelayOnly!==config.backupP2pRelayOnly||old.autoBackup!==config.autoBackup||old.archiveScheduled!==config.archiveScheduled||old.backupMinutes!==config.backupMinutes||old.backupKeep!==config.backupKeep;
    if(old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp||old.syncBackend!==config.syncBackend||!this.liveSync)this.closeVersionWatch();
    if(JSON.stringify(old.profilePlugins)!==JSON.stringify(config.profilePlugins)||old.profileData!==config.profileData)this.pluginFingerprint=undefined;
    if(syncEndpointChanged||syncDisabled){
      this.syncConfigEpoch++;
      if(this.fileSyncRunning){this.cancelled=true;this.abortPendingRequests();}
      else if(!this.jobRunning&&this.scheduling)this.abortPendingRequests();
      if(syncEndpointChanged){this.closePeer("sync");this.remotes.delete("sync");clearRoomCryptoCache();}
      this.report=undefined;this.lastRemoteCheck=0;this.lastCompletedSync=0;this.fileSyncError="";this.serverVersion=null;
      if(syncDisabled&&(!this.jobRunning||this.fileSyncRunning))this.error="";
    }
    if(old.backupUrl!==config.backupUrl||old.backupUsername!==config.backupUsername||old.allowHttp!==config.allowHttp||old.backupBackend!==config.backupBackend||old.backupS3Region!==config.backupS3Region||old.backupS3AddressStyle!==config.backupS3AddressStyle||old.backupP2pTopology!==config.backupP2pTopology||old.backupP2pRole!==config.backupP2pRole||old.backupP2pStun!==config.backupP2pStun||old.backupP2pRelayOnly!==config.backupP2pRelayOnly){this.closePeer("backup");this.remotes.delete("backup");}
    if(old.syncBackend!==config.syncBackend||old.collaborationMode!==config.collaborationMode||old.collaborationUrl!==config.collaborationUrl||old.collaborationUsername!==config.collaborationUsername||old.collaborationName!==config.collaborationName||old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp){
      this.collaborationGeneration++;this.suspended.clear();this.autoJoinFailures.clear();clearRoomCryptoCache();
      for(const session of this.collaboration.values())session.dispose();this.collaboration.clear();this.collaborationChanged();
    }
    if(old.url!==config.url||old.remoteHistoryKeep!==config.remoteHistoryKeep||old.syncBackend!==config.syncBackend)this.lastGcAttempt=0;
    this.reschedule({sync:syncScheduleChanged,backup:backupScheduleChanged});this.emit();void this.startPeerHosts();this.scheduleAutoCollaboration();
  }
  private get archiveAutomatically(){return this.config.autoBackup&&this.config.archiveScheduled&&!!this.config.backupUrl;}
  private get liveSync(){return this.config.autoSync&&this.config.liveSync&&!!this.config.url;}
  private closeVersionWatch(){this.watchEpoch++;this.versionWatch?.close();this.versionWatch=undefined;this.notifiedVersion=undefined;}
  private pollInterval(){
    const doc=this.app.workspace.rootSplit.doc;
    return this.traffic.pollMs(this.config.pollSeconds,doc.visibilityState!=="visible",!!this.versionWatch?.ready);
  }
  private async ensureVersionWatch(){
    if(this.disposed||!this.liveSync||this.config.syncBackend!=="selfhost"||this.versionWatch)return;
    const config=this.settings,epoch=this.watchEpoch;
    try{
      const credentials=await this.credentials(config,"sync");
      if(this.disposed||epoch!==this.watchEpoch||!this.liveSync||this.versionWatch)return;
      const changed=(etag?:string)=>{
        if(this.disposed||epoch!==this.watchEpoch)return;
        if(etag&&this.remotes.get("sync")?.repo.isAppliedVersion(etag))return;
        this.notifiedVersion=etag;
        this.traffic.activity();
        this.nextPoll=Math.min(this.nextPoll,Math.max(this.graceUntil,Date.now(),this.retryDelay>5000?this.nextRetry:0));
        this.reschedule();
      };
      this.versionWatch=new VersionWatch(realtimeUrl(config.url,config.allowHttp),config.username,credentials.password,changed,()=>{
        if(this.disposed||epoch!==this.watchEpoch)return;
        // On disconnect, revert immediately to conditional polling.
        if(!this.versionWatch?.ready){this.traffic.activity();this.nextPoll=Math.min(this.nextPoll,Date.now()+this.pollInterval());this.reschedule();}
      });
      this.versionWatch.start();
    }catch{/* The normal polling path owns credential and connection errors. */}
  }
  private collaborationOwnsPublishedFile(path:string){
    if(!(this.paused.has(path)||this.joining.has(path))||!this.config.url)return false;
    let url=this.remotes.get("sync")?.repo.url;
    if(!url){try{url=this.syncBaselineUrl();}catch{return false;}}
    return this.engine.hasPublishedPath(url,"vault/"+path);
  }
  private queueChange(){
    if(this.config.url)this.emit();
    if(!this.liveSync||!this.ready||this.disposed)return;
    this.nextChange=Math.max(this.graceUntil,this.traffic.localDue(Date.now()),this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0);
    this.reschedule();
  }
  private reschedule(reset:boolean|{sync?:boolean;backup?:boolean}=false){
    if(this.timer!==undefined)cancelTimeout(this.timer);this.timer=undefined;
    if(!this.ready||this.disposed)return;
    const now=Date.now();
    const resetSync=reset===true||(typeof reset==="object"&&!!reset.sync);
    const resetBackup=reset===true||(typeof reset==="object"&&!!reset.backup);
    if(resetBackup){
      this.nextBackup=this.config.autoBackup?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextArchive=this.archiveAutomatically?this.nextBackup:Infinity;
    }
    if(resetSync){
      this.nextSync=this.config.autoSync&&this.config.url?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextPoll=this.liveSync?this.nextSync:Infinity;
      this.nextProfile=this.liveSync&&this.config.profilePlugins.length?this.nextSync:Infinity;
      this.nextChange=Infinity;this.nextRetry=Infinity;this.retryDelay=5000;this.traffic.reset();
    }
    const next=Math.min(this.nextBackup,this.nextArchive,this.nextSync,this.nextPoll,this.nextProfile,this.nextChange,this.nextRetry);
    if(Number.isFinite(next))this.timer=scheduleTimeout(()=>void this.tick(),Math.min(2147483647,Math.max(500,next-now)));
  }
  private async tick(){
    if(this.disposed)return;
    if(this.busy||this.scheduling){this.timer=scheduleTimeout(()=>void this.tick(),5000);return;}
    this.scheduling=true;
    let syncEpoch=this.syncConfigEpoch;
    try{
      // Check the last successful operation only after layout-ready grace.
      // A device reopened repeatedly within its interval does not make a
      // new snapshot or establish a network connection at every launch.
      const state=await this.engine.inspect();
      if(this.disposed||this.busy)return;
      let now=Date.now();
      if(this.config.autoBackup&&now>=this.nextBackup){
        const interval=this.config.backupMinutes*60000;
        this.nextBackup=state.lastBackup?Math.max(now,state.lastBackup+interval):now;
        if(now>=this.nextBackup){
          this.nextBackup=now+interval;
          try{
            await this.backup("scheduled");
            if(this.archiveAutomatically)this.nextArchive=Date.now();
          }catch(e){console.warn("Compressed backup:",String(e));}
        }
      }
      now=Date.now();
      syncEpoch=this.syncConfigEpoch;
      const syncStale=()=>this.disposed||syncEpoch!==this.syncConfigEpoch||!this.config.autoSync||!this.config.url;
      if(!syncStale()){
        const interval=this.config.syncMinutes*60000;
        let due=now>=this.nextSync;
        const local=this.liveSync&&now>=this.nextChange;
        const retry=this.liveSync&&now>=this.nextRetry;
        if(due&&!this.liveSync){
          const known=state.baselines.some(b=>b.url===normalizeRemoteUrl(this.config.url,this.config.allowHttp));
          this.nextSync=known&&state.lastSync?Math.max(now,state.lastSync+interval):now;
          due=now>=this.nextSync;
        }
        if(local){this.nextChange=Infinity;this.traffic.consumeChange();}
        if(retry)this.nextRetry=Infinity;
        let remoteChanged=false,pluginChanged=false;
        // Plugin settings may change without a vault event. Keep their
        // local-only fingerprint cadence independent of network polling.
        if(this.liveSync&&this.config.profilePlugins.length&&now>=this.nextProfile){
          this.nextProfile=Math.max(now+this.config.pollSeconds*1000,this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0);
          const fingerprint=await this.source.profiles.fingerprint(this.config.profilePlugins,this.config.profileData);
          if(syncStale())return;
          pluginChanged=this.pluginFingerprint!==undefined&&this.pluginFingerprint!==fingerprint;
          this.pluginFingerprint=fingerprint;
          if(pluginChanged&&this.retryDelay>5000&&Number.isFinite(this.nextRetry)&&now<this.nextRetry){this.nextChange=Math.min(this.nextChange,this.nextRetry);pluginChanged=false;}
        }
        if(!syncStale()&&this.liveSync&&now>=this.nextPoll){
          const notified=this.notifiedVersion;this.notifiedVersion=undefined;
          this.nextPoll=now+this.pollInterval();
          if(!due&&!local&&!retry&&!pluginChanged&&!this.busy){
            const remote=await this.remote();
            if(syncStale())return;
            remoteChanged=notified!==undefined&&remote.isAppliedVersion(notified)?false:await remote.changed();
            if(syncStale())return;
            if(remoteChanged)this.traffic.activity();else this.traffic.unchanged();
            this.nextPoll=this.notifiedVersion?Date.now():Date.now()+this.pollInterval();
            this.lastRemoteCheck=Date.now();this.fileSyncError="";this.emit();
          }
        }
        if(!syncStale()&&!this.busy&&(due||local||retry||remoteChanged||pluginChanged)){
          this.nextSync=now+interval;
          try{
            const report=await this.sync(undefined,false,!due);
            if(syncStale())return;
            if(this.liveSync){
              if(report.pushed||report.pulled||report.merged)this.traffic.activity();
              this.nextPoll=Date.now()+this.pollInterval();
              // Notifications arriving during a sync cannot be overwritten by
              // the next idle deadline. Ignore only our own acknowledged ETag.
              if(this.notifiedVersion&&!this.remotes.get("sync")?.repo.isAppliedVersion(this.notifiedVersion))this.nextPoll=Date.now();
              else this.notifiedVersion=undefined;
              if(hasRetryableDeferred(report)||report.errors.length){this.nextRetry=Date.now()+30000;}
              if(report.followup)this.nextChange=Date.now()+this.debounce;
            }
            this.retryDelay=5000;
            if(this.liveSync)void this.ensureVersionWatch();
          }catch(e){
            if(syncEpoch!==this.syncConfigEpoch)return;
            console.warn("Compressed sync:",String(e));
            this.nextChange=Infinity;this.traffic.consumeChange();
            if(e instanceof RemoteThrottle)this.nextSync=Math.max(this.nextSync,e.retryAt);
            if(this.liveSync){this.nextPoll=Infinity;this.nextRetry=Math.max(Date.now()+this.retryDelay,e instanceof RemoteThrottle?e.retryAt:0);this.retryDelay=Math.min(this.retryDelay*2,120000);}
          }
        }
      }
      if(!this.disposed&&this.archiveAutomatically&&Date.now()>=this.nextArchive){
        this.nextArchive=Infinity;
        try{
          const backup=await this.engine.inspect(),url=archiveUrl(this.config),keep=this.config.backupKeep;
          const archived=backup.archive;
          if(backup.scheduledId&&(!archived||archived.url!==url||archived.snapshot!==backup.scheduledId||archived.keep!==keep))
            await this.job(tr("Archiving scheduled backups","上传定时备份"),async()=>this.engine.archiveScheduled(await this.remote("backup"),keep),false,true);
        }catch(error){this.nextArchive=Math.max(Date.now()+60000,error instanceof RemoteThrottle?error.retryAt:0);console.warn("Compressed encrypted backup:",String(error));}
      }
    }catch(e){
      if(syncEpoch!==this.syncConfigEpoch&&!this.config.url)return;
      this.error=e instanceof Error?e.message:String(e);if(this.config.autoSync&&this.config.url)this.fileSyncError=this.error;this.emit();
      // Corrupt metadata must never trigger a tight retry loop.
      const now=Date.now();
      if(this.config.autoBackup)this.nextBackup=now+this.config.backupMinutes*60000;
      if(this.archiveAutomatically)this.nextArchive=now+60000;
      if(this.config.autoSync)this.nextSync=Math.max(now+this.config.syncMinutes*60000,e instanceof RemoteThrottle?e.retryAt:0);
      this.nextChange=Infinity;this.traffic.consumeChange();this.nextPoll=Infinity;
      if(this.liveSync){this.nextRetry=Math.max(now+this.retryDelay,e instanceof RemoteThrottle?e.retryAt:0);this.retryDelay=Math.min(this.retryDelay*2,120000);}
    }finally{this.scheduling=false;this.reschedule();this.scheduleAutoCollaboration(50);}
  }
  private endpoint(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"){
    if(purpose==="collaboration")return {url:normalizeRemoteUrl(config.collaborationUrl,config.allowHttp),username:config.collaborationUsername,backend:"selfhost" as const,region:""};
    return purpose==="sync"?{url:normalizeRemoteUrl(config.url,config.allowHttp),username:config.username,backend:config.syncBackend,region:config.s3Region}:
      {url:archiveUrl(config),username:config.backupUsername,backend:config.backupBackend,region:config.backupS3Region};
  }
  private async identity(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"){
    const {url,username,backend,region}=this.endpoint(config,purpose);
    const prefix=(purpose==="backup"?"backup\n":purpose==="collaboration"?"collaboration\n":"")+(backend==="selfhost"?"selfhost-key-v1\n":backend==="s3"?"s3\n"+region+"\n":backend==="p2p"||backend==="onedrive"||backend==="gdrive"?backend+"\n":"");
    return (await sha256(textBytes(prefix+this.app.vault.getName()+"\n"+url+"\n"+username))).slice(0,32);
  }
  private managedKey(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"){return purpose!=="collaboration"&&this.endpoint(config,purpose).backend==="selfhost";}
  private async serverKey(config:SyncConfig,purpose:"sync"|"backup",password:string,create:boolean,cancellable=true){
    const {url,username}=this.endpoint(config,purpose);
    if(!username||!password)throw Error(tr("Enter the server username and password.","请填写服务器账号和密码。"));
    const auth="Basic "+btoa(String.fromCharCode(...new Uint8Array(textBytes(username+":"+password))));
    const result=await this.executeHttp({url:new URL("repository-key",url).href,method:"POST",headers:{Authorization:auth,"X-CW-Key":"1","X-CW-Create":create?"1":"0"}},cancellable);
    if(result.status===404)throw Error(tr("No existing remote repository, or the server needs updating. Initialize a new repository on the original device.","远端仓库尚未初始化或服务端需要更新。请先在原设备创建新仓库。"));
    if(result.status===409)throw Error(tr("This repository contains data from the former encryption protocol. Create a new repository in the server dashboard. No data was overwritten.","该仓库含旧版加密数据，请在服务端新建仓库。原数据未被覆盖。"));
    if(result.status!==200)throw Error(tr("Repository authentication failed: HTTP ","仓库身份验证失败：HTTP ")+result.status);
    if(result.arrayBuffer.byteLength>1024)throw Error("Invalid repository key response");
    const parsed=parseRecord(new TextDecoder().decode(result.arrayBuffer));
    if(parsed?.version!==1||typeof parsed.key!=="string"||!/^[a-f0-9]{64}$/.test(parsed.key))throw Error("Invalid repository key response");
    return parsed.key;
  }
  async setCredentials(password:string,passphrase:string,purpose:"sync"|"backup"|"collaboration"="sync"){
    const config=this.settings,id=await this.identity(config,purpose),old=await this.credentials(config,purpose,true);
    const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
    const managed=this.managedKey(config,purpose);
    if(managed)credentials.passphrase=await this.serverKey(config,purpose as "sync"|"backup",credentials.password,purpose==="backup"||config.initialSyncMode!=="join");
    if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
    this.session.set(id,credentials);
    const saved=writeDeviceSecret(this.app,"compressed-sync-"+id+"-password",credentials.password);
    if(saved)writeDeviceSecret(this.app,"compressed-sync-"+id+"-phrase",managed?"":credentials.passphrase);
    if(purpose!=="collaboration"){this.closePeer(purpose);this.remotes.delete(purpose);if(purpose==="sync")this.closeVersionWatch();}clearRoomCryptoCache();this.reschedule(true);this.emit();void this.startPeerHosts();
    return saved;
  }
  private async credentials(config:SyncConfig,purpose:"sync"|"backup"|"collaboration",optional=false,cancellable=true):Promise<Credentials>{
    const id=await this.identity(config,purpose),managed=this.managedKey(config,purpose);
    const session=this.session.get(id);if(session)return managed&&optional?{password:session.password,passphrase:""}:session;
    const password=readDeviceSecret(this.app,"compressed-sync-"+id+"-password");
    let passphrase=managed?"":readDeviceSecret(this.app,"compressed-sync-"+id+"-phrase");
    if(managed&&!optional){passphrase=await this.serverKey(config,purpose as "sync"|"backup",password,purpose==="backup"||config.initialSyncMode!=="join",cancellable);const next={password,passphrase};this.session.set(id,next);return next;}
    if(!optional&&!passphrase)throw Error(purpose==="sync"?tr("Set the synchronization passphrase.","请先设置同步加密口令。"):tr("Set the backup passphrase.","请先设置备份加密口令。"));
    return {password,passphrase};
  }
  private async remote(purpose:"sync"|"backup"="sync"){
    const config=this.settings,{url,username,backend,region}=this.endpoint(config,purpose);
    const credentials=await this.credentials(config,purpose),key=backend+"\n"+region+"\n"+url+"\n"+username;
    const cached=this.remotes.get(purpose);
    if(cached&&cached.key===key&&cached.password===credentials.password&&cached.passphrase===credentials.passphrase)return cached.repo;
    const repo=await this.makeRemote(config,purpose,credentials,()=>limitBytes(this.config.maxFileMiB));
    if(purpose==="sync")repo.trackAppliedVersions();
    this.remotes.set(purpose,{key,password:credentials.password,passphrase:credentials.passphrase,repo});return repo;
  }
  private closePeer(purpose:"sync"|"backup"){this.peerStarts.delete(purpose);this.peers.get(purpose)?.link.close();this.peers.delete(purpose);}
  private async peer(config:SyncConfig,purpose:"sync"|"backup",credentials:Credentials,fileLimit:()=>number){
    const {url,username}=this.endpoint(config,purpose),role=purpose==="sync"?config.p2pRole:config.backupP2pRole,stun=purpose==="sync"?config.p2pStun:config.backupP2pStun;
    const relayOnly=purpose==="sync"?config.p2pRelayOnly:config.backupP2pRelayOnly;
    const topology=purpose==="sync"?config.p2pTopology:config.backupP2pTopology;
    const key=JSON.stringify([url,username,credentials.password,role,stun,relayOnly,topology,config.allowHttp]);
    const old=this.peers.get(purpose);if(old?.key===key)return old.link;
    const pending=this.peerStarts.get(purpose);if(pending?.key===key)return pending.promise;
    this.closePeer(purpose);
    const start={key,promise:undefined as unknown as Promise<ActivePeer>};
    const publish=(link:ActivePeer)=>{
      if(this.disposed||this.peerStarts.get(purpose)!==start){link.close();throw Error("P2P configuration changed");}
      this.peers.set(purpose,{key,link});link.start();return link;
    };
    start.promise=(async()=>{
    const id=await sha256(textBytes(purpose+"\\n"+url+(topology==="replicated"?"\\nreplicated":"")));
    const store=new PeerObjectStore(this.app.vault.adapter,this.app.vault.configDir+"/plugins/compressed-obsidian/peer-store/"+id,fileLimit);
    if(topology==="replicated"){
      const device=await store.replicaId(),authBytes=new Uint8Array(textBytes(username+":"+credentials.password));
      let binary="";for(let i=0;i<authBytes.length;i+=8192)binary+=String.fromCharCode(...authBytes.subarray(i,i+8192));
      const metadata:Transport=req=>{
        const name=new URL(req.url).pathname.split("/").pop()??"";
        return this.rawTransport({...req,url:new URL("peer-meta/"+name,url).href,headers:{...req.headers,Authorization:"Basic "+btoa(binary)}});
      };
      const authorize=async(name:string,etag:string)=>(await metadata({url:new URL("delete-check-"+name,url).href,method:"GET",headers:{"If-Match":etag}})).status===204;
      const local:Transport=req=>store.replica(req,authorize);
      const common={url,username,password:credentials.password,allowHttp:config.allowHttp,stun,relayOnly,topology,device,maxBody:()=>Math.max(fileLimit()+28,64*1024*1024)} as const;
      const serving=role==="host"?new PeerLink({...common,role:"host"},local):undefined;
      const client=new PeerLink({...common,role:"client"});
      const replica=new ReplicatedPeerTransport(url,metadata,async (minimum,waitPending)=>{
        if(serving)await serving.waitAuthenticated();
        const peers=await client.replicaConnections(Math.max(0,minimum-(serving?1:0)),waitPending);
        if(serving)peers.set(device,local);
        return peers;
      },role==="host");
      const link={start(){serving?.start();client.start();},close(){serving?.close();client.close();},transport:(req:HttpRequest)=>replica.handle(req)};
      return publish(link);
    }
    const link=new PeerLink({url,username,password:credentials.password,allowHttp:config.allowHttp,role,stun,relayOnly,maxBody:()=>Math.max(fileLimit()+28,64*1024*1024)},role==="host"?(req=>store.handle(req,true)):undefined);
    // Only the locally configured host may administer garbage collection.
    if(role==="host")link.setClientHandler(req=>store.handle(req,false));
    return publish(link);
    })();
    this.peerStarts.set(purpose,start);
    try{return await start.promise;}finally{if(this.peerStarts.get(purpose)===start)this.peerStarts.delete(purpose);}
  }
  private async startPeerHosts(){
    if(!this.ready||this.disposed)return;
    const config=this.settings;
    for(const purpose of ["sync","backup"] as const){
      const enabled=purpose==="sync"?config.syncBackend==="p2p"&&config.p2pRole==="host"&&config.url:config.backupBackend==="p2p"&&config.backupP2pRole==="host"&&config.backupUrl;
      if(!enabled)continue;
      try{await this.peer(config,purpose,await this.credentials(config,purpose),()=>limitBytes(this.config.maxFileMiB));}catch(e){console.warn("Compressed P2P host",String(e));}
    }
  }
  private async executeHttp(req:HttpRequest,cancellable:boolean):Promise<import("./sync-remote").HttpResponse>{
    if(this.disposed||(cancellable&&this.jobRunning&&this.cancelled))throw Error("Job cancelled");
    const method=(req.method||"GET").toUpperCase();
    const isTransfer=(method==="PUT"||method==="GET"||method==="POST")&&!req.url.endsWith("/repository-key")&&!req.url.endsWith("/head.json")&&!req.url.endsWith("/v1/version");
    const timeoutMs=isTransfer?TRANSFER_TIMEOUT_MS:METADATA_TIMEOUT_MS;
    let abort:(()=>void)|undefined;
    try{
      const request=raceWithTimeout(
        requestUrl({url:req.url,method:req.method,headers:req.headers,body:req.body,throw:false}),
        timeoutMs,
      );
      const result=cancellable?await Promise.race([
        request,
        new Promise<never>((_,reject)=>{
          abort=()=>{reject(Error("Job cancelled"));};
          this.pendingCancelRejects.add(abort);
        }),
      ]):await request;
      return {status:result.status,headers:result.headers,arrayBuffer:result.arrayBuffer};
    }catch(error){
      if(error instanceof Error&&(error.message==="Job cancelled"||error.message.includes("timed out")))throw error;
      throw Error("Remote network request failed");
    }finally{
      if(abort)this.pendingCancelRejects.delete(abort);
    }
  }
  private readonly rawTransport:import("./sync-remote").Transport=req=>this.executeHttp(req,true);
  private async fetchServerVersion(base:string,authHeader:string){
    try{
      const response=await raceWithTimeout(
        requestUrl({url:new URL("v1/version",base).href,method:"GET",headers:{Authorization:authHeader},throw:false}),
        8000,
      );
      if(response.status!==200)return;
      const raw=response.json as {version?:unknown};
      if(typeof raw?.version==="string"&&raw.version.trim()){
        const next=raw.version.trim();
        if(this.serverVersion!==next){this.serverVersion=next;this.emit();}
      }
    }catch{/* Best-effort for compatibility with older servers */}
  }
  async initializeCloudRepository(kind:CloudKind,url:string,secret:string,purpose:"sync"|"backup",existingOnly=false){
    return this.job(tr("Preparing cloud repository","准备云端仓库"),async()=>{
      const config=this.settings;
      if(!secret){const current=this.endpoint(config,purpose);if(current.backend!==kind||current.url!==cloudFolder(kind,url))throw Error("Enter OAuth credentials first");secret=(await this.credentials(config,purpose,true)).password;}
      const id=await initializeCloud(kind,cloudFolder(kind,url),this.rawTransport,secret,value=>{secret=value;},existingOnly);return {id,secret};
    });
  }
  async recoverCloudHistory(){
    return this.job(tr("Recovering cloud history","恢复云端历史"),async()=>{
      const config=this.settings,{backend,url,username,region}=this.endpoint(config,"sync");
      if(backend==="p2p"&&config.p2pTopology==="replicated"){
        const peer=await this.peer(config,"sync",await this.credentials(config,"sync"),()=>limitBytes(this.config.maxFileMiB));
        const result=await peer.transport({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
        if(result.status!==200)throw Error("Replicated P2P recovery failed: "+result.status);
        this.remotes.delete("sync");return;
      }
      if(backend==="webdav"){
        const maintenance=webdavMaintenance(this.rawTransport,url,username,await this.credentials(config,"sync"),config.allowHttp);
        const result=await maintenance({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
        if(result.status!==200)throw Error("WebDAV recovery failed: "+result.status);
        this.remotes.delete("sync");return;
      }
      if(backend==="s3"){
        const maintenance=s3Maintenance(s3Transport(this.rawTransport,username,await this.credentials(config,"sync"),region),url,config.s3AddressStyle);
        const result=await maintenance({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
        if(result.status!==200)throw Error("S3 recovery failed: "+result.status);
        this.remotes.delete("sync");return;
      }
      if(backend!=="onedrive"&&backend!=="gdrive")throw Error("Not a cloud drive repository");
      await recoverCloudGc(backend,url,username,(await this.credentials(config,"sync")).password,this.rawTransport);
      this.remotes.delete("sync");
    });
  }
  private async makeRemote(config:SyncConfig,purpose:"sync"|"backup",credentials:Credentials,fileLimit=()=>limitBytes(config.maxFileMiB),persist=true){
    const {url,username,backend,region}=this.endpoint(config,purpose),transport=this.rawTransport;
    if(backend==="onedrive"||backend==="gdrive"){
      const id=await this.identity(config,purpose);
      const adapter=cloudTransport(backend,cloudFolder(backend,url),username,credentials.password,transport,secret=>{
        const previous=credentials.password;credentials.password=secret;
        if(!persist)return;
        const current=this.session.get(id);if(current&&current.password!==previous&&current.password!==secret)return;
        this.session.set(id,{...credentials});writeDeviceSecret(this.app,"compressed-sync-"+id+"-password",secret);
        const cached=this.remotes.get(purpose);if(cached?.password===previous)cached.password=secret;
      });
      return new WebDavRepository(url,false,"",{password:"",passphrase:credentials.passphrase},adapter,purpose,fileLimit);
    }
    if(backend==="p2p"){
      const peer=await this.peer(config,purpose,credentials,fileLimit);
      const replicated=(purpose==="sync"?config.p2pTopology:config.backupP2pTopology)==="replicated";
      return new WebDavRepository(replicated?new URL("peer-meta/",url).href:url,config.allowHttp,"",{password:"",passphrase:credentials.passphrase},req=>peer.transport(req),purpose,fileLimit,replicated);
    }
    return new WebDavRepository(url,config.allowHttp,backend==="s3"?"":username,backend==="s3"?{password:"",passphrase:credentials.passphrase}:credentials,backend==="s3"?s3Maintenance(s3Transport(transport,username,credentials,region),url,purpose==="sync"?config.s3AddressStyle:config.backupS3AddressStyle):backend==="webdav"?webdavMaintenance(transport,url,username,credentials,config.allowHttp):transport,purpose,fileLimit);
  }
  async listSelfHostRepositories(config:SyncConfig,purpose:"sync"|"backup",password=""){
    const url=purpose==="sync"?config.url:config.backupUrl,username=purpose==="sync"?config.username:config.backupUsername;
    const base=selfHostBase(url,config.allowHttp);
    let secret=password;
    if(!secret){
      const current=this.settings,old=purpose==="sync"?current.url:current.backupUrl,oldUser=purpose==="sync"?current.username:current.backupUsername;
      if(old&&oldUser===username&&selfHostBase(old,current.allowHttp)===base)secret=(await this.credentials(current,purpose,true)).password;
    }
    if(!username||!secret)throw Error(tr("Enter the server username and password.","请填写服务器账号和密码。"));
    const token=btoa(String.fromCharCode(...new Uint8Array(textBytes(username+":"+secret))));
    const response=await raceWithTimeout(requestUrl({url:new URL("v1/vaults",base).href,method:"GET",headers:{Authorization:"Basic "+token},throw:false}),METADATA_TIMEOUT_MS);
    if(response.status!==200)throw Error(tr("Repository list unavailable. Check credentials and update the sync server. HTTP ","无法获取仓库列表，请检查账号并更新同步服务端。HTTP ")+response.status);
    if(purpose==="sync")void this.fetchServerVersion(base,"Basic "+token);
    const raw=response.json as {vaults?:unknown};
    if(!isList(raw.vaults)||raw.vaults.length>1024)throw Error("Invalid repository listing");
    return raw.vaults.filter((v):v is {id:string;name:string}=>isRecord(v)&&typeof v.id==="string"&&/^[a-zA-Z0-9_-]{1,80}$/.test(v.id)&&typeof v.name==="string").map(v=>({id:v.id,name:v.name.slice(0,160),url:new URL("vault/"+v.id+"/",base).href}));
  }
  async testConfiguration(config:SyncConfig,purpose:"sync"|"backup",password="",passphrase=""){
    return this.job(tr("Testing connection","测试连接"),async()=>{
      const old=await this.credentials(config,purpose,true);
      const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
      if(this.managedKey(config,purpose))credentials.passphrase=await this.serverKey(config,purpose,credentials.password,purpose==="backup"||config.initialSyncMode!=="join");
      if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
      const remote=await this.makeRemote(config,purpose,credentials,undefined,false);await remote.check();const head=await remote.head();
      if(purpose==="sync"&&config.syncBackend==="selfhost"){
        const base=selfHostBase(config.url,config.allowHttp);
        const token="Basic "+btoa(String.fromCharCode(...new Uint8Array(textBytes(config.username+":"+credentials.password))));
        void this.fetchServerVersion(base,token);
      }
      let initialPending=false;
      if(purpose==="sync"){
        await this.engine.inspect();
        initialPending=this.engine.initialPending(remote.url,config.initialSyncMode);
        if(initialPending&&config.initialSyncMode==="join"&&!head.etag)throw Error(tr("No existing remote repository. Check its address or initialize it on the original device.","远端同步仓库尚未创建。请检查地址，或先在原设备创建并上传。"));
        if(initialPending&&config.initialSyncMode==="create"&&head.etag)throw Error(tr("The remote repository already exists. Choose Join existing repository or Merge local and remote.","该远端同步仓库已经存在，请选择接入已有仓库或合并本地与远端。"));
      }
      if(purpose==="sync"&&(["selfhost","onedrive","gdrive","s3","webdav"].includes(config.syncBackend)||config.syncBackend==="p2p"&&config.p2pRole==="host")&&config.remoteHistoryKeep>0)await remote.checkGc();
      const files=head.entries.filter(e=>e.path.startsWith("vault/")&&e.path!==INDEX_KEY);
      return {password:credentials.password,passphrase:credentials.passphrase,rotated:credentials.password!==(password||old.password),initialPending,existing:!!head.etag,files:files.length,bytes:files.reduce((sum,e)=>sum+e.size,0)};
    });
  }
  async testCollaboration(config:SyncConfig,password="",passphrase="",syncPassword="",syncPhrase=""){
    return this.job(tr("Testing collaboration service","测试实时协作服务"),async()=>{
      if(config.collaborationMode==="off")return;
      const custom=config.collaborationMode==="server",purpose=custom?"collaboration":"sync",old=await this.credentials(config,purpose,true);
      const secret=(custom?password:syncPassword)||old.password;
      const phrase=!custom&&this.managedKey(config,"sync")?await this.serverKey(config,"sync",secret,config.initialSyncMode!=="join"):(custom?passphrase:syncPhrase)||old.passphrase;
      if(phrase.length<12)throw Error("Encryption passphrase must have at least 12 characters");
      const url=realtimeUrl(custom?config.collaborationUrl:config.url,config.allowHttp);
      const username=custom?config.collaborationUsername:config.username;
      await new Promise<void>((resolve,reject)=>{
        const ws=new WebSocket(url);let done=false,opened=false;
        let timer:ReturnType<typeof scheduleTimeout>|undefined;
        const finish=(error?:Error)=>{if(done)return;done=true;cancelTimeout(timer);ws.close();error?reject(error):resolve();};
        const arm=(message:string)=>{cancelTimeout(timer);timer=scheduleTimeout(()=>finish(Error(message)),20000);};
        const unavailable=tr("Cannot reach WebSocket service. Check its address, network access and whether the server has expired.","无法连接 WebSocket 服务，请检查服务地址、网络以及临时服务是否到期。");
        const authTimeout=tr("The WebSocket connected but authentication did not complete.","WebSocket 已连接，但服务端未完成身份验证。");
        arm(unavailable);
        ws.onopen=()=>{opened=true;arm(authTimeout);try{ws.send(JSON.stringify({type:"auth",mode:"probe",username,password:secret}));}catch{finish(Error(authTimeout));}};
        ws.onmessage=e=>{try{const result=parseRecord(isString(e.data)?e.data:"");if(result.type==="probe-ok"&&result.version===2)finish();else finish(Error(isString(result.message)?result.message:"Unsupported collaboration protocol"));}catch(err){finish(Error(String(err)));}};
        ws.onerror=()=>finish(Error(opened?authTimeout:unavailable));
        ws.onclose=e=>finish(Error(e.code===1008?tr("Real-time authentication or protocol rejected","实时协作身份验证或协议被拒绝"):opened?authTimeout:unavailable));
      });
    });
  }
  private checkCancelled(){if(this.disposed||this.cancelled)throw Error("Job cancelled");}
  cancel(){if(!this.busy)return;this.cancelled=true;this.message=tr("Stopping after the current operation","当前操作结束后停止");this.abortPendingRequests();this.emit();}
  private async job<T>(message:string,run:()=>Promise<T>,fileSync=false,exclusiveStorage=false){
    if(this.busy)throw Error(tr("A job is already running.","已有任务正在运行。"));
    const syncEpoch=this.syncConfigEpoch;
    this.jobRunning=true;this.storageExclusiveRunning=exclusiveStorage;this.fileSyncRunning=fileSync;if(fileSync)this.fileSyncError="";this.cancelled=false;this.error="";this.message=message;this.done=0;this.total=0;this.emit();
    try{const result=await run();this.message=tr("Finished","完成");return result;}
    catch(e){
      if(fileSync&&syncEpoch!==this.syncConfigEpoch){this.message="";}
      else{this.error=e instanceof Error?e.message:String(e);if(fileSync)this.fileSyncError=this.error;this.message=tr("Stopped","已停止");}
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
      await this.loadPaused();const remote=await this.remote();if(this.cancelled||this.disposed||syncEpoch!==this.syncConfigEpoch||!this.config.url)throw Error("Job cancelled");
      await this.engine.inspect();
      if(config.initialSyncMode==="join"&&this.engine.initialPending(remote.url,config.initialSyncMode)&&this.collaboration.size)throw Error(tr("Close active collaboration before joining a repository.","接入仓库前请结束当前实时协作。"));
      const initialJoin=config.initialSyncMode==="join"&&this.engine.initialPending(remote.url,config.initialSyncMode);
      const scope={config:config.syncConfig,plugins:false,profiles:config.profilePlugins,profileData:config.profileData};
      const run=async(selected?:Resolution,full=false,delta=false)=>{
        for(let retry=0;;retry++){
          try{return await this.engine.sync(remote,scope,selected,full,delta,config.mergeNotes,()=>false,key=>key.startsWith("vault/")&&(this.paused.has(key.slice(6))||this.joining.has(key.slice(6))),config.initialSyncMode,key=>this.paused.has(key.slice(6))&&!this.collaboration.has(key.slice(6))&&!this.joining.has(key.slice(6)));}
          catch(error){if(selected||!(error instanceof RemoteChanged)||retry>=2)throw error;this.checkCancelled();delta=true;full=false;}
        }
      };
      const report=await run(resolution,force,incremental);
      // Publish clean merges in the same manually invoked job rather than
      // requiring a second manual click. Do not hide other pending conflicts.
      if(report.followup&&!report.deferred.length&&!report.errors.length&&!report.conflicts.length){
        const next=await run(undefined,false,true);
        report.pushed+=next.pushed;report.pulled+=next.pulled;report.merged+=next.merged;
        report.conflicts=next.conflicts;report.deferred=next.deferred;report.deferredDetails=next.deferredDetails;report.errors=next.errors;report.followup=next.followup;report.joining=next.joining;
      }
      if(!initialJoin&&!report.joining&&(["selfhost","onedrive","gdrive","s3","webdav"].includes(config.syncBackend)||config.syncBackend==="p2p"&&config.p2pRole==="host")&&config.remoteHistoryKeep>0&&!report.conflicts.length&&!report.deferred.length&&!report.errors.length&&Date.now()-this.lastGcAttempt>=86400000){
        this.lastGcAttempt=Date.now();
        try{
          this.checkCancelled();this.message=tr("Cleaning remote history","清理远端历史");this.emit();
          await remote.garbageCollect(config.remoteHistoryKeep,()=>this.checkCancelled());
        }catch(error){if(error instanceof RemoteThrottle)throw error;if(!(error instanceof RemoteChanged))report.errors.push(tr("Remote cleanup failed: ","远端清理失败：")+String(error));}
      }
      if(syncEpoch!==this.syncConfigEpoch||!this.config.url)throw Error("Job cancelled");
      if(!report.joining)remote.acknowledgeAppliedVersion();
      this.lastRemoteCheck=Date.now();if(!report.joining&&!report.deferred.length&&!report.conflicts.length&&!report.errors.length&&!report.followup)this.lastCompletedSync=this.lastRemoteCheck;this.report=report;return report;
    },true);
  }
  async garbageCollect(){
    const config=this.settings;
    if(!["selfhost","onedrive","gdrive","s3","webdav"].includes(config.syncBackend)&&!(config.syncBackend==="p2p"&&config.p2pRole==="host")||!config.remoteHistoryKeep)throw Error(tr("Enable remote history retention for a supported repository first.","请先为支持清理的仓库启用远端历史保留策略。"));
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
