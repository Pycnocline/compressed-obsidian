export interface FormatSettings {
  trigger: "manual" | "blur";
  printWidth: number;
  tabWidth: number;
  useTabs: boolean;
  proseWrap: "preserve" | "always" | "never";
  endOfLine: "auto" | "lf" | "crlf" | "cr";
  embeddedLanguageFormatting: "off" | "auto";
  bullet: "-" | "+" | "*";
  preserveFrontmatter: boolean;
  cjkSpacing: boolean;
  custom: string;
}

export const formatDefaults: FormatSettings = {
  trigger: "manual", printWidth: 80, tabWidth: 2, useTabs: false, proseWrap: "preserve",
  endOfLine: "auto", embeddedLanguageFormatting: "off", bullet: "-", preserveFrontmatter: true,
  cjkSpacing: false, custom: "",
};

export function numberInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function loadFormatSettings(data: unknown): FormatSettings {
  const settings = { ...formatDefaults };
  if (!data || typeof data !== "object") return settings;
  const values = data as Partial<FormatSettings>;
  if (values.trigger === "blur" || values.trigger === "manual") settings.trigger = values.trigger;
  if (numberInRange(values.printWidth, 1, 500)) settings.printWidth = values.printWidth;
  if (numberInRange(values.tabWidth, 1, 16)) settings.tabWidth = values.tabWidth;
  if (values.proseWrap && ["preserve", "always", "never"].includes(values.proseWrap)) settings.proseWrap = values.proseWrap;
  if (values.endOfLine && ["auto", "lf", "crlf", "cr"].includes(values.endOfLine)) settings.endOfLine = values.endOfLine;
  if (values.embeddedLanguageFormatting === "auto" || values.embeddedLanguageFormatting === "off") {
    settings.embeddedLanguageFormatting = values.embeddedLanguageFormatting;
  }
  if (values.bullet === "-" || values.bullet === "+" || values.bullet === "*") settings.bullet = values.bullet;
  for (const key of ["useTabs", "preserveFrontmatter", "cjkSpacing"] as const) {
    if (typeof values[key] === "boolean") settings[key] = values[key];
  }
  if (typeof values.custom === "string") {
    try { parseCustomOptions(values.custom); settings.custom = values.custom; } catch { /* Keep the saved options safe. */ }
  }
  return settings;
}

const booleanOptions = new Set([
  "useTabs", "semi", "singleQuote", "jsxSingleQuote", "bracketSpacing", "bracketSameLine",
  "singleAttributePerLine", "vueIndentScriptAndStyle", "requirePragma", "insertPragma", "checkIgnorePragma",
  "experimentalTernaries",
]);

const words: Record<string, readonly string[]> = {
  proseWrap: ["preserve", "always", "never"], endOfLine: ["auto", "lf", "crlf", "cr"],
  embeddedLanguageFormatting: ["auto", "off"], quoteProps: ["as-needed", "consistent", "preserve"],
  trailingComma: ["all", "es5", "none"], arrowParens: ["always", "avoid"],
  objectWrap: ["preserve", "collapse"], htmlWhitespaceSensitivity: ["css", "strict", "ignore"],
  experimentalOperatorPosition: ["start", "end"],
};

export function parseCustomOptions(text: string): Record<string, boolean | number | string> {
  if (!text.trim()) return {};
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  for (const [key, option] of Object.entries(value)) {
    const valid = booleanOptions.has(key) ? typeof option === "boolean" :
      key === "printWidth" ? numberInRange(option, 1, 500) :
      key === "tabWidth" ? numberInRange(option, 1, 16) :
      typeof option === "string" && Object.prototype.hasOwnProperty.call(words, key) && words[key]?.includes(option);
    if (!valid) throw new Error(key);
  }
  return value as Record<string, boolean | number | string>;
}
