import {test} from "node:test";
import assert from "node:assert/strict";
import {escapeExportLabel,normalizeExportTableLinks} from "../src/export-markdown.ts";
import {parseNote,visitNote} from "../src/note-ast.ts";

test("normalize Obsidian table aliases without adding columns or touching literal code",()=>{
  const source=[
    "| [[note|Header]] | Result |",
    "| --- | ---: |",
    "| [[note|A|B]] | **Pass** |",
    "| [[note\\|Already escaped]] | `[[literal\\|not a link]]` |",
    "",
    "```md",
    "| [[note|Do not rewrite]] | Result |",
    "| --- | --- |",
    "| [[note|Do not rewrite]] | literal |",
    "```",
    "",
    "Outside [[note|unchanged]]"
  ].join("\r\n");
  const normalized=normalizeExportTableLinks(source);
  assert(normalized.includes("[[note\\|Header]]"));
  assert(normalized.includes("[[note\\|A\\|B]]"));
  assert(normalized.includes("[[note\\|Already escaped]]"));
  assert(normalized.includes("`[[literal\\|not a link]]`"));
  assert(normalized.includes("[[note|Do not rewrite]]"));
  assert(normalized.endsWith("Outside [[note|unchanged]]"));
  assert.equal(normalizeExportTableLinks(normalized),normalized);
  const tree=parseNote(normalized),table=tree.children[0];
  assert.equal(table?.type,"table");
  if(table?.type==="table")assert.deepEqual(table.children.map(row=>row.children.length),[2,2,2]);
});
test("escaped exported labels remain single literal cells",()=>{
  const label="A|B **literal** [x] <html> #tag";
  const tree=parseNote("| A | B |\n| --- | --- |\n| "+escapeExportLabel(label)+" | OK |");
  const table=tree.children[0];
  assert.equal(table?.type,"table");
  if(table?.type==="table"){
    const row=table.children[1]!;
    assert.equal(row.children.length,2);
    const text:string[]=[];
    visitNote(row.children[0]!,n=>{if(n.type==="text")text.push(n.value);});
    assert.equal(text.join(""),label);
  }
});
