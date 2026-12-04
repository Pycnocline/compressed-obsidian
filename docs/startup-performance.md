# Startup performance

The benchmark measures cold plugin activation in a freshly started isolated Obsidian host with no other community plugins. It does not measure launch of the entire application or physical phone performance.

Run after building:

```sh
OBSIDIAN_TEST_EXECUTABLE=/path/to/obsidian CW_BENCH_VERIFY=1 npm run test:startup-host
OBSIDIAN_TEST_EXECUTABLE=/path/to/obsidian CW_BENCH_MOBILE=1 CW_BENCH_EDITOR=1 CW_BENCH_THROTTLE=4 npm run test:startup-host
OBSIDIAN_TEST_EXECUTABLE=/path/to/obsidian CW_BENCH_NOTES=2000 npm run test:startup-host
```

Set CW_BENCH_BUNDLE to an earlier uninstrumented release main.js and alternate old/new runs on the same machine. CW_BENCH_PROFILE=1 captures a Chromium CPU profile; CW_BENCH_PROFILE_PATH selects its output.

- ENABLE: host enablePlugin duration, with pre-evaluation (read/parse/host preparation), module evaluation, and onload timings.
- INDEX: workspace inventory readiness.
- READY: workspace/title guard ready, and rich editor ready when requested. Reference indexing is asynchronous; VERIFY also waits for it. Observations include CDP polling overhead.
- VERIFY: actual packaged Markdown/embedded JavaScript formatting and RTF preview.

## Changes

Prettier and RTF accounted for about 8.44 MB of 0.16.15 main.js. The release builder bundles installed locked dependency sources, compresses them at build time, and embeds the payloads in main.js. Requested payloads are decompressed, compiled and cached on first use. This preserves three-file Obsidian/BRAT installation with no network fetch. Runtime compilation is limited to the immutable generated dependency registry. First use has a decompression/compilation cost.

The workbench avoids constructing a provisional full inventory before loading the persisted index, avoids redundant sorting for counts and hidden descendants, and yields before scanning references. Logical-title protection remains until the index is ready. The rich editor is not delayed merely to improve activation statistics: experiments slowed restoration of existing editing panes.

## Local observations

Official Linux Obsidian 1.15.1, isolated host, alternating runs, 2026-12-05.

- Bundle bytes: 14,367,293 → 8,838,132 (38.5% smaller).
- Emulated phone, 4× CPU throttling, existing editing pane: two final paired runs averaged 740.2 → 665.9 ms for activation and 809.2 → 763.1 ms for observed readiness; pre-evaluation 233.9 → 114.9 ms.
- Desktop with 2,001 Markdown notes and settled native metadata: two paired runs averaged 738.7 → 679.9 ms for activation and 795.6 → 735.2 ms for observed readiness.

These are local observations, not a cross-device guarantee. Actual application launch includes native host work, device I/O, and restored views. No physical iOS/Android benchmark is claimed.
