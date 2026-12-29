import {domInstance} from "./dom-types";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {installMobileEditorTap} from "./mobile-editor-tap";
import { Transaction, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { MarkdownView, Notice, Platform, setIcon, editorInfoField, editorLivePreviewField, type App } from "obsidian";
import { createRoot, type Root } from "react-dom/client";
import { nativeReason, textChange, type NativeReason } from "./compatibility";
import { preserveFormatting } from "./markdown-format";
import { editorChanges } from "./sync-text";
import { RichEditor } from "./rich-editor";
import {ToolbarCommandEditor} from "./toolbar-command-editor";
import {registeredCommand,executeRegisteredGlobalCommand} from "./toolbar-commands";
import type {DraftBridge} from "./collaboration-draft";
import {MarkdownCollaborationBridge,type MarkdownEditorPort} from "./collaboration-markdown-bridge";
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
};

interface Snapshot {
  path: string;
  original: string;
  format?: (markdown: string) => string;
  revision: number;
}

interface RenderSurface {
  snapshot: Snapshot;
  element: HTMLElement;
  toolbar: HTMLElement;
  root: Root;
  settings?: EditorSettings;
  collaboration?: CollaborationSession;
  ready: boolean;
  failed?: boolean;
  blankChecked?: boolean;
  contentEl?: HTMLElement;
  projection?: string;
  baseline?:string;
  bridge?:DraftBridge;
  observer?: MutationObserver;
}
let labelCount = 0;

export class NoteEditor {
  private readonly host: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly mount: HTMLElement;
  private readonly titleSlot: HTMLElement;
  private readonly toolbarSlot: HTMLElement;
  private readonly dismissKeyboard: HTMLButtonElement;
  private keyboardWasVisible = false;
  private lastKeyboardTap=0;
  private scrollRestoreFrame?: number;
  private savedScrollTop = 0;
  private savedScrollPath: string | undefined;
  private chromeDirty = true;
  private lastChromeView: MarkdownView | undefined;
  private lastChromeSettings: EditorSettings | undefined;
  private disposeMobileTap:()=>void;
  private toolbarInteracting = false;
  private toolbarReleaseTimer: ReturnType<typeof scheduleTimeout> | undefined;
  private readonly keyboardObserver: MutationObserver;
  private readonly contentLabel: HTMLElement;
  private readonly toolbarLabel: HTMLElement;
  private header: HTMLElement | undefined;
  private readonly chromeObserver: MutationObserver;
  private inlineTitle: { element: HTMLElement; parent: HTMLElement; next: ChildNode | null } | undefined;
  private activeSurface?: RenderSurface;
  private snapshot: Snapshot | undefined;
  private syncedDoc: Text | undefined;
  private failedDoc: Text | undefined;
  private checkedDoc?:Text;
  private checkedReason?:NativeReason;
  private writing = false;
  private queued = false;
  private destroyed = false;
  private revision = 0;
  private dirtyPath: string | undefined;
  private formattingDoc: Text | undefined;
  private collabBridge?: MarkdownCollaborationBridge;
  private hostComposing = false;
  private collabSession?: CollaborationSession;
  private collabPath?: string;
  private patchingRich = false;

  constructor(
    private readonly cm: EditorView,
    private readonly app: App,
    private readonly settings: () => EditorSettings,
    private readonly instances: Set<NoteEditor>,
    private readonly collaborating: (path: string) => boolean,
    private readonly collaborationFor:(path:string)=>CollaborationSession|undefined,
    private readonly richReady:()=>void,
    private readonly editTags:(view:MarkdownView,path:string)=>void,
  ) {
    const document = cm.dom.ownerDocument;
    this.host = document.createElement("div");
    this.host.className = "compressed-editor-host";
    this.cm.dom.classList.remove("cw-native-ready");
    this.mount = document.createElement("div");
    this.mount.className = "compressed-editor-mount";
    const scroll = document.createElement("div");
    scroll.className = "compressed-note-scroll";
    this.scroller = scroll;
    scroll.addEventListener("scroll", this.recordScroll, { passive: true });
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
    this.host.addEventListener("compositionstart", this.startHostComposition, true);
    this.host.addEventListener("compositionend", this.flushCollabRichSync, true);
    this.disposeMobileTap=installMobileEditorTap(this.host,this.mount,
      ()=>Platform.isMobile||document.body.classList.contains("is-mobile"),
      ()=>this.keyboardWasVisible,()=>Platform.isMobileApp,()=>{this.lastKeyboardTap=performance.now();this.activate();this.syncKeyboardFocus();});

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
      this.chromeDirty = true;
      this.schedule();
    });
    this.chromeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    instances.add(this);
    this.keyboardChanged();
    this.schedule();
  }

  private readonly recordScroll = (): void => {
    const path = this.snapshot?.path;
    if (path && this.richActive) {
      this.savedScrollPath = path;
      this.savedScrollTop = this.scroller.scrollTop;
    }
  };
  private restoreScroll(top: number): void {
    if (top <= 0) return;
    this.scroller.scrollTop = top;
    const win = this.host.ownerDocument.defaultView;
    if (!win) return;
    if (this.scrollRestoreFrame !== undefined) win.cancelAnimationFrame(this.scrollRestoreFrame);
    this.scrollRestoreFrame = win.requestAnimationFrame(() => {
      this.scrollRestoreFrame = undefined;
      if (!this.destroyed && this.richActive && Math.abs(this.scroller.scrollTop - top) > 1) {
        this.scroller.scrollTop = top;
      }
    });
  }
  private surfaceContent(surface: RenderSurface): HTMLElement | undefined {
    if (surface.contentEl?.isConnected) return surface.contentEl;
    surface.contentEl = surface.element.querySelector<HTMLElement>(".compressed-note-content") ?? undefined;
    return surface.contentEl;
  }
  private hasVisibleContent(el: HTMLElement): boolean {
    if (el.textContent?.trim()) return true;
    return Boolean(el.querySelector("img,video,audio,iframe,canvas,table,hr,pre,code,[data-lexical-decorator],.compressed-attachment-preview"));
  }

  get richActive(){return this.host.classList.contains("compressed-editor-active");}
  get collaborationReady():boolean{
    const view=this.owner;
    return Boolean(view?.file&&view.getMode()==="source"&&!this.destroyed&&!this.cm.state.readOnly);
  }
  get countDoc(): Text { return this.cm.state.doc; }
  get countMarkdown(){return this.cm.state.doc.toString();}
  get countSelection(){
    const selection=this.host.ownerDocument.getSelection();
    if(!selection||selection.isCollapsed||!selection.anchorNode||!selection.focusNode)return "";
    const surface=this.activeSurface?this.surfaceContent(this.activeSurface):undefined;
    return surface&&surface.contains(selection.anchorNode)&&surface.contains(selection.focusNode)?selection.toString():"";
  }
  get owner(): MarkdownView | undefined {
    const info = this.cm.state.field(editorInfoField, false);
    return info instanceof MarkdownView ? info : undefined;
  }

  /** Agent-reviewed changes use the same rich-text/CRDT writer as human
   * input. Writing the backing CodeMirror buffer directly would abort an
   * active room and could destroy remote edits. */
  applyAgentEdit(previous:string,next:string,propertyEdit=false):boolean {
    const view=this.owner,path=view?.file?.path;
    if(!view||!path||view.getMode()!=="source"||this.destroyed||this.cm.state.readOnly||this.cm.composing||this.cm.compositionStarted||this.cm.state.doc.toString()!==previous)return false;
    const session=this.collaborationFor(path);
    if(this.collaborating(path)){
      if(!session||!session.adopted||!session.editable||session.closing||!this.collabBridge||(this.richActive&&this.inputEngaged))return false;
      return this.collabBridge.handleAgentOrPropertyEdit(previous,next);
    }
    if(this.richActive&&this.editorEngaged())return false;
    const changes=propertyEdit?[textChange(previous,next)]:editorChanges(previous,next)??[textChange(previous,next)];
    // Native Live Preview protects frontmatter from ordinary editing transactions.
    // Explicit property operations have already validated the current source and
    // preserve the body, so apply the exact patch without those input filters.
    this.cm.dispatch({changes,userEvent:propertyEdit?"input.properties":"input.agent",...(propertyEdit?{filter:false}:{})});
    return this.cm.state.doc.toString()===next;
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
    if (!this.writing && !this.richActive && update.docChanged && this.collabBridge) {
      this.collabBridge.handleNativeChange(update.state.doc.toString());
    }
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
    const editable=domInstance(active,HTMLElement)&&(active.isContentEditable||active.matches("input:not([readonly]):not([disabled]),textarea:not([readonly]):not([disabled])"));
    const focused = (editable&&!!this.activeSurface?.element.contains(active)) || this.toolbarSlot.contains(active);
    if (!focused && (this.toolbarInteracting||this.hasOpenChoice())) return;
    // The keyboard inset is a layout hint, not proof of focus or input.
    // Some mobile hosts report zero, even while the keyboard is visible.
    this.host.classList.toggle("compressed-keyboard-open", focused);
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
  get inputEngaged(){
    const active=this.host.ownerDocument.activeElement;
    return this.toolbarInteracting||this.hasOpenChoice()||!!this.activeSurface?.element.contains(active)||this.toolbarSlot.contains(active)||this.lastKeyboardTap>0&&performance.now()-this.lastKeyboardTap<500;
  }
  private editorEngaged():boolean {
    const active=this.host.ownerDocument.activeElement;
    return this.inputEngaged||[this.host,this.cm.dom].some(surface=>surface.contains(active));
  }
  private readonly beginChoiceInteraction=(event:PointerEvent):void=>{
    const target=domInstance(event.target,Element)?event.target:null;
    if(!target)return;
    const menu=target.closest(".compressed-choice-menu");
    if((menu&&this.ownsChoiceMenu(menu))||(this.host.contains(target)&&target.closest(".compressed-code-header .compressed-choice")))this.beginToolbarInteraction(event);
  };

  private readonly beginToolbarInteraction = (event: PointerEvent): void => {
    cancelTimeout(this.toolbarReleaseTimer);
    this.toolbarInteracting = true;
    const target = domInstance(event.target,Element) ? event.target : null;
    // Disabled buttons can receive touch pointerdown even though they never
    // receive click. Cancel their default focus change, including toolbar gaps.
    if (!target?.closest("button") || event.pointerType !== "mouse" || target.closest("button:disabled,button[aria-disabled=true],[data-disabled=true]")) event.preventDefault();
  };

  private readonly keepEditorFocus = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly startHostComposition = (): void => {
    this.hostComposing = true;
  };

  private readonly flushCollabRichSync = (): void => {
    this.hostComposing = false;
    this.collabBridge?.flushDeferredRichSync();
  };

  private readonly endToolbarInteraction = (): void => {
    if (!this.toolbarInteracting) return;
    cancelTimeout(this.toolbarReleaseTimer);
    // Touch selection changes and the synthesized click may follow pointerup.
    this.toolbarReleaseTimer = scheduleTimeout(() => {
      this.toolbarInteracting = false;
      this.syncKeyboardFocus();
      this.collabBridge?.flushDeferredRichSync();
      if (this.settings().format.trigger==="blur" && this.dirtyPath && !this.editorEngaged()) void this.format(false);
    }, 200);
  };

  private readonly queueKeyboardFocus = (): void => {
    queueMicrotask(()=>{this.syncKeyboardFocus();this.collabBridge?.flushDeferredRichSync();});
  };

  private readonly keyboardChanged = (): void => {
    const doc = this.host.ownerDocument;
    const mobile = Platform.isMobile || doc.body.classList.contains("is-mobile");
    if (!mobile) {
      if (this.keyboardWasVisible) {
        this.keyboardWasVisible = false;
        this.host.classList.remove("compressed-keyboard-inset");
        this.syncKeyboardFocus();
      }
      return;
    }
    const win = doc.defaultView;
    const height = Number.parseFloat(win?.getComputedStyle(doc.documentElement).getPropertyValue("--keyboard-height") || "0");
    const visible = height > 0;
    if (visible === this.keyboardWasVisible) return;
    // Native dismissal may briefly report zero during resize/rotation.
    // Never blur an editor just because the reported keyboard inset changed.
    // Explicit dismissal and genuine focusout are handled separately.
    this.host.classList.toggle("compressed-keyboard-inset", visible);
    this.keyboardWasVisible = visible;
    this.syncKeyboardFocus();
  };

  private readonly hideKeyboard = (): void => {
    this.toolbarInteracting = false;
    cancelTimeout(this.toolbarReleaseTimer);
    const active = this.host.ownerDocument.activeElement;
    if (domInstance(active,HTMLElement) && (this.host.contains(active) || this.toolbarSlot.contains(active))) active.blur();
    this.host.classList.remove("compressed-keyboard-open");
    this.updateToolbarVisibility();
    this.collabBridge?.flushDeferredRichSync();
  };

  private updateToolbarVisibility(): void {
    const keyboard = this.toolbarSlot.classList.contains("compressed-toolbar-keyboard");
    this.toolbarSlot.hidden = !this.settings().toolbar || (keyboard && !this.host.classList.contains("compressed-keyboard-open"));
  }

  private readonly activate = (): void => {
    const view = this.owner;
    if (view && this.app.workspace.getMostRecentLeaf() !== view.leaf) {
      this.app.workspace.setActiveLeaf(view.leaf, { focus: false });
    }
  };

  private isEnabled(view: MarkdownView, settings: EditorSettings): boolean {
    return settings.enabled && view.getMode() === "source" && !this.cm.state.readOnly &&
      (settings.replaceSourceMode || this.cm.state.field(editorLivePreviewField, false) === true);
  }

  private syncCollaboration(path: string, doc: Text): void {
    const session = this.collaborationFor(path);
    if (this.collabSession && (this.collabSession !== session || this.collabPath !== path)) {
      this.detachCollaboration();
    }
    if (session && this.collabSession !== session) {
      const initialBase = this.snapshot?.path === path ? this.snapshot.original : doc.toString();
      const bridge = new MarkdownCollaborationBridge(session, this.createCollabPort(), initialBase, (fn, ms) => {
        const timer = scheduleTimeout(fn, ms);
        return () => cancelTimeout(timer);
      });
      this.collabSession = session;
      this.collabPath = path;
      this.collabBridge = bridge;
      bridge.attach();
      if (this.activeSurface?.ready && this.activeSurface.projection !== undefined) {
        bridge.handleRichInit(this.activeSurface.projection);
      }
      if (!session.started) {
        void session.start(initialBase, () => this.schedule());
      }
    }
  }

  private createCollabPort(): MarkdownEditorPort {
    return {
      getBackingMarkdown: () => this.cm.state.doc.toString(),
      writeBackingMarkdown: (expected, next) => {
        if (this.destroyed || this.cm.state.readOnly || this.cm.state.doc.toString() !== expected) return false;
        if (expected === next) return true;
        const changes = editorChanges(expected, next) ?? [textChange(expected, next)];
        this.writing = true;
        try {
          this.cm.dispatch({ changes, annotations: Transaction.addToHistory.of(false), filter: false });
        } finally {
          this.writing = false;
        }
        return this.cm.state.doc.toString() === next;
      },
      isRichActive: () => this.richActive && Boolean(this.activeSurface?.ready && this.activeSurface.bridge),
      canMirrorRich: () => Boolean(
        this.activeSurface?.ready &&
        this.activeSurface.bridge &&
        !this.toolbarInteracting &&
        !this.hasOpenChoice() &&
        !this.cm.composing &&
        !this.cm.compositionStarted &&
        !this.hostComposing &&
        this.activeSurface.bridge.canMirror(),
      ),
      getRichMarkdown: () => this.activeSurface?.bridge?.markdown(),
      patchRichMarkdown: (expected, next) => {
        const surface = this.activeSurface;
        const bridge = surface?.bridge;
        if (!surface || !bridge) return undefined;
        this.patchingRich = true;
        try {
          const after = bridge.patch(expected, next, true);
          if (after !== undefined) surface.projection = after;
          return after;
        } finally {
          this.patchingRich = false;
        }
      },
      onNeedNativeFallback: () => {
        this.schedule();
      },
      onRichPatchError: (_md, error) => {
        console.warn("Compressed Obsidian: collaborative rich patch failed; falling back to native editor", error);
        this.failedDoc = this.cm.state.doc;
        this.schedule();
      },
    };
  }

  private refresh(): void {
    const view = this.owner;
    const path = view?.file?.path;
    const settings = this.settings();
    if (!view || !path || view.getMode() !== "source" || this.cm.state.readOnly) {
      this.detachCollaboration();
      this.deactivateRich();
      this.cm.dom.classList.add("cw-native-ready");
      this.host.remove();
      return;
    }

    this.syncCollaboration(path, this.cm.state.doc);

    if (!this.cm.dom.parentElement || !this.isEnabled(view, settings)) {
      this.deactivateRich();
      this.cm.dom.classList.add("cw-native-ready");
      this.host.remove();
      return;
    }

    if (this.host.nextElementSibling !== this.cm.dom) this.cm.dom.before(this.host);
    const doc = this.cm.state.doc;
    let markdown: string | undefined;
    // A native view refresh can replace the immutable Text instance
    // without changing its contents. Do not tear down a focused editor
    // or its CRDT session just because the backing object was recreated.
    if (this.snapshot?.path === path && this.syncedDoc && this.syncedDoc !== doc && this.syncedDoc.eq(doc)) this.syncedDoc = doc;
    if (this.checkedDoc !== doc) {
      markdown = doc.toString();
      this.checkedDoc = doc;
      this.checkedReason = nativeReason(markdown);
    }
    const reason = this.checkedReason;
    if (reason || this.failedDoc === doc) {
      this.deactivateRich();
      this.cm.dom.classList.add("cw-native-ready");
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
    this.cm.dom.classList.remove("cw-native-ready");
    this.host.classList.remove("compressed-native-fallback");
    this.host.classList.toggle("compressed-readable", settings.readableLineLength);
    // A new CodeMirror document while a CRDT is bound in rich mode is not a CRDT edit.
    if (this.richActive && this.collabSession && this.syncedDoc && this.syncedDoc !== doc) {
      if (doc.toString() === this.collabSession.markdown) {
        this.syncedDoc = doc;
      } else {
        this.collabSession.abort("The backing Markdown changed outside collaboration.", true);
        this.detachCollaboration();
      }
    }
    if (!this.activeSurface || this.snapshot?.path !== path || this.syncedDoc !== doc) {
      const samePath = this.snapshot?.path === path;
      const prevTop = samePath && this.richActive ? this.scroller.scrollTop : samePath && this.savedScrollPath === path ? this.savedScrollTop : 0;
      this.dropActive();
      this.savedScrollPath = path;
      this.savedScrollTop = prevTop;
      this.snapshot = { path, original: markdown ?? doc.toString(), revision: ++this.revision };
      this.syncedDoc = doc;
      this.chromeDirty = true;
      this.activeSurface = this.createSurface(this.snapshot);
    }
    const active = this.activeSurface;
    const activeContent = active.ready ? this.surfaceContent(active) : undefined;
    if (active.failed || (active.ready && !activeContent)) {
      if (this.collabSession) this.collabSession.abort("Rich editor root was removed.", true);
      this.failedDoc = doc;
      this.schedule();
      return;
    }
    if (active.ready && activeContent && active.snapshot.original.trim().length > 0 && !this.collabSession && active.baseline !== undefined && !active.blankChecked) {
      active.blankChecked = true;
      if (!this.hasVisibleContent(activeContent)) {
        active.failed = true;
        this.failedDoc = doc;
        console.warn("Compressed Obsidian: Rich editor produced empty content for non-empty note; falling back to native editor.");
        this.schedule();
        return;
      }
    }
    this.renderSurface(active, view, settings, this.collabSession);
    if (active.ready) {
      const becameRich = !this.richActive;
      this.showSurface(view, settings);
      if (becameRich && this.savedScrollPath === path && this.savedScrollTop > 0) {
        this.restoreScroll(this.savedScrollTop);
      }
    }
  }

  private async runToolbarCommand(surface:RenderSurface,view:MarkdownView,id:string){
    const command=registeredCommand(this.app,id);if(!command)return;
    const current=()=>!this.destroyed&&this.activeSurface===surface&&this.owner===view&&view.file?.path===surface.snapshot.path&&view.getMode()==="source";
    if(!current())return;
    this.activate();
    try{
      if(!command.editorCallback&&!command.editorCheckCallback){
        if(!executeRegisteredGlobalCommand(this.app,id))new Notice(tr("Command unavailable","命令当前不可用"));
        return;
      }
      const bridge=surface.bridge,before=this.cm.state.doc.toString();
      const range=bridge?.sourceSelection?.(before);
      if(!bridge||!range)throw Error(tr("Place the cursor in the note text, or use the native editor for this command.","请将光标置于笔记正文，或在原生编辑器中执行此命令。"));
      const editor=new ToolbarCommandEditor(before,range.anchor,range.head);
      const context=new Proxy(view,{get(target,key){if(key==="editor")return editor;const value:unknown=Reflect.get(target,key,target);return typeof value==="function"?(value as (...args:unknown[])=>unknown).bind(target):value;}});
      let next:string;
      try{
        if(command.editorCheckCallback){
          if(!command.editorCheckCallback(true,editor,context)){new Notice(tr("Command unavailable","命令当前不可用"));return;}
          await Promise.resolve(command.editorCheckCallback(false,editor,context));
        }else await Promise.resolve(command.editorCallback!(editor,context));
      }finally{next=editor.finish();}
      const selection=editor.offsets();
      if(!current()||this.cm.state.doc.toString()!==before)throw Error(tr("The note changed during the command. Try again.","命令执行期间笔记已变化，请重试。"));
      if(next!==before){
        if(nativeReason(next)){
          // Some registered commands introduce syntax intentionally handled
          // by the native editor. Never bypass an active collaborative room.
          if(this.collaborating(surface.snapshot.path))throw Error(tr("This command needs native Markdown editing.","此命令需要原生 Markdown 编辑模式。"));
          this.cm.dispatch({changes:textChange(before,next),selection:{anchor:selection.anchor,head:selection.head},userEvent:"input.command"});
          this.cm.focus();return;
        }
        let result:string|undefined;
        this.patchingRich=true;
        try{result=bridge.patch(bridge.markdown(),next,false);}
        finally{this.patchingRich=false;}
        if(result===undefined)throw Error(tr("The command could not be applied to rich text.","无法将命令修改应用到富文本。"));
        surface.projection=result;
        if(this.collabBridge)this.collabBridge.handleRichChange(result);
        else this.accept(surface.snapshot,result,false);
      }
      if(current()){
        bridge.restoreSourceSelection?.(next,selection);
        surface.element.querySelector<HTMLElement>(".compressed-note-content")?.focus({preventScroll:true});
      }
    }catch(error){new Notice(error instanceof Error?error.message:String(error),5000);}
  }

  private createSurface(snapshot:Snapshot):RenderSurface{
    const doc=this.host.ownerDocument;
    const element=doc.createElement("div"),toolbar=doc.createElement("div");
    element.className="compressed-editor-surface";
    toolbar.className="compressed-toolbar-surface";
    this.mount.append(element);this.toolbarSlot.insertBefore(toolbar,this.dismissKeyboard);
    const surface:RenderSurface={snapshot,element,toolbar,root:createRoot(element),ready:false};
    surface.observer=new MutationObserver(()=>{
      if(this.activeSurface===surface&&surface.ready&&!this.surfaceContent(surface))this.schedule();
    });
    surface.observer.observe(element,{childList:true,subtree:true});
    return surface;
  }
  private renderSurface(surface:RenderSurface,view:MarkdownView,settings:EditorSettings,collaboration?:CollaborationSession){
    if(surface.settings===settings&&surface.collaboration===collaboration)return;
    surface.settings=settings;
    surface.collaboration=collaboration;
    const snapshot=surface.snapshot;
    const current=()=>!this.destroyed&&this.activeSurface===surface&&this.owner?.file?.path===snapshot.path;
    surface.root.render(
      <RichEditor
        key={snapshot.revision}
        app={this.app}
        view={view}
        path={snapshot.path}
        source={snapshot.original}
        settings={settings}
        collaboration={collaboration}
        autoSpacing={this.autoSpacing}
        overlay={surface.element}
        toolbarHost={surface.toolbar}
        contentLabelId={this.contentLabel.id}
        toolbarLabelId={this.toolbarLabel.id}
        onEditTags={()=>{if(current()&&view.getMode()==="source")this.editTags(view,snapshot.path);}}
        onToolbarCommand={id=>{if(current()&&this.activeSurface===surface)void this.runToolbarCommand(surface,view,id);}}
        onReady={bridge=>{if(current()){surface.bridge=bridge;if(!surface.ready){surface.ready=true;this.schedule();}}}}
        onChange={(value,initial)=>{
          if(!current())return;
          surface.projection=value;
          if(this.patchingRich)return;
          if(this.collabBridge){
            if(initial){
              surface.baseline=value.replace(/\r\n?/g,"\n").trimEnd();
              if(snapshot.original.trim().length>0&&!value.trim())this.schedule();
              this.collabBridge.handleRichInit(value);
            }else{
              this.collabBridge.handleRichChange(value);
            }
            return;
          }
          if(initial){
            surface.baseline=value.replace(/\r\n?/g,"\n").trimEnd();
            if(snapshot.original.trim().length>0&&!value.trim())this.schedule();
          }
          this.accept(snapshot,value,initial);
        }}
        onError={error=>{
          if(!current())return;
          surface.failed=true;
          console.warn("Compressed Obsidian: Markdown is unavailable in the rich editor",error);
          if(this.snapshot===snapshot&&(this.syncedDoc===this.cm.state.doc||this.syncedDoc?.eq(this.cm.state.doc))){
            this.failedDoc=this.cm.state.doc;this.schedule();
          }
        }}
      />,
    );
  }
  private showSurface(view:MarkdownView,settings:EditorSettings){
    const becameRich=!this.richActive;
    this.host.classList.add("compressed-editor-active");
    if(becameRich||this.chromeDirty||this.lastChromeView!==view||this.lastChromeSettings!==settings){
      this.chromeDirty=false;
      this.lastChromeView=view;
      this.lastChromeSettings=settings;
      this.syncChrome(view,settings);
    }
    if(becameRich)this.richReady();
  }
  private destroySurface(surface:RenderSurface){
    surface.observer?.disconnect();
    surface.element.remove();surface.toolbar.remove();
    // Each React root owns a distinct container and portal. Delayed cleanup
    // of a previous mode/file can never clear the next editor's DOM.
    queueMicrotask(()=>surface.root.unmount());
  }
  private dropActive(){
    const active=this.activeSurface;this.activeSurface=undefined;
    if(active)this.destroySurface(active);
    this.host.classList.remove("compressed-editor-active","compressed-keyboard-open");
    this.restoreTitle();
    this.header?.classList.remove("compressed-view-header","compressed-has-inline-title");this.header=undefined;
    this.toolbarSlot.hidden=true;
  }
  private detachCollaboration(){
    const bridge=this.collabBridge;
    const session=this.collabSession;
    this.collabBridge=undefined;
    this.collabSession=undefined;
    this.collabPath=undefined;
    bridge?.dispose();
    if(session&&!session.closing){
      if(session.initialized||session.hasMergedDraft)session.detach();
      else session.dispose();
    }
  }

  private accept(snapshot: Snapshot, markdown: string, initial: boolean): void {
    if (this.snapshot !== snapshot || this.syncedDoc !== this.cm.state.doc ||
      this.owner?.file?.path !== snapshot.path || this.failedDoc === this.cm.state.doc || this.collabBridge) return;
    if (initial) {
      snapshot.format = preserveFormatting(snapshot.original, markdown);
      return;
    }
    const previous = this.cm.state.doc.toString();
    const next = (snapshot.format ??= preserveFormatting(snapshot.original, snapshot.original.trimEnd()))(markdown);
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

  private deactivateRich(): void {
    this.snapshot = undefined;
    this.syncedDoc = undefined;
    this.dropActive();
    this.restoreTitle();
    this.header?.classList.remove("compressed-view-header", "compressed-has-inline-title");
    this.header = undefined;
    this.toolbarInteracting = false;
    this.hostComposing = false;
    cancelTimeout(this.toolbarReleaseTimer);
    this.toolbarSlot.remove();
    this.host.classList.remove("compressed-editor-active", "compressed-keyboard-open", "compressed-keyboard-position", "compressed-native-fallback", "compressed-keyboard-inset");
    this.notice.hidden = true;
  }

  destroy(): void {
    this.destroyed = true;
    this.checkedDoc=undefined;
    this.disposeMobileTap();
    if(this.scrollRestoreFrame!==undefined){this.host.ownerDocument.defaultView?.cancelAnimationFrame(this.scrollRestoreFrame);this.scrollRestoreFrame=undefined;}
    this.scroller.removeEventListener("scroll",this.recordScroll);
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
    this.host.removeEventListener("compositionstart", this.startHostComposition, true);
    this.host.removeEventListener("compositionend", this.flushCollabRichSync, true);
    this.detachCollaboration();
    this.deactivateRich();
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

export function editorExtension(app: App, getSettings: () => EditorSettings, instances: Set<NoteEditor>, collaborating: (path: string) => boolean, collaborationFor:(path:string)=>CollaborationSession|undefined,richReady:()=>void,editTags:(view:MarkdownView,path:string)=>void) {
  return ViewPlugin.define(cm => new NoteEditor(cm, app, getSettings, instances, collaborating,collaborationFor,richReady,editTags));
}
