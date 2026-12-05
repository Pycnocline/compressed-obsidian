// MDXEditor 4.5.0 exports these runtime utilities but omits their declarations.
import type { NodeRef, Descriptors, ImportPoint, MdastImportVisitor, LexicalVisitor, JsxComponentDescriptor } from "@mdxeditor/editor";
import type { Nodes } from "mdast";
import type { RootNode } from "lexical";
import type { Options as ParseOptions } from "mdast-util-from-markdown";
import type { Options as SerializeOptions } from "mdast-util-to-markdown";

declare module "@mdxeditor/editor" {
  export const mdastExtensions$: NodeRef<NonNullable<ParseOptions["mdastExtensions"]>>;
  export const toMarkdownExtensions$: NodeRef<NonNullable<SerializeOptions["extensions"]>>;
  export const toMarkdownOptions$: NodeRef<SerializeOptions>;
  export function importMarkdownToLexical(options: Descriptors & {
    root: ImportPoint;
    markdown: string;
    visitors: MdastImportVisitor<Nodes>[];
    syntaxExtensions: ParseOptions["extensions"];
    mdastExtensions: ParseOptions["mdastExtensions"];
  }): void;
  export function exportMarkdownFromLexical(options: {
    root: RootNode;
    visitors: LexicalVisitor[];
    jsxComponentDescriptors: JsxComponentDescriptor[];
    jsxIsAvailable: boolean;
    toMarkdownExtensions: SerializeOptions["extensions"];
    toMarkdownOptions: SerializeOptions;
  }): string;
}
