import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { frontmatter } from "micromark-extension-frontmatter";
import type { Nodes } from "mdast";
import { wikiFromMarkdown, wikiSyntax } from "./wiki-syntax.ts";

const han = /\p{Script=Han}/u;
const latinOrDigit = /[\p{Script=Latin}0-9]/u;
const protectedText = new RegExp([
  /(`+)[\s\S]*?(?:\1|$)/, // Inline code and code fences.
  /!?\[\[[^\r\n\]]*(?:\]\]|$)/,
  /%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)/,
  /<\/?[a-zA-Z][^>\r\n]*(?:>|$)/,
  /(?<!\\)\$\$[\s\S]*?(?:\$\$|$)|(?<!\\)\$[^$\r\n]+\$|(?<!\\)\$(?=[^\s\d$])[^$\r\n]+$/,
  /\[[^[\]\r\n]+\](?:\([^\r\n)]*\))?/,
  /https?:\/\/[^\s<>()]+|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[a-zA-Z]{2,}/u,
  /(?<![\p{L}\p{N}_])[#^][\p{L}\p{N}_/-]+/u,
].map(pattern => pattern.source).join("|"), "gu");

function protectedRanges(value: string): { from: number; to: number }[] {
  return [...value.matchAll(protectedText)].map(match => ({
    from: match.index,
    to: match.index + match[0].length,
  }));
}

export function spacingOffsets(value: string, from = 0, to = value.length): number[] {
  const ranges = protectedRanges(value);
  let range = 0;
  let previous = "";
  let offset = 0;
  const offsets: number[] = [];
  for (const character of value) {
    if (offset > to) break;
    while (ranges[range] && ranges[range]!.to <= offset) range++;
    if (offset >= from && !(ranges[range] && ranges[range]!.from < offset) &&
      ((han.test(previous) && latinOrDigit.test(character)) ||
        (latinOrDigit.test(previous) && han.test(character)))) {
      offsets.push(offset);
    }
    previous = character;
    offset += character.length;
  }
  return offsets;
}

export function formatMarkdownSpacing(markdown: string): number[] {
  const tree = fromMarkdown(markdown, {
    extensions: [frontmatter(["yaml"]), wikiSyntax],
    mdastExtensions: [frontmatterFromMarkdown(["yaml"]), wikiFromMarkdown],
  });
  const protectedSource = protectedRanges(markdown);
  const offsets: number[] = [];
  let range = 0;
  const visit = (node: Nodes): void => {
    if (node.type === "text") {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return;
      for (const relative of spacingOffsets(markdown.slice(from, to))) {
        const offset = from + relative;
        while (protectedSource[range] && protectedSource[range]!.to <= offset) range++;
        if (!protectedSource[range] || protectedSource[range]!.from >= offset) offsets.push(offset);
      }
      return;
    }
    if (node.type === "link" || node.type === "linkReference" || !("children" in node)) return;
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return offsets;
}
