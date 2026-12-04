import {test} from "node:test";
import assert from "node:assert/strict";
import {conflictCount,conflictReasonText,needsResolution,syncResultText} from "../src/sync-report.ts";
import type {SyncReport} from "../src/sync-engine.ts";
const zh=(_en:string,zh:string)=>zh;
const report=(patch:Partial<SyncReport>={}):SyncReport=>({pushed:0,pulled:0,conflicts:[],deferred:[],errors:[],merged:0,followup:false,...patch});
test("pending synchronization is not a conflict or a completed sync",()=>{
  const r=report({deferred:["vault/note.md"]});
  assert.equal(needsResolution(r),false);assert.equal(conflictCount(r),0);
  assert.equal(syncResultText(r,zh),"等待同步 · 上传 0 · 接收 0 · 待同步 1");
  assert.match(syncResultText(report({followup:true}),zh),/^等待同步/);
  assert.match(syncResultText(report({joining:true}),zh),/^等待同步/);
  assert.match(syncResultText(report(),zh),/^同步完成/);
});
test("grouped path conflicts count once and errors stay separate",()=>{
  const r=report({deferred:["vault/index.json"],conflicts:[{path:"vault/a.md",action:"conflict",group:"vault/a.md"},{path:"vault/b.md",action:"conflict",group:"vault/a.md"},{path:"vault/c.md",action:"conflict"}],errors:["network"]});
  assert.equal(conflictCount(r),2);assert.equal(needsResolution(r),true);
  assert.equal(syncResultText(r,zh),"同步未完成 · 上传 0 · 接收 0 · 待同步 1 · 冲突 2 · 错误 1");
  assert.equal(conflictReasonText({...r.conflicts[0]!,reason:"Divergent rename"},zh),"两端重命名不同");
});
