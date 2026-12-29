import {test} from "node:test";
import assert from "node:assert/strict";
import {SyncScheduler} from "../src/sync-scheduler.ts";

function fakeClock(start=100000){
  let now=start;
  let nextId=1;
  const timers=new Map<number,{at:number;fn:()=>void}>();
  return {
    now:()=>now,
    setTimer:(fn:()=>void,ms:number)=>{
      const id=nextId++;
      timers.set(id,{at:now+ms,fn});
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer:(id:unknown)=>{
      if(typeof id==="number")timers.delete(id);
    },
    scheduledDelays:()=>[...timers.values()].map(t=>t.at-now),
    fireNext:()=>{
      const sorted=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at);
      const first=sorted[0];
      if(!first)return false;
      timers.delete(first[0]);
      now=first[1].at;
      first[1].fn();
      return true;
    },
    advance:(ms:number)=>{now+=ms;},
  };
}

const baseConfig={
  url:"https://example.com/vault/main/",
  backupUrl:"https://example.com/vault/backup/",
  autoSync:true,
  liveSync:true,
  syncMinutes:5,
  pollSeconds:10,
  autoBackup:true,
  archiveScheduled:true,
  backupMinutes:30,
  profilePlugins:[] as string[],
};

test("startup grace holds due deadlines until graceUntil",()=>{
  const clock=fakeClock(1000);
  let ticks=0;
  const scheduler=new SyncScheduler(()=>baseConfig,()=>{ticks++;},{
    now:clock.now,
    schedule:clock.setTimer,
    cancel:clock.clearTimer,
    isHidden:()=>false,
    isWatching:()=>false,
    isAppliedVersion:()=>false,
    startupGraceMs:20000,
  });
  scheduler.start();
  assert.equal(scheduler.graceUntil,21000);
  assert.equal(scheduler.nextSync,21000);
  assert.equal(scheduler.nextBackup,21000);
  assert.deepEqual(clock.scheduledDelays(),[20000]);
  scheduler.queueChange();
  assert.equal(scheduler.nextChange,21000);
  assert.equal(ticks,0);
  scheduler.dispose();
});

test("queueChange debounces local edits and respects active exponential backoff",()=>{
  const clock=fakeClock(50000);
  const scheduler=new SyncScheduler(()=>baseConfig,()=>{},{
    now:clock.now,
    schedule:clock.setTimer,
    cancel:clock.clearTimer,
    isHidden:()=>false,
    isWatching:()=>false,
    isAppliedVersion:()=>false,
    startupGraceMs:0,
  });
  scheduler.start();
  scheduler.queueChange();
  assert.equal(scheduler.nextChange,51800);
  clock.advance(1000);
  scheduler.queueChange();
  assert.equal(scheduler.nextChange,52800);

  scheduler.recordFailure();
  assert.equal(scheduler.retryDelay,10000);
  assert.equal(scheduler.nextRetry,56000);
  scheduler.queueChange();
  assert.equal(scheduler.nextChange,56000);
  scheduler.dispose();
});

test("recordFailure doubles retryDelay up to 120s and respects retryAt; recordSuccess resets it",()=>{
  const clock=fakeClock(0);
  const scheduler=new SyncScheduler(()=>baseConfig,()=>{},{
    now:clock.now,
    schedule:clock.setTimer,
    cancel:clock.clearTimer,
    isHidden:()=>false,
    isWatching:()=>false,
    isAppliedVersion:()=>false,
    startupGraceMs:0,
  });
  scheduler.start();
  scheduler.recordFailure();
  assert.equal(scheduler.retryDelay,10000);
  scheduler.recordFailure();
  assert.equal(scheduler.retryDelay,20000);
  scheduler.recordFailure();
  scheduler.recordFailure();
  scheduler.recordFailure();
  assert.equal(scheduler.retryDelay,120000);
  scheduler.recordFailure(500000);
  assert.equal(scheduler.nextRetry,500000);
  assert.equal(scheduler.retryDelay,120000);
  scheduler.recordSuccess();
  assert.equal(scheduler.retryDelay,5000);
  scheduler.dispose();
});

test("onVersionNotified and onVisibilityVisible pull nextPoll forward without bypassing grace or backoff",()=>{
  const clock=fakeClock(1000);
  const scheduler=new SyncScheduler(()=>baseConfig,()=>{},{
    now:clock.now,
    schedule:clock.setTimer,
    cancel:clock.clearTimer,
    isHidden:()=>false,
    isWatching:()=>true,
    isAppliedVersion:v=>v==="same",
    startupGraceMs:20000,
  });
  scheduler.start();
  scheduler.nextPoll=999999;
  assert.equal(scheduler.onVersionNotified("same"),false);
  assert.equal(scheduler.nextPoll,999999);
  assert.equal(scheduler.onVersionNotified("new"),true);
  assert.equal(scheduler.nextPoll,21000);

  clock.advance(30000);
  scheduler.recordFailure(); // retryDelay=10000, nextRetry=36000
  scheduler.nextPoll=999999;
  scheduler.onVisibilityVisible();
  assert.equal(scheduler.nextPoll,36000);
  scheduler.dispose();
});

test("reconfigure resets sync and backup deadlines independently",()=>{
  const clock=fakeClock(10000);
  const scheduler=new SyncScheduler(()=>baseConfig,()=>{},{
    now:clock.now,
    schedule:clock.setTimer,
    cancel:clock.clearTimer,
    isHidden:()=>false,
    isWatching:()=>false,
    isAppliedVersion:()=>false,
    startupGraceMs:0,
  });
  scheduler.start();
  scheduler.nextSync=90000;
  scheduler.nextBackup=80000;
  scheduler.reschedule({sync:true,backup:false});
  assert.equal(scheduler.nextSync,11000);
  assert.equal(scheduler.nextBackup,80000);
  scheduler.reschedule({sync:false,backup:true});
  assert.equal(scheduler.nextBackup,11000);
  scheduler.dispose();
});
