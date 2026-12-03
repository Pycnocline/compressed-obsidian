import {App,FileSystemAdapter,Platform,TFile,Notice,Setting} from "obsidian";
import {InlinePanel} from "./inline-panel";
import {deliveryFile,prepareDelivery,type Delivery} from "./file-delivery";
import {tr} from "./settings";

type NativeApp=App&{openWithDefaultApp?:(path:string,force?:boolean)=>Promise<void>|void};
type NativeAdapter={open?:(path:string)=>Promise<void>};
export const externalOpenLabel=()=>tr("Open in external app","使用外部应用打开");

/** Open the actual vault file through the host, not an HTTP URL, an
 * extracted copy or an Electron shell command supplied by a document. */
export async function openExternalFile(app:App,file:TFile,surface:"workspace"|"editor"="workspace"){
  if(app.vault.getAbstractFileByPath(file.path)!==file)throw Error(tr("The file no longer exists.","文件已不存在。"));
  const adapter=app.vault.adapter;
  const native=app as NativeApp;
  if(Platform.isDesktopApp&&adapter instanceof FileSystemAdapter&&typeof native.openWithDefaultApp==="function"){
    await native.openWithDefaultApp(file.path,true);
    return;
  }
  // The mobile adapter exposes the same native file-opening operation
  // used by Obsidian itself. Unlike the App wrapper it propagates failure.
  const mobile=adapter as NativeAdapter;
  if(Platform.isMobileApp&&typeof mobile.open==="function"){
    await mobile.open(file.path);
    return;
  }
  // Other hosts can only deliver a copy. Make that distinction explicit,
  // and obtain the user's share gesture after preparing the file.
  new ExternalCopyPanel(app,file,surface).open();
}
class ExternalCopyPanel extends InlinePanel{
  private delivery?:Delivery;
  private panelClosed=false;
  private sharing=false;
  constructor(app:App,private file:TFile,surface:"workspace"|"editor"){super(app,surface);}
  onOpen(){
    this.panelClosed=false;this.setTitle(externalOpenLabel());
    this.contentEl.createEl("p",{text:tr("This host cannot open the original vault file directly. Share or download a copy; changes made to that copy will not be saved back automatically.","当前宿主无法直接打开仓库原文件。可共享或下载副本；外部应用对副本的修改不会自动写回。")});
    const status=this.contentEl.createDiv({text:tr("Preparing file…","正在准备文件…")});
    void this.prepare(status);
  }
  private async prepare(status:HTMLElement){
    try{
      const bytes=await this.app.vault.readBinary(this.file);
      // Keep the filename extension when sharing very long file names.
      const file=deliveryFile(this.file.name,bytes),delivery=await prepareDelivery([file],this.contentEl.ownerDocument);
      if(this.panelClosed){await delivery.dispose();return;}
      this.delivery=delivery;status.textContent=this.file.name;
      new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Choose an app","选择应用")).setCta().setDisabled(!delivery.shareable).onClick(async()=>{
        if(this.sharing)return;this.sharing=true;
        try{await delivery.share();}catch(error){new Notice(String(error));}finally{this.sharing=false;if(this.panelClosed)await delivery.dispose();}
      })).addButton(b=>b.setButtonText(tr("Download copy","下载副本")).onClick(()=>delivery.download()));
    }catch(error){if(!this.panelClosed)status.textContent=String(error);}
  }
  onClose(){this.panelClosed=true;if(!this.sharing)void this.delivery?.dispose();this.contentEl.empty();}
}
