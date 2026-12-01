import {
  BlockTypeSelect, BoldItalicUnderlineToggles, ButtonWithTooltip, CodeToggle, CreateLink,
  HighlightToggle, InsertCodeBlock, InsertFrontmatter, InsertImage, InsertTable,
  InsertThematicBreak, ListsToggle, MDXEditor, Separator, StrikeThroughSupSubToggles, UndoRedo,
  codeBlockPlugin, codeMirrorPlugin, frontmatterPlugin, headingsPlugin, imagePlugin,
  linkDialogPlugin, linkPlugin, listsPlugin, markdownShortcutPlugin, quotePlugin, tablePlugin,
  thematicBreakPlugin, usePublisher, insertMarkdown$, addTopAreaChild$,
  createRootEditorSubscription$, realmPlugin, type Translation,
} from "@mdxeditor/editor";
import { Root as ToolbarRoot } from "@radix-ui/react-toolbar";
import { FuzzySuggestModal, type App, type MarkdownView, type TFile } from "obsidian";
import { Component, useContext, useMemo, type ErrorInfo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LexicalEditor } from "lexical";
import { tr, type EditorSettings } from "./settings";
import { spacingPlugin } from "./rich-spacing";
import { NoteContext, wikiPlugin } from "./wiki";
import { EditorIcon, editorIcon } from "./editor-icons";

const labels: Record<string, string> = {
  "toolbar.blockTypes.paragraph": "正文",
  "toolbar.blockTypes.quote": "引用",
  "toolbar.blockTypes.heading": "标题 {{level}}",
  "toolbar.blockTypeSelect.selectBlockTypeTooltip": "切换段落样式",
  "toolbar.blockTypeSelect.placeholder": "段落样式",
  "toolbar.undo": "撤销 {{shortcut}}",
  "toolbar.redo": "重做 {{shortcut}}",
  "toolbar.bold": "加粗",
  "toolbar.removeBold": "取消加粗",
  "toolbar.italic": "斜体",
  "toolbar.removeItalic": "取消斜体",
  "toolbar.strikethrough": "删除线",
  "toolbar.removeStrikethrough": "取消删除线",
  "toolbar.highlight": "高亮",
  "toolbar.removeHighlight": "取消高亮",
  "toolbar.bulletedList": "无序列表",
  "toolbar.numberedList": "有序列表",
  "toolbar.checkList": "任务列表",
  "toolbar.codeBlock": "插入代码块",
  "toolbar.editFrontmatter": "编辑属性",
  "toolbar.insertFrontmatter": "插入属性",
};

const translateEditor: Translation = (key, fallback, interpolations) => {
  if (key === "contentArea.editableMarkdown") return "";
  let result = labels[key] ? tr(fallback, labels[key]) : fallback;
  for (const [name, value] of Object.entries(interpolations ?? {})) {
    result = result.split(`{{${name}}}`).join(String(value));
  }
  return result;
};

const editorChromePlugin = realmPlugin<{ toolbar: HTMLElement; labelId: string; toolbarLabelId: string; useNative: () => void }>({
  init(realm, options) {
    if (!options) return;
    realm.pubIn({
      [createRootEditorSubscription$]: (editor: LexicalEditor) => editor.registerRootListener(element => {
        if (element) element.setAttribute("aria-labelledby", options.labelId);
      }),
      [addTopAreaChild$]: () => createPortal(
        <ToolbarRoot className="mdxeditor-toolbar compressed-toolbar" aria-labelledby={options.toolbarLabelId}>
          <Toolbar useNative={options.useNative} />
        </ToolbarRoot>,
        options.toolbar,
      ),
    });
  },
});

class WikiPicker extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly embed: boolean, private readonly choose: (file: TFile) => void) {
    super(app);
    this.setPlaceholder(embed ? tr("Choose a vault file to embed", "选择要嵌入的库内文件") :
      tr("Choose a note to link", "选择要链接的笔记"));
  }

  getItems(): TFile[] {
    return (this.embed ? this.app.vault.getFiles() : this.app.vault.getMarkdownFiles())
      .filter(file => !/[\r\n|\[]/.test(file.path));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.choose(file);
  }
}

function Toolbar({ useNative }: { useNative: () => void }) {
  const note = useContext(NoteContext);
  const insert = usePublisher(insertMarkdown$);
  const openPicker = (embed: boolean) => {
    if (!note) return;
    new WikiPicker(note.app, embed, file => {
      const target = note.app.metadataCache.fileToLinktext(file, note.path, file.extension === "md")
        .replace(/[\\\]]/g, "\\$&");
      insert(`${embed ? "!" : ""}[[${target}]]`);
    }).open();
  };

  return (
    <>
      <UndoRedo />
      <Separator />
      <BlockTypeSelect />
      <BoldItalicUnderlineToggles options={["Bold", "Italic"]} />
      <StrikeThroughSupSubToggles options={["Strikethrough"]} />
      <HighlightToggle />
      <CodeToggle />
      <ListsToggle />
      <Separator />
      <CreateLink />
      <ButtonWithTooltip title={tr("Insert wikilink", "插入双链")} onClick={() => openPicker(false)}><EditorIcon name="link-2" /></ButtonWithTooltip>
      <ButtonWithTooltip title={tr("Embed vault file", "嵌入库内文件")} onClick={() => openPicker(true)}><EditorIcon name="paperclip" /></ButtonWithTooltip>
      <InsertImage />
      <InsertTable />
      <InsertCodeBlock />
      <InsertThematicBreak />
      <InsertFrontmatter />
      <Separator />
      <ButtonWithTooltip title={tr("Use native editor", "切换到原生编辑器")} onClick={useNative}><EditorIcon name="file-code" /></ButtonWithTooltip>
    </>
  );
}

export class RichEditorBoundary extends Component<{
  children: ReactNode; onError: (error: unknown) => void;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Compressed Obsidian: rich editor failed", error, info.componentStack);
    this.props.onError(error);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

interface RichEditorProps {
  app: App;
  view: MarkdownView;
  path: string;
  source: string;
  settings: EditorSettings;
  autoSpacing: () => boolean;
  overlay: HTMLElement;
  toolbarHost: HTMLElement;
  contentLabelId: string;
  toolbarLabelId: string;
  onChange: (markdown: string, initial: boolean) => void;
  onError: (error: unknown) => void;
  useNative: () => void;
}

export function RichEditor({ app, view, path, source, settings, autoSpacing, overlay, toolbarHost, contentLabelId, toolbarLabelId, onChange, onError, useNative }: RichEditorProps) {
  const note = useMemo(() => ({ app, view, path }), [app, path, view]);
  const plugins = useMemo(() => {
    const openLink = (url: string) => {
      if (/^(?:https?:|mailto:|tel:|obsidian:)/i.test(url)) {
        overlay.ownerDocument.defaultView?.open(url, "_blank", "noopener,noreferrer");
      } else if (!/^(?:[\w+.-]+:|\/\/)/.test(url)) {
        app.workspace.setActiveLeaf(view.leaf, { focus: false });
        void app.workspace.openLinkText(url, path, false);
      }
    };

    return [
      wikiPlugin(), spacingPlugin({ enabled: autoSpacing }), headingsPlugin(), listsPlugin(), quotePlugin(), thematicBreakPlugin(),
      tablePlugin(), frontmatterPlugin(), linkPlugin({ disableAutoLink: false }),
      linkDialogPlugin({ onClickLinkCallback: openLink }),
      imagePlugin({
        allowSetImageDimensions: false,
        disableImageResize: true,
        imagePreviewHandler: async url => {
          if (/^(?:[\w+.-]+:|\/\/)/.test(url)) return url;
          let link = url;
          try { link = decodeURIComponent(url); } catch { /* Keep a literal percent sign. */ }
          const file = app.metadataCache.getFirstLinkpathDest(link, path);
          return file ? app.vault.getResourcePath(file) : url;
        },
        imageUploadHandler: async image => {
          const data = await image.arrayBuffer();
          const destination = await app.fileManager.getAvailablePathForAttachment(image.name, path);
          const file = await app.vault.createBinary(destination, data);
          const link = app.metadataCache.fileToLinktext(file, path, false);
          return link.split("/").map(part => encodeURIComponent(part).replace(/[()]/g,
            character => character === "(" ? "%28" : "%29")).join("/");
        },
      }),
      codeBlockPlugin(),
      codeMirrorPlugin({ codeBlockLanguages: {
        "": "Plain text", bash: "Shell", css: "CSS", html: "HTML", js: "JavaScript",
        json: "JSON", md: "Markdown", py: "Python", ts: "TypeScript", yaml: "YAML",
      } }),
      markdownShortcutPlugin(),
      editorChromePlugin({ toolbar: toolbarHost, labelId: contentLabelId, toolbarLabelId, useNative }),
    ];
  }, [app, autoSpacing, contentLabelId, overlay, path, toolbarHost, toolbarLabelId, useNative, view]);

  return (
    <NoteContext.Provider value={note}>
      <RichEditorBoundary onError={onError}>
        <MDXEditor
          markdown={source}
          plugins={plugins}
          onChange={onChange}
          onError={onError}
          overlayContainer={overlay}
          iconComponentFor={editorIcon}
          translation={translateEditor}
          spellCheck={settings.spellcheck}
          trim={false}
          suppressHtmlProcessing
          contentEditableClassName="compressed-note-content markdown-rendered"
          toMarkdownOptions={{ bullet: "-", fences: true }}
        />
      </RichEditorBoundary>
    </NoteContext.Provider>
  );
}
