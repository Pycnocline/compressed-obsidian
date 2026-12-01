export type NativeReason =
  | "callout" | "math" | "reference" | "block-id" | "comment" | "html"
  | "rendered-code" | "table-link" | "hard-break";

const rules: [NativeReason, RegExp][] = [
  ["callout", /(?:^|\n)\s*>\s*(?:>\s*)*\[![^\]\r\n]+\]/],
  ["math", /(?<!\\)\$\$|(?<![\\$])\$[^$\s\n](?:[^$\n]*?[^$\s\n])?\$(?![\w$])/],
  ["reference", /(?:^|\n) {0,3}\[[^\]\r\n]+\]:|\[\^[^\]\r\n]+\]/],
  ["block-id", /(?:^|[ \t])\^[\w-]+[ \t]*(?:\n|$)/m],
  ["comment", /(?<!\\)%%|<!--/],
  ["html", /<\/?[a-z][\w-]*(?=[\s/>])/i],
  ["hard-break", /\S(?: {2,}|\\)\n(?=[^\n])/],
];

export function nativeReason(markdown: string): NativeReason | undefined {
  // Keep frontmatter and literal code out of the syntax checks.
  const body = markdown.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/, "");
  const content: string[] = [];
  let fence: string | undefined;

  for (const line of body.split(/\r?\n/)) {
    const marker = /^(?:[ \t]*>[ \t]*)*[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
      content.push("");
      continue;
    }
    if (marker?.[1]) {
      if (/^\s*(?:mermaid|dataview(?:js)?|tasks|query|ad-[\w-]+|canvas)\b/i.test(marker[2] ?? "")) {
        return "rendered-code";
      }
      fence = marker[1];
      content.push("");
      continue;
    }
    content.push(line);
  }

  const visible = content.join("\n").replace(
    /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g,
    "",
  );
  const lines = visible.split("\n");
  const alias = /\[\[[^\]\n]+\|[^\]\n]+\]\]/;
  let inTable = false;
  for (const [index, line] of lines.entries()) {
    if (/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/.test(line)) {
      inTable = true;
      if (alias.test(lines[index - 1] ?? "")) return "table-link";
    } else if (inTable) {
      inTable = line.includes("|");
      if (inTable && alias.test(line)) return "table-link";
    }
  }
  return rules.find(([, pattern]) => pattern.test(visible))?.[0];
}

export function textChange(previous: string, next: string): { from: number; to: number; insert: string } {
  let from = 0;
  let end = 0;
  const common = Math.min(previous.length, next.length);
  while (from < common && previous[from] === next[from]) from++;
  while (end < common - from && previous[previous.length - end - 1] === next[next.length - end - 1]) end++;
  return { from, to: previous.length - end, insert: next.slice(from, next.length - end) };
}
