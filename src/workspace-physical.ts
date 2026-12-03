import {TFile,TFolder,Notice,Platform,type App,type TAbstractFile} from "obsidian";
import {InlinePicker,InlinePanel} from "./inline-panel";
import {Setting} from "obsidian";
import {tr} from "./settings";
import {portablePath} from "./sync-model";
import {WORKSPACE_ROOT,NOTE_ROOT,ASSET_ROOT,isMetadata} from "./workspace-model";
import {runWorkspace} from "./workspace-dialogs";

const reserved=[WORKSPACE_ROOT,NOTE_ROOT,ASSET_ROOT];
export const protectedPhysical=(path:string)=>!path||path==="/"||isMetadata(path)||reserved.includes(path)||path.split("/").some(part=>part.startsWith("."));
export const physicalJoin=(folder:string,name:string)=>(folder==="/"||!folder?"":folder+"/")+name;
const isWithin=(path:string,parent:string)=>path===parent||path.startsWith(parent+"/");
function filename(name:string){
  name=name.trim();
  if(name.length>240||name.includes("/")||name.startsWith(".")||!portablePath(name))throw Error(tr("Invalid file or folder name.","文件或目录名称无效。"));
  return name;
}
export class PhysicalFiles {
  constructor(readonly app:App,private writable:()=>boolean){}
  private requireWritable(){if(!this.writable())throw Error(tr("Restore the workspace index before modifying files.","请先恢复工作台索引，再修改实际文件。"));}
  private source(file:TAbstractFile){
    this.requireWritable();
    if(protectedPhysical(file.path)||this.app.vault.getAbstractFileByPath(file.path)!==file)throw Error(tr("This path is protected or no longer exists.","该路径受保护或已不存在。"));
  }
  private folder(folder:TFolder){
    this.requireWritable();
    if(!folder.isRoot()&&(this.app.vault.getAbstractFileByPath(folder.path)!==folder||folder.path.split("/").some(p=>p.startsWith("."))))throw Error(tr("Choose a writable original folder.","请选择可写入的原始目录。"));
  }
  private available(path:string,except?:TAbstractFile){
    if(this.app.vault.getAllLoadedFiles().some(f=>f!==except&&f.path.normalize("NFC").toLowerCase()===path.normalize("NFC").toLowerCase())||protectedPhysical(path))throw Error(tr("A file or folder already occupies this path, or the path is protected.","该路径已存在文件或目录，或属于受保护路径。"));
    return path;
  }
  private unique(folder:TFolder,name:string,isFolder=false){
    this.folder(folder);name=filename(name);
    const dot=isFolder?-1:name.lastIndexOf("."),base=dot>0?name.slice(0,dot):name,ext=dot>0?name.slice(dot):"";
    for(let i=0;i<10000;i++){
      const path=physicalJoin(folder.path,i?base+" "+i+ext:name);
      if(!this.app.vault.getAbstractFileByPath(path)&&!this.app.vault.getAllLoadedFiles().some(f=>f.path.toLowerCase()===path.toLowerCase())&&!protectedPhysical(path))return path;
    }
    throw Error("No available name");
  }
  async create(folder:TFolder,name:string,kind:"note"|"folder"|"file"){
    this.folder(folder);name=filename(name);
    if(kind==="note"&&!/\.md$/i.test(name))name+=".md";
    const path=this.available(physicalJoin(folder.path,name));
    if(kind==="folder")return this.app.vault.createFolder(path);
    const ext=name.includes(".")?name.split(".").slice(-1)[0]!.toLowerCase():"";
    if(["docx","xlsx","pptx"].includes(ext)){
      const {createOfficeDocument}=await import("./office-create");
      const bytes=await createOfficeDocument(ext);if(bytes)return this.app.vault.createBinary(this.available(path),bytes);
    }
    if(ext==="json")return this.app.vault.create(path,"{}\n");
    if(["pdf","zip","epub","doc","xls","ppt","odt","ods","odp"].includes(ext))throw Error(tr("Import a valid existing binary document for this extension.","此扩展名须导入有效的现有二进制文档。"));
    return this.app.vault.create(path,"");
  }
  async rename(file:TAbstractFile,name:string){
    this.source(file);name=filename(name);
    if(file.name===name)return;
    // Obsidian updates links and the workspace's rename listener retains
    // resource IDs. Do not reinterpret this as a virtual display-name edit.
    const path=physicalJoin(file.parent?.path??"/",name);
    this.available(path,file);
    await this.app.fileManager.renameFile(file,path);
  }
  async move(file:TAbstractFile,folder:TFolder){
    this.source(file);this.folder(folder);
    if(file.parent===folder)return;
    if(file instanceof TFolder&&isWithin(folder.path,file.path))throw Error(tr("A folder cannot be moved into itself.","不能将目录移动到其自身或子目录中。"));
    await this.app.fileManager.renameFile(file,this.available(physicalJoin(folder.path,file.name)));
  }
  async copy(file:TAbstractFile,folder:TFolder){
    this.source(file);this.folder(folder);
    if(file instanceof TFolder&&isWithin(folder.path,file.path))throw Error(tr("A folder cannot be copied into itself.","不能将目录复制到其自身或子目录中。"));
    return this.app.vault.copy(file,this.unique(folder,file.name,file instanceof TFolder));
  }
  async duplicate(file:TAbstractFile){
    this.source(file);
    const folder=file.parent??this.app.vault.getRoot();
    const dot=file instanceof TFile?file.name.lastIndexOf("."):-1;
    const name=(dot>0?file.name.slice(0,dot):file.name)+" "+tr("copy","副本")+(dot>0?file.name.slice(dot):"");
    this.folder(folder);
    return this.app.vault.copy(file,this.unique(folder,name,file instanceof TFolder));
  }
  async import(folder:TFolder,files:File[]){
    this.folder(folder);
    for(const file of files)await this.app.vault.createBinary(this.unique(folder,file.name),await file.arrayBuffer());
    if(files.length)new Notice(tr("Files imported into the original directory.","已导入实际目录。"));
  }
  async trash(file:TAbstractFile){this.source(file);await this.app.vault.trash(file,Platform.isDesktopApp);}
}
export class PhysicalFolderPicker extends InlinePicker<TFolder>{
  constructor(private ops:PhysicalFiles,private file:TAbstractFile,private apply:(folder:TFolder)=>Promise<unknown>){super(ops.app);this.setPlaceholder(tr("Choose original folder","选择实际目录"));}
  getItems(){return this.ops.app.vault.getAllFolders(true).filter(f=>(f.isRoot()||!f.path.split("/").some(p=>p.startsWith(".")))&&!(this.file instanceof TFolder&&isWithin(f.path,this.file.path)));}
  getItemText(f:TFolder){return f.isRoot()?tr("Vault root /","仓库根目录 /"):f.path;}
  onChooseItem(f:TFolder){runWorkspace(()=>this.apply(f));}
}
export class PhysicalNamePrompt extends InlinePanel{
  constructor(app:App,private title:string,private initial:string,private apply:(name:string)=>unknown|Promise<unknown>){super(app);}
  onOpen(){
    this.setTitle(this.title);let input:HTMLInputElement;
    const submit=()=>{const value=input.value.trim();try{filename(value);}catch(error){new Notice(String(error));return;}this.close();runWorkspace(()=>this.apply(value));};
    new Setting(this.contentEl).setName(tr("Name","名称")).addText(t=>{t.setValue(this.initial);input=t.inputEl;t.inputEl.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing){e.preventDefault();submit();}});});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>this.close())).addButton(b=>b.setButtonText(tr("Apply","应用")).setCta().onClick(submit));
    input!.focus();input!.select();
  }
  onClose(){this.contentEl.empty();}
}
