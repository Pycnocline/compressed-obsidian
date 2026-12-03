import {Component,TFile,TFolder,type App,type WorkspaceLeaf,type PaneType,type EventRef} from "obsidian";
import {PHYSICAL_SCOPE,type WorkspaceStore} from "./workspace-store";
import {tr} from "./settings";

type Destination=PaneType|boolean;
type FileManager=App["fileManager"]&{
  createAndOpenMarkdownFile?:(name:string,destination:Destination)=>Promise<TFile>;
  createNewMarkdownFile?:(folder:TFolder,name:string,body?:string)=>Promise<TFile>;
};
type DailyDate={toDate():Date};
type DailyPlugin={getDailyNote:(date?:DailyDate)=>Promise<TFile|null|undefined>};
type InternalPlugins={
  getEnabledPluginById?:(id:string)=>unknown;
  on?:(event:"change",callback:()=>void)=>EventRef;
};
const internal=(app:App)=>(app as App&{internalPlugins?:InternalPlugins}).internalPlugins;
const dailyPlugin=(app:App)=>internal(app)?.getEnabledPluginById?.("daily-notes") as DailyPlugin|undefined;
export async function createPhysicalUntitled(app:App,folder:TFolder){
  const manager=app.fileManager as FileManager;
  if(typeof manager.createNewMarkdownFile==="function")return manager.createNewMarkdownFile(folder,"");
  const prefix=folder.isRoot()?"":folder.path+"/",base=tr("Untitled","未命名");
  for(let i=0;i<10000;i++){
    const path=prefix+base+(i?" "+i:"")+".md";
    if(!app.vault.getAbstractFileByPath(path))try{return await app.vault.create(path,"");}catch(e){if(!app.vault.getAbstractFileByPath(path))throw e;}
  }
  throw Error("No available note name");
}
export async function openCreatedNote(app:App,file:TFile,leaf:WorkspaceLeaf){
  await leaf.openFile(file,{active:true,state:{mode:"source",source:false}});
  app.workspace.setActiveLeaf(leaf,{focus:false});
}
const controllers=new WeakMap<App,NoteCreation>();
export const noteCreation=(app:App)=>controllers.get(app);
/** Preserve the host commands, shortcuts, ribbon and new-tab destination.
 * Only the host's unnamed create-and-open operation is intercepted. Named
 * wikilinks and explicit native-folder creation remain untouched. */
export class NoteCreation extends Component{
  private native?:FileManager["createAndOpenMarkdownFile"];
  private wrapper?:FileManager["createAndOpenMarkdownFile"];
  private daily?:DailyPlugin;
  private dailyOriginal?:DailyPlugin["getDailyNote"];
  private dailyWrapper?:DailyPlugin["getDailyNote"];
  private pendingDaily=new Map<string,Promise<TFile|null|undefined>>();
  constructor(private app:App,private store:WorkspaceStore){super();controllers.set(app,this);}
  onload(){
    const manager=this.app.fileManager as FileManager;
    const original=this.native=manager.createAndOpenMarkdownFile;
    if(original){
      this.wrapper=async(name,destination)=>{
        if(name||!this.store.enabled||this.store.scope.startsWith(PHYSICAL_SCOPE))return original.call(manager,name,destination);
        return this.create(this.app.workspace.getLeaf(destination),this.store.scope);
      };
      manager.createAndOpenMarkdownFile=this.wrapper;
    }
    this.refreshDaily();
    const plugins=internal(this.app);
    if(plugins?.on)this.registerEvent(plugins.on("change",this.refreshDaily));
    this.app.workspace.onLayoutReady(this.refreshDaily);
  }
  async create(leaf:WorkspaceLeaf,scope=this.store.scope){
    let file:TFile;
    if(this.store.enabled&&!scope.startsWith(PHYSICAL_SCOPE))file=await this.store.createUntitledNote(scope);
    else {
      const path=scope.startsWith(PHYSICAL_SCOPE)?scope.slice(PHYSICAL_SCOPE.length):"";
      const folder=scope.startsWith(PHYSICAL_SCOPE)?this.app.vault.getFolderByPath(path||"/")??this.app.vault.getRoot():this.app.fileManager.getNewFileParent(this.app.workspace.getActiveFile()?.path??"","");
      file=await createPhysicalUntitled(this.app,folder);
    }
    await openCreatedNote(this.app,file,leaf);
    return file;
  }
  private restoreDaily(){
    if(this.daily&&this.daily.getDailyNote===this.dailyWrapper&&this.dailyOriginal)this.daily.getDailyNote=this.dailyOriginal;
    this.daily=undefined;this.dailyOriginal=undefined;this.dailyWrapper=undefined;
  }
  private refreshDaily=()=>{
    const daily=dailyPlugin(this.app);
    if(daily===this.daily)return;
    this.restoreDaily();
    if(!daily||typeof daily.getDailyNote!=="function")return;
    const original=daily.getDailyNote;this.daily=daily;this.dailyOriginal=original;
    this.dailyWrapper=(date)=>{
      if(!this.store.enabled)return original.call(daily,date);
      const day=date?.toDate()??new Date();
      const key=[day.getFullYear(),day.getMonth(),day.getDate()].join("/");
      const active=this.pendingDaily.get(key);if(active)return active;
      const scope=this.store.scope;
      const pending=(async()=>{
        await this.store.ready;
        const known=this.store.findDailyNote(day);
        if(known)return known;
        // Preserve the native daily note settings, templates and paths.
        // Only apply virtual membership to a file created by this call.
        const created=new Set<TFile>();
        const event=this.app.vault.on("create",f=>{if(f instanceof TFile)created.add(f);});
        try{
          const file=await original.call(daily,date);
          if(file&&created.has(file))await this.store.organizeDaily(file,day,scope);
          return file;
        }finally{this.app.vault.offref(event);}
      })();
      this.pendingDaily.set(key,pending);
      void pending.finally(()=>{if(this.pendingDaily.get(key)===pending)this.pendingDaily.delete(key);}).catch(()=>{});
      return pending;
    };
    daily.getDailyNote=this.dailyWrapper;
  };
  async getDaily(day:Date,scope=this.store.scope){
    // Calendar and dashboard share the native daily-note implementation
    // when enabled. Native custom formats and templates therefore work.
    this.refreshDaily();
    const native=this.daily;
    if(native){
      const win=window as Window&{moment?:(date:Date)=>DailyDate};
      if(win.moment){const file=await native.getDailyNote(win.moment(day));if(file)return file;throw Error(tr("Could not create the daily note. Check Daily notes settings.","无法创建日记，请检查日记插件设置。"));}
    }
    if(this.store.enabled)return this.store.dailyNote(day,scope);
    const name=[day.getFullYear(),String(day.getMonth()+1).padStart(2,"0"),String(day.getDate()).padStart(2,"0")].join("-");
    const folder=this.app.fileManager.getNewFileParent(""),path=(folder.isRoot()?"":folder.path+"/")+name+".md";
    return this.app.vault.getFileByPath(path)??await this.app.vault.create(path,"");
  }
  onunload(){
    this.restoreDaily();const manager=this.app.fileManager as FileManager;
    if(this.native&&manager.createAndOpenMarkdownFile===this.wrapper)manager.createAndOpenMarkdownFile=this.native;
    controllers.delete(this.app);
  }
}
