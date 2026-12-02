import {Modal,Notice,Setting,type App} from "obsidian";
import {SyncController} from "./sync-controller";
import {tr,type EditorSettings} from "./settings";
import {normalizeRemoteUrl,readSyncConfig,INDEX_KEY,type SyncConfig,type Snapshot,type Change} from "./sync-model";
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
export class SyncPanel extends Modal {
  private unsubscribe?:()=>void;
  private statusFrame?:number;
  private status!:HTMLElement;
  private reportEl!:HTMLElement;
  private backupEl!:HTMLElement;
  private remoteEl!:HTMLElement;
  private actions:HTMLButtonElement[]=[];
  private delivery?:Delivery;
  private live=false;
  private rows:BackupRow[]=[];
  private renderedReport:unknown;
  private renderedBusy?:boolean;
  private draft:SyncConfig;
  constructor(app:App,private controller:SyncController,private read:()=>EditorSettings,private save:(settings:EditorSettings)=>Promise<void>){super(app);this.draft=controller.settings;}
  private async run<T>(task:()=>Promise<T>,after?:(value:T)=>void|Promise<void>){
    try{const result=await task();if(this.live)await after?.(result);}
    catch(e){new Notice(message(e),8000);}
  }
  private button(setting:Setting,title:string,action:()=>void,cta=false){
    setting.addButton(b=>{b.setButtonText(title);if(cta)b.setCta();b.onClick(action);this.actions.push(b.buttonEl);});
  }
  onOpen(){
    this.live=true;this.setTitle(tr("Sync and backup","同步与备份"));this.contentEl.addClass("compressed-sync-panel");
    this.contentEl.empty();this.actions=[];const root=this.contentEl;
    this.status=root.createDiv({cls:"compressed-sync-status",attr:{role:"status","aria-live":"polite"}});
    new Setting(root).setName(tr("Local versioned backups","本地版本备份")).setHeading();
    root.createEl("p",{text:tr("Backups are deduplicated by SHA-256 and kept in this device's vault configuration directory. They are not protection against losing the device; export ZIP or use encrypted remote history for another copy.","备份按 SHA-256 去重并存放于本机仓库配置目录。它不能防止整台设备丢失，请导出 ZIP 或使用加密远端版本作为异地副本。")});
    const toggle=(parent:HTMLElement,label:string,key:"autoBackup"|"backupConfig"|"backupPlugins"|"autoSync"|"syncConfig"|"allowHttp",desc?:string)=>{
      const s=new Setting(parent).setName(label);if(desc)s.setDesc(desc);s.addToggle(t=>t.setValue(this.draft[key]).onChange(v=>{this.draft[key]=v;}));
    };
    const interval=(parent:HTMLElement,label:string,key:"backupMinutes"|"syncMinutes")=>new Setting(parent).setName(label).addText(t=>{t.inputEl.type="number";t.inputEl.min="1";t.inputEl.max="1440";t.setValue(String(this.draft[key])).onChange(v=>{this.draft[key]=Number(v);});});
    toggle(root,tr("Automatic backups","自动备份"),"autoBackup",tr("Starts after Obsidian is ready and a startup grace period; off by default.","宿主就绪并经过启动缓冲期后才开始；默认关闭。"));
    interval(root,tr("Backup interval (minutes)","备份间隔（分钟）"),"backupMinutes");
    toggle(root,tr("Include vault settings","备份仓库配置"),"backupConfig",tr("Appearance, hotkeys, core plugin list, themes and snippets.","外观、快捷键、核心插件列表、主题与 CSS 片段。"));
    toggle(root,tr("Include community plugins","备份社区插件"),"backupPlugins",tr("Also saves the enabled list, manifest, JS, CSS and data.json. Plugin data may contain secrets. Restore requires a restart; no automatic execution.","同时备份启用列表、manifest、JS、CSS 与 data.json。插件配置可能含有密钥；恢复需要重启，不自动执行。"));
    new Setting(root).setName(tr("WebDAV encrypted synchronization","WebDAV 加密同步")).setHeading();
    root.createEl("p",{text:tr("Use a dedicated existing collection (not your ordinary vault folder). The endpoint must enforce conditional writes and strong ETags. All remote paths/content are encrypted. Never run a second sync tool on the same vault.","使用专用的已创建 WebDAV 目录（不要直接使用普通仓库目录）。服务端必须支持条件写入和强 ETag，远端文件路径和内容均加密。不要同时用另一同步工具写入同一仓库。")});
    new Setting(root).setName(tr("Collection URL","目录 URL")).addText(t=>t.setPlaceholder("https://host/dav/my-vault/").setValue(this.draft.url).onChange(v=>{this.draft.url=v;}));
    new Setting(root).setName(tr("Username","用户名")).addText(t=>t.setValue(this.draft.username).onChange(v=>{this.draft.username=v;}));
    let password="",passphrase="";
    new Setting(root).setName(tr("WebDAV password","WebDAV 密码")).setDesc(tr("Leave blank to keep the existing password.","留空保留已保存的密码。")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{password=v;});});
    new Setting(root).setName(tr("Encryption passphrase","加密口令")).setDesc(tr("At least 12 characters. Use the same strong passphrase on every device. It cannot be recovered from the server.","至少 12 字符，每台设备使用同一强口令。无法从服务端找回。")).addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{passphrase=v;});});
    toggle(root,tr("Allow insecure HTTP","允许非加密 HTTP"),"allowHttp",tr("Only for trusted LAN or loopback. The content is encrypted but HTTP authentication and traffic metadata are not.","仅用于可信局域网或回环地址。内容仍加密，但 HTTP 认证与流量元数据不受 TLS 保护。"));
    toggle(root,tr("Automatic sync","自动同步"),"autoSync");interval(root,tr("Sync interval (minutes)","同步间隔（分钟）"),"syncMinutes");
    toggle(root,tr("Sync selected vault settings","同步选定的仓库配置"),"syncConfig",tr("Opt-in settings and themes only. Does not sync community plugin code or device layouts. Restart Obsidian after applying settings.","仅同步选定设置和主题，不同步社区插件代码及设备布局。配置应用后重启 Obsidian。"));
    const save=new Setting(root).setName(tr("Save settings and credentials","保存设置及凭证"));
    this.button(save,tr("Save","保存"),()=>void this.run(async()=>{
      if(!Number.isInteger(this.draft.backupMinutes)||this.draft.backupMinutes<1||this.draft.backupMinutes>1440||!Number.isInteger(this.draft.syncMinutes)||this.draft.syncMinutes<1||this.draft.syncMinutes>1440)throw Error(tr("Intervals must be 1–1440 minutes.","间隔必须为 1–1440 分钟。"));
      const config=readSyncConfig(this.draft);if(config.url)config.url=normalizeRemoteUrl(config.url,config.allowHttp);
      if(config.autoSync&&!config.url)throw Error(tr("Set a remote URL before enabling sync.","启用自动同步前请设置远端地址。"));
      if(passphrase&&passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少 12 字符。"));
      await this.save({...this.read(),sync:config});
      if(config.url&&(password||passphrase)){
        const persisted=await this.controller.setCredentials(password,passphrase);if(!persisted)new Notice(tr("Credentials remain in this session only on this Obsidian version.","当前 Obsidian 版本不支持密钥存储，凭证仅保留于本次会话。"));
      }
      password="";passphrase="";root.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(input=>input.value="");
      this.draft=this.controller.settings;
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
    new Setting(root).setName(tr("Remote version history","远端版本历史")).setHeading();
    this.button(new Setting(root),tr("Browse versions","查看远端版本"),()=>void this.run(()=>this.controller.remoteHistory(),versions=>{
      this.remoteEl.empty();
      if(!versions.length)this.remoteEl.createEl("p",{text:tr("No remote versions.","尚无远端版本。")});
      for(const v of versions){
        const row=new Setting(this.remoteEl).setName(date(v.created)+(v.id==="head"?tr(" (current)","（当前）"):"")).setDesc(v.count+tr(" files"," 个文件"));
        this.button(row,tr("Save as local backup","保存为本地备份"),()=>void this.run(()=>this.controller.saveRemoteSnapshot(v.id),()=>this.refreshBackups()));
      }
      this.updateStatus();
    }));
    this.remoteEl=root.createDiv();
    this.unsubscribe=this.controller.subscribe(()=>{if(this.statusFrame!==undefined)return;this.statusFrame=requestAnimationFrame(()=>{this.statusFrame=undefined;this.updateStatus();});});this.updateStatus();
    if(!this.controller.busy)void this.refreshBackups();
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
    if(r.deferred.length)this.reportEl.createEl("p",{text:tr("Close these files or finish editing, then sync again: ","请关闭以下文件或完成编辑后再同步：")+r.deferred.join(", ")});
    for(const e of r.errors.slice(0,30))this.reportEl.createEl("p",{text:e});
    for(const conflict of r.conflicts.slice(0,100)){
      const row=new Setting(this.reportEl).setName(conflict.path).setDesc(tr("Local: ","本地：")+(conflict.local?.hash.slice(0,12)??tr("deleted","已删除"))+tr(" • Remote: "," · 远端：")+(conflict.remote?.hash.slice(0,12)??tr("deleted","已删除"))+(conflict.reason?" · "+conflict.reason:""));
      if(conflict.related){
        row.setDesc(tr("Coupled rename conflict: ","关联重命名冲突：")+conflict.related+" · "+tr("Neither path is changed automatically. Resolve the original names on the two devices before syncing again.","不会自动改动任一路径。请在两台设备整理原始路径后重新同步。"));continue;
      }
      for(const keep of ["local","remote"] as const){
        if(conflict.path===INDEX_KEY&&!(keep==="local"?conflict.local:conflict.remote))continue;
        row.addButton(b=>b.setButtonText(keep==="local"?tr("Keep local","保留本地"):tr("Keep remote","保留远端")).setDisabled(c.busy).onClick(()=>confirm(this.app,tr("Resolve conflict","解决冲突"),tr("The other version is retained in local or encrypted remote history. The selected version replaces the other copy.","另一版本保留在本地备份或加密远端历史中。选择的版本将替换另一端。"),async()=>{await c.resolve(conflict,keep);await this.refreshBackups();})));
      }
    }
    if(r.conflicts.length>100)this.reportEl.createEl("p",{text:tr("Showing the first 100 conflicts; resolve and rescan to continue.","仅显示前 100 项冲突，处理后重新同步以继续。")});
  }
  private async refreshBackups(){await this.run(()=>this.controller.list(),rows=>{this.rows=rows;this.renderBackups();});}
  private renderBackups(){
    this.backupEl.empty();if(!this.rows.length)this.backupEl.createEl("p",{text:tr("No backups yet.","尚无备份。")});
    for(const s of this.rows.slice(0,100)){
      const reason:Record<string,string>={manual:tr("Manual","手动"),scheduled:tr("Scheduled","定时"),"before-sync":tr("Before sync","同步前"),"before-restore":tr("Before restore","恢复前"),"remote-history":tr("Remote version","远端版本"),imported:tr("Imported","导入")};
      const row=new Setting(this.backupEl).setName(date(s.created)+" · "+(reason[s.reason]??s.reason)).setDesc(s.count+tr(" files · "," 个文件 · ")+fmt(s.bytes));
      this.button(row,tr("Verify","校验"),()=>void this.run(()=>this.controller.verify(s.id),()=>{new Notice(tr("Backup verified.","备份完整性验证通过。"));}));
      this.button(row,tr("Browse / restore","浏览 / 恢复"),()=>void this.run(()=>this.controller.snapshotInfo(s.id),snapshot=>this.browse(snapshot)));
      this.button(row,tr("Export ZIP","导出 ZIP"),()=>void this.run(()=>this.controller.exportData(s.id),async data=>{
        await this.delivery?.dispose();this.delivery=await prepareDelivery([deliveryFile("compressed-backup-"+s.id+".zip",data)],this.contentEl.ownerDocument);
        if(!this.live){await this.delivery.dispose();return;}
        const modal=new Modal(this.app);modal.setTitle(tr("Backup ZIP ready","备份 ZIP 已准备"));
        new Setting(modal.contentEl).addButton(b=>b.setButtonText(tr("Download","下载")).setCta().onClick(()=>this.delivery?.download()));
        if(this.delivery.shareable)new Setting(modal.contentEl).addButton(b=>b.setButtonText(tr("Share","共享")).onClick(()=>void this.delivery?.share().catch(e=>new Notice(message(e)))));
        modal.open();
      }));
    }
    this.actions=this.actions.filter(b=>b.isConnected);this.updateStatus();
  }
  private browse(snapshot:Snapshot){
    const modal=new Modal(this.app);modal.setTitle(tr("Restore backup","恢复备份")+" · "+date(snapshot.created));
    modal.contentEl.createEl("p",{text:tr("Restore overwrites selected files with their backup versions, keeps extra files, and creates a safety snapshot first. A single moved resource is restored at its current path; full restore can move it back to its historical path. Open files are deferred. Configuration/plugin restores require restart.","恢复会用备份版本覆盖选定文件，不删除额外文件，并先创建保护快照。已移动的资源单文件恢复到当前路径，全部恢复时可移回历史路径。已打开的文件延后恢复；配置或插件恢复后需要重启。")});
    const restore=(path?:string)=>confirm(this.app,tr("Restore selected files","恢复选定文件"),path??tr("Restore all files in this snapshot?","恢复此快照中的全部文件？"),async()=>{
      const r=await this.controller.restore(snapshot.id,path);
      new Notice(tr("Restored / unchanged / deferred / errors: ","恢复 / 未变化 / 延后 / 错误：")+[r.restored,r.unchanged,r.deferred.length,r.errors.length].join(" / "),8000);
      if(r.deferred.length||r.errors.length){const result=new Modal(this.app);result.setTitle(tr("Restore details","恢复详情"));for(const e of [...r.deferred,...r.errors])result.contentEl.createEl("p",{text:e});result.open();}
      await this.refreshBackups();
    });
    new Setting(modal.contentEl).addButton(b=>b.setButtonText(tr("Restore all","恢复全部")).setWarning().onClick(()=>restore()));
    const list=modal.contentEl.createDiv();let limit=100;
    const draw=(q:string)=>{
      list.empty();const results=snapshot.entries.filter(e=>e.path.toLocaleLowerCase().includes(q.toLocaleLowerCase()));
      for(const e of results.slice(0,limit))new Setting(list).setName(e.path).setDesc(fmt(e.size)).addButton(b=>b.setButtonText(tr("Restore","恢复")).onClick(()=>restore(e.path)));
      if(results.length>limit)new Setting(list).addButton(b=>b.setButtonText(tr("More","更多")).onClick(()=>{limit+=100;draw(q);}));
    };
    new Setting(modal.contentEl).setName(tr("Find a file","查找文件")).addSearch(s=>s.onChange(v=>{limit=100;draw(v);}));
    // Keep search above the results, rather than below a potentially long list.
    modal.contentEl.append(list);draw("");modal.open();
  }
  onClose(){this.live=false;if(this.statusFrame!==undefined)cancelAnimationFrame(this.statusFrame);this.statusFrame=undefined;this.unsubscribe?.();this.unsubscribe=undefined;void this.delivery?.dispose();this.contentEl.empty();}
}
