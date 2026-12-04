import {Notice,setIcon,type TFile} from "obsidian";
import {InlinePanel} from "./inline-panel";
import {WorkspaceStore} from "./workspace-store";
import {tagValues,sourceTags,propertySourceTags} from "./workspace-tags";
import {tr} from "./settings";

export class NoteTagsPanel extends InlinePanel{
  constructor(private store:WorkspaceStore,private file:TFile,surface:"workspace"|"editor"="editor"){super(store.app,surface);}
  private unsubscribe?:()=>void;
  private busy=false;
  onOpen(){
    const r=this.store.resourceFor(this.file),id=r.id;
    this.setTitle(tr("Edit note tags","编辑笔记标签"));
    this.contentEl.createEl("p",{text:this.store.titleFor(this.file),cls:"setting-item-description"});
    const tags=this.contentEl.createDiv({cls:"cw-note-tags-list"});
    const controls=this.contentEl.createDiv({cls:"cw-global-search-input"});
    const input=controls.createEl("input",{type:"text",placeholder:tr("Enter a new tag","输入新标签"),attr:{"aria-label":tr("New tag","新标签"),autocapitalize:"none",enterkeyhint:"done"}});
    input.spellcheck=false;
    const add=controls.createEl("button",{text:tr("Add","添加"),attr:{type:"button"}});
    this.contentEl.createEl("p",{cls:"setting-item-description",text:tr("Property tags can be removed here. Tags in the note body are edited in the text.","可在此移除属性标签；正文中的标签在正文中编辑。")});
    const suggestions=this.contentEl.createDiv({cls:"cw-note-tags-suggestions"});
    let composing=false,refreshGeneration=0;
    const syncButtons=()=>{add.disabled=this.busy||this.store.storageBlocked;for(const button of tags.querySelectorAll("button"))button.disabled=add.disabled;for(const button of suggestions.querySelectorAll("button"))button.disabled=add.disabled;};
    const mutate=async(tag:string,remove:boolean)=>{
      if(this.busy||this.store.storageBlocked)return;
      this.busy=true;syncButtons();
      try{
        if(remove)await this.store.removeTag(id,tag);else await this.store.addTag(id,tag);
        if(!remove)input.value="";
      }catch(e){new Notice(e instanceof Error?e.message:String(e),6000);}
      finally{this.busy=false;syncButtons();await refresh();}
    };
    const submit=()=>{if(!composing){const tag=input.value.trim();if(tag)void mutate(tag,false);}};
    add.onclick=submit;input.addEventListener("compositionstart",()=>{composing=true;});input.addEventListener("compositionend",()=>{composing=false;renderSuggestions();});
    input.addEventListener("keydown",e=>{e.stopPropagation();if(e.key==="Enter"&&!e.isComposing&&!composing){e.preventDefault();submit();}});
    input.addEventListener("input",e=>{if(!composing&&!(e as InputEvent).isComposing)renderSuggestions();});
    const renderSuggestions=()=>{
      suggestions.empty();const prefix=input.value.trim().replace(/^#/,"").toLocaleLowerCase(),current=new Set(this.store.resourceFor(this.file).tags.map(t=>t.toLocaleLowerCase()));
      for(const tag of this.store.tags().filter(t=>!current.has(t.toLocaleLowerCase())&&t.slice(1).toLocaleLowerCase().includes(prefix)).slice(0,20)){
        const button=suggestions.createEl("button",{text:tag,attr:{type:"button"}});button.disabled=this.busy||this.store.storageBlocked;button.onclick=()=>void mutate(tag,false);
      }
    };
    const refresh=async()=>{
      if(!this.modalEl.isConnected)return;
      const file=this.store.fileFor(id);if(!file){tags.setText(tr("Note no longer exists.","笔记已不存在。"));add.disabled=true;return;}
      const generation=++refreshGeneration;
      const resource=this.store.resourceFor(file);
      let propertyTags=tagValues(resource.properties.tags,resource.properties.tag),allTags=resource.tags;
      try{const source=await this.app.vault.read(file);propertyTags=propertySourceTags(source);allTags=sourceTags(source);}catch{/* A stale cache is read-only fallback. */}
      if(generation!==refreshGeneration||!this.modalEl.isConnected)return;
      const editable=new Set(propertyTags.map(t=>t.toLocaleLowerCase()));
      tags.empty();
      for(const tag of new Set([...allTags,...propertyTags])){
        const chip=tags.createSpan({cls:"cw-note-tag-chip"});chip.createSpan({text:tag});
        if(editable.has(tag.toLocaleLowerCase())){
          const button=chip.createEl("button",{cls:"clickable-icon",attr:{type:"button","aria-label":tr("Remove tag ","移除标签 ")+tag}});setIcon(button,"x");button.disabled=this.busy||this.store.storageBlocked;button.onclick=()=>void mutate(tag,true);
        }
      }
      if(!tags.childElementCount)tags.createSpan({text:tr("No tags","尚无标签")});
      renderSuggestions();syncButtons();
    };
    this.unsubscribe=this.store.subscribe(()=>void refresh());
    void refresh();
  }
  onClose(){this.unsubscribe?.();this.unsubscribe=undefined;this.contentEl.empty();}
}
