import {App,MarkdownView,TFile,TFolder} from "obsidian";
import {AGENT_MAX_NOTE_BYTES,AGENT_MAX_CONTEXT,AGENT_MAX_FILES,safeAgentPath,type AgentNote,type AgentNoteRef,type AgentChange} from "./agent-config";
import {workspaceStore,collectionId} from "./workspace-store";
import {isMetadata,virtualCollectionPath,WORKSPACE_ROOT} from "./workspace-model";
import {mergeNoteText} from "./sync-text";
import {tr} from "./settings";

type EditAccess="ordinary"|"collaboration"|"protected";
type ApplyEditor=(view:MarkdownView,before:string,after:string)=>boolean;
const size=(value:string)=>new TextEncoder().encode(value).byteLength;
const conflict=()=>Error(tr("The note has overlapping changes. Nothing was overwritten. Review the current note and the proposed change.","笔记出现重叠修改，未覆盖原内容。请核对当前笔记和智能体的修改。"));
export class AgentVault{
  constructor(readonly app:App,private access:(path:string)=>Promise<EditAccess>,private edit:ApplyEditor){}
  allowed(file:TFile){return file.extension.toLowerCase()==="md"&&this.safe(file.path);}
  private safe(path:string){return safeAgentPath(path)&&!isMetadata(path)&&path!==this.app.vault.configDir&&!path.startsWith(this.app.vault.configDir+"/");}
  reference(file:TFile):AgentNoteRef{
    if(!this.allowed(file))throw Error(tr("Only ordinary Markdown notes may be shared.","仅允许共享普通 Markdown 笔记。"));
    const store=workspaceStore(this.app),resource=store?.resourceFor(file);
    const virtual=store?.enabled&&resource?virtualCollectionPath(resource,store.listCollections(),collectionId(store.scope),store.references(resource.id)):[];
    return {path:file.path,title:store?.titleFor(file)||file.basename,resourceId:resource?.id||"",virtualPath:virtual.join(" / ")};
  }
  resolve(ref:Pick<AgentNoteRef,"path"|"resourceId">){
    if(!this.safe(ref.path))throw Error("Invalid shared note path");
    const store=workspaceStore(this.app);
    const file=ref.resourceId&&store?store.fileFor(ref.resourceId):this.app.vault.getFileByPath(ref.path);
    if(!file||!this.allowed(file)||ref.resourceId&&store?.resourceFor(file).id!==ref.resourceId)throw Error(tr("The shared note is missing or has a different identity: ","共享笔记已丢失或身份不一致：")+ref.path);
    return file;
  }
  private views(file:TFile){
    return this.app.workspace.getLeavesOfType("markdown").map(leaf=>leaf.view).filter((view):view is MarkdownView=>view instanceof MarkdownView&&view.file===file&&view.getMode()==="source");
  }
  async read(file:TFile){
    if(!this.allowed(file))throw Error("Invalid note");
    const views=this.views(file);
    if(views.length>1)throw Error(tr("Close duplicate editing panes before sharing this note.","共享前请关闭此笔记的重复编辑窗格。"));
    const text=views[0]?.editor.getValue()??await this.app.vault.read(file);
    if(size(text)>AGENT_MAX_NOTE_BYTES)throw Error(tr("A shared note exceeds 256 KiB: ","共享笔记超过 256 KiB：")+file.path);
    return text;
  }
  async snapshot(refs:AgentNoteRef[]){
    if(refs.length>AGENT_MAX_FILES)throw Error(tr("At most 64 notes can be shared in a session.","每个会话最多共享 64 篇笔记。"));
    const out:AgentNote[]=[];let total=0;
    for(const ref of refs){
      const file=this.resolve(ref),text=await this.read(file);
      total+=size(text);if(total>AGENT_MAX_CONTEXT)throw Error(tr("Shared notes exceed 2 MiB.","共享笔记总量超过 2 MiB。"));
      out.push({...ref,title:this.reference(file).title,resourceId:ref.resourceId||this.reference(file).resourceId,text});
    }
    return out;
  }
  async apply(change:AgentChange){
    if(!this.safe(change.path)||typeof change.next!=="string"||size(change.next)>AGENT_MAX_NOTE_BYTES||change.base!==null&&(typeof change.base!=="string"||size(change.base)>AGENT_MAX_NOTE_BYTES))throw Error(tr("Unsafe or unsupported change. Deletions cannot be applied.","不安全或不支持的修改。不允许直接应用删除操作。"));
    if(change.base===null){
      if(change.resourceId||change.path.startsWith(WORKSPACE_ROOT+"/"))throw Error(tr("New notes cannot target the workspace's internal storage.","新笔记不能写入工作台内部存储路径。"));
      const existing=this.app.vault.getAbstractFileByPath(change.path);
      if(existing instanceof TFile&&await this.read(existing)===change.next)return {merged:false,file:existing};
      if(existing)throw conflict();
      const parts=change.path.split("/");parts.pop();let dir="";
      for(const part of parts){
        dir+=(dir?"/":"")+part;
        const found=this.app.vault.getAbstractFileByPath(dir);
        if(found&&!(found instanceof TFolder))throw conflict();
        if(!found)await this.app.vault.createFolder(dir);
      }
      if(await this.access(change.path)!=="ordinary")throw conflict();
      const file=await this.app.vault.create(change.path,change.next);
      return {merged:false,file};
    }
    const file=this.resolve(change),mode=await this.access(file.path);
    if(mode==="protected")throw Error(tr("This note has interrupted or connecting collaboration. Reconnect before applying agent changes.","此笔记处于协作中断保护或连接状态，请先恢复协作。"));
    const local=await this.read(file);
    if(local===change.next)return {merged:false,file};
    const next=mergeNoteText(change.base,local,change.next,false);
    if(next===undefined)throw conflict();
    const merged=local!==change.base;
    if(next===local)return {merged,file};
    const views=this.views(file);
    if(views.length>1)throw conflict();
    if(views[0]){
      const view=views[0];
      // The existing editor is the single writer. In a live room it
      // publishes the edit through Lexical/Yjs, not through a file overwrite.
      if(view.editor.getValue()!==local||!this.edit(view,local,next))throw Error(tr("The editor is busy or the edit cannot be safely represented. Finish input or leave unsupported rich-text mode and retry.","编辑器正在输入或无法安全表示此修改。请结束输入，或退出不支持的富文本模式后重试。"));
      try{await view.save();}catch(error){throw Error(tr("Change reached the editor, but saving failed. Check the note before retrying: ","修改已进入编辑器，但保存失败。重试前请核对笔记：")+String(error));}
      return {merged,file};
    }
    if(mode!=="ordinary"||await this.access(file.path)!=="ordinary")throw conflict();
    let applied=false;
    await this.app.vault.process(file,raw=>{
      if(raw!==local||this.views(file).length||file!==this.app.vault.getFileByPath(file.path))return raw;
      applied=true;return next;
    });
    if(!applied)throw conflict();
    return {merged,file};
  }
}
