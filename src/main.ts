import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import { editorExtension, type NoteEditor } from "./obsidian-editor";
import { EditorSettingsTab, defaults, loadSettings, tr, type EditorSettings } from "./settings";
import { formatMarkdownSpacing } from "./spacing";

export default class CompressedObsidian extends Plugin {
  private editorSettings = { ...defaults };
  private savedSettings = this.editorSettings;
  private readonly editors = new Set<NoteEditor>();
  private settingsWrite = Promise.resolve();

  async onload(): Promise<void> {
    this.editorSettings = this.savedSettings = loadSettings(await this.loadData());
    this.registerEditorExtension(editorExtension(this.app, () => this.editorSettings, this.editors));
    this.addSettingTab(new EditorSettingsTab(this.app, this, () => this.editorSettings, settings => this.updateSettings(settings)));
    this.registerEvent(this.app.workspace.on("file-open", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("layout-change", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("active-leaf-change", this.refreshEditors));
    this.registerEvent(this.app.vault.on("rename", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile && file.extension === "md") {
        menu.addItem(item => item.setTitle(tr("Export note", "导出笔记")).setIcon("download")
          .onClick(() => this.openExport(file)));
      }
    }));

    this.addCommand({
      id: "export-note",
      name: tr("Export current note", "导出当前笔记"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (file?.extension !== "md") return false;
        if (!checking) void this.openExport(file);
        return true;
      },
    });

    this.addCommand({
      id: "format-markdown",
      name: tr("Format Markdown in current note", "格式化当前笔记的 Markdown"),
      checkCallback: checking => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editor = view?.getMode() === "source" && [...this.editors].find(item => item.owner === view);
        if (editor && !checking) void editor.format(true);
        return Boolean(editor);
      },
    });

    this.addCommand({
      id: "toggle-editor",
      name: tr("Toggle MDXEditor for the active note", "切换当前笔记的 MDXEditor"),
      checkCallback: checking => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const editor = view && [...this.editors].find(item => item.owner === view && item.canToggle());
        if (editor && !checking) editor.toggle();
        return Boolean(editor);
      },
    });

    this.addCommand({
      id: "format-cjk-spacing",
      name: tr("Format Chinese spacing in current note", "整理当前笔记的中英文空格"),
      editorCallback: (editor, context) => {
        if (!(context instanceof MarkdownView) || !context.file) return;
        const offsets = formatMarkdownSpacing(editor.getValue());
        if (!offsets.length) {
          new Notice(tr("No spacing changes needed.", "当前笔记无需整理空格。"));
          return;
        }
        editor.transaction({ changes: offsets.map(offset => ({
          from: editor.offsetToPos(offset), text: " ",
        })) });
      },
    });
  }

  onunload(): void {
    for (const editor of this.editors) editor.destroy();
  }

  private readonly refreshEditors = (): void => {
    for (const editor of this.editors) editor.schedule();
  };

  private async openExport(file: TFile): Promise<void> {
    const { ExportNoteModal } = await import("./export-note");
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const value = view?.file === file && view.getMode() === "source" ? view.editor.getValue() : undefined;
    new ExportNoteModal(this.app, file, async () => value ?? await this.app.vault.cachedRead(file), this.editorSettings.exportFolder).open();
  }

  private async updateSettings(settings: EditorSettings): Promise<void> {
    this.editorSettings = settings;
    this.refreshEditors();
    const write = this.settingsWrite.then(async () => {
      await this.saveData(settings);
      this.savedSettings = settings;
    });
    this.settingsWrite = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      if (this.editorSettings === settings) {
        this.editorSettings = this.savedSettings;
        this.refreshEditors();
      }
      throw error;
    }
  }
}
