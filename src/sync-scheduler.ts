import {cancelTimeout,scheduleTimeout} from "./runtime-timers.ts";
import {TrafficSchedule} from "./sync-traffic.ts";

export interface SyncScheduleConfig {
  url:string;
  backupUrl:string;
  autoSync:boolean;
  liveSync:boolean;
  syncMinutes:number;
  pollSeconds:number;
  autoBackup:boolean;
  archiveScheduled:boolean;
  backupMinutes:number;
  profilePlugins:string[];
}

export interface SyncSchedulerDeps {
  now?:()=>number;
  schedule?:(fn:()=>void,ms:number)=>ReturnType<typeof scheduleTimeout>;
  cancel?:(handle:ReturnType<typeof scheduleTimeout>|undefined)=>void;
  isHidden:()=>boolean;
  isWatching:()=>boolean;
  isAppliedVersion:(etag:string)=>boolean;
  startupGraceMs?:number;
  debounceMs?:number;
}

export class SyncScheduler {
  readonly traffic=new TrafficSchedule();
  readonly debounceMs:number;
  private readonly nowFn:()=>number;
  private readonly scheduleFn:(fn:()=>void,ms:number)=>ReturnType<typeof scheduleTimeout>;
  private readonly cancelFn:(handle:ReturnType<typeof scheduleTimeout>|undefined)=>void;
  private readonly startupGraceMs:number;
  private started=false;
  private disposed=false;
  private timer?:ReturnType<typeof scheduleTimeout>;

  graceUntil=Infinity;
  nextBackup=Infinity;
  nextArchive=Infinity;
  nextSync=Infinity;
  nextPoll=Infinity;
  nextProfile=Infinity;
  nextChange=Infinity;
  nextRetry=Infinity;
  retryDelay=5000;

  constructor(
    private readonly getConfig:()=>SyncScheduleConfig,
    private readonly onTick:()=>void,
    private readonly deps:SyncSchedulerDeps,
  ){
    this.nowFn=deps.now??(()=>Date.now());
    this.scheduleFn=deps.schedule??scheduleTimeout;
    this.cancelFn=deps.cancel??cancelTimeout;
    this.startupGraceMs=deps.startupGraceMs??20000;
    this.debounceMs=deps.debounceMs??1800;
  }

  private archiveAutomatically(config=this.getConfig()){
    return config.autoBackup&&config.archiveScheduled&&!!config.backupUrl;
  }

  private liveSync(config=this.getConfig()){
    return config.autoSync&&config.liveSync&&!!config.url;
  }

  start():void{
    if(this.disposed)return;
    this.started=true;
    this.graceUntil=this.nowFn()+this.startupGraceMs;
    this.reschedule(true);
  }

  pollInterval():number{
    return this.traffic.pollMs(this.getConfig().pollSeconds,this.deps.isHidden(),this.deps.isWatching());
  }

  queueChange():void{
    if(!this.liveSync()||!this.started||this.disposed)return;
    this.nextChange=Math.max(
      this.graceUntil,
      this.traffic.localDue(this.nowFn()),
      this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0,
    );
    this.reschedule();
  }

  onVersionNotified(etag?:string):boolean{
    if(etag&&this.deps.isAppliedVersion(etag))return false;
    this.traffic.activity();
    this.nextPoll=Math.min(
      this.nextPoll,
      Math.max(this.graceUntil,this.nowFn(),this.retryDelay>5000?this.nextRetry:0),
    );
    this.reschedule();
    return true;
  }

  onVisibilityVisible():void{
    if(!this.liveSync())return;
    this.traffic.activity();
    this.nextPoll=Math.max(
      this.graceUntil,
      this.nowFn(),
      this.retryDelay>5000&&Number.isFinite(this.nextRetry)?this.nextRetry:0,
    );
    this.reschedule();
  }

  onWatchDisconnected():void{
    this.traffic.activity();
    this.nextPoll=Math.min(this.nextPoll,this.nowFn()+this.pollInterval());
    this.reschedule();
  }

  recordSuccess():void{
    this.retryDelay=5000;
  }

  recordFailure(retryAt=0):void{
    const now=this.nowFn();
    const config=this.getConfig();
    this.nextChange=Infinity;
    this.traffic.consumeChange();
    if(config.autoSync)this.nextSync=Math.max(this.nextSync,retryAt);
    if(this.liveSync(config)){
      this.nextPoll=Infinity;
      this.nextRetry=Math.max(now+this.retryDelay,retryAt);
      this.retryDelay=Math.min(this.retryDelay*2,120000);
    }
  }

  pauseAutomaticSync():void{
    this.nextSync=Infinity;
    this.nextPoll=Infinity;
    this.nextProfile=Infinity;
    this.nextChange=Infinity;
    this.nextRetry=Infinity;
    this.retryDelay=5000;
    this.traffic.consumeChange();
    this.reschedule();
  }

  scheduleBusyRetry():void{
    this.cancelFn(this.timer);
    if(this.disposed||!this.started)return;
    this.timer=this.scheduleFn(()=>{this.timer=undefined;this.onTick();},5000);
  }

  reschedule(reset:boolean|{sync?:boolean;backup?:boolean}=false):void{
    this.cancelFn(this.timer);
    this.timer=undefined;
    if(!this.started||this.disposed)return;
    const now=this.nowFn();
    const config=this.getConfig();
    const resetSync=reset===true||(typeof reset==="object"&&!!reset.sync);
    const resetBackup=reset===true||(typeof reset==="object"&&!!reset.backup);
    if(resetBackup){
      this.nextBackup=config.autoBackup?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextArchive=this.archiveAutomatically(config)?this.nextBackup:Infinity;
    }
    if(resetSync){
      this.nextSync=config.autoSync&&config.url?Math.max(this.graceUntil,now+1000):Infinity;
      this.nextPoll=this.liveSync(config)?this.nextSync:Infinity;
      this.nextProfile=this.liveSync(config)&&config.profilePlugins.length?this.nextSync:Infinity;
      this.nextChange=Infinity;
      this.nextRetry=Infinity;
      this.retryDelay=5000;
      this.traffic.reset();
    }
    const next=Math.min(
      this.nextBackup,
      this.nextArchive,
      this.nextSync,
      this.nextPoll,
      this.nextProfile,
      this.nextChange,
      this.nextRetry,
    );
    if(Number.isFinite(next)){
      this.timer=this.scheduleFn(()=>{this.timer=undefined;this.onTick();},Math.min(2147483647,Math.max(500,next-now)));
    }
  }

  dispose():void{
    this.disposed=true;
    this.cancelFn(this.timer);
    this.timer=undefined;
  }
}
