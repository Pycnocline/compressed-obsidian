import {loadOptionalDependency} from "./optional-dependencies.ts";
import { parseCustomOptions, type FormatSettings } from "./format-settings.ts";
import { applySourceEdits, parseNote, visitNote, type SourceEdit } from "./note-ast.ts";
import { formatMarkdownSpacing } from "./spacing.ts";

const renderedCode = /^(?:mermaid|dataview(?:js)?|tasks|query|ad-[\w-]+|canvas|excalidraw|base)$/i;
const nativeSyntax = [
  /!?\[\[[^\]\r\n]+\]\]/g,
  /%%[\s\S]*?%%/g,
  /\$\$[\s\S]+?\$\$|\$[^\s$\r\n](?:[^$\r\n]*?[^\s$\r\n])?\$/g,
  /\[![^\]\r\n]+\][+-]?[^\r\n]*/g,
  /\^[\w-]+(?=[ \t]*(?:\r?$))/gm,
  /==[^=\r\n]+==/g,
];
const fencedParsers = () => Promise.all([
  loadOptionalDependency("prettier/plugins/babel"), loadOptionalDependency("prettier/plugins/estree"), loadOptionalDependency("prettier/plugins/typescript"),
  loadOptionalDependency("prettier/plugins/postcss"), loadOptionalDependency("prettier/plugins/html"), loadOptionalDependency("prettier/plugins/graphql"),
  loadOptionalDependency("prettier/plugins/angular"), loadOptionalDependency("prettier/plugins/flow"), loadOptionalDependency("prettier/plugins/glimmer"),
]);

function protectSource(source: string, settings: FormatSettings, preserveCode: boolean) {
  const regions: { from: number; to: number; protect: boolean; block: boolean }[] = [];
  visitNote(parseNote(source), node => {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined) return;
    if (node.type === "code" || node.type === "inlineCode" || node.type === "yaml" ||
      node.type === "html" || node.type === "definition") {
      const protect = node.type === "yaml" ? settings.preserveFrontmatter :
        node.type === "code" ? preserveCode || renderedCode.test(node.lang ?? "") :
          node.type === "html" ? !/^<!--\s*prettier-ignore(?:-(?:start|end))?\s*-->$/i.test(node.value.trim()) :
            node.type !== "inlineCode";
      regions.push({ from, to, protect, block: node.type !== "inlineCode" && node.type !== "html" });
      return false;
    }
  });
  for (const pattern of nativeSyntax) {
    for (const match of source.matchAll(pattern)) {
      const from = match.index;
      const to = from + match[0].length;
      if (!regions.some(region => from < region.to && to > region.from)) {
        const block = match[0].includes("\n") && !source.slice(source.lastIndexOf("\n", from - 1) + 1, from).trim();
        regions.push({ from, to, protect: true, block });
      }
    }
  }
  let prefix = "obsidiankeepfragment";
  while (source.includes(prefix)) prefix += "x";
  const entries = regions.filter(region => region.protect).map((region, index) => {
    const key = `${prefix}${index}end`;
    const token = region.block ? `<!--${key}-->` : key;
    return { ...region, token, text: source.slice(region.from, region.to) };
  });
  return {
    markdown: applySourceEdits(source, entries.map(entry => ({ ...entry, text: entry.token }))),
    restore(formatted: string): string {
      const edits: SourceEdit[] = [];
      for (const entry of entries) {
        const at = formatted.indexOf(entry.token);
        if (at === -1 || formatted.indexOf(entry.token, at + entry.token.length) !== -1) {
          throw new Error("A protected Markdown fragment changed during formatting.");
        }
        if (entry.text.includes("\n")) {
          const oldPrefix = source.slice(source.lastIndexOf("\n", entry.from - 1) + 1, entry.from);
          const newPrefix = formatted.slice(formatted.lastIndexOf("\n", at - 1) + 1, at);
          if (newPrefix !== oldPrefix) throw new Error("A protected multiline block changed indentation.");
        }
        edits.push({ from: at, to: at + entry.token.length, text: entry.text });
      }
      return applySourceEdits(formatted, edits);
    },
  };
}

export async function formatNote(source: string, settings: FormatSettings): Promise<string> {
  const custom = parseCustomOptions(settings.custom);
  if (custom.requirePragma && !/^\s*(?:<!--|\/\*\*)[^]*?@(format|prettier)\b[^]*?(?:-->|\*\/)/.test(source)) return source;
  const effective = {
    printWidth: settings.printWidth, tabWidth: settings.tabWidth, useTabs: settings.useTabs,
    proseWrap: settings.proseWrap, endOfLine: settings.endOfLine,
    embeddedLanguageFormatting: settings.embeddedLanguageFormatting, checkIgnorePragma: true, ...custom,
  };
  if (effective.checkIgnorePragma && /^\s*<!--(?:(?!-->)[\s\S])*?@(noprettier|noformat)\b/.test(source)) return source;
  const [{ format }, markdown, yaml, code] = await Promise.all([
    loadOptionalDependency("prettier/standalone"), loadOptionalDependency("prettier/plugins/markdown"), loadOptionalDependency("prettier/plugins/yaml"),
    effective.embeddedLanguageFormatting === "auto" ? fencedParsers() : Promise.resolve([]),
  ]);
  const normalized = source.replace(/\r\n?/g, "\n");
  const masked = protectSource(normalized, settings, effective.embeddedLanguageFormatting === "off");
  let formatted = masked.restore(await format(masked.markdown, {
    ...effective, parser: "markdown", endOfLine: "lf", requirePragma: false,
    ...(settings.preserveFrontmatter && /^---[ \t]*\n/.test(normalized) ? { insertPragma: false } : {}),
    plugins: [markdown, yaml, ...code],
  }));
  const edits: SourceEdit[] = [];
  if (settings.bullet !== "-") {
    visitNote(parseNote(formatted), node => {
      if (node.type !== "list" || node.ordered) return;
      for (const item of node.children) {
        const from = item.position?.start.offset;
        if (from !== undefined && /[-+*]/.test(formatted[from] ?? "")) {
          edits.push({ from, to: from + 1, text: settings.bullet });
        }
      }
    });
    formatted = applySourceEdits(formatted, edits);
  }
  if (settings.cjkSpacing) {
    formatted = applySourceEdits(formatted, formatMarkdownSpacing(formatted).map(from => ({ from, to: from, text: " " })));
  }
  const endOfLine = effective.endOfLine === "auto" ? source.match(/\r\n|\n|\r/)?.[0] ?? "\n" :
    effective.endOfLine === "crlf" ? "\r\n" : effective.endOfLine === "cr" ? "\r" : "\n";
  return formatted.replace(/\n/g, endOfLine);
}
