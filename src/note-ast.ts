import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { frontmatter } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import type { Nodes, Root } from "mdast";
import { wikiFromMarkdown, wikiSyntax } from "./wiki-syntax.ts";

export function parseNote(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [frontmatter(["yaml"]), gfm(), wikiSyntax],
    mdastExtensions: [frontmatterFromMarkdown(["yaml"]), gfmFromMarkdown(), wikiFromMarkdown],
  });
}

export function visitNote(node: Nodes, visit: (node: Nodes) => boolean | void): void {
  if (visit(node) === false || !("children" in node)) return;
  for (const child of node.children) visitNote(child, visit);
}

export interface SourceEdit { from: number; to: number; text: string }

export function applySourceEdits(source: string, edits: SourceEdit[]): string {
  let offset = 0;
  const parts: string[] = [];
  for (const edit of edits.sort((left, right) => left.from - right.from)) {
    if (edit.from < offset) continue;
    parts.push(source.slice(offset, edit.from), edit.text);
    offset = edit.to;
  }
  return parts.join("") + source.slice(offset);
}
