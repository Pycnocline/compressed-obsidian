# Phase 1: Markdown-Native CRDT Collaboration & Hardened Sync Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate note corruption and sync-state deadlocks on self-hosted vaults by replacing Lexical-XML Yjs rooms with lossless Markdown `Y.Text` CRDT (Protocol v3) + atomic server checkpointing and decomposing `SyncEngine`/`SyncController`.

**Architecture:** Both Obsidian (single-surface rich editor or native CodeMirror fallback) and MCP agents edit the same canonical `Y.Text("markdown")` inside isolated `.realtime/v3/` rooms. The self-hosted server atomically checkpoints converged rooms back to `head.json` under per-note serialization. Client sync planning, scheduling, transports, and collaboration lifecycle are split into focused, unit-tested modules.

**Tech Stack:** TypeScript 5.9, Node.js 22 (`--experimental-transform-types --test`), Yjs 13.6, y-protocols, Lexical 0.53 / MDXEditor 4.5, ws 8, esbuild, ESLint 9 + `eslint-plugin-obsidianmd`.

**Spec:** `docs/superpowers/specs/2026-12-28-markdown-crdt-sync-reliability-design.md`

## Global Constraints
- Only `src/obsidian-editor.tsx` may import `@codemirror/state` or `@codemirror/view` (`build.mjs` host-identity rule).
- Any `src/*.ts` file imported directly or transitively by `tests/*.test.ts` must use explicit `.ts` extensions on relative imports.
- `npm run lint:obsidian -- --max-warnings 0` must exit 0 with zero errors, zero warnings, zero `eslint-disable` comments, no regex lookbehind, `scheduleTimeout`/`cancelTimeout` in `src/`, and `domInstance` for DOM `instanceof` checks.
- Do not add external dependencies to `sync-server/package.json`.
- Keep version `0.16.27` across `package.json`, `manifest.json`, `sync-server/package.json`, and `agent-server/server.mjs`; keep `SERVER_PROTOCOL = 1`. Bump only WebSocket `collab` & `probe` to `3` (`watch` stays `2`).
- Preserve all public exports on `src/collaboration-session.ts` and public methods/getters (`paused`, `suspended`, `autoJoinFailures`) on `SyncController`.

## Review Focus
1. **UTF-16 surrogate pairs (emoji / CJK Extension B) at diff boundaries** — `computeTextSplice` and `applyTextDiffToYText` must never split a high/low surrogate pair (`tests/note-integrity.test.ts`).
2. **NUL bytes, oversized notes, and suspicious empty collapse** — remote/automated writes must reject `\0`, >32 MiB text, and silent collapse of >64-char notes to empty (`tests/note-integrity.test.ts`, `tests/collaboration-markdown-bridge.test.ts`).
3. **Complex Markdown lossless MCP edits** — tables, nested bullet/numbered/task lists, standard images, wikilinks, math, callouts, code blocks, and frontmatter must survive `replace_text`, `append_note`, and `update_note` byte-intact outside edited spans (`tests/sync-mcp.test.ts`).
4. **Diverged `head.json` vs room checkpoint safety** — server checkpointing must refuse to overwrite an unrecognized external `head.json` commit, and dormant-room MCP edits on diverged rooms must rotate `entry.room` (`tests/sync-mcp.test.ts`).
5. **IME composition + concurrent remote edit** — remote updates arriving while `canMirrorRich()` is false must update backing state immediately, queue `pendingRichSync`, preserve both edits after composition ends, and refresh `formatPreserver` (`tests/collaboration-markdown-bridge.test.ts`).

---

### Task 1: Environment Setup & Baseline Verification
- [x] Run `npm ci`, baseline `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0`.
- [x] Write and commit design spec and plan docs.

### Task 2: Note Integrity & Anti-Corruption Guards (`src/note-integrity.ts`)
- [ ] Write failing tests in `tests/note-integrity.test.ts`.
- [ ] Verify RED failure.
- [ ] Implement `MAX_NOTE_BYTES`, `normalizeLineEndings`, `validateNoteText`, `detectSuspiciousCollapse`, `computeTextSplice`, `applyTextDiffToYText`, `verifyRoundTrip` in `src/note-integrity.ts`.
- [ ] Verify GREEN and commit.

### Task 3: Server Realtime Protocol v3 & Room Lifecycle Hooks (`sync-server/realtime.mjs`)
- [ ] Write failing protocol v3 & lifecycle hook tests.
- [ ] Verify RED failure.
- [ ] Implement `COLLAB_PROTOCOL_VERSION = 3`, `.realtime/v3/` isolation, `probe-ok` v3, `collab` v3, `hintPath` notification, `onRoomEmpty`, and `onRoomHint` in `sync-server/realtime.mjs`.
- [ ] Verify GREEN (including `tests/sync-admin.test.ts`) and commit.

### Task 4: Lossless Markdown-CRDT `sync-server/collab-bridge.mjs` & Atomic Checkpointing
- [ ] Update & expand `tests/sync-mcp.test.ts` for v3 schema, complex Markdown lossless edits, server checkpointing on debounce & room empty, and divergence refusal.
- [ ] Verify RED failure.
- [ ] Rewrite `sync-server/collab-bridge.mjs` on `Y.Text("markdown")` with per-note serialization, `registerRoomHint`, `checkpointRoom`, `scheduleCheckpoint`, `close`, and wire hooks in `sync-server/server.mjs`.
- [ ] Verify GREEN and commit.

### Task 5: Client Markdown-Native `CollaborationSession` v3 & Legacy Cleanup
- [ ] Inline pure decorator helpers into `src/collaboration-draft.ts` and remove Yjs/Lexical-Yjs imports.
- [ ] Delete `src/collaboration-binding.ts`, `src/collaboration-sync.ts`, `src/collaboration-decorators.ts`, `src/collaboration-fields.ts`, `src/collaboration-nested.tsx`, `tests/collaboration-fields.test.ts`, `tests/collaboration-sync.test.ts`.
- [ ] Update & expand `tests/collaboration-session.test.ts` for v3 schema, 0-byte bootstrap, concurrent `applyLocalEdit`, scoped `undo()`/`redo()`, and v2 rejection.
- [ ] Verify RED then implement `CollaborationSession` v3 in `src/collaboration-session.ts`.
- [ ] Verify targeted tests GREEN and commit.

### Task 6: Pure `MarkdownCollaborationBridge` & Single-Surface Editor Integration
- [ ] Write failing tests in `tests/collaboration-markdown-bridge.test.ts`.
- [ ] Verify RED failure.
- [ ] Implement `MarkdownEditorPort` & `MarkdownCollaborationBridge` in `src/collaboration-markdown-bridge.ts`.
- [ ] Update `src/rich-editor.tsx` (inline `collaborativeUndoPlugin`, keep `markdown={source}` & `readOnly={false}`).
- [ ] Update `src/obsidian-editor.tsx` (delete dual-surface staging, wire `MarkdownCollaborationBridge` for rich + native CodeMirror, expose `collaborationReady`).
- [ ] Update `src/main.ts` (`collaborate-note` command uses `editor.collaborationReady`).
- [ ] Verify `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0` GREEN and commit.

### Task 7: Decompose `SyncEngine` (`src/sync-plan.ts`)
- [ ] Write failing tests in `tests/sync-plan.test.ts`.
- [ ] Verify RED failure.
- [ ] Implement `computeProtectedPaths` & `planSyncActions` in `src/sync-plan.ts`.
- [ ] Refactor `src/sync-engine.ts` (`validateActionsMetadata`, `autoMergeNotes`, `publishPushes`, `applyPulls`, `validateNoteText`).
- [ ] Verify `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0` GREEN and commit.

### Task 8: Decompose `SyncController` (`sync-scheduler`, `sync-transports`, `sync-collaboration`)
- [ ] Write failing tests in `tests/sync-scheduler.test.ts` and `tests/sync-collaboration.test.ts`.
- [ ] Verify RED failure.
- [ ] Implement `src/sync-scheduler.ts`, `src/sync-transports.ts`, `src/sync-collaboration.ts`, and slim `src/sync-controller.ts` facade.
- [ ] Update legacy dual-surface staging assertions in `tests/sync-host.mjs`.
- [ ] Verify `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0`, `npm run lint:compat` GREEN and commit.

### Task 9: Final Verification & Bundle Audit
- [ ] Run full `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0`, `npm run lint:compat`.
- [ ] Confirm zero occurrences of `@lexical/yjs` in `dist/main.js`.
- [ ] Run `test:admin-host` if Chromium is installed.
- [ ] Verify clean `git status` and commit history; report results.
