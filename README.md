# Compressed Obsidian

A local-first rich-text editor, resource workspace, document viewer, export and optional collaboration plugin for Obsidian.

## Installation and compatibility

Install a published release using BRAT, or build the repository with Node.js 22+:

```sh
npm ci
npm run build
```

The plugin files are `dist/main.js`, `dist/styles.css` and `dist/manifest.json`. Keep the existing plugin ID `compressed-obsidian` when updating an installed copy. The manifest currently declares Obsidian 1.8.7 as the minimum; modern Obsidian is recommended. The native nested settings API requires 1.13.0, and persistent Secret Storage requires 1.11.4. On older hosts, settings use the legacy UI and credentials are not saved to plaintext settings. Desktop CLI execution is not available on mobile. See [compatibility audit](docs/compatibility-audit.md) for the scope of verification and remaining limitations.

## Export and share

Use the plugin command **Export and share current note**, the resource menu, or the workspace batch/organization export action. These open the same panel (native desktop dialog or native mobile right drawer). The original Obsidian PDF export command remains independent. Plugin-generated exports are prepared locally; the user can share, download or explicitly import the result into the workspace.

## Data access and network disclosure

The editor and workspace read and write vault content, including organization metadata and attachments. Document conversion and sharing may use temporary local resources. Migration and synchronization can move or replace vault files; the migration workflow includes recovery material. Review the migration plan and keep a separate backup.

The following features may contact external services when configured or invoked:

- **Synchronization, backup and real-time collaboration:** configured WebDAV, S3, self-hosted, OneDrive or Google Drive endpoints and collaboration/peer signaling services. WebRTC can use configured STUN/TURN servers. Configuration and community-plugin synchronization are separately configurable. The vault and sync metadata are processed according to the selected backend and encryption settings.
- **Community plugin profiles:** when explicitly configured, the plugin can retrieve the official community catalog and release files from GitHub, and synchronize selected plugins/configuration. Only use plugins and sources you trust.
- **Remote Office conversion:** sends the selected Office document and any configured authorization to the configured conversion service. Local preview does not require that server.
- **Model API agent:** sends the prompt and tool-requested note context to the configured model provider. Model API billing is separate from CLI subscriptions.
- **Local/remote ACP agent:** sends selected note context to the chosen runner; the runner can use installed CLI agents and their service accounts. Desktop-local mode starts a Node.js 22+ subprocess in a temporary directory. A remote runner must be trusted. Mobile does not impersonate a local CLI using a model API.

Remote synchronization and agent features are not enabled by default. User-configured service subscriptions, storage, API usage and network resources may incur charges. Local plugin usage itself does not require a paid account. Credentials use Obsidian Secret Storage where supported; temporary synchronization session credentials may be held in memory on older versions.

See [agent runner](agent-server/README.md) for setup and security boundaries.

## Development checks

```sh
npm test
npm run lint:compat
npm run lint:obsidian
```

The full official lint audit still reports legacy diagnostics; the narrower compatibility gate rejects unsupported, unguarded Obsidian APIs and parser errors. Real-host tests require an isolated Linux Obsidian executable via `OBSIDIAN_TEST_EXECUTABLE`.

Licensed under [MIT](LICENSE).
