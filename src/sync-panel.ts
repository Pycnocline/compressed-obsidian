import {Modal,Notice,Setting,type App} from "obsidian";
import type {SyncController} from "./sync-controller";
import {tr,type EditorSettings} from "./settings";
import {archiveUrl,normalizeRemoteUrl,readSyncConfig,INDEX_KEY,type SyncConfig,type Snapshot} from "./sync-model";
import {pluginKey,profileIds,validPluginId} from "./sync-plugin-model";
import {deliveryFile,prepareDelivery,type Delivery} from "./file-delivery";
type BackupRow={id:string;created:number;reason:string;count:number;bytes:number};
const fmt=(n:number)=>n<1024?n+" B":n<1024*1024?(n/1024).toFixed(1)+" KiB":(n/1024/1024).toFixed(1)+" MiB";
const date=(n:number)=>n?new Date(n).toLocaleString():"—";
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
function confirm(app:App,title:string,body:string,action:()=>Promise<unknown>){
  const modal=new Modal(app);modal.setTitle(title);modal.contentEl.createEl("p",{text:body});
  new Setting(modal.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>modal.close())).addButton(b=>b.setButtonText(tr("Confirm","确认")).setWarning().onClick(()=>{modal.close();void action().catch(e=>new Notice(message(e),8000));}));
  modal.open();
}
export class SyncSettingsView {
  private unsubscribe?:()=>void;
  private statusFrame?:number;
  private status!:HTMLElement;
  private reportEl!:HTMLElement;
  private backupEl!:HTMLElement;
  private remoteEl!:HTMLElement;
  private archiveEl!:HTMLElement;
  private pluginPickerEl!:HTMLElement;
  private backupDetailEl!:HTMLElement;
  private deliveryEl!:HTMLElement;
  private actions:HTMLButtonElement[]=[];
  private delivery?:Delivery;
  private live=false;
  private rows:BackupRow[]=[];
  private backupLimit=100;
  private renderedReport:unknown;
  private renderedBusy?:boolean;
  private previews=new Map<string,Awaited<ReturnType<SyncController["conflictVersions"]>>>();
  private draft:SyncConfig;
  constructor(
    private readonly app:App,
    private readonly controller:SyncController,
    private readonly read:()=>EditorSettings,
    private readonly save:(settings:EditorSettings)=>Promise<void>,
    private readonly contentEl:HTMLElement,
  ){this.draft=controller.settings;}
  private async run<T>(task:()=>Promise<T>,after?:(value:T)=>void|Promise<void>){
    try{const result=await task();if(this.live)await after?.(result);}
    catch(e){new Notice(message(e),8000);}
  }
  private button(setting:Setting,title:string,action:()=>void,cta=false){
    setting.addButton(b=>{b.setButtonText(title);if(cta)b.setCta();b.onClick(action);this.actions.push(b.buttonEl);});
  }
  mount(){
    this.live=true;this.contentEl.addClass("compressed-sync-settings");
    this.contentEl.empty();this.actions=[];const root=this.contentEl;
    this.status=root.createDiv({cls:"compressed-sync-status",attr:{role:"status","aria-live":"polite"}});
    new Setting(root).setName(tr("Local versioned backups","本地版本备份")).setHeading();
    root.createEl("p",{text:tr("Backups are deduplicated by SHA-256 and kept in this device's vault configuration directory. Export a ZIP or upload an encrypted copy for recovery on another device.","备份按 SHA-256 去重并存放于本机仓库配置目录。可以导出 ZIP 或上传加密副本，用于在另一台设备恢复。")});
    const toggle=(parent:HTMLElement,label:string,key:"autoBackup"|"archiveScheduled"|"backupConfig"|"backupPlugins"|"autoSync"|"liveSync"|"mergeNotes"|"profileData"|"syncConfig"|"allowHttp",desc?:string)=>{
      const s=new Setting(parent).setName(label);if(desc)s.setDesc(desc);s.addToggle(t=>t.setValue(this.draft[key]).onChange(v=>{this.draft[key]=v;}));
    };
    const interval=(parent:HTMLElement,label:string,key:"backupMinutes"|"syncMinutes")=>new Setting(parent).setName(label).addText(t=>{t.inputEl.type="number";t.inputEl.min="1";t.inputEl.max="1440";t.setValue(String(this.draft[key])).onChange(v=>{this.draft[key]=Number(v);});});
    toggle(root,tr("Automatic backups","自动备份"),"autoBackup",tr("Starts after Obsidian is ready and a startup grace period; off by default.","宿主就绪并经过启动缓冲期后才开始；默认关闭。"));
    interval(root,tr("Backup interval (minutes)","备份间隔（分钟）"),"backupMinutes");
    new Setting(root).setName(tr("Scheduled backups to keep","保留定时备份数量")).setDesc(tr("0 keeps all versions. Manual, imported and safety snapshots are never removed by scheduled retention.","0 表示全部保留。自动保留策略不会删除手动、导入及保护快照。")).addText(t=>{t.inputEl.type="number";t.inputEl.min="0";t.inputEl.max="10000";t.setValue(String(this.draft.backupKeep)).onChange(v=>{this.draft.backupKeep=Number(v);});});
    toggle(root,tr("Include vault settings","备份仓库配置"),"backupConfig",tr("Appearance, hotkeys, core plugin list, themes and snippets.","外观、快捷键、核心插件列表、主题与 CSS 片段。"));
    toggle(root,tr("Include community plugins","备份社区插件"),"backupPlugins",tr("Also saves the enabled list, manifest, JS, CSS and data.json. Plugin data may contain secrets. Restore requires a restart; no automatic execution.","同时备份启用列表、manifest、JS、CSS 与 data.json。插件配置可能含有密钥；恢复需要重启，不自动执行。"));
    new Setting(root).setName(tr("Encrypted off-device backups","加密异地备份")).setHeading();
    new Setting(root).setName(tr("Backup collection URL","备份目录 URL")).setDesc(tr("Use a dedicated WebDAV collection with access limited to backup operators.","使用独立的 WebDAV 目录，仅授权备份管理员访问。")).addText(t=>t.setPlaceholder("https://host/dav/my-backups/").setValue(this.draft.backupUrl).onChange(v=>{this.draft.backupUrl=v;}));
    new Setting(root).setName(tr("Backup username","备份用户名")).addText(t=>t.setValue(this.draft.backupUsername).onChange(v=>{this.draft.backupUsername=v;}));
    let backupPassword="",backupPhrase="";
    new Setting(root).setName(tr("Backup password","备份密码")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{backupPassword=v;});});
    new Setting(root).setName(tr("Backup encryption passphrase","备份加密口令")).setDesc(tr("Use at least 12 characters. Blank credential fields keep the saved values.","至少 12 字符。凭证留空时保留已保存的值。")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{backupPhrase=v;});});
    toggle(root,tr("Upload scheduled backups","上传定时备份"),"archiveScheduled",tr("Requires automatic backups. Failed uploads retry while Obsidian stays open. Local retention runs after the upload.","需要启用自动备份。Obsidian 打开期间会重试失败的上传，上传成功后执行本地保留策略。"));
    new Setting(root).setName(tr("WebDAV encrypted synchronization","WebDAV 加密同步")).setHeading();
    root.createEl("p",{text:tr("Use a dedicated existing collection (not your ordinary vault folder). The endpoint must enforce conditional writes and strong ETags. All remote paths/content are encrypted. Never run a second sync tool on the same vault.","使用专用的已创建 WebDAV 目录（不要直接使用普通仓库目录）。服务端必须支持条件写入和强 ETag，远端文件路径和内容均加密。不要同时用另一同步工具写入同一仓库。")});
    new Setting(root).setName(tr("Collection URL","目录 URL")).addText(t=>t.setPlaceholder("https://host/dav/my-vault/").setValue(this.draft.url).onChange(v=>{this.draft.url=v;}));
    new Setting(root).setName(tr("Username","用户名")).addText(t=>t.setValue(this.draft.username).onChange(v=>{this.draft.username=v;}));
    let password="",passphrase="";
    new Setting(root).setName(tr("WebDAV password","WebDAV 密码")).setDesc(tr("Leave blank to keep the existing password.","留空保留已保存的密码。")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{password=v;});});
    new Setting(root).setName(tr("Encryption passphrase","加密口令")).setDesc(tr("At least 12 characters. Use the same strong passphrase on every device. It cannot be recovered from the server.","至少 12 字符，每台设备使用同一强口令。无法从服务端找回。")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{passphrase=v;});});
    toggle(root,tr("Allow insecure HTTP","允许非加密 HTTP"),"allowHttp",tr("Only for trusted LAN or loopback. The content is encrypted but HTTP authentication and traffic metadata are not.","仅用于可信局域网或回环地址。内容仍加密，但 HTTP 认证与流量元数据不受 TLS 保护。"));
    toggle(root,tr("Automatic sync","自动同步"),"autoSync");interval(root,tr("Sync interval (minutes)","同步间隔（分钟）"),"syncMinutes");
    toggle(root,tr("Near-real-time synchronization","近实时同步"),"liveSync",tr("Requires automatic sync. To edit an open note together, each participant runs “Join or leave collaboration for this note” from the command palette. Collaboration uses the native Markdown editor.","需要开启自动同步。共同编辑时，各参与者在命令面板中运行「加入或退出当前笔记的协作」。协作使用原生 Markdown 编辑器。"));
    new Setting(root).setName(tr("Remote check interval (seconds)","远端检查间隔（秒）")).addText(t=>{t.inputEl.type="number";t.inputEl.min="2";t.inputEl.max="60";t.setValue(String(this.draft.pollSeconds)).onChange(v=>{this.draft.pollSeconds=Number(v);});});
    toggle(root,tr("Merge non-overlapping Markdown edits","合并互不重叠的 Markdown 编辑"),"mergeNotes",tr("Uses a common ancestor; overlapping edits and ambiguous frontmatter changes remain conflicts.","使用共同历史版本；重叠修改和不明确的属性修改仍需解决冲突。"));
    toggle(root,tr("Sync selected vault settings","同步选定的仓库配置"),"syncConfig",tr("Opt-in settings and themes only. Does not sync community plugin code or device layouts. Plugin profiles are configured separately. Restart Obsidian after applying settings.","仅同步选定设置和主题，不同步社区插件代码及设备布局；插件配置独立设置。配置应用后重启 Obsidian。"));
    new Setting(root).setName(tr("Community plugin synchronization","社区插件同步")).setHeading();
    root.createEl("p",{text:tr("Approve plugins individually on each device. Selected versions and enabled states are synchronized. Missing plugins are installed through Obsidian from the official community release; unlisted plugins are not automatically installed. Plugin settings are a separate opt-in and can contain secrets.","每台设备单独授权插件。同步选定插件的版本及启用状态；缺失插件由 Obsidian 从官方社区发布源安装，未上架插件不自动安装。配置文件单独授权，可能包含敏感信息。")});
    let idsText=this.draft.profilePlugins.join(", ");
    const idsRow=new Setting(root).setName(tr("Approved plugin IDs","已授权插件 ID")).setDesc(tr("Comma-separated IDs. Only these plugins may be installed or enabled by synchronization.","逗号分隔。仅允许同步系统安装或启用这些插件。"));
    let idsInput:HTMLInputElement;
    idsRow.addText(t=>{idsInput=t.inputEl;t.setValue(idsText).onChange(v=>{idsText=v;});});
    this.button(new Setting(root),tr("Choose installed plugins","选择已安装插件"),()=>void this.choosePlugins(this.controller.installedPlugins(),idsText,selected=>{idsText=selected.join(", ");idsInput.value=idsText;}));
    this.button(new Setting(root),tr("Choose remote plugins","选择远端插件"),()=>void this.run(()=>this.controller.remotePlugins(),ids=>this.choosePlugins(ids,idsText,selected=>{idsText=selected.join(", ");idsInput.value=idsText;})));
    this.pluginPickerEl=root.createDiv({cls:"compressed-sync-inline-detail"});
    toggle(root,tr("Synchronize approved plugin settings","同步已授权插件配置"),"profileData",tr("Data is encrypted in transit and at remote storage. Local backups are plaintext; settings may contain API keys. Updating configuration may reload a plugin.","传输及远端加密，本地备份未加密；配置可能包含 API 密钥。更新配置时可能重新加载插件。"));
    const save=new Setting(root).setName(tr("Save settings and credentials","保存设置及凭证"));
    this.button(save,tr("Save","保存"),()=>void this.run(async()=>{
      if(!Number.isInteger(this.draft.backupMinutes)||this.draft.backupMinutes<1||this.draft.backupMinutes>1440||!Number.isInteger(this.draft.syncMinutes)||this.draft.syncMinutes<1||this.draft.syncMinutes>1440)throw Error(tr("Intervals must be 1–1440 minutes.","间隔必须为 1–1440 分钟。"));
      if(!Number.isInteger(this.draft.backupKeep)||this.draft.backupKeep<0||this.draft.backupKeep>10000)throw Error(tr("Retention must be 0–10000.","备份保留数量必须为 0–10000。"));
      if(!Number.isInteger(this.draft.pollSeconds)||this.draft.pollSeconds<2||this.draft.pollSeconds>60)throw Error(tr("Remote checks must be 2–60 seconds apart.","远端检查间隔必须为 2–60 秒。"));
      const ids=idsText.split(/[,，\s]+/).filter(Boolean);
      if(ids.some(id=>!validPluginId(id))||new Set(ids).size>256)throw Error(tr("Invalid plugin ID or too many approved plugins.","插件 ID 无效或授权数量超限。"));
      this.draft.profilePlugins=profileIds(ids);
      const config=readSyncConfig(this.draft);if(config.url)config.url=normalizeRemoteUrl(config.url,config.allowHttp);
      if(config.backupUrl)config.backupUrl=archiveUrl(config);
      if(config.archiveScheduled&&!config.backupUrl)throw Error(tr("Set the backup collection before enabling scheduled uploads.","启用定时上传前请设置备份目录。"));
      if(config.autoSync&&!config.url)throw Error(tr("Set a remote URL before enabling sync.","启用自动同步前请设置远端地址。"));
      if([passphrase,backupPhrase].some(value=>value&&value.length<12))throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少 12 字符。"));
      await this.save({...this.read(),sync:config});
      if(config.url&&(password||passphrase)){
        const persisted=await this.controller.setCredentials(password,passphrase);if(!persisted)new Notice(tr("Credentials remain in this session only on this Obsidian version.","当前 Obsidian 版本不支持密钥存储，凭证仅保留于本次会话。"));
      }
      if(config.backupUrl&&(backupPassword||backupPhrase)){
        const persisted=await this.controller.setCredentials(backupPassword,backupPhrase,"backup");
        if(!persisted)new Notice(tr("Backup credentials are available in this session only.","备份凭证仅在本次会话有效。"));
      }
      password="";passphrase="";backupPassword="";backupPhrase="";root.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(input=>input.value="");
      this.draft=this.controller.settings;
      if(this.live)this.renderBackups();
      new Notice(tr("Settings saved","设置已保存"));
    }),true);
    const job=new Setting(root).setName(tr("Backup and sync actions","备份与同步操作"));
    this.button(job,tr("Backup now","立即备份"),()=>void this.run(()=>this.controller.backup(),()=>this.refreshBackups()));
    this.button(job,tr("Full scan backup","完整扫描备份"),()=>void this.run(()=>this.controller.backup("manual",true),()=>this.refreshBackups()));
    const sync=new Setting(root);
    this.button(sync,tr("Test connection","测试连接"),()=>void this.run(()=>this.controller.test(),()=>{new Notice(tr("WebDAV conditional writes and encryption verified.","WebDAV 条件写入与加密验证通过。"));}));
    this.button(sync,tr("Sync now","立即同步"),()=>void this.run(()=>this.controller.sync(),()=>this.refreshBackups()),true);
    this.button(sync,tr("Full scan sync","完整扫描同步"),()=>void this.run(()=>this.controller.sync(undefined,true),()=>this.refreshBackups()));
    new Setting(root).addButton(b=>b.setButtonText(tr("Stop job","停止任务")).onClick(()=>this.controller.cancel()));
    this.reportEl=root.createDiv();
    new Setting(root).setName(tr("Backup history","备份历史")).setHeading();
    const controls=new Setting(root);
    this.button(controls,tr("Refresh","刷新"),()=>void this.refreshBackups());
    const importer=root.createEl("input",{attr:{type:"file",accept:".zip,application/zip"}});importer.hidden=true;
    importer.onchange=()=>{const file=importer.files?.[0];importer.value="";if(file)void this.run(async()=>{if(file.size>140*1024*1024)throw Error("Backup ZIP exceeds import limit");return this.controller.importData(await file.arrayBuffer());},()=>this.refreshBackups());};
    this.button(controls,tr("Import ZIP","导入 ZIP"),()=>importer.click());
    let keep=10;
    controls.addText(t=>{t.inputEl.type="number";t.inputEl.min="1";t.setValue("10").onChange(v=>{keep=Number(v);});});
    this.button(controls,tr("Keep latest N","仅保留最近 N 份"),()=>confirm(this.app,tr("Prune backup history","清理备份历史"),tr("Old snapshots and unreferenced local objects will be removed after verifying retained snapshots. Remote versions are not deleted.","验证保留的备份后，删除旧快照及本地无引用对象。不会删除远端版本。"),async()=>{await this.controller.prune(keep);await this.refreshBackups();}));
    this.backupEl=root.createDiv();
    this.backupDetailEl=root.createDiv({cls:"compressed-sync-inline-detail"});
    this.deliveryEl=root.createDiv({cls:"compressed-sync-inline-detail"});
    new Setting(root).setName(tr("Off-device backup history","异地备份历史")).setHeading();
    this.button(new Setting(root),tr("Browse encrypted backups","查看加密备份"),()=>void this.run(()=>this.controller.archiveList(),rows=>this.renderArchive(rows)));
    this.archiveEl=root.createDiv();
    new Setting(root).setName(tr("Remote version history","远端版本历史")).setHeading();
    this.button(new Setting(root),tr("Browse versions","查看远端版本"),()=>void this.run(()=>this.controller.remoteHistory(),versions=>{
      this.remoteEl.empty();
      if(!versions.length)this.remoteEl.createEl("p",{text:tr("No remote versions.","尚无远端版本。")});
      this.appendHistory(versions);
    }));
    this.remoteEl=root.createDiv();
    this.unsubscribe=this.controller.subscribe(()=>{if(this.statusFrame!==undefined)return;this.statusFrame=requestAnimationFrame(()=>{this.statusFrame=undefined;this.updateStatus();});});this.updateStatus();
    if(!this.controller.busy)void this.refreshBackups();
  }
  private choosePlugins(ids:string[],current:string,apply:(ids:string[])=>void){
    const host=this.pluginPickerEl;host.empty();
    const selected=new Set(current.split(/[,，\s]+/).filter(validPluginId));
    new Setting(host).setName(tr("Approve plugins","授权插件")).setHeading();
    host.createEl("p",{text:tr("Approved plugins can be installed, updated, enabled or disabled by sync. No other plugin is changed.","同步系统可安装、更新、启用或禁用已授权的插件，其他插件不受影响。")});
    const list=host.createDiv();let limit=80;
    const rows=[...new Set([...ids,...selected])].sort();
    const draw=(q:string)=>{
      list.empty();const filtered=rows.filter(id=>id.includes(q.trim().toLowerCase()));
      for(const id of filtered.slice(0,limit))new Setting(list).setName(id).addToggle(t=>t.setValue(selected.has(id)).onChange(v=>{if(v)selected.add(id);else selected.delete(id);}));
      if(filtered.length>limit)new Setting(list).addButton(b=>b.setButtonText(tr("More","更多")).onClick(()=>{limit+=80;draw(q);}));
    };
    new Setting(host).setName(tr("Find a plugin","查找插件")).addSearch(t=>t.onChange(q=>{limit=80;draw(q);}));
    host.append(list);draw("");
    new Setting(host).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>host.empty())).addButton(b=>b.setButtonText(tr("Apply","应用")).setCta().onClick(()=>{apply(profileIds([...selected]));host.empty();}));
    host.scrollIntoView({block:"nearest"});
  }
  private updateStatus(){
    if(!this.live)return;
    const c=this.controller;this.status.empty();
    this.status.createEl("div",{text:c.message||tr("Idle","空闲")});
    if(c.total>0){const p=this.status.createEl("progress");p.max=c.total;p.value=c.done;this.status.createEl("small",{text:c.done+" / "+c.total});}
    if(c.error)this.status.createEl("p",{text:c.error,cls:"mod-warning"});
    for(const button of this.actions)if(button.isConnected)button.disabled=c.busy;
    this.renderReport();
  }
  private renderReport(){
    const c=this.controller,r=c.report;if(!this.reportEl||this.renderedReport===r&&this.renderedBusy===c.busy)return;this.renderedReport=r;this.renderedBusy=c.busy;this.reportEl.empty();if(!r)return;
    this.reportEl.createEl("p",{text:tr("Pushed / received / conflicts / deferred / errors: ","上传 / 接收 / 冲突 / 延后 / 错误：")+[r.pushed,r.pulled,r.conflicts.length,r.deferred.length,r.errors.length].join(" / ")});
    if(r.merged)this.reportEl.createEl("p",{text:tr("Automatically merged: ","自动合并：")+r.merged});
    if(r.deferred.length)this.reportEl.createEl("p",{text:tr("Close these files or finish editing, then sync again: ","请关闭以下文件或完成编辑后再同步：")+r.deferred.join(", ")});
    for(const e of r.errors.slice(0,30))this.reportEl.createEl("p",{text:e});
    for(const conflict of r.conflicts.slice(0,100)){
      const row=new Setting(this.reportEl).setName(conflict.path).setDesc(tr("Local: ","本地：")+(conflict.local?.hash.slice(0,12)??tr("deleted","已删除"))+tr(" • Remote: "," · 远端：")+(conflict.remote?.hash.slice(0,12)??tr("deleted","已删除"))+(conflict.reason?" · "+conflict.reason:""));
      if(conflict.related){
        row.setDesc(tr("Coupled rename conflict: ","关联重命名冲突：")+conflict.related+" · "+tr("Neither path is changed automatically. Resolve the original names on the two devices before syncing again.","不会自动改动任一路径。请在两台设备整理原始路径后重新同步。"));continue;
      }
      const key=conflict.path+"|"+(conflict.local?.hash??"")+"|"+(conflict.remote?.hash??"");
      row.addButton(b=>b.setButtonText(tr("View versions","查看版本")).setDisabled(c.busy).onClick(()=>void this.run(()=>c.conflictVersions(conflict),versions=>{this.previews.set(key,versions);this.renderedReport=undefined;this.renderReport();})));
      const preview=this.previews.get(key);
      if(preview){
        const container=this.reportEl.createDiv({cls:"compressed-conflict-preview"});
        for(const v of preview){
          const detail=container.createEl("details");detail.createEl("summary",{text:tr(v.side==="base"?"Common ancestor":v.side==="local"?"Local version":"Remote version",v.side==="base"?"共同历史版本":v.side==="local"?"本地版本":"远端版本")+(v.entry?" · "+fmt(v.entry.size):tr(" · Deleted"," · 已删除"))});
          if(v.entry&&v.text!==undefined)detail.createEl("pre",{text:v.text+(v.truncated?"\n…":"")});
          else if(v.entry)detail.createEl("p",{text:tr("Binary or large file; SHA-256: ","二进制或较大文件；SHA-256：")+v.entry.hash});
        }
        container.createEl("p",{cls:"setting-item-description",text:tr("These are the captured conflict versions; resolution rechecks both sides.","这里显示冲突发生时的版本；解决冲突前会重新核验两端。")});
      }
      for(const keep of ["local","remote"] as const){
        if((conflict.path===INDEX_KEY||pluginKey(conflict.path)?.kind==="metadata")&&!(keep==="local"?conflict.local:conflict.remote))continue;
        row.addButton(b=>b.setButtonText(keep==="local"?tr("Keep local","保留本地"):tr("Keep remote","保留远端")).setDisabled(c.busy).onClick(()=>confirm(this.app,tr("Resolve conflict","解决冲突"),tr("The other version is retained in local or encrypted remote history. The selected version replaces the other copy.","另一版本保留在本地备份或加密远端历史中。选择的版本将替换另一端。"),async()=>{await c.resolve(conflict,keep);await this.refreshBackups();})));
      }
    }
    if(r.conflicts.length>100)this.reportEl.createEl("p",{text:tr("Showing the first 100 conflicts; resolve and rescan to continue.","仅显示前 100 项冲突，处理后重新同步以继续。")});
  }
  private appendHistory(versions:Awaited<ReturnType<SyncController["remoteHistory"]>>){
    for(const version of versions){
      const row=new Setting(this.remoteEl).setName(date(version.created)+(version.current?tr(" (current)","（当前）"):"")).setDesc(version.count+tr(" files"," 个文件"));
      this.button(row,tr("Save as local backup","保存为本地备份"),()=>void this.run(()=>this.controller.saveRemoteSnapshot(version.id),()=>this.refreshBackups()));
    }
    const next=versions[versions.length-1]?.previous;
    if(next){
      const more=new Setting(this.remoteEl);
      this.button(more,tr("More","更多"),()=>void this.run(()=>this.controller.remoteHistory(next),page=>{
        more.settingEl.remove();this.appendHistory(page);
      }));
    }
    this.actions=this.actions.filter(b=>b.isConnected);this.updateStatus();
  }
  private renderArchive(rows:Awaited<ReturnType<SyncController["archiveList"]>>){
    const host=this.archiveEl;host.empty();
    if(!rows.length)host.createEl("p",{text:tr("No encrypted backups.","尚无加密备份。")});
    const results=host.createDiv();
    let shown=0;
    const showMore=()=>{
      const start=shown;
      shown=Math.min(rows.length,shown+100);
      for(const archive of rows.slice(start,shown)){
        const row=new Setting(results).setName(date(archive.created));
        this.button(row,tr("Download and verify","下载并校验"),()=>void this.run(()=>this.controller.downloadArchive(archive.id),async snapshot=>{
          await this.refreshBackups();if(this.live)this.browse(snapshot);
        }));
      }
      more.settingEl.hidden=shown>=rows.length;
      this.updateStatus();
    };
    const more=new Setting(host).addButton(b=>b.setButtonText(tr("More","更多")).onClick(showMore));
    showMore();
    this.actions=this.actions.filter(b=>b.isConnected);this.updateStatus();
  }
  private async refreshBackups(){await this.run(()=>this.controller.list(),rows=>{this.rows=rows;this.renderBackups();});}
  private renderBackups(){
    this.backupEl.empty();if(!this.rows.length)this.backupEl.createEl("p",{text:tr("No backups yet.","尚无备份。")});
    for(const s of this.rows.slice(0,this.backupLimit)){
      const reason:Record<string,string>={manual:tr("Manual","手动"),scheduled:tr("Scheduled","定时"),"before-sync":tr("Before sync","同步前"),"before-restore":tr("Before restore","恢复前"),"remote-history":tr("Remote version","远端版本"),"remote-backup":tr("Off-device backup","异地备份"),imported:tr("Imported","导入")};
      const row=new Setting(this.backupEl).setName(date(s.created)+" · "+(reason[s.reason]??s.reason)).setDesc(s.count+tr(" files · "," 个文件 · ")+fmt(s.bytes));
      this.button(row,tr("Verify","校验"),()=>void this.run(()=>this.controller.verify(s.id),()=>{new Notice(tr("Backup verified.","备份完整性验证通过。"));}));
      this.button(row,tr("Browse / restore","浏览 / 恢复"),()=>void this.run(()=>this.controller.snapshotInfo(s.id),snapshot=>this.browse(snapshot)));
      if(this.controller.settings.backupUrl)this.button(row,tr("Upload encrypted copy","上传加密副本"),()=>void this.run(()=>this.controller.archive(s.id),()=>{
        new Notice(tr("Encrypted backup uploaded.","加密备份已上传。"));
      }));
      this.button(row,tr("Export ZIP","导出 ZIP"),()=>void this.run(()=>this.controller.exportData(s.id),async data=>{
        await this.delivery?.dispose();
        const delivery=await prepareDelivery([deliveryFile("compressed-backup-"+s.id+".zip",data)],this.contentEl.ownerDocument);
        if(!this.live){await delivery.dispose();return;}
        this.delivery=delivery;
        const host=this.deliveryEl;host.empty();
        const row=new Setting(host).setName(tr("Backup ZIP ready","备份 ZIP 已准备"));
        row.addButton(b=>b.setButtonText(tr("Download","下载")).setCta().onClick(()=>this.delivery?.download()));
        if(this.delivery.shareable)row.addButton(b=>b.setButtonText(tr("Share","共享")).onClick(()=>void this.delivery?.share().catch(e=>new Notice(message(e)))));
        row.addButton(b=>b.setButtonText(tr("Close","关闭")).onClick(()=>{void this.delivery?.dispose();this.delivery=undefined;host.empty();}));
        host.scrollIntoView({block:"nearest"});
      }));
    }
    if(this.rows.length>this.backupLimit)new Setting(this.backupEl).addButton(b=>b.setButtonText(tr("More","更多")).onClick(()=>{this.backupLimit+=100;this.renderBackups();}));
    this.actions=this.actions.filter(b=>b.isConnected);this.updateStatus();
  }
  private browse(snapshot:Snapshot){
    const host=this.backupDetailEl;host.empty();
    new Setting(host).setName(tr("Restore backup","恢复备份")+" · "+date(snapshot.created)).setHeading().addButton(b=>b.setButtonText(tr("Close","关闭")).onClick(()=>host.empty()));
    host.createEl("p",{text:tr("Restore overwrites selected files with their backup versions, keeps extra files, and creates a safety snapshot first. A single moved resource is restored at its current path; full restore can move it back to its historical path. Open files are deferred. Configuration/plugin restores require restart.","恢复会用备份版本覆盖选定文件，不删除额外文件，并先创建保护快照。已移动的资源单文件恢复到当前路径，全部恢复时可移回历史路径。已打开的文件延后恢复；配置或插件恢复后需要重启。")});
    const restore=(path?:string)=>confirm(this.app,tr("Restore selected files","恢复选定文件"),path??tr("Restore all files in this snapshot?","恢复此快照中的全部文件？"),async()=>{
      const r=await this.controller.restore(snapshot.id,path);
      new Notice(tr("Restored / unchanged / deferred / errors: ","恢复 / 未变化 / 延后 / 错误：")+[r.restored,r.unchanged,r.deferred.length,r.errors.length].join(" / "),8000);
      if(this.live&&(r.deferred.length||r.errors.length)){const result=host.createDiv();new Setting(result).setName(tr("Restore details","恢复详情")).setHeading();for(const e of [...r.deferred,...r.errors])result.createEl("p",{text:e});}
      await this.refreshBackups();
    });
    new Setting(host).addButton(b=>b.setButtonText(tr("Restore all","恢复全部")).setWarning().onClick(()=>restore()));
    const list=host.createDiv();let limit=100;
    const draw=(q:string)=>{
      list.empty();const results=snapshot.entries.filter(e=>e.path.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
      for(const e of results.slice(0,limit))new Setting(list).setName(e.path).setDesc(fmt(e.size)).addButton(b=>b.setButtonText(tr("Restore","恢复")).onClick(()=>restore(e.path)));
      if(results.length>limit)new Setting(list).addButton(b=>b.setButtonText(tr("More","更多")).onClick(()=>{limit+=100;draw(q);}));
    };
    new Setting(host).setName(tr("Find a file","查找文件")).addSearch(s=>s.onChange(v=>{limit=100;draw(v);}));
    // Keep search above the results, rather than below a potentially long list.
    host.append(list);draw("");host.scrollIntoView({block:"nearest"});
  }
  dispose(){
    this.live=false;
    this.previews.clear();
    if(this.statusFrame!==undefined)cancelAnimationFrame(this.statusFrame);
    this.statusFrame=undefined;
    this.unsubscribe?.();
    this.unsubscribe=undefined;
    void this.delivery?.dispose();
    this.delivery=undefined;
    this.contentEl.remove();
  }
}
