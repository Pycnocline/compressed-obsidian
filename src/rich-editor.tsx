import {
  BlockTypeSelect, BoldItalicUnderlineToggles, ButtonWithTooltip, CodeToggle, CreateLink,
  HighlightToggle, InsertCodeBlock, InsertFrontmatter, InsertImage, InsertTable,
  InsertThematicBreak, ListsToggle, MDXEditor, Separator, StrikeThroughSupSubToggles, UndoRedo,
  codeBlockPlugin, codeMirrorPlugin, frontmatterPlugin, headingsPlugin, imagePlugin,
  linkDialogPlugin, linkPlugin, listsPlugin, markdownShortcutPlugin, quotePlugin, tablePlugin,
  thematicBreakPlugin, toolbarPlugin, usePublisher, insertMarkdown$,
} from "@mdxeditor/editor";
import { FuzzySuggestModal, type App, type MarkdownView, type TFile } from "obsidian";
import { Component, useContext, useMemo, type ErrorInfo, type ReactNode } from "react";
import { tr, type EditorSettings } from "./settings";
import { spacingPlugin } from "./rich-spacing";
import { NoteContext, wikiPlugin } from "./wiki";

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
      <ButtonWithTooltip title={tr("Insert wikilink", "插入双链")} onClick={() => openPicker(false)}>[[↗]]</ButtonWithTooltip>
      <ButtonWithTooltip title={tr("Embed vault file", "嵌入库内文件")} onClick={() => openPicker(true)}>![[+]]</ButtonWithTooltip>
      <InsertImage />
      <InsertTable />
      <InsertCodeBlock />
      <InsertThematicBreak />
      <InsertFrontmatter />
      <Separator />
      <ButtonWithTooltip title={tr("Use native editor", "切换到原生编辑器")} onClick={useNative}>{"</>"}</ButtonWithTooltip>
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
  onChange: (markdown: string, initial: boolean) => void;
  onError: (error: unknown) => void;
  useNative: () => void;
}

export function RichEditor({ app, view, path, source, settings, autoSpacing, overlay, onChange, onError, useNative }: RichEditorProps) {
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
      toolbarPlugin({ toolbarContents: () => <Toolbar useNative={useNative} /> }),
    ];
  }, [app, autoSpacing, overlay, path, useNative, view]);

  return (
    <NoteContext.Provider value={note}>
      <RichEditorBoundary onError={onError}>
        <MDXEditor
          markdown={source}
          plugins={plugins}
          onChange={onChange}
          onError={onError}
          overlayContainer={overlay}
          spellCheck={settings.spellcheck}
          trim={false}
          suppressHtmlProcessing
          contentEditableClassName="compressed-note-content"
          toMarkdownOptions={{ bullet: "-", fences: true }}
        />
      </RichEditorBoundary>
    </NoteContext.Provider>
  );
}
