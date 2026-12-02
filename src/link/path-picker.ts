/* Incorporated from Pycnocline/obsidian.link, commit ed3876ea9e5356f69d2beae7527180f8ced566de.
MIT License

Copyright (c) 2026 Pycnocline

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { App, TFile, TFolder } from "obsidian";
import { InlinePicker } from "../inline-panel";
import { validCoverPath } from "./shortcut";

interface FolderOption {
  path: string;
  display: string;
}

export class FolderPickerModal extends InlinePicker<FolderOption> {
  constructor(app: App, private readonly onPicked: (folder: string) => void) {
    super(app,"workspace");
    this.setPlaceholder("选择保存目录；可搜索文件夹名称或路径");
  }

  getItems(): FolderOption[] {
    const folders: FolderOption[] = [{ path: "", display: "Vault 根目录" }];
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder && file.path !== "/") {
        folders.push({ path: file.path, display: file.path });
      }
    }
    return folders;
  }

  getItemText(folder: FolderOption): string {
    return folder.display;
  }

  onChooseItem(folder: FolderOption): void {
    this.onPicked(folder.path);
  }
}

export class ImagePickerModal extends InlinePicker<TFile> {
  constructor(app: App, private readonly onPicked: (path: string) => void) {
    super(app,"workspace");
    this.setPlaceholder("搜索图片名称或路径");
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles().filter((file) => validCoverPath(file.path));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onPicked(file.path);
  }
}