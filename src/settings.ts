import {GEMINI_PRESETS,clampZoomFactor,defaultGeminiSettings,readGeminiSettings,validateWebAiUrl,type GeminiPresetId,type GeminiPromptMode,type GeminiSettings} from "./gemini-config";
import {writeDeviceSecret} from "./device-secrets";
import {agentEndpoint,agentSecretId,validAgentNamespace,validAgentToken,readAgentSettings,defaultAgentSettings,nativeSettings,nativeDefaults,nativeSecretId,type AgentSettings} from "./agent-config";
import {officeServerUrl,officeAuthKey,type OfficePreviewMode} from "./office-config";
import {readCards,defaultCards,type DashboardCard} from "./dashboard-model";
import {workspaceStore,COLLECTION_SCOPE,ROOT_SCOPE} from "./workspace-store";
import {readSyncConfig,syncDefaults,type SyncConfig} from "./sync-model";
import { NAV_ACTIONS, LIST_ACTIONS, actionLabels, defaultToolbar, readToolbar, type ToolbarPreferences } from "./workspace-toolbar";
import { App, Notice, Platform, PluginSettingTab, Setting, SettingPage, getLanguage, requireApiVersion, type Plugin, type SettingDefinitionItem } from "obsidian";
import { formatDefaults, loadFormatSettings, numberInRange, parseCustomOptions, type FormatSettings } from "./format-settings";

export interface EditorSettings {
  enabled: boolean;
  sync:SyncConfig;
  agent:AgentSettings;
  agentEnabled:boolean;
  gemini:GeminiSettings;
  workspaceEnabled: boolean;
  dashboardEnabled:boolean;
  dashboardCards:DashboardCard[];
  dailyNoteScope:string;
  workspaceTwoColumnWidth: number;
  workspaceToolbar:ToolbarPreferences;
  workspaceCalendarPosition: "top" | "bottom";
  workspaceTagDragEnabled: boolean;
  workspaceHideEmptyUnreferenced: boolean;
  workspaceHideEmptyShortcuts: boolean;
  autoImageNameFromRemark: boolean;
  hideLinkExtension:boolean;
  documentViewsEnabled: boolean;
  officePreviewMode:OfficePreviewMode;
  officePreviewServer:string;
  replaceSourceMode: boolean;
  toolbar: boolean;
  mobileToolbarPosition: "header" | "keyboard";
  spellcheck: boolean;
  autoSpacing: boolean;
  readableLineLength: boolean;
  showFallbackNotice: boolean;
  format: FormatSettings;
}

export const defaults: EditorSettings = {
  enabled: true,
  sync:{...syncDefaults},
  agent:{...defaultAgentSettings},
  agentEnabled:false,
  gemini:{...defaultGeminiSettings},
  workspaceEnabled: true,
  dashboardEnabled:true,
  dashboardCards:readCards(defaultCards),
  dailyNoteScope:"current",
  workspaceTwoColumnWidth: 570,
  workspaceToolbar:readToolbar(defaultToolbar),
  workspaceCalendarPosition: "bottom",
  workspaceTagDragEnabled: true,
  workspaceHideEmptyUnreferenced: true,
  workspaceHideEmptyShortcuts: false,
  autoImageNameFromRemark: true,
  hideLinkExtension:true,
  documentViewsEnabled: true,
  officePreviewMode:"auto",
  officePreviewServer:"",
  replaceSourceMode: false,
  toolbar: true,
  mobileToolbarPosition: "keyboard",
  spellcheck: true,
  autoSpacing: true,
  readableLineLength: true,
  showFallbackNotice: true,
  format: formatDefaults,
};

export function resetEditorSettings(current: EditorSettings): EditorSettings {
  return {
    ...current,
    enabled: defaults.enabled,
    replaceSourceMode: defaults.replaceSourceMode,
    spellcheck: defaults.spellcheck,
    showFallbackNotice: defaults.showFallbackNotice,
    documentViewsEnabled: defaults.documentViewsEnabled,
    autoImageNameFromRemark: defaults.autoImageNameFromRemark,
    officePreviewMode: defaults.officePreviewMode,
    officePreviewServer: defaults.officePreviewServer,
    toolbar: defaults.toolbar,
    mobileToolbarPosition: defaults.mobileToolbarPosition,
    readableLineLength: defaults.readableLineLength,
    autoSpacing: defaults.autoSpacing,
    format: { ...formatDefaults },
  };
}

export function loadSettings(data: unknown): EditorSettings {
  const settings = { ...defaults };
  if (typeof data === "object" && data !== null) {
    const values = data as Record<string, unknown>;
    settings.sync=readSyncConfig(values.sync);
    settings.agent=readAgentSettings(values.agent);
    if(typeof values.agentEnabled==="boolean")settings.agentEnabled=values.agentEnabled;
    settings.gemini=readGeminiSettings(values.gemini);
    if(values.officePreviewMode==="server"||values.officePreviewMode==="basic")settings.officePreviewMode=values.officePreviewMode;
    if(typeof values.officePreviewServer==="string"){try{settings.officePreviewServer=officeServerUrl(values.officePreviewServer);}catch{/* Invalid legacy setting is never used for uploads. */}}
    for (const key of options.map(([key]) => key)) {
      const value = values[key];
      if (typeof value === "boolean") settings[key] = value;
    }
    if (values.mobileToolbarPosition === "header" || values.mobileToolbarPosition === "keyboard") settings.mobileToolbarPosition = values.mobileToolbarPosition;
    if (typeof values.workspaceEnabled === "boolean") settings.workspaceEnabled = values.workspaceEnabled;
    if(typeof values.dashboardEnabled==="boolean")settings.dashboardEnabled=values.dashboardEnabled;
    settings.dashboardCards=readCards(values.dashboardCards);
    if(typeof values.dailyNoteScope==="string"&&(values.dailyNoteScope==="current"||values.dailyNoteScope==="all"||/^collection:[a-zA-Z0-9_.:-]{1,200}$/.test(values.dailyNoteScope)))settings.dailyNoteScope=values.dailyNoteScope;
    settings.workspaceToolbar=readToolbar(values.workspaceToolbar);
    if(typeof values.workspaceTwoColumnWidth==="number"&&numberInRange(values.workspaceTwoColumnWidth,360,2000)&&Number.isInteger(values.workspaceTwoColumnWidth))settings.workspaceTwoColumnWidth=values.workspaceTwoColumnWidth;
    if(typeof values.hideLinkExtension==="boolean")settings.hideLinkExtension=values.hideLinkExtension;
    if(typeof values.autoImageNameFromRemark==="boolean")settings.autoImageNameFromRemark=values.autoImageNameFromRemark;
    if(typeof values.workspaceTagDragEnabled==="boolean")settings.workspaceTagDragEnabled=values.workspaceTagDragEnabled;
    if(typeof values.workspaceHideEmptyUnreferenced==="boolean")settings.workspaceHideEmptyUnreferenced=values.workspaceHideEmptyUnreferenced;
    if(typeof values.workspaceHideEmptyShortcuts==="boolean")settings.workspaceHideEmptyShortcuts=values.workspaceHideEmptyShortcuts;
    if(values.workspaceCalendarPosition==="top"||values.workspaceCalendarPosition==="bottom")settings.workspaceCalendarPosition=values.workspaceCalendarPosition;
    settings.format = loadFormatSettings(values.format);
  }
  return settings;
}

export const tr = (english: string, chinese: string): string =>
  getLanguage().startsWith("zh") ? chinese : english;

type BooleanOption = { [K in keyof EditorSettings]: EditorSettings[K] extends boolean ? K : never }[keyof EditorSettings];
type Label = [string, string];
type Row = { name: string; desc: string; render: (setting: Setting) => void };
type Group = { type: "group"; heading: string; items: Row[] };

const options: [BooleanOption, Label, Label][] = [
  ["documentViewsEnabled", ["Document preview and editing", "文档预览与编辑"], ["Open supported attachments in an integrated document view. Turning this off restores native file handling.", "在文档工作区内预览和编辑受支持的附件；关闭后恢复原生文件处理。"]],
  ["enabled", ["Replace the editor", "替换编辑器"],
    ["Replace Live Preview when editing a Markdown note. Reading view remains unchanged.", "替换 Markdown 笔记的实时预览编辑模式；阅读模式保持原样。"]],
  ["replaceSourceMode", ["Replace source mode too", "同时替换源码模式"],
    ["Also replace raw Markdown source editing (not Reading view). Leave off to keep a native source editor.", "同时替换直接编辑 Markdown 源文本的模式（不是阅读模式）。关闭时保留原生源码编辑器。"]],
  ["toolbar", ["Formatting toolbar", "格式工具栏"],
    ["Show formatting and insertion controls.", "显示格式与插入控件。"]],
  ["spellcheck", ["Spell check", "拼写检查"],
    ["Check spelling while typing in MDXEditor.", "在 MDXEditor 输入时检查拼写。"]],
  ["autoSpacing", ["Automatic CJK spacing", "自动中英文空格"],
    ["Add a space between Chinese characters and Latin letters or digits while typing in MDXEditor.", "在 MDXEditor 输入时，为汉字与拉丁字母或数字之间自动添加空格。"]],
  ["readableLineLength", ["Readable line length", "限制可读行宽"],
    ["Limit the width of the editing area.", "限制编辑区域的最大宽度。"]],
  ["showFallbackNotice", ["Show compatibility messages", "显示兼容提示"],
    ["Explain when a note opens in the native editor.", "笔记切回原生编辑器时显示原因。"]],
  ["autoImageNameFromRemark", ["Name images from remarks","根据图片备注自动命名"], ["Update the image's workspace display name when its remark changes. Keep the original physical path and shared references.","修改图片备注时同步更新资源的显示名称，保留真实文件路径和共享引用。"]],
];

const syncTitle = () => tr("Synchronization", "同步");
const issuesTitle = () => tr("Sync details", "同步详情");
const issuesDescription = () => tr("Review conflicts, pending changes and interrupted collaboration protection.", "查看并处理冲突、待同步变更和中断协作的文件保护。");
const backupTitle = () => tr("Backup and recovery", "备份与恢复");
const syncDescription = () => tr("Encrypted cross-device synchronization, community plugin profiles and real-time collaboration.", "跨设备加密同步、社区插件同步与实时协作。");
const backupDescription = () => tr("Local version snapshots, encrypted off-device backups and recovery.", "本地版本快照、异地加密备份与数据恢复。");
const geminiTitle = () => tr("Web AI (Gemini)", "内嵌网页 AI（Gemini）");
const geminiDescription = () => tr("Embed Gemini, Google AI Studio, Claude, or a custom HTTPS AI web app in the right sidebar.", "在右侧栏内嵌 Gemini、Google AI Studio、Claude 或自定义 HTTPS 网页 AI。");
type LegacyPage = "gemini" | "agent" | "editor" | "workspace" | "sync" | "backup" | "issues";
export type SyncSettingsSection = "sync" | "backup" | "issues";

export class EditorSettingsTab extends PluginSettingTab {
  private legacyPage?: LegacyPage;
  private disposeLegacySync?: () => void;

  constructor(
    app: App,
    plugin: Plugin,
    private readonly readSettings: () => EditorSettings,
    private readonly saveSettings: (settings: EditorSettings) => Promise<void>,
    private readonly mountSync: (container: HTMLElement, section:SyncSettingsSection) => () => void,
    private readonly openAgent: () => Promise<void>|undefined,
    private readonly openGemini?: () => Promise<void>|undefined,
  ) {
    super(app, plugin);
  }

  display(): void {
    this.disposeLegacySync?.();
    this.disposeLegacySync = undefined;
    this.containerEl.empty();
    const navigate = (page?: LegacyPage) => {
      this.legacyPage = page;
      this.display();
    };
    const title = this.legacyPage === "workspace" ? tr("Resource workspace", "资源工作台") :
      this.legacyPage === "gemini" ? geminiTitle() :
      this.legacyPage === "agent" ? tr("Agent collaboration","智能体协作") : this.legacyPage === "editor" ? tr("Editor", "编辑器") : this.legacyPage==="backup"?backupTitle():this.legacyPage==="issues"?issuesTitle():syncTitle();
    if (this.legacyPage) {
      new Setting(this.containerEl).setName(title).setHeading()
        .addButton(button => button.setButtonText(tr("Back", "返回")).onClick(() => navigate()));
      if (this.legacyPage === "sync"||this.legacyPage==="backup"||this.legacyPage==="issues") {
        this.disposeLegacySync = this.mountSync(this.containerEl.createDiv(),this.legacyPage);
        return;
      }
      const groups = this.legacyPage === "gemini" ? this.geminiGroups() : this.legacyPage === "agent" ? this.agentGroups() : this.legacyPage === "workspace" ? this.workspaceGroups() : this.editorGroups();
      for (const group of groups) {
        new Setting(this.containerEl).setName(group.heading).setHeading();
        for (const row of group.items) row.render(new Setting(this.containerEl).setName(row.name).setDesc(row.desc));
      }
      return;
    }
    const addPage = (page: LegacyPage, name: string, description: string) => new Setting(this.containerEl)
      .setName(name).setDesc(description)
      .addButton(button => button.setButtonText(tr("Open", "打开")).onClick(() => navigate(page)));
    addPage("editor", tr("Editor", "编辑器"), tr("Editing, formatting and note exports.", "编辑、自动格式化与笔记导出。"));
    addPage("workspace", tr("Resource workspace", "资源工作台"), tr("Virtual organization and content-addressed attachment storage.", "虚拟组织与内容寻址附件存储。"));
    addPage("gemini", geminiTitle(), geminiDescription());
    addPage("agent",tr("Agent collaboration","智能体协作"),tr("Claude Code, Codex and other ACP agents.","Claude Code、Codex 及其他 ACP 智能体。"));
    addPage("sync", syncTitle(), syncDescription());
    addPage("issues", issuesTitle(), issuesDescription());
    addPage("backup",backupTitle(),backupDescription());
  }

  hide(): void {
    this.disposeLegacySync?.();
    this.disposeLegacySync = undefined;
    this.legacyPage = undefined;
    super.hide();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    // Native settings treats a non-void render return as a teardown function.
    // Our legacy row callbacks sometimes return a fluent Setting object.
    // Discard that return at the native adapter boundary.
    const nativeGroups=(groups:Group[]):Group[]=>groups.map(group=>({
      ...group,items:group.items.map(row=>({...row,render:setting=>{row.render(setting);}})),
    }));
    return [{
      type: "page", name: tr("Editor", "编辑器"),
      desc: tr("Editing, formatting and note exports.", "编辑、自动格式化与笔记导出。"),
      items: nativeGroups(this.editorGroups()),
    },{
      type:"page",name:tr("Resource workspace","资源工作台"),
      desc:tr("Virtual organization and content-addressed attachment storage.","虚拟组织与内容寻址附件存储。"),
      items:nativeGroups(this.workspaceGroups()),
    },{
      type:"page",name:geminiTitle(),
      desc:geminiDescription(),
      items:nativeGroups(this.geminiGroups()),
    },{type:"page",name:tr("Agent collaboration","智能体协作"),desc:tr("Configure a local or shared remote ACP runner.","配置本机或共享的远程 ACP 运行端。"),items:nativeGroups(this.agentGroups())},{
      type: "page", name: syncTitle(), desc: syncDescription(),
      page: () => this.createSyncPage("sync"),
    },{type:"page",name:issuesTitle(),desc:issuesDescription(),page:()=>this.createSyncPage("issues")},{type:"page",name:backupTitle(),desc:backupDescription(),page:()=>this.createSyncPage("backup")}];
  }

  private createSyncPage(section:SyncSettingsSection): SettingPage {
    if(!requireApiVersion("1.13.0"))throw Error("Native settings pages require Obsidian 1.13.0");
    const mount = this.mountSync;
    // The factory runs only on hosts that provide the native settings page API.
    return new class extends SettingPage {
      title = section==="backup"?backupTitle():section==="issues"?issuesTitle():syncTitle();
      private dispose?: () => void;

      display(): void {
        this.dispose?.();
        this.containerEl.empty();
        this.dispose = mount(this.containerEl.createDiv(),section);
      }

      hide(): void {
        this.dispose?.();
        this.dispose = undefined;
        super.hide();
      }
    }();
  }

  async openSyncSettings(pluginId: string,section:SyncSettingsSection="sync"): Promise<void> {
    const settings = (this.app as App & {
      setting?: { open(): void; openTabById(id: string): unknown; tabContentContainer?: HTMLElement };
    }).setting;
    if (!settings) return;
    settings.open();
    await settings.openTabById(pluginId);
    if (!requireApiVersion("1.13.0") || typeof SettingPage !== "function") {
      this.legacyPage = section;
      this.display();
      return;
    }
    const container = settings.tabContentContainer ?? this.containerEl;
    const entry = Array.from(container.querySelectorAll<HTMLElement>(".setting-item.mod-navigable"))
      .find(row => row.querySelector(".setting-item-name")?.textContent === (section==="backup"?backupTitle():section==="issues"?issuesTitle():syncTitle()));
    entry?.click();
  }

  async openGeminiSettings(pluginId: string): Promise<void> {
    const settings = (this.app as App & {
      setting?: { open(): void; openTabById(id: string): unknown; tabContentContainer?: HTMLElement };
    }).setting;
    if (!settings) return;
    settings.open();
    await settings.openTabById(pluginId);
    if (!requireApiVersion("1.13.0") || typeof SettingPage !== "function") {
      this.legacyPage = "gemini";
      this.display();
      return;
    }
    const container = settings.tabContentContainer ?? this.containerEl;
    const entry = Array.from(container.querySelectorAll<HTMLElement>(".setting-item.mod-navigable"))
      .find(row => row.querySelector(".setting-item-name")?.textContent === geminiTitle());
    entry?.click();
  }

  private geminiGroups(): Group[] {
    const saveGemini = (patch: Partial<GeminiSettings>) => {
      const current = this.readSettings();
      return this.persist({ ...current, gemini: { ...current.gemini, ...patch } });
    };
    return [{
      type: "group",
      heading: tr("Embedded web AI", "内嵌网页 AI"),
      items: [
        {
          name: tr("Enable Web AI panel", "启用内嵌网页 AI 面板"),
          desc: tr("Show the Gemini web sidebar ribbon icon and commands. Desktop uses an Electron webview with saved login cookies; mobile offers companion actions.", "显示 Gemini 侧边栏图标和命令。桌面端使用独立登录态的内嵌网页；移动端提供复制引用和浏览器打开。"),
          render: setting => setting.addToggle(t => t.setValue(this.readSettings().gemini.enabled).onChange(async enabled => {
            await saveGemini({ enabled });
            this.refreshSettings();
          })),
        },
        {
          name: tr("Open Gemini panel", "打开 Gemini 面板"),
          desc: tr("Reveal the Web AI panel in the right sidebar.", "在右侧栏打开内嵌网页 AI 面板。"),
          render: setting => setting.addButton(b => b.setButtonText(tr("Open", "打开")).setDisabled(!this.readSettings().gemini.enabled || !this.openGemini).onClick(async () => {
            (this.app as App & { setting?: { close(): void } }).setting?.close();
            await this.openGemini?.();
          })),
        },
        {
          name: tr("Default web app", "默认网页应用"),
          desc: tr("Choose which AI web app loads inside the sidebar.", "选择侧边栏默认加载的网页端 AI。"),
          render: setting => setting.addDropdown(d => {
            for (const id of Object.keys(GEMINI_PRESETS) as GeminiPresetId[]) {
              d.addOption(id, tr(GEMINI_PRESETS[id].labelEn, GEMINI_PRESETS[id].labelZh));
            }
            d.setValue(this.readSettings().gemini.preset).onChange(value => saveGemini({ preset: value as GeminiPresetId }));
          }),
        },
        {
          name: tr("Custom web app URL", "自定义网页地址"),
          desc: tr("Used when Default web app is set to Custom HTTPS URL. Only HTTPS or localhost HTTP URLs are allowed.", "默认网页应用选择自定义时生效；仅允许 HTTPS 或本机回环 HTTP 地址。"),
          render: setting => setting.addText(t => {
            t.setPlaceholder("https://gemini.google.com/app").setValue(this.readSettings().gemini.customUrl);
            t.inputEl.addEventListener("change", () => {
              try {
                const customUrl = validateWebAiUrl(t.getValue());
                t.setValue(customUrl);
                void saveGemini({ customUrl });
              } catch (error) {
                new Notice(String(error));
                t.setValue(this.readSettings().gemini.customUrl);
              }
            });
          }),
        },
        {
          name: tr("Keep sign-in session", "保留登录状态"),
          desc: tr("Persist cookies in a dedicated partition so Google sign-in, Gems, and web MCP connectors stay available after restarting.", "将登录状态保存在独立分区，重启后保留 Google 登录、Gems 与网页 MCP 连接。"),
          render: setting => setting.addToggle(t => t.setValue(this.readSettings().gemini.persistSession).onChange(persistSession => saveGemini({ persistSession }))),
        },
        {
          name: tr("Default send mode", "默认发送模式"),
          desc: tr("MCP reference sends the note title, path, and vault ID so Gemini can read and edit live notes through MCP.", "MCP 引用模式发送笔记标题、路径与仓库 ID，便于 Gemini 通过 MCP 读写实时笔记。"),
          render: setting => setting.addDropdown(d => d
            .addOption("mcp", tr("MCP note reference", "MCP 笔记引用"))
            .addOption("selection", tr("Selected text", "当前选区"))
            .addOption("full-note", tr("Full note content", "笔记全文"))
            .setValue(this.readSettings().gemini.promptMode)
            .onChange(value => saveGemini({ promptMode: value as GeminiPromptMode }))),
        },
        {
          name: tr("Show context bar", "显示笔记上下文栏"),
          desc: tr("Display the active note title, live collaboration indicator, and quick send buttons above the web view.", "在网页上方显示当前笔记标题、实时协作状态和快捷发送按钮。"),
          render: setting => setting.addToggle(t => t.setValue(this.readSettings().gemini.showContextBar).onChange(showContextBar => saveGemini({ showContextBar }))),
        },
        {
          name: tr("Page zoom", "页面缩放"),
          desc: tr("Zoom factor between 0.5 and 2.0 for the embedded web view.", "内嵌网页的缩放比例，范围 0.5 至 2.0。"),
          render: setting => setting.addText(t => {
            t.inputEl.type = "number";
            t.inputEl.min = "0.5";
            t.inputEl.max = "2";
            t.inputEl.step = "0.1";
            t.setValue(String(this.readSettings().gemini.zoomFactor));
            t.inputEl.addEventListener("change", () => {
              const value = clampZoomFactor(t.inputEl.valueAsNumber);
              t.setValue(String(value));
              void saveGemini({ zoomFactor: value });
            });
          }),
        },
      ],
    }];
  }

  private agentGroups():Group[]{
    return [{type:"group",heading:tr("Agent runner","智能体运行端"),items:[
      {name:tr("Enable agent collaboration","启用智能体协作"),desc:tr("Disabled by default. Enabling opens the right sidebar; disabling closes it and stops the local runtime.","默认关闭。启用后打开右侧面板；关闭后收起面板并停止本机运行端。"),render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().agentEnabled).onChange(async agentEnabled=>{await this.persist({...this.readSettings(),agentEnabled});this.refreshSettings();}))},
      {name:tr("Open agent collaboration","打开智能体协作"),desc:tr("Open the Claude Code / Codex panel in the right sidebar.","在右侧栏打开 Claude Code / Codex 智能体面板。"),render:setting=>setting.addButton(b=>b.setButtonText(tr("Open","打开")).setDisabled(!this.readSettings().agentEnabled).onClick(async()=>{(this.app as App&{setting?:{close():void}}).setting?.close();await this.openAgent();}))},
      {name:tr("Runner location","运行位置"),desc:tr("On-device agent runs in Obsidian on desktop and mobile with a model API. Desktop ACP runs the original CLI; remote ACP is optional.","本机智能体在电脑和手机 Obsidian 内运行，使用模型 API。桌面 ACP 运行原版 CLI；远程 ACP 为可选模式。"),render:setting=>setting.addDropdown(d=>d.addOption("native",tr("On-device agent","本机智能体（全平台）")).addOption("local",Platform.isMobile||setting.settingEl.ownerDocument.body.classList.contains("is-mobile")?tr("Desktop CLI (unavailable on mobile)","桌面 CLI（移动端不可用）"):tr("Desktop CLI (ACP)","桌面 CLI（ACP）")).addOption("remote",tr("Remote runner","远程运行端")).setValue(this.readSettings().agent.location).onChange(value=>this.persist({...this.readSettings(),agent:{...this.readSettings().agent,location:value==="remote"?"remote":value==="native"?"native":"local"}})))},
      {name:tr("Model API provider","模型 API 类型"),desc:tr("For the on-device agent. API billing is separate from CLI subscriptions.","本机智能体使用。模型 API 计费与 CLI 订阅独立。"),render:setting=>setting.addDropdown(d=>d.addOption("openai","OpenAI / Compatible").addOption("anthropic","Anthropic Claude").setValue(nativeSettings(this.readSettings().agent.native).provider).onChange(async value=>{
        const provider=value==="anthropic"?"anthropic":"openai";
        await this.persist({...this.readSettings(),agent:{...this.readSettings().agent,native:nativeDefaults(provider)}});
        const root=setting.settingEl.parentElement;
        const endpoint=root&&Array.from(root.querySelectorAll<HTMLElement>(".setting-item")).find(e=>e.querySelector(".setting-item-name")?.textContent===tr("Model API base URL","模型 API 地址"))?.querySelector("input");
        const model=root&&Array.from(root.querySelectorAll<HTMLElement>(".setting-item")).find(e=>e.querySelector(".setting-item-name")?.textContent===tr("Model ID","模型标识"))?.querySelector("input");
        if(endpoint)endpoint.value=nativeDefaults(provider).endpoint;if(model)model.value="";
      }))},
      {name:tr("Model API base URL","模型 API 地址"),desc:tr("Use a trusted HTTPS API ending in /v1/; note contents retrieved by the agent are sent to this provider.","使用可信 HTTPS API（通常以 /v1/ 结尾）；智能体读取的笔记内容会发送至此服务。"),render:setting=>setting.addText(t=>{
        t.setValue(nativeSettings(this.readSettings().agent.native).endpoint);t.inputEl.addEventListener("change",()=>{try{const native=nativeSettings(this.readSettings().agent.native);native.endpoint=agentEndpoint(t.getValue())||nativeDefaults(native.provider).endpoint;t.setValue(native.endpoint);void this.persist({...this.readSettings(),agent:{...this.readSettings().agent,native}});}catch(e){new Notice(String(e));t.setValue(nativeSettings(this.readSettings().agent.native).endpoint);}});
      })},
      {name:tr("Model ID","模型标识"),desc:tr("Use a model that supports function/tool calling.","填写支持工具调用的模型 ID。"),render:setting=>setting.addText(t=>{
        t.setValue(nativeSettings(this.readSettings().agent.native).model).setPlaceholder("Model ID");
        t.inputEl.addEventListener("change",()=>{const native=nativeSettings(this.readSettings().agent.native);native.model=t.getValue().trim().slice(0,200);t.setValue(native.model);void this.persist({...this.readSettings(),agent:{...this.readSettings().agent,native}});});
      })},
      {name:tr("Model API key","模型 API 密钥"),desc:tr("Stored in this device's Secret Storage only; not synchronized or sent to an ACP runner.","仅保存于本设备密钥存储，不参与同步，也不发送给 ACP 运行端。"),render:setting=>{
        let input!:HTMLInputElement;
        setting.addText(t=>{input=t.inputEl;input.type="password";input.autocomplete="new-password";});
        setting.addButton(b=>b.setButtonText(tr("Save","保存")).onClick(async()=>{try{const key=input.value.trim();if(!key||key.length>4096)throw Error("Invalid API key");if(!writeDeviceSecret(this.app,await nativeSecretId(nativeSettings(this.readSettings().agent.native)),key))throw Error(tr("Secret Storage requires Obsidian 1.11.4 or later.","密钥存储需要 Obsidian 1.11.4 或更新版本。"));input.value="";new Notice(tr("API key saved","API 密钥已保存"));}catch(e){new Notice(String(e));}}));
        setting.addButton(b=>b.setButtonText(tr("Clear","清除")).onClick(async()=>{if(!writeDeviceSecret(this.app,await nativeSecretId(nativeSettings(this.readSettings().agent.native)),"")){new Notice(tr("Secret Storage requires Obsidian 1.11.4 or later.","密钥存储需要 Obsidian 1.11.4 或更新版本。"));return;}input.value="";}));
      }},
      {name:tr("Remote runner address","远程运行端地址"),desc:tr("HTTPS is required except for localhost. The runner can read shared notes; use only a trusted host.","除本机回环地址外必须使用 HTTPS。运行端能够读取共享笔记明文，请仅使用可信主机。"),render:setting=>setting.addText(t=>{
        t.setPlaceholder("https://agent.example.org/").setValue(this.readSettings().agent.endpoint);
        t.inputEl.addEventListener("change",()=>{try{const endpoint=agentEndpoint(t.getValue());t.setValue(endpoint);void this.persist({...this.readSettings(),agent:{...this.readSettings().agent,endpoint}});}catch(error){new Notice(String(error));t.setValue(this.readSettings().agent.endpoint);}});
      })},
      {name:tr("Shared workspace ID","共享工作区标识"),desc:tr("Leave empty to derive the workspace from the sync repository, or a unique device-local ID when not synchronized. Set an explicit ID to reuse a legacy session.","留空时从同步仓库自动识别工作区；只有复用旧会话等场景才需手动指定。无同步仓库时使用本机独立标识。"),render:setting=>setting.addText(t=>{
        t.setValue(this.readSettings().agent.namespace).setPlaceholder(tr("Automatic","自动识别"));
        t.inputEl.addEventListener("change",()=>{const namespace=t.getValue().trim();if(namespace&&!validAgentNamespace(namespace)){new Notice(tr("Invalid workspace ID","无效的工作区标识"));t.setValue(this.readSettings().agent.namespace);return;}void this.persist({...this.readSettings(),agent:{...this.readSettings().agent,namespace}});});
      })},
      {name:tr("Runner access token","运行端访问令牌"),desc:tr("Stored only in Obsidian Secret Storage, not synchronization settings. Model subscriptions and API credentials stay on the runner.","仅保存于 Obsidian 密钥存储，不写入同步配置；模型订阅及 API 凭据保留在运行端。"),render:setting=>{
        let input:HTMLInputElement;
        setting.addText(t=>{input=t.inputEl;input.type="password";input.autocomplete="new-password";t.setPlaceholder(tr("Access token","访问令牌"));});
        setting.addButton(b=>b.setButtonText(tr("Save","保存")).onClick(async()=>{try{const endpoint=this.readSettings().agent.endpoint,token=input.value.trim();if(!endpoint||!validAgentToken(token))throw Error(tr("Configure the address and a token of at least 32 characters.","请配置地址及至少 32 字符的令牌。"));if(!writeDeviceSecret(this.app,await agentSecretId(endpoint),token))throw Error(tr("Secret Storage requires Obsidian 1.11.4 or later.","密钥存储需要 Obsidian 1.11.4 或更新版本。"));input.value="";new Notice(tr("Token saved","令牌已保存"));}catch(error){new Notice(String(error));}}));
        setting.addButton(b=>b.setButtonText(tr("Clear","清除")).onClick(async()=>{const endpoint=this.readSettings().agent.endpoint;if(endpoint&&!writeDeviceSecret(this.app,await agentSecretId(endpoint),"")){new Notice(tr("Secret Storage requires Obsidian 1.11.4 or later.","密钥存储需要 Obsidian 1.11.4 或更新版本。"));return;}input.value="";}));
      }}
    ]}];
  }

  private workspaceGroups(): Group[] {
    return [{type:"group",heading:tr("Workspace","工作台"),items:[{
      name:tr("Replace file explorer","替换文件管理器"),
      desc:tr("Use virtual folders and projects. Existing files keep their paths. New notes have stable IDs and imported attachments are deduplicated. Disabling restores the native explorer without deleting data.","使用虚拟文件夹和项目。已有文件保留路径；新笔记使用稳定 ID，新导入附件去重。关闭后恢复原生文件管理器，不删除数据。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().workspaceEnabled).onChange(workspaceEnabled=>this.persist({...this.readSettings(),workspaceEnabled}))),
    },{
      name:tr("Replace new tab","替换新标签页"),
      desc:tr("Show a customizable card dashboard in empty tabs. The native tab and drag-and-drop behavior is retained.","在空白标签页中显示可自定义的卡片面板，保留原生标签页及拖放行为。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().dashboardEnabled).onChange(dashboardEnabled=>this.persist({...this.readSettings(),dashboardEnabled}))),
    },{
      name:tr("Daily note organization","日记所属虚拟文件夹"),
      desc:tr("Choose where newly created daily notes are organized. Existing notes are not moved. If the selected organization is removed or archived, use All resources.","设置新建日记所属的虚拟文件夹。已有日记不移动；所选组织删除或归档后，使用全部资源。"),
      render:setting=>setting.addDropdown(d=>{
        const value=this.readSettings().dailyNoteScope;
        d.addOption("current",tr("Current organization","当前组织")).addOption(ROOT_SCOPE,tr("All resources","全部资源"));
        for(const c of workspaceStore(this.app)?.listCollections()??[])if(c.kind!=="query")d.addOption(COLLECTION_SCOPE+c.id,c.title);
        if(!Array.from(d.selectEl.options).some(o=>o.value===value))d.addOption(value,tr("Unavailable organization (All resources)","组织不可用（全部资源）"));
        d.setValue(value).onChange(dailyNoteScope=>this.persist({...this.readSettings(),dailyNoteScope}));
      }),
    },{
      name:tr("Two-column minimum width","双列布局最小宽度"),
      desc:tr("Switch to two columns when the available workspace pane width reaches this value (360–2000 CSS px).","工作台实际可用宽度达到该值时切换为双列，单位为 CSS 像素（360–2000）。"),
      render:setting=>setting.addText(t=>{
        t.inputEl.type="number";t.inputEl.min="360";t.inputEl.max="2000";t.inputEl.step="1";
        t.setValue(String(this.readSettings().workspaceTwoColumnWidth));
        t.inputEl.addEventListener("change",()=>{
          const value=t.inputEl.valueAsNumber;
          if(Number.isInteger(value)&&numberInRange(value,360,2000))void this.persist({...this.readSettings(),workspaceTwoColumnWidth:value});
          else t.setValue(String(this.readSettings().workspaceTwoColumnWidth));
        });
      }),
    },{
      name:tr("Hide shortcut extension","隐藏界面快捷方式后缀"),
      desc:tr("Hide .link in workspace and Notebook Navigator labels without renaming the file.","仅隐藏工作台和 Notebook Navigator 中的 .link 后缀，不修改实际文件名。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().hideLinkExtension).onChange(hideLinkExtension=>this.persist({...this.readSettings(),hideLinkExtension}))),
    },{
      name:tr("Drag tags onto notes","拖拽标签到笔记"),
      desc:tr("Drag an existing tag from workspace navigation onto a Markdown note to add it. Dragging notes onto tags remains available.","将工作台导航中的现有标签拖到 Markdown 笔记上，即可添加该标签。关闭不影响将笔记拖到标签上的操作。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().workspaceTagDragEnabled).onChange(workspaceTagDragEnabled=>this.persist({...this.readSettings(),workspaceTagDragEnabled}))),
    },{
      name:tr("Hide empty unreferenced attachments","自动隐藏空的未引用附件入口"),
      desc:tr("Show the entry only when there are unreferenced attachments.","没有未引用附件时隐藏入口，有附件时自动显示。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().workspaceHideEmptyUnreferenced).onChange(workspaceHideEmptyUnreferenced=>this.persist({...this.readSettings(),workspaceHideEmptyUnreferenced}))),
    },{
      name:tr("Hide empty shortcuts","自动隐藏空的快捷入口"),
      desc:tr("Show shortcuts only when at least one shortcut is available.","没有快捷入口条目时隐藏该分组，添加快捷入口后自动显示。"),
      render:setting=>setting.addToggle(t=>t.setValue(this.readSettings().workspaceHideEmptyShortcuts).onChange(workspaceHideEmptyShortcuts=>this.persist({...this.readSettings(),workspaceHideEmptyShortcuts}))),
    },{
      name:tr("Calendar position","日历位置"),
      desc:tr("Place the expandable calendar at the top or bottom of workspace navigation.","选择可展开日历在工作台导航的顶部或底部。"),
      render:setting=>setting.addDropdown(d=>d.addOption("top",tr("Top","顶部")).addOption("bottom",tr("Bottom","底部")).setValue(this.readSettings().workspaceCalendarPosition).onChange(value=>this.persist({...this.readSettings(),workspaceCalendarPosition:value==="top"?"top":"bottom"}))),
    }]},...(["nav","list"] as const).map(pane=>({
      type:"group" as const,heading:pane==="nav"?tr("Navigation toolbar","导航栏工具栏"):tr("Resource list toolbar","资源列表工具栏"),
      items:(pane==="nav"?NAV_ACTIONS:LIST_ACTIONS).map(id=>({
        name:tr(...actionLabels[id]),
        desc:tr("On: show in the header when space permits. Off: keep only in More.","开启：空间允许时显示于顶部。关闭：仅放入更多菜单。"),
        render:(setting:Setting)=>setting.addToggle(t=>t.setValue((this.readSettings().workspaceToolbar[pane] as string[]).includes(id)).onChange(on=>{
          const current=this.readSettings(),old=current.workspaceToolbar,ids=new Set<string>(old[pane]);
          if(on)ids.add(id);else ids.delete(id);
          return this.persist({...current,workspaceToolbar:readToolbar({...old,[pane]:[...ids]})});
        }))
      }))
    })),{type:"group",heading:tr("Toolbar defaults","工具栏默认值"),items:[{
      name:tr("Reset workspace toolbars","重置工作台工具栏"),desc:tr("Restore only the toolbar placement preferences.","仅恢复按钮位置偏好。"),
      render:setting=>setting.addButton(b=>b.setButtonText(tr("Restore defaults","恢复默认值")).onClick(async()=>{await this.persist({...this.readSettings(),workspaceToolbar:readToolbar(defaultToolbar)});this.refreshSettings();}))
    }]}];
  }

  private editorGroups(): Group[] {
    const row = (name: Label, description: Label, render: Row["render"]): Row =>
      ({ name: tr(...name), desc: tr(...description), render });
    const group = (name: Label, items: Row[]): Group => ({ type: "group", heading: tr(...name), items });
    const setFormat = <K extends keyof FormatSettings>(key: K, value: FormatSettings[K]): Promise<void> =>
      this.persist({ ...this.readSettings(), format: { ...this.readSettings().format, [key]: value } });
    const editorOptions = new Map(options.map(([key, name, description]): [BooleanOption, Row] => [key, {
        name: tr(...name),
        desc: tr(...description),
        render: (setting: Setting): void => {
          setting.addToggle(toggle => toggle.setValue(this.readSettings()[key]).onChange(value =>
            this.persist({ ...this.readSettings(), [key]: value }),
          ));
        },
    }]));
    const select = <K extends keyof FormatSettings>(key: K, name: Label, desc: Label, values: [FormatSettings[K] & string, Label][]): Row =>
      row(name, desc, setting => {
        setting.addDropdown(dropdown => {
          for (const [value, title] of values) dropdown.addOption(value, tr(...title));
          dropdown.setValue(String(this.readSettings().format[key])).onChange(value => {
            const match = values.find(([option]) => option === value);
            if (match) return setFormat(key, match[0]);
          });
        });
      });
    const toggle = (key: "useTabs" | "preserveFrontmatter" | "cjkSpacing", name: Label, desc: Label): Row =>
      row(name, desc, setting => {
        setting.addToggle(control => control.setValue(this.readSettings().format[key])
          .onChange(value => setFormat(key, value)));
      });
    const number = (key: "printWidth" | "tabWidth", name: Label, desc: Label, max: number): Row =>
      row(name, desc, setting => {
        setting.addText(control => {
          control.inputEl.type = "number";
          control.inputEl.min = "1";
          control.inputEl.max = String(max);
          control.setValue(String(this.readSettings().format[key]));
          control.inputEl.addEventListener("change", () => {
            const value = control.inputEl.valueAsNumber;
            if (numberInRange(value, 1, max)) void setFormat(key, value);
            else control.setValue(String(this.readSettings().format[key]));
          });
        });
      });
    return [
      group(["Editing", "编辑行为"], ["enabled", "replaceSourceMode", "spellcheck", "showFallbackNotice", "documentViewsEnabled","autoImageNameFromRemark"]
        .map(key => editorOptions.get(key as BooleanOption)!)),
      group(["Office document rendering","Office 文档排版"],[
        row(["Preview engine","预览引擎"],["Automatic uses installed LibreOffice locally on desktop. Basic preview is approximate. The configured conversion service receives the document only when explicitly selected.","自动模式在桌面使用已安装的 LibreOffice，本地轻量预览仅供参考；仅明确选择转换服务时才发送文档。"],setting=>{
          setting.addDropdown(d=>d.addOption("auto",tr("Automatic (local preferred)","自动（优先本机排版）")).addOption("server",tr("Self-hosted LibreOffice / Gotenberg","自托管 LibreOffice / Gotenberg")).addOption("basic",tr("Basic offline preview","轻量离线预览")).setValue(this.readSettings().officePreviewMode).onChange(value=>this.persist({...this.readSettings(),officePreviewMode:value as OfficePreviewMode})));
        }),
        row(["Conversion server","转换服务地址"],["Base URL of your trusted Gotenberg service. Remote addresses must use HTTPS. Reopen the document after changing settings.","可信 Gotenberg 服务的基础地址。远端须使用 HTTPS；更改后重新打开文档生效。"],setting=>{
          setting.addText(t=>{t.setPlaceholder("https://office.example.org/").setValue(this.readSettings().officePreviewServer);t.inputEl.addEventListener("change",()=>{try{const value=officeServerUrl(t.getValue());t.setValue(value);void this.persist({...this.readSettings(),officePreviewServer:value});}catch(error){new Notice(String(error));t.setValue(this.readSettings().officePreviewServer);}});});
        }),
        row(["Conversion service authorization","转换服务认证"],["Optional Basic or Bearer authorization header; stored in Obsidian Secret Storage for the configured endpoint, not plugin settings. Leave blank to retain it.","可选 Basic 或 Bearer 认证头，仅保存在对应地址的 Obsidian 密钥存储中，不写入插件设置；留空保留原值。"],setting=>{
          let secret:HTMLInputElement;
          setting.addText(t=>{secret=t.inputEl;secret.type="password";secret.autocomplete="new-password";t.setPlaceholder("Bearer …");});
          setting.addButton(b=>b.setButtonText(tr("Save","保存")).onClick(async()=>{try{
            const endpoint=this.readSettings().officePreviewServer,value=secret.value.trim();
            if(!endpoint||!value||!/^(?:Bearer|Basic) [^\r\n]+$/.test(value))throw Error(tr("Enter a server address and Basic or Bearer authorization.","请输入服务地址及 Basic 或 Bearer 认证头。"));
            if(!writeDeviceSecret(this.app,await officeAuthKey(endpoint),value))throw Error(tr("Secret Storage requires Obsidian 1.11.4 or later.","密钥存储需要 Obsidian 1.11.4 或更新版本。"));secret.value="";new Notice(tr("Authorization saved","认证已保存"));
          }catch(error){new Notice(String(error));}}));
          setting.addButton(b=>b.setButtonText(tr("Clear","清除")).onClick(async()=>{const endpoint=this.readSettings().officePreviewServer;if(endpoint&&writeDeviceSecret(this.app,await officeAuthKey(endpoint),"")){secret.value="";new Notice(tr("Authorization cleared","认证已清除"));}}));
        })
      ]),
      group(["Appearance", "界面与手机"], [
        editorOptions.get("toolbar")!,
        row(["Mobile toolbar position", "手机工具栏位置"], ["Choose between the note header and the area above the keyboard. Desktop always uses the note header.", "选择笔记顶栏或键盘上方；桌面端始终使用笔记顶栏。"], setting => {
          setting.addDropdown(control => control.addOption("header", tr("Top header", "顶部"))
            .addOption("keyboard", tr("Above keyboard", "键盘上方"))
            .setValue(this.readSettings().mobileToolbarPosition)
            .onChange(value => this.persist({ ...this.readSettings(), mobileToolbarPosition: value === "header" ? "header" : "keyboard" })));
        }),
        editorOptions.get("readableLineLength")!,
      ]),
      group(["Typography", "文字排版"], [editorOptions.get("autoSpacing")!]),
      group(["Markdown formatting", "Markdown 自动格式化"], [
        select("trigger", ["When to format", "格式化时机"], ["Automatic formatting applies to notes edited in this pane.", "自动格式化适用于在本窗格中编辑过的笔记。"], [
          ["manual", ["Command only", "仅手动命令"]], ["blur", ["On leaving the editor", "离开编辑器时"]],
        ]),
        number("printWidth", ["Print width", "目标行宽"], ["Target column count for wrapping prose and supported code.", "正文和受支持代码换行时参考的列数。"], 500),
        number("tabWidth", ["Indent width", "缩进宽度"], ["Spaces per indentation level.", "每级缩进的空格数。"], 16),
        toggle("useTabs", ["Use tabs", "使用制表符"], ["Apply to supported embedded languages.", "适用于支持的嵌入代码。"]),
        select("proseWrap", ["Prose wrapping", "正文换行"], ["Choose how prose should wrap.", "选择正文的换行策略。"], [
          ["preserve", ["Preserve", "保留"]], ["always", ["Wrap to print width", "按行宽换行"]], ["never", ["Join paragraph lines", "合并段内行"]],
        ]),
        select("endOfLine", ["Line endings", "换行符"], ["Line ending used for formatted Markdown.", "格式化后的 Markdown 换行符。"], [
          ["auto", ["Preserve existing", "保留已有样式"]], ["lf", ["LF", "LF"]], ["crlf", ["CRLF", "CRLF"]], ["cr", ["CR", "CR"]],
        ]),
        select("bullet", ["Unordered list marker", "无序列表标记"], ["Marker used for formatted lists.", "格式化时使用的无序列表标记。"], [
          ["-", ["Hyphen (-)", "短横线 (-)"]], ["*", ["Asterisk (*)", "星号 (*)"]], ["+", ["Plus (+)", "加号 (+)"]],
        ]),
        toggle("preserveFrontmatter", ["Preserve YAML properties", "保留 YAML 属性原样"], ["Keep existing YAML property formatting.", "保留已有 YAML 属性的写法。"]),
        toggle("cjkSpacing", ["Apply Chinese spacing", "同时整理中英文空格"], ["Add spacing in prose during Markdown formatting.", "格式化 Markdown 时同时整理正文间距。"]),
      ]),
      group(["Embedded code and custom options", "代码块与自定义选项"], [
        select("embeddedLanguageFormatting", ["Format code blocks", "格式化代码块"], ["Support includes JS, TS, JSON, CSS, HTML, YAML, and GraphQL.", "支持 JS、TS、JSON、CSS、HTML、YAML、GraphQL 等。"], [
          ["off", ["Keep code unchanged", "保留代码原样"]], ["auto", ["Format recognized languages", "格式化可识别语言"]],
        ]),
        row(["Advanced formatting options (JSON)", "高级格式化选项（JSON）"], [
          "Overrides the options above. Supports quotes, semicolons, trailing commas, brackets, HTML whitespace and pragma options.",
          "优先于上面的选项。支持引号、分号、尾逗号、括号、HTML 空白和 pragma 等选项。",
        ], setting => {
          setting.addTextArea(control => {
            control.inputEl.rows = 4;
            control.setPlaceholder('{"singleQuote": true, "semi": false, "trailingComma": "all"}')
              .setValue(this.readSettings().format.custom);
            control.inputEl.addEventListener("change", () => {
              try {
                parseCustomOptions(control.getValue());
                control.inputEl.removeAttribute("aria-invalid");
                void setFormat("custom", control.getValue());
              } catch (error) {
                control.inputEl.setAttribute("aria-invalid", "true");
                new Notice(tr("Invalid formatting options JSON or unsupported option.", "格式化选项 JSON 无效或包含不支持的选项。") + " " + (error as Error).message);
              }
            });
          });
        }),
      ]),
      group(["Note exports","笔记导出"],[
        row(["Export and share","导出并共享"],["Exports are prepared outside the vault. Keep a result only by explicitly saving it to the workspace.","导出文件在库外生成，通过共享或下载交付；仅主动保存时进入工作台。"],setting=>{setting.addButton(b=>b.setButtonText(tr("Open export","打开导出")).onClick(async()=>{const file=this.app.workspace.getActiveFile();if(!file){new Notice(tr("Open a file first","请先打开文件"));return;}const {openResourceExport}=await import("./export-note");const {workspaceStore}=await import("./workspace-store");(this.app as App&{setting?:{close():void}}).setting?.close();openResourceExport(this.app,[file],workspaceStore(this.app)?.scope||"all");}));}),
      ]),
      group(["Reset", "恢复默认"], [
        row(["Reset editor settings", "重置编辑器设置"], ["Restore the default editor settings.", "恢复编辑器的默认设置。"], setting => {
          setting.addButton(button => button.setButtonText(tr("Restore defaults", "恢复默认值"))
            .onClick(async () => {
              await this.persist(resetEditorSettings(this.readSettings()));
              this.refreshSettings();
            }));
        }),
      ]),
    ];
  }

  private refreshSettings(): void {
    if (typeof this.update === "function") this.update();
    else this.display();
  }

  private async persist(settings: EditorSettings): Promise<void> {
    try {
      await this.saveSettings(settings);
    } catch (error) {
      console.error("Compressed Obsidian: could not save settings", error);
      new Notice(tr("Could not save Compressed Obsidian settings.", "无法保存 Compressed Obsidian 的设置。"));
      this.refreshSettings();
    }
  }
}
