import type {SyncReport} from "./sync-engine.ts";

/** A deferred collaborative projection cannot be resolved by repeated file
 * synchronization while the room owns the note. Room exit schedules a sync. */
export function hasRetryableDeferred(report:SyncReport|undefined):boolean{
  if(!report)return false;
  const collabPaths=new Set((report.deferredDetails??[]).filter(d=>d.reason==="collaboration"||d.reason==="related-collaboration").map(d=>d.path));
  return report.deferred.some(path=>{
    const d=report.deferredDetails?.find(item=>item.path===path);
    if(!d)return true;
    return !(d.reason==="collaboration"||d.reason==="related-collaboration"||((d.reason==="index"||d.reason==="rename")&&!!d.related&&collabPaths.has(d.related)));
  });
}
export class TrafficSchedule{
  private idle=0;
  private firstChange?:number;
  reset(){this.idle=0;this.firstChange=undefined;}
  activity(){this.idle=0;}
  unchanged(){this.idle=Math.min(5,this.idle+1);}
  /** Fast when active; back off idle conditional HEAD requests. */
  pollMs(baseSeconds:number,background:boolean,watching=false){
    const base=baseSeconds*1000;
    if(watching)return Math.max(base,60000);
    const max=Math.max(base,background?60000:15000);
    return Math.min(max,base*2**this.idle*(background?2:1));
  }
  /** Trailing debounce with a finite deadline for continuous edits. */
  localDue(now:number,quiet=1800,maxWait=8000){
    this.activity();this.firstChange??=now;
    return Math.min(now+quiet,this.firstChange+maxWait);
  }
  consumeChange(){this.firstChange=undefined;}
}
