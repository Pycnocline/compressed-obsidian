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
import { Menu, Plugin, View, WorkspaceLeaf, Workspace, EventRef } from "obsidian";
import { SHORTCUT_VIEW_TYPE } from "./shortcut";

// Obsidian emits this for tab menus, including plugin views without files.
// This event and View.onTabMenu are not yet in the public type declarations.
type LeafMenuWorkspace = Workspace & {
  on(name: "leaf-menu", callback: (menu: Menu, leaf: WorkspaceLeaf) => void): EventRef;
};
type TabMenuView = View & { onTabMenu?: (menu: Menu) => void };

export class TabShortcutMenu {
  private readonly handled = new WeakSet<Menu>();

  constructor(
    private readonly plugin: Plugin,
    private readonly capture: (leaf: WorkspaceLeaf) => void
  ) {}

  register(): void {
    const workspace = this.plugin.app.workspace as LeafMenuWorkspace;
    this.plugin.registerEvent(workspace.on("leaf-menu", (menu, leaf) => {
      this.add(menu, leaf);
    }));

    // For a background tab the leaf-menu event may not fire. Wrap the
    // core prototype only when the API exists; restore it upon unload.
    const proto = View.prototype as TabMenuView;
    const original = proto.onTabMenu;
    if (typeof original !== "function") return;
    let active = true;
    const add=(menu:Menu,leaf:WorkspaceLeaf)=>this.add(menu,leaf);
    const patched = function (this: View, menu: Menu): void {
      original.call(this, menu);
      if (!active) return;
      try {
        add(menu, this.leaf);
      } catch (error) {
        console.error("[obsidian-link] 无法扩展标签页菜单", error);
      }
    };
    proto.onTabMenu = patched;
    this.plugin.register(() => {
      active = false;
      if (proto.onTabMenu === patched) proto.onTabMenu = original;
    });
  }

  onFileMenu(menu: Menu, source: string, leaf?: WorkspaceLeaf): boolean {
    if (source !== "tab-header" && source !== "more-options") return false;
    if (leaf) this.add(menu, leaf);
    return true;
  }

  add(menu: Menu, leaf: WorkspaceLeaf | null | undefined): void {
    if (!leaf || this.handled.has(menu)) return;
    const type = leaf.getViewState().type;
    if (!type || type === "empty" || type === SHORTCUT_VIEW_TYPE) return;
    this.handled.add(menu);
    menu.addItem((item) => {
      item.setTitle("将此标签页添加为快捷方式")
        .setIcon("link")
        .onClick(() => this.capture(leaf));
    });
  }
}
