import {
  addExportVisitor$, addImportVisitor$, addLexicalNode$, addMdastExtension$,
  addSyntaxExtension$, addToMarkdownExtension$, realmPlugin,
  type LexicalExportVisitor, type MdastImportVisitor,
} from "@mdxeditor/editor";
import { $applyNodeReplacement, $getNodeByKey, DecoratorNode, HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, type LexicalEditor, type NodeKey, type SerializedLexicalNode } from "lexical";
import { getLinkpath, type App, type MarkdownView } from "obsidian";
import { workspaceStore } from "./workspace-store";
import { createContext, memo, useContext, useRef, type ReactElement } from "react";
import { AttachmentPreview, imagePath, nonImageAttachment } from "./attachment-preview";
import type { Image } from "mdast";
import { toMarkdown } from "mdast-util-to-markdown";
import { ImageActionRow, ImagePropertiesModal, renameImageFromRemark } from "./image-properties";
import { useImageGestures } from "./image-gestures";
import { parseImageAttributes, formatImageAttributes } from "./image-attributes";
import { wikiFromMarkdown, wikiSyntax, wikiToMarkdown, type WikiLink } from "./wiki-syntax";

export const NoteContext = createContext<{ app: App; view: MarkdownView; path: string; autoImageNameFromRemark?:boolean; editTags?:()=>void } | null>(null);

const WikiImageView = memo(function WikiImageView({
  raw, link, target, labelText, editor, nodeKey,
}: {
  raw: string; link: string; target: string; labelText: string; editor: LexicalEditor; nodeKey: NodeKey;
}) {
  const context = useContext(NoteContext);
  const attrs = parseImageAttributes(labelText);
  const imageHost = useRef<HTMLSpanElement>(null);
  const update = (next: import("./image-attributes").ImageAttributes) => {
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (node instanceof WikiLinkNode) {
        const suffix = formatImageAttributes(next);
        node.setRaw("![[" + link + (suffix ? "|" + suffix : "") + "]]");
      }
    }, { tag: [HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG] });
    if (context && next.remark !== attrs.remark) void renameImageFromRemark(context, target, next.remark);
  };
  useImageGestures(imageHost, editor, nodeKey, el => el, size => update({ ...attrs, ...size }));
  const edit = () => { if (context) new ImagePropertiesModal(context.app, attrs, update).open(); };

  return (
    <span ref={imageHost} className="compressed-wiki-embed compressed-wiki-image" contentEditable={false}>
      <AttachmentPreview markdown={raw} target={target} remark={attrs.remark} image />
      <ImageActionRow remark={attrs.remark} onEdit={edit}
        onDelete={() => editor.update(() => { $getNodeByKey(nodeKey)?.remove(); }, { tag: SKIP_SCROLL_INTO_VIEW_TAG })} />
    </span>
  );
});

const WikiLinkView = memo(function WikiLinkView({ raw, editor, nodeKey }: { raw: string; editor: LexicalEditor; nodeKey: NodeKey }) {
  const context = useContext(NoteContext);
  const embed = raw.startsWith("!");
  const content = raw.slice(embed ? 3 : 2, -2);
  const [link, ...label] = content.split("|");
  const target = (link ?? "").replace(/\\([[\]\\])/g, "$1");
  const labelText = label.join("|");

  if (embed) {
    if (imagePath.test(target)) {
      return <WikiImageView raw={raw} link={link ?? ""} target={target} labelText={labelText} editor={editor} nodeKey={nodeKey} />;
    }
    return (
      <span className="compressed-wiki-embed compressed-file-embed" contentEditable={false}>
        <AttachmentPreview markdown={raw} target={target} remark={labelText} />
      </span>
    );
  }

  const store = context ? workspaceStore(context.app) : undefined;
  const resolved = !labelText && context ? context.app.metadataCache.getFirstLinkpathDest(getLinkpath(target), context.path) : undefined;
  const display = labelText || (store?.enabled && resolved ? store.titleFor(resolved) : target);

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
});

type SerializedWikiLink = SerializedLexicalNode & { raw: string };

class WikiLinkNode extends DecoratorNode<ReactElement> {
  constructor(private raw: string, key?: NodeKey) {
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
    return createSpan();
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

  setRaw(raw: string): void {this.getWritable().raw = raw;}

  decorate(editor: LexicalEditor): ReactElement {
    return <WikiLinkView raw={this.getLatest().raw} editor={editor} nodeKey={this.getKey()} />;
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

type SerializedMarkdownEmbed = SerializedLexicalNode & {image: Image};

class MarkdownEmbedNode extends DecoratorNode<ReactElement> {
  constructor(private readonly image:Image,key?:NodeKey){super(key);}
  static getType():string{return "compressed-markdown-embed";}
  static clone(n:MarkdownEmbedNode):MarkdownEmbedNode{return new MarkdownEmbedNode(n.image,n.__key);}
  static importJSON(n:SerializedMarkdownEmbed):MarkdownEmbedNode{return $applyNodeReplacement(new MarkdownEmbedNode(n.image));}
  exportJSON():SerializedMarkdownEmbed{return {...super.exportJSON(),image:this.image};}
  createDOM():HTMLElement{return createSpan();}
  updateDOM():boolean{return false;}
  isInline():boolean{return true;}
  getImage():Image{return this.getLatest().image;}
  getTextContent():string{return toMarkdown(this.image).trimEnd();}
  decorate():ReactElement{return <span className="compressed-wiki-embed compressed-file-embed" contentEditable={false}>
    <AttachmentPreview markdown={this.getTextContent()} target={this.image.url} remark={this.image.alt??""}/>
  </span>;}
}
const importMarkdownEmbed:MdastImportVisitor<Image>={
  testNode:node=>node.type==="image"&&nonImageAttachment.test(node.url),
  priority:20,
  visitNode:({mdastNode,actions})=>actions.addAndStepInto($applyNodeReplacement(new MarkdownEmbedNode(mdastNode)))
};
const exportMarkdownEmbed:LexicalExportVisitor<MarkdownEmbedNode,Image>={
  testLexicalNode:(node):node is MarkdownEmbedNode=>node instanceof MarkdownEmbedNode,
  visitLexicalNode:({lexicalNode,mdastParent,actions})=>actions.appendToParent(mdastParent,lexicalNode.getImage())
};

export const wikiPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addLexicalNode$]: [WikiLinkNode,MarkdownEmbedNode],
      [addImportVisitor$]: [importWikiLink,importMarkdownEmbed],
      [addExportVisitor$]: [exportWikiLink,exportMarkdownEmbed],
      [addSyntaxExtension$]: wikiSyntax,
      [addMdastExtension$]: wikiFromMarkdown,
      [addToMarkdownExtension$]: wikiToMarkdown,
    });
  },
});
