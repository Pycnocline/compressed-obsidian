import {Modal,Notice,Setting,type App} from "obsidian";
import type {SyncController} from "./sync-controller";
import {tr,type EditorSettings,type SyncSettingsSection} from "./settings";
import type {DeferredReason} from "./sync-engine";
import {archiveUrl,normalizeRemoteUrl,readSyncConfig,limitBytes,zipInputLimit,validLimitMiB,MAX_LIMIT_MIB,syncSchedule,backendCapabilities,availableSyncSchedules,type SyncSchedule,type RemoteSelection,type RemoteBackend,INDEX_KEY,requiresVersion,type SyncConfig,type Snapshot} from "./sync-model";
import {cloudFolder} from "./sync-cloud";
import {realtimeUrl} from "./collaboration-session";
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
  private renderedUnsaved?:boolean;
  private previews=new Map<string,Awaited<ReturnType<SyncController["conflictVersions"]>>>();
  private draft:SyncConfig;
  private unsaved=false;
  private saving=false;
  private configurationActions=new Set<HTMLButtonElement>();
  constructor(
    private readonly app:App,
    private readonly controller:SyncController,
    private readonly read:()=>EditorSettings,
    private readonly save:(settings:EditorSettings)=>Promise<void>,
    private readonly contentEl:HTMLElement,
    private readonly section:SyncSettingsSection="sync",
    private readonly openIssues:()=>Promise<void>=async()=>{},
  ){this.draft=controller.settings;}
  private async run<T>(task:()=>Promise<T>,after?:(value:T)=>void|Promise<void>){
    try{const result=await task();if(this.live)await after?.(result);}
    catch(e){new Notice(message(e),8000);}
  }
  private button(setting:Setting,title:string,action:()=>void,cta=false,configuration=false){
    setting.addButton(b=>{b.setButtonText(title);if(cta)b.setCta();b.onClick(action);this.actions.push(b.buttonEl);if(configuration)this.configurationActions.add(b.buttonEl);});
  }
  mount(){
    this.live=true;this.contentEl.addClass("compressed-sync-settings");
    this.contentEl.empty();this.actions=[];this.configurationActions.clear();this.unsaved=false;
    const root=this.contentEl,showSync=this.section==="sync";
    root.dataset.section=this.section;
    if(this.section==="issues"){
      this.status=root.createDiv({cls:"compressed-sync-status",attr:{role:"status","aria-live":"polite"}});
      root.createEl("p",{cls:"setting-item-description",text:tr("Pending changes are not necessarily conflicts. Resolve the listed cause; no file is overwritten without checking its current version.","待处理不等于冲突。请按每项列出的原因处理；覆盖前会重新校验文件版本。")});
      const retry=new Setting(root).setName(tr("Scan and retry","检查并重试"));
      this.button(retry,tr("Sync now","立即同步"),()=>void this.run(()=>this.controller.sync()),true);
      this.button(retry,tr("Full scan sync","完整扫描同步"),()=>void this.run(()=>this.controller.sync(undefined,true)));
      this.reportEl=root.createDiv({cls:"compressed-sync-issues"});
      this.unsubscribe=this.controller.subscribe(()=>{if(this.statusFrame!==undefined)return;this.statusFrame=requestAnimationFrame(()=>{this.statusFrame=undefined;this.updateStatus();});});
      this.updateStatus();
      return;
    }
    // The other page is deliberately detached. Its settings remain
    // available to the shared validation routine without exposing its UI.
    const detached=root.ownerDocument.createElement("div");
    this.status=root.createDiv({cls:"compressed-sync-status",attr:{role:"status","aria-live":"polite"}});
    if(showSync)this.button(new Setting(root).setName(tr("Synchronization issues","同步问题处理")).setDesc(tr("Review pending changes, conflicts and recovery actions.","查看待处理原因、冲突版本和恢复操作。")),tr("Open","打开"),()=>void this.openIssues(),false,true);
    const configuration=root.createDiv({cls:"compressed-sync-configuration"});
    const syncConfiguration=showSync?configuration:detached,backupConfiguration=showSync?detached:configuration;
    const syncOperations=showSync?root:detached,backupOperations=showSync?detached:root;
    const guide=(host:HTMLElement,text:string)=>host.createDiv({cls:"setting-item-description compressed-sync-guide",text});
    const heading=(host:HTMLElement,name:string)=>new Setting(host).setName(name).setHeading();
    const change=()=>{this.unsaved=true;this.updateStatus();};
    const toggle=(parent:HTMLElement,label:string,key:"autoBackup"|"archiveScheduled"|"backupConfig"|"backupPlugins"|"autoSync"|"liveSync"|"mergeNotes"|"profileData"|"syncConfig"|"allowHttp"|"showCollaborationStatus",desc?:string,after?:()=>void)=>{
      const s=new Setting(parent).setName(label);if(desc)s.setDesc(desc);
      s.addToggle(t=>t.setValue(this.draft[key]).onChange(v=>{this.draft[key]=v;after?.();change();}));
    };
    const number=(parent:HTMLElement,label:string,key:"backupMinutes"|"syncMinutes"|"backupKeep"|"pollSeconds"|"maxFileMiB"|"maxZipMiB"|"remoteHistoryKeep",min:number,max:number,desc?:string)=>{
      const s=new Setting(parent).setName(label);if(desc)s.setDesc(desc);
      s.addText(t=>{t.inputEl.type="number";t.inputEl.min=String(min);t.inputEl.max=String(max);t.inputEl.step="1";t.setValue(String(this.draft[key])).onChange(v=>{this.draft[key]=Number(v);change();});});
    };
    const text=(parent:HTMLElement,label:string,value:string,update:(v:string)=>void,placeholder="",secret=false,desc?:string)=>{
      const s=new Setting(parent).setName(label);if(desc)s.setDesc(desc);
      let input!:HTMLInputElement;
      s.addText(t=>{input=t.inputEl;if(secret){input.type="password";input.autocomplete="new-password";}t.setPlaceholder(placeholder).setValue(value).onChange(v=>{update(v);change();});});
      return input;
    };
    const details=(parent:HTMLElement,label:string)=>{
      const d=parent.createEl("details",{cls:"compressed-sync-advanced"});
      d.createEl("summary",{text:label});return d.createDiv();
    };
    let syncBackend:RemoteSelection=this.draft.url?this.draft.syncBackend:"off";
    let backupBackend:RemoteSelection=this.draft.backupUrl?this.draft.backupBackend:"off";
    let password="",passphrase="",backupPassword="",backupPhrase="",collabPassword="",collabPhrase="";
    let initialMode:SyncConfig["initialSyncMode"]=this.draft.url?this.draft.initialSyncMode:"join";
    let idsText=this.draft.profilePlugins.join(", ");
    const choice=(parent:HTMLElement,backup:boolean,initial:RemoteSelection,update:(mode:RemoteSelection)=>void)=>{
      new Setting(parent).setName(backup?tr("Backup destination","备份位置"):tr("Synchronization method","同步方式"))
        .setDesc(backup?tr("Local snapshots always remain available.","始终保留本地版本快照。"):tr("Choose a connection method before configuring it. Additional devices use the original remote repository, not a new one.","先选择连接方式。其他设备使用原有远端同步仓库，不要另建远端仓库。"))
        .addDropdown(d=>d.addOption("off",backup?tr("This device only","仅本机"):tr("Do not synchronize","不同步"))
          .addOption("selfhost",tr("Self-hosted sync server","自托管同步服务"))
          .addOption("webdav",tr("WebDAV","WebDAV"))
          .addOption("s3",tr("S3-compatible object storage","S3 兼容对象存储"))
          .addOption("p2p",tr("Direct P2P (WebRTC)","设备直连 P2P（WebRTC）")).addOption("onedrive","OneDrive").addOption("gdrive","Google Drive")
          .setValue(initial).onChange(v=>{update(v as RemoteSelection);change();}));
    };
    const connectionInputs:HTMLInputElement[]=[];
    const setupConnection=(parent:HTMLElement,backup:boolean)=>{
      const urlKey=backup?"backupUrl":"url",usernameKey=backup?"backupUsername":"username",regionKey=backup?"backupS3Region":"s3Region";
      const instructions=guide(parent,"");
      const url=text(parent,tr("Repository URL","仓库地址"),this.draft[urlKey],v=>this.draft[urlKey]=v);
      connectionInputs.push(url);
      const regionBox=parent.createDiv();
      text(regionBox,tr("S3 region","S3 区域"),this.draft[regionKey],v=>this.draft[regionKey]=v,"us-east-1");
      const styleKey=backup?"backupS3AddressStyle":"s3AddressStyle";
      new Setting(regionBox).setName(tr("Bucket addressing","存储桶寻址")).setDesc(tr("For history cleanup; choose the URL style used by the provider.","用于历史清理，选择服务商的 URL 格式。")).addDropdown(d=>d.addOption("auto",tr("Automatic","自动")).addOption("path",tr("Path style","路径式")).addOption("virtual",tr("Virtual host","虚拟主机式")).setValue(this.draft[styleKey]).onChange(v=>{this.draft[styleKey]=v==="path"||v==="virtual"?v:"auto";change();}));
      const roleKey=backup?"backupP2pRole":"p2pRole",stunKey=backup?"backupP2pStun":"p2pStun";
      const peerBox=parent.createDiv();
      const topologyKey=backup?"backupP2pTopology":"p2pTopology";
      new Setting(peerBox).setName(tr("Storage topology","存储拓扑"))
        .setDesc(tr("Replicated mode uses a separate repository, automatic failover, and requires two online storage hosts for writes. Existing single-host data is not overwritten.","多副本模式使用独立仓库，支持自动故障切换；提交需要两台在线存储主机。原单主机数据不会被覆盖。"))
        .addDropdown(d=>d.addOption("single",tr("Single host (legacy)","单主机（兼容模式）")).addOption("replicated",tr("Replicated hosts","多主机副本")).setValue(this.draft[topologyKey]).onChange(v=>{this.draft[topologyKey]=v==="replicated"?"replicated":"single";change();}));
      new Setting(peerBox).setName(tr("Device role","设备角色")).addDropdown(d=>d.addOption("host",tr("Host (stores encrypted data)","主机（保存加密数据）")).addOption("client",tr("Peer","连接设备")).setValue(this.draft[roleKey]).onChange(v=>{this.draft[roleKey]=v==="host"?"host":"client";if(!backup)updateSyncVisibility();change();}));
      text(peerBox,tr("STUN server (optional)","STUN 服务（可选）"),this.draft[stunKey],v=>this.draft[stunKey]=v,"stun:stun.example.org:3478",false,tr("Leave blank for LAN. Direct connectivity is preferred; TURN credentials are supplied by the signaling server.","局域网可不配置 STUN。优先建立直连；TURN 中继凭证由信令服务签发。"));
      const relayKey=backup?"backupP2pRelayOnly":"p2pRelayOnly";
      new Setting(peerBox).setName(tr("Require TURN relay","强制 TURN 中继")).setDesc(tr("Normally direct connections are preferred; enable to test or require relayed traffic. Configure TURN on sync-server.","默认优先直连；开启后仅使用中继，需在同步服务端配置 TURN。"))
        .addToggle(t=>t.setValue(this.draft[relayKey]).onChange(v=>{this.draft[relayKey]=v;change();}));
      const userRow=new Setting(parent);
      let userInput!:HTMLInputElement;
      userRow.addText(t=>{userInput=t.inputEl;t.setValue(this.draft[usernameKey]).onChange(v=>{this.draft[usernameKey]=v;change();});});
      const secretRow=new Setting(parent).setDesc(tr("Leave blank to retain saved credentials for this connection.","留空时继续使用此连接的已保存凭证。"));
      secretRow.addText(t=>{t.inputEl.type="password";t.inputEl.autocomplete="new-password";t.onChange(v=>{if(backup)backupPassword=v;else password=v;change();});});
      const repositoryBox=parent.createDiv();
      const repoRow=new Setting(repositoryBox).setName(tr("Available repositories","可访问仓库")).setDesc(tr("Enter the server address and account, then choose an authorized repository. Existing full repository URLs also work.","填写服务端地址与账号后选择已授权仓库；仍支持直接填写完整仓库地址。"));
      let repoSelect!:HTMLSelectElement;let repoItems:{id:string;name:string;url:string}[]=[];
      repoRow.addDropdown(d=>{repoSelect=d.selectEl;d.addOption("",tr("Select a repository","选择仓库")).onChange(id=>{const item=repoItems.find(r=>r.id===id);if(item){this.draft[urlKey]=item.url;url.value=item.url;change();}});});
      this.button(repoRow,tr("List","获取列表"),()=>void this.run(()=>this.controller.listSelfHostRepositories(this.draft,backup?"backup":"sync",backup?backupPassword:password),items=>{
        repoItems=items;repoSelect.empty();repoSelect.createEl("option",{value:"",text:tr("Select a repository","选择仓库")});
        for(const item of items)repoSelect.createEl("option",{value:item.id,text:item.name+" ("+item.id+")"});
        if(!items.length)new Notice(tr("No authorized repositories. Create and assign a repository in the server administration panel.","没有可访问仓库，请在服务端管理页面创建并授权。"));
      }),false,true);
      const cloudBox=parent.createDiv();
      this.button(new Setting(cloudBox).setName(tr("Repository pointer","仓库指针")).setDesc(tr("Join mode only finds an existing pointer; create or merge mode can initialize one. Share the pointer ID with additional devices.","接入模式仅查找已有指针；创建或合并模式才可初始化。各设备须使用相同的仓库指针 ID。")),tr("Find / initialize","查找 / 初始化"),()=>void this.run(async()=>{
        const mode=backup?backupBackend:syncBackend;if(mode!=="onedrive"&&mode!=="gdrive")throw Error("Select a cloud drive");
        return this.controller.initializeCloudRepository(mode,this.draft[urlKey],backup?backupPassword:password,backup?"backup":"sync",!backup&&initialMode==="join");
      },result=>{this.draft[usernameKey]=result.id;userInput.value=result.id;if(backup)backupPassword=result.secret;else password=result.secret;change();new Notice(tr("Cloud repository pointer ready.","云端仓库指针已就绪。"));}),false,true);
      const phraseBox=parent.createDiv();
      text(phraseBox,tr("Encryption passphrase","加密口令"),"",v=>{if(backup)backupPhrase=v;else passphrase=v;},"",true,tr("Required for external storage encryption. Use the same phrase on all devices.","外部存储端到端加密使用；各设备须填写相同口令。"));
      const managedGuide=guide(parent,tr("The self-hosted server manages the repository key. All authorized accounts can connect with their username and password; no separate passphrase is required. The trusted server can decrypt repository data.","自托管服务器统一管理仓库密钥，已授权账号仅需用户名和密码即可接入，无需另设加密口令。受信任的服务器能够解密仓库数据。"));
      return (mode:RemoteSelection)=>{
        phraseBox.hidden=mode==="selfhost";managedGuide.hidden=mode!=="selfhost";if(mode==="selfhost"){if(backup)backupPhrase="";else passphrase="";}parent.hidden=mode==="off";repositoryBox.hidden=mode!=="selfhost"&&mode!=="p2p";regionBox.hidden=mode!=="s3";peerBox.hidden=mode!=="p2p";const cloud=mode==="onedrive"||mode==="gdrive";cloudBox.hidden=!cloud;
        userRow.setName(cloud?tr("Pointer ID","指针 ID"):mode==="s3"?tr("Access key ID","访问密钥 ID"):tr("Username","用户名"));
        secretRow.setName(cloud?tr("OAuth credentials","OAuth 凭证"):mode==="s3"?tr("Secret access key","访问密钥"):tr("Password","密码"));
        secretRow.setDesc(cloud?tr("Access token or JSON with clientId, refreshToken, optional clientSecret. Saved in Obsidian secret storage.","填写访问令牌或包含 clientId、refreshToken（可选 clientSecret）的 JSON，凭证保存在 Obsidian 密钥存储中。"):tr("Leave blank to retain saved credentials for this connection.","留空时继续使用此连接的已保存凭证。"));
        url.placeholder=mode==="s3"?"https://bucket.s3.region.amazonaws.com/prefix/":mode==="selfhost"||mode==="p2p"?"https://host/vault/my-vault/":mode==="onedrive"?"https://graph.microsoft.com/v1.0/me/drive/items/FOLDER_ID/":mode==="gdrive"?"https://drive.google.com/drive/folders/FOLDER_ID/":"https://host/dav/collection/";
        instructions.setText(mode==="p2p"?tr("Use the updated sync-server for authenticated signaling. Select single-host or replicated storage, with direct connections preferred and TURN fallback.","使用新版同步服务进行身份验证与信令交换。可选单主机或多主机副本模式，优先直连，支持 TURN 中继。"):cloud?tr("Use the existing dedicated cloud folder and pointer on additional devices. Initialize a new folder and pointer only on the original device.","新设备使用已有云盘专用目录及仓库指针。仅在第一台设备新建目录并初始化指针。"):mode==="s3"?tr("Use a private bucket or dedicated prefix with conditional PutObject support; additional devices reuse the same prefix. Enter its full HTTPS URL and an access key scoped to it.","使用支持条件 PutObject 的私有存储桶或专用前缀，新设备复用同一前缀，填写完整 HTTPS 地址及仅对此范围授权的密钥。"):
          mode==="selfhost"?tr("Use the sync-server from this project. Enter its /vault/<name>/ URL; LAN connections require an explicit HTTP opt-in below.","使用本项目的 sync-server，填写 /vault/仓库名/ 地址；局域网 HTTP 需要在下方明确开启。"):
          tr("Use a dedicated WebDAV collection. Create an empty one only on the original device. The server must support strong ETags and conditional writes.","使用专用 WebDAV 目录，仅在第一台设备创建空目录；新设备使用已有目录。服务端须支持强 ETag 与条件写入。"));
      };
    };
    heading(syncConfiguration,tr("1. Connection","1. 同步连接"));
    const syncSection=syncConfiguration.createDiv();
    let updateSyncVisibility=()=>{},updateCollab=()=>{};
    choice(syncConfiguration,false,syncBackend,v=>{syncBackend=v;updateSyncVisibility();});
    // The connection mode is the first row, not a hidden field among options.
    syncConfiguration.append(syncSection);
    const syncConnection=syncSection.createDiv();
    const updateSyncConnection=setupConnection(syncConnection,false);
    const initialRow=new Setting(syncConnection).setName(tr("First connection","首次接入方式"));
    const describeInitial=()=>{
      const explanations={
        join:tr("For an additional device: create an empty local Obsidian vault (move any example notes out first), install this plugin and use the same remote repository and authorized account (external storage also requires its encryption phrase). Download first; local files that differ are never overwritten or uploaded. The remote workspace index and selected configuration are received with a local safety backup.","用于新设备：先创建空白本地 Obsidian 仓库（如有 Welcome 等示例笔记，先移出），安装本插件，选择原设备相同的远端仓库，填写已授权账号（外部存储另需加密口令）。首次只下载；不同的本地文件不会被覆盖或上传。工作台索引和选中的配置会在保留本地保护快照后接收。"),
        create:tr("For the original device: publish the current local vault to a new remote repository. An existing remote repository is never reused in this mode.","用于第一台设备：将当前本地仓库上传至尚未创建的远端同步仓库。若远端仓库已存在，将停止而非覆盖。"),
        merge:tr("For two vaults that already contain notes: merge local and remote files; same-path conflicting contents require resolution. This can upload local files. Use the other options for a new device.","用于两边已有资料的情况：合并本地与远端文件，同路径内容冲突须手动处理。本操作可能上传本地资料。新设备请使用接入已有仓库。")
      };
      initialRow.setDesc(explanations[initialMode]);
    };
    initialRow.addDropdown(d=>d.addOption("join",tr("Join existing repository","接入已有仓库")).addOption("create",tr("Create new remote repository","创建新的远端仓库")).addOption("merge",tr("Merge local and remote","合并本地与远端")).setValue(initialMode).onChange(value=>{initialMode=value as SyncConfig["initialSyncMode"];describeInitial();change();}));
    describeInitial();
    const initialGuide=guide(syncConnection,tr("Only applies until the first successful synchronization with this repository. The local vault name may differ; do not create another remote repository on additional devices.","仅在首次成功同步前生效。本地仓库名称可以不同；新设备不要新建另一份远端同步仓库。"));
    initialGuide.addClass("compressed-sync-onboarding");
    let schedule:SyncSchedule=syncSchedule(this.draft);
    let scheduleSelect!:HTMLSelectElement;
    heading(syncSection,tr("2. Synchronization policy","2. 同步策略"));
    const scheduleFields=syncSection.createDiv();
    new Setting(syncSection).setName(tr("When to sync","同步时机"))
      .addDropdown(d=>{scheduleSelect=d.selectEl;d.onChange(v=>{schedule=v as SyncSchedule;updateSyncVisibility();change();});});
    const scheduleGuide=guide(syncSection,"");
    syncSection.append(scheduleFields);
    const syncInterval=scheduleFields.createDiv();
    number(syncInterval,tr("Sync interval (minutes)","同步间隔（分钟）"),"syncMinutes",1,1440);
    const remotePoll=scheduleFields.createDiv();
    number(remotePoll,tr("Remote check interval (seconds)","远端检查间隔（秒）"),"pollSeconds",2,60);
    heading(syncSection,tr("3. Synchronization scope","3. 同步范围"));
    const syncScope=syncSection.createDiv();
    const syncAdvanced=details(syncSection,tr("Advanced sync options","高级同步选项"));
    toggle(syncScope,tr("Merge non-overlapping Markdown edits","合并互不重叠的 Markdown 编辑"),"mergeNotes",tr("Overlapping edits still require conflict resolution.","重叠修改仍需人工处理。"));
    toggle(syncScope,tr("Sync selected vault settings","同步仓库设置"),"syncConfig",tr("Themes, appearance and shortcuts; excludes device layout and executable plugin code.","主题、外观与快捷键；不包含设备布局或插件可执行代码。"));
    const pluginsBox=syncScope.createDiv({cls:"compressed-sync-plugin-scope"});
    heading(pluginsBox,tr("Community plugin synchronization","社区插件同步"));
    guide(pluginsBox,tr("Approved plugins are installed from their official versioned releases; installation, version and enabled state are synchronized. Plugin settings can be included separately. Each device must explicitly authorize executable plugins.","同步已授权社区插件的安装状态、版本和启用状态。接收端通过官方版本发布源安装插件文件，并可单独选择同步插件配置。各设备须明确授权允许自动安装的插件。"));
    const idsInput=text(pluginsBox,tr("Approved plugin IDs","已授权插件 ID"),idsText,v=>idsText=v,"",false,tr("Only plugins individually approved on this device can be installed or enabled.","仅同步本机明确授权的插件。"));
    const pick=new Setting(pluginsBox).setName(tr("Choose community plugins","选择社区插件"));
    this.button(pick,tr("Choose installed plugins","选择已安装插件"),()=>this.choosePlugins(this.controller.installedPlugins(),idsText,selected=>{idsText=selected.join(", ");idsInput.value=idsText;change();}),false,true);
    this.button(pick,tr("Choose remote plugins","选择远端插件"),()=>void this.run(async()=>{
      const saved=this.controller.settings;
      if(!saved.url||saved.url!==this.draft.url||saved.username!==this.draft.username||saved.syncBackend!==syncBackend)throw Error(tr("Save the repository connection before reading its plugin list.","请先保存同步连接，再读取远端插件列表。"));
      return this.controller.remotePlugins();
    },ids=>this.choosePlugins(ids,idsText,selected=>{idsText=selected.join(", ");idsInput.value=idsText;change();})),false,true);
    this.pluginPickerEl=pluginsBox.createDiv({cls:"compressed-sync-inline-detail"});
    toggle(pluginsBox,tr("Synchronize approved plugin settings","同步已授权插件配置"),"profileData",tr("Includes data.json only. Settings can contain credentials; authorize only trusted plugins.","同步插件 data.json 配置文件。配置可能包含敏感信息，请仅授权可信插件。"));
    const gcSettings=syncAdvanced.createDiv();
    number(gcSettings,tr("Remote versions to retain","远端版本保留数量"),"remoteHistoryKeep",0,100,
      tr("0 disables automatic cleanup. Requires explicit server-side GC permission. The current version is included; expired objects are collected after a server grace period.",
        "设为 0 时禁用自动清理。清理操作须具备服务端授权；保留数量包含当前版本，超出保留范围的对象在宽限期结束后删除。"));
    updateSyncVisibility=()=>{
      syncSection.hidden=syncBackend==="off";updateSyncConnection(syncBackend);
      const modes=syncBackend==="off"?["manual"] as SyncSchedule[]:availableSyncSchedules(syncBackend);
      if(!modes.includes(schedule))schedule=syncBackend==="off"?"manual":"scheduled";
      if([...scheduleSelect.options].map(o=>o.value).join(",")!==modes.join(",")){
        scheduleSelect.replaceChildren();
        for(const mode of modes){const option=scheduleSelect.ownerDocument.createElement("option");option.value=mode;option.textContent=mode==="manual"?tr("Manual","手动"):mode==="scheduled"?tr("At intervals","定时"):tr("Near real time","近实时");scheduleSelect.append(option);}
      }
      scheduleSelect.value=schedule;
      scheduleGuide.setText(syncBackend==="off"?"":backendCapabilities(syncBackend).cloud?tr("Cloud-drive adapters use scheduled REST requests. High-frequency polling is disabled to limit provider throttling; real-time collaboration requires a separate service.","网盘接口采用定时 REST 请求。为控制服务限流风险，暂不提供高频近实时轮询；实时协作须使用独立服务。"):tr("Near-real-time synchronization combines local change events with remote version checks. It is not a character-level collaborative session.","近实时同步通过本地文件变更事件与远端版本检查触发，不等同于字符级实时协作。"));
      syncInterval.hidden=schedule==="manual";remotePoll.hidden=schedule!=="live";gcSettings.hidden=!["selfhost","onedrive","gdrive","s3","webdav"].includes(syncBackend)&&!(syncBackend==="p2p"&&this.draft.p2pRole==="host");
      updateCollab();
    };
    updateSyncVisibility();
    heading(backupConfiguration,tr("1. Backup destination","1. 备份目标"));
    let updateBackupVisibility=()=>{};
    choice(backupConfiguration,true,backupBackend,v=>{backupBackend=v;updateBackupVisibility();});
    const backupConnection=backupConfiguration.createDiv();
    const updateBackupConnection=setupConnection(backupConnection,true);
    heading(backupConfiguration,tr("2. Backup schedule","2. 备份计划"));
    let backupTiming=this.draft.autoBackup?"scheduled":"manual";
    new Setting(backupConfiguration).setName(tr("When to back up","备份时机"))
      .addDropdown(d=>d.addOption("manual",tr("Manual","手动")).addOption("scheduled",tr("Scheduled","定时"))
        .setValue(backupTiming).onChange(v=>{backupTiming=v;updateBackupVisibility();change();}));
    const backupInterval=backupConfiguration.createDiv();
    number(backupInterval,tr("Backup interval (minutes)","备份间隔（分钟）"),"backupMinutes",1,1440);
    number(backupInterval,tr("Scheduled backups to keep","保留定时备份数量"),"backupKeep",0,10000,tr("0 keeps all scheduled snapshots. Manual and safety snapshots are retained.","设为 0 时保留全部定时快照。手动快照和保护快照不受定时保留策略限制。"));
    const upload=backupInterval.createDiv();
    toggle(upload,tr("Upload scheduled backups","上传定时备份"),"archiveScheduled",tr("Local snapshots are retained until the upload succeeds.","上传成功前保留本地快照。"));
    heading(backupConfiguration,tr("3. Backup scope","3. 备份范围"));
    const backupAdvanced=backupConfiguration.createDiv();
    toggle(backupAdvanced,tr("Include vault settings","备份仓库配置"),"backupConfig",tr("Appearance, hotkeys, core plugins, themes and snippets.","外观、快捷键、核心插件、主题及 CSS 片段。"));
    toggle(backupAdvanced,tr("Include community plugins","备份社区插件"),"backupPlugins",tr("Includes plugin files and data.json, which may contain secrets. Local backups are not encrypted.","备份社区插件清单、标准发布文件及 data.json 配置。配置可能含敏感信息；本地快照未加密。"));
    updateBackupVisibility=()=>{
      updateBackupConnection(backupBackend);backupInterval.hidden=backupTiming!=="scheduled";
      upload.hidden=backupBackend==="off";
    };
    updateBackupVisibility();
    heading(syncConfiguration,tr("4. Real-time collaboration","4. 实时协作"));
    let collabMode=this.draft.collaborationMode;
    let collabSelect!:HTMLSelectElement;
    new Setting(syncConfiguration).setName(tr("Collaboration service","协作服务"))
      .setDesc(tr("Automatically join a room when an eligible rich-text note is opened. Close the note to leave the room.","打开受支持的富文本笔记时自动加入协作；关闭笔记时自动退出协作。"))
      .addDropdown(d=>{collabSelect=d.selectEl;d.onChange(v=>{collabMode=v as typeof collabMode;updateCollab();change();});});
    const collabOptions=syncConfiguration.createDiv();
    const collabConnection=collabOptions.createDiv();
    guide(collabConnection,tr("Use the updated self-hosted server at /vault/<name>/. All participants need the same room passphrase.","使用新版自托管服务的 /vault/仓库名/ 地址；参与者需使用相同的加密口令。"));
    text(collabConnection,tr("Service URL","服务地址"),this.draft.collaborationUrl,v=>this.draft.collaborationUrl=v,"https://host/vault/shared/");
    text(collabConnection,tr("Username","用户名"),this.draft.collaborationUsername,v=>this.draft.collaborationUsername=v);
    text(collabConnection,tr("Password","密码"),"",v=>collabPassword=v,"",true,tr("Leave blank to keep saved credentials.","留空保留已保存的凭证。"));
    text(collabConnection,tr("Encryption passphrase","加密口令"),"",v=>collabPhrase=v,"",true);
    text(collabOptions,tr("Display name","协作显示名称"),this.draft.collaborationName,v=>this.draft.collaborationName=v,"",false,tr("Defaults to your service username.","未指定时使用服务账号名称。"));
    toggle(collabOptions,tr("Show collaboration status","显示协作状态"),"showCollaborationStatus",tr("Show connection state and online members in the desktop status bar or mobile header, even when you are alone. Does not affect collaboration.","在桌面状态栏或移动端顶部栏显示连接状态和在线人数，即使只有自己在线；不影响协作功能。"));
    guide(collabOptions,tr("New notes are published by file sync so other devices can discover them. During collaboration, edits use the real-time channel. Interrupted edits can be recovered by reopening the note or backed up before resuming file sync.","新笔记通过文件同步发布，其他设备可以找到并加入。协作期间正文通过实时通道传输；协作中断后可重新打开笔记恢复，或备份后恢复普通同步。"));
    updateCollab=()=>{
      const canReuse=syncBackend!=="off"&&backendCapabilities(syncBackend).realtime;
      if(collabMode==="sync"&&!canReuse)collabMode="off";
      const values=canReuse?["off","sync","server"]:["off","server"];
      if([...collabSelect.options].map(o=>o.value).join(",")!==values.join(",")){
        collabSelect.replaceChildren();for(const value of values){const o=collabSelect.ownerDocument.createElement("option");o.value=value;o.textContent=value==="off"?tr("Disabled","关闭"):value==="sync"?tr("Use synchronization service","复用同步服务"):tr("Separate real-time service","独立实时协作服务");collabSelect.append(o);}
      }
      collabSelect.value=collabMode;collabOptions.hidden=collabMode==="off";collabConnection.hidden=collabMode!=="server";
    };updateCollab();
    const advanced=details(configuration,tr("Connection and capacity limits","连接与容量限制"));
    toggle(advanced,tr("Allow insecure HTTP","允许非加密 HTTP"),"allowHttp",tr("Only for trusted LAN or loopback. HTTP authentication and traffic metadata are not TLS protected.","仅适用于可信局域网或回环地址。HTTP 认证信息及流量元数据不受 TLS 保护。"));
    number(advanced,tr("Maximum single file (MiB)","单文件大小上限（MiB）"),"maxFileMiB",1,MAX_LIMIT_MIB,tr("Applies to synchronization and backup. Large files increase memory usage; the remote server may impose a smaller limit.","适用于同步与备份。大文件会增加内存占用，远端服务可能有更小的限制。"));
    number(showSync?detached:advanced,tr("Maximum uncompressed ZIP content (MiB)","ZIP 未压缩内容上限（MiB）"),"maxZipMiB",1,MAX_LIMIT_MIB,tr("Applies to import and export, not the total size of the snapshot repository.","适用于 ZIP 导入和导出，不限制整个快照仓库总大小。"));
    const currentConfig=():SyncConfig=>{
      const draft={...this.draft,initialSyncMode:showSync?initialMode:this.draft.initialSyncMode,
        syncBackend:syncBackend==="off"?this.draft.syncBackend:syncBackend as RemoteBackend,
        backupBackend:backupBackend==="off"?this.draft.backupBackend:backupBackend as RemoteBackend,
        url:syncBackend==="off"?"":this.draft.url,backupUrl:backupBackend==="off"?"":this.draft.backupUrl,
        collaborationMode:collabMode,
        autoSync:syncBackend!=="off"&&schedule!=="manual",liveSync:syncBackend!=="off"&&schedule==="live",
        autoBackup:backupTiming==="scheduled",
        archiveScheduled:backupTiming==="scheduled"&&backupBackend!=="off"&&this.draft.archiveScheduled};
      for(const n of [draft.backupMinutes,draft.syncMinutes])if(!Number.isInteger(n)||n<1||n>1440)throw Error(tr("Intervals must be 1–1440 minutes.","间隔必须为 1–1440 分钟。"));
      if(!Number.isInteger(draft.backupKeep)||draft.backupKeep<0||draft.backupKeep>10000)throw Error(tr("Retention must be 0–10000.","备份保留数量必须为 0–10000。"));
      if(!Number.isInteger(draft.pollSeconds)||draft.pollSeconds<2||draft.pollSeconds>60)throw Error(tr("Remote checks must be 2–60 seconds apart.","远端检查间隔必须为 2–60 秒。"));
      if(!Number.isInteger(draft.remoteHistoryKeep)||draft.remoteHistoryKeep<0||draft.remoteHistoryKeep>100)throw Error(tr("Remote retention must be 0–100.","远端版本保留数量必须为 0–100。"));
      if(!validLimitMiB(draft.maxFileMiB)||!validLimitMiB(draft.maxZipMiB))throw Error(tr("Capacity limits must be 1–512 MiB.","容量限制必须为 1–512 MiB。"));
      const ids=idsText.split(/[,，\s]+/).filter(Boolean);
      if(ids.some(id=>!validPluginId(id))||new Set(ids).size>256)throw Error(tr("Invalid plugin ID or too many approved plugins.","插件 ID 无效或授权数量超限。"));
      draft.profilePlugins=profileIds(ids);
      if(syncBackend!=="off"&&!draft.url.trim())throw Error(tr("Enter the sync repository URL.","请输入同步仓库地址。"));
      if(backupBackend!=="off"&&!draft.backupUrl.trim())throw Error(tr("Enter the backup repository URL.","请输入备份仓库地址。"));
      for(const [backend,region] of [[syncBackend,draft.s3Region],[backupBackend,draft.backupS3Region]] as const)if(backend==="s3"&&!/^[a-z0-9-]{1,64}$/.test(region))throw Error(tr("Invalid S3 region.","S3 区域无效。"));
      if([passphrase,backupPhrase,collabPhrase].some(value=>value&&value.length<12))throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少 12 字符。"));
      const c=readSyncConfig(draft);
      if(c.url)c.url=c.syncBackend==="onedrive"||c.syncBackend==="gdrive"?cloudFolder(c.syncBackend,c.url):normalizeRemoteUrl(c.url,c.allowHttp);
      if(c.backupUrl){c.backupUrl=archiveUrl(c);if(c.backupBackend==="onedrive"||c.backupBackend==="gdrive")c.backupUrl=cloudFolder(c.backupBackend,c.backupUrl);}
      if(c.collaborationMode==="server"){realtimeUrl(c.collaborationUrl,c.allowHttp);c.collaborationUrl=normalizeRemoteUrl(c.collaborationUrl,c.allowHttp);}
      if(c.collaborationMode==="sync"){if(!backendCapabilities(c.syncBackend).realtime)throw Error(tr("Cloud storage requires a separate real-time service.","云端存储需要独立实时协作服务。"));realtimeUrl(c.url,c.allowHttp);}
      return c;
    };
    heading(configuration,showSync?tr("5. Activate synchronization","5. 启用同步"):tr("4. Activate backup","4. 启用备份"));
    const testRow=new Setting(configuration).setName(tr("Validate and save","验证并保存"))
      .setDesc(showSync?tr("Changes take effect after saving. New connections are checked for authentication, encryption and atomic conditional writes. Create/join starts the first synchronization immediately, even in manual mode. Explicit merge follows the selected schedule.","保存后设置生效。新连接须通过认证、加密和原子条件写入验证。创建或接入仓库时，即使选择手动模式也会立即进行首次同步；合并模式遵循所选同步时机。"):tr("Changes take effect after saving. Off-device destinations are verified before activation; local backup remains independent of synchronization.","保存后设置生效。启用异地备份前须验证目标连接；本地备份独立于同步功能。"));
    this.button(testRow,tr("Save","保存"),()=>void this.run(async()=>{
      const c=currentConfig(),old=this.controller.settings;
      this.saving=true;configuration.inert=true;this.updateStatus();
      try{
      if(c.url&&(c.initialSyncMode!==old.initialSyncMode||c.url!==old.url||c.username!==old.username||c.syncBackend!==old.syncBackend||c.s3Region!==old.s3Region||c.s3AddressStyle!==old.s3AddressStyle||c.p2pTopology!==old.p2pTopology||c.p2pRole!==old.p2pRole||c.p2pStun!==old.p2pStun||c.p2pRelayOnly!==old.p2pRelayOnly||c.allowHttp!==old.allowHttp||password||passphrase||c.autoSync&&!old.autoSync||c.remoteHistoryKeep!==old.remoteHistoryKeep))
        {const result=await this.controller.testConfiguration(c,"sync",password,passphrase);if(result.rotated)password=result.password;}
      if(c.backupUrl&&(c.backupUrl!==old.backupUrl||c.backupUsername!==old.backupUsername||c.backupBackend!==old.backupBackend||c.backupS3Region!==old.backupS3Region||c.backupS3AddressStyle!==old.backupS3AddressStyle||c.backupP2pTopology!==old.backupP2pTopology||c.backupP2pRole!==old.backupP2pRole||c.backupP2pStun!==old.backupP2pStun||c.backupP2pRelayOnly!==old.backupP2pRelayOnly||c.allowHttp!==old.allowHttp||backupPassword||backupPhrase||c.archiveScheduled&&!old.archiveScheduled))
        {const result=await this.controller.testConfiguration(c,"backup",backupPassword,backupPhrase);if(result.rotated)backupPassword=result.password;}
      if(c.collaborationMode!=="off"&&(c.collaborationMode!==old.collaborationMode||c.collaborationUrl!==old.collaborationUrl||c.collaborationUsername!==old.collaborationUsername||c.url!==old.url||c.username!==old.username||c.allowHttp!==old.allowHttp||collabPassword||collabPhrase||password||passphrase))
        await this.controller.testCollaboration(c,collabPassword,collabPhrase,password,passphrase);
      await this.save({...this.read(),sync:c});
      if(c.url&&(password||passphrase)){
        if(!await this.controller.setCredentials(password,passphrase))new Notice(tr("Credentials remain in this session only on this Obsidian version.","当前 Obsidian 版本不支持密钥存储，凭证仅保留于本次会话。"));
      }
      if(c.backupUrl&&(backupPassword||backupPhrase)){
        if(!await this.controller.setCredentials(backupPassword,backupPhrase,"backup"))new Notice(tr("Backup credentials are available in this session only.","备份凭证仅在本次会话有效。"));
      }
      if(c.collaborationMode==="server"&&(collabPassword||collabPhrase))await this.controller.setCredentials(collabPassword,collabPhrase,"collaboration");
      password="";passphrase="";backupPassword="";backupPhrase="";collabPassword="";collabPhrase="";
      root.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(input=>input.value="");
      this.draft=this.controller.settings;connectionInputs[0]!.value=this.draft.url;connectionInputs[1]!.value=this.draft.backupUrl;this.unsaved=false;
      updateActionVisibility();this.renderBackups();this.updateStatus();
      new Notice(tr("Settings saved","设置已保存"));
      if(showSync&&c.url&&c.initialSyncMode!=="merge"&&this.controller.initialSyncPending){
        const report=await this.controller.sync(undefined,true);
        if(report.joining||report.deferred.length||report.conflicts.length||report.errors.length){
          new Notice(tr("Initial synchronization is incomplete. Review the pending items and retry; collaboration will wait for completion.","首次同步尚未完成，请处理待办后重试；完成前不会加入实时协作。"),8000);
        }else new Notice(tr("Repository connected and initial synchronization complete.","仓库接入成功，首次同步已完成。"),6000);
      }
      }finally{this.saving=false;configuration.inert=false;this.updateStatus();}
    }),true,true);
    const testSync=new Setting(syncConfiguration).setName(tr("Sync connection","同步连接"));
    this.button(testSync,tr("Test connection","测试连接"),()=>void this.run(()=>this.controller.testConfiguration(currentConfig(),"sync",password,passphrase),result=>{if(result.rotated){password=result.password;change();}new Notice(tr("Connection and conditional writes verified.","连接及条件写入验证通过。")+"\n"+(result.existing?tr("Existing remote repository: ","已有远端仓库：")+result.files+tr(" files, "," 个文件，")+fmt(result.bytes):tr("Remote repository not initialized.","远端仓库尚未创建。")),8000);}),false,true);
    const testBackup=new Setting(backupConfiguration).setName(tr("Backup connection","备份连接"));
    this.button(testBackup,tr("Test backup connection","测试备份连接"),()=>void this.run(()=>this.controller.testConfiguration(currentConfig(),"backup",backupPassword,backupPhrase),result=>{if(result.rotated){backupPassword=result.password;change();}new Notice(tr("Backup connection verified.","备份连接验证通过。"));}),false,true);
    const testCollab=new Setting(syncConfiguration).setName(tr("Real-time service","实时协作服务"));
    this.button(testCollab,tr("Test collaboration connection","测试协作连接"),()=>void this.run(()=>this.controller.testCollaboration(currentConfig(),collabPassword,collabPhrase,password,passphrase),()=>{new Notice(tr("Real-time service verified.","实时协作连接验证通过。"));}),false,true);
    const originalUpdateCollab=updateCollab;updateCollab=()=>{originalUpdateCollab();testCollab.settingEl.hidden=collabMode==="off";};updateCollab();
    heading(root,tr("Operations","操作"));
    const job=new Setting(backupOperations).setName(tr("Local backup","本地备份"));
    this.button(job,tr("Backup now","立即备份"),()=>void this.run(()=>this.controller.backup(),()=>this.refreshBackups()));
    this.button(job,tr("Full scan backup","完整扫描备份"),()=>void this.run(()=>this.controller.backup("manual",true),()=>this.refreshBackups()));
    const sync=new Setting(syncOperations).setName(tr("Synchronization","同步"));
    this.button(sync,tr("Sync now","立即同步"),()=>void this.run(()=>this.controller.sync(),()=>this.refreshBackups()),true);
    this.button(sync,tr("Full scan sync","完整扫描同步"),()=>void this.run(()=>this.controller.sync(undefined,true),()=>this.refreshBackups()));
    new Setting(root).setName(tr("Current job","当前任务")).addButton(b=>b.setButtonText(tr("Stop job","停止任务")).onClick(()=>this.controller.cancel()));
    this.reportEl=syncOperations.createDiv();
    heading(backupOperations,tr("Backup history","备份历史"));
    const controls=new Setting(backupOperations).setName(tr("Manage local backups","管理本地备份"));
    this.button(controls,tr("Refresh","刷新"),()=>void this.refreshBackups());
    const importer=backupOperations.createEl("input",{attr:{type:"file",accept:".zip,application/zip"}});importer.hidden=true;
    importer.onchange=()=>{const file=importer.files?.[0];importer.value="";if(file)void this.run(async()=>{if(file.size>zipInputLimit(this.controller.settings.maxZipMiB))throw Error("Backup ZIP exceeds import limit");return this.controller.importData(await file.arrayBuffer());},()=>this.refreshBackups());};
    this.button(controls,tr("Import ZIP","导入 ZIP"),()=>importer.click());
    let keep=10;
    const prune=new Setting(backupOperations).setName(tr("Keep latest N","仅保留最近 N 份")).setDesc(tr("Manual cleanup also removes old manual and safety snapshots.","手动清理适用于全部本地快照，包括手动快照和保护快照。"));
    prune.addText(t=>{t.inputEl.type="number";t.inputEl.min="1";t.setValue("10").onChange(v=>{keep=Number(v);});});
    this.button(prune,tr("Prune","清理"),()=>confirm(this.app,tr("Prune backup history","清理备份历史"),tr("Old snapshots and unreferenced local objects will be removed after verifying retained snapshots. Remote versions are not deleted.","验证保留的备份后，删除旧快照及本地无引用对象。不会删除远端版本。"),async()=>{await this.controller.prune(keep);await this.refreshBackups();}));
    this.backupEl=backupOperations.createDiv();
    this.backupDetailEl=backupOperations.createDiv({cls:"compressed-sync-inline-detail"});
    this.deliveryEl=backupOperations.createDiv({cls:"compressed-sync-inline-detail"});
    const archiveHistory=backupOperations.createDiv();
    heading(archiveHistory,tr("Off-device backup history","异地备份历史"));
    this.button(new Setting(archiveHistory),tr("Browse encrypted backups","查看加密备份"),()=>void this.run(()=>this.controller.archiveList(),rows=>this.renderArchive(rows)));
    this.archiveEl=archiveHistory.createDiv();
    const remoteHistory=syncOperations.createDiv();
    heading(remoteHistory,tr("Remote version history","远端版本历史"));
    this.button(new Setting(remoteHistory),tr("Browse versions","查看远端版本"),()=>void this.run(()=>this.controller.remoteHistory(),versions=>{
      this.remoteEl.empty();
      if(!versions.length)this.remoteEl.createEl("p",{text:tr("No remote versions.","尚无远端版本。")});
      this.appendHistory(versions);
    }));
    const gcRow=new Setting(remoteHistory).setName(tr("Remote history maintenance","远端历史清理"));
    this.button(gcRow,tr("Clean now","立即清理"),()=>confirm(this.app,tr("Clean remote history","清理远端历史"),
      tr("Only the configured number of recent versions is retained. Expired remote versions cannot be restored after collection.","仅保留设置中的最近版本数量。清理后的远端历史无法恢复。"),
      async()=>{const result=await this.controller.garbageCollect();new Notice(tr("Removed objects: ","已清理对象：")+result.deleted+" · "+fmt(result.bytes));this.remoteEl.empty();}));
    const recover=new Setting(remoteHistory).setName(tr("Recover interrupted cloud cleanup","恢复中断的云端清理"));
    this.button(recover,tr("Recover pointer","恢复指针"),()=>confirm(this.app,tr("Recover cloud pointer","恢复云端指针"),tr("Only proceed after every other device has stopped cleanup. This releases the interrupted maintenance lock.","确认其他设备均已停止清理后再继续。此操作将解除中断的维护锁。"),()=>this.controller.recoverCloudHistory()));
    this.remoteEl=remoteHistory.createDiv();
    const updateActionVisibility=()=>{
      const c=this.controller.settings;
      testSync.settingEl.hidden=syncBackend==="off";testBackup.settingEl.hidden=backupBackend==="off";
      recover.settingEl.hidden=!c.url||!["onedrive","gdrive","s3","webdav"].includes(c.syncBackend)&&!(c.syncBackend==="p2p"&&c.p2pTopology==="replicated"&&c.p2pRole==="host");sync.settingEl.hidden=!c.url;archiveHistory.hidden=!c.backupUrl;remoteHistory.hidden=!c.url;gcRow.settingEl.hidden=(!["selfhost","onedrive","gdrive","s3","webdav"].includes(c.syncBackend)&&!(c.syncBackend==="p2p"&&c.p2pRole==="host"))||!c.remoteHistoryKeep;
    };
    const oldSyncVisibility=updateSyncVisibility;updateSyncVisibility=()=>{oldSyncVisibility();updateActionVisibility();};
    const oldBackupVisibility=updateBackupVisibility;updateBackupVisibility=()=>{oldBackupVisibility();updateActionVisibility();};
    updateActionVisibility();
    this.unsubscribe=this.controller.subscribe(()=>{if(this.statusFrame!==undefined)return;this.statusFrame=requestAnimationFrame(()=>{this.statusFrame=undefined;this.updateStatus();});});
    this.updateStatus();
    if(!showSync&&!this.controller.busy)void this.refreshBackups();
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
    let query="";
    new Setting(host).setName(tr("Find a plugin","查找插件")).addSearch(t=>t.onChange(q=>{query=q;limit=80;draw(q);}));
    new Setting(host).addButton(b=>b.setButtonText(tr("Select all matching","全选匹配项")).onClick(()=>{for(const id of rows.filter(id=>id.includes(query.trim().toLowerCase())))if(selected.size<256)selected.add(id);draw(query);})).addButton(b=>b.setButtonText(tr("Clear selection","清空选择")).onClick(()=>{selected.clear();draw(query);}));
    host.append(list);draw("");
    new Setting(host).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>host.empty())).addButton(b=>b.setButtonText(tr("Apply","应用")).setCta().onClick(()=>{apply(profileIds([...selected]));host.empty();}));
    host.scrollIntoView({block:"nearest"});
  }
  private updateStatus(){
    if(!this.live)return;
    const c=this.controller;this.status.empty();
    const report=this.section!=="backup"?c.report:undefined;
    const failed=!!c.error||!!report?.errors.length;
    const pending=!!report?.conflicts.length||!!report?.deferred.length||this.section!=="backup"&&c.initialSyncPending;
    const disabled=this.section!=="backup"&&!c.settings.url;
    this.status.dataset.state=c.busy?"running":failed?"error":this.unsaved||pending?"pending":disabled?"disabled":"ready";
    const line=this.status.createDiv({cls:"compressed-sync-status-line"});
    line.createSpan({cls:"compressed-sync-status-dot","attr":{"aria-hidden":"true"}});
    line.createSpan({cls:"compressed-sync-status-label",text:c.busy?c.message:failed?tr("Operation failed","任务异常"):this.unsaved?tr("Unsaved changes","待保存设置"):report?.conflicts.length?tr("Conflicts require resolution","存在待解决的冲突"):report?.deferred.length?tr("Changes pending","存在待同步的变更"):disabled?tr("Not configured","尚未配置"):this.section!=="backup"&&c.initialSyncPending?tr("Initial synchronization pending","等待首次同步"):tr("Ready","就绪")});
    const metrics=this.status.createDiv({cls:"compressed-sync-status-details"});
    if(this.section!=="backup"){
      const mode=syncSchedule(c.settings);
      metrics.createDiv({text:tr("Saved sync mode: ","已生效的同步方式：")+(!c.settings.url?tr("Disabled","关闭"):mode==="live"?tr("Near real time","近实时"):mode==="scheduled"?tr("Scheduled","定时"):tr("Manual","手动"))});
      if(c.initialSyncPending)metrics.createDiv({text:tr("First synchronization has not completed. Open an empty local vault for a new device, or explicitly merge an existing vault.","首次同步尚未完成。新设备请使用空白本地仓库；已有资料时请明确选择合并。")});
      if(c.settings.url&&(mode!=="manual"||c.lastCompletedSync)){
        metrics.createDiv({text:tr("Last remote check: ","上次远端检查：")+(c.lastRemoteCheck?date(c.lastRemoteCheck):tr("Not checked yet","尚未检查"))});
        metrics.createDiv({text:tr("Last completed sync: ","上次完成同步：")+(c.lastCompletedSync?date(c.lastCompletedSync):tr("Not synchronized yet","尚未同步"))});
      }
    }else{
      metrics.createDiv({text:tr("Backup destination: ","备份目标：")+(c.settings.backupUrl?tr("Local and off-device","本地及异地"):tr("Local","本地"))});
      metrics.createDiv({text:tr("Backup schedule: ","备份计划：")+(c.settings.autoBackup?tr("Scheduled","定时"):tr("Manual","手动"))});
      metrics.createDiv({text:tr("Last backup: ","最近备份：")+(c.engine.lastBackup?date(c.engine.lastBackup):tr("No backup yet","尚无备份"))});
    }
    if(this.unsaved)metrics.createDiv({text:tr("Save the configuration to apply changes.","保存配置后变更方可生效。")});
    if(c.busy&&c.total>0){const p=this.status.createEl("progress");p.max=c.total;p.value=c.done;this.status.createEl("small",{text:c.done+" / "+c.total});}
    if(c.error)this.status.createEl("div",{text:c.error,cls:"mod-warning"});
    for(const button of this.actions)if(button.isConnected)button.disabled=this.saving||c.busy||this.unsaved&&!this.configurationActions.has(button);
    if(this.section!=="backup")this.renderReport();
  }
  private renderReport(){
    const c=this.controller,r=c.report;if(!this.reportEl||this.renderedReport===r&&this.renderedBusy===c.busy&&this.renderedUnsaved===this.unsaved)return;this.renderedReport=r;this.renderedBusy=c.busy;this.renderedUnsaved=this.unsaved;this.reportEl.empty();if(!r){if(this.section==="issues")this.reportEl.createEl("p",{text:tr("Run synchronization to detect pending changes and conflicts.","请先执行同步，检测待处理变更与冲突。")});return;}
    this.reportEl.createEl("p",{text:tr("Pushed / received / conflicts / deferred / errors: ","上传 / 接收 / 冲突 / 待处理 / 错误：")+[r.pushed,r.pulled,r.conflicts.length,r.deferred.length,r.errors.length].join(" / ")});
    if(r.merged)this.reportEl.createEl("p",{text:tr("Automatically merged: ","自动合并：")+r.merged});
    if(r.deferred.length){
      new Setting(this.reportEl).setName(tr("Pending changes","待处理变更")+" ("+r.deferred.length+")").setHeading();
      const explanations:Record<DeferredReason,string>={
        collaboration:tr("This note has an active or interrupted collaboration session.","此笔记存在进行中或中断的实时协作。"),
        "related-collaboration":tr("Another path of this resource is protected by collaboration.","此资源的关联路径处于协作保护状态。"),
        rename:tr("A related rename or backlink update must be completed safely first.","须先安全处理关联重命名或回链更新。"),
        index:tr("Automatically follows the related note. Resolve that note first; any remaining index conflict can then be reviewed separately.","先处理关联笔记；如仍有独立索引冲突，可继续查看并解决。"),
        profile:tr("The associated plugin configuration is pending.","关联插件配置尚未同步。"),
        "open-or-changed":tr("An open editor or a changed local version prevented a safe write. Close the affected tab, then retry.","打开的编辑器或本地版本变化阻止了安全写入。请关闭对应标签页后重试。"),
      };
      const details=new Map(r.deferredDetails?.map(d=>[d.path,d]));
      for(const path of r.deferred.slice(0,100)){
        const d=details.get(path),direction=d?.direction==="upload"?tr("Upload","上传"):d?.direction==="download"?tr("Receive","接收"):d?.direction==="conflict"?tr("Synchronize","同步"):tr("Pending","待处理");
        const row=new Setting(this.reportEl).setName(c.syncIssueTitle(path)).setDesc(direction+" · "+(d?explanations[d.reason]:explanations["open-or-changed"])+(d?.related?" · "+tr("Depends on: ","关联：")+c.syncIssueTitle(d.related):""));
        row.descEl.createDiv({cls:"compressed-sync-issue-path",text:path});
        // An index dependency is an effect of the underlying issue, not an
        // independent conflict. Offer the same safe recovery on its card.
        const dependency=d?.reason==="index"&&d.related?details.get(d.related):undefined;
        const protection=d?.reason==="index"?dependency:d;
        const protectedKey=protection?.reason==="collaboration"?protection.path:protection?.reason==="related-collaboration"?protection.related:undefined;
        const closePaths=[path,d?.related].filter((x):x is string=>!!x&&x.startsWith("vault/")&&x!==INDEX_KEY).map(x=>x.slice(6)).filter(x=>c.hasOpenSyncNote(x));
        if(!protectedKey&&closePaths.length&&(d?.reason==="rename"||d?.reason==="open-or-changed")){
          row.addButton(b=>b.setButtonText(tr("Close tabs and retry","关闭标签并重试")).setDisabled(c.busy||this.unsaved).onClick(()=>confirm(this.app,tr("Close affected tabs","关闭相关标签页"),tr("Save the current edits, close the affected Markdown tabs and retry synchronization.","保存当前编辑内容，关闭相关 Markdown 标签页后重新同步。"),async()=>{for(const file of new Set(closePaths))await c.closeSyncNote(file);await c.sync();})));
        }
        if(protectedKey?.startsWith("vault/")){
          const owner=protectedKey.slice(6),state=c.protectedNoteState(owner);
          if(state.active){
            row.descEl.createDiv({text:tr("Edits are being sent through real-time collaboration. Normal file updates resume after the room is safely closed.","正文通过实时协作传输；安全退出房间后，自动恢复普通文件同步。")});
            row.addButton(b=>b.setButtonText(tr("Finish collaboration and sync","结束协作并同步")).setDisabled(c.busy||this.unsaved).onClick(()=>confirm(this.app,tr("End collaboration","结束协作"),tr("Wait for the room to confirm local edits, then leave it and retry normal file sync.","先确认协作修改已提交，再退出房间并重试普通同步。"),async()=>{await c.toggleCollaboration(owner);if(protection?.structural)await c.closeSyncNote(owner);await c.sync();})));
          }else if(state.protected){
            row.descEl.createDiv({text:tr("An earlier collaboration did not finish cleanly. Reopen the note to continue collaboration, or back up the local copy and resume normal synchronization here.","上次协作未正常结束。可重新打开笔记继续协作，也可以在此备份本地版本并恢复普通同步。")});
            if(state.exists&&c.settings.collaborationMode!=="off")row.addButton(b=>b.setButtonText(tr("Continue collaboration","继续协作")).setDisabled(c.busy||this.unsaved).onClick(()=>void this.run(()=>c.resumeProtectedCollaboration(owner),()=>{(this.app as App&{setting?:{close():void}}).setting?.close();})));
            row.addButton(b=>b.setButtonText(state.exists?tr("Back up and sync","备份并同步"):tr("Recover missing file","恢复缺失文件")).setDisabled(c.busy||this.unsaved).onClick(()=>confirm(this.app,tr("Resume normal file synchronization","恢复普通文件同步"),state.exists?tr("Create a local safety snapshot and retain the room cache before resuming normal sync.","创建本地保护快照并保留协作缓存，再恢复普通文件同步。"):tr("Recover the verified remote file without publishing a deletion. Retain the collaboration cache and create a safety snapshot.","接收经过校验的远端文件，不向远端提交删除；保留协作缓存并创建保护快照。"),async()=>{await c.releaseProtectedNote(owner);await c.sync();})));
          }
        }
        if(!row.settingEl.querySelector("button"))row.addButton(b=>b.setButtonText(tr("Retry sync","重试同步")).setDisabled(c.busy||this.unsaved).onClick(()=>void this.run(()=>c.sync())));
      }
      if(r.deferred.length>100)this.reportEl.createEl("p",{text:tr("Showing the first 100 pending changes; retry to refresh the list.","仅显示前 100 项待处理变更；重试后刷新列表。")});
    }
    for(const e of r.errors.slice(0,30))this.reportEl.createEl("p",{text:e});
    if(r.conflicts.length)new Setting(this.reportEl).setName(tr("Conflicts","冲突")+" ("+r.conflicts.length+")").setHeading();
    if(!r.deferred.length&&!r.conflicts.length&&!r.errors.length)this.reportEl.createEl("p",{text:tr("No unresolved synchronization issues.","没有待处理的同步问题。")});
    const grouped=new Map<string,typeof r.conflicts>();
    for(const conflict of r.conflicts)if(conflict.group){
      const group=grouped.get(conflict.group)??[];group.push(conflict);grouped.set(conflict.group,group);
    }
    const groupHeads=new Set<string>();
    for(const conflict of r.conflicts.slice(0,100)){
      const group=conflict.group?grouped.get(conflict.group)??[conflict]:[conflict];
      const primary=!conflict.group||!groupHeads.has(conflict.group);
      if(conflict.group)groupHeads.add(conflict.group);
      const localLabel=conflict.local?(conflict.invalid?.includes("local")?tr("invalid metadata","元数据损坏"):fmt(conflict.local.size)+" · "+conflict.local.hash.slice(0,12)):tr("deleted / absent","已删除或不存在");
      const remoteLabel=conflict.remote?(conflict.invalid?.includes("remote")?tr("invalid metadata","元数据损坏"):fmt(conflict.remote.size)+" · "+conflict.remote.hash.slice(0,12)):tr("deleted / absent","已删除或不存在");
      const row=new Setting(this.reportEl).setName(c.syncIssueTitle(conflict.path)).setDesc(tr("Local: ","本地：")+localLabel+tr(" • Remote: "," · 远端：")+remoteLabel+(conflict.reason?" · "+conflict.reason:""));
      row.descEl.createDiv({cls:"compressed-sync-issue-path",text:conflict.path});
      if(conflict.group&&primary){
        row.descEl.createDiv({text:tr("Related path conflict — choose a complete side for all ","关联路径冲突：必须整组选择版本，共 ")+group.length+tr(" paths."," 条路径。")});
        const paths=row.descEl.createEl("details");paths.createEl("summary",{text:tr("Affected paths","涉及路径")});
        for(const item of group)paths.createDiv({cls:"compressed-sync-issue-path",text:item.path});
      }
      const key=conflict.path+"|"+(conflict.local?.hash??"")+"|"+(conflict.remote?.hash??"");
      row.addButton(b=>b.setButtonText(tr("View versions","查看版本")).setDisabled(c.busy||this.unsaved).onClick(()=>void this.run(()=>c.conflictVersions(conflict),versions=>{this.previews.set(key,versions);this.renderedReport=undefined;this.renderReport();})));
      const preview=this.previews.get(key);
      if(preview){
        const container=this.reportEl.createDiv({cls:"compressed-conflict-preview"});
        for(const v of preview){
          const detail=container.createEl("details");detail.createEl("summary",{text:tr(v.side==="base"?"Common ancestor":v.side==="local"?"Local version":"Remote version",v.side==="base"?"共同历史版本":v.side==="local"?"本地版本":"远端版本")+(v.entry?" · "+fmt(v.entry.size):tr(" · Deleted"," · 已删除"))});
          if(v.unavailable)detail.createEl("p",{text:tr("Version unavailable: ","无法读取此版本：")+v.unavailable});
          else if(v.entry&&v.text!==undefined)detail.createEl("pre",{text:v.text+(v.truncated?"\n…":"")});
          else if(v.entry)detail.createEl("p",{text:tr("Binary or large file; SHA-256: ","二进制或较大文件；SHA-256：")+v.entry.hash});
        }
        container.createEl("p",{cls:"setting-item-description",text:tr("These are captured versions. Resolution rechecks both sides.","以上为检测冲突时记录的版本，应用选择前会重新校验两端状态。")});
      }
      if(!primary)continue;
      const choices=(["local","remote"] as const).filter(keep=>group.every(x=>!x.invalid?.includes(keep)&&(!requiresVersion(x.path)||!!x[keep])));
      for(const keep of choices){
        const label=conflict.group?(keep==="local"?tr("Keep local group","整组保留本地"):tr("Keep remote group","整组保留远端")):(keep==="local"?tr("Keep local","保留本地"):tr("Keep remote","保留远端"));
        const closePaths=conflict.group&&keep==="remote"?group.filter(x=>x.path.startsWith("vault/")&&x.path!==INDEX_KEY).map(x=>x.path.slice(6)).filter(path=>c.hasOpenSyncNote(path)):[];
        const extra=closePaths.length?tr(" Save and close the related Markdown tabs first."," 将先保存并关闭关联的 Markdown 标签页。"):"";
        const description=tr("Both existing versions are verified and saved as local conflict backups before applying your selection. The unselected version is not kept in the live repository.","应用选择前会校验并将双方现存版本保存为本地冲突备份。未选版本不会继续保留在正在使用的仓库中。")+extra;
        row.addButton(b=>b.setButtonText(label).setDisabled(c.busy||this.unsaved).onClick(()=>confirm(this.app,tr("Resolve conflict","解决冲突"),description,async()=>{for(const path of new Set(closePaths))await c.closeSyncNote(path);await c.resolve(conflict,keep);await this.refreshBackups();})));
      }
      if(!choices.length){
        if(!conflict.group&&requiresVersion(conflict.path)&&conflict.base){
          row.addButton(b=>b.setButtonText(tr("Restore common version","恢复共同历史版本")).setDisabled(c.busy||this.unsaved).onClick(()=>confirm(this.app,tr("Restore required metadata","恢复必要元数据"),tr("Restore the verified common version on both sides. Existing damaged versions are preserved in local backups.","将经过校验的共同历史版本恢复到两端，损坏版本保留在本地冲突备份中。"),()=>c.resolve(conflict,"base"))));
        }else row.descEl.createDiv({text:tr("No valid safe selection. Restore a valid local backup or move the obstructing path, then run synchronization again. No file is changed automatically.","没有可安全选择的有效版本。请恢复有效备份或移动阻塞路径，然后重新同步；不会自动改动文件。")});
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
  private async refreshBackups(){if(this.section!=="backup")return;await this.run(()=>this.controller.list(),rows=>{this.rows=rows;this.renderBackups();});}
  private renderBackups(){
    this.backupEl.empty();if(!this.rows.length)this.backupEl.createEl("p",{text:tr("No backups yet.","尚无备份。")});
    for(const s of this.rows.slice(0,this.backupLimit)){
      const reason:Record<string,string>={manual:tr("Manual","手动"),scheduled:tr("Scheduled","定时"),"before-sync":tr("Before sync","同步前"),"conflict-local":tr("Conflict — local version","冲突保护 · 本地版本"),"conflict-remote":tr("Conflict — remote version","冲突保护 · 远端版本"),"before-restore":tr("Before restore","恢复前"),"remote-history":tr("Remote version","远端版本"),"remote-backup":tr("Off-device backup","异地备份"),imported:tr("Imported","导入")};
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
        const row=new Setting(host).setName(tr("Backup ZIP ready","备份 ZIP 已生成"));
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
