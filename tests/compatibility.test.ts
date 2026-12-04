import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeReason, textChange } from "../src/compatibility.ts";
import { preserveFormatting } from "../src/markdown-format.ts";

test("notes with native-only constructs retain the native editor", () => {
  const samples = {
    callout: "> [!tip]+ Title\n> Content",
    math: "Euler: $e^{i\\pi} + 1 = 0$",
    reference: "Note[^a]\n\n[^a]: source",
    "block-id": "Paragraph ^block-id",
    comment: "Text %% hidden %% remainder",
    html: "<details>\n<summary>Summary</summary>\n</details>",
    "rendered-code": "```mermaid\ngraph TD\n```",
    "table-link": "A | B\n-- | --\nText | [[Page\\|Label]]",
  };

  for (const [reason, source] of Object.entries(samples)) {
    assert.equal(nativeReason(source), reason, source);
  }
});

test("frontmatter and code literals do not trigger native-only syntax checks", () => {
  const notes = [
    "---\r\nvalue: '<a> $x$ %%'\r\n---\r\n\r\n[[Other|Label]] and ![[Asset.png|300]]",
    "Inline ``> [!tip] <a> $x$ %%`` and ==highlight==",
    "> ```js\n> const markup = '<a> $x$ %%';\n> ```",
    "The total is $12 and the result was 5%.",
    "[[Other|Label]]\n\nA | B\n-- | --\nOne | Two",
    "first  \nsecond", "first\\\nsecond",
  ];
  for (const note of notes) assert.equal(nativeReason(note), undefined, note);
});

test("updates preserve the existing final newline and produce a minimal replacement", () => {
  assert.equal(preserveFormatting("a\n\n", "a")("b\n"), "b\n\n");
  assert.equal(preserveFormatting("a", "a")("b\n"), "b");
  assert.equal(preserveFormatting("a\n", "a")(""), "");
  assert.deepEqual(textChange("same old ending", "same new ending"), { from: 5, to: 8, insert: "new" });
  assert.deepEqual(textChange("same", "same!"), { from: 4, to: 4, insert: "!" });
  assert.deepEqual(textChange("same!", "same"), { from: 4, to: 5, insert: "" });
});

test("a rich-text edit restores untouched source formatting", () => {
  const source = "Title\n=====\n\nA _formatted_ word.\n\n* First\n* Second\n\nEdit this.\n";
  const normalized = "# Title\n\nA *formatted* word.\n\n- First\n- Second\n\nEdit this.";
  const preserve = preserveFormatting(source, normalized);
  assert.equal(preserve(normalized.replace("Edit this.", "Edited.")), source.replace("Edit this.", "Edited."));
  assert.equal(preserve(normalized.replace("- Second", "- Updated")), source.replace("* First\n* Second", "- First\n- Updated"));
  assert.equal(preserve(normalized), source);
});
