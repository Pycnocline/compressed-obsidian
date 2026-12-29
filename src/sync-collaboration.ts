import {LEGACY_V2_STATE_FILE,parsePausedRecords} from "./data-migration.ts";
import {isString,parseRecord} from "./data-validation.ts";
import {IncompatibleProtocolError,type ServerCapabilities} from "./protocol-compat.ts";
import {cancelTimeout,scheduleTimeout} from "./runtime-timers.ts";
import {validKey,type Entry,type SyncConfig} from "./sync-model.ts";
import {
  COLLAB_PROTOCOL_VERSION,
  CollaborationSession,
  realtimeUrl,
  type CollabCache,
  type ConnectionFailure,
  type ConnectionPhase,
  type RealtimeConfig,
} from "./collaboration-session.ts";

export interface CollaborationViewInfo {
  id:string;
  path:string;
  collaborationReady:boolean;
  richActive:boolean;
  mode?:string;
}

export interface CollaborationAdapter {
  exists(path:string):Promise<boolean>;
  mkdir(path:string):Promise<void>;
  read(path:string):Promise<string>;
  write(path:string,data:string):Promise<void>;
  list?(path:string):Promise<{files:string[];folders:string[]}>;
  rename?(from:string,to:string):Promise<void>;
}

export interface CollaborationHost {
  readonly configDir:string;
  getConfig():SyncConfig;
  isDisposed():boolean;
  isReady():boolean;
  isStorageExclusiveRunning():boolean;
  checkpointLoaded():boolean;
  initialSyncPending():boolean;
  syncBaselineUrl(config?:SyncConfig):string;
  publishedEntry(url:string,path:string):Entry|undefined;
  hasPublishedPath(url:string,path:string):boolean;
  inspectEngine():Promise<void>;
  protectNote(key:string):Promise<void>;
  protectRoomProjection(key:string,markdown:string):Promise<void>;
  getCredentials(config:SyncConfig,purpose:"sync"|"collaboration"):Promise<{password:string;passphrase:string}>;
  resolveProbeCredentials(config:SyncConfig,password:string,passphrase:string,syncPassword:string,syncPhrase:string):Promise<{url:string;allowHttp:boolean;username:string;password:string;passphrase:string}>;
  getServerCapabilities?():ServerCapabilities|undefined;
  onServerCapabilities?(caps:Partial<ServerCapabilities>):void;
  adapter:CollaborationAdapter;
  getEditingViews(path:string):CollaborationViewInfo[];
  getActiveNote():CollaborationViewInfo|undefined;
  markDirty(key:string):void;
  queueChange():void;
  onChange():void;
  onEmit():void;
  reportError(error:unknown):void;
}

export interface CollaborationOptions {
  createSession?:(config:RealtimeConfig,cacheFactory:(room:string)=>CollabCache)=>CollaborationSession;
  createSocket?:(url:string)=>WebSocket;
  translate?:(en:string,zh:string)=>string;
}

export class SyncCollaborationManager {
  readonly sessions=new Map<string,CollaborationSession>();
  paused=new Map<string,string>();
  readonly joining=new Set<string>();
  readonly suspended=new Set<string>();
  readonly autoJoinFailures=new Map<string,{until:number;attempt:number;reason?:string}>();
  incompatibleEndpoint?:{url:string;direction:"upgrade-server"|"upgrade-plugin";reason:string;serverCollabProtocol?:number};
  private reportedIncompatibleUrl?:string;
  private pausedLoaded?:Promise<void>;
  private pausedWrites=Promise.resolve();
  private autoJoinTimer?:ReturnType<typeof scheduleTimeout>;
  private autoJoinAt=Infinity;
  private generation=0;
  private readonly tr:(en:string,zh:string)=>string;
  private readonly createSession:(config:RealtimeConfig,cacheFactory:(room:string)=>CollabCache)=>CollaborationSession;
  private readonly createSocket:(url:string)=>WebSocket;

  constructor(private readonly host:CollaborationHost,options:CollaborationOptions={}){
    this.tr=options.translate??(en=>en);
    this.createSession=options.createSession??((config,cacheFactory)=>new CollaborationSession(config,cacheFactory));
    this.createSocket=options.createSocket??(url=>new WebSocket(url));
  }

  private get collaborationDir(){
    return this.host.configDir+"/plugins/compressed-obsidian/collaboration";
  }

  private get cacheDirV3(){
    return this.collaborationDir+"/v3";
  }

  private get legacyDirV2(){
    return this.collaborationDir+"/legacy-v2";
  }

  private endpointUrl(config=this.host.getConfig()):string|undefined{
    if(config.collaborationMode==="off")return undefined;
    const raw=config.collaborationMode==="server"?config.collaborationUrl:config.url;
    if(!raw)return undefined;
    try{return realtimeUrl(raw,config.allowHttp);}catch{return undefined;}
  }

  private incompatibilityReason(direction:"upgrade-server"|"upgrade-plugin",serverCollabProtocol?:number):string{
    if(direction==="upgrade-server"){
      const ver=serverCollabProtocol!==undefined?`v${serverCollabProtocol}`:this.tr("an older version","旧版本");
      return this.tr(
        `Server collaboration protocol (${ver}) is incompatible with this plugin (v${COLLAB_PROTOCOL_VERSION}). File sync still works; update the sync server to enable real-time collaboration.`,
        `服务端实时协作协议（${ver}）与当前插件（v${COLLAB_PROTOCOL_VERSION}）不兼容。普通文件同步仍可正常使用；请更新同步服务端以启用实时协作。`,
      );
    }
    const ver=serverCollabProtocol!==undefined?`v${serverCollabProtocol}`:this.tr("a newer version","新版本");
    return this.tr(
      `Server collaboration protocol (${ver}) is newer than this plugin (v${COLLAB_PROTOCOL_VERSION}). File sync still works; update the plugin to enable real-time collaboration.`,
      `服务端实时协作协议（${ver}）高于当前插件（v${COLLAB_PROTOCOL_VERSION}）。普通文件同步仍可正常使用；请更新插件以启用实时协作。`,
    );
  }

  getCompatibilityIssue(config=this.host.getConfig()):{url:string;direction:"upgrade-server"|"upgrade-plugin";reason:string;serverCollabProtocol?:number}|undefined{
    const url=this.endpointUrl(config);
    if(!url)return undefined;
    if(this.incompatibleEndpoint?.url===url)return this.incompatibleEndpoint;
    if(config.collaborationMode==="sync"){
      const caps=this.host.getServerCapabilities?.();
      if(caps){
        if((caps.minCollabProtocol!==undefined&&caps.minCollabProtocol>COLLAB_PROTOCOL_VERSION)||(caps.collabProtocol!==undefined&&caps.collabProtocol>COLLAB_PROTOCOL_VERSION)){
          const proto=caps.minCollabProtocol&&caps.minCollabProtocol>COLLAB_PROTOCOL_VERSION?caps.minCollabProtocol:caps.collabProtocol;
          return {url,direction:"upgrade-plugin",serverCollabProtocol:proto,reason:this.incompatibilityReason("upgrade-plugin",proto)};
        }
        if(caps.collabProtocol!==undefined&&caps.collabProtocol<COLLAB_PROTOCOL_VERSION){
          return {url,direction:"upgrade-server",serverCollabProtocol:caps.collabProtocol,reason:this.incompatibilityReason("upgrade-server",caps.collabProtocol)};
        }
      }
    }
    return undefined;
  }

  clearCompatibilityBlock():void{
    this.incompatibleEndpoint=undefined;
    this.reportedIncompatibleUrl=undefined;
    this.autoJoinFailures.clear();
    this.host.onEmit();
    this.scheduleAutoCollaboration(0);
  }

  private async ensureDir(dir:string):Promise<void>{
    const a=this.host.adapter;
    if(!await a.exists(dir)){
      try{await a.mkdir(dir);}catch(e){if(!await a.exists(dir))throw e;}
    }
  }

  private async ensureCollaborationDir():Promise<void>{
    await this.ensureDir(this.collaborationDir);
    await this.ensureDir(this.cacheDirV3);
  }

  private async migrateLegacyV2Collaboration(pausedRaw:string|undefined):Promise<void>{
    const a=this.host.adapter;
    if(!await a.exists(this.collaborationDir))return;
    const marker=this.cacheDirV3+"/migration.json";
    if(await a.exists(marker))return;
    let archivedV2Caches=0;
    if(a.list){
      const listing=await a.list(this.collaborationDir);
      const legacyFiles=listing.files.filter(file=>{
        const name=file.split("/").pop()??"";
        return LEGACY_V2_STATE_FILE.test(name);
      });
      if(legacyFiles.length){
        await this.ensureDir(this.legacyDirV2);
        for(const src of legacyFiles){
          const name=src.split("/").pop()!;
          const dest=this.legacyDirV2+"/"+name;
          if(await a.exists(dest))continue;
          if(a.rename){
            await a.rename(src,dest);
          }else{
            const content=await a.read(src);
            await a.write(dest,content);
          }
          archivedV2Caches++;
        }
      }
    }
    const pausedBackup=this.legacyDirV2+"/paused.v2.json";
    if(pausedRaw!==undefined&&(archivedV2Caches>0||this.paused.size>0)&&!await a.exists(pausedBackup)){
      await this.ensureDir(this.legacyDirV2);
      await a.write(pausedBackup,pausedRaw);
    }
    await this.ensureCollaborationDir();
    await a.write(marker,JSON.stringify({
      version:1,
      migratedAt:Date.now(),
      archivedV2Caches,
      legacyPausedCount:this.paused.size,
    }));
  }

  loadPaused():Promise<void>{
    return this.pausedLoaded??=(async()=>{
      const a=this.host.adapter,path=this.collaborationDir+"/paused.json";
      let pausedRaw:string|undefined;
      if(await a.exists(path)){
        pausedRaw=await a.read(path);
        const raw:unknown=JSON.parse(pausedRaw);
        this.paused=new Map(parsePausedRecords(raw));
      }
      await this.migrateLegacyV2Collaboration(pausedRaw);
    })();
  }

  persistPaused():Promise<void>{
    const content=JSON.stringify([...this.paused]);
    this.pausedWrites=this.pausedWrites.catch(()=>{}).then(async()=>{
      await this.ensureDir(this.collaborationDir);
      await this.host.adapter.write(this.collaborationDir+"/paused.json",content);
    });
    return this.pausedWrites;
  }

  get blockedByInitialSync():boolean{
    return this.host.getConfig().collaborationMode==="sync"&&this.host.initialSyncPending();
  }

  configured(path:string):boolean{
    const config=this.host.getConfig();
    return config.collaborationMode!=="off"&&!!(config.collaborationMode==="server"?config.collaborationUrl:config.url)&&/\.md$/i.test(path)&&validKey("vault/"+path);
  }

  canCollaborate(path:string):boolean{
    return this.isCollaborating(path)||((!this.host.checkpointLoaded()||!this.blockedByInitialSync)&&!this.joining.has(path)&&this.configured(path));
  }

  isCollaborating(path:string):boolean{
    return this.sessions.has(path);
  }

  collaborationPaused(path:string):boolean{
    return this.suspended.has(path);
  }

  collaborationFor(path:string):CollaborationSession|undefined{
    const session=this.sessions.get(path);
    return session?.closing?undefined:session;
  }

  ownsPublishedFile(path:string,resolvedUrl?:string):boolean{
    const config=this.host.getConfig();
    if(!(this.paused.has(path)||this.joining.has(path))||!config.url)return false;
    let url=resolvedUrl;
    if(!url){
      try{url=this.host.syncBaselineUrl(config);}catch{return false;}
    }
    return this.host.hasPublishedPath(url,"vault/"+path);
  }

  status(path:string,view?:{mode:string;collaborationReady:boolean}):{state:string;label:string;detail:string}{
    const config=this.host.getConfig();
    const session=this.sessions.get(path),failure=this.autoJoinFailures.get(path),members=session?.members??[];
    const detail=members.map(m=>m.name+(m.local?this.tr(" (this device)","（本机）"):"")).join(", ");
    if(session?.closing)return {state:"connecting",label:this.tr("Finishing collaboration","正在结束协作"),detail};
    if(session){
      const stages:Record<ConnectionPhase,string>={
        prepare:this.tr("Preparing encryption and cached room","正在准备加密和协作缓存"),
        connect:this.tr("Opening WebSocket","正在连接 WebSocket 服务"),
        authenticate:this.tr("Authenticating with the service","正在验证服务账户"),
        replay:this.tr("Receiving and decrypting room history","正在接收并解密协作历史"),
        waiting:this.tr("Waiting for another member to initialize the room","等待其他成员初始化房间"),
        bootstrap:this.tr("Initializing and publishing the room","正在初始化并发布协作房间"),
        online:this.tr("Connected; applying room to the editor","连接已建立，正在接入编辑器"),
      };
      const failures:Record<ConnectionFailure,string>={
        connect:this.tr("The WebSocket service could not be reached. Check network access, service URL and whether a temporary test server has expired.","无法建立 WebSocket 连接。请检查网络、服务地址，以及临时测试服务器是否已经到期。"),
        authenticate:this.tr("The server did not complete authentication. Check service compatibility and connection settings.","服务未完成身份验证。请检查服务版本和连接设置。"),
        replay:this.tr("Room history stopped arriving. Reconnecting without discarding the local draft.","协作历史接收停滞，正在重连，本地草稿仍保留。"),
        waiting:this.tr("Room initialization did not progress. Reconnecting to retry.","房间初始化没有进展，正在重连重试。"),
        bootstrap:this.tr("The room was not confirmed by the server. Reconnecting to retry.","房间尚未得到服务端确认，正在重连重试。"),
        interrupted:this.tr("The network connection was interrupted. Local edits are retained.","网络连接中断，本地编辑仍保留。"),
      };
      const endpoint=new URL(realtimeUrl(session.config.url,session.config.allowHttp)).host;
      const diagnostic=[session.connectionFailure?failures[session.connectionFailure]:undefined,stages[session.phase],this.tr("Service: ","服务：")+endpoint,detail].filter(Boolean).join("\n");
      if(session.status==="online"&&(session.adopted||session.draftConnected))return {state:"online",label:this.tr("Collaboration","协作")+" · "+Math.max(1,members.length)+this.tr(" online"," 人在线"),detail};
      if(session.status==="offline")return {state:"offline",label:this.tr("Reconnecting","协作重连中"),detail:diagnostic};
      if(session.status==="error")return {state:"error",label:this.tr("Connection failed","协作连接失败"),detail:session.error};
      return {state:"connecting",label:this.tr("Joining collaboration","正在接入协作"),detail:diagnostic};
    }
    if(config.collaborationMode==="off")return {state:"off",label:this.tr("Collaboration off","协作未启用"),detail:this.tr("Enable real-time collaboration in synchronization settings.","在同步设置中启用实时协作。")};
    const issue=this.getCompatibilityIssue(config);
    if(issue)return {
      state:"incompatible",
      label:issue.direction==="upgrade-server"?this.tr("Server update needed","需更新服务端"):this.tr("Plugin update needed","需更新插件"),
      detail:issue.reason,
    };
    if(this.host.checkpointLoaded()&&this.blockedByInitialSync)return {state:"idle",label:this.tr("Waiting for initial sync","等待首次同步"),detail:this.tr("Complete the initial repository synchronization before joining collaboration.","请先完成仓库首次同步，再加入实时协作。")};
    if(this.joining.has(path))return {state:"connecting",label:this.tr("Joining collaboration","正在接入协作"),detail:""};
    if(this.suspended.has(path)||this.paused.has(path)&&view?.mode!=="source"){
      return {
        state:"paused",
        label:this.tr("Collaboration paused","协作已暂停"),
        detail:this.tr("Local content is retained. Reopen in editing mode or choose Continue collaboration. You can also back up and resume normal file sync.","本地内容已保留。重新以编辑模式打开，或选择继续协作；也可备份后恢复普通同步。"),
      };
    }
    if(failure)return {state:"error",label:this.tr("Retrying collaboration","协作连接失败，重试中"),detail:failure.reason??""};
    if(view?.mode!=="source")return {state:"idle",label:this.tr("Collaboration: reading","协作 · 阅读模式"),detail:this.tr("Switch to editing mode to join the room.","切换到编辑模式即可进入房间。")};
    if(this.host.getEditingViews(path).length!==1)return {state:"paused",label:this.tr("Collaboration: multiple panes","协作 · 多窗格"),detail:this.tr("Keep only one editing pane for this note.","请只保留一个该笔记的编辑窗格。")};
    if(!view.collaborationReady)return {state:"idle",label:this.tr("Collaboration: local editor","协作 · 本地编辑"),detail:this.tr("Collaboration requires an editable Markdown view.","实时协作需要可编辑的 Markdown 视图。")};
    return {state:"connecting",label:this.tr("Waiting to join","等待加入协作"),detail:""};
  }

  scheduleAutoCollaboration(delay=180):void{
    const config=this.host.getConfig();
    if(this.host.isDisposed()||!this.host.isReady()||config.collaborationMode==="off"||this.getCompatibilityIssue(config))return;
    const target=Date.now()+Math.max(0,delay);
    if(this.autoJoinTimer!==undefined){
      if(target>=this.autoJoinAt)return;
      cancelTimeout(this.autoJoinTimer);
    }
    this.autoJoinAt=target;
    this.autoJoinTimer=scheduleTimeout(()=>{
      this.autoJoinTimer=undefined;
      this.autoJoinAt=Infinity;
      void this.autoJoinActive();
    },Math.max(0,delay));
  }

  async autoJoinActive():Promise<void>{
    const config=this.host.getConfig();
    if(this.host.isDisposed()||!this.host.isReady()||config.collaborationMode==="off"||this.getCompatibilityIssue(config))return;
    for(const path of this.suspended){
      if(!this.host.getEditingViews(path).length){
        this.suspended.delete(path);
        this.autoJoinFailures.delete(path);
      }
    }
    const active=this.host.getActiveNote();
    const path=active?.path;
    if(!path||!active.collaborationReady||this.suspended.has(path)||this.sessions.has(path)||!this.canCollaborate(path)||this.host.getEditingViews(path).length!==1)return;
    const failure=this.autoJoinFailures.get(path);
    if(failure&&Date.now()<failure.until){
      this.scheduleAutoCollaboration(failure.until-Date.now());
      return;
    }
    if(this.host.isStorageExclusiveRunning()){
      this.scheduleAutoCollaboration(300);
      return;
    }
    try{
      const joined=await this.joinCollaboration(path,true);
      if(!joined&&!this.getCompatibilityIssue(config))this.scheduleAutoCollaboration(300);
    }catch(error){
      if(this.host.isDisposed()||!this.canCollaborate(path)||this.getCompatibilityIssue(config))return;
      const attempt=(failure?.attempt??0)+1,delay=Math.min(60000,2000*2**Math.min(5,attempt-1));
      this.autoJoinFailures.set(path,{until:Date.now()+delay,attempt,reason:String(error)});
      this.host.onEmit();
      if(attempt===1)this.host.reportError(error);
      this.scheduleAutoCollaboration(delay);
    }
  }

  async toggleCollaboration(path:string):Promise<boolean>{
    const existing=this.sessions.get(path);
    if(existing){
      this.suspended.add(path);
      if(!existing.adopted&&!existing.hasMergedDraft&&!existing.draftConnected){
        existing.dispose();
        this.host.onChange();
        this.host.onEmit();
        return false;
      }
      try{await existing.flush();}catch(error){this.suspended.delete(path);throw error;}
      this.sessions.delete(path);
      this.paused.delete(path);
      await this.persistPaused();
      existing.dispose();
      this.host.markDirty("vault/"+path);
      this.host.queueChange();
      this.host.onChange();
      this.host.onEmit();
      return false;
    }
    this.suspended.delete(path);
    this.autoJoinFailures.delete(path);
    return this.joinCollaboration(path,false);
  }

  async joinCollaboration(path:string,automatic:boolean):Promise<boolean>{
    if(this.sessions.has(path)||this.joining.has(path))return true;
    if(!this.configured(path))throw Error(this.tr("Configure a collaboration service first.","请先配置实时协作服务。"));
    const precheckConfig=this.host.getConfig();
    const issue=this.getCompatibilityIssue(precheckConfig);
    if(issue){
      if(this.reportedIncompatibleUrl!==issue.url){
        this.reportedIncompatibleUrl=issue.url;
        this.host.reportError(issue.reason);
      }
      this.host.onEmit();
      return false;
    }
    this.joining.add(path);
    this.host.onEmit();
    const generation=this.generation;
    try{
      const config=this.host.getConfig();
      if(config.collaborationMode==="sync"&&config.url)await this.host.inspectEngine();
      if(this.host.isDisposed()||generation!==this.generation)return false;
      if(this.blockedByInitialSync)throw Error(this.tr("Complete the initial synchronization first.","请先完成仓库首次同步。"));
      await this.loadPaused();
      const views=this.host.getEditingViews(path);
      if(views.length!==1||!views[0]!.collaborationReady)throw Error(this.tr("Open the note in exactly one editable Markdown pane.","请在单个可编辑 Markdown 窗格中打开笔记。"));
      const viewId=views[0]!.id;
      const custom=config.collaborationMode==="server";
      const purpose=custom?"collaboration":"sync";
      const url=custom?config.collaborationUrl:config.url;
      const username=custom?config.collaborationUsername:config.username;
      const ep=realtimeUrl(url,config.allowHttp);
      const credentials=await this.host.getCredentials(config,purpose);
      const published=custom?undefined:this.host.publishedEntry(this.host.syncBaselineUrl(config),"vault/"+path);
      const room=published?.room;
      const document=this.paused.get(path)||(room?path+"\n"+room:path);
      const valid=()=>{
        if(this.host.isDisposed()||generation!==this.generation)return false;
        const currentViews=this.host.getEditingViews(path);
        if(currentViews.length!==1||currentViews[0]!.id!==viewId||!currentViews[0]!.collaborationReady)return false;
        if(automatic&&this.host.getActiveNote()?.id!==viewId)return false;
        return true;
      };
      if(!valid())return false;
      if(this.host.isStorageExclusiveRunning()){
        if(automatic)return false;
        throw Error(this.tr("A job is already running.","已有任务正在运行。"));
      }
      await this.host.protectNote("vault/"+path);
      if(!valid())return false;
      const hadProtection=this.paused.has(path);
      this.paused.set(path,document);
      await this.persistPaused();
      if(!valid()){
        if(!hadProtection){
          this.paused.delete(path);
          await this.persistPaused();
        }
        return false;
      }
      const hintPath=!custom&&config.syncBackend==="selfhost"?path:undefined;
      const session=this.createSession(
        {
          url,
          allowHttp:config.allowHttp,
          username,
          password:credentials.password,
          passphrase:credentials.passphrase,
          document,
          publishedHash:published?.hash,
          ...(hintPath?{hintPath}:{}),
          displayName:config.collaborationName||username,
        },
        roomId=>{
          const cache=this.cacheDirV3+"/"+roomId+".state",a=this.host.adapter;
          return {
            read:async()=>await a.exists(cache)?a.read(cache):undefined,
            write:async data=>{await this.ensureCollaborationDir();await a.write(cache,data);},
          };
        },
      );
      session.onSourceMismatch=async markdown=>{
        try{await this.host.protectRoomProjection("vault/"+path,markdown);}
        catch(error){this.host.reportError(this.tr("Could not back up the collaboration version: ","无法备份协作版本：")+String(error));}
      };
      const previousAttempt=this.autoJoinFailures.get(path)?.attempt??0;
      this.autoJoinFailures.delete(path);
      session.onDispose=confirmed=>{
        if(this.sessions.get(path)!==session)return;
        this.sessions.delete(path);
        const incompatible=session.protocolIncompatible;
        if(incompatible){
          const serverProto=session.serverCollabProtocol??(incompatible==="upgrade-server"?2:COLLAB_PROTOCOL_VERSION+1);
          const reason=this.incompatibilityReason(incompatible,serverProto);
          this.incompatibleEndpoint={url:ep,direction:incompatible,reason,serverCollabProtocol:serverProto};
          if(!custom){
            this.host.onServerCapabilities?.({collabProtocol:serverProto,checkedAt:Date.now(),source:"ws-reject"});
          }
          if(this.reportedIncompatibleUrl!==ep){
            this.reportedIncompatibleUrl=ep;
            this.host.reportError(reason);
          }
          this.autoJoinFailures.delete(path);
        }else if(session.sourceMismatch||session.suspendOnFailure){
          this.suspended.add(path);
          this.host.reportError(
            session.sourceMismatch
              ?this.tr("Local Markdown differs from the recorded collaboration revisions. The local note was retained; automatic collaboration is paused for this note.","本地笔记与协作记录不一致，已暂停协作并保留本地笔记。请同步后在「同步问题」中选择版本。")
              :this.tr("The local editor remains available. Collaboration paused: ","本地编辑器仍可使用，协作已暂停：")+session.failure,
          );
        }else if(session.failure){
          const attempt=(session.initialized?0:previousAttempt)+1,delay=Math.min(60000,2000*2**Math.min(5,attempt-1));
          this.autoJoinFailures.set(path,{until:Date.now()+delay,attempt,reason:session.failure});
          if(attempt===1)this.host.reportError(this.tr("The local editor remains available. Collaboration connection failed: ","本地编辑器仍可使用，协作连接失败：")+session.failure);
        }else{
          this.autoJoinFailures.delete(path);
        }
        if(confirmed||!session.adopted&&!session.hasMergedDraft&&!hadProtection&&(!session.sourceMismatch||custom)){
          this.paused.delete(path);
          void this.persistPaused().catch(e=>this.host.reportError(e));
        }
        this.host.markDirty("vault/"+path);
        this.host.queueChange();
        this.host.onChange();
        this.host.onEmit();
        if(!incompatible)this.scheduleAutoCollaboration();
      };
      this.sessions.set(path,session);
      this.host.onChange();
      this.host.onEmit();
      return true;
    }finally{
      this.joining.delete(path);
      this.host.onEmit();
    }
  }

  handleRename(from:string,to:string):void{
    const session=this.sessions.get(from);
    if(session){
      this.sessions.delete(from);
      session.dispose();
    }
    const room=this.paused.get(from);
    if(room){
      this.paused.delete(from);
      this.paused.set(to,room);
      void this.persistPaused().catch(e=>this.host.reportError(e));
    }
  }

  invalidateAll():void{
    this.generation++;
    this.suspended.clear();
    this.autoJoinFailures.clear();
    this.incompatibleEndpoint=undefined;
    this.reportedIncompatibleUrl=undefined;
    for(const session of this.sessions.values())session.dispose();
    this.sessions.clear();
    this.host.onChange();
  }

  async testCollaboration(config:SyncConfig,password="",passphrase="",syncPassword="",syncPhrase=""):Promise<void>{
    if(config.collaborationMode==="off")return;
    const resolved=await this.host.resolveProbeCredentials(config,password,passphrase,syncPassword,syncPhrase);
    if(resolved.passphrase.length<12)throw Error("Encryption passphrase must have at least 12 characters");
    const url=realtimeUrl(resolved.url,resolved.allowHttp);
    await new Promise<void>((resolve,reject)=>{
      const ws=this.createSocket(url);
      let done=false,opened=false;
      let timer:ReturnType<typeof scheduleTimeout>|undefined;
      const finish=(error?:Error)=>{if(done)return;done=true;cancelTimeout(timer);ws.close();error?reject(error):resolve();};
      const arm=(message:string)=>{cancelTimeout(timer);timer=scheduleTimeout(()=>finish(Error(message)),20000);};
      const unavailable=this.tr("Cannot reach WebSocket service. Check its address, network access and whether the server has expired.","无法连接 WebSocket 服务，请检查服务地址、网络以及临时服务是否到期。");
      const authTimeout=this.tr("The WebSocket connected but authentication did not complete.","WebSocket 已连接，但服务端未完成身份验证。");
      arm(unavailable);
      ws.onopen=()=>{
        opened=true;
        arm(authTimeout);
        try{ws.send(JSON.stringify({type:"auth",mode:"probe",username:resolved.username,password:resolved.password}));}
        catch{finish(Error(authTimeout));}
      };
      ws.onmessage=e=>{
        try{
          const result=parseRecord(isString(e.data)?e.data:"");
          if(result.type==="probe-ok"){
            const collabProtocol=typeof result.version==="number"&&Number.isInteger(result.version)?result.version:undefined;
            const minCollabProtocol=typeof result.minVersion==="number"&&Number.isInteger(result.minVersion)?result.minVersion:undefined;
            const serverVersion=typeof result.serverVersion==="string"&&result.serverVersion.trim()?result.serverVersion.trim():undefined;
            const serverProtocol=typeof result.serverProtocol==="number"&&Number.isInteger(result.serverProtocol)?result.serverProtocol:undefined;
            if(config.collaborationMode==="sync"){
              this.host.onServerCapabilities?.({
                ...(serverVersion!==undefined?{version:serverVersion}:{}),
                ...(serverProtocol!==undefined?{serverProtocol}:{}),
                ...(collabProtocol!==undefined?{collabProtocol}:{}),
                ...(minCollabProtocol!==undefined?{minCollabProtocol}:{}),
                checkedAt:Date.now(),
                source:"ws-probe",
              });
            }
            if(collabProtocol===COLLAB_PROTOCOL_VERSION&&(minCollabProtocol===undefined||minCollabProtocol<=COLLAB_PROTOCOL_VERSION)){
              if(this.incompatibleEndpoint?.url===url){
                this.incompatibleEndpoint=undefined;
                this.reportedIncompatibleUrl=undefined;
              }
              finish();
              return;
            }
            const direction=(collabProtocol!==undefined&&collabProtocol>COLLAB_PROTOCOL_VERSION)||(minCollabProtocol!==undefined&&minCollabProtocol>COLLAB_PROTOCOL_VERSION)
              ?"upgrade-plugin"
              :"upgrade-server";
            const actual=minCollabProtocol!==undefined&&minCollabProtocol>COLLAB_PROTOCOL_VERSION?minCollabProtocol:collabProtocol;
            finish(new IncompatibleProtocolError(direction,"collaboration",{
              expectedProtocol:COLLAB_PROTOCOL_VERSION,
              actualProtocol:actual,
              serverVersion,
              message:this.incompatibilityReason(direction,actual),
            }));
            return;
          }
          finish(Error(isString(result.message)?result.message:"Unsupported collaboration protocol"));
        }catch(err){finish(Error(String(err)));}
      };
      ws.onerror=()=>finish(Error(opened?authTimeout:unavailable));
      ws.onclose=e=>finish(Error(e.code===1008?this.tr("Real-time authentication or protocol rejected","实时协作身份验证或协议被拒绝"):opened?authTimeout:unavailable));
    });
  }

  async agentEditAccess(path:string):Promise<"ordinary"|"collaboration"|"protected">{
    await this.loadPaused();
    const session=this.collaborationFor(path);
    if(session?.adopted&&session.editable&&!session.closing)return "collaboration";
    return this.joining.has(path)||this.sessions.has(path)||this.paused.has(path)?"protected":"ordinary";
  }

  protectedNoteState(path:string,exists:boolean){
    return {protected:this.paused.has(path),active:this.sessions.has(path),exists};
  }

  dispose():void{
    cancelTimeout(this.autoJoinTimer);
    this.autoJoinTimer=undefined;
    this.autoJoinAt=Infinity;
    this.generation++;
    for(const session of this.sessions.values())session.dispose();
    this.sessions.clear();
  }
}
