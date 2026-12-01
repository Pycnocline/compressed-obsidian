import { workspaceStore } from "./workspace-store";
import { Modal, Notice, Setting, TFolder, normalizePath, type App, type TFile } from "obsidian";
import { exportSource, safeExportName } from "./export-assets";
import { portableHtml, portableText, renderExport } from "./export-render";
import { tr, validExportFolder } from "./settings";

const formats = {
  pdf: "PDF (.pdf)",
  docx: "Word (.docx)",
  html: "HTML (.html)",
  md: "Markdown (.md)",
  txt: "Plain text (.txt)",
  rtf: "Rich Text (.rtf)",
  epub: "EPUB (.epub)",
  zip: "Markdown, HTML, text and attachments (.zip)",
};
type ExportFormat = keyof typeof formats;

async function ensureFolder(app: App, path: string): Promise<void> {
  let current = "";
  for (const part of path.split("/")) {
    current = current ? current + "/" + part : part;
    const entry = app.vault.getAbstractFileByPath(current);
    if (entry && !(entry instanceof TFolder)) throw new Error("Export path is already a file: " + current);
    if (!entry) {
      try { await app.vault.createFolder(current); } catch (error) {
        if (!(app.vault.getAbstractFileByPath(current) instanceof TFolder)) throw error;
      }
    }
  }
}

async function newExportFolder(app: App, directory: string, filename: string): Promise<string> {
  await ensureFolder(app, directory);
  for (let index = 1; index <= 999; index++) {
    const target = directory + "/" + (index === 1 ? filename : `${filename} (${index})`);
    if (app.vault.getAbstractFileByPath(target)) continue;
    try {
      await app.vault.createFolder(target);
      return target;
    } catch (error) {
      if (!app.vault.getAbstractFileByPath(target)) throw error;
    }
  }
  throw new Error("Could not choose a unique export directory.");
}

export async function buildNoteExport(app: App, document: Document, file: TFile, markdown: string, format: ExportFormat) {
  const source = await exportSource(app, file, markdown);
  if (format === "md") return { content: source.markdown, assets: source.assets, missing: source.missing };
  const title = workspaceStore(app)?.titleFor(file) || file.basename;
  const article = await renderExport(app, document, file.path, title, source);
  const language = tr("en", "zh-CN");
  let content: ArrayBuffer | string;
  switch (format) {
    case "html": content = portableHtml(article, title, language); break;
    case "txt": content = portableText(article); break;
    case "docx": content = await (await import("./export-word")).wordNote(title, article, source.assets); break;
    case "pdf": content = await (await import("./export-pdf")).pdfNote(title, article, source.assets); break;
    case "rtf": content = await (await import("./export-portable")).rtfNote(article, source.assets); break;
    case "epub":
      content = await (await import("./export-portable")).epubNote(title, language, article, source.assets);
      break;
    case "zip":
      content = await (await import("./export-portable")).zipNote(title, safeExportName(title), language, source.markdown, article, source.assets);
      break;
  }
  return { content, assets: format === "zip" || format === "epub" ? [] : source.assets, missing: source.missing };
}

export async function saveNoteExport(app: App, document: Document, file: TFile, markdown: string, format: ExportFormat, folder: string) {
  if (!validExportFolder(folder)) throw new Error("Use a path within the current vault.");
  const result = await buildNoteExport(app, document, file, markdown, format);
  const basename = safeExportName(workspaceStore(app)?.titleFor(file) || file.basename);
  const target = await newExportFolder(app, normalizePath(folder.trim()), basename);
  if (result.assets.length) {
    await app.vault.createFolder(target + "/attachments");
    for (const asset of result.assets) await app.vault.createBinary(target + "/" + asset.path, asset.bytes);
  }
  const path = `${target}/${basename}.${format}`;
  if (typeof result.content === "string") await app.vault.create(path, result.content);
  else await app.vault.createBinary(path, result.content);
  return { path, missing: result.missing };
}

export class ExportNoteModal extends Modal {
  private format: ExportFormat = "pdf";
  private busy = false;

  constructor(app: App, private readonly file: TFile, private readonly read: () => Promise<string>, private readonly directory: string) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(tr("Export note", "导出笔记"));
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: workspaceStore(this.app)?.titleFor(this.file) || this.file.basename });
    new Setting(this.contentEl).setName(tr("File format", "文件格式")).addDropdown(dropdown => {
      for (const [value, label] of Object.entries(formats)) {
        const text = value === "txt" ? tr(label, "纯文本 (.txt)") :
          value === "zip" ? tr(label, "Markdown、HTML、纯文本及附件 (.zip)") : label;
        dropdown.addOption(value, text);
      }
      dropdown.setValue(this.format).onChange(value => { this.format = value as ExportFormat; });
    });
    new Setting(this.contentEl)
      .setName(tr("Export location", "导出位置"))
      .setDesc(tr(
        `A new folder in ${this.directory}. Vault attachments are included with the export.`,
        `在 ${this.directory} 下新建文件夹，并随导出结果附带库内附件。`,
      ))
      .addButton(button => button.setCta().setButtonText(tr("Export", "导出")).onClick(async () => {
        if (this.busy) return;
        this.busy = true;
        button.setDisabled(true).setButtonText(tr("Exporting…", "正在导出…"));
        try {
          const result = await saveNoteExport(this.app, this.contentEl.ownerDocument, this.file, await this.read(), this.format, this.directory);
          new Notice(tr("Exported to ", "已导出到 ") + result.path, 9000);
          if (result.missing.length) new Notice(tr(
            `${result.missing.length} attachment(s) or embedded sections could not be resolved.`,
            `有 ${result.missing.length} 个附件或嵌入章节未能解析。`,
          ), 9000);
          this.close();
        } catch (error) {
          new Notice(tr("Could not export this note. ", "无法导出笔记。") + (error as Error).message, 9000);
          console.error("Compressed Obsidian: export failed", error);
        } finally {
          this.busy = false;
          button.setDisabled(false).setButtonText(tr("Export", "导出"));
        }
      }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
