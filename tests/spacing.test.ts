import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMarkdownSpacing, spacingOffsets } from "../src/spacing.ts";

function insertSpaces(value: string, offsets: number[]): string {
  for (const offset of offsets.slice().reverse()) {
    value = value.slice(0, offset) + " " + value.slice(offset);
  }
  return value;
}

test("adds only spaces between Han characters and Latin letters or digits", () => {
  const input = "今天用Git处理第3个文件，𠮷和café相邻。已经 有空格。";
  const expected = "今天用 Git 处理第 3 个文件，𠮷和 café 相邻。已经 有空格。";
  assert.equal(insertSpaces(input, spacingOffsets(input)), expected);
  assert.deepEqual(spacingOffsets(expected), []);
});

test("live spacing can restrict changes to newly inserted text and its edges", () => {
  const input = "旧Git；中文OpenAI编辑";
  const start = input.indexOf("OpenAI");
  assert.equal(insertSpaces(input, spacingOffsets(input, start, start + "OpenAI".length)),
    "旧Git；中文 OpenAI 编辑");
});

test("keeps raw inline syntax and identifiers intact", () => {
  const input = "用Wiki查看 [[中文Git|标签3]]、![[中文Git.png]]、`中文Git`、$中文Git$、#中文Git、^中文Git、https://example.com/中文Git 后继续用Git";
  const expected = input.replace("用Wiki查看", "用 Wiki 查看").replace("继续用Git", "继续用 Git");
  assert.equal(insertSpaces(input, spacingOffsets(input)), expected);
  assert.deepEqual(spacingOffsets("未闭合的`中文Git"), []);
});

test("formatting a note only inserts spaces in prose and leaves original Markdown bytes intact", () => {
  const lines = [
    "---", "title: 中文Git", "---", "",
    "# 在Windows上", "",
    "用 **Git管理** 和 [中文Git](https://example.com/中文Git)，见[[中文Git|页3]]。", "",
    "> [!提示Git] 中文Git", "> 正文AI", "",
    "%% 隐藏中文Git", "同样中文Git %% 对照v2版", "",
    "价格$12，已有10件。", "", "```text", "中文Git", "```",
    "", "代码 `中文Git`，数学 $x中文Git$。",
  ];
  const input = lines.join("\r\n");
  const expected = input.replace("# 在Windows上", "# 在 Windows 上")
    .replace("**Git管理**", "**Git 管理**").replace("] 中文Git", "] 中文 Git")
    .replace("正文AI", "正文 AI").replace("对照v2版", "对照 v2 版").replace("已有10件", "已有 10 件");
  assert.equal(insertSpaces(input, formatMarkdownSpacing(input)), expected);
  assert.deepEqual(formatMarkdownSpacing(expected), []);
});
