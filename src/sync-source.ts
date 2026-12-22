import {scheduleTimeout} from "./runtime-timers.ts";
import {TFile,TFolder,MarkdownView,type App} from "obsidian";
import {allowedConfig,decodeText,INDEX_KEY,defaultLimits,limitBytes,MAX_ENTRIES,portablePath,sha256,validKey} from "./sync-model";
import {type Source,type Scope,type FileStamp,type Mutation} from "./sync-engine";
import type {Entry} from "./sync-model";
import {readIndex,SYNC_RECOVERY_ROOT} from "./workspace-model";
import {mergeWorkspaceIndex} from "./sync-index";
import {PluginProfiles} from "./sync-plugins";
import {pluginKey} from "./sync-plugin-model";
import type {WorkspaceStore} from "./workspace-store";
const yieldNow=()=>new Promise<void>(r=>scheduleTimeout(r,0));
// Native auxiliary panels track the active file in their view state but
// never own an editable Markdown buffer. They must not fence file updates.
const passiveViews=new Set(["backlink","outgoing-link","outline"]);
/** Native vault events and writes, not filesystem Node APIs: works on mobile. */
export class ObsidianSyncSource implements Source{
  readonly profiles:PluginProfiles;
  constructor(readonly app:App,private workspace:()=>WorkspaceStore|undefined,private check:()=>void,approval:()=>{ids:string[];data:boolean},
    private editOpen:(view:MarkdownView,previous:string,next:string)=>boolean,private fileLimit:()=>number=()=>limitBytes(defaultLimits.maxFileMiB),private checkDisposed:()=>void=check){
    this.profiles=new PluginProfiles(app,approval,check);
  }
  private get adapter(){return this.app.vault.adapter;}
  private async preserveRemoved(file:TFile|TFolder){
    // This is a recoverable move, not interactive deletion. The hidden
    // destination is excluded from sync and retains the original content.
    const original=file.path,root=SYNC_RECOVERY_ROOT+"/"+crypto.randomUUID();
    const target=root+"/"+original;
    await this.ensureFolder(target.slice(0,target.lastIndexOf("/")),true);
    this.check();
    if(file.path!==original||this.app.vault.getAbstractFileByPath(original)!==file)throw Error("File moved during recovery");
    await this.app.vault.rename(file,target);
  }
  physical(key:string){
    if(!validKey(key,true))throw Error("Invalid vault path: "+key);
    const physical=key.startsWith("vault/")?key.slice(6):this.app.vault.configDir+"/"+key.slice(7);
    if(key.startsWith("vault/")&&(physical===this.app.vault.configDir||physical.startsWith(this.app.vault.configDir+"/")))throw Error("Cannot write vault data inside configuration directory");
    return physical;
  }
  async flush(){
    const views:MarkdownView[]=[];
    for(const leaf of this.app.workspace.getLeavesOfType("markdown"))if(leaf.view instanceof MarkdownView&&leaf.view.file&&leaf.view.getMode()==="source")views.push(leaf.view);
    for(const view of views){this.check();await view.save();}
    await this.workspace()?.flush();
  }
  async flushFile(key:string){
    const target=this.physical(key),views:MarkdownView[]=[];
    for(const leaf of this.app.workspace.getLeavesOfType("markdown"))if(leaf.view instanceof MarkdownView&&leaf.view.file?.path===target&&leaf.view.getMode()==="source")views.push(leaf.view);
    for(const view of views){this.checkDisposed();await view.save();}
  }
  async listChanges(scope:Scope,paths:readonly string[]){
    const files=paths.filter(k=>k.startsWith("vault/")).map(k=>this.app.vault.getFileByPath(k.slice(6))).filter((f):f is TFile=>!!f);
    return this.enumerate(scope,files);
  }
  async list(scope:Scope){return this.enumerate(scope,this.app.vault.getFiles());}
  private async enumerate(scope:Scope,files:TFile[]){
    const out:FileStamp[]=[];
    // Reuse the host's in-memory file metadata. No stat/read on unchanged
    // ordinary files, and yield regularly even with a very large vault.
    for(let i=0;i<files.length;i++){
      this.check();const f=files[i]!;
      if(f.path!==this.app.vault.configDir&&!f.path.startsWith(this.app.vault.configDir+"/")&&!f.path.split("/").some(p=>p.startsWith("."))){
        if(!portablePath(f.path))throw Error("Non-portable filename: "+f.path);
        const id=f.path==="Compressed Workspace/index.json"?undefined:this.workspace()?.resourceAt(f.path)?.id;
        out.push({path:"vault/"+f.path,mtime:f.stat.mtime,size:f.stat.size,...(id?{id}:{})});
      }
      if(i%128===0)await yieldNow();
    }
    if(scope.config){
      const root=this.app.vault.configDir;
      const statFile=async(relative:string)=>{
        this.check();if(!allowedConfig(relative,scope.plugins))return;
        const s=await this.adapter.stat(root+"/"+relative);
        if(s?.type==="file")out.push({path:"config/"+relative,mtime:s.mtime,size:s.size});
      };
      for(const f of ["app.json","appearance.json","hotkeys.json","core-plugins.json","core-plugins-migration.json",...(scope.plugins?["community-plugins.json"]:[])])await statFile(f);
      const walk=async(relative:string,depth=0)=>{
        this.check();if(depth>24||out.length>MAX_ENTRIES)throw Error("Configuration directory exceeds backup limits");
        const folder=root+"/"+relative;
        if((await this.adapter.stat(folder))?.type!=="folder")return;
        const list=await this.adapter.list(folder);
        for(const path of list.files)if(path.startsWith(root+"/"))await statFile(path.slice(root.length+1));
        for(const path of list.folders)if(path.startsWith(root+"/"))await walk(path.slice(root.length+1),depth+1);
      };
      for(const f of ["themes","snippets"])await walk(f);
      if(scope.plugins){
        // Do not recurse through plugin caches, dependencies or our own store.
        const dir=root+"/plugins";
        if((await this.adapter.stat(dir))?.type==="folder")for(const folder of (await this.adapter.list(dir)).folders){
          const id=folder.slice(dir.length+1);
          if(!/^[a-zA-Z0-9_-]+$/.test(id)||id==="compressed-obsidian")continue;
          for(const name of ["manifest.json","main.js","styles.css","data.json"])await statFile("plugins/"+id+"/"+name);
        }
      }
    }
    if(scope.profiles?.length)out.push(...await this.profiles.list(scope));
    return out;
  }
  async read(key:string,ignoreCancel=false){
    if(pluginKey(key))return this.profiles.read(key);
    const path=this.physical(key);
    for(let attempt=0;attempt<3;attempt++){
      if(ignoreCancel)this.checkDisposed();else this.check();
      const before=await this.adapter.stat(path);
      if(before?.type!=="file")throw Error("File disappeared during scan: "+key);
      if(before.size>this.fileLimit())throw Error("File exceeds configured limit: "+key);
      const bytes=await this.adapter.readBinary(path),after=await this.adapter.stat(path);
      if(after?.type==="file"&&before.mtime===after.mtime&&before.size===after.size&&bytes.byteLength===after.size)return {bytes,mtime:after.mtime,size:after.size};
      await yieldNow();
    }
    throw Error("File is changing during scan: "+key);
  }
  private open(path:string){
    let found=false;
    this.app.workspace.iterateAllLeaves(leaf=>{
      // An unloaded tab or a missing-file placeholder cannot own editable
      // bytes. In particular, restoring a mobile layout must not fence a
      // file that has not been downloaded yet.
      if(leaf.isDeferred||passiveViews.has(leaf.view.getViewType())||leaf.getViewState()?.state?.file!==path)return;
      if(leaf.view instanceof MarkdownView&&leaf.view.file?.path!==path)return;
      if(!this.app.vault.getFileByPath(path))return;
      found=true;
    });
    return found;
  }
  private async ensureFolder(path:string,config:boolean){
    if(!path)return;
    this.check();
    if(config){
      const stat=await this.adapter.stat(path);if(stat?.type==="folder")return;if(stat)throw Error("Parent path occupied: "+path);
      await this.ensureFolder(path.slice(0,Math.max(0,path.lastIndexOf("/"))),true);
      try{await this.adapter.mkdir(path);}catch(e){if((await this.adapter.stat(path))?.type!=="folder")throw e;}
    }else{
      const vault=this.app.vault,existing=vault.getAbstractFileByPath(path);
      if(existing instanceof TFolder)return;if(existing)throw Error("Parent path occupied: "+path);
      await this.ensureFolder(path.slice(0,Math.max(0,path.lastIndexOf("/"))),false);
      try{await vault.createFolder(path);}catch(e){if(!(vault.getAbstractFileByPath(path) instanceof TFolder))throw e;}
    }
  }
  canApplyGroup(paths:readonly string[]){return paths.every(path=>!path.startsWith("vault/")||!this.open(this.physical(path)));}
  async move(old:Entry,target:Entry,data:ArrayBuffer){
    const from=this.physical(old.path),to=this.physical(target.path),vault=this.app.vault;
    if(!old.path.startsWith("vault/")||!target.path.startsWith("vault/")||old.path===INDEX_KEY||target.path===INDEX_KEY)return false;
    const caseOnly=from!==to&&from.normalize("NFC").toLowerCase()===to.normalize("NFC").toLowerCase();
    const occupied=async()=>!!vault.getAbstractFileByPath(to)||!caseOnly&&await this.adapter.exists(to);
    if(this.open(from)||this.open(to)||await occupied())return false;
    const file=vault.getFileByPath(from);if(!file)return false;
    if(await sha256((await this.read(old.path)).bytes)!==old.hash)return false;
    if(data.byteLength!==target.size||await sha256(data)!==target.hash)throw Error("Incoming rename content verification failed");
    await this.ensureFolder(to.slice(0,Math.max(0,to.lastIndexOf("/"))),false);
    this.check();if(this.open(from)||this.open(to)||await occupied())return false;
    if(await sha256((await this.read(old.path)).bytes)!==old.hash)return false;
    // Native rename preserves TFile identity, and performs the host's link
    // rewrite policy. Incoming link edits subsequently compare their actual
    // current bytes. Never create a second Markdown file for a move.
    await this.app.fileManager.renameFile(file,to);
    if(vault.getFileByPath(to)!==file||vault.getFileByPath(from))throw Error("Host did not complete rename");
    if(old.hash!==target.hash){
      const applied=await this.apply({path:target.path,expected:{...old,path:target.path},target,data});
      if(!applied)throw Error("Renamed file content changed; inspect the new path before retrying");
    }
    return true;
  }
  private noteViews(path:string){
    const views:MarkdownView[]=[];let unknown=false;
    this.app.workspace.iterateAllLeaves(leaf=>{
      if(leaf.getViewState()?.state?.file!==path||leaf.isDeferred||passiveViews.has(leaf.view.getViewType()))return;
      if(leaf.view instanceof MarkdownView&&leaf.view.file?.path===path)views.push(leaf.view);
      else unknown=true;
    });
    return {views,unknown};
  }
  private async applyOpenNote(path:string,key:string,expected:Entry,target:Entry,data:ArrayBuffer){
    const file=this.app.vault.getFileByPath(path);
    if(!file||file.extension.toLowerCase()!=="md")return false;
    const current=await this.read(key),hash=await sha256(current.bytes);
    if(hash===target.hash)return true;
    if(hash!==expected.hash)return false;
    const normalize=(text:string)=>text.replace(/\r\n?/g,"\n");
    const previous=normalize(decodeText(current.bytes)),incoming=decodeText(data),next=normalize(incoming);
    if(next.includes("\0")||previous.includes("\0"))return false;
    const currentViews=this.noteViews(path);
    if(currentViews.unknown)return false;
    const open=currentViews.views.filter(view=>view.getMode()==="source");
    if(open.length===0){
      // Reading mode may be displayed in multiple panes. A native process
      // notification refreshes those views, with a final CAS against disk.
      // If an editable pane appears before the write, defer instead.
      let applied=false;
      const oldText=decodeText(current.bytes);
      await this.app.vault.process(file,raw=>{
        this.check();
        const latest=this.noteViews(path);
        if(raw!==oldText||latest.unknown||latest.views.some(view=>view.getMode()!=="preview"))return raw;
        applied=true;return incoming;
      });
      if(!applied)return false;
      return await sha256((await this.read(key)).bytes)===target.hash;
    }
    if(open.length!==1)return false;
    const view=open[0]!;
    this.check();
    if(!this.editOpen(view,previous,next))return false;
    // The editor has integrated the patch synchronously. If the user keeps
    // typing during the save, the subsequent edit must remain dirty.
    await view.save();
    const editing=()=>view.file===file&&view.getMode()==="source";
    if(editing()&&view.editor.getValue()!==next)return true;
    const written=await this.read(key);
    if(await sha256(written.bytes)===target.hash)return true;
    const writtenText=decodeText(written.bytes);
    if(incoming!==next&&writtenText===next){
      await this.app.vault.process(file,raw=>raw===writtenText&&editing()&&view.editor.getValue()===next?incoming:raw);
      if(editing()&&view.editor.getValue()!==next)return true;
      if(await sha256((await this.read(key)).bytes)===target.hash)return true;
    }
    if(editing()&&view.editor.getValue()!==next)return true;
    throw Error("Editor save verification failed");
  }
  async apply(change:Mutation){
    if(pluginKey(change.path))return this.profiles.apply(change);
    const {path:key,expected,target,data}=change,path=this.physical(key),config=key.startsWith("config/"),vault=this.app.vault;
    if(target&&(!data||target.path!==key||target.size!==data.byteLength||await sha256(data)!==target.hash))throw Error("Incoming file verification failed");
    if(!target&&key===INDEX_KEY)throw Error("Cannot delete the workspace index by sync");
    if(!config&&this.open(path)){
      if(change.refreshOpen&&target&&expected&&data&&key!==INDEX_KEY&&Math.max(target.size,expected.size)<=1024*1024)
        return this.applyOpenNote(path,key,expected,target,data);
      return false;
    }
    if(key===INDEX_KEY){
      if(!data)throw Error("Missing index");const incoming=decodeText(data);readIndex(incoming);await this.flush();
      const store=this.workspace();
      if(store){
        const file=vault.getFileByPath(path),current=file?await this.read(key):undefined;
        const actual=current?await sha256(current.bytes):undefined;
        if(actual===target?.hash)return true;
        const previous=current?decodeText(current.bytes):undefined;
        let raw=incoming;
        if(change.mergeIndex&&previous!==undefined&&change.indexBase){
          // The baseline may differ from captured local bytes if both
          // devices edited the index, or if rename events generated a patch.
          const base=decodeText(change.indexBase);
          if(previous!==base){
            const result=mergeWorkspaceIndex(base,previous,incoming);
            if(result.text===undefined)return false;
            raw=result.text;
          }
        }else if(actual!==expected?.hash)return false;
        this.check();
        return store.replaceIndexFromBackup(raw,previous);
      }
    }
    this.check();
    let before=await this.adapter.stat(path);
    if(!expected&&target&&change.replaceEmptyFolder&&before?.type==="folder"&&!config){
      const folder=vault.getAbstractFileByPath(path),children=await this.adapter.list(path);
      if(!(folder instanceof TFolder)||folder.children.length||children.files.length||children.folders.length)return false;
      // Atomic rename retains the folder even if a concurrent hidden file
      // appears after the emptiness check. Never permanently delete on sync.
      this.check();await this.preserveRemoved(folder);before=await this.adapter.stat(path);
      if(before)return false;
    }
    let old:ArrayBuffer|undefined;
    if(expected){
      if(before?.type!=="file")return false;
      const current=await this.read(key);old=current.bytes;
      const hash=await sha256(old);
      if(target&&hash===target.hash&&current.size===target.size)return true;
      if(hash!==expected.hash)return false;
    }else if(before){
      if(target&&before.type==="file"&&before.size===target.size&&await sha256((await this.read(key)).bytes)===target.hash)return true;
      return false;
    }
    if(!config&&this.open(path))return false;
    this.check();
    if(!target){
      if(!expected)return true;
      if(config){await this.adapter.trashLocal(path);}
      else {const file=vault.getFileByPath(path);if(!file)return false;
        await this.preserveRemoved(file);}

      return true;
    }
    if(!data)throw Error("Missing data");
    if(!expected)await this.ensureFolder(path.slice(0,Math.max(0,path.lastIndexOf("/"))),config);
    this.check();
    if(!config&&this.open(path))return false;
    if(config){
      // Config files may be rewritten by Obsidian on close; restore is
      // explicit and requires a restart. No plugin is loaded or enabled here.
      if(!expected&&await this.adapter.exists(path))return false;
      if(expected&&old&&/\.(json|css)$/i.test(path)){
        const previous=decodeText(old),next=decodeText(data);
        await this.adapter.process(path,raw=>{if(raw!==previous)throw Error("Configuration changed during restore");return next;});
      }else await this.adapter.writeBinary(path,data);
    }else if(!expected)await vault.createBinary(path,data);
    else{
      const file=vault.getFileByPath(path);if(!file)return false;
      if(/\.(md|json|canvas|base|link|txt|csv|css|svg)$/i.test(path)&&old){
        let previous:string|undefined,next:string|undefined;
        try{previous=decodeText(old);next=decodeText(data);}catch{/* preserve binary encoding */}
        if(previous!==undefined&&next!==undefined){
          await vault.process(file,raw=>{if(raw!==previous)throw Error("File changed during sync");return next;});
        }else await vault.modifyBinary(file,data);
      }else await vault.modifyBinary(file,data);
    }
    // Confirm byte-for-byte after the host writes; encoding surprises must
    // not be acknowledged as successfully synchronized.
    const written=await this.read(key);
    if(await sha256(written.bytes)!==target.hash)throw Error("Host write verification failed");
    return true;
  }
}
