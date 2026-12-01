import {
  addExportVisitor$, addImportVisitor$, addLexicalNode$, addMdastExtension$,
  addSyntaxExtension$, addToMarkdownExtension$, realmPlugin,
  type LexicalExportVisitor, type MdastImportVisitor,
} from "@mdxeditor/editor";
import { $applyNodeReplacement, DecoratorNode, type NodeKey, type SerializedLexicalNode } from "lexical";
import { Component, MarkdownRenderer, type App, type MarkdownView } from "obsidian";
import { createContext, useContext, useEffect, useRef, type ReactElement } from "react";
import { wikiFromMarkdown, wikiSyntax, wikiToMarkdown, type WikiLink } from "./wiki-syntax";

export const NoteContext = createContext<{ app: App; view: MarkdownView; path: string } | null>(null);

function WikiLinkView({ raw }: { raw: string }) {
  const context = useContext(NoteContext);
  const embed = raw.startsWith("!");
  const content = raw.slice(embed ? 3 : 2, -2);
  const [link, ...label] = content.split("|");
  const target = (link ?? "").replace(/\\([\[\]\\])/g, "$1");
  const display = label.join("|") || target;
  const element = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!embed || !context || !element.current) return;
    const host = element.current;
    const child = new Component();
    child.load();
    void MarkdownRenderer.render(context.app, raw, host, context.path, child).catch(error => {
      console.error("Compressed Obsidian: could not render embed", error);
      if (host.isConnected) host.textContent = raw;
    });
    return () => {
      child.unload();
      host.replaceChildren();
    };
  }, [context, embed, raw]);

  if (embed) return <span className="compressed-wiki-embed" ref={element} />;

  return (
    <a
      href="#"
      className="compressed-wiki-link"
      data-href={target}
      onClick={event => {
        event.preventDefault();
        if (!context || !target) return;
        context.app.workspace.setActiveLeaf(context.view.leaf, { focus: false });
        void context.app.workspace.openLinkText(target, context.path, event.metaKey || event.ctrlKey);
      }}
    >
      {display}
    </a>
  );
}

type SerializedWikiLink = SerializedLexicalNode & { raw: string };

class WikiLinkNode extends DecoratorNode<ReactElement> {
  constructor(private readonly raw: string, key?: NodeKey) {
    super(key);
  }

  static getType(): string {
    return "compressed-wiki-link";
  }

  static clone(node: WikiLinkNode): WikiLinkNode {
    return new WikiLinkNode(node.raw, node.__key);
  }

  static importJSON(node: SerializedWikiLink): WikiLinkNode {
    return $applyNodeReplacement(new WikiLinkNode(node.raw));
  }

  exportJSON(): SerializedWikiLink {
    return { ...super.exportJSON(), raw: this.raw };
  }

  createDOM(): HTMLElement {
    return document.createElement("span");
  }

  updateDOM(): boolean {
    return false;
  }

  isInline(): boolean {
    return true;
  }

  getTextContent(): string {
    return this.raw;
  }

  decorate(): ReactElement {
    return <WikiLinkView raw={this.raw} />;
  }
}

const importWikiLink: MdastImportVisitor<WikiLink> = {
  testNode: "obsidianWikiLink",
  visitNode: ({ mdastNode, actions }) => {
    actions.addAndStepInto($applyNodeReplacement(new WikiLinkNode(mdastNode.value)));
  },
};

const exportWikiLink: LexicalExportVisitor<WikiLinkNode, WikiLink> = {
  testLexicalNode: (node): node is WikiLinkNode => node instanceof WikiLinkNode,
  visitLexicalNode: ({ lexicalNode, mdastParent, actions }) => {
    actions.appendToParent(mdastParent, { type: "obsidianWikiLink", value: lexicalNode.getTextContent() });
  },
};

export const wikiPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addLexicalNode$]: WikiLinkNode,
      [addImportVisitor$]: importWikiLink,
      [addExportVisitor$]: exportWikiLink,
      [addSyntaxExtension$]: wikiSyntax,
      [addMdastExtension$]: wikiFromMarkdown,
      [addToMarkdownExtension$]: wikiToMarkdown,
    });
  },
});
