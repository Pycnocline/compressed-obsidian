import {SETTINGS_SCHEMA_VERSION,prepareSettingsMigration,serializeSettings,type SettingsPersistenceMeta} from "./data-migration";
import {workspaceDocuments,observeDocuments} from "./workspace-documents";
import {needsResolution,syncResultText} from "./sync-report";
import {GeminiPanel} from "./gemini-panel";
import {AgentWorkspace} from "./agent-workspace";
import {NoteCountBridge} from "./note-count-bridge";
import {AgentVault} from "./agent-vault";
import {Dashboard} from "./dashboard";
import {NoteCreation} from "./note-creation";
import {FileSyncIndicator} from "./file-sync-indicator";
import {SyncController} from "./sync-controller";
import {CollaborationIndicator} from "./collaboration-indicator";
import {SyncSettingsView} from "./sync-panel";
import { MarkdownView, Notice, Plugin, TFile } from "obsidian";
import { editorExtension, type NoteEditor } from "./obsidian-editor";
import { EditorSettingsTab, defaults, loadSettings, tr, type EditorSettings } from "./settings";
import { formatMarkdownSpacing } from "./spacing";
import {WorkspaceSearch} from "./workspace-search";
import {NoteTagsPanel} from "./workspace-note-tags";
import { WorkspaceController } from "./workspace-controller";
import { ROOT_SCOPE } from "./workspace-store";
import { isMetadata } from "./workspace-model";
import { runWorkspace } from "./workspace-dialogs";
import { DocumentViews } from "./document-view";
import ObsidianLinkService from "./link/main";
import { registerInlinePanels } from "./inline-panel";

export default class CompressedObsidian extends Plugin {
  private editorSettings = { ...defaults };
  private savedSettings = this.editorSettings;
  private settingsMeta: SettingsPersistenceMeta = { schemaVersion: SETTINGS_SCHEMA_VERSION, pluginVersion: "", preservedUnknown: {} };
  private readonly editors = new Set<NoteEditor>();
  private settingsWrite = Promise.resolve();
  private workspaceController: WorkspaceController | undefined;
  private workspaceSearch?:WorkspaceSearch;
  private documentViews: DocumentViews | undefined;
  private linkService?:ObsidianLinkService;
  private syncController?:SyncController;
  private collaborationIndicator?:CollaborationIndicator;
  private dashboard?:Dashboard;
  private noteCreation?:NoteCreation;
  private agentWorkspace?:AgentWorkspace;
  private agentRibbon?:HTMLElement;
  private geminiPanel?:GeminiPanel;
  private geminiRibbon?:HTMLElement;
  private noteCount?:NoteCountBridge;

  async onload(): Promise<void> {
    // Obsidian may load styles.css after async plugin initialization starts.
    // A tiny constructed stylesheet prevents an initial physical title flash.
    const guards=new Map<Document,CSSStyleSheet>();
    const guard=(doc:Document)=>{
      const win=doc.defaultView;
      if(!win?.CSSStyleSheet||!doc.adoptedStyleSheets)return;
      try{
        const sheet=new win.CSSStyleSheet();
        sheet.replaceSync("body.cw-title-initializing :is(.inline-title,.view-header-title,.workspace-tab-header-inner-title,.workspace-drawer-header-name-text),body.cw-title-initializing .markdown-source-view .metadata-container{visibility:hidden!important}");
        doc.adoptedStyleSheets=[...doc.adoptedStyleSheets,sheet];guards.set(doc,sheet);
      }catch{/* Older WebViews use the packaged stylesheet. */}
    };
    for(const doc of workspaceDocuments(this.app)){guard(doc);doc.body.classList.add("cw-title-initializing");}
    this.register(()=>{for(const [doc,sheet] of guards)doc.adoptedStyleSheets=doc.adoptedStyleSheets.filter(s=>s!==sheet);guards.clear();});
    this.register(()=>{for(const doc of workspaceDocuments(this.app))doc.body.classList.remove("cw-title-initializing","cw-workspace-disabled","cw-editor-disabled");});
    let rawData: unknown;
    let migration: ReturnType<typeof prepareSettingsMigration>;
    try{
      rawData = await this.loadData();
      migration = prepareSettingsMigration(rawData, this.manifest.version);
      this.settingsMeta = migration.meta;
      this.editorSettings = this.savedSettings = loadSettings(migration.rawForLoad);
    }
    catch(error){for(const doc of workspaceDocuments(this.app))doc.body.classList.remove("cw-title-initializing");throw error;}
    if(rawData!==null&&rawData!==undefined&&(migration.futureVersion!==undefined||migration.migrated)){
      const pluginDir=this.app.vault.configDir+"/plugins/"+this.manifest.id;
      const backupFile=migration.futureVersion!==undefined
        ?`${pluginDir}/data.future-v${migration.futureVersion}.backup.json`
        :`${pluginDir}/data.v${migration.fromVersion}-backup.json`;
      const persistTask=this.settingsWrite.then(async()=>{
        try{
          if(!await this.app.vault.adapter.exists(backupFile)){
            await this.app.vault.adapter.write(backupFile,JSON.stringify(rawData,null,2));
          }
        }catch(error){console.warn("Compressed Obsidian: settings backup failed",error);}
        if(migration.futureVersion===undefined&&migration.migrated){
          try{await this.saveData(serializeSettings(this.editorSettings,this.settingsMeta));}
          catch(error){console.warn("Compressed Obsidian: settings migration save failed",error);}
        }
      });
      this.settingsWrite=persistTask.catch(()=>undefined);
      if(migration.futureVersion!==undefined){
        new Notice(tr(
          `Settings were saved by a newer plugin version (schema v${migration.futureVersion}). Unknown fields are preserved; please update the plugin.`,
          `插件设置来自更新的版本（格式 v${migration.futureVersion}）。已保留未知字段，请尽快更新插件。`,
        ),10000);
      }
    }
    observeDocuments(this,this.app,doc=>{
      if(!guards.has(doc))guard(doc);
      this.updateChromeFlags(doc);
      if(!this.editorSettings.workspaceEnabled)doc.body.classList.remove("cw-title-initializing");
      return ()=>{const sheet=guards.get(doc);if(sheet){doc.adoptedStyleSheets=doc.adoptedStyleSheets.filter(s=>s!==sheet);guards.delete(doc);}doc.body.classList.remove("cw-title-initializing","cw-workspace-disabled","cw-editor-disabled");};
    });
    registerInlinePanels(this);
    this.documentViews=this.addChild(new DocumentViews(this,this.app,()=>this.editorSettings));
    this.workspaceController=this.addChild(new WorkspaceController(this,this.app,this.editorSettings.workspaceEnabled));
    this.workspaceController.store.setLayoutSettings(this.editorSettings);
    this.workspaceSearch=this.addChild(new WorkspaceSearch(this,this.workspaceController.store,this.editorSettings.workspaceEnabled));
    const noteCreation=this.noteCreation=this.addChild(new NoteCreation(this.app,this.workspaceController.store));
    let settingsTab!: EditorSettingsTab;
    this.dashboard=this.addChild(new Dashboard(this.app,this.workspaceController,noteCreation,()=>this.editorSettings,patch=>this.updateSettings({...this.editorSettings,...patch}),{
      openGemini:()=>this.geminiPanel?.open().catch(e=>{new Notice(String(e),8000);}),
      isGeminiEnabled:()=>this.editorSettings.gemini.enabled,
      getSyncStatus:()=>this.syncController?.fileSyncStatus??{phase:"off",label:"",detail:""},
      openSync:()=>settingsTab.openSyncSettings(this.manifest.id,"sync"),
    }));

    const syncController=this.syncController=this.addChild(new SyncController(this.app,this.editorSettings.sync,()=>this.workspaceController?.store,view=>[...this.editors].find(editor=>editor.owner===view),this.refreshEditors,this.manifest.version));
    this.register(syncController.subscribe(()=>{
      this.geminiPanel?.settingsChanged();
      this.dashboard?.schedule();
    }));
    const store=this.workspaceController.store;
    store.propertyMutation=async(file,edit)=>{
      const mode=await syncController.agentEditAccess(file.path);
      const views=this.app.workspace.getLeavesOfType("markdown").map(l=>l.view).filter((v):v is MarkdownView=>v instanceof MarkdownView&&v.file===file&&v.getMode()==="source");
      if(mode==="protected"||views.length>1)throw Error(tr("Finish the interrupted collaboration or close duplicate editing panes before changing properties.","请先恢复中断协作或关闭重复编辑窗格，再修改属性。"));
      if(mode==="collaboration"||views.length===1){
        const view=views[0];if(!view)throw Error(tr("Open the note before editing live properties.","请先打开正在协作的笔记。"));
        const before=view.editor.getValue(),after=edit(before);if(before===after)return;
        const editor=[...this.editors].find(e=>e.owner===view);
        if(!editor?.applyAgentEdit(before,after,true))throw Error(tr("Finish typing and retry the property edit.","请先结束正文输入，再重试属性编辑。"));
        await view.save();return;
      }
      let applied=false;await this.app.vault.process(file,raw=>{applied=true;return edit(raw);});if(!applied)throw Error("Could not save properties");
    };
    const openTags=(file:TFile)=>new NoteTagsPanel(store,file).open();
    this.addCommand({id:"edit-note-tags",name:tr("Edit note tags","编辑笔记标签"),checkCallback:checking=>{
      const file=this.app.workspace.getActiveFile();if(!store.enabled||!file||file.extension!=="md"||isMetadata(file.path))return false;if(!checking)openTags(file);return true;
    }});
    this.agentWorkspace=this.addChild(new AgentWorkspace(this,this.app,()=>this.editorSettings.agent,new AgentVault(this.app,path=>syncController.agentEditAccess(path),(view,previous,next)=>[...this.editors].find(e=>e.owner===view)?.applyAgentEdit(previous,next)??false),()=>this.editorSettings.sync.url,this.editorSettings.agentEnabled));
    const openAgent=()=>this.agentWorkspace?.open().catch(e=>{new Notice(String(e),8000);});
    this.addCommand({id:"open-agent-workspace",name:tr("Open agent collaboration (Claude Code / Codex)","打开智能体协作（Claude Code / Codex）"),checkCallback:checking=>{
      if(!this.editorSettings.agentEnabled)return false;
      if(!checking)void openAgent();return true;
    }});
    this.updateAgentRibbon();
    this.noteCount=this.addChild(new NoteCountBridge(this.app,()=>[...this.editors].find(editor=>editor.owner===this.app.workspace.getActiveViewOfType(MarkdownView)&&editor.richActive)));
    this.collaborationIndicator=new CollaborationIndicator(this.app,this.addStatusBarItem(),()=>this.editorSettings,syncController,{
      openSyncSettings:()=>settingsTab.openSyncSettings(this.manifest.id,"sync"),
      openIssues:()=>settingsTab.openSyncSettings(this.manifest.id,"issues"),
      sendToGemini:file=>this.geminiPanel?.sendActiveNote("note-ref",file),
      refreshEditors:this.refreshEditors,
    });
    this.register(()=>this.collaborationIndicator?.dispose());
    this.app.workspace.onLayoutReady(()=>this.collaborationIndicator?.refresh());
    this.linkService=this.addChild(new ObsidianLinkService(this,this.editorSettings.hideLinkExtension));
    this.registerEditorExtension(editorExtension(this.app, () => this.editorSettings, this.editors, path=>this.syncController?.isCollaborating(path)??false,path=>this.syncController?.collaborationFor(path),()=>{this.syncController?.scheduleAutoCollaboration();this.noteCount?.schedule();},(view,path)=>{const file=view.file;if(store.enabled&&view.getMode()==="source"&&file?.path===path&&!isMetadata(path))openTags(file);}));
    this.geminiPanel=this.addChild(new GeminiPanel(
      this,
      this.app,
      ()=>this.editorSettings.gemini,
      next=>this.updateSettings({...this.editorSettings,gemini:next}),
      ()=>this.editorSettings.sync.url,
      path=>syncController.isCollaborating(path),
      ()=>settingsTab.openGeminiSettings(this.manifest.id),
    ));
    const openGemini=()=>this.geminiPanel?.open().catch(e=>{new Notice(String(e),8000);});
    this.updateGeminiRibbon();
    settingsTab = new EditorSettingsTab(this.app, this, () => this.editorSettings, settings => this.updateSettings(settings), (container,section) => {
      const view = new SyncSettingsView(this.app, syncController, () => this.editorSettings, settings => this.updateSettings(settings), container,section,()=>settingsTab.openSyncSettings(this.manifest.id,"issues"),this.manifest.version);
      view.mount();
      return () => view.dispose();
    },()=>openAgent(),()=>openGemini());
    this.addSettingTab(settingsTab);
    this.addChild(new FileSyncIndicator(this.app,syncController,()=>settingsTab.openSyncSettings(this.manifest.id,"sync"),()=>settingsTab.openSyncSettings(this.manifest.id,"issues"),this.addStatusBarItem(),()=>openGemini()));
    this.registerEvent(this.app.workspace.on("file-open", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("layout-change", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("active-leaf-change", this.refreshEditors));
    this.registerEvent(this.app.vault.on("rename", this.refreshEditors));
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor, info) => {
      const file = info.file;
      if (!(file instanceof TFile) || file.extension !== "md") return;
      if (this.editorSettings.gemini.enabled) {
        if (editor.getSelection().trim()) {
          menu.addItem(item => item.setTitle(tr("Send selection to Gemini", "发送选区到 Gemini")).setIcon("sparkles")
            .onClick(() => void this.geminiPanel?.sendActiveNote("selection", file)));
        }
        menu.addItem(item => item.setTitle(tr("Send note reference to Gemini (MCP)", "发送笔记引用到 Gemini（MCP）")).setIcon("sparkles")
          .onClick(() => void this.geminiPanel?.sendActiveNote("note-ref", file)));
      }
      const view = info instanceof MarkdownView ? info : undefined;
      const noteEditor = view && view.getMode() === "source" ? [...this.editors].find(entry => entry.owner === view) : undefined;
      if (noteEditor) {
        menu.addItem(item => item.setTitle(tr("Format Markdown", "格式化 Markdown")).setIcon("align-left")
          .onClick(() => void noteEditor.format(true)));
      }
    }));
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile) {
        if (file.extension === "md" && this.editorSettings.gemini.enabled) {
          menu.addItem(item => item.setTitle(tr("Send note to Gemini (MCP)", "发送笔记到 Gemini（MCP）")).setIcon("sparkles")
            .onClick(() => void this.geminiPanel?.sendActiveNote("note-ref", file)));
        }
        menu.addItem(item => item.setTitle(tr("Export and share", "导出并共享")).setIcon("download")
          .onClick(() => this.openExport(file)));
        const store=this.workspaceController?.store;
        if(store?.enabled&&!isMetadata(file.path)){
          const resource=store.resourceFor(file);
          if(file.extension==="md")menu.addItem(item=>item.setTitle(tr("Edit note tags","编辑笔记标签")).setIcon("tags").onClick(()=>openTags(file)));
          menu.addItem(item=>item.setTitle(resource.archived?tr("Restore from archive","取消归档"):resource.kind==="note"?tr("Archive note","归档笔记"):tr("Archive resource","归档资源"))
            .setIcon(resource.archived?"archive-restore":"archive").setDisabled(store.storageBlocked)
            .onClick(()=>runWorkspace(()=>store.setResourceArchived(resource.id,!resource.archived))));
        }
      }
    }));

    this.addCommand({id:"sync-backup",name:tr("Synchronization settings","同步设置"),callback:()=>void settingsTab.openSyncSettings(this.manifest.id,"sync")});
    this.addCommand({id:"sync-issues",name:tr("Sync details","同步详情"),callback:()=>void settingsTab.openSyncSettings(this.manifest.id,"issues")});
    this.addCommand({id:"backup-settings",name:tr("Backup and recovery settings","备份与恢复设置"),callback:()=>void settingsTab.openSyncSettings(this.manifest.id,"backup")});
    this.addCommand({
      id:"collaborate-note",
      name:tr("Pause or resume collaboration for this note","暂停或恢复当前笔记协作"),
      checkCallback:checking=>{
        const view=this.app.workspace.getActiveViewOfType(MarkdownView);
        const file=view?.file,controller=this.syncController;
        if(!file||!controller?.canCollaborate(file.path)||!controller.isCollaborating(file.path)&&![...this.editors].some(e=>e.owner===view&&e.collaborationReady))return false;
        if(!checking){
          void controller.toggleCollaboration(file.path).then(joined=>{
            this.refreshEditors();
            new Notice(joined?tr("Connecting rich-text collaboration","正在连接富文本实时协作"):tr("Collaboration paused until the note is reopened","当前笔记协作已暂停，重新打开时自动恢复"));
          }).catch(e=>new Notice(String(e),8000));
        }
        return true;
      }
    });
    this.addCommand({id:"collaboration-status",name:tr("Show current note collaboration status","查看当前笔记协作状态"),checkCallback:checking=>{
      const view=this.app.workspace.getActiveViewOfType(MarkdownView),path=view?.file?.path,controller=this.syncController;
      if(!path||!controller)return false;
      if(!checking){
        const state=controller.collaborationStatus(path,view);
        const members=controller.collaborationFor(path)?.members??[];
        new Notice(tr("Collaboration: ","协作：")+state.label+"\n"+tr("Participants: ","成员：")+members.length+(state.detail?"\n"+state.detail:""),8000);
      }
      return true;
    }});
    this.addCommand({id:"release-collaboration-protection",name:tr("Back up interrupted note and resume file sync","备份中断协作的笔记并恢复普通同步"),checkCallback:checking=>{
      const path=this.app.workspace.getActiveFile()?.path;if(!path||!this.syncController||this.syncController.isCollaborating(path))return false;
      if(!checking)void this.syncController.releaseProtectedNote(path).then(()=>new Notice(tr("Note protected with a backup; normal synchronization resumed.","已备份当前笔记并恢复普通同步。"))).catch(e=>new Notice(String(e),8000));return true;
    }});
    this.addCommand({id:"backup-now",name:tr("Create backup now","立即创建备份"),callback:async()=>{try{const s=await this.syncController!.backup();new Notice(tr("Backup saved: ","备份已保存：")+s.entries.length+tr(" files"," 个文件"));}catch(e){new Notice(String(e),8000);}}});
    this.addCommand({id:"sync-now",name:tr("Synchronize now","立即同步"),callback:async()=>{try{const r=await this.syncController!.sync();new Notice(syncResultText(r,tr),8000);if(needsResolution(r))await settingsTab.openSyncSettings(this.manifest.id,"issues");}catch(e){new Notice(String(e),8000);}}});
    this.addCommand({id:"migrate-vault",name:tr("Migrate existing vault","迁移现有仓库"),callback:async()=>{
      const controller=this.workspaceController;if(!controller)return;await controller.open();
      const {MigrationPanel}=await import("./workspace-migration");new MigrationPanel(controller.store,()=>{}).open();
    }});
    this.addCommand({
      id: "export-note",
      name: tr("Export and share current note", "导出并共享当前笔记"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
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

    this.addCommand({
      id: "toggle-gemini",
      name: tr("Toggle Gemini sidebar", "显示或收起 Gemini 侧边栏"),
      checkCallback: checking => {
        if (!this.editorSettings.gemini.enabled) return false;
        if (!checking) void this.geminiPanel?.toggle().catch(e => new Notice(String(e), 8000));
        return true;
      },
    });

    this.addCommand({
      id: "gemini-send-note",
      name: tr("Send current note to Gemini (MCP)", "发送当前笔记到 Gemini（MCP）"),
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!this.editorSettings.gemini.enabled || !file || file.extension !== "md") return false;
        if (!checking) void this.geminiPanel?.sendActiveNote("note-ref", file);
        return true;
      },
    });

    this.addCommand({
      id: "gemini-send-selection",
      name: tr("Send selection to Gemini", "发送当前选区到 Gemini"),
      checkCallback: checking => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = view?.file;
        if (!this.editorSettings.gemini.enabled || !file || file.extension !== "md") return false;
        if (!checking) void this.geminiPanel?.sendActiveNote("selection", file);
        return true;
      },
    });

    this.addCommand({
      id: "toggle-rich-editor",
      name: tr("Toggle rich-text editor", "切换富文本编辑器"),
      callback: () => {
        const next = !this.editorSettings.enabled;
        void this.updateSettings({ ...this.editorSettings, enabled: next }).then(() => {
          new Notice(next ? tr("Rich-text editor enabled.", "已启用富文本编辑器。") : tr("Switched to native Markdown editor.", "已切回原生 Markdown 编辑器。"));
        }).catch(e => new Notice(String(e), 8000));
      },
    });
  }

  onunload(): void {
    for (const editor of this.editors) editor.destroy();
  }

  private readonly refreshEditors = (): void => {
    for (const editor of this.editors) editor.schedule();
    this.collaborationIndicator?.refresh();this.noteCount?.schedule();
  };

  private updateAgentRibbon(){
    if(this.editorSettings.agentEnabled){
      if(!this.agentRibbon)this.agentRibbon=this.addRibbonIcon("bot",tr("Agent collaboration (Claude Code / Codex)","智能体协作（Claude Code / Codex）"),()=>{void this.agentWorkspace?.open().catch(e=>new Notice(String(e),8000));});
    }else{this.agentRibbon?.remove();this.agentRibbon=undefined;}
  }

  private updateGeminiRibbon(){
    if(this.editorSettings.gemini.enabled){
      if(!this.geminiRibbon)this.geminiRibbon=this.addRibbonIcon("sparkles",tr("Open Gemini sidebar","打开 Gemini 侧边栏"),()=>{void this.geminiPanel?.toggle().catch(e=>new Notice(String(e),8000));});
    }else{this.geminiRibbon?.remove();this.geminiRibbon=undefined;}
  }

  private async openExport(file: TFile): Promise<void> {
    const { openResourceExport } = await import("./export-note");
    openResourceExport(this.app,[file],this.workspaceController?.store.scope||ROOT_SCOPE);
  }

  private updateChromeFlags(doc?:Document){
    for(const owner of doc?[doc]:workspaceDocuments(this.app)){
      owner.body.classList.toggle("cw-workspace-disabled",!this.editorSettings.workspaceEnabled);
      owner.body.classList.toggle("cw-editor-disabled",!this.editorSettings.enabled);
    }
  }
  private async updateSettings(settings: EditorSettings): Promise<void> {
    this.editorSettings = settings;this.updateChromeFlags();
    this.workspaceSearch?.setEnabled(settings.workspaceEnabled);
    this.dashboard?.schedule();
    this.workspaceController?.setEnabled(settings.workspaceEnabled);
    this.workspaceController?.store.setLayoutSettings(settings);
    this.documentViews?.setEnabled(settings.documentViewsEnabled);
    this.linkService?.setHideLinkExtension(settings.hideLinkExtension);
    this.syncController?.configure(settings.sync);
    this.agentWorkspace?.setEnabled(settings.agentEnabled);this.agentWorkspace?.settingsChanged();this.updateAgentRibbon();
    this.geminiPanel?.setEnabled(settings.gemini.enabled);this.geminiPanel?.settingsChanged();this.updateGeminiRibbon();
    this.refreshEditors();
    const write = this.settingsWrite.then(async () => {
      await this.saveData(serializeSettings(settings, this.settingsMeta));
      this.savedSettings = settings;
    });
    this.settingsWrite = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      if (this.editorSettings === settings) {
        this.editorSettings = this.savedSettings;this.updateChromeFlags();
        this.workspaceSearch?.setEnabled(this.savedSettings.workspaceEnabled);
        this.dashboard?.schedule();
        this.workspaceController?.setEnabled(this.savedSettings.workspaceEnabled);
        this.workspaceController?.store.setLayoutSettings(this.savedSettings);
        this.documentViews?.setEnabled(this.savedSettings.documentViewsEnabled);
        this.linkService?.setHideLinkExtension(this.savedSettings.hideLinkExtension);
        this.syncController?.configure(this.savedSettings.sync);
        this.agentWorkspace?.setEnabled(this.savedSettings.agentEnabled);this.agentWorkspace?.settingsChanged();this.updateAgentRibbon();
        this.geminiPanel?.setEnabled(this.savedSettings.gemini.enabled);this.geminiPanel?.settingsChanged();this.updateGeminiRibbon();
        this.refreshEditors();
      }
      throw error;
    }
  }
}
