import test from "node:test";
import assert from "node:assert/strict";
import {
  GEMINI_PARTITION,
  GEMINI_PRESETS,
  buildGeminiPrompt,
  buildWebviewInjectScript,
  clampZoomFactor,
  defaultGeminiSettings,
  extractSyncVaultId,
  readGeminiSettings,
  resolveGeminiUrl,
  safeCodeFence,
  validateWebAiUrl,
} from "../src/gemini-config.ts";

test("readGeminiSettings applies safe defaults, clamps zoom, and ignores invalid values", () => {
  const defaults = readGeminiSettings(undefined);
  assert.deepEqual(defaults, defaultGeminiSettings);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.preset, "gemini");
  assert.equal(defaults.persistSession, true);
  assert.equal(defaults.promptMode, "mcp");
  assert.equal(defaults.zoomFactor, 1);
  assert.equal(defaults.showContextBar, true);
  assert.equal(GEMINI_PARTITION, "persist:compressed-gemini");
  assert.equal(GEMINI_PRESETS.gemini.url, "https://gemini.google.com/app");

  const custom = readGeminiSettings({
    enabled: false,
    preset: "custom",
    customUrl: "https://chat.example.org/gemini",
    persistSession: false,
    promptMode: "full-note",
    zoomFactor: 9,
    showContextBar: false,
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.preset, "custom");
  assert.equal(custom.customUrl, "https://chat.example.org/gemini");
  assert.equal(custom.persistSession, false);
  assert.equal(custom.promptMode, "full-note");
  assert.equal(custom.zoomFactor, 2);
  assert.equal(custom.showContextBar, false);

  const invalid = readGeminiSettings({
    preset: "unknown",
    customUrl: "javascript:alert(1)",
    promptMode: "bad",
    zoomFactor: 0.1,
  });
  assert.equal(invalid.preset, "gemini");
  assert.equal(invalid.customUrl, "");
  assert.equal(invalid.promptMode, "mcp");
  assert.equal(invalid.zoomFactor, 0.5);
  assert.equal(clampZoomFactor(Number.NaN), 1);
});

test("validateWebAiUrl accepts HTTPS and loopback HTTP, rejects unsafe URLs", () => {
  assert.equal(validateWebAiUrl("https://gemini.google.com/app"), "https://gemini.google.com/app");
  assert.equal(validateWebAiUrl("https://claude.ai/"), "https://claude.ai/");
  assert.equal(validateWebAiUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000/");
  assert.equal(validateWebAiUrl("http://localhost:8080/chat"), "http://localhost:8080/chat");
  assert.equal(validateWebAiUrl("http://[::1]:5173/"), "http://[::1]:5173/");

  assert.equal(validateWebAiUrl(""), "");
  assert.throws(() => validateWebAiUrl("javascript:alert(1)"));
  assert.throws(() => validateWebAiUrl("data:text/html,<h1>hi</h1>"));
  assert.throws(() => validateWebAiUrl("file:///etc/passwd"));
  assert.throws(() => validateWebAiUrl("http://example.com/"));
  assert.throws(() => validateWebAiUrl("https://user:pass@gemini.google.com/app"));
  assert.throws(() => validateWebAiUrl("not a url"));
});

test("resolveGeminiUrl returns presets and falls back when custom URL is empty or invalid", () => {
  assert.equal(resolveGeminiUrl({ ...defaultGeminiSettings, preset: "gemini" }), "https://gemini.google.com/app");
  assert.equal(resolveGeminiUrl({ ...defaultGeminiSettings, preset: "aistudio" }), "https://aistudio.google.com/");
  assert.equal(resolveGeminiUrl({ ...defaultGeminiSettings, preset: "claude" }), "https://claude.ai/");
  assert.equal(
    resolveGeminiUrl({ ...defaultGeminiSettings, preset: "custom", customUrl: "https://ai.local.test/app" }),
    "https://ai.local.test/app",
  );
  assert.equal(
    resolveGeminiUrl({ ...defaultGeminiSettings, preset: "custom", customUrl: "" }),
    "https://gemini.google.com/app",
  );
  assert.equal(
    resolveGeminiUrl({ ...defaultGeminiSettings, preset: "custom", customUrl: "http://evil.example.com/" }),
    "https://gemini.google.com/app",
  );
});

test("extractSyncVaultId parses vault IDs from sync URLs", () => {
  assert.equal(extractSyncVaultId("https://sync.example.com/vault/main-vault/"), "main-vault");
  assert.equal(extractSyncVaultId("https://sync.example.com/vault/my%20vault"), "my vault");
  assert.equal(extractSyncVaultId("https://sync.example.com/api/sync"), undefined);
  assert.equal(extractSyncVaultId("not-a-url"), undefined);
  assert.equal(extractSyncVaultId(""), undefined);
});

test("buildGeminiPrompt formats note-ref, selection, and full-note with collision-safe fences", () => {
  const refEn = buildGeminiPrompt(
    "note-ref",
    { title: "Architecture Plan", path: "Notes/arch.md", vaultId: "main-vault", liveCollab: true },
    "en",
  );
  assert.match(refEn, /Architecture Plan/);
  assert.match(refEn, /Notes\/arch\.md/);
  assert.match(refEn, /main-vault/);
  assert.match(refEn, /read_note/);
  assert.match(refEn, /replace_text/);
  assert.match(refEn, /live/i);

  const refZh = buildGeminiPrompt(
    "note-ref",
    { title: "架构计划", path: "Notes/arch.md", vaultId: "main-vault", liveCollab: false },
    "zh",
  );
  assert.match(refZh, /架构计划/);
  assert.match(refZh, /Notes\/arch\.md/);
  assert.match(refZh, /main-vault/);
  assert.match(refZh, /read_note/);

  const nestedBackticks = "Before\n```ts\nconst x = 1;\n```\nAfter";
  assert.equal(safeCodeFence(nestedBackticks), "````");
  assert.equal(safeCodeFence("plain text"), "```");
  assert.equal(safeCodeFence("````"), "`````");

  const selection = buildGeminiPrompt(
    "selection",
    { title: "Note", path: "note.md", selection: nestedBackticks },
    "en",
  );
  assert.match(selection, /````markdown\n/);
  assert.match(selection, /\n````/);

  const huge = "a".repeat(120_500);
  const full = buildGeminiPrompt(
    "full-note",
    { title: "Huge", path: "huge.md", content: huge },
    "en",
  );
  assert.ok(full.length < huge.length);
  assert.match(full, /truncated/i);
});

test("buildWebviewInjectScript produces valid JS with safely encoded payload", () => {
  const payload = "Line 1 \"quoted\" 'single' \\slash\n</script>\n```md\nhello\n```";
  const script = buildWebviewInjectScript(payload);
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!script.includes("</script>"));
  assert.ok(script.includes("rich-textarea"));
  assert.ok(script.includes("ProseMirror"));
});
