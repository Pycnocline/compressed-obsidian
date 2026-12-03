import {installMobileEditorTap} from "./mobile-editor-tap";
import { Transaction, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { MarkdownView, Notice, Platform, setIcon, editorInfoField, editorLivePreviewField, type App } from "obsidian";
import { createRoot, type Root } from "react-dom/client";
import { nativeReason, textChange, type NativeReason } from "./compatibility";
import { preserveFormatting } from "./markdown-format";
import { editorChanges } from "./sync-text";
import { RichEditor } from "./rich-editor";
import type {CollaborationSession} from "./collaboration-session";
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
  collaboration?:CollaborationSession;
}

let labelCount = 0;

export class NoteEditor {
  private readonly host: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly mount: HTMLElement;
  private readonly titleSlot: HTMLElement;
  private readonly toolbarSlot: HTMLElement;
  private readonly dismissKeyboard: HTMLButtonElement;
  private keyboardWasVisible = false;
  private lastKeyboardTap=0;
  private disposeMobileTap:()=>void;
  private toolbarInteracting = false;
  private toolbarReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly keyboardObserver: MutationObserver;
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
    private readonly collaborating: (path: string) => boolean,
    private readonly collaborationFor:(path:string)=>CollaborationSession|undefined,
    private readonly richReady:()=>void,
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
    this.dismissKeyboard = document.createElement("button");
    this.dismissKeyboard.className = "compressed-dismiss-keyboard clickable-icon";
    this.dismissKeyboard.type = "button";
    this.dismissKeyboard.hidden = true;
    this.dismissKeyboard.setAttribute("aria-label", tr("Dismiss keyboard", "收起键盘"));
    setIcon(this.dismissKeyboard, "keyboard-toggle");
    this.dismissKeyboard.addEventListener("mousedown", event => event.preventDefault());
    this.dismissKeyboard.addEventListener("click", this.hideKeyboard);
    this.toolbarSlot.append(this.dismissKeyboard);
    this.toolbarSlot.addEventListener("wheel", this.scrollToolbar, { passive: false });
    this.toolbarSlot.addEventListener("pointerdown", this.beginToolbarInteraction, true);
    this.toolbarSlot.addEventListener("mousedown", this.keepEditorFocus, true);
    document.addEventListener("pointerdown", this.beginChoiceInteraction, true);
    document.addEventListener("pointerup", this.endToolbarInteraction, true);
    document.addEventListener("pointercancel", this.endToolbarInteraction, true);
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
    this.disposeMobileTap=installMobileEditorTap(this.host,this.mount,
      ()=>Platform.isMobile||document.body.classList.contains("is-mobile"),
      ()=>this.keyboardWasVisible,()=>Platform.isMobileApp,()=>{this.lastKeyboardTap=performance.now();this.activate();});

    for (const surface of [this.host, this.toolbarSlot]) {
      surface.addEventListener("focusin", this.syncKeyboardFocus);
      surface.addEventListener("focusout", this.queueKeyboardFocus);
    }
    this.keyboardObserver = new MutationObserver(this.keyboardChanged);
    this.keyboardObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    document.defaultView?.visualViewport?.addEventListener("resize", this.keyboardChanged);
    for (const surface of [this.host, this.toolbarSlot, this.cm.dom]) {
      surface.addEventListener("focusout", this.formatOnBlur);
    }
    // Obsidian can switch phone/tablet chrome without recreating the editor.
    const chromeMode = () => ["is-phone", "is-tablet", "show-view-header", "show-inline-title", "is-floating-nav", "auto-full-screen"].map(name => document.body.classList.contains(name)).join(":");
    let previousChrome = chromeMode();
    this.chromeObserver = new MutationObserver(() => {
      const mode = chromeMode();
      if (mode === previousChrome) return;
      previousChrome = mode;
      this.schedule();
    });
    this.chromeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    instances.add(this);
    this.keyboardChanged();
    this.schedule();
  }

  get richActive(){return this.host.classList.contains("compressed-editor-active");}
  get owner(): MarkdownView | undefined {
    const info = this.cm.state.field(editorInfoField, false);
    return info instanceof MarkdownView ? info : undefined;
  }

  applySyncedEdit(previous: string, next: string): boolean {
    const view = this.owner;
    if (!view?.file || this.collaborating(view.file.path) || view.getMode() !== "source" ||
      this.destroyed || this.cm.state.readOnly || this.cm.composing || this.cm.compositionStarted ||
      (this.richActive && this.editorEngaged()) || this.cm.state.doc.toString() !== previous) return false;
    const changes = editorChanges(previous, next) ?? [textChange(previous, next)];
    // Native CodeMirror maps its own selection through the patch. The idle
    // rich editor remounts from the updated backing buffer; never remount it
    // while a focused editor, nested editor or toolbar operation is active.
    this.cm.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
    return this.cm.state.doc.toString() === next;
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

  private readonly syncKeyboardFocus = (): void => {
    if (!this.host.classList.contains("compressed-editor-active")) return;
    const active = this.host.ownerDocument.activeElement;
    const editable=active instanceof HTMLElement&&(active.isContentEditable||active.matches("input:not([readonly]):not([disabled]),textarea:not([readonly]):not([disabled])"));
    const focused = (editable&&this.mount.contains(active)) || (this.toolbarInteracting&&this.toolbarSlot.contains(active));
    // A real phone can retain contenteditable focus after the OS keyboard
    // is dismissed. Do not show a floating keyboard toolbar on focus alone.
    const realKeyboard= !Platform.isMobileApp||this.keyboardWasVisible;

    if (!focused && (this.toolbarInteracting||this.hasOpenChoice())) return;
    this.host.classList.toggle("compressed-keyboard-open", focused&&realKeyboard);
    this.updateToolbarVisibility();
  };

  private ownsChoiceMenu(menu:Element):boolean {
    const id=menu.getAttribute("data-compressed-choice-anchor");
    const anchor=id?this.host.ownerDocument.getElementById(id):null;
    return !!anchor&&(this.host.contains(anchor)||this.toolbarSlot.contains(anchor));
  }
  private hasOpenChoice():boolean {
    return [...this.host.ownerDocument.querySelectorAll(".compressed-choice-menu")].some(menu=>this.ownsChoiceMenu(menu));
  }
  get inputEngaged(){return this.editorEngaged();}
  private editorEngaged():boolean {
    const active=this.host.ownerDocument.activeElement;
    return this.toolbarInteracting||this.hasOpenChoice()||[this.host,this.toolbarSlot,this.cm.dom].some(surface=>surface.contains(active));
  }
  private readonly beginChoiceInteraction=(event:PointerEvent):void=>{
    const target=event.target instanceof Element?event.target:null;
    if(!target)return;
    const menu=target.closest(".compressed-choice-menu");
    if((menu&&this.ownsChoiceMenu(menu))||(this.host.contains(target)&&target.closest(".compressed-code-header .compressed-choice")))this.beginToolbarInteraction(event);
  };

  private readonly beginToolbarInteraction = (event: PointerEvent): void => {
    clearTimeout(this.toolbarReleaseTimer);
    this.toolbarInteracting = true;
    const target = event.target instanceof Element ? event.target : null;
    // Disabled buttons can receive touch pointerdown even though they never
    // receive click. Cancel their default focus change, including toolbar gaps.
    if (!target?.closest("button") || event.pointerType !== "mouse" || target.closest("button:disabled,button[aria-disabled=true],[data-disabled=true]")) event.preventDefault();
  };

  private readonly keepEditorFocus = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly endToolbarInteraction = (): void => {
    if (!this.toolbarInteracting) return;
    clearTimeout(this.toolbarReleaseTimer);
    // Touch selection changes and the synthesized click may follow pointerup.
    this.toolbarReleaseTimer = setTimeout(() => {
      this.toolbarInteracting = false;
      this.syncKeyboardFocus();
      if (this.settings().format.trigger==="blur" && this.dirtyPath && !this.editorEngaged()) void this.format(false);
    }, 200);
  };

  private readonly queueKeyboardFocus = (): void => {
    queueMicrotask(this.syncKeyboardFocus);
  };

  private readonly keyboardChanged = (): void => {
    const win = this.host.ownerDocument.defaultView;
    const height = Number.parseFloat(win?.getComputedStyle(this.host.ownerDocument.documentElement).getPropertyValue("--keyboard-height") || "0");
    const visible = height > 0;
    if (this.keyboardWasVisible && !visible && this.host.classList.contains("compressed-keyboard-open")&&performance.now()-this.lastKeyboardTap>350) {
      this.hideKeyboard();
    }
    this.host.classList.toggle("compressed-keyboard-inset", visible);
    this.keyboardWasVisible = visible;
    this.syncKeyboardFocus();
  };

  private readonly hideKeyboard = (): void => {
    this.toolbarInteracting = false;
    clearTimeout(this.toolbarReleaseTimer);
    const active = this.host.ownerDocument.activeElement;
    if (active instanceof HTMLElement && (this.host.contains(active) || this.toolbarSlot.contains(active))) active.blur();
    this.host.classList.remove("compressed-keyboard-open");
    this.updateToolbarVisibility();
  };

  private updateToolbarVisibility(): void {
    const keyboard = this.toolbarSlot.classList.contains("compressed-toolbar-keyboard");
    this.toolbarSlot.hidden = !this.settings().toolbar || (keyboard && !this.host.classList.contains("compressed-keyboard-open"));
  }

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
    const doc = this.cm.state.doc;
    const markdown = doc.toString();
    const reason = nativeReason(markdown);
    if (reason || this.failedDoc === doc) {
      this.deactivate();
      if (settings.showFallbackNotice) {
        this.notice.textContent = reason
          ? tr("Using the native editor for " + reasons[reason][0] + ".", "正在使用原生编辑器处理" + reasons[reason][1] + "。")
          : tr("Rich editing is unavailable for this note. The native editor is active.", "此笔记暂不支持富文本编辑，已使用原生编辑器。");
        this.notice.hidden = false;
        this.host.classList.add("compressed-native-fallback");
      }
      return;
    }

    this.notice.hidden = true;
    this.host.classList.remove("compressed-native-fallback");
    this.host.classList.toggle("compressed-readable", settings.readableLineLength);
    this.syncChrome(view, settings);
    const collaboration=this.collaborationFor(path);
    const needsSnapshot = !this.snapshot || this.snapshot.path !== path || this.syncedDoc !== doc || this.snapshot.collaboration!==collaboration;
    if (!needsSnapshot && this.renderedSettings === settings) return;
    if (needsSnapshot) {
      this.snapshot = { path, original: markdown, revision: ++this.revision, collaboration };
      this.syncedDoc = doc;
    }
    const snapshot = this.snapshot;
    if (!snapshot) return;
    if (!this.root) this.root = createRoot(this.mount);
    this.renderedSettings = settings;
    const becameRich=!this.richActive;
    this.host.classList.add("compressed-editor-active");
    if(becameRich||needsSnapshot)this.richReady();
    this.root.render(
      <RichEditor
        key={snapshot.revision}
        app={this.app}
        view={view}
        path={path}
        source={snapshot.original}
        settings={settings}
        collaboration={collaboration}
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
      />,
    );
  }

  private accept(snapshot: Snapshot, markdown: string, initial: boolean): void {
    if (this.snapshot !== snapshot || this.syncedDoc !== this.cm.state.doc ||
      this.owner?.file?.path !== snapshot.path || this.failedDoc === this.cm.state.doc) return;
    // Initial replay can contain intermediate remote versions. Do not
    // change the backing Markdown until the complete room has been verified.
    if(snapshot.collaboration&&!snapshot.collaboration.editable)return;
    if (initial && !snapshot.collaboration) {
      snapshot.format = preserveFormatting(snapshot.original, markdown);
      return;
    }
    const previous = this.cm.state.doc.toString();
    const format = snapshot.format ??= preserveFormatting(snapshot.original, snapshot.original.trimEnd());
    const next = snapshot.collaboration?(markdown.trimEnd()?markdown.trimEnd()+"\n":""):format(markdown);
    if(snapshot.collaboration)snapshot.collaboration.recordProjection(next);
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
    if (!view || !file || (!interactive && this.collaborating(file.path)) || view.getMode() !== "source" || this.cm.state.readOnly || this.destroyed) return;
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
      if (!isCurrent() || this.cm.state.doc !== doc || (!interactive&&this.editorEngaged())) return;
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
      if (!this.editorEngaged()) void this.format(false);
    });
  };

  private syncChrome(view: MarkdownView, settings: EditorSettings): void {
    const visible = (element: HTMLElement) => element.ownerDocument.defaultView?.getComputedStyle(element).display !== "none";
    if (this.inlineTitle && !visible(this.inlineTitle.element)) this.restoreTitle();
    const title = this.cm.dom.querySelector<HTMLElement>(".cm-sizer > .inline-title");
    if (title?.parentElement && visible(title)) {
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
    const body = this.host.ownerDocument.body;
    const phone = Platform.isPhone || body.classList.contains("is-phone");
    const mobile = Platform.isMobile || body.classList.contains("is-mobile");
    const keyboard = mobile && settings.mobileToolbarPosition === "keyboard";
    this.toolbarSlot.classList.toggle("compressed-toolbar-keyboard", keyboard);
    this.host.classList.toggle("compressed-keyboard-position", keyboard);
    this.dismissKeyboard.hidden = !keyboard;
    if (showsHeader) {
      header.classList.add("compressed-view-header");
      header.classList.toggle("compressed-has-inline-title", Boolean(this.inlineTitle));
    } else {
      header?.classList.remove("compressed-view-header", "compressed-has-inline-title");
    }
    // Keep the phone toolbar between the native controls when the inline title is in the note.
    if (keyboard) {
      if (this.toolbarSlot.parentElement !== this.host || this.toolbarSlot !== this.host.lastElementChild) this.host.append(this.toolbarSlot);
    } else if (showsHeader && (!phone || this.inlineTitle)) {
      if (this.toolbarSlot.nextElementSibling !== actions) actions.before(this.toolbarSlot);
    } else if (this.toolbarSlot.parentElement !== this.host || this.toolbarSlot !== this.host.firstElementChild) {
      this.host.prepend(this.toolbarSlot);
    }
    if (this.host.classList.contains("compressed-editor-active")) this.syncKeyboardFocus();
    else this.updateToolbarVisibility();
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
    this.toolbarInteracting = false;
    clearTimeout(this.toolbarReleaseTimer);
    this.toolbarSlot.remove();
    this.host.classList.remove("compressed-editor-active", "compressed-keyboard-open", "compressed-keyboard-position", "compressed-native-fallback", "compressed-keyboard-inset");
    this.notice.hidden = true;
    if (root) queueMicrotask(() => root.unmount());
  }

  destroy(): void {
    this.destroyed = true;
    this.disposeMobileTap();
    this.chromeObserver.disconnect();
    this.keyboardObserver.disconnect();
    this.host.ownerDocument.defaultView?.visualViewport?.removeEventListener("resize", this.keyboardChanged);
    for (const surface of [this.host, this.toolbarSlot]) {
      surface.removeEventListener("focusin", this.syncKeyboardFocus);
      surface.removeEventListener("focusout", this.queueKeyboardFocus);
    }
    this.dismissKeyboard.removeEventListener("click", this.hideKeyboard);
    this.toolbarSlot.removeEventListener("pointerdown", this.beginToolbarInteraction, true);
    this.toolbarSlot.removeEventListener("mousedown", this.keepEditorFocus, true);
    this.host.ownerDocument.removeEventListener("pointerdown", this.beginChoiceInteraction, true);
    this.host.ownerDocument.removeEventListener("pointerup", this.endToolbarInteraction, true);
    this.host.ownerDocument.removeEventListener("pointercancel", this.endToolbarInteraction, true);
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

export function editorExtension(app: App, getSettings: () => EditorSettings, instances: Set<NoteEditor>, collaborating: (path: string) => boolean, collaborationFor:(path:string)=>CollaborationSession|undefined,richReady:()=>void) {
  return ViewPlugin.define(cm => new NoteEditor(cm, app, getSettings, instances, collaborating,collaborationFor,richReady));
}
