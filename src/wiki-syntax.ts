import { markdownLineEnding } from "micromark-util-character";
import type { Extension, State, Tokenizer } from "micromark-util-types";
import type { Extension as FromMarkdownExtension } from "mdast-util-from-markdown";
import type { Options } from "mdast-util-to-markdown";
import type { Literal } from "mdast";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    obsidianWikiLink: "obsidianWikiLink";
  }
}

export interface WikiLink extends Literal {
  type: "obsidianWikiLink";
  value: string;
}

declare module "mdast" {
  interface PhrasingContentMap {
    obsidianWikiLink: WikiLink;
  }
  interface RootContentMap {
    obsidianWikiLink: WikiLink;
  }
}

const tokenize: Tokenizer = function (effects, ok, nok) {
  return start;

  function start(code: Parameters<State>[0]): State | undefined {
    effects.enter("obsidianWikiLink");
    if (code === 33) {
      effects.consume(code);
      return firstBracket;
    }
    return firstBracket(code);
  }

  function firstBracket(code: Parameters<State>[0]): State | undefined {
    if (code !== 91) return nok(code);
    effects.consume(code);
    return secondBracket;
  }

  function secondBracket(code: Parameters<State>[0]): State | undefined {
    if (code !== 91) return nok(code);
    effects.consume(code);
    return firstCharacter;
  }

  function firstCharacter(code: Parameters<State>[0]): State | undefined {
    return code === 93 ? nok(code) : inside(code);
  }

  function inside(code: Parameters<State>[0]): State | undefined {
    if (code === null || markdownLineEnding(code) || code === 91) return nok(code);
    effects.consume(code);
    if (code === 93) return close;
    if (code === 92) return escaped;
    return inside;
  }

  function escaped(code: Parameters<State>[0]): State | undefined {
    if (code === null || markdownLineEnding(code)) return nok(code);
    effects.consume(code);
    return inside;
  }

  function close(code: Parameters<State>[0]): State | undefined {
    if (code !== 93) return nok(code);
    effects.consume(code);
    effects.exit("obsidianWikiLink");
    return ok;
  }
};

export const wikiSyntax: Extension = {
  text: { 33: { tokenize }, 91: { tokenize } },
};

export const wikiFromMarkdown: FromMarkdownExtension = {
  enter: {
    obsidianWikiLink(token) {
      this.enter({ type: "obsidianWikiLink", value: this.sliceSerialize(token) }, token);
    },
  },
  exit: {
    obsidianWikiLink(token) {
      this.exit(token);
    },
  },
};

export const wikiToMarkdown: Options = {
  handlers: {
    obsidianWikiLink: (node: {value?:unknown}) => typeof node.value==="string"?node.value:"",
  },
};
