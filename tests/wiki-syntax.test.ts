import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";
import { wikiFromMarkdown, wikiSyntax, wikiToMarkdown } from "../src/wiki-syntax.ts";

const parse = (markdown: string) => fromMarkdown(markdown, {
  extensions: [wikiSyntax], mdastExtensions: [wikiFromMarkdown],
});

test("wikilinks and embeds round trip with headings, aliases and dimensions", () => {
  const source = "See [[Folder/Note#Heading|a _label_]] and ![[Image.png|300x200]].\n";
  const tree = parse(source);
  const paragraph = tree.children[0];
  assert.equal(paragraph?.type, "paragraph");
  assert.deepEqual(paragraph?.children.filter(node => node.type === "obsidianWikiLink").map(node => node.value), [
    "[[Folder/Note#Heading|a _label_]]", "![[Image.png|300x200]]",
  ]);
  assert.equal(toMarkdown(tree, { extensions: [wikiToMarkdown] }), source);
});

test("wiki syntax leaves code spans, escaped brackets and ordinary Markdown links alone", () => {
  const tree = parse("`[[Literal]]` [Regular](Other.md) ![Image](Asset.png) \\[[Escaped]] [[Incomplete");
  const paragraph = tree.children[0];
  assert.equal(paragraph?.type, "paragraph");
  assert.deepEqual(paragraph?.children.map(node => node.type), ["inlineCode", "text", "link", "text", "image", "text"]);
});
