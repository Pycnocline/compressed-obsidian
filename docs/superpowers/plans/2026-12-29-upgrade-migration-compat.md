# Upgrade Data Migration & Client-Server Version Skew Protection Plan

Date: 2026-12-29

## Audit Gap Summary

1. **HTTP capability advertisement missing:** Vault HTTP responses and `/v1/*` endpoints did not return `X-CW-Server-Version`, `X-CW-Server-Protocol`, `X-CW-Collab-Protocol`, or `X-CW-Min-Collab-Protocol`, and `/v1/version` omitted `collabProtocol`, `minCollabProtocol`, `watchProtocol`, and `storageSchema`.
2. **Client-server collaboration skew caused retry storms:** A v3 client connecting to an older v2 server (or newer server) fell back to infinite exponential backoff in `autoJoinFailures` instead of classifying protocol incompatibility as a non-retryable state while keeping v1 file sync active.
3. **Missing future-schema hard-stops:** `SnapshotRepository.load()` swallowed `version > 1` errors on one slot and fell back to the other slot; `head.json`, `history`, `gc`, `manifest`, `index.json`, `plugin-profile`, `.admin-registry.json`, and `.mcp-oauth.json` either reported generic errors or risked overwriting newer schemas.
4. **Legacy v2 `collaboration/` & `data.json` migrations:** Unversioned `data.json` had no `settingsVersion`, backup, or preservation of unknown future top-level keys across mixed-version devices; legacy v2 `collaboration/<64-hex>.state` files sat alongside `v3/` without archiving or backing up `paused.json`.
5. **Server stats regression & updater protocol guards:** `admin.mjs` `stats()` did not recurse into `.realtime/v3/` for room counts, and `update.mjs` did not record/guard `SERVER_PROTOCOL` and `COLLAB_PROTOCOL_VERSION` downgrades or snapshot `.admin-registry.json` / `.mcp-oauth.json`.
6. **Test coverage gap:** No unit suite or real-Obsidian 1.16.2 integration suite verified legacy upgrades, v3↔v2 skew, or future-schema refusals end-to-end.

## Implementation Tasks

1. Add pure modules `src/protocol-compat.ts` and `src/data-migration.ts`.
2. Add `SchemaVersionError` hard-stops across `src/sync-storage.ts`, `src/sync-remote.ts`, `src/sync-model.ts`, `src/workspace-model.ts`, `src/sync-plugin-model.ts`, `src/sync-engine.ts`, and `src/workspace-store.ts`.
3. Update `sync-server/version.mjs`, `sync-server/realtime.mjs`, `sync-server/server.mjs`, `sync-server/admin.mjs`, `sync-server/vault-crypto.mjs`, `sync-server/mcp-oauth.mjs`, `sync-server/admin-ui/app.js`, and `sync-server/update.mjs`.
4. Wire capability negotiation, permanent version-error stops, legacy v2 cache archiving, and `data.json` migration/backup across `src/collaboration-session.ts`, `src/sync-collaboration.ts`, `src/sync-transports.ts`, `src/sync-scheduler.ts`, `src/sync-controller.ts`, `src/collaboration-indicator.ts`, `src/editor.css`, `src/sync-panel.ts`, and `src/main.ts`.
5. Add `tests/upgrade-compat.test.ts` and `tests/upgrade-compat-host.mjs` (registered as `test:upgrade-host`).
6. Run build, strict ESLint, compat lint, Node tests, real-Obsidian 1.16.2 host tests, and Chromium admin UI test, then commit atomically on `main`.
