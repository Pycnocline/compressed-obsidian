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
import type { App, MenuItem, TFile, TFolder } from "obsidian";

export interface CommandEntry {
  id: string;
  name: string;
}

interface CommandsBridge {
  listCommands?: () => CommandEntry[];
  executeCommandById?: (id: string) => boolean;
}

interface ViewRegistryBridge {
  viewByType?: Record<string, unknown> | Map<string, unknown>;
  isViewRegistered?: (type: string) => boolean;
}

export interface NavigatorMenus {
  registerFileMenu?: (callback: (context: {
    file: TFile;
    selection: { mode: string };
    addItem: (callback: (item: MenuItem) => void) => void;
  }) => void) => () => void;
  registerFolderMenu?: (callback: (context: {
    folder: TFolder;
    addItem: (callback: (item: MenuItem) => void) => void;
  }) => void) => () => void;
}

export interface NavigatorBridge {
  menus?: NavigatorMenus;
}

function internalApp(app: App): App & {
  commands?: CommandsBridge;
  viewRegistry?: ViewRegistryBridge;
  plugins?: { plugins?: Record<string, { api?: NavigatorBridge }> };
} {
  return app as ReturnType<typeof internalApp>;
}

export function registeredViewTypes(app: App): string[] {
  const registry = internalApp(app).viewRegistry?.viewByType;
  if (!registry) return [];
  if (registry instanceof Map) return [...registry.keys()];
  return Object.keys(registry);
}

export function viewExists(app: App, type: string): boolean | undefined {
  const registry = internalApp(app).viewRegistry;
  if (typeof registry?.isViewRegistered === "function") {
    return registry.isViewRegistered(type);
  }
  if (registry?.viewByType) {
    return registeredViewTypes(app).includes(type);
  }
  return undefined;
}

export function availableCommands(app: App): CommandEntry[] {
  try {
    const commands = internalApp(app).commands?.listCommands?.();
    if (!Array.isArray(commands)) return [];
    return commands.filter((command) =>
      typeof command?.id === "string" && typeof command?.name === "string");
  } catch {
    return [];
  }
}

export function executeCommand(app: App, id: string): boolean {
  const bridge = internalApp(app).commands;
  if (typeof bridge?.executeCommandById !== "function") {
    throw new Error("当前 Obsidian 版本未提供插件命令执行接口");
  }
  return bridge.executeCommandById(id);
}

export function notebookNavigator(app: App): NavigatorBridge | undefined {
  return internalApp(app).plugins?.plugins?.["notebook-navigator"]?.api;
}
