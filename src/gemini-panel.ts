import {
  Component,
  DropdownComponent,
  ItemView,
  MarkdownView,
  Notice,
  Platform,
  TFile,
  WorkspaceLeaf,
  getLanguage,
  setIcon,
  setTooltip,
  type App,
  type Plugin,
} from "obsidian";
import {
  GEMINI_EPHEMERAL_PARTITION,
  GEMINI_PRESETS,
  GEMINI_PARTITION,
  buildGeminiPrompt,
  buildWebviewInjectScript,
  clampZoomFactor,
  extractSyncVaultId,
  resolveGeminiUrl,
  validateWebAiUrl,
  type GeminiNoteAction,
  type GeminiPresetId,
  type GeminiSettings,
} from "./gemini-config";
import { observeDocuments } from "./workspace-documents";
import { workspaceStore } from "./workspace-store";
import { tr } from "./settings";

export const GEMINI_VIEW = "compressed-gemini-web";

interface WebviewLoadFailEvent extends Event {
  errorCode?: number;
  errorDescription?: string;
  validatedURL?: string;
  isMainFrame?: boolean;
}

interface WebviewElement extends HTMLElement {
  src: string;
  partition?: string;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  loadURL?: (url: string) => Promise<void>;
  getURL?: () => string;
  setZoomFactor?: (factor: number) => void;
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
}

export interface GeminiNoteContext {
  file?: TFile;
  title: string;
  path: string;
  selection: string;
  vaultId?: string;
  liveCollab: boolean;
}

const isZh = () => getLanguage().startsWith("zh");
const langCode = (): "en" | "zh" => (isZh() ? "zh" : "en");
const presetLabel = (id: GeminiPresetId) => (isZh() ? GEMINI_PRESETS[id].labelZh : GEMINI_PRESETS[id].labelEn);
const canUseWebview = (doc: Document) => !Platform.isMobile && !doc.body.classList.contains("is-mobile");
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function openExternalUrl(rawUrl: string): void {
  let safeUrl: string;
  try {
    safeUrl = validateWebAiUrl(rawUrl);
  } catch (error) {
    new Notice(errorText(error), 6000);
    return;
  }
  if (!safeUrl) return;
  window.open(safeUrl, "_blank", "noopener,noreferrer");
}

function actionForPromptMode(mode: GeminiSettings["promptMode"]): GeminiNoteAction {
  if (mode === "selection") return "selection";
  if (mode === "full-note") return "full-note";
  return "note-ref";
}

function makeIconButton(
  parent: HTMLElement,
  icon: string,
  tooltip: string,
  onClick: () => void,
  cls = "cw-gemini-icon-btn",
): HTMLButtonElement {
  const button = parent.createEl("button", { cls, attr: { type: "button", "aria-label": tooltip } });
  setIcon(button, icon);
  setTooltip(button, tooltip, { placement: "bottom" });
  button.addEventListener("click", onClick);
  return button;
}

export class GeminiPanel extends Component {
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  private enabled: boolean;
  private activeFile?: TFile;
  private selection = "";
  private opening?: Promise<WorkspaceLeaf | undefined>;

  constructor(
    plugin: Plugin,
    readonly app: App,
    private readonly getSettings: () => GeminiSettings,
    private readonly saveSettings: (next: GeminiSettings) => Promise<void>,
    private readonly getSyncUrl: () => string,
    private readonly isCollaborating: (path: string) => boolean,
    private readonly openSettings: () => Promise<void> | void,
  ) {
    super();
    this.enabled = getSettings().enabled;
    plugin.registerView(GEMINI_VIEW, leaf => new GeminiWebView(leaf, this));
  }

  get settings(): GeminiSettings {
    return this.getSettings();
  }

  get isEnabled(): boolean {
    return this.enabled && !this.disposed;
  }

  onload(): void {
    this.registerEvent(this.app.workspace.on("file-open", file => this.trackFile(file ?? undefined)));
    this.registerEvent(this.app.workspace.on("active-leaf-change", leaf => {
      if (leaf?.view instanceof MarkdownView && leaf.view.file) this.trackFile(leaf.view.file);
    }));
    observeDocuments(this, this.app, doc => {
      doc.addEventListener("selectionchange", this.trackSelection);
      return () => doc.removeEventListener("selectionchange", this.trackSelection);
    });
    const store = workspaceStore(this.app);
    if (store) this.register(store.subscribe(() => this.emit()));
    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      if (!this.enabled) {
        this.app.workspace.detachLeavesOfType(GEMINI_VIEW);
        return;
      }
      const file = this.app.workspace.getActiveFile();
      if (file) this.trackFile(file);
    });
  }

  onunload(): void {
    this.disposed = true;
    this.listeners.clear();
    this.app.workspace.detachLeavesOfType(GEMINI_VIEW);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.app.workspace.detachLeavesOfType(GEMINI_VIEW);
      this.app.workspace.requestSaveLayout();
    } else {
      const file = this.app.workspace.getActiveFile();
      if (file) this.trackFile(file);
    }
    this.emit();
  }

  settingsChanged(): void {
    this.emit();
  }

  async updateSettings(patch: Partial<GeminiSettings>): Promise<void> {
    await this.saveSettings({ ...this.getSettings(), ...patch });
    this.emit();
  }

  openPreferences(): void {
    void this.openSettings();
  }

  private trackFile(file?: TFile): void {
    if (file && file.extension !== "md") return;
    if (this.activeFile?.path === file?.path) return;
    this.activeFile = file;
    this.selection = "";
    this.emit();
  }

  private readonly trackSelection = (): void => {
    if (this.disposed || !this.enabled || !this.listeners.size) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) return;
    const selected = view.containerEl.ownerDocument.getSelection();
    const inView = selected?.anchorNode && view.containerEl.contains(selected.anchorNode)
      && selected.focusNode && view.containerEl.contains(selected.focusNode);
    const text = inView ? selected.toString() : (view.editor?.getSelection() || "");
    if (text.trim()) {
      this.activeFile = view.file;
      if (this.selection !== text) {
        this.selection = text;
        this.emit();
      }
    } else if (this.selection && inView) {
      this.selection = "";
      this.emit();
    }
  };

  activeContext(): GeminiNoteContext {
    const file = this.app.workspace.getActiveFile() ?? this.activeFile;
    const mdFile = file && file.extension === "md" ? file : undefined;
    const store = workspaceStore(this.app);
    const title = mdFile ? (store?.resourceFor(mdFile)?.title || mdFile.basename) : "";
    const path = mdFile?.path ?? "";
    const vaultId = extractSyncVaultId(this.getSyncUrl());
    const liveCollab = path ? this.isCollaborating(path) : false;
    return { file: mdFile, title, path, selection: this.selection, vaultId, liveCollab };
  }

  private readActiveSelection(): string {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view) {
      const fromEditor = view.editor?.getSelection() || "";
      if (fromEditor.trim()) return fromEditor;
      const domSel = view.containerEl.ownerDocument.getSelection();
      if (domSel?.anchorNode && view.containerEl.contains(domSel.anchorNode)
        && domSel.focusNode && view.containerEl.contains(domSel.focusNode)) {
        const text = domSel.toString();
        if (text.trim()) return text;
      }
    }
    return this.selection;
  }

  private ensureLeaf(): Promise<WorkspaceLeaf | undefined> {
    if (this.opening) return this.opening;
    const operation = async () => {
      if (this.disposed || !this.enabled || !this.app.workspace.layoutReady) return undefined;
      const workspace = this.app.workspace;
      const existing = workspace.getLeavesOfType(GEMINI_VIEW)[0];
      if (existing) return existing;
      const leaf = workspace.getRightLeaf(false);
      if (!leaf) throw new Error(tr("The right sidebar is unavailable.", "右侧栏不可用。"));
      try {
        await leaf.setViewState({ type: GEMINI_VIEW, active: true });
        if (this.disposed || !this.enabled) {
          leaf.detach();
          return undefined;
        }
        await workspace.revealLeaf(leaf);
        await leaf.loadIfDeferred();
        return leaf;
      } catch (error) {
        if (!this.disposed) leaf.detach();
        throw error;
      }
    };
    const pending = operation();
    this.opening = pending;
    void pending.finally(() => {
      if (this.opening === pending) this.opening = undefined;
    }).catch(() => undefined);
    return pending;
  }

  async open(): Promise<void> {
    if (this.disposed) return;
    if (!this.enabled) {
      new Notice(tr("Enable Web AI (Gemini) in settings first.", "请先在设置中启用内嵌网页 AI（Gemini）。"));
      return;
    }
    if (!this.app.workspace.layoutReady) {
      this.app.workspace.onLayoutReady(() => {
        if (!this.disposed) void this.open().catch(error => new Notice(errorText(error), 8000));
      });
      return;
    }
    const leaf = await this.ensureLeaf();
    if (!leaf || this.disposed || !this.enabled) return;
    await this.app.workspace.revealLeaf(leaf);
    await leaf.loadIfDeferred();
  }

  async toggle(): Promise<void> {
    if (this.disposed) return;
    if (!this.enabled) {
      new Notice(tr("Enable Web AI (Gemini) in settings first.", "请先在设置中启用内嵌网页 AI（Gemini）。"));
      return;
    }
    const existing = this.app.workspace.getLeavesOfType(GEMINI_VIEW)[0];
    const rightSplit = this.app.workspace.rightSplit as unknown as {
      collapsed?: boolean;
      collapse?: () => void;
    } | undefined;
    if (existing && rightSplit && !rightSplit.collapsed && existing.view.containerEl.isShown()) {
      rightSplit.collapse?.();
      return;
    }
    await this.open();
  }

  async sendActiveNote(requested?: GeminiNoteAction, targetFile?: TFile): Promise<void> {
    const file = targetFile ?? this.app.workspace.getActiveFile() ?? this.activeFile;
    if (!file || file.extension !== "md") {
      new Notice(tr("Open a Markdown note first.", "请先打开一篇 Markdown 笔记。"));
      return;
    }
    const store = workspaceStore(this.app);
    const title = store?.resourceFor(file)?.title || file.basename;
    const vaultId = extractSyncVaultId(this.getSyncUrl());
    const liveCollab = this.isCollaborating(file.path);
    let action = requested ?? actionForPromptMode(this.getSettings().promptMode);
    let selection = "";
    let content = "";

    if (action === "selection") {
      selection = targetFile && targetFile.path !== this.app.workspace.getActiveFile()?.path ? "" : this.readActiveSelection();
      if (!selection.trim()) {
        new Notice(tr("No text selected; sending the MCP note reference instead.", "未选中文本，改为发送 MCP 笔记引用。"));
        action = "note-ref";
      }
    }
    if (action === "full-note") {
      content = await this.app.vault.cachedRead(file);
    }

    const prompt = buildGeminiPrompt(action, { title, path: file.path, vaultId, liveCollab, selection, content }, langCode());
    await this.deliverPrompt(prompt);
  }

  private async deliverPrompt(prompt: string): Promise<void> {
    const doc = this.app.workspace.rootSplit?.doc ?? activeDocument;
    if (this.enabled && canUseWebview(doc)) {
      try {
        await this.open();
        const leaf = this.app.workspace.getLeavesOfType(GEMINI_VIEW)[0];
        const view = leaf?.view;
        if (view instanceof GeminiWebView && await view.injectPrompt(prompt)) {
          new Notice(tr("Sent to Gemini composer.", "已发送到 Gemini 输入框。"));
          return;
        }
      } catch {
        // Fall through to clipboard copy below.
      }
    }
    try {
      await navigator.clipboard.writeText(prompt);
      new Notice(tr("Copied Gemini prompt to clipboard. Paste it into the chat box.", "已复制 Gemini 提示词到剪贴板，请直接粘贴到对话框。"));
    } catch (error) {
      new Notice(tr("Could not copy prompt: ", "无法复制提示词：") + errorText(error), 8000);
    }
  }
}

class GeminiWebView extends ItemView {
  private unsubscribe?: () => void;
  private webview?: WebviewElement;
  private webviewReady = false;
  private lastPartition = "";
  private lastHomeUrl = "";
  private progressEl!: HTMLElement;
  private contextBar!: HTMLElement;
  private liveDot!: HTMLElement;
  private noteLabel!: HTMLElement;
  private selectionBtn!: HTMLButtonElement;
  private errorBanner!: HTMLElement;
  private errorTextEl!: HTMLElement;
  private stageEl!: HTMLElement;
  private backBtn?: HTMLButtonElement;
  private forwardBtn?: HTMLButtonElement;
  private zoomResetBtn?: HTMLButtonElement;
  private presetDropdown?: DropdownComponent;
  private mobileNoteLabel?: HTMLElement;
  private mobileSelectionBtn?: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, private readonly panel: GeminiPanel) {
    super(leaf);
  }

  getViewType(): string {
    return GEMINI_VIEW;
  }

  getDisplayText(): string {
    return "Gemini";
  }

  getIcon(): string {
    return "sparkles";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("cw-gemini-view");
    this.buildChrome();
    this.unsubscribe = this.panel.subscribe(() => this.syncState());
    this.syncState();
    await Promise.resolve();
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.webviewReady = false;
    this.webview?.remove();
    this.webview = undefined;
    this.lastPartition = "";
    this.lastHomeUrl = "";
    await Promise.resolve();
  }

  private buildChrome(): void {
    const nav = this.contentEl.createDiv({ cls: "cw-gemini-nav" });
    const presetWrap = nav.createDiv({ cls: "cw-gemini-preset" });
    this.presetDropdown = new DropdownComponent(presetWrap);
    for (const id of Object.keys(GEMINI_PRESETS) as GeminiPresetId[]) {
      this.presetDropdown.addOption(id, presetLabel(id));
    }
    this.presetDropdown.setValue(this.panel.settings.preset);
    this.presetDropdown.onChange(value => {
      const next = value as GeminiPresetId;
      void this.panel.updateSettings({ preset: next });
    });

    const controls = nav.createDiv({ cls: "cw-gemini-nav-actions" });
    this.backBtn = makeIconButton(controls, "arrow-left", tr("Back", "后退"), () => {
      if (!this.webviewReady) return;
      try {
        if (this.webview?.canGoBack?.()) this.webview.goBack?.();
      } catch {
        // Ignore navigation errors before webContents is ready.
      }
    });
    this.forwardBtn = makeIconButton(controls, "arrow-right", tr("Forward", "前进"), () => {
      if (!this.webviewReady) return;
      try {
        if (this.webview?.canGoForward?.()) this.webview.goForward?.();
      } catch {
        // Ignore navigation errors before webContents is ready.
      }
    });
    makeIconButton(controls, "rotate-cw", tr("Reload", "刷新"), () => {
      this.reloadWebview();
    });
    makeIconButton(controls, "home", tr("Home", "主页"), () => {
      this.navigateHome();
    });

    const zoomGroup = nav.createDiv({ cls: "cw-gemini-zoom-group" });
    makeIconButton(zoomGroup, "minus", tr("Zoom out", "缩小"), () => {
      void this.panel.updateSettings({ zoomFactor: clampZoomFactor(this.panel.settings.zoomFactor - 0.1) });
    });
    this.zoomResetBtn = zoomGroup.createEl("button", {
      cls: "cw-gemini-zoom-reset",
      attr: { type: "button", "aria-label": tr("Reset zoom", "重置缩放") },
      text: `${Math.round(this.panel.settings.zoomFactor * 100)}%`,
    });
    this.zoomResetBtn.addEventListener("click", () => {
      void this.panel.updateSettings({ zoomFactor: 1 });
    });
    makeIconButton(zoomGroup, "plus", tr("Zoom in", "放大"), () => {
      void this.panel.updateSettings({ zoomFactor: clampZoomFactor(this.panel.settings.zoomFactor + 0.1) });
    });

    const tail = nav.createDiv({ cls: "cw-gemini-nav-tail" });
    makeIconButton(tail, "external-link", tr("Open in browser", "在浏览器中打开"), () => {
      openExternalUrl(this.currentUrl());
    });
    makeIconButton(tail, "settings", tr("Gemini settings", "Gemini 设置"), () => {
      this.panel.openPreferences();
    });

    this.progressEl = this.contentEl.createDiv({ cls: "cw-gemini-progress" });
    this.progressEl.hidden = true;
    this.progressEl.createDiv({ cls: "cw-gemini-progress-bar" });

    this.contextBar = this.contentEl.createDiv({ cls: "cw-gemini-context" });
    const noteInfo = this.contextBar.createDiv({ cls: "cw-gemini-context-note" });
    this.liveDot = noteInfo.createSpan({ cls: "cw-gemini-live-dot" });
    this.noteLabel = noteInfo.createSpan({ cls: "cw-gemini-note-label" });
    const pills = this.contextBar.createDiv({ cls: "cw-gemini-context-actions" });
    const refBtn = pills.createEl("button", {
      cls: "cw-gemini-pill",
      attr: { type: "button" },
      text: tr("MCP ref", "MCP 引用"),
    });
    refBtn.addEventListener("click", () => void this.panel.sendActiveNote("note-ref"));
    this.selectionBtn = pills.createEl("button", {
      cls: "cw-gemini-pill",
      attr: { type: "button" },
      text: tr("Selection", "选区"),
    });
    this.selectionBtn.addEventListener("click", () => void this.panel.sendActiveNote("selection"));
    const fullBtn = pills.createEl("button", {
      cls: "cw-gemini-pill",
      attr: { type: "button" },
      text: tr("Full note", "全文"),
    });
    fullBtn.addEventListener("click", () => void this.panel.sendActiveNote("full-note"));

    this.errorBanner = this.contentEl.createDiv({ cls: "cw-gemini-error" });
    this.errorBanner.hidden = true;
    this.errorTextEl = this.errorBanner.createSpan({ cls: "cw-gemini-error-text" });
    const errorActions = this.errorBanner.createDiv({ cls: "cw-gemini-error-actions" });
    const retryBtn = errorActions.createEl("button", { cls: "cw-gemini-pill", attr: { type: "button" }, text: tr("Retry", "重试") });
    retryBtn.addEventListener("click", () => {
      this.reloadWebview();
    });
    const dismissBtn = errorActions.createEl("button", { cls: "cw-gemini-pill", attr: { type: "button" }, text: tr("Dismiss", "关闭") });
    dismissBtn.addEventListener("click", () => this.hideError());

    this.stageEl = this.contentEl.createDiv({ cls: "cw-gemini-stage" });
    if (!canUseWebview(this.contentEl.ownerDocument)) {
      this.buildMobileCard();
    }
  }

  private buildMobileCard(): void {
    this.stageEl.empty();
    const card = this.stageEl.createDiv({ cls: "cw-gemini-mobile-card" });
    const iconEl = card.createDiv({ cls: "cw-gemini-mobile-icon" });
    setIcon(iconEl, "sparkles");
    card.createEl("h3", { text: tr("Gemini companion on mobile", "移动端 Gemini 协同") });
    card.createEl("p", {
      text: tr(
        "Embedded Web Gemini uses Electron on desktop. On mobile, copy an MCP note reference or open Gemini in your browser.",
        "内嵌网页版 Gemini 依赖桌面端 Electron。移动端可一键复制 MCP 笔记引用，或在浏览器中打开 Gemini。",
      ),
    });
    this.mobileNoteLabel = card.createDiv({ cls: "cw-gemini-mobile-note" });
    const actions = card.createDiv({ cls: "cw-gemini-mobile-actions" });
    const openBtn = actions.createEl("button", { cls: "mod-cta", attr: { type: "button" }, text: tr("Open in browser", "在浏览器中打开") });
    openBtn.addEventListener("click", () => openExternalUrl(resolveGeminiUrl(this.panel.settings)));
    const copyRefBtn = actions.createEl("button", { attr: { type: "button" }, text: tr("Copy MCP reference", "复制 MCP 引用") });
    copyRefBtn.addEventListener("click", () => void this.panel.sendActiveNote("note-ref"));
    this.mobileSelectionBtn = actions.createEl("button", { attr: { type: "button" }, text: tr("Copy selection", "复制选区") });
    this.mobileSelectionBtn.addEventListener("click", () => void this.panel.sendActiveNote("selection"));
    const copyFullBtn = actions.createEl("button", { attr: { type: "button" }, text: tr("Copy full note", "复制全文") });
    copyFullBtn.addEventListener("click", () => void this.panel.sendActiveNote("full-note"));
  }

  private currentUrl(): string {
    if (this.webviewReady && this.webview) {
      try {
        const active = this.webview.getURL?.();
        if (active) {
          const validated = validateWebAiUrl(active);
          if (validated) return validated;
        }
      } catch {
        // Fall back to configured home URL.
      }
    }
    return resolveGeminiUrl(this.panel.settings);
  }

  private reloadWebview(): void {
    this.hideError();
    if (!this.webview) return;
    if (this.webviewReady && typeof this.webview.reload === "function") {
      try {
        this.webview.reload();
        return;
      } catch {
        // Fall through to resetting src.
      }
    }
    this.webview.src = resolveGeminiUrl(this.panel.settings);
  }

  private navigateHome(): void {
    const url = resolveGeminiUrl(this.panel.settings);
    this.hideError();
    if (!this.webview) return;
    if (this.webviewReady && typeof this.webview.loadURL === "function") {
      void this.webview.loadURL(url).catch(() => {
        if (this.webview) this.webview.src = url;
      });
    } else {
      this.webview.src = url;
    }
  }

  private showError(message: string): void {
    this.errorTextEl.textContent = message;
    this.errorBanner.hidden = false;
  }

  private hideError(): void {
    this.errorBanner.hidden = true;
    this.errorTextEl.textContent = "";
  }

  private mountWebview(url: string, partition: string): void {
    this.webviewReady = false;
    this.webview?.remove();
    this.webview = undefined;
    this.stageEl.empty();
    this.hideError();
    if (this.backBtn) this.backBtn.disabled = true;
    if (this.forwardBtn) this.forwardBtn.disabled = true;
    const el = this.stageEl.createEl("webview" as keyof HTMLElementTagNameMap, {
      cls: "cw-gemini-webview",
      attr: { src: url, partition, allowpopups: "" },
    }) as WebviewElement;
    this.webview = el;
    this.lastPartition = partition;
    this.lastHomeUrl = url;

    const updateNav = () => {
      if (!this.webviewReady || this.webview !== el) {
        if (this.backBtn) this.backBtn.disabled = true;
        if (this.forwardBtn) this.forwardBtn.disabled = true;
        return;
      }
      try {
        if (this.backBtn) this.backBtn.disabled = !(el.canGoBack?.() ?? false);
        if (this.forwardBtn) this.forwardBtn.disabled = !(el.canGoForward?.() ?? false);
      } catch {
        if (this.backBtn) this.backBtn.disabled = true;
        if (this.forwardBtn) this.forwardBtn.disabled = true;
      }
    };
    const applyZoom = () => {
      if (!this.webviewReady || this.webview !== el) return;
      try {
        el.setZoomFactor?.(clampZoomFactor(this.panel.settings.zoomFactor));
      } catch {
        // Ignore zoom updates before the webContents attaches.
      }
    };

    el.addEventListener("dom-ready", () => {
      if (this.webview !== el) return;
      this.webviewReady = true;
      applyZoom();
      updateNav();
    });
    el.addEventListener("did-start-loading", () => {
      this.progressEl.hidden = false;
      this.hideError();
    });
    el.addEventListener("did-stop-loading", () => {
      this.progressEl.hidden = true;
      applyZoom();
      updateNav();
    });
    el.addEventListener("did-finish-load", () => {
      this.progressEl.hidden = true;
      applyZoom();
      updateNav();
    });
    el.addEventListener("did-navigate", updateNav);
    el.addEventListener("did-navigate-in-page", updateNav);
    el.addEventListener("did-fail-load", event => {
      const fail = event as WebviewLoadFailEvent;
      if (fail.errorCode === -3 || fail.isMainFrame === false) return;
      this.progressEl.hidden = true;
      const desc = fail.errorDescription || tr("Could not load page.", "页面加载失败。");
      this.showError(desc);
    });
  }

  private syncState(): void {
    const settings = this.panel.settings;
    if (this.presetDropdown && this.presetDropdown.getValue() !== settings.preset) {
      this.presetDropdown.setValue(settings.preset);
    }
    if (this.zoomResetBtn) {
      this.zoomResetBtn.textContent = `${Math.round(clampZoomFactor(settings.zoomFactor) * 100)}%`;
    }
    this.contextBar.hidden = !settings.showContextBar;

    const ctx = this.panel.activeContext();
    const label = ctx.file
      ? (ctx.liveCollab ? `${ctx.title} · ${tr("Live", "实时协作")}` : ctx.title)
      : tr("No active Markdown note", "未打开 Markdown 笔记");
    this.noteLabel.textContent = label;
    this.noteLabel.title = ctx.path || label;
    this.liveDot.dataset.live = ctx.liveCollab ? "true" : "false";
    this.selectionBtn.disabled = !ctx.selection.trim();
    if (this.mobileNoteLabel) this.mobileNoteLabel.textContent = label;
    if (this.mobileSelectionBtn) this.mobileSelectionBtn.disabled = !ctx.selection.trim();

    if (!canUseWebview(this.contentEl.ownerDocument)) return;
    const targetUrl = resolveGeminiUrl(settings);
    const partition = settings.persistSession ? GEMINI_PARTITION : GEMINI_EPHEMERAL_PARTITION;
    if (!this.webview || this.lastPartition !== partition) {
      this.mountWebview(targetUrl, partition);
    } else if (this.lastHomeUrl !== targetUrl) {
      this.lastHomeUrl = targetUrl;
      this.navigateHome();
    }
    if (this.webviewReady && this.webview) {
      try {
        this.webview.setZoomFactor?.(clampZoomFactor(settings.zoomFactor));
      } catch {
        // Wait for did-finish-load to apply zoom.
      }
    }
  }

  async injectPrompt(prompt: string): Promise<boolean> {
    if (!this.webviewReady || !this.webview || typeof this.webview.executeJavaScript !== "function") return false;
    try {
      const result = await this.webview.executeJavaScript(buildWebviewInjectScript(prompt), true);
      return result === true;
    } catch {
      return false;
    }
  }
}
