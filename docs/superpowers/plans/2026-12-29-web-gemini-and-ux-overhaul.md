# Phase 2 Implementation Plan: Web Gemini & UX/Visual Overhaul

**Goal:** Implement the embedded Electron `<webview>` Web Gemini sidebar integrated with self-hosted MCP + live Markdown CRDT collaboration, upgrade sync/collaboration status indicators and the dashboard cockpit, and deliver a cohesive theme-native CSS polish across the plugin.

**Global Constraints:**
- Strict ESLint: `npm run lint:obsidian -- --max-warnings 0` (0 errors, 0 warnings, 0 `eslint-disable`).
- English UI strings must use sentence case; only allowlisted brands/acronyms (`Gemini`, `MCP`, `AI`, `Claude`, `OpenAI`, `Google`). Avoid `ChatGPT`.
- No static inline style assignments (`el.style.display = ...`); use `hidden` attribute or CSS classes.
- Use Obsidian DOM helpers (`createDiv`, `createSpan`, `createEl`). For `<webview>`, use `stage.createEl("webview" as keyof HTMLElementTagNameMap, ...)`.
- No default hotkeys on `addCommand`, no `"command"` or plugin name in command IDs/names, no `detachLeavesOfType` directly inside `Plugin.onunload()`.
- Every `src/*.ts` imported by `tests/*.test.ts` must use explicit `.ts` relative extensions and zero runtime `obsidian` imports.
- Do not import `@codemirror/state` or `@codemirror/view` in any new file.
- Keep version `0.16.27` across all manifests and `SERVER_PROTOCOL = 1`.
- Preserve all existing DOM contracts asserted by `tests/sync-host.mjs` and `tests/obsidian-smoke.mjs`.

**Review Focus:**
- Unsafe URL schemes (`javascript:`, `file:`, non-loopback `http:`, embedded credentials) rejected cleanly by `validateWebAiUrl`.
- Backtick fence collisions when sending notes containing triple backticks or longer fences.
- Mobile absence of Electron `<webview>` handled gracefully without crashing.
- Native Obsidian Sync conflict detection hiding/removing both mobile drawer icon and desktop sync pill.
- Light/dark theme contrast and `prefers-reduced-motion` compliance in new CSS.

---

### Tasks

- [x] **Task 1 — Write Phase 2 design spec and implementation plan**
  - Create `docs/superpowers/specs/2026-12-29-web-gemini-and-ux-overhaul-design.md` and this plan file.
  - Commit: `docs: add Phase 2 Web Gemini and UX overhaul design spec and plan`.

- [x] **Task 2 — Add pure Web AI / Gemini config and MCP prompt engine (`src/gemini-config.ts`) [TDD]**
  - Write RED `tests/gemini-config.test.ts` covering `readGeminiSettings`, `validateWebAiUrl`, `resolveGeminiUrl`, `extractSyncVaultId`, `buildGeminiPrompt` (`note-ref` en/zh, `selection`, `full-note` fence escaping & truncation), and `buildWebviewInjectScript` (valid JS & safe JSON escaping).
  - Implement `src/gemini-config.ts` with zero `obsidian` imports.
  - Verify `node --test tests/gemini-config.test.ts` passes.
  - Commit: `feat(gemini): add Web AI configuration, URL validation, and MCP prompt engine`.

- [x] **Task 3 — Implement embedded Web Gemini sidebar panel and wire settings/commands (`src/gemini-panel.ts`, `src/settings.ts`, `src/main.ts`)**
  - Create `src/gemini-panel.ts` (`GEMINI_VIEW`, `GeminiPanel`, `GeminiWebView` with nav bar, progress bar, MCP context bar, error banner ignoring `-3`/subframes, desktop `<webview>` with `persist:compressed-gemini`, mobile companion card, clipboard fallback).
  - Update `src/settings.ts` with `gemini: GeminiSettings`, `defaults`, `loadSettings`, `openGemini` arg, `"gemini"` page in `display()` and `getSettingDefinitions()`, and `geminiGroups()`.
  - Update `src/main.ts` with `geminiPanel`, `sparkles` ribbon icon, commands (`toggle-gemini`, `gemini-send-note`, `gemini-send-selection`, `toggle-rich-editor`), `editor-menu`, `file-menu`, and `updateSettings` + rollback wiring.
  - Verify `npm test && npm run build && npm run lint:obsidian -- --max-warnings 0`.
  - Commit: `feat(gemini): add embedded Electron webview Gemini sidebar with MCP context bridge`.

- [x] **Task 4 — Upgrade desktop sync pill and interactive collaboration menu (`src/file-sync-indicator.ts`, `src/collaboration-indicator.ts`, `src/main.ts`)**
  - Add optional `desktopSlot` and `openGemini` to `FileSyncIndicator`, keeping mobile drawer button intact and respecting native Obsidian Sync.
  - Upgrade `CollaborationIndicator.showDetails` to an interactive `Menu` with optional callbacks (`openSyncSettings`, `openIssues`, `sendToGemini`, `refreshEditors`), keeping every existing DOM contract intact.
  - Wire new options in `src/main.ts`.
  - Verify `npm test && npm run build && npm run lint:obsidian -- --max-warnings 0`.
  - Commit: `feat(ui): add desktop sync status pill and interactive collaboration menu`.

- [x] **Task 5 — Add dashboard `"gemini"` card and quick-action cockpit bar (`src/dashboard-model.ts`, `src/dashboard.ts`, `src/main.ts`) [TDD]**
  - Add RED test in `tests/dashboard-model.test.ts` verifying `"gemini"` is a valid `CardKind`.
  - Add `"gemini"` to `cardKinds` in `src/dashboard-model.ts`.
  - Add `"gemini"` card rendering, optional cockpit callbacks, and compact `.cwd-quickbar` below `.cwd-header` (hidden in edit mode) in `src/dashboard.ts`.
  - Wire callbacks in `src/main.ts`.
  - Verify `npm test && npm run build && npm run lint:obsidian -- --max-warnings 0`.
  - Commit: `feat(dashboard): add Gemini card and quick-action cockpit bar`.

- [x] **Task 6 — Cohesive UI visual overhaul (`src/editor.css`, `src/workspace.css`)**
  - Remove dead `.compressed-editor-staging` selectors from `src/editor.css`.
  - Add theme-adaptive styles for `.cw-gemini-*`, `.compressed-desktop-sync-pill`, enhanced `.compressed-collab-indicator`, syncing spin animation (`prefers-reduced-motion` aware), `.compressed-editor-notice`, `.compressed-toolbar`, blockquotes, inline code, code blocks, and tables in `src/editor.css`.
  - Add theme-adaptive styles for `.cwd-quickbar`, `.cwd-card` refinements, `@container (min-width: 720px)` 3-column grid, `.cw-search:focus-within`, pills, and tag chips in `src/workspace.css`.
  - Verify `npm run build && npm run lint:obsidian -- --max-warnings 0 && npm run lint:compat`.
  - Commit: `style(ui): polish editor, dashboard, workspace, status pills, and Gemini panel styling`.

- [x] **Task 7 — Final verification, plan checkbox update, and audit**
  - Mark all tasks `[x]` and commit `docs: mark Phase 2 implementation plan tasks complete`.
  - Run fresh `npm test`, `npm run build`, `npm run lint:obsidian -- --max-warnings 0`, `npm run lint:compat`, `CHROMIUM_TEST_EXECUTABLE=/usr/bin/google-chrome npm run test:admin-host`, check `dist/` artifacts, zero `eslint-disable` in `src/`, zero `@lexical/yjs` in `dist/main.js`, clean `git status --short`, and `git log --oneline -n 10`.
