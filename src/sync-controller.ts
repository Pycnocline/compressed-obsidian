import {Component,MarkdownView,TFile,TFolder,requestUrl,type App} from "obsidian";
import {SyncEngine,type SyncReport,type Resolution} from "./sync-engine";
import {ObsidianSyncSource} from "./sync-source";
import {SnapshotRepository} from "./sync-storage";
import {WebDavRepository,RemoteChanged,type Credentials} from "./sync-remote";
import {s3Transport} from "./sync-s3";
import {pluginKey} from "./sync-plugin-model";
import {archiveUrl,normalizeRemoteUrl,limitBytes,sha256,textBytes,validKey,type SyncConfig,type Change} from "./sync-model";
import type {WorkspaceStore} from "./workspace-store";
import {tr} from "./settings";
import type {NoteEditor} from "./obsidian-editor";
const STARTUP_GRACE=20000;
export class SyncController extends Component{
  readonly engine:SyncEngine;
  readonly source:ObsidianSyncSource;
  private disposed=false;
  private jobRunning=false;
  private scheduling=false;
  private cancelled=false;
  private ready=false;
  private timer?:ReturnType<typeof setTimeout>;
  private graceUntil=Infinity;
  private config:SyncConfig;
  private nextBackup=Infinity;
  private nextArchive=Infinity;
  private nextSync=Infinity;
  private nextPoll=Infinity;
  private nextChange=Infinity;
  private nextRetry=Infinity;
  private retryDelay=5000;
  private lastGcAttempt=0;
  private readonly debounce=1200;
  private session=new Map<string,Credentials>();
  private remotes=new Map<"sync"|"backup",{key:string;password:string;passphrase:string;repo:WebDavRepository}>();
  private listeners=new Set<()=>void>();
  private collaboration=new Set<string>();
  message="";
  done=0;total=0;
  report?:SyncReport;
  error="";
  constructor(private app:App,initial:SyncConfig,workspace:()=>WorkspaceStore|undefined,editor:(view:MarkdownView)=>NoteEditor|undefined){
    super();this.config={...initial};
    const check=()=>{if(this.disposed||this.cancelled)throw Error("Job cancelled");};
    this.source=new ObsidianSyncSource(app,workspace,check,()=>({ids:this.config.profilePlugins,data:this.config.profileData}),
      (view,previous,next)=>this.isCollaborating(view.file?.path??"")&&!!editor(view)?.applyCollaborativeEdit(previous,next),()=>limitBytes(this.config.maxFileMiB));
    // No file reads, hashing, directory creation, network or checkpoint load
    // in construction or onload. The feature is opt-in and lazy.
    this.engine=new SyncEngine(this.source,new SnapshotRepository(app.vault.adapter,app.vault.configDir+"/plugins/compressed-obsidian/sync-store"),(message,done=0,total=0)=>{this.message=message;this.done=done;this.total=total;this.emit();},check,()=>this.config);
  }
  get settings(){return {...this.config};}
  get busy(){return this.jobRunning||this.engine.busy;}
  subscribe(listener:()=>void){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
  private emit(){for(const fn of this.listeners)fn();}
  canCollaborate(path:string){return this.isCollaborating(path)||(this.liveSync&&this.config.mergeNotes&&/\.md$/i.test(path)&&validKey("vault/"+path));}
  isCollaborating(path:string){return this.liveSync&&this.config.mergeNotes&&this.collaboration.has(path);}
  toggleCollaboration(path:string){
    if(!this.canCollaborate(path))return false;
    if(this.collaboration.delete(path)){this.emit();return false;}
    this.collaboration.add(path);this.engine.mark("vault/"+path);this.queueChange();this.emit();return true;
  }
  onload(){
    const vault=this.app.vault;
    const mark=(f:unknown)=>{
      if(!this.ready)return;
      if(f instanceof TFile)this.engine.mark("vault/"+f.path);else if(f instanceof TFolder)this.engine.invalidate();
      this.queueChange();
    };
    this.registerEvent(vault.on("create",mark));this.registerEvent(vault.on("modify",mark));
    this.registerEvent(vault.on("delete",f=>{mark(f);}));
    this.registerEvent(vault.on("rename",(file,old)=>{
      if(!this.ready)return;
      const move=(from:string,to:string)=>{
        this.engine.rename("vault/"+from,"vault/"+to);
        if(this.collaboration.delete(from))this.collaboration.add(to);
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
      if(this.ready&&path&&this.isCollaborating(path)){this.engine.mark("vault/"+path);this.queueChange();}
    }));
    this.registerEvent(this.app.workspace.on("layout-change",()=>{if(this.report?.deferred.length)this.queueChange();}));
    this.registerEvent(this.app.workspace.on("file-open",()=>{if(this.report?.deferred.length)this.queueChange();}));
    this.app.workspace.onLayoutReady(()=>{if(this.disposed)return;this.ready=true;this.graceUntil=Date.now()+STARTUP_GRACE;this.reschedule(true);});
  }
  onunload(){this.disposed=true;this.cancelled=true;if(this.timer!==undefined)clearTimeout(this.timer);this.listeners.clear();this.remotes.clear();this.session.clear();}
  configure(config:SyncConfig){
    const changed=JSON.stringify(config)!==JSON.stringify(this.config);
    if(!changed)return;
    const old=this.config;this.config={...config};
    if(old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp||old.syncBackend!==config.syncBackend||old.s3Region!==config.s3Region){this.remotes.delete("sync");this.report=undefined;}
    if(old.backupUrl!==config.backupUrl||old.backupUsername!==config.backupUsername||old.allowHttp!==config.allowHttp||old.backupBackend!==config.backupBackend||old.backupS3Region!==config.backupS3Region)this.remotes.delete("backup");
    if(!this.liveSync||!config.mergeNotes||old.url!==config.url)this.collaboration.clear();
    if(old.url!==config.url||old.remoteHistoryKeep!==config.remoteHistoryKeep||old.syncBackend!==config.syncBackend)this.lastGcAttempt=0;
    this.reschedule(true);this.emit();
  }
  private get archiveAutomatically(){return this.config.autoBackup&&this.config.archiveScheduled&&!!this.config.backupUrl;}
  private get liveSync(){return this.config.autoSync&&this.config.liveSync&&!!this.config.url;}
  private queueChange(){
    if(!this.liveSync||!this.ready||this.disposed)return;
    this.nextChange=Math.max(this.graceUntil,Math.min(this.nextChange,Date.now()+this.debounce),this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0);
    this.reschedule();
  }
  private reschedule(reset=false){
    if(this.timer!==undefined)clearTimeout(this.timer);this.timer=undefined;
    if(!this.ready||this.disposed)return;
    const now=Date.now();
    if(reset){
      this.nextBackup=this.config.autoBackup?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextArchive=this.archiveAutomatically?this.nextBackup:Infinity;
      this.nextSync=this.config.autoSync&&this.config.url?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextPoll=this.liveSync?this.nextSync:Infinity;
      this.nextChange=Infinity;this.nextRetry=Infinity;this.retryDelay=5000;
    }
    const next=Math.min(this.nextBackup,this.nextArchive,this.nextSync,this.nextPoll,this.nextChange,this.nextRetry);
    if(Number.isFinite(next))this.timer=setTimeout(()=>void this.tick(),Math.max(500,next-now));
  }
  private async tick(){
    if(this.disposed)return;
    if(this.busy||this.scheduling){this.timer=setTimeout(()=>void this.tick(),5000);return;}
    this.scheduling=true;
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
      if(!this.disposed&&this.config.autoSync&&this.config.url){
        const interval=this.config.syncMinutes*60000;
        let due=now>=this.nextSync;
        const local=this.liveSync&&now>=this.nextChange;
        const retry=this.liveSync&&now>=this.nextRetry;
        if(due&&!this.liveSync){
          const known=state.baselines.some(b=>b.url===normalizeRemoteUrl(this.config.url,this.config.allowHttp));
          this.nextSync=known&&state.lastSync?Math.max(now,state.lastSync+interval):now;
          due=now>=this.nextSync;
        }
        if(local)this.nextChange=Infinity;
        if(retry)this.nextRetry=Infinity;
        let remoteChanged=false;
        if(this.liveSync&&now>=this.nextPoll){
          this.nextPoll=now+this.config.pollSeconds*1000;
          if(!due&&!local&&!retry&&!this.busy)remoteChanged=await (await this.remote()).changed();
        }
        if(!this.disposed&&!this.busy&&this.config.autoSync&&this.config.url&&(due||local||retry||remoteChanged)){
          this.nextSync=now+interval;
          try{
            const report=await this.sync(undefined,false,!due);
            if(this.liveSync){
              this.nextPoll=Date.now()+this.config.pollSeconds*1000;
              if(report.deferred.length||report.errors.length){this.nextRetry=Date.now()+30000;}
              if(report.followup)this.nextChange=Date.now()+this.debounce;
            }
            this.retryDelay=5000;
          }catch(e){
            console.warn("Compressed sync:",String(e));
            this.nextChange=Infinity;
            if(this.liveSync){this.nextPoll=Infinity;this.nextRetry=Date.now()+this.retryDelay;this.retryDelay=Math.min(this.retryDelay*2,120000);}
          }
        }
      }
      if(!this.disposed&&this.archiveAutomatically&&Date.now()>=this.nextArchive){
        this.nextArchive=Infinity;
        try{
          const backup=await this.engine.inspect(),url=archiveUrl(this.config),keep=this.config.backupKeep;
          const archived=backup.archive;
          if(backup.scheduledId&&(!archived||archived.url!==url||archived.snapshot!==backup.scheduledId||archived.keep!==keep))
            await this.job(tr("Archiving scheduled backups","上传定时备份"),async()=>this.engine.archiveScheduled(await this.remote("backup"),keep));
        }catch(error){this.nextArchive=Date.now()+60000;console.warn("Compressed encrypted backup:",String(error));}
      }
    }catch(e){
      this.error=e instanceof Error?e.message:String(e);this.emit();
      // Corrupt metadata must never trigger a tight retry loop.
      const now=Date.now();
      if(this.config.autoBackup)this.nextBackup=now+this.config.backupMinutes*60000;
      if(this.archiveAutomatically)this.nextArchive=now+60000;
      if(this.config.autoSync)this.nextSync=now+this.config.syncMinutes*60000;
      this.nextChange=Infinity;this.nextPoll=Infinity;
      if(this.liveSync){this.nextRetry=now+this.retryDelay;this.retryDelay=Math.min(this.retryDelay*2,120000);}
    }finally{this.scheduling=false;this.reschedule();}
  }
  private endpoint(config:SyncConfig,purpose:"sync"|"backup"){
    return purpose==="sync"?{url:normalizeRemoteUrl(config.url,config.allowHttp),username:config.username,backend:config.syncBackend,region:config.s3Region}:
      {url:archiveUrl(config),username:config.backupUsername,backend:config.backupBackend,region:config.backupS3Region};
  }
  private async identity(config:SyncConfig,purpose:"sync"|"backup"){
    const {url,username,backend,region}=this.endpoint(config,purpose);
    const prefix=(purpose==="backup"?"backup\n":"")+(backend==="s3"?"s3\n"+region+"\n":"");
    return (await sha256(textBytes(prefix+this.app.vault.getName()+"\n"+url+"\n"+username))).slice(0,32);
  }
  async setCredentials(password:string,passphrase:string,purpose:"sync"|"backup"="sync"){
    const config=this.settings,id=await this.identity(config,purpose),old=await this.credentials(config,purpose,true);
    const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
    if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
    this.session.set(id,credentials);
    const storage=this.app.secretStorage;
    if(storage?.setSecret){storage.setSecret("compressed-sync-"+id+"-password",credentials.password);storage.setSecret("compressed-sync-"+id+"-phrase",credentials.passphrase);}
    this.remotes.delete(purpose);this.reschedule(true);this.emit();
    return !!storage?.setSecret;
  }
  private async credentials(config:SyncConfig,purpose:"sync"|"backup",optional=false):Promise<Credentials>{
    const id=await this.identity(config,purpose);
    const session=this.session.get(id);if(session)return session;
    const store=this.app.secretStorage,passphrase=store?.getSecret("compressed-sync-"+id+"-phrase")??"",password=store?.getSecret("compressed-sync-"+id+"-password")??"";
    if(!optional&&!passphrase)throw Error(purpose==="sync"?tr("Set the synchronization passphrase.","请先设置同步加密口令。"):tr("Set the backup passphrase.","请先设置备份加密口令。"));
    return {password,passphrase};
  }
  private async remote(purpose:"sync"|"backup"="sync"){
    const config=this.settings,{url,username,backend,region}=this.endpoint(config,purpose);
    const credentials=await this.credentials(config,purpose),key=backend+"\n"+region+"\n"+url+"\n"+username;
    const cached=this.remotes.get(purpose);
    if(cached&&cached.key===key&&cached.password===credentials.password&&cached.passphrase===credentials.passphrase)return cached.repo;
    const repo=this.makeRemote(config,purpose,credentials,()=>limitBytes(this.config.maxFileMiB));
    this.remotes.set(purpose,{key,password:credentials.password,passphrase:credentials.passphrase,repo});return repo;
  }
  private makeRemote(config:SyncConfig,purpose:"sync"|"backup",credentials:Credentials,fileLimit=()=>limitBytes(config.maxFileMiB)){
    const {url,username,backend,region}=this.endpoint(config,purpose);
    const transport:import("./sync-remote").Transport=async req=>{
      const result=await requestUrl({url:req.url,method:req.method,headers:req.headers,body:req.body,throw:false});
      return {status:result.status,headers:result.headers,arrayBuffer:result.arrayBuffer};
    };
    return new WebDavRepository(url,config.allowHttp,backend==="s3"?"":username,backend==="s3"?{password:"",passphrase:credentials.passphrase}:credentials,backend==="s3"?s3Transport(transport,username,credentials,region):transport,purpose,fileLimit);
  }
  async testConfiguration(config:SyncConfig,purpose:"sync"|"backup",password="",passphrase=""){
    return this.job(tr("Testing connection","测试连接"),async()=>{
      const old=await this.credentials(config,purpose,true);
      const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
      if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
      const remote=this.makeRemote(config,purpose,credentials);await remote.check();await remote.head();
      if(purpose==="sync"&&config.syncBackend==="selfhost"&&config.remoteHistoryKeep>0)await remote.checkGc();
    });
  }
  private checkCancelled(){if(this.disposed||this.cancelled)throw Error("Job cancelled");}
  cancel(){if(!this.busy)return;this.cancelled=true;this.message=tr("Stopping after the current operation","当前操作结束后停止");this.emit();}
  private async job<T>(message:string,run:()=>Promise<T>){
    if(this.busy)throw Error(tr("A job is already running.","已有任务正在运行。"));
    this.jobRunning=true;this.cancelled=false;this.error="";this.message=message;this.done=0;this.total=0;this.emit();
    try{const result=await run();this.message=tr("Finished","完成");return result;}
    catch(e){this.error=e instanceof Error?e.message:String(e);this.message=tr("Stopped","已停止");throw e;}
    finally{this.jobRunning=false;this.emit();}
  }
  async backup(reason="manual",force=false){const c=this.settings;return this.job(tr("Creating backup","创建备份"),()=>this.engine.backup({config:c.backupConfig||c.backupPlugins,plugins:c.backupPlugins},reason,force,this.archiveAutomatically?0:c.backupKeep));}
  async list(){return this.job(tr("Reading backup history","读取备份历史"),()=>this.engine.list());}
  async snapshotInfo(id:string){return this.job(tr("Reading backup","读取备份"),()=>this.engine.snapshotInfo(id));}
  async verify(id:string){return this.job(tr("Verifying backup","验证备份"),()=>this.engine.verify(id));}
  async restore(id:string,path?:string){return this.job(tr("Restoring backup","恢复备份"),()=>this.engine.restore(id,path));}
  async importData(data:ArrayBuffer){return this.job(tr("Importing backup","导入备份"),()=>this.engine.importData(data));}
  async exportData(id:string){return this.job(tr("Preparing backup ZIP","准备备份 ZIP"),()=>this.engine.exportData(id));}
  async prune(keep:number){return this.job(tr("Pruning old backups","清理旧备份"),()=>this.engine.prune(keep));}
  async test(purpose:"sync"|"backup"="sync"){return this.job(tr("Testing connection","测试连接"),async()=>{const remote=await this.remote(purpose);await remote.check();await remote.head();});}
  async sync(resolution?:Resolution,force=false,incremental=false){
    const config=this.settings;
    return this.job(tr("Synchronizing","同步中"),async()=>{
      const remote=await this.remote();if(this.cancelled||this.disposed)throw Error("Job cancelled");
      const scope={config:config.syncConfig,plugins:false,profiles:config.profilePlugins,profileData:config.profileData};
      const collaborative=(key:string)=>key.startsWith("vault/")&&this.isCollaborating(key.slice(6));
      const run=async(selected?:Resolution,full=false,delta=false)=>{
        for(let retry=0;;retry++){
          try{return await this.engine.sync(remote,scope,selected,full,delta,config.mergeNotes,collaborative);}
          catch(error){if(selected||!(error instanceof RemoteChanged)||retry>=2)throw error;this.checkCancelled();delta=true;full=false;}
        }
      };
      const report=await run(resolution,force,incremental);
      // Publish clean merges in the same manually invoked job rather than
      // requiring a second manual click. Do not hide other pending conflicts.
      if(report.followup&&!report.deferred.length&&!report.errors.length&&!report.conflicts.length){
        const next=await run(undefined,false,true);
        report.pushed+=next.pushed;report.pulled+=next.pulled;report.merged+=next.merged;
        report.conflicts=next.conflicts;report.deferred=next.deferred;report.errors=next.errors;report.followup=next.followup;
      }
      if(config.syncBackend==="selfhost"&&config.remoteHistoryKeep>0&&!report.conflicts.length&&!report.deferred.length&&!report.errors.length&&Date.now()-this.lastGcAttempt>=86400000){
        this.lastGcAttempt=Date.now();
        try{
          this.checkCancelled();this.message=tr("Cleaning remote history","清理远端历史");this.emit();
          await remote.garbageCollect(config.remoteHistoryKeep,()=>this.checkCancelled());
        }catch(error){if(!(error instanceof RemoteChanged))report.errors.push(tr("Remote cleanup failed: ","远端清理失败：")+String(error));}
      }
      this.report=report;return report;
    });
  }
  async garbageCollect(){
    const config=this.settings;
    if(config.syncBackend!=="selfhost"||!config.remoteHistoryKeep)throw Error(tr("Enable remote history retention for the self-hosted server first.","请先为自托管服务启用远端历史保留策略。"));
    return this.job(tr("Cleaning remote history","清理远端历史"),async()=>{
      const result=await (await this.remote()).garbageCollect(config.remoteHistoryKeep,()=>this.checkCancelled());
      this.lastGcAttempt=Date.now();return result;
    });
  }
  async resolve(change:Change,keep:"local"|"remote"){return this.sync({path:change.path,local:change.local,remote:change.remote,keep});}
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
