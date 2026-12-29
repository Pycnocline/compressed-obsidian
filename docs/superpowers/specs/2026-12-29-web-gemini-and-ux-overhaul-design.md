# Phase 2 Design: Embedded Web Gemini & UX/Visual Overhaul

**Date:** 2026-12-29
**Scope:** Compressed Workspace Obsidian plugin (`0.16.27`, client-only UX, visual polish, and embedded Web AI panel integrated with Phase 1's v3 Markdown CRDT collaboration and self-hosted MCP endpoint).

## 1. Intent & Goals

Building on Phase 1's lossless Y.Text Markdown v3 collaboration and hardened sync pipeline, Phase 2 delivers:

1. **Embedded Web Gemini inside Obsidian:** Open the user's real Web Gemini (or AI Studio / Claude / custom HTTPS AI app) inside a right-sidebar `ItemView` so the user keeps their Google account, Gems, Deep Research, and web MCP connectors — while sending active note MCP references, selections, or full Markdown directly into the composer.
2. **Smooth, unified ergonomics:** Surface file synchronization and real-time collaboration controls directly where the user looks (desktop status bar pill, enhanced collaboration menu, dashboard quick cockpit, ribbon & command palette entries, context menus).
3. **Cohesive theme-native visual polish:** Remove dead `.compressed-editor-staging` CSS rules, harmonize surfaces/radii/borders/focus rings around Obsidian theme variables across editor, dashboard, workspace, status pills, and the Web Gemini sidebar in both light and dark modes.

## 2. Approach Selection

| Approach | Pros | Cons | Decision |
| --- | --- | --- | --- |
| **A. Electron `<webview>` with persistent partition** | Renders real Web Gemini with cookies, login, Gems, Deep Research, and MCP connectors; no `X-Frame-Options` block; supports JS injection & zoom/navigation controls. | Desktop-only (mobile falls back cleanly to companion card). | **Chosen** |
| B. Standard `<iframe>` | Cross-platform HTML element. | Blocked by Google's `X-Frame-Options` / CSP headers; unusable for `gemini.google.com`. | Rejected |
| C. API-only sidebar | Works on mobile and desktop without login. | Already covered by existing ACP/on-device `AgentWorkspace`; loses Web Gemini subscription, Gems, and web MCP connectors. | Rejected |

## 3. Architecture

### 3.1 Pure Config & MCP Prompt Engine (`src/gemini-config.ts`)
Zero `obsidian` runtime imports so it is directly testable with `node --test`:
- `GEMINI_PRESETS`: `gemini` (`https://gemini.google.com/app`), `aistudio` (`https://aistudio.google.com/`), `claude` (`https://claude.ai/`), `custom`.
- `GEMINI_PARTITION = "persist:compressed-gemini"` (persistent login session when `persistSession` is true; ephemeral memory partition otherwise).
- `validateWebAiUrl(raw)`: permits `https:` and loopback `http:` (`127.0.0.1`, `localhost`, `[::1]`); rejects `javascript:`, `data:`, `file:`, non-loopback `http:`, and embedded URL credentials.
- `readGeminiSettings(raw)`: defaults (`enabled: true`, `preset: "gemini"`, `customUrl: ""`, `persistSession: true`, `promptMode: "mcp"`, `zoomFactor: 1`, `showContextBar: true`) and clamps `zoomFactor` to `[0.5, 2]`.
- `extractSyncVaultId(syncUrl)`: extracts `<id>` from `/vault/<id>/` endpoints so MCP prompts target the exact vault.
- `safeCodeFence(text)`: computes a backtick fence strictly longer than the longest backtick run in `text` (minimum 3).
- `buildGeminiPrompt(mode, ctx, lang)`: formats localized (`en`/`zh`) prompts for:
  - `note-ref`: concise MCP reference with logical title, exact vault-relative `path`, optional `vault` ID, and live CRDT collaboration hint (`read_note`, `replace_text`, `append_note`, `update_note`).
  - `selection`: note metadata plus selection wrapped in `safeCodeFence`.
  - `full-note`: note metadata plus content wrapped in `safeCodeFence` (safely truncated above 120,000 chars with explicit notice).
- `buildWebviewInjectScript(text)`: generates self-contained, JSON-escaped JS that locates the active composer (`rich-textarea [contenteditable="true"]`, `div.ProseMirror[contenteditable="true"]`, `textarea`, generic `[contenteditable="true"]`), focuses it, and inserts the prompt cleanly; returns `boolean` so callers fall back to clipboard copy on failure.

### 3.2 Embedded Sidebar Panel (`src/gemini-panel.ts`)
Follows the lifecycle pattern of `src/agent-workspace.ts`:
- `GEMINI_VIEW = "compressed-gemini-web"`.
- `GeminiPanel extends Component`: registers `GEMINI_VIEW`, tracks active note title/path/selection via `file-open`, `active-leaf-change`, and `observeDocuments` `selectionchange`, exposes `open()`, `toggle()`, `sendActiveNote(mode)`, `setEnabled(enabled)`, and `settingsChanged()`.
- `GeminiWebView extends ItemView`:
  - Top nav bar: preset selector, back, forward, reload, home, zoom out/reset/in, open in external browser.
  - `.cw-gemini-progress` slim loading indicator.
  - Optional `.cw-gemini-context` bar: active note title, live collaboration dot, and quick action pills (`MCP ref`, `Selection`, `Full note`).
  - Dismissible `.cw-gemini-error` banner ignoring `ERR_ABORTED` (`-3`) and subframe load failures.
  - Desktop Electron `<webview>` mounted via `stage.createEl("webview" as keyof HTMLElementTagNameMap, { cls: "cw-gemini-webview", attr: ... })`.
  - Mobile graceful companion card (`.cw-gemini-mobile-card`) with copy-reference and open-in-browser actions.
- Settings integration in `src/settings.ts`: new `gemini: GeminiSettings` field and `"gemini"` settings page in both `display()` and `getSettingDefinitions()` with `geminiGroups()`.
- Entry points in `src/main.ts`: `sparkles` ribbon icon, commands (`toggle-gemini`, `gemini-send-note`, `gemini-send-selection`, `toggle-rich-editor` — sentence case, no default hotkeys), `editor-menu`, and `file-menu` items.

### 3.3 Interactive Status Pills & Dashboard Cockpit
- `src/file-sync-indicator.ts`: keeps the exact mobile right-drawer button contract (removed when native Obsidian Sync is enabled) and adds an optional `desktopSlot` clickable status pill (`.compressed-desktop-sync-pill`, hidden on mobile, native Sync conflict, or `phase === "off"`) opening a unified `Menu` (Synchronize now, Create backup now, Sync details, Synchronization settings, Open Gemini).
- `src/collaboration-indicator.ts`: preserves every existing DOM class, attribute, `dataset.state`, `"N online"` text, and mobile header geometry; upgrades `showDetails` from a static `Notice` to an interactive `Menu` (status/detail, members, Pause/Resume collaboration, Back up interrupted note & resume sync when protected, Send note to Gemini, Sync details, Synchronization settings).
- `src/dashboard-model.ts` & `src/dashboard.ts`: adds `"gemini"` to `cardKinds` and renders a compact `.cwd-quickbar` below `.cwd-header` (hidden in edit mode) with quick pills for New note, Today's note, Gemini, and live Sync health while preserving `.cwd-header h2` position.

### 3.4 Visual Overhaul (`src/editor.css`, `src/workspace.css`)
- Clean up dead `.compressed-editor-staging` selectors in `src/editor.css`.
- Add theme-adaptive styles using Obsidian CSS variables (`--background-primary`, `--background-secondary`, `--background-modifier-border`, `--interactive-accent`, `--text-muted`, `--color-green`, `--color-red`, `--color-orange`, etc.) for `.cw-gemini-*`, `.compressed-desktop-sync-pill`, enhanced `.compressed-collab-indicator`, reduced-motion-safe syncing spin animation, `.compressed-editor-notice`, `.compressed-toolbar`, blockquotes, inline code, code blocks, tables, `.cwd-quickbar`, wide 3-column `@container` dashboard grid, `.cw-search:focus-within`, and tag chips.

## 4. Compatibility & Safety Constraints
- Strict ESLint (`npm run lint:obsidian -- --max-warnings 0`): zero warnings, zero `eslint-disable`, sentence case on all English UI strings, no static inline styles, Obsidian DOM helpers, allowlisted brand names only (`Gemini`, `MCP`, `AI`, `Claude`, `OpenAI`).
- Keep `0.16.27` across all manifests and `SERVER_PROTOCOL = 1`.
- Never import `@codemirror/state` or `@codemirror/view` in new files.
- Preserve all existing host-test DOM contracts in `tests/sync-host.mjs` and `tests/obsidian-smoke.mjs`.
- `detachLeavesOfType(GEMINI_VIEW)` runs only in `GeminiPanel.setEnabled(false)` / `GeminiPanel.onunload()`, never directly inside `Plugin.onunload()`.
