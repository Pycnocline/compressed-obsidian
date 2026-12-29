export const GEMINI_PARTITION = "persist:compressed-gemini";
export const GEMINI_EPHEMERAL_PARTITION = "compressed-gemini-ephemeral";
export const MAX_PROMPT_CONTENT_CHARS = 120_000;

export const GEMINI_PRESETS = {
  gemini: { labelEn: "Gemini", labelZh: "Gemini", url: "https://gemini.google.com/app" },
  aistudio: { labelEn: "Google AI Studio", labelZh: "Google AI Studio", url: "https://aistudio.google.com/" },
  claude: { labelEn: "Claude", labelZh: "Claude", url: "https://claude.ai/" },
  custom: { labelEn: "Custom HTTPS URL", labelZh: "自定义 HTTPS 地址", url: "" },
} as const;

export type GeminiPresetId = keyof typeof GEMINI_PRESETS;
export type GeminiPromptMode = "mcp" | "selection" | "full-note";
export type GeminiNoteAction = "note-ref" | "selection" | "full-note";

export interface GeminiSettings {
  enabled: boolean;
  preset: GeminiPresetId;
  customUrl: string;
  persistSession: boolean;
  promptMode: GeminiPromptMode;
  zoomFactor: number;
  showContextBar: boolean;
}

export const defaultGeminiSettings: GeminiSettings = {
  enabled: true,
  preset: "gemini",
  customUrl: "",
  persistSession: true,
  promptMode: "mcp",
  zoomFactor: 1,
  showContextBar: true,
};

const PRESET_IDS = new Set<string>(Object.keys(GEMINI_PRESETS));
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function clampZoomFactor(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(2, Math.max(0.5, value)) * 100) / 100;
}

export function validateWebAiUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid HTTPS URL (or loopback HTTP URL).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded URL credentials are not allowed.");
  }
  if (parsed.protocol === "https:") return parsed.toString();
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.toString();
  }
  throw new Error("Only HTTPS URLs (or localhost / 127.0.0.1 HTTP URLs) are allowed.");
}

export function readGeminiSettings(raw: unknown): GeminiSettings {
  const result: GeminiSettings = { ...defaultGeminiSettings };
  if (!raw || typeof raw !== "object") return result;
  const record = raw as Record<string, unknown>;
  if (typeof record.enabled === "boolean") result.enabled = record.enabled;
  if (typeof record.preset === "string" && PRESET_IDS.has(record.preset)) {
    result.preset = record.preset as GeminiPresetId;
  }
  if (typeof record.customUrl === "string") {
    try {
      result.customUrl = validateWebAiUrl(record.customUrl);
    } catch {
      result.customUrl = "";
    }
  }
  if (typeof record.persistSession === "boolean") result.persistSession = record.persistSession;
  if (record.promptMode === "mcp" || record.promptMode === "selection" || record.promptMode === "full-note") {
    result.promptMode = record.promptMode;
  }
  if (typeof record.zoomFactor === "number") result.zoomFactor = clampZoomFactor(record.zoomFactor);
  if (typeof record.showContextBar === "boolean") result.showContextBar = record.showContextBar;
  return result;
}

export function resolveGeminiUrl(settings: GeminiSettings): string {
  if (settings.preset === "custom") {
    try {
      const validated = validateWebAiUrl(settings.customUrl);
      if (validated) return validated;
    } catch {
      // Fall back to Gemini when a saved custom URL is empty or invalid.
    }
    return GEMINI_PRESETS.gemini.url;
  }
  return GEMINI_PRESETS[settings.preset].url;
}

export function extractSyncVaultId(syncUrl: string): string | undefined {
  const trimmed = syncUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const index = segments.indexOf("vault");
  const candidate = index >= 0 ? segments[index + 1] : undefined;
  if (!candidate) return undefined;
  try {
    const decoded = decodeURIComponent(candidate).trim();
    return decoded || undefined;
  } catch {
    return candidate.trim() || undefined;
  }
}

export function safeCodeFence(text: string): string {
  let longest = 2;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      current++;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(longest + 1);
}

export interface GeminiPromptContext {
  title: string;
  path: string;
  vaultId?: string;
  liveCollab?: boolean;
  selection?: string;
  content?: string;
}

function truncateContent(text: string, lang: "en" | "zh"): string {
  if (text.length <= MAX_PROMPT_CONTENT_CHARS) return text;
  const note = lang === "zh"
    ? `\n\n[内容过长，已截断前 ${MAX_PROMPT_CONTENT_CHARS} 个字符。如需完整内容请通过 MCP read_note 读取。]`
    : `\n\n[Content truncated to the first ${MAX_PROMPT_CONTENT_CHARS} characters. Use MCP read_note for the full note.]`;
  return text.slice(0, MAX_PROMPT_CONTENT_CHARS) + note;
}

export function buildGeminiPrompt(action: GeminiNoteAction, ctx: GeminiPromptContext, lang: "en" | "zh"): string {
  const title = ctx.title.trim() || ctx.path;
  const vaultLine = ctx.vaultId
    ? (lang === "zh" ? `- 仓库 ID（vault）：\`${ctx.vaultId}\`\n` : `- Vault ID (\`vault\`): \`${ctx.vaultId}\`\n`)
    : "";
  if (action === "note-ref") {
    if (lang === "zh") {
      const collabLine = ctx.liveCollab
        ? "- 当前正在进行字符级实时协作，请优先使用 MCP 工具（`read_note` / `replace_text` / `append_note`）直接读写实时文档。"
        : "- 请通过 MCP 工具（`read_note` / `replace_text` / `append_note` / `update_note`）读取或编辑这篇笔记。";
      return [
        "请基于以下 Obsidian 笔记协助我：",
        `- 标题：${title}`,
        `- 路径（path）：\`${ctx.path}\``,
        ...(ctx.vaultId ? [`- 仓库 ID（vault）：\`${ctx.vaultId}\``] : []),
        collabLine,
      ].join("\n");
    }
    const collabLine = ctx.liveCollab
      ? "- Live real-time collaboration is active on this note. Use MCP tools (`read_note`, `replace_text`, `append_note`) to collaborate directly in the live room."
      : "- Use MCP tools (`read_note`, `replace_text`, `append_note`, `update_note`) to read or edit this note.";
    return [
      "Please help me with this Obsidian note:",
      `- Title: ${title}`,
      `- Path (\`path\`): \`${ctx.path}\``,
      ...(ctx.vaultId ? [`- Vault ID (\`vault\`): \`${ctx.vaultId}\``] : []),
      collabLine,
    ].join("\n");
  }

  if (action === "selection") {
    const raw = truncateContent(ctx.selection ?? "", lang);
    const fence = safeCodeFence(raw);
    if (lang === "zh") {
      return `以下内容摘自 Obsidian 笔记「${title}」（路径：\`${ctx.path}\`${ctx.vaultId ? `，仓库：\`${ctx.vaultId}\`` : ""}）：\n\n${fence}markdown\n${raw}\n${fence}\n`;
    }
    return `Excerpt from Obsidian note "${title}" (path: \`${ctx.path}\`${ctx.vaultId ? `, vault: \`${ctx.vaultId}\`` : ""}):\n\n${fence}markdown\n${raw}\n${fence}\n`;
  }

  const raw = truncateContent(ctx.content ?? "", lang);
  const fence = safeCodeFence(raw);
  if (lang === "zh") {
    return `以下是 Obsidian 笔记的当前内容：\n- 标题：${title}\n- 路径（path）：\`${ctx.path}\`\n${vaultLine}\n${fence}markdown\n${raw}\n${fence}\n`;
  }
  return `Current content of Obsidian note:\n- Title: ${title}\n- Path (\`path\`): \`${ctx.path}\`\n${vaultLine}\n${fence}markdown\n${raw}\n${fence}\n`;
}

export function buildWebviewInjectScript(text: string): string {
  const encoded = JSON.stringify(text).replace(/</g, "\\u003c");
  return `(() => {
  const payload = ${encoded};
  const selectors = [
    'rich-textarea [contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'textarea',
    '[contenteditable="true"]'
  ];
  let target = null;
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (el && el.getClientRects().length > 0) {
      target = el;
      break;
    }
  }
  if (!target) return false;
  target.focus();
  if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
    const proto = target.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    const next = target.value ? target.value + "\\n\\n" + payload : payload;
    if (setter) setter.call(target, next);
    else target.value = next;
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  const inserted = typeof document.execCommand === "function" && document.execCommand("insertText", false, payload);
  if (!inserted) {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const textNode = document.createTextNode(payload);
    target.appendChild(textNode);
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: payload }));
  }
  return true;
})()`;
}
