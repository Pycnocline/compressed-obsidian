import type { Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { MarkdownView, Notice, Platform, editorInfoField, editorLivePreviewField, type App } from "obsidian";
import { createRoot, type Root } from "react-dom/client";
import { nativeReason, textChange, type NativeReason } from "./compatibility";
import { preserveFormatting } from "./markdown-format";
import { RichEditor } from "./rich-editor";
import { tr, type EditorSettings } from "./settings";

const reasons: Record<NativeReason, [string, string]> = {
  callout: ["callouts", "标注块"],
  math: ["math", "数学公式"],
  reference: ["footnotes or reference links", "脚注或引用链接"],
  "block-id": ["block identifiers", "块标识符"],
  comment: ["comments", "注释"],
  html: ["HTML", "HTML"],
  "rendered-code": ["rendered code blocks", "渲染型代码块"],
  "table-link": ["wiki aliases in tables", "表格内的双链别名"],
  "hard-break": ["explicit line breaks", "显式换行"],
};

interface Snapshot {
  path: string;
  original: string;
  format?: (markdown: string) => string;
  revision: number;
}

let labelCount = 0;

export class NoteEditor {
  private readonly host: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly mount: HTMLElement;
  private readonly titleSlot: HTMLElement;
  private readonly toolbarSlot: HTMLElement;
  private readonly contentLabel: HTMLElement;
  private readonly toolbarLabel: HTMLElement;
  private header: HTMLElement | undefined;
  private readonly chromeObserver: MutationObserver;
  private inlineTitle: { element: HTMLElement; parent: HTMLElement; next: ChildNode | null } | undefined;
  private root: Root | undefined;
  private snapshot: Snapshot | undefined;
  private syncedDoc: Text | undefined;
  private renderedSettings: EditorSettings | undefined;
  private failedDoc: Text | undefined;
  private manualPath: string | undefined;
  private writing = false;
  private queued = false;
  private destroyed = false;
  private revision = 0;
  private dirtyPath: string | undefined;
  private formattingDoc: Text | undefined;

  constructor(
    private readonly cm: EditorView,
    private readonly app: App,
    private readonly settings: () => EditorSettings,
    private readonly instances: Set<NoteEditor>,
  ) {
    const document = cm.dom.ownerDocument;
    this.host = document.createElement("div");
    this.host.className = "compressed-editor-host";
    this.mount = document.createElement("div");
    this.mount.className = "compressed-editor-mount";
    const scroll = document.createElement("div");
    scroll.className = "compressed-note-scroll";
    const page = document.createElement("div");
    page.className = "compressed-note-page";
    this.titleSlot = document.createElement("div");
    this.titleSlot.className = "compressed-title-slot";
    this.toolbarSlot = document.createElement("div");
    this.toolbarSlot.className = "compressed-toolbar-slot";
    this.toolbarSlot.addEventListener("wheel", this.scrollToolbar, { passive: false });
    this.toolbarSlot.addEventListener("focusin", this.activate);
    this.contentLabel = document.createElement("span");
    this.contentLabel.id = `compressed-note-content-${++labelCount}`;
    this.contentLabel.hidden = true;
    this.contentLabel.textContent = tr("Note content", "笔记正文");
    this.toolbarLabel = document.createElement("span");
    this.toolbarLabel.id = `${this.contentLabel.id}-toolbar`;
    this.toolbarLabel.hidden = true;
    this.toolbarLabel.textContent = tr("Formatting toolbar", "格式工具栏");
    page.append(this.titleSlot, this.mount);
    scroll.append(page);
    this.notice = document.createElement("div");
    this.notice.className = "compressed-editor-notice";
    this.notice.setAttribute("role", "status");
    this.notice.hidden = true;
    this.host.append(this.notice, this.contentLabel, this.toolbarLabel, scroll);
    this.host.addEventListener("focusin", this.activate);
    for (const surface of [this.host, this.toolbarSlot, this.cm.dom]) {
      surface.addEventListener("focusout", this.formatOnBlur);
    }
    // Obsidian can switch phone/tablet chrome without recreating the editor.
    const chromeMode = () => ["is-phone", "is-tablet", "show-view-header"].map(name => document.body.classList.contains(name)).join(":");
    let previousChrome = chromeMode();
    this.chromeObserver = new MutationObserver(() => {
      const mode = chromeMode();
      if (mode === previousChrome) return;
      previousChrome = mode;
      this.schedule();
    });
    this.chromeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    instances.add(this);
    this.schedule();
  }

  get owner(): MarkdownView | undefined {
    const info = this.cm.state.field(editorInfoField, false);
    return info instanceof MarkdownView ? info : undefined;
  }

  update(update: ViewUpdate): void {
    if (this.writing) this.syncedDoc = update.state.doc;
    if (update.docChanged && update.transactions.some(transaction =>
      !transaction.isUserEvent("input.format") &&
      (this.writing || transaction.isUserEvent("input") || transaction.isUserEvent("delete")))) {
      this.dirtyPath = this.owner?.file?.path;
    }
    if (update.docChanged || update.startState.field(editorLivePreviewField, false) !==
      update.state.field(editorLivePreviewField, false)) this.schedule();
  }

  schedule(): void {
    if (this.queued || this.destroyed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.destroyed) this.refresh();
    });
  }

  canToggle(): boolean {
    const view = this.owner;
    return Boolean(view?.file && this.isEnabled(view, this.settings()));
  }

  toggle(): void {
    const path = this.owner?.file?.path;
    if (!path || !this.canToggle()) return;
    if (this.manualPath === path) {
      this.manualPath = undefined;
      this.failedDoc = undefined;
      this.schedule();
    } else if (this.root) {
      this.useNative();
    }
  }

  private readonly useNative = (): void => {
    this.manualPath = this.owner?.file?.path;
    this.refresh();
    this.cm.focus();
  };

  private readonly activate = (): void => {
    const view = this.owner;
    if (view && this.app.workspace.activeLeaf !== view.leaf) {
      this.app.workspace.setActiveLeaf(view.leaf, { focus: false });
    }
  };

  private isEnabled(view: MarkdownView, settings: EditorSettings): boolean {
    return settings.enabled && view.getMode() === "source" && !this.cm.state.readOnly &&
      (settings.replaceSourceMode || this.cm.state.field(editorLivePreviewField, false) === true);
  }

  private refresh(): void {
    const view = this.owner;
    const path = view?.file?.path;
    const settings = this.settings();
    if (!view || !path || !this.cm.dom.parentElement || !this.isEnabled(view, settings)) {
      this.deactivate();
      this.host.remove();
      return;
    }

    if (this.host.nextElementSibling !== this.cm.dom) this.cm.dom.before(this.host);
    if (this.manualPath !== path) this.manualPath = undefined;
    const doc = this.cm.state.doc;
    const markdown = doc.toString();
    const reason = nativeReason(markdown);
    if (this.manualPath || reason || this.failedDoc === doc) {
      this.deactivate();
      if (this.manualPath) {
        const button = this.notice.ownerDocument.createElement("button");
        button.textContent = tr("Use MDXEditor", "使用 MDXEditor");
        button.addEventListener("click", () => this.toggle());
        this.notice.replaceChildren(button);
        this.notice.hidden = false;
      } else if (settings.showFallbackNotice) {
        this.notice.textContent = reason
          ? tr("Using the native editor for " + reasons[reason][0] + ".", "正在使用原生编辑器处理" + reasons[reason][1] + "。")
          : tr("MDXEditor could not open this note. The native editor is active.", "MDXEditor 无法打开此笔记，已切换至原生编辑器。");
        this.notice.hidden = false;
      }
      return;
    }

    this.notice.hidden = true;
    this.host.classList.toggle("compressed-readable", settings.readableLineLength);
    this.syncChrome(view, settings.toolbar);
    const needsSnapshot = !this.snapshot || this.snapshot.path !== path || this.syncedDoc !== doc;
    if (!needsSnapshot && this.renderedSettings === settings) return;
    if (needsSnapshot) {
      this.snapshot = { path, original: markdown, revision: ++this.revision };
      this.syncedDoc = doc;
    }
    const snapshot = this.snapshot;
    if (!snapshot) return;
    if (!this.root) this.root = createRoot(this.mount);
    this.renderedSettings = settings;
    this.host.classList.add("compressed-editor-active");
    this.root.render(
      <RichEditor
        key={snapshot.revision}
        app={this.app}
        view={view}
        path={path}
        source={snapshot.original}
        settings={settings}
        autoSpacing={this.autoSpacing}
        overlay={this.host}
        toolbarHost={this.toolbarSlot}
        contentLabelId={this.contentLabel.id}
        toolbarLabelId={this.toolbarLabel.id}
        onChange={(value, initial) => this.accept(snapshot, value, initial)}
        onError={error => {
          if (this.snapshot !== snapshot || this.syncedDoc !== this.cm.state.doc) return;
          console.warn("Compressed Obsidian: Markdown is unavailable in the rich editor", error);
          this.failedDoc = this.cm.state.doc;
          this.schedule();
        }}
        useNative={this.useNative}
      />,
    );
  }

  private accept(snapshot: Snapshot, markdown: string, initial: boolean): void {
    if (this.snapshot !== snapshot || this.syncedDoc !== this.cm.state.doc ||
      this.owner?.file?.path !== snapshot.path || this.failedDoc === this.cm.state.doc) return;
    if (initial) {
      snapshot.format = preserveFormatting(snapshot.original, markdown);
      return;
    }
    const previous = this.cm.state.doc.toString();
    const format = snapshot.format ??= preserveFormatting(snapshot.original, snapshot.original.trimEnd());
    const next = format(markdown);
    if (next === previous) return;
    this.writing = true;
    try {
      this.cm.dispatch({ changes: textChange(previous, next), userEvent: "input.type" });
    } finally {
      this.writing = false;
    }
  }

  private readonly autoSpacing = (): boolean => this.settings().autoSpacing;

  async format(interactive: boolean): Promise<void> {
    const view = this.owner;
    const file = view?.file;
    if (!view || !file || view.getMode() !== "source" || this.cm.state.readOnly || this.destroyed) return;
    const doc = this.cm.state.doc;
    const path = file.path;
    if (this.formattingDoc === doc || (!interactive && this.dirtyPath !== path)) return;
    this.formattingDoc = doc;
    const original = doc.toString();
    const isCurrent = () => !this.destroyed && view.file === file && file.path === path;
    try {
      const { formatNote } = await import("./format-note");
      const disk = await this.app.vault.cachedRead(file);
      const eol = disk.match(/\r\n|\n|\r/)?.[0] ?? "\n";
      const input = original.replace(/\n/g, eol);
      const candidate = await formatNote(input, this.settings().format);
      if (!isCurrent() || this.cm.state.doc !== doc) return;
      this.dirtyPath = undefined;
      if (candidate === input) {
        if (interactive) new Notice(tr("The note already matches the format settings.", "当前笔记已符合格式设置。"));
        return;
      }
      const formatted = candidate.replace(/\r\n?/g, "\n");
      if (formatted !== original) {
        this.cm.dispatch({ changes: textChange(original, formatted), userEvent: "input.format" });
      }
      if (candidate !== formatted || eol !== "\n") {
        const savedDoc = this.cm.state.doc;
        await view.save();
        if (isCurrent() && this.cm.state.doc === savedDoc) {
          await this.app.vault.process(file, current =>
            current.replace(/\r\n?/g, "\n") === formatted ? candidate : current);
        }
      }
      if (interactive) new Notice(tr("Markdown formatting complete.", "Markdown 格式化完成。"));
    } catch (error) {
      console.warn("Compressed Obsidian: Markdown formatting skipped", error);
      if (interactive) new Notice(tr("Markdown was kept because it could not be formatted safely.", "无法安全格式化，已保留原笔记。"));
    } finally {
      if (this.formattingDoc === doc) this.formattingDoc = undefined;
    }
  }

  private readonly formatOnBlur = (event: FocusEvent): void => {
    if (this.settings().format.trigger !== "blur" || !this.dirtyPath) return;
    const next = event.relatedTarget as Node | null;
    const withinEditor = (target: Node | null) =>
      [this.host, this.toolbarSlot, this.cm.dom].some(surface => surface.contains(target));
    if (withinEditor(next)) return;
    queueMicrotask(() => {
      if (!withinEditor(this.cm.dom.ownerDocument.activeElement)) void this.format(false);
    });
  };

  private syncChrome(view: MarkdownView, showToolbar: boolean): void {
    const title = this.cm.dom.querySelector<HTMLElement>(".cm-sizer > .inline-title");
    if (title?.parentElement) {
      this.restoreTitle();
      this.inlineTitle = { element: title, parent: title.parentElement, next: title.nextSibling };
      this.titleSlot.append(title);
    }

    const header = view.containerEl.querySelector<HTMLElement>(":scope > .view-header");
    if (this.header !== header) {
      this.header?.classList.remove("compressed-view-header", "compressed-has-inline-title");
      this.header = header ?? undefined;
    }
    const actions = header?.querySelector<HTMLElement>(":scope > .view-actions");
    const showsHeader = header && actions && header.ownerDocument.defaultView?.getComputedStyle(header).display !== "none";
    const phone = Platform.isPhone || this.host.ownerDocument.body.classList.contains("is-phone");
    if (showsHeader) {
      header.classList.add("compressed-view-header");
      header.classList.toggle("compressed-has-inline-title", Boolean(this.inlineTitle));
    }
    if (showsHeader && !phone) {
      if (this.toolbarSlot.nextElementSibling !== actions) actions.before(this.toolbarSlot);
    } else if (this.toolbarSlot.parentElement !== this.host) {
      this.host.prepend(this.toolbarSlot);
    }
    this.toolbarSlot.hidden = !showToolbar;
  }

  private restoreTitle(): void {
    const title = this.inlineTitle;
    this.inlineTitle = undefined;
    if (title?.element.parentElement !== this.titleSlot) return;
    const next = title.next?.parentNode === title.parent ? title.next : title.parent.firstChild;
    title.parent.insertBefore(title.element, next);
  }

  private readonly scrollToolbar = (event: WheelEvent): void => {
    const toolbar = this.toolbarSlot.querySelector<HTMLElement>(".compressed-toolbar");
    if (!toolbar || event.deltaX || !event.deltaY || event.ctrlKey || toolbar.scrollWidth <= toolbar.clientWidth) return;
    event.preventDefault();
    toolbar.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
  };

  private deactivate(): void {
    this.snapshot = undefined;
    this.syncedDoc = undefined;
    this.renderedSettings = undefined;
    const root = this.root;
    this.root = undefined;
    this.restoreTitle();
    this.header?.classList.remove("compressed-view-header", "compressed-has-inline-title");
    this.header = undefined;
    this.toolbarSlot.remove();
    this.host.classList.remove("compressed-editor-active");
    this.notice.hidden = true;
    if (root) queueMicrotask(() => root.unmount());
  }

  destroy(): void {
    this.destroyed = true;
    this.chromeObserver.disconnect();
    this.deactivate();
    this.host.removeEventListener("focusin", this.activate);
    for (const surface of [this.host, this.toolbarSlot, this.cm.dom]) {
      surface.removeEventListener("focusout", this.formatOnBlur);
    }
    this.toolbarSlot.removeEventListener("wheel", this.scrollToolbar);
    this.toolbarSlot.removeEventListener("focusin", this.activate);
    this.host.remove();
    this.instances.delete(this);
  }
}

export function editorExtension(app: App, getSettings: () => EditorSettings, instances: Set<NoteEditor>) {
  return ViewPlugin.define(cm => new NoteEditor(cm, app, getSettings, instances));
}
