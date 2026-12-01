import { FuzzySuggestModal, Modal, Notice, Setting, type App } from "obsidian";
import { type CollectionRecord, type CollectionKind, type QueryRule, type Resource, type ResourceKind, defaultQuery, validTitle } from "./workspace-model";
import { WorkspaceStore } from "./workspace-store";
import { tr } from "./settings";

export function reportWorkspaceError(error:unknown){
  console.error("Compressed Obsidian: resource operation failed",error);
  new Notice(error instanceof Error?error.message:String(error));
}
export function runWorkspace(action:()=>unknown|Promise<unknown>){
  try{void Promise.resolve(action()).catch(reportWorkspaceError);}catch(error){reportWorkspaceError(error);}
}
export const kinds: [ResourceKind|"all",string,string][]=[
  ["all","All types","所有类型"],["note","Notes","笔记"],["image","Images","图片"],["video","Videos","视频"],["audio","Audio","音频"],["pdf","PDF","PDF"],["other","Other files","其他文件"]
];
export const kindLabel=(kind:string)=>{const v=kinds.find(k=>k[0]===kind);return v?tr(v[1],v[2]):kind;};

export class TextPrompt extends Modal {
  constructor(app:App,private readonly heading:string,private readonly initial:string,private readonly apply:(value:string)=>unknown|Promise<unknown>,private readonly allowEmpty=false){super(app);}
  onOpen(){
    this.setTitle(this.heading);let value=this.initial;
    const submit=()=>{
      if(!this.allowEmpty&&!validTitle(value)){new Notice(tr("Enter a valid name.","请输入有效名称。"));return;}
      this.close();runWorkspace(()=>this.apply(value.trim()));
    };
    const input=this.contentEl.createEl("input",{attr:{type:"text",placeholder:tr("Name","名称"),"aria-label":this.heading}});
    input.value=value;input.addEventListener("input",()=>value=input.value);
    input.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing){e.preventDefault();submit();}});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Apply","应用")).setCta().onClick(submit));
    input.focus();input.select();
  }
  onClose(){this.contentEl.empty();}
}
export class ConfirmPrompt extends Modal {
  constructor(app:App,private readonly heading:string,private readonly message:string,private readonly apply:()=>unknown|Promise<unknown>){super(app);}
  onOpen(){
    this.setTitle(this.heading);this.contentEl.createEl("p",{text:this.message});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>this.close()))
      .addButton(b=>b.setButtonText(tr("Confirm","确认")).setWarning().onClick(()=>{this.close();runWorkspace(this.apply);}));
  }
  onClose(){this.contentEl.empty();}
}
export class ResourcePicker extends FuzzySuggestModal<Resource>{
  constructor(private readonly store:WorkspaceStore,private readonly choose:(r:Resource)=>unknown|Promise<unknown>,private readonly onlyNotes=false){super(store.app);this.setPlaceholder(tr("Find a resource","查找资源"));}
  getItems(){return this.store.all.filter(r=>!this.onlyNotes||r.kind==="note");}
  getItemText(r:Resource){return [r.title,r.path,...(r.names||[]),...r.tags].join(" · ");}
  onChooseItem(r:Resource){runWorkspace(()=>this.choose(r));}
}
export class CollectionPicker extends FuzzySuggestModal<CollectionRecord>{
  constructor(private readonly store:WorkspaceStore,private readonly choose:(c:CollectionRecord)=>unknown|Promise<unknown>,private readonly exclude?:string){super(store.app);this.setPlaceholder(tr("Choose a virtual folder or project","选择虚拟文件夹或项目"));}
  getItems(){return this.store.listCollections().filter(c=>c.id!==this.exclude);}
  getItemText(c:CollectionRecord){return c.title+" · "+tr(c.kind,c.kind==="project"?"项目":c.kind==="query"?"查询":"文件夹");}
  onChooseItem(c:CollectionRecord){runWorkspace(()=>this.choose(c));}
}
export class CollectionEditor extends Modal {
  constructor(private readonly store:WorkspaceStore,private readonly initial?:CollectionRecord,private readonly parent?:string,private readonly done?:(c:CollectionRecord)=>void){super(store.app);}
  onOpen(){
    const original=this.initial;
    let title=original?.title||"",kind:CollectionKind=original?.kind||"folder",parent=original?.parent||this.parent||"";
    const query:QueryRule={...(original?.query||defaultQuery())};
    this.setTitle(original?tr("Edit organization","编辑组织"):tr("New folder or project","新建文件夹或项目"));
    this.modalEl.classList.add("compressed-collection-dialog");
    new Setting(this.contentEl).setName(tr("Name","名称")).addText(t=>{t.setValue(title).onChange(v=>title=v);});
    new Setting(this.contentEl).setName(tr("Kind","类型")).addDropdown(d=>d.addOption("folder",tr("Virtual folder","虚拟文件夹")).addOption("project",tr("Project","项目")).addOption("query",tr("Dynamic collection","动态集合")).setValue(kind).onChange(v=>kind=v as CollectionKind));
    new Setting(this.contentEl).setName(tr("Parent","父级")).addDropdown(d=>{
      d.addOption("",tr("Root","根级"));for(const c of this.store.listCollections())if(c.id!==original?.id)d.addOption(c.id,c.title);
      d.setValue(parent).onChange(v=>parent=v);
    });
    new Setting(this.contentEl).setName(tr("Automatic collection rules","自动收集规则")).setHeading();
    this.contentEl.createEl("p",{cls:"setting-item-description",text:tr("Resources matching every filled condition are included along with manually added resources. Leave all fields blank for a manual folder or project.","同时满足所有已填写条件的资源会自动加入，与手动加入的资源并存。文件夹或项目可留空，仅手动组织。")});
    new Setting(this.contentEl).setName(tr("Search text","搜索文字")).addText(t=>t.setValue(query.text).onChange(v=>query.text=v.trim()));
    new Setting(this.contentEl).setName(tr("Resource type","资源类型")).addDropdown(d=>{for(const [v,en,zh] of kinds)d.addOption(v,tr(en,zh));d.setValue(query.kind).onChange(v=>query.kind=v as QueryRule["kind"]);});
    new Setting(this.contentEl).setName(tr("Tag","标签")).addText(t=>t.setPlaceholder("#tag").setValue(query.tag).onChange(v=>query.tag=v.trim()));
    new Setting(this.contentEl).setName(tr("Property","属性名")).addText(t=>t.setPlaceholder("status").setValue(query.property).onChange(v=>query.property=v.trim()));
    new Setting(this.contentEl).setName(tr("Property contains","属性包含")).addText(t=>t.setValue(query.value).onChange(v=>query.value=v.trim()));
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Save","保存")).setCta().onClick(()=>{
      if(!validTitle(title)){new Notice(tr("Enter a valid name.","请输入有效名称。"));return;}
      runWorkspace(async()=>{
        const c=original?this.store.updateCollection(original.id,{title:title.trim(),kind,parent:parent||undefined,query}):this.store.createCollection(title,kind,parent||undefined);
        const saved=original?c:this.store.updateCollection(c.id,{query});
        await this.store.flush();this.close();this.done?.(saved);
      });
    }));
  }
  onClose(){this.contentEl.empty();}
}
