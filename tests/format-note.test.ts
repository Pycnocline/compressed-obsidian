import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDefaults, loadFormatSettings, parseCustomOptions } from "../src/format-settings.ts";
import { formatNote } from "../src/format-note.ts";

test("formatting respects custom Prettier options, list marker, CJK spacing and CRLF", async () => {
  const original = "# test\r\n\r\n中文Git     和Word。\r\n\r\n-   one\r\n";
  const result = await formatNote(original, { ...formatDefaults, bullet: "+", cjkSpacing: true,
    custom: '{"proseWrap":"never","singleQuote":true}' });
  assert.equal(result, "# test\r\n\r\n中文 Git 和 Word。\r\n\r\n+ one\r\n");
});

test("formatting protects Obsidian attachments, links, callouts, math, code, and properties", async () => {
  const original = [
    "---", "tag:   value", "---", "", "Top       words.", "",
    "> [!tip]+ Custom   title", "> Other content.", "", "![[Folder/image.png|250]] [[Note#Heading|Alias]]",
    "", "$x_y$ and ==highlight==", "", "%% secret   text %%", "",
    "```dataview", "TABLE   file.name", "```",
  ].join("\n");
  const result = await formatNote(original, { ...formatDefaults, proseWrap: "always", printWidth: 60 });
  for (const value of [
    "tag:   value", "Top words.", "> [!tip]+ Custom   title", "![[Folder/image.png|250]]",
    "[[Note#Heading|Alias]]", "$x_y$", "==highlight==", "%% secret   text %%",
    "```dataview\nTABLE   file.name\n```",
  ]) assert.ok(result.includes(value), value);
});

test("recognized fenced code is formatted only with opt-in and configurable punctuation", async () => {
  const source = "```js\nconst x={a:'yes'}\n```\n";
  assert.equal(await formatNote(source, formatDefaults), source);
  const formatted = await formatNote(source, {
    ...formatDefaults, embeddedLanguageFormatting: "auto", custom: '{"semi":false,"singleQuote":true}',
  });
  assert.match(formatted, /const x = \{ a: 'yes' \}\n/);
});

test("ignore pragmas and unsafe custom options are respected", async () => {
  const source = "<!-- @noprettier -->\n\nDo    not   modify.\n";
  assert.equal(await formatNote(source, formatDefaults), source);
  const partial = "<!-- prettier-ignore -->\n\nKeep    these    spaces.\n\nFix    the next line.\n";
  assert.equal(await formatNote(partial, formatDefaults), "<!-- prettier-ignore -->\nKeep    these    spaces.\n\nFix the next line.\n");
  assert.throws(() => parseCustomOptions('{"plugins":["other"]}'));
  assert.throws(() => parseCustomOptions('{"tabWidth":0}'));
  assert.deepEqual(loadFormatSettings({ custom: "{" }), formatDefaults);
});
