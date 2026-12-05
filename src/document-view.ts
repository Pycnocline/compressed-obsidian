import {hasControlCharacters} from "./data-validation.ts";
import {loadOptionalDependency} from "./optional-dependencies";
import { App, Component, FileView, Notice, Plugin, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import JSZip, { type JSZipObject } from "jszip";
import { workspaceStore,rememberResourceOpen } from "./workspace-store";
import { tr,type EditorSettings } from "./settings";
import { ContinuousPdfReader } from "./pdf-reader";
import { OFFICE_PREVIEW_FORMATS,OFFICE_PREVIEW_ONLY,OfficePreview } from "./office-preview";
import { contentHash } from "./workspace-model";
import { mimeFor } from "./file-delivery";
import {externalOpenLabel,openExternalFile} from "./external-file";

export const DOCUMENT_VIEW="compressed-document";
const extensions=["docx","xlsx","pptx",...OFFICE_PREVIEW_ONLY,"tsv","log","ini","toml","pdf","html","htm","txt","rtf","epub","zip","csv","json","xml","svg","css","js","ts","yaml","yml"];
const textExt=/\.(?:txt|md|html?|xhtml|css|js|ts|json|xml|svg|csv|tsv|ya?ml|rtf|log|ini|toml|opf|ncx)$/i;
const MAX_FILE=100*1024*1024,MAX_ENTRY=24*1024*1024,MAX_ARCHIVE=180*1024*1024;
const UTF8=new TextEncoder();
type Draft={hash:string;bytes:ArrayBuffer};
type Registry={getTypeByExtension?:(ext:string)=>string|undefined;getViewTypeByExtension?:(ext:string)=>string|undefined;typeByExtension?:Record<string,string>;registerExtensions?:(extensions:string[],type:string)=>void;unregisterExtensions?:(extensions:string[])=>void};
const managers=new WeakMap<App,DocumentViews>();
export const isDocumentFormat=(file:TFile)=>extensions.includes(file.extension.toLowerCase());
export function documentViewsEnabled(app:App){return managers.get(app)?.enabled===true;}
export async function openDocumentResource(app:App,file:TFile,leaf=app.workspace.getLeaf(false)){
  const scope=workspaceStore(app)?.scope;if(scope)rememberResourceOpen(leaf,file,scope);
  if(documentViewsEnabled(app)&&isDocumentFormat(file)){
    await leaf.setViewState({type:DOCUMENT_VIEW,active:true,state:{file:file.path,virtualScope:scope}});
    app.workspace.setActiveLeaf(leaf,{focus:false});return;
  }
  await leaf.openFile(file);workspaceStore(app)?.notifyResourceOpen();
}
function xml(source:string){
  const doc=new DOMParser().parseFromString(source,"application/xml");
  if(doc.querySelector("parsererror")||doc.doctype)throw Error("Invalid or unsupported XML");return doc;
}
const xmlText=(node:Node)=>new XMLSerializer().serializeToString(node);
const arrayBuffer=(data:Uint8Array)=>data.slice().buffer;
function safeEntry(name:string){
  return !!name&&!name.startsWith("/")&&!name.includes("\\")&&!name.split("/").some(p=>p===".."||p===".")&&!(hasControlCharacters(name));
}
async function openZip(bytes:ArrayBuffer){
  if(bytes.byteLength>MAX_FILE)throw Error("Archive is too large");
  const zip=await JSZip.loadAsync(bytes);
  let total=0,count=0;
  for(const entry of Object.values(zip.files)){
    if(++count>10000||!safeEntry(entry.name)||entry.unsafeOriginalName&&entry.unsafeOriginalName!==entry.name)throw Error("Unsafe archive entry or too many entries");
    if(entry.dir)continue;
    const size=(entry as JSZipObject&{_data?:{uncompressedSize?:number}})._data?.uncompressedSize;
    if(!Number.isSafeInteger(size)||size!<0||size!>MAX_ENTRY||(total+=size!)>MAX_ARCHIVE)throw Error("Archive expansion exceeds safe limits");
  }
  return zip;
}
async function entryBytes(zip:JSZip,path:string){
  const entry=zip.file(path);if(!entry)throw Error("Missing archive entry: "+path);
  const data=await entry.async("arraybuffer");if(data.byteLength>MAX_ENTRY)throw Error("Entry exceeds safe limits");return data;
}
async function entryText(zip:JSZip,path:string){return new TextDecoder("utf-8",{fatal:true}).decode(await entryBytes(zip,path));}
function relativeArchive(base:string,href:string){
  if(/^(?:[\w+.-]+:|\/\/|#)/.test(href))return undefined;
  const path=href.split(/[?#]/)[0];if(!path)return undefined;
  const parts=path.startsWith("/")?[]:base.split("/").slice(0,-1);
  try{for(const raw of decodeURIComponent(path).split("/")){if(!raw||raw===".")continue;if(raw===".."){if(!parts.length)return undefined;parts.pop();}else parts.push(raw);}const name=parts.join("/");return safeEntry(name)?name:undefined;}catch{return undefined;}
}
function rtfSource(bytes:ArrayBuffer){
  const data=new Uint8Array(bytes);let out="";for(let i=0;i<data.length;i+=8192)out+=String.fromCharCode(...data.subarray(i,i+8192));return out;
}
function encodeRtf(value:string){
  const out:number[]=[];for(let i=0;i<value.length;i++){const c=value.charCodeAt(i);if(c<=255)out.push(c);else out.push(...UTF8.encode("\\u"+(c>32767?c-65536:c)+"?"));}return new Uint8Array(out).buffer;
}
function textBytes(value:string){return UTF8.encode(value).buffer;}
const signedZip=(zip:JSZip)=>Object.keys(zip.files).some(name=>/(?:^|\/)(?:_xmlsignatures|signatures\.xml)(?:\/|$)/i.test(name));
/** Preview untrusted markup in an opaque, scriptless origin, with network
 * access denied. Sanitization happens on detached markup before insertion. */
async function safeMarkup(markup:string,styles="",office=false){
  const {default:purify}=await import("dompurify");
  const clean=purify.sanitize(markup,{FORBID_TAGS:["script","iframe","object","embed","form","base","link","meta","style"],FORBID_ATTR:["srcset","ping","action","formaction","target"],ALLOW_DATA_ATTR:false,ADD_DATA_URI_TAGS:["img"]});
  const css=styles.replace(/<\/style/gi,"").replace(/@import[^;]*;/gi,"");
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data: blob:; media-src data: blob:; base-uri \'none\'; form-action \'none\'"><style>'+ (office?'html{background:#e5e7eb;color:#000}body{margin:0;padding:0}':'html{color:#222;background:#fff}body{font-family:system-ui,sans-serif;line-height:1.65;margin:0;padding:18px;overflow-wrap:anywhere}img,svg{max-width:100%;height:auto}table{max-width:100%;border-collapse:collapse}td,th{border:1px solid #ddd;padding:5px}pre{white-space:pre-wrap}')+'.cw-office-bold{font-weight:bold}.cw-office-medium{font-weight:600}.cw-office-italic{font-style:italic}.cw-office-underlined{text-decoration:underline}.cw-office-small{font-size:.75em}.cw-office-default-ink{color:#202124}'+css+'</style></head><body>'+clean+'</body></html>';
}
async function epubChapters(zip:JSZip){
  const root=xml(await entryText(zip,"META-INF/container.xml")).getElementsByTagNameNS("*","rootfile")[0]?.getAttribute("full-path");
  if(!root||!safeEntry(root))throw Error("Invalid EPUB package");
  const opf=xml(await entryText(zip,root)),manifest=new Map<string,string>();
  for(const item of Array.from(opf.getElementsByTagNameNS("*","item"))){const id=item.getAttribute("id"),href=item.getAttribute("href");if(id&&href){const path=relativeArchive(root,href);if(path&&zip.file(path))manifest.set(id,path);}}
  const chapters=Array.from(opf.getElementsByTagNameNS("*","itemref")).map(n=>manifest.get(n.getAttribute("idref")||"")).filter((v):v is string=>!!v&&/\.(?:html?|xhtml)$/i.test(v));
  if(!chapters.length)throw Error("No readable EPUB chapters");return [...new Set(chapters)];
}
async function epubMarkup(zip:JSZip,path:string,source:string){
  const doc=new DOMParser().parseFromString(source,"text/html");
  for(const image of Array.from(doc.querySelectorAll("img[src]"))){
    const asset=relativeArchive(path,image.getAttribute("src")||"");
    if(!asset||!zip.file(asset)||!/\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(asset)){image.removeAttribute("src");continue;}
    const bytes=await entryBytes(zip,asset);const type=mimeFor(asset);
    image.setAttribute("src","data:"+type+";base64,"+await zip.file(asset)!.async("base64"));
    if(bytes.byteLength>MAX_ENTRY)throw Error("Image exceeds safe limits");
  }
  let css="";for(const link of Array.from(doc.querySelectorAll('link[rel="stylesheet"][href]'))){const file=relativeArchive(path,link.getAttribute("href")||"");if(file&&zip.file(file)&&/\.css$/i.test(file))css+=await entryText(zip,file)+"\n";}
  css+=Array.from(doc.querySelectorAll("style")).map(s=>s.textContent||"").join("\n");
  return safeMarkup(doc.body.innerHTML,css);
}
function button(parent:HTMLElement,label:string,action:()=>void,icon?:string){
  const el=parent.createEl("button",{cls:"cdv-button",attr:{type:"button","aria-label":label,title:label}});
  if(icon){const span=el.createSpan();setIcon(span,icon);}
  el.createSpan({text:label});el.onclick=action;return el;
}

export class DocumentViews extends Component {
  enabled:boolean;
  readonly drafts=new Map<string,Draft>();
  readonly office:OfficePreview;
  private registered:string[]=[];
  private registry?:Registry;
  constructor(private plugin:Plugin,private app:App,settings:()=>EditorSettings){
    super();this.enabled=settings().documentViewsEnabled;this.office=new OfficePreview(app,settings);
    managers.set(app,this);
    plugin.registerView(DOCUMENT_VIEW,leaf=>new DocumentView(leaf,this));
    this.registry=(app as App&{viewRegistry?:Registry}).viewRegistry;
    this.installExtensions();
    plugin.addCommand({id:"open-document-view",name:tr("Open in document workspace","在文档工作台中打开"),checkCallback:checking=>{
      const file=app.workspace.getActiveFile();if(!this.enabled||!file||!isDocumentFormat(file))return false;
      if(!checking)void openDocumentResource(app,file);return true;
    }});
    plugin.registerEvent(app.workspace.on("file-menu",(menu,file)=>{
      if(this.enabled&&file instanceof TFile&&isDocumentFormat(file))menu.addItem(item=>item.setTitle(tr("Preview and edit","预览与编辑")).setIcon("file-pen").onClick(()=>openDocumentResource(app,file)));
    }));
    plugin.registerEvent(app.vault.on("rename",(file,old)=>{const draft=this.drafts.get(old);if(draft){this.drafts.delete(old);this.drafts.set(file.path,draft);}}));
  }
  private installExtensions(){
    if(!this.enabled||!this.registry?.registerExtensions||!this.registry.unregisterExtensions)return;
    for(const ext of extensions){
      if(ext==="pdf"||ext==="svg")continue;
      // Do not take over built-in or other plugins' existing file types.
      const existing=this.registry.getTypeByExtension?.(ext)||this.registry.getViewTypeByExtension?.(ext)||this.registry.typeByExtension?.[ext];
      if(existing&&existing!=="empty")continue;
      try{this.registry.registerExtensions([ext],DOCUMENT_VIEW);this.registered.push(ext);}catch{/* Another viewer owns this extension. */}
    }
  }
  private removeExtensions(){if(this.registered.length&&this.registry?.unregisterExtensions)this.registry.unregisterExtensions(this.registered);this.registered=[];}
  setEnabled(enabled:boolean){
    if(this.enabled===enabled)return;this.enabled=enabled;
    if(enabled){this.installExtensions();return;}
    this.removeExtensions();
    for(const leaf of this.app.workspace.getLeavesOfType(DOCUMENT_VIEW)){const view=leaf.view;if(view instanceof DocumentView&&view.file)void view.returnToNative();}
  }
  onunload(){this.removeExtensions();this.office.dispose();managers.delete(this.app);}
}
class DocumentView extends FileView {
  private body!:HTMLElement;private toolbar!:HTMLElement;private status!:HTMLElement;
  private readonly toolbarToggle:HTMLElement;
  private readonly toolbarId="cdv-toolbar-"+crypto.randomUUID();
  private toolbarExpanded=false;
  private bytes?:ArrayBuffer;private originalHash="";private mode:"preview"|"edit"="preview";private generation=0;
  private dirty=false;private busy=false;private editing?:()=>Promise<ArrayBuffer>;private reader?:ContinuousPdfReader;private layoutObserver?:ResizeObserver;
  private urls:string[]=[];private entry="";private sourceChanges=new Map<string,string>();
  private virtualScope?:string;
  getState(){return {...super.getState(),virtualScope:this.virtualScope};}
  async setState(state:Record<string,unknown>,result:import("obsidian").ViewStateResult){this.virtualScope=typeof state.virtualScope==="string"?state.virtualScope:workspaceStore(this.app)?.scope;await super.setState(state,result);workspaceStore(this.app)?.notifyResourceOpen();}
  private gridState={sheet:0,row:0,column:0};private slideState={slide:0};
  constructor(leaf:WorkspaceLeaf,private manager:DocumentViews){
    super(leaf);this.allowNoFile=false;
    // Use the native view action slot rather than taking over the title bar.
    this.toolbarToggle=this.addAction("chevron-down",tr("Expand document toolbar","展开文档工具栏"),()=>{
      if(!this.toolbar?.isConnected)return;
      this.toolbarExpanded=!this.toolbarExpanded;this.syncToolbarVisibility();
    });
    this.toolbarToggle.addClass("cdv-toolbar-toggle");
    this.toolbarToggle.setAttribute("aria-controls",this.toolbarId);
    this.toolbarToggle.setAttribute("aria-expanded","false");
  }
  private syncToolbarVisibility(){
    if(!this.toolbar?.isConnected)return;
    // If the native header is hidden (appearance setting or theme), keep
    // actions accessible instead of hiding the only way to enter edit mode.
    const rect=this.toolbarToggle.getBoundingClientRect();
    const toggleVisible=rect.width>0&&rect.height>0&&getComputedStyle(this.toolbarToggle).visibility!=="hidden";
    const expanded=this.toolbarExpanded||!toggleVisible;
    this.toolbar.hidden=!expanded;
    this.toolbarToggle.setAttribute("aria-expanded",String(expanded));
    this.toolbarToggle.setAttribute("aria-label",expanded?tr("Collapse document toolbar","收起文档工具栏"):tr("Expand document toolbar","展开文档工具栏"));
    this.toolbarToggle.toggleClass("is-active",expanded);
    this.toolbarToggle.toggleClass("cdv-toolbar-dirty",this.dirty);
    const icon=expanded?"chevron-up":"chevron-down";
    if(this.toolbarToggle.dataset.icon!==icon){setIcon(this.toolbarToggle,icon);this.toolbarToggle.dataset.icon=icon;}
  }
  getViewType(){return DOCUMENT_VIEW;}
  getDisplayText(){return this.file?workspaceStore(this.app)?.titleFor(this.file)||this.file.name:tr("Document","文档");}
  getIcon(){return "file-text";}
  canAcceptExtension(extension:string){return extensions.includes(extension.toLowerCase());}
  async onLoadFile(file:TFile){
    this.clearPreview();this.layoutObserver?.disconnect();
    this.contentEl.empty();this.contentEl.addClass("cdv-host");this.mode="preview";this.dirty=false;this.editing=undefined;this.bytes=undefined;this.originalHash="";this.entry="";this.gridState={sheet:0,row:0,column:0};this.slideState={slide:0};this.sourceChanges.clear();
    this.toolbarExpanded=false;
    this.toolbar=this.contentEl.createDiv({cls:"cdv-toolbar",attr:{id:this.toolbarId,role:"toolbar","aria-label":tr("Document actions","文档操作")}});
    this.status=this.contentEl.createDiv({cls:"cdv-status"});this.body=this.contentEl.createDiv({cls:"cdv-body"});
    const header=this.containerEl.querySelector<HTMLElement>(".view-header");
    const layout=()=>{
      if(header){const a=this.contentEl.getBoundingClientRect(),b=header.getBoundingClientRect();this.contentEl.style.setProperty("--cdv-header-inset",Math.max(0,b.height>0?b.bottom-a.top:0)+"px");}
      this.syncToolbarVisibility();
    };
    this.layoutObserver=new ResizeObserver(layout);this.layoutObserver.observe(this.contentEl);if(header)this.layoutObserver.observe(header);this.layoutObserver.observe(this.toolbarToggle);layout();
    const generation=++this.generation;
    try{
      // A PDF preview opens directly through Obsidian's resource URL, without
      // a whole-file read, hash, edit-size limit or nested single-page embed.
      if(file.extension.toLowerCase()!=="pdf"||this.manager.drafts.has(file.path))await this.loadEditable(file,generation);
      if(generation!==this.generation)return;
      await this.render();
    }catch(error){if(generation===this.generation)this.showError(error);}
  }
  private async loadEditable(file:TFile,generation=this.generation){
    if(file.stat.size>MAX_FILE)throw Error(tr("Editing is limited to files up to 100 MB. Use the native viewer or external app for this file.","编辑限于 100 MB 以内文件；请使用原生查看器或外部应用。"));
    const bytes=await this.app.vault.readBinary(file),hash=await contentHash(bytes);
    if(generation!==this.generation)return;
    const draft=this.manager.drafts.get(file.path);this.bytes=draft?.hash===hash?draft.bytes:bytes;this.originalHash=hash;this.dirty=!!draft&&draft.hash===hash;
    if(draft&&draft.hash!==hash)new Notice(tr("An unsaved draft exists, but the file changed externally. It has not been overwritten.","存在未保存草稿，但实际文件已被修改，未覆盖原文件。"));
  }
  async onUnloadFile(file:TFile){
    ++this.generation;
    if(this.dirty&&this.editing){try{this.bytes=await this.editing();}catch(error){new Notice(tr("Could not preserve document draft: ","无法保留文档草稿：")+(error as Error).message);}}
    if(this.dirty&&this.bytes){this.manager.drafts.set(file.path,{hash:this.originalHash,bytes:this.bytes});new Notice(tr("Unsaved changes kept in this session. Save before closing Obsidian.","未保存修改已在当前会话暂存，请在关闭 Obsidian 前保存。"));}
    this.layoutObserver?.disconnect();this.layoutObserver=undefined;this.clearPreview();this.contentEl.empty();
  }
  async returnToNative(){
    if(!this.file)return;
    const file=this.file;await this.leaf.setViewState({type:"empty",active:true,state:{}});
    await this.leaf.openFile(file);
  }
  private clearPreview(){this.reader?.dispose();this.reader=undefined;for(const url of this.urls)URL.revokeObjectURL(url);this.urls=[];}
  private showError(error:unknown){this.status.textContent=(error as Error).message||String(error);this.status.classList.add("cdv-error");this.busy=false;this.refreshToolbar();}
  private refreshToolbar(){
    this.toolbar.empty();
    const preview=button(this.toolbar,tr("Preview","预览"),()=>void this.switchMode("preview"),"eye");
    const edit=button(this.toolbar,tr("Edit","编辑"),()=>void this.switchMode("edit"),"pencil");
    const pdf=this.file?.extension.toLowerCase()==="pdf";
    preview.toggleClass("is-active",this.mode==="preview");edit.toggleClass("is-active",this.mode==="edit");
    preview.disabled=this.busy||!this.file||!this.bytes&&!pdf;
    edit.disabled=preview.disabled||OFFICE_PREVIEW_ONLY.has(this.file?.extension.toLowerCase()||"")||!!pdf&&!this.bytes&&(this.file?.stat.size||0)>MAX_FILE;
    const spacer=this.toolbar.createDiv({cls:"cdv-spacer"});spacer.setAttribute("aria-hidden","true");
    const save=button(this.toolbar,tr("Save","保存"),()=>void this.save(),"save");save.disabled=this.busy||!this.dirty;
    const reset=button(this.toolbar,tr("Discard","放弃修改"),()=>void this.discard(),"undo-2");reset.disabled=this.busy||!this.dirty;
    const external=button(this.toolbar,externalOpenLabel(),()=>void this.openExternal(),"arrow-up-right");external.disabled=this.busy||!this.file;
    if(pdf)button(this.toolbar,tr("Native PDF","原生 PDF"),()=>void this.returnToNative(),"external-link");
    this.syncToolbarVisibility();
  }
  private async openExternal(){
    if(!this.file||this.busy)return;
    if(this.dirty){new Notice(tr("Save or discard document changes before opening the original file in another app.","请先保存或放弃文档修改，再使用外部应用打开原文件。"));return;}
    try{await openExternalFile(this.app,this.file,"editor");}catch(error){this.showError(error);}
  }
  private markDirty(){const first=!this.dirty;this.dirty=true;this.status.classList.remove("cdv-error");this.status.textContent=tr("Unsaved changes","尚未保存");if(first)this.refreshToolbar();}
  private async commitDraft(){if(this.editing&&this.dirty){this.bytes=await this.editing();this.editing=undefined;}}
  private async switchMode(mode:"preview"|"edit"){
    if(this.busy||!this.file||mode===this.mode)return;this.busy=true;this.refreshToolbar();
    try{if(mode==="edit"&&!this.bytes){const generation=this.generation;await this.loadEditable(this.file,generation);if(generation!==this.generation)return;}await this.commitDraft();this.mode=mode;await this.render();}catch(error){this.showError(error);}
  }
  private async save(){
    if(!this.file||!this.dirty||this.busy)return;this.busy=true;this.refreshToolbar();
    try{
      await this.commitDraft();if(!this.bytes)throw Error("Missing document data");
      const file=this.file,current=await this.app.vault.readBinary(file);
      if(await contentHash(current)!==this.originalHash)throw Error(tr("The file changed externally; refusing to overwrite.","实际文件已在其他地方发生变化，拒绝覆盖。"));
      await this.app.vault.modifyBinary(file,this.bytes);this.originalHash=await contentHash(this.bytes);this.dirty=false;this.manager.drafts.delete(file.path);this.status.textContent=tr("Saved","已保存");this.busy=false;await this.render();
    }catch(error){this.showError(error);}
  }
  private async discard(){
    if(!this.file||this.busy)return;
    if(!this.status.classList.contains("cdv-confirm")){
      this.status.empty();this.status.addClass("cdv-confirm");this.status.createSpan({text:tr("Discard all unsaved changes?","放弃所有未保存修改？")});
      button(this.status,tr("Confirm discard","确认放弃"),()=>void this.discardConfirmed());
      button(this.status,tr("Cancel","取消"),()=>{this.status.removeClass("cdv-confirm");this.status.textContent=tr("Unsaved changes","尚未保存");});return;
    }
  }
  private async discardConfirmed(){if(!this.file)return;this.status.removeClass("cdv-confirm");this.manager.drafts.delete(this.file.path);this.bytes=await this.app.vault.readBinary(this.file);this.originalHash=await contentHash(this.bytes);this.dirty=false;this.editing=undefined;this.sourceChanges.clear();await this.render();}
  private frame(markup:string,host=this.body){const iframe=host.createEl("iframe",{cls:"cdv-frame",attr:{sandbox:"",title:tr("Document preview","文档预览")}});iframe.srcdoc=markup;}
  private textEditor(value:string,onChange:(v:string)=>void,host=this.body){
    const field=host.createEl("textarea",{cls:"cdv-source",attr:{"aria-label":tr("Document source","文档内容"),spellcheck:"false"}});
    field.value=value;field.oninput=()=>{onChange(field.value);this.markDirty();};return field;
  }
  private async render(){
    if(!this.file||!this.bytes&&!(this.file.extension.toLowerCase()==="pdf"&&this.mode==="preview"))return;
    this.busy=true;this.refreshToolbar();this.status.classList.remove("cdv-error","cdv-confirm");this.status.textContent=this.dirty?tr("Unsaved changes","尚未保存"):"";
    this.clearPreview();this.body.empty();this.editing=undefined;const generation=++this.generation;
    const bytes=this.bytes,ext=this.file.extension.toLowerCase();
    const host=this.body.createDiv({cls:"cdv-surface"});
    try{
      if(ext==="pdf")await this.pdf(bytes,host,generation);
      else if(bytes&&this.mode==="preview"&&OFFICE_PREVIEW_FORMATS.has(ext)&&await this.renderOffice(bytes,ext,host,generation)){/* actual paginated rendering */}
      else if(generation!==this.generation)return;
      else if(ext==="docx")await this.word(bytes!,host,generation);
      else if(ext==="xlsx"||ext==="csv"||ext==="tsv")await this.spreadsheet(bytes!,host,ext,generation);
      else if(ext==="pptx")await this.presentation(bytes!,host,generation);
      else if(ext==="epub"||ext==="zip")await this.archive(bytes!,host,ext,generation);
      else if(ext==="rtf")await this.richText(bytes!,host,generation);
      else if(OFFICE_PREVIEW_ONLY.has(ext))host.createDiv({cls:"cdv-help",text:tr("This format requires LibreOffice rendering. Use a configured conversion engine or open it in an external application.","此格式需要 LibreOffice 排版引擎，请配置转换服务或使用外部应用打开。")});
      else {
        const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);let value=text;
        if(this.mode==="edit"){this.textEditor(text,v=>value=v,host);this.editing=async()=>textBytes(value);}
        else if(["html","htm","svg"].includes(ext)){const markup=await safeMarkup(text);if(generation===this.generation)this.frame(markup,host);}
        else host.createEl("pre",{cls:"cdv-text",text});
      }
    }catch(error){if(generation===this.generation){this.clearPreview();host.empty();host.createEl("p",{cls:"cdv-error",text:(error as Error).message});}}
    if(generation===this.generation){this.busy=false;this.refreshToolbar();}
  }
  private async renderOffice(bytes:ArrayBuffer,ext:string,host:HTMLElement,generation:number){
    const loading=host.createDiv({cls:"cdv-office-state",text:tr("Preparing Office preview…","正在准备 Office 预览…")});
    const pdf=await this.manager.office.render(bytes,ext,this.dirty?await contentHash(bytes):this.originalHash);
    if(generation!==this.generation)return true;
    // Engine selection is explained in settings. Only transient loading and
    // actionable errors belong in the document, not permanent status rows.
    loading.remove();
    host.dataset.officeEngine=pdf?.engine??"basic";
    if(!pdf)return false;
    const reader=this.reader=new ContinuousPdfReader(host);
    // PDF.js transfers the byte array to its worker. Never transfer the
    // cached conversion buffer or the original editable Office document.
    await reader.open({data:new Uint8Array(pdf.bytes.slice(0))});return true;
  }
  private async word(bytes:ArrayBuffer,host:HTMLElement,generation:number){
    const zip=await openZip(bytes);if(generation!==this.generation)return;
    if(this.mode==="preview"){
      // Remove external relationships before giving the package to the renderer.
      for(const name of Object.keys(zip.files).filter(n=>n.endsWith(".rels"))){
        const doc=xml(await entryText(zip,name));
        for(const node of Array.from(doc.getElementsByTagNameNS("*","Relationship")))if(node.getAttribute("TargetMode")==="External")node.remove();
        zip.file(name,xmlText(doc));
      }
      const {renderAsync}=await import("docx-preview");
      const surface=createDiv(),styles=createDiv();
      await renderAsync(await zip.generateAsync({type:"arraybuffer"}),surface,styles,{useBase64URL:true,ignoreWidth:false,ignoreHeight:false,breakPages:true,ignoreLastRenderedPageBreak:false,renderAltChunks:false});
      const html=await safeMarkup(surface.innerHTML,Array.from(styles.querySelectorAll("style")).map(s=>s.textContent||"").join("\n"),true);
      if(generation===this.generation)this.frame(html,host);return;
    }
    if(signedZip(zip))throw Error(tr("Signed documents cannot be edited without invalidating their signature.","已签名的文档不能在不破坏签名的情况下编辑。"));
    const {OfficePackage}=await import("./office-package"),{WordDocument}=await import("./office-word");
    const model=await new WordDocument(new OfficePackage(zip)).load();
    if(generation!==this.generation)return;
    await model.render(host,()=>{if(generation===this.generation)this.markDirty();},()=>generation===this.generation);
    if(generation===this.generation)this.editing=()=>model.save();
  }
  private async spreadsheet(bytes:ArrayBuffer,host:HTMLElement,ext:string,generation:number){
    const {Spreadsheet,DelimitedGrid,renderGrid}=await import("./office-spreadsheet");
    let model:import("./office-spreadsheet").DocumentGrid;
    if(ext==="xlsx"){
      const zip=await openZip(bytes);
      if(this.mode==="edit"&&signedZip(zip))throw Error(tr("Signed documents cannot be edited.","已签名的文档不可编辑。"));
      const {OfficePackage}=await import("./office-package");
      model=await new Spreadsheet(new OfficePackage(zip)).load();
    }else{
      // TextDecoder's ignoreBOM flag retains the BOM for a format-preserving save.
      model=new DelimitedGrid(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes),ext==="csv"?",":"\t");
    }
    if(generation!==this.generation)return;
    renderGrid(host,model,this.mode==="edit",this.gridState,()=>this.markDirty(),error=>{this.status.classList.add("cdv-error");this.status.textContent=String(error);});
    if(this.mode==="edit")this.editing=()=>model.save();
  }
  private async presentation(bytes:ArrayBuffer,host:HTMLElement,generation:number){
    const zip=await openZip(bytes);
    if(this.mode==="edit"&&signedZip(zip))throw Error(tr("Signed documents cannot be edited.","已签名的文档不可编辑。"));
    const {OfficePackage}=await import("./office-package"),{Presentation}=await import("./office-presentation");
    const model=await new Presentation(new OfficePackage(zip)).load();
    if(generation!==this.generation)return;
    await model.render(host,this.mode==="edit",this.slideState,()=>{if(generation===this.generation)this.markDirty();},()=>generation===this.generation);
    if(generation===this.generation&&this.mode==="edit")this.editing=()=>model.save();
  }
  private async richText(bytes:ArrayBuffer,host:HTMLElement,generation:number){
    if(this.mode==="edit"){let value=rtfSource(bytes);host.createEl("p",{cls:"cdv-help",text:tr("Edit RTF source; existing control words preserve formatting.","编辑 RTF 源码，保留控制字可保留排版。")});this.textEditor(value,v=>value=v,host);this.editing=async()=>{if(!/^\{\\rtf[0-9]/.test(value))throw Error("Invalid RTF header");return encodeRtf(value);};return;}
    const {RTFJS}=await loadOptionalDependency("rtf.js");
    RTFJS.loggingEnabled(false);const nodes=await new RTFJS.Document(bytes,{onImport:(_url,callback)=>callback({error:new Error("External resources disabled")})}).render();
    const surface=createDiv();surface.append(...nodes);
    const html=await safeMarkup(surface.innerHTML);if(generation===this.generation)this.frame(html,host);
  }
  private async archive(bytes:ArrayBuffer,host:HTMLElement,ext:string,generation:number){
    const zip=await openZip(bytes);if(generation!==this.generation)return;
    const entries=ext==="epub"?await epubChapters(zip):Object.values(zip.files).filter(e=>!e.dir).map(e=>e.name).sort();
    if(!entries.length){host.createEl("p",{text:tr("Empty archive","空压缩包")});return;}
    if(!entries.includes(this.entry))this.entry=entries[0]!;
    const selector=host.createEl("select",{cls:"dropdown cdv-entry-select",attr:{"aria-label":tr("Archive entry","文件条目")}});
    for(const entry of entries)selector.createEl("option",{text:entry,value:entry});selector.value=this.entry;
    const region=host.createDiv({cls:"cdv-entry"});let selected=this.entry,serial=0;
    const renderEntry=async()=>{
      const token=++serial;region.empty();selected=selector.value;this.entry=selected;
      const file=zip.file(selected);if(!file)return;
      if(this.mode==="edit"&&textExt.test(selected)){
        if(signedZip(zip)){region.createEl("p",{text:tr("Signed packages are read-only.","签名文件包只读。")});return;}
        const content=this.sourceChanges.get(selected)??await entryText(zip,selected);
        if(token!==serial||generation!==this.generation)return;
        const key=selected;this.textEditor(content,v=>this.sourceChanges.set(key,v),region);
      }else if(/\.(?:html?|xhtml|svg)$/i.test(selected)){
        const text=await entryText(zip,selected),html=ext==="epub"?await epubMarkup(zip,selected,text):await safeMarkup(text);
        if(token===serial&&generation===this.generation)this.frame(html,region);
      }else if(textExt.test(selected)){
        const text=await entryText(zip,selected);if(token===serial&&generation===this.generation)region.createEl("pre",{cls:"cdv-text",text});
      }else if(/\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(selected)){
        const data=await entryBytes(zip,selected);if(token!==serial||generation!==this.generation)return;
        const url=URL.createObjectURL(new Blob([data],{type:mimeFor(selected)}));this.urls.push(url);region.createEl("img",{attr:{src:url,alt:selected}});
      }else region.createEl("p",{text:tr("Binary entry; use the original format’s viewer.","二进制条目，请使用对应格式查看器。")});
    };
    selector.onchange=()=>void renderEntry().catch(e=>this.showError(e));await renderEntry();
    if(this.mode==="edit")this.editing=async()=>{
      if(signedZip(zip))throw Error("Signed package");
      for(const [path,value] of this.sourceChanges)zip.file(path,value);
      if(ext==="epub"&&zip.file("mimetype"))zip.file("mimetype",await entryText(zip,"mimetype"),{compression:"STORE"});
      const data=await zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"});this.sourceChanges.clear();return data;
    };
  }
  private async pdf(bytes:ArrayBuffer|undefined,host:HTMLElement,generation:number){
    if(this.mode==="preview"){
      const file=this.file;if(!file)return;
      const reader=this.reader=new ContinuousPdfReader(host);
      if(this.dirty&&bytes){await reader.open({data:new Uint8Array(bytes.slice(0))});return;}
      try{await reader.open({url:this.app.vault.getResourcePath(file),length:file.stat.size});}
      catch{
        if(generation!==this.generation)return;
        reader.dispose();this.reader=undefined;
        // Older mobile resource protocols may not support PDF.js URL reads.
        // Fall back only for bounded files; larger files can open natively.
        if(file.stat.size>MAX_FILE)throw Error(tr("This host could not stream the PDF. Use Native PDF to open it.","当前宿主无法流式读取此 PDF，请使用原生 PDF 打开。"));
        const data=await this.app.vault.readBinary(file);if(generation!==this.generation)return;
        const fallback=this.reader=new ContinuousPdfReader(host);await fallback.open({data:new Uint8Array(data)});
      }
      return;
    }
    if(!bytes)throw Error("Missing PDF data");
    const {PDFDocument,degrees,PDFTextField,PDFCheckBox,PDFSignature}=await import("pdf-lib");
    const doc=await PDFDocument.load(bytes);if(generation!==this.generation)return;
    const fields=doc.getForm().getFields();
    if(fields.some(f=>f instanceof PDFSignature))throw Error(tr("Signed PDFs are read-only.","签名 PDF 只读。"));
    host.createEl("p",{cls:"cdv-help",text:tr("Rotate, reorder or remove pages and edit existing form fields. Editing printed text or vector artwork is not supported.","可旋转、排序、移除页面及编辑现有表单字段；不支持修改已印刷正文或矢量图形。")});
    const pages=doc.getPages().map((page,index)=>({index,rotation:page.getRotation().angle}));
    const list=host.createDiv({cls:"cdv-pages"});
    const render=()=>{list.empty();for(const [i,page] of pages.entries()){
      const row=list.createDiv({cls:"cdv-page-row"});row.createSpan({text:tr("Page ","页面 ")+(page.index+1)+" · "+page.rotation+"°"});
      button(row,tr("Rotate","旋转"),()=>{page.rotation=(page.rotation+90)%360;this.markDirty();render();},"rotate-cw");
      button(row,tr("Up","上移"),()=>{if(i>0){[pages[i-1],pages[i]]=[pages[i]!,pages[i-1]!];this.markDirty();render();}},"arrow-up").disabled=i===0;
      button(row,tr("Down","下移"),()=>{if(i+1<pages.length){[pages[i+1],pages[i]]=[pages[i]!,pages[i+1]!];this.markDirty();render();}},"arrow-down").disabled=i===pages.length-1;
      button(row,tr("Remove","移除"),()=>{if(pages.length>1){pages.splice(i,1);this.markDirty();render();}},"trash").disabled=pages.length===1;
    }};render();
    for(const field of fields){
      if(field instanceof PDFTextField){const label=host.createEl("label",{cls:"cdv-form-field",text:field.getName()});const input=label.createEl("input",{attr:{type:"text"}});input.value=field.getText()||"";input.oninput=()=>{try{field.setText(input.value);this.markDirty();}catch(e){this.showError(e);}};}
      else if(field instanceof PDFCheckBox){const label=host.createEl("label",{cls:"cdv-form-field",text:field.getName()});const input=label.createEl("input",{attr:{type:"checkbox"}});input.checked=field.isChecked();input.onchange=()=>{if(input.checked)field.check();else field.uncheck();this.markDirty();};}
    }
    this.editing=async()=>{
      // Keep the original PDF catalog, annotations and form objects. Move the
      // existing page objects instead of re-creating a flattened document.
      const original=doc.getPages();for(const item of pages)original[item.index]!.setRotation(degrees(item.rotation));
      if(pages.length!==original.length||pages.some((p,i)=>p.index!==i)){
        for(let i=original.length-1;i>=0;i--)doc.removePage(i);
        for(const item of pages)doc.addPage(original[item.index]);
      }
      return arrayBuffer(await doc.save());
    };
  }
}
