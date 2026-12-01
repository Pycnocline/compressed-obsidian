import { App, Notice, PluginSettingTab, Setting, getLanguage, type Plugin } from "obsidian";

export interface EditorSettings {
  enabled: boolean;
  replaceSourceMode: boolean;
  toolbar: boolean;
  spellcheck: boolean;
  autoSpacing: boolean;
  readableLineLength: boolean;
  showFallbackNotice: boolean;
}

export const defaults: EditorSettings = {
  enabled: true,
  replaceSourceMode: false,
  toolbar: true,
  spellcheck: true,
  autoSpacing: true,
  readableLineLength: true,
  showFallbackNotice: true,
};

export function loadSettings(data: unknown): EditorSettings {
  const settings = { ...defaults };
  if (typeof data === "object" && data !== null) {
    const values = data as Record<string, unknown>;
    for (const key of Object.keys(defaults) as (keyof EditorSettings)[]) {
      const value = values[key];
      if (typeof value === "boolean") settings[key] = value;
    }
  }
  return settings;
}

export const tr = (english: string, chinese: string): string =>
  getLanguage().startsWith("zh") ? chinese : english;

const options: [keyof EditorSettings, [string, string], [string, string]][] = [
  ["enabled", ["Replace the editor", "替换编辑器"],
    ["Use MDXEditor in Markdown notes opened in Live Preview.", "在实时预览模式下使用 MDXEditor 编辑 Markdown 笔记。"]],
  ["replaceSourceMode", ["Replace source mode too", "同时替换源码模式"],
    ["Use MDXEditor when Obsidian is in Source mode.", "在 Obsidian 的源码模式下也使用 MDXEditor。"]],
  ["toolbar", ["Formatting toolbar", "格式工具栏"],
    ["Show editing and insertion controls above the note.", "在笔记上方显示格式与插入控件。"]],
  ["spellcheck", ["Spell check", "拼写检查"],
    ["Check spelling while typing in MDXEditor.", "在 MDXEditor 输入时检查拼写。"]],
  ["autoSpacing", ["Automatic CJK spacing", "自动中英文空格"],
    ["Add a space between Chinese characters and Latin letters or digits while typing in MDXEditor.", "在 MDXEditor 输入时，为汉字与拉丁字母或数字之间自动添加空格。"]],
  ["readableLineLength", ["Readable line length", "限制可读行宽"],
    ["Limit the width of the editing area.", "限制编辑区域的最大宽度。"]],
  ["showFallbackNotice", ["Show compatibility messages", "显示兼容提示"],
    ["Explain when a note opens in the native editor.", "笔记切回原生编辑器时显示原因。"]],
];

export class EditorSettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private readonly readSettings: () => EditorSettings,
    private readonly saveSettings: (settings: EditorSettings) => Promise<void>,
  ) {
    super(app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    new Setting(this.containerEl).setName("MDXEditor").setHeading();
    for (const definition of this.getSettingDefinitions()) {
      definition.render(new Setting(this.containerEl).setName(definition.name).setDesc(definition.desc));
    }
  }

  getSettingDefinitions() {
    return [
      ...options.map(([key, name, description]) => ({
        name: tr(...name),
        desc: tr(...description),
        render: (setting: Setting): void => {
          setting.addToggle(toggle => toggle.setValue(this.readSettings()[key]).onChange(value =>
            this.persist({ ...this.readSettings(), [key]: value }),
          ));
        },
      })),
      {
        name: tr("Reset settings", "重置设置"),
        desc: tr("Restore the default editor settings.", "恢复编辑器的默认设置。"),
        render: (setting: Setting): void => {
          setting.addButton(button => button.setButtonText(tr("Restore defaults", "恢复默认值"))
            .onClick(async () => {
              await this.persist({ ...defaults });
              this.refreshSettings();
            }));
        },
      },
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
