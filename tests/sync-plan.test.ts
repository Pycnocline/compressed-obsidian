import {test} from "node:test";
import assert from "node:assert/strict";
import {INDEX_KEY,type Change,type Entry} from "../src/sync-model.ts";
import {
  applyStructuralPostponements,
  computeProtectedPaths,
  finalizeActionPlan,
  planSyncActions,
  type SyncReport,
} from "../src/sync-plan.ts";

const hash = (tag: string) => tag.padEnd(64, "a").slice(0, 64);
const entry = (path: string, id: string | undefined, tag: string, extra: Partial<Entry> = {}): Entry => ({
  path,
  hash: hash(tag),
  size: 10,
  ...(id ? {id} : {}),
  ...extra,
});
const emptyReport = (): SyncReport => ({
  pushed: 0,
  pulled: 0,
  conflicts: [],
  deferred: [],
  errors: [],
  merged: 0,
  followup: false,
});

test("computeProtectedPaths transitively protects both paths of a renamed note", () => {
  const oldEntry = entry("vault/Old.md", "id-1", "1");
  const newEntry = entry("vault/New.md", "id-1", "1");
  const actions: Change[] = [
    {path: "vault/Old.md", base: oldEntry, remote: oldEntry, action: "pull"},
    {path: "vault/New.md", local: newEntry, action: "push"},
  ];
  const protectedPaths = computeProtectedPaths(
    actions,
    [newEntry],
    [oldEntry],
    [oldEntry],
    path => path === "vault/Old.md",
  );
  assert.equal(protectedPaths.get("vault/Old.md"), "vault/Old.md");
  assert.equal(protectedPaths.get("vault/New.md"), "vault/Old.md");
});

test("computeProtectedPaths allows initial push exception for unseen local note only", () => {
  const fresh = entry("vault/Fresh.md", "id-fresh", "f");
  const existing = entry("vault/Existing.md", "id-exist", "e");
  const actions: Change[] = [
    {path: "vault/Fresh.md", local: fresh, action: "push"},
    {path: "vault/Existing.md", base: existing, local: entry("vault/Existing.md", "id-exist", "e2"), remote: existing, action: "push"},
  ];
  const protectedPaths = computeProtectedPaths(
    actions,
    [fresh, entry("vault/Existing.md", "id-exist", "e2")],
    [existing],
    [existing],
    () => true,
  );
  assert.equal(protectedPaths.has("vault/Fresh.md"), false);
  assert.equal(protectedPaths.get("vault/Existing.md"), "vault/Existing.md");
});

test("planSyncActions flags room generation change as conflict and propagates remote room", async () => {
  const baseA = entry("vault/A.md", "id-a", "1", {room: "room-old"});
  const localA = entry("vault/A.md", "id-a", "2");
  const remoteA = entry("vault/A.md", "id-a", "1", {room: "room-new"});
  const report = emptyReport();
  const plan = await planSyncActions({
    local: [localA],
    remote: [remoteA],
    baseline: [baseA],
    include: () => true,
    paused: () => false,
    interrupted: () => false,
    report,
  });
  const a = plan.byPath.get("vault/A.md");
  assert.ok(a);
  assert.equal(a.action, "conflict");
  assert.equal(a.reason, "Collaboration room changed");
  assert.equal(a.local?.room, "room-new");
});

test("applyStructuralPostponements defers INDEX_KEY when a vault structural conflict exists", async () => {
  const baseNote = entry("vault/Note.md", "id-n", "1");
  const localNote = entry("vault/Note.md", "id-n", "2");
  const remoteIdx = entry(INDEX_KEY, undefined, "i2");
  const baseIdx = entry(INDEX_KEY, undefined, "i1");
  const report = emptyReport();
  const plan = await planSyncActions({
    local: [localNote, baseIdx],
    remote: [remoteIdx],
    baseline: [baseNote, baseIdx],
    include: () => true,
    paused: () => false,
    interrupted: () => false,
    report,
  });
  applyStructuralPostponements(plan.actions, plan.byPath, report, undefined);
  assert.equal(plan.byPath.get(INDEX_KEY)?.action, "equal");
  assert.equal(plan.byPath.get(INDEX_KEY)?.reason, "postponed-for-rename");
  assert.ok(report.deferredDetails?.some(d => d.path === INDEX_KEY && d.reason === "index"));
});

test("finalizeActionPlan defers local pushes when a remote move is present and sets followup", async () => {
  const oldA = entry("vault/OldA.md", "id-a", "1");
  const newA = entry("vault/NewA.md", "id-a", "1");
  const baseB = entry("vault/B.md", "id-b", "2");
  const localB = entry("vault/B.md", "id-b", "3");
  const report = emptyReport();
  const plan = await planSyncActions({
    local: [oldA, localB],
    remote: [newA, baseB],
    baseline: [oldA, baseB],
    include: () => true,
    paused: () => false,
    interrupted: () => false,
    report,
  });
  const finalized = finalizeActionPlan(plan.actions, plan.moves, [oldA, localB], [newA, baseB], report);
  assert.equal(finalized.hasRemoteMove, true);
  assert.equal(finalized.pushes.length, 0);
  assert.equal(report.followup, true);
  assert.equal(plan.byPath.get("vault/B.md")?.reason, "postponed-for-rename");
});
