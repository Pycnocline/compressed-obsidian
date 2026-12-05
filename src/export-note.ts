import { InlinePanel } from "./inline-panel";
import { workspaceStore, ROOT_SCOPE } from "./workspace-store";
import { MarkdownView, Notice, Setting, Platform, type App, type TFile } from "obsidian";
import { exportSource, safeExportName } from "./export-assets";
import { portableText, renderExport, standaloneHtml } from "./export-render";
import { tr } from "./settings";
import { deliveryFile, prepareDelivery, type Delivery } from "./file-delivery";
import JSZip from "jszip";

export const formats = {
  pdf: "PDF (.pdf)", docx: "Word (.docx)", html: "HTML (.html)",
  md: "Markdown (.md)", txt: "Plain text (.txt)", rtf: "Rich Text (.rtf)",
  epub: "EPUB (.epub)", zip: "Archive (.zip)",
};
export type ExportFormat = keyof typeof formats;
export async function buildNoteExport(app: App, document: Document, file: TFile, markdown: string, format: ExportFormat) {
  const source = await exportSource(app, file, markdown);
  if (format === "md") return { content: source.markdown, assets: source.assets, missing: source.missing };
  const title = workspaceStore(app)?.titleFor(file) || file.basename;
  const article = await renderExport(app, document, file.path, title, source);
  const language = tr("en", "zh-CN");
  let content: ArrayBuffer | string;
  switch (format) {
    case "html": content = await standaloneHtml(article, title, language, source.assets); break;
    case "txt": content = portableText(article); break;
    case "docx": content = await (await import("./export-word")).wordNote(title, article, source.assets); break;
    case "pdf": content = await (await import("./export-pdf")).pdfNote(title, article, source.assets); break;
    case "rtf": content = await (await import("./export-portable")).rtfNote(article, source.assets); break;
    case "epub": content = await (await import("./export-portable")).epubNote(title, language, article, source.assets); break;
    case "zip": content = await (await import("./export-portable")).zipNote(title, safeExportName(title), language, source.markdown, article, source.assets); break;
  }
  const assets=format==="zip"||format==="epub"||format==="html"?[]:source.assets.filter(a=>!a.image);
  return { content, assets, missing: source.missing };
}
type Prepared = {file:File;sourceIds:string[]};
export async function prepareResourceExports(app:App,document:Document,files:TFile[],format:ExportFormat,includeAttachments:boolean,read:(file:TFile)=>Promise<string>,progress:(done:number,total:number)=>void,cancelled:()=>boolean){
  const store=workspaceStore(app),prepared:Prepared[]=[],missing:string[]=[];
  const unique=[...new Map(files.map(f=>[f.path,f])).values()];
  for(const [index,file] of unique.entries()){
    if(cancelled())throw Error(tr("Export cancelled","已取消导出"));
    progress(index,unique.length);
    const title=store?.titleFor(file)||file.basename;
    const sourceIds=store?[store.resourceFor(file).id]:[];
    if(file.extension!=="md"){
      const name=title.endsWith("."+file.extension)||!file.extension?title:title+"."+file.extension;
      prepared.push({file:deliveryFile(name,await app.vault.readBinary(file)),sourceIds});continue;
    }
    const result=await buildNoteExport(app,document,file,await read(file),format);
    missing.push(...result.missing);
    const basename=safeExportName(title),name=basename+"."+format;
    if(result.assets.length&&(format==="md"||includeAttachments)){
      const zip=new JSZip();zip.file(name,result.content);
      for(const asset of result.assets)zip.file(asset.path,asset.bytes);
      prepared.push({file:deliveryFile(basename+".zip",await zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"})),sourceIds});
    }else prepared.push({file:deliveryFile(name,result.content),sourceIds});
  }
  progress(unique.length,unique.length);
  return {prepared,missing};
}
async function bundle(files:Prepared[],name:string):Promise<Prepared>{
  const zip=new JSZip(),used=new Set<string>();
  for(const item of files){
    const original=item.file.name;let file=original,i=2;
    while(used.has(file)){const n=original.lastIndexOf(".");file=(n>0?original.slice(0,n):original)+" ("+i+++ ")"+(n>0?original.slice(n):"");}
    used.add(file);zip.file(file,await item.file.arrayBuffer());
  }
  return {file:deliveryFile(safeExportName(name)+".zip",await zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"})),sourceIds:[...new Set(files.flatMap(f=>f.sourceIds))]};
}
/** One in-pane export flow, shared by the editor, the resource menu, and
 * multi-selection. Preparing is side-effect-free with respect to the vault. */
export class ExportPanel extends InlinePanel {
  private format:ExportFormat="pdf";
  private includeAttachments=false;
  private asZip=false;
  private generation=0;
  private delivery?:Delivery;
  private prepared:Prepared[]=[];
  private busy=false;
  constructor(app:App,private files:TFile[],private read:(file:TFile)=>Promise<string>,private scope=ROOT_SCOPE,private name?:string){super(app,"editor");}
  onOpen(){
    this.modalEl.classList.add("cw-export-panel");
    this.setTitle(this.files.length===1?tr("Export resource","导出资源"):tr("Export resources","批量导出"));
    this.renderOptions();
  }
  private renderOptions(){
    this.contentEl.empty();const store=workspaceStore(this.app);
    const names=this.files.map(file=>store?.titleFor(file)||file.name);
    this.contentEl.createDiv({cls:"cw-export-name",text:names.length===1?names[0]!:names.length+" "+tr("resources","项资源")});
    if(names.length>1)this.contentEl.createEl("p",{cls:"setting-item-description",text:names.slice(0,5).join(" · ")+(names.length>5?" …":"")});
    if(this.files.some(f=>f.extension==="md")){
      new Setting(this.contentEl).setName(tr("File format","文件格式")).addDropdown(d=>{for(const [value,label] of Object.entries(formats))d.addOption(value,value==="txt"?tr(label,"纯文本 (.txt)"):label);d.setValue(this.format).onChange(value=>this.format=value as ExportFormat);});
      new Setting(this.contentEl).setName(tr("Include original attachments","包含原始附件")).setDesc(tr("Markdown with local attachments is always packaged as ZIP; HTML and EPUB embed their resources. Other formats can include separate originals in a ZIP.","Markdown 有库内附件时自动打包；HTML、EPUB 内嵌资源。其他格式可将原始附件打包共享。")).addToggle(t=>t.setValue(this.includeAttachments).onChange(v=>this.includeAttachments=v));
    }
    if(this.files.length>1)new Setting(this.contentEl).setName(tr("One ZIP archive","合并为一个 ZIP")).addToggle(t=>t.setValue(this.asZip).onChange(v=>this.asZip=v));
    this.contentEl.createEl("p",{cls:"cw-export-description",text:tr("Prepare locally, then share or download. No export folder is created.","在本机生成文件，再共享或下载，不会在库中创建导出目录。")});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Prepare export","生成导出文件")).setCta().onClick(()=>void this.prepare()));
  }
  private async prepare(){
    if(this.busy)return;
    const generation=++this.generation;this.busy=true;this.contentEl.empty();
    const status=this.contentEl.createEl("p",{cls:"cw-export-progress",attr:{role:"status","aria-live":"polite"},text:tr("Preparing files…","正在生成文件…")});
    const bar=this.contentEl.createEl("progress",{attr:{max:String(this.files.length),value:"0","aria-label":tr("Export progress","导出进度")}});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>{this.generation++;this.busy=false;this.renderOptions();}));
    try{
      const {prepared,missing}=await prepareResourceExports(this.app,this.contentEl.ownerDocument,this.files,this.format,this.includeAttachments,this.read,(done,total)=>{bar.value=done;status.textContent=tr("Preparing files","正在生成文件")+" "+done+"/"+total;},()=>generation!==this.generation);
      if(generation!==this.generation)return;
      const result=this.asZip&&prepared.length>1?[await bundle(prepared,this.name||tr("Resources","资源"))]:prepared;
      if(generation!==this.generation)return;
      const delivery=await prepareDelivery(result.map(x=>x.file),this.contentEl.ownerDocument);
      if(generation!==this.generation){await delivery.dispose();return;}
      this.prepared=result;this.delivery=delivery;this.renderReady(missing);
    }catch(error){
      if(generation===this.generation){new Notice(tr("Could not prepare export: ","生成导出失败：")+(error as Error).message);this.renderOptions();}
    }finally{if(generation===this.generation)this.busy=false;}
  }
  private renderReady(missing:string[]){
    this.contentEl.empty();
    const files=this.contentEl.createDiv({cls:"cw-export-files"});
    for(const {file} of this.prepared){const row=files.createDiv({cls:"cw-export-file"});row.createSpan({text:file.name});row.createSpan({cls:"cw-secondary",text:(file.size/1024).toFixed(1)+" KB"});}
    if(missing.length)this.contentEl.createEl("p",{cls:"cw-warning",text:tr("Unresolved references: ","未解析引用：")+missing.join(", ")});
    if(this.delivery?.shareable)new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Share files","共享文件")).setCta().onClick(async()=>{
      try{await this.delivery?.share();this.close();}catch(error){if((error as Error).name!=="AbortError")new Notice((error as Error).message);}
    }));
    else if(Platform.isMobile)this.contentEl.createEl("p",{cls:"setting-item-description",text:tr("Native file sharing is not available in this host. Try downloading instead.","当前宿主未提供文件共享接口，可尝试下载。")});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Download files","下载文件")).setCta().onClick(()=>{this.delivery?.download();}));
    const store=workspaceStore(this.app);
    if(store?.enabled)new Setting(this.contentEl).setName(tr("Keep as workspace resources","保留为工作台资源")).setDesc(tr("Explicitly save exported files, linked to their source notes and current organization.","仅在主动选择时写入仓库，关联原始笔记与当前组织。")).addButton(b=>b.setButtonText(tr("Save resources","保存资源")).onClick(async()=>{
      if(this.busy)return;this.busy=true;b.setDisabled(true);
      try{for(const item of this.prepared){const file=await store.importFile(item.file,this.scope);await store.addDerived(file,item.sourceIds,this.scope);}new Notice(tr("Saved to workspace","已保存为工作台资源"));this.close();}
      catch(error){new Notice((error as Error).message);b.setDisabled(false);}finally{this.busy=false;}
    }));
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Change options","修改导出选项")).onClick(()=>{void this.delivery?.dispose();this.delivery=undefined;this.prepared=[];this.renderOptions();}));
  }
  onClose(){this.generation++;this.busy=false;void this.delivery?.dispose();this.delivery=undefined;this.prepared=[];super.onClose();}
}
export function openResourceExport(app:App,files:TFile[],scope:string,name?:string){
  const read=async(file:TFile)=>{
    const current=app.workspace.getActiveViewOfType(MarkdownView);
    const editing=(view:unknown):view is MarkdownView=>view instanceof MarkdownView&&view.file===file&&view.getMode()==="source";
    if(editing(current))return current.editor.getValue();
    for(const leaf of app.workspace.getLeavesOfType("markdown"))if(editing(leaf.view))return leaf.view.editor.getValue();
    return app.vault.cachedRead(file);
  };
  const unique=[...new Map(files.map(f=>[f.path,f])).values()];
  if(unique.length)new ExportPanel(app,unique,read,scope,name).open();
}
