# Phase 1 Design Spec: Markdown-Native CRDT Collaboration & Hardened Self-Hosted Sync Core

**Date:** 2026-12-28  
**Scope:** Phase 1 of an aggressive, personal-first Obsidian overhaul (Phase 2 covers UI/UX ergonomics and embedded web Gemini).  
**Selected Approach:** Approach 1 — Markdown-native `Y.Text` CRDT collaboration (Protocol v3) + server-owned atomic room-to-vault checkpointing + decomposed `SyncEngine` and `SyncController`.

## Intent & Why

The repository currently bundles a rich-text editor, virtual workspace, multi-backend sync/backup, Lexical-XML Yjs collaboration, document viewers/export, and agent tooling. While the underlying snapshot sync engine already uses content-addressed SHA-256 verification, three-way reconciliation, safety snapshots, and CAS commits, real-world reliability broke down along two primary fault lines:

1. **Multi-layer representation corruption:** Real-time collaboration stored Lexical's internal XML node tree plus custom decorator sub-documents in Yjs, while `sync-server/collab-bridge.mjs` maintained a 1,281-line regex-based Markdown ↔ XML translator that lacked tables, nested lists, standard images, math, and callouts. Client code also relied on invasive Lexical private-field repair (`src/collaboration-sync.ts`) and dual-surface staging reconciliation (`src/obsidian-editor.tsx`).
2. **Split-brain ownership between file sync and collaboration:** `SyncController` (967 lines) combined 6 backends, backup/sync scheduling, version watching, and collaboration locking via `paused.json` / `joining` / `suspended` maps. MCP edits to live rooms wrote only to the Yjs log without committing `head.json`, relying on a human client to sync later.

The user primarily runs the **self-hosted sync server** and uses real-time character-level collaboration to work alongside **external MCP agents** (such as Gemini).

## Goals, Non-Goals, and Anti-Goals

### Goals
- **Lossless character-level collaboration on canonical Markdown:** `Y.Text("markdown")` is the single CRDT document representation shared by Obsidian (rich editor and native CodeMirror fallback) and MCP agents.
- **Zero silent note corruption or truncation:** Reject NUL bytes, oversized payloads, suspicious collapse of non-trivial notes to empty text, stale base diffs, and UTF-16 surrogate pair splits. Verify round-trip equality on every Yjs mutation.
- **Eliminate split-brain room/vault drift:** Isolate Protocol v3 rooms in `.realtime/v3/` and `collaboration/v3/`. Have the self-hosted server atomically checkpoint converged v3 rooms back into `head.json` on room empty and after a debounce interval, while refusing to overwrite diverged `head.json` commits.
- **Single-surface editing with native fallback collaboration:** Remove `@lexical/yjs`, dual-surface staging, and Lexical private-tree patching. Support live collaboration inside native CodeMirror notes (math, callouts, HTML, etc.) as well as `MDXEditor`.
- **Decompose sync core cleanly:** Extract pure planning (`src/sync-plan.ts`), clock-injectable scheduling (`src/sync-scheduler.ts`), transport isolation (`src/sync-transports.ts`, elevating self-hosted as the first-class path), and collaboration lifecycle (`src/sync-collaboration.ts`).

### Non-Goals
- Phase 2 UI/UX redesign and embedded web Gemini panel.
- Changing `SERVER_PROTOCOL` (stays `1`) or bumping release version (`0.16.27`).
- Removing legacy sync backends (WebDAV, S3, P2P, OneDrive, Google Drive) — they remain supported behind the transport registry boundary.
- Backward-compatible runtime migration of legacy v2 Lexical-XML `.realtime/*.jsonl` logs.

### Anti-Goals
- Silently overwriting diverged `head.json` bytes with stale room state.
- Reintroducing lossy regex Markdown ↔ XML translators or Lexical private-field hacks.
- Allowing a remote update during IME composition to clobber uncomposed local input.
- Splitting UTF-16 surrogate pairs during text diffs/splices.

## Constraints
- Only `src/obsidian-editor.tsx` may import `@codemirror/state` or `@codemirror/view` (`build.mjs` host-identity rule).
- Files imported (directly or transitively) by `tests/*.test.ts` must use explicit `.ts` relative import extensions.
- Zero errors and zero warnings from `npm run lint:obsidian -- --max-warnings 0`, zero `eslint-disable` comments, no regex lookbehind, and `scheduleTimeout`/`cancelTimeout` + `domInstance` compliance in `src/`.
- No new npm dependencies added to `sync-server/package.json`.
- Version `0.16.27` preserved across `package.json`, `manifest.json`, `sync-server/package.json`, and `agent-server/server.mjs`; `SERVER_PROTOCOL = 1` preserved. Only WebSocket `collab` & `probe` bump from `2` → `3` (`watch` remains `2`).

## Approaches Considered

| Approach | Summary | Trade-offs | Decision |
| --- | --- | --- | --- |
| **1. Markdown-native `Y.Text` CRDT (v3) + server checkpointing** | Replace Lexical XML Yjs rooms with `Y.Text("markdown")`, remove `@lexical/yjs` and regex translator, checkpoint atomically server-side, decompose sync core. | Protocol bump (v3 isolated in `.realtime/v3/`); no pixel-level remote cursors inside rich blocks. Removes ~2,000 lines of fragile code and fixes both corruption and split-brain root causes. | **Chosen** |
| **2. Drop Yjs for revision-based patch stream** | Single `head.json` truth with WebSocket diff push and three-way merge. | Simplest state, zero CRDT logs; loses character-level concurrent auto-merge on same-sentence edits or offline reconnects. | Rejected |
| **3. Keep Lexical XML Yjs & harden in place** | Replace regex translator with GFM AST, add server checkpointing, keep `@lexical/yjs`. | Preserves pixel cursors; leaves dual representation and private Lexical tree hacks intact across upgrades. | Rejected |

## Architecture Details

### Protocol v3 Room Schema & Isolation
- `TEXT_KEY = "markdown"` (`Y.Text`)
- `META_MAP = "compressed-meta-v1"` (`Y.Map`, key `"v"` = `3`)
- `PROJECTION_MAP = "compressed-markdown-projections-v1"` (`Y.Map<sha256, timestamp>`)
- Server logs: `<root>/<namespace>/.realtime/v3/<roomId>.jsonl`
- Client cache: `<configDir>/plugins/compressed-obsidian/collaboration/v3/<roomId>.state`
- Auth frame for `mode: "collab"` includes `version: 3` and optional `hintPath` (validated server-side via `deriveRoomCrypto` before caching `roomId → path`).
- `mode: "probe"` returns `{ type: "probe-ok", version: 3 }`. `mode: "watch"` remains `version: 2`.

### Server-Side Bridge & Checkpointing (`sync-server/collab-bridge.mjs`, `sync-server/realtime.mjs`, `sync-server/server.mjs`)
- `applyEditToYDoc` first computes `expectedAfter = applyEditToMarkdown(before, editOp)`, then applies minimal `Y.Text` operations (`text-splice`, `text-append`, or line-aligned hunk `text-diff`), verifies `yText.toString() === expectedAfter`, and records projection hash.
- Per-note async queue (`noteQueues`) serializes `editNote` and `checkpointRoom`.
- `checkpointRoom` commits converged v3 room text back to `head.json` preserving `entry.id` and `entry.room`, only when `knowsPublishedProjection(projections, headHash)` holds. Diverged `head.json` is never overwritten.
- `editNote` on a diverged dormant room edits `headMarkdown` directly and rotates `entry.room` in the same CAS commit to cleanly isolate the stale room.
- Lifecycle hooks `onRoomHint`, `onRoomActivity` (debounced `checkpointDebounceMs = 2500`), and `onRoomEmpty` (immediate checkpoint) wire `realtime.mjs` to `collab-bridge.mjs` in `server.mjs`.

### Client Single-Surface Editor Bridge (`src/collaboration-session.ts`, `src/collaboration-markdown-bridge.ts`, `src/obsidian-editor.tsx`, `src/rich-editor.tsx`)
- Deletes `src/collaboration-binding.ts`, `src/collaboration-sync.ts`, `src/collaboration-decorators.ts`, `src/collaboration-fields.ts`, `src/collaboration-nested.tsx`, and their obsolete tests.
- Inlines pure decorator data-field helpers needed by `makeDraftBridge` into `src/collaboration-draft.ts`.
- `CollaborationSession` manages `Y.Text("markdown")`, `Y.UndoManager` scoped to `LOCAL_EDIT`, awareness, encryption/replay/compaction, and `onTextChange`. Supports 0-byte empty notes cleanly.
- `MarkdownCollaborationBridge` (pure TypeScript, zero Obsidian/CodeMirror imports) mediates `CollaborationSession` and `MarkdownEditorPort`:
  - Uses `preserveFormatting` on initial rich mount so formatting drift never produces spurious CRDT writes.
  - Merges offline/connecting local edits on adoption (`mergeDraft`); aborts safely on overlaps without data loss.
  - Defers rich patching during IME/toolbar interaction (`pendingRichSync`) while immediately updating backing buffer and preserving both sides once idle.
  - Supports native CodeMirror collaboration and triggers `onNeedNativeFallback` when remote edits introduce unsupported rich syntax (`nativeReason`) without dropping the room.
  - Guards automated writes with `validateNoteText` and `detectSuspiciousCollapse`.

### Sync Engine & Controller Decomposition
- `src/sync-plan.ts`: Pure planning phase extracted from `SyncEngine.sync()` (reconciliation, room-generation check, transitive protection closure, legacy identity alignment, move/conflict grouping, metadata ordering).
- `src/sync-engine.ts`: Delegates planning to `planSyncActions`, extracts cohesive private helpers (`validateActionsMetadata`, `autoMergeNotes`, `publishPushes`, `applyPulls`), and validates merged note text with `validateNoteText`.
- `src/sync-scheduler.ts`: Clock-injectable `SyncScheduler` owning deadlines, backoff, grace window, visibility wakeups, and `TrafficSchedule`.
- `src/sync-transports.ts`: `SyncTransportRegistry` with self-hosted endpoints elevated as first-class and WebDAV/S3/P2P/OneDrive/GDrive quarantined behind `makeRemote`/`remote`.
- `src/sync-collaboration.ts`: `SyncCollaborationManager` owning session lifecycle, v3 cache paths, `paused.json`, `hintPath`, probe v3, renames, and protected recovery.
- `src/sync-controller.ts`: Thin facade preserving all existing public methods and host-test getters (`paused`, `suspended`, `autoJoinFailures`).
