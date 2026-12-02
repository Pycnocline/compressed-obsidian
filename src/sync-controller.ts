import {Component,TFile,TFolder,Notice,requestUrl,type Plugin,type App} from "obsidian";
import {SyncEngine,type SyncReport,type Resolution} from "./sync-engine";
import {ObsidianSyncSource} from "./sync-source";
import {SnapshotRepository} from "./sync-storage";
import {WebDavRepository,type Credentials} from "./sync-remote";
import {normalizeRemoteUrl,sha256,textBytes,type SyncConfig,type Change} from "./sync-model";
import type {WorkspaceStore} from "./workspace-store";
import {tr} from "./settings";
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
  private nextSync=Infinity;
  private session=new Map<string,Credentials>();
  private remoteCache?:{key:string;password:string;passphrase:string;repo:WebDavRepository};
  private listeners=new Set<()=>void>();
  message="";
  done=0;total=0;
  report?:SyncReport;
  error="";
  constructor(private plugin:Plugin,private app:App,initial:SyncConfig,workspace:()=>WorkspaceStore|undefined){
    super();this.config={...initial};
    const check=()=>{if(this.disposed||this.cancelled)throw Error("Job cancelled");};
    this.source=new ObsidianSyncSource(app,workspace,check);
    // No file reads, hashing, directory creation, network or checkpoint load
    // in construction or onload. The feature is opt-in and lazy.
    this.engine=new SyncEngine(this.source,new SnapshotRepository(app.vault.adapter,app.vault.configDir+"/plugins/compressed-obsidian/sync-store"),(message,done=0,total=0)=>{this.message=message;this.done=done;this.total=total;this.emit();},check);
  }
  get settings(){return {...this.config};}
  get busy(){return this.jobRunning||this.engine.busy;}
  subscribe(listener:()=>void){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
  private emit(){for(const fn of this.listeners)fn();}
  onload(){
    const vault=this.app.vault;
    const mark=(f:unknown)=>{if(this.ready&&f instanceof TFile)this.engine.mark("vault/"+f.path);};
    this.registerEvent(vault.on("create",mark));this.registerEvent(vault.on("modify",mark));
    this.registerEvent(vault.on("delete",f=>{mark(f);}));
    this.registerEvent(vault.on("rename",(f,old)=>{if(!this.ready)return;if(f instanceof TFile)this.engine.rename("vault/"+old,"vault/"+f.path);else if(f instanceof TFolder)this.engine.invalidate();}));
    this.app.workspace.onLayoutReady(()=>{if(this.disposed)return;this.ready=true;this.graceUntil=Date.now()+STARTUP_GRACE;this.reschedule(true);});
  }
  onunload(){this.disposed=true;this.cancelled=true;if(this.timer!==undefined)clearTimeout(this.timer);this.listeners.clear();this.remoteCache=undefined;this.session.clear();}
  configure(config:SyncConfig){
    const changed=JSON.stringify(config)!==JSON.stringify(this.config);
    if(!changed)return;
    const old=this.config;this.config={...config};
    if(old.url!==config.url||old.username!==config.username||old.allowHttp!==config.allowHttp){this.remoteCache=undefined;this.report=undefined;}
    this.reschedule(true);this.emit();
  }
  private reschedule(reset=false){
    if(this.timer!==undefined)clearTimeout(this.timer);this.timer=undefined;
    if(!this.ready||this.disposed)return;
    const now=Date.now();
    if(reset){
      this.nextBackup=this.config.autoBackup?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextSync=this.config.autoSync&&this.config.url?Math.max(this.graceUntil,now+1000):Infinity;
    }
    const next=Math.min(this.nextBackup,this.nextSync);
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
          try{await this.backup("scheduled");}catch(e){console.warn("Compressed backup:",String(e));}
        }
      }
      now=Date.now();
      if(!this.disposed&&this.config.autoSync&&this.config.url&&now>=this.nextSync){
        const interval=this.config.syncMinutes*60000;
        const known=state.baselines.some(b=>b.url===normalizeRemoteUrl(this.config.url,this.config.allowHttp));
        this.nextSync=known&&state.lastSync?Math.max(now,state.lastSync+interval):now;
        if(now>=this.nextSync){
          this.nextSync=now+interval;
          try{await this.sync();}catch(e){console.warn("Compressed sync:",String(e));}
        }
      }
    }catch(e){
      this.error=e instanceof Error?e.message:String(e);this.emit();
      // Corrupt metadata must never trigger a tight retry loop.
      const now=Date.now();
      if(this.config.autoBackup)this.nextBackup=now+this.config.backupMinutes*60000;
      if(this.config.autoSync)this.nextSync=now+this.config.syncMinutes*60000;
    }finally{this.scheduling=false;this.reschedule();}
  }
  private async identity(config=this.config){
    const url=normalizeRemoteUrl(config.url,config.allowHttp);
    return (await sha256(textBytes(this.app.vault.getName()+"\n"+url+"\n"+config.username))).slice(0,32);
  }
  async hasCredentials(){if(!this.config.url)return false;try{return !!(await this.credentials(this.config)).passphrase;}catch{return false;}}
  async setCredentials(password:string,passphrase:string){
    const id=await this.identity(),old=this.session.get(id)??await this.credentials(this.config,true);
    const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
    if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
    this.session.set(id,credentials);
    const storage=this.app.secretStorage;
    if(storage?.setSecret){storage.setSecret("compressed-sync-"+id+"-password",credentials.password);storage.setSecret("compressed-sync-"+id+"-phrase",credentials.passphrase);}
    this.remoteCache=undefined;this.emit();
    return !!storage?.setSecret;
  }
  private async credentials(config:SyncConfig,optional=false):Promise<Credentials>{
    const id=await this.identity(config);
    const session=this.session.get(id);if(session)return session;
    const store=this.app.secretStorage,passphrase=store?.getSecret("compressed-sync-"+id+"-phrase")??"",password=store?.getSecret("compressed-sync-"+id+"-password")??"";
    if(!optional&&!passphrase)throw Error(tr("Set the encryption passphrase in Sync and backup.","请先在同步与备份中设置加密口令。"));
    return {password,passphrase};
  }
  private async remote(){
    const config=this.settings,credentials=await this.credentials(config),key=normalizeRemoteUrl(config.url,config.allowHttp)+"\n"+config.username;
    const c=this.remoteCache;if(c&&c.key===key&&c.password===credentials.password&&c.passphrase===credentials.passphrase)return c.repo;
    const repo=new WebDavRepository(config.url,config.allowHttp,config.username,credentials,async req=>{
      const result=await requestUrl({url:req.url,method:req.method,headers:req.headers,body:req.body,throw:false});
      return {status:result.status,headers:result.headers,arrayBuffer:result.arrayBuffer};
    });
    this.remoteCache={key,password:credentials.password,passphrase:credentials.passphrase,repo};return repo;
  }
  cancel(){if(!this.busy)return;this.cancelled=true;this.message=tr("Stopping after the current operation","当前操作结束后停止");this.emit();}
  private async job<T>(message:string,run:()=>Promise<T>){
    if(this.busy)throw Error(tr("A job is already running.","已有任务正在运行。"));
    this.jobRunning=true;this.cancelled=false;this.error="";this.message=message;this.done=0;this.total=0;this.emit();
    try{const result=await run();this.message=tr("Finished","完成");return result;}
    catch(e){this.error=e instanceof Error?e.message:String(e);this.message=tr("Stopped","已停止");throw e;}
    finally{this.jobRunning=false;this.emit();}
  }
  async backup(reason="manual",force=false){const c=this.settings;return this.job(tr("Creating backup","创建备份"),()=>this.engine.backup({config:c.backupConfig||c.backupPlugins,plugins:c.backupPlugins},reason,force));}
  async list(){return this.job(tr("Reading backup history","读取备份历史"),()=>this.engine.list());}
  async snapshotInfo(id:string){return this.job(tr("Reading backup","读取备份"),()=>this.engine.snapshotInfo(id));}
  async verify(id:string){return this.job(tr("Verifying backup","验证备份"),()=>this.engine.verify(id));}
  async restore(id:string,path?:string){return this.job(tr("Restoring backup","恢复备份"),()=>this.engine.restore(id,path));}
  async importData(data:ArrayBuffer){return this.job(tr("Importing backup","导入备份"),()=>this.engine.importData(data));}
  async exportData(id:string){return this.job(tr("Preparing backup ZIP","准备备份 ZIP"),()=>this.engine.exportData(id));}
  async prune(keep:number){return this.job(tr("Pruning old backups","清理旧备份"),()=>this.engine.prune(keep));}
  async test(){return this.job(tr("Testing WebDAV","测试 WebDAV"),async()=>{const remote=await this.remote();await remote.check();await remote.head();});}
  async sync(resolution?:Resolution,force=false){
    const config=this.settings;
    return this.job(tr("Synchronizing","同步中"),async()=>{
      const remote=await this.remote();if(this.cancelled||this.disposed)throw Error("Job cancelled");
      const report=await this.engine.sync(remote,{config:config.syncConfig,plugins:false},resolution,force);this.report=report;return report;
    });
  }
  async resolve(change:Change,keep:"local"|"remote"){return this.sync({path:change.path,local:change.local,remote:change.remote,keep});}
  async remoteHistory(){return this.job(tr("Reading remote versions","读取远端版本"),async()=>this.engine.remoteHistory(await this.remote()));}
  async saveRemoteSnapshot(id:string){return this.job(tr("Saving remote version as backup","保存远端版本为备份"),async()=>this.engine.saveRemoteSnapshot(await this.remote(),id));}
}
