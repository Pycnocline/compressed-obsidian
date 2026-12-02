import { InlinePanel, InlinePicker } from "./inline-panel";
import { getIconIds, setIcon, Notice, Setting, type App } from "obsidian";
import { type Appearance, type CollectionRecord, type CollectionKind, type QueryRule, type Resource, type ResourceKind, defaultQuery, validTitle } from "./workspace-model";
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

export class ConfirmPrompt extends InlinePanel {
  constructor(app:App,private readonly heading:string,private readonly message:string,private readonly apply:()=>unknown|Promise<unknown>){super(app);}
  onOpen(){
    this.setTitle(this.heading);this.contentEl.createEl("p",{text:this.message});
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Cancel","取消")).onClick(()=>this.close()))
      .addButton(b=>b.setButtonText(tr("Confirm","确认")).setWarning().onClick(()=>{this.close();runWorkspace(this.apply);}));
  }
  onClose(){this.contentEl.empty();}
}
export class ResourcePicker extends InlinePicker<Resource>{
  constructor(private readonly store:WorkspaceStore,private readonly choose:(r:Resource)=>unknown|Promise<unknown>,private readonly onlyNotes=false){super(store.app);this.setPlaceholder(tr("Find a resource","查找资源"));}
  getItems(){return this.store.all.filter(r=>!r.archived&&(!this.onlyNotes||r.kind==="note"));}
  getItemText(r:Resource){return [r.title,r.path,...(r.names||[]),...r.tags].join(" · ");}
  onChooseItem(r:Resource){runWorkspace(()=>this.choose(r));}
}
export class CollectionPicker extends InlinePicker<CollectionRecord>{
  constructor(private readonly store:WorkspaceStore,private readonly choose:(c:CollectionRecord)=>unknown|Promise<unknown>,private readonly exclude?:string){super(store.app);this.setPlaceholder(tr("Choose a virtual folder or project","选择虚拟文件夹或项目"));}
  getItems(){return this.store.listCollections().filter(c=>c.id!==this.exclude);}
  getItemText(c:CollectionRecord){return c.title+" · "+tr(c.kind,c.kind==="project"?"项目":c.kind==="query"?"查询":"文件夹");}
  onChooseItem(c:CollectionRecord){runWorkspace(()=>this.choose(c));}
}
export class CollectionEditor extends InlinePanel {
  constructor(private readonly store:WorkspaceStore,private readonly initial?:CollectionRecord,private readonly parent?:string,private readonly done?:(c:CollectionRecord)=>void){super(store.app);}
  onOpen(){
    const original=this.initial;
    let title=original?.title||"",kind:CollectionKind=original?.kind||"folder",parent=original?.parent||this.parent||"";
    const query:QueryRule={...(original?.query||defaultQuery())};
    this.setTitle(original?tr("Edit organization","编辑组织"):tr("New folder or project","新建文件夹或项目"));
    this.modalEl.classList.add("compressed-collection-dialog");
    new Setting(this.contentEl).setName(tr("Name","名称")).addText(t=>{t.setValue(title).onChange(v=>title=v);});
    const description=()=>kind==="project"?tr("A work context with goals, status, due date, checklist, plan and saved sessions.","包含目标、状态、截止日期、任务清单、计划和编辑器会话的工作上下文。"):kind==="query"?tr("Collect resources using matching rules.","按规则自动收集资源。"):tr("Organize and browse shared resources without moving files.","组织和浏览共享资源，不移动真实文件。");
    const kindSetting=new Setting(this.contentEl).setName(tr("Kind","类型")).setDesc(description());
    kindSetting.addDropdown(d=>d.addOption("folder",tr("Virtual folder","虚拟文件夹")).addOption("project",tr("Project","项目")).addOption("query",tr("Dynamic collection","动态集合")).setValue(kind).onChange(v=>{kind=v as CollectionKind;kindSetting.setDesc(description());}));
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

export class AppearancePanel extends InlinePanel {
  constructor(app:App,private title:string,private initial:Appearance,private apply:(value:Appearance)=>unknown|Promise<unknown>){super(app);}
  onOpen(){
    this.setTitle(this.title);
    let icon=this.initial.icon||"",color=this.initial.color||"",backgroundColor=this.initial.backgroundColor||"";
    const sample=this.contentEl.createDiv({cls:"cw-appearance-sample"});
    const preview=()=>{sample.empty();const image=sample.createSpan();setIcon(image,icon||"folder");sample.style.color=color||"";sample.style.backgroundColor=backgroundColor||"";image.style.color=color||"";sample.createSpan({text:this.title});};
    const palette=["#64748b","#ef4444","#f97316","#eab308","#22c55e","#14b8a6","#3b82f6","#8b5cf6","#ec4899"];
    const paletteField=(background:boolean)=>{
      const label=background?tr("Background color","背景颜色"):tr("Icon and text color","图标与文字颜色");
      new Setting(this.contentEl).setName(label).setHeading();
      const colors=this.contentEl.createDiv({cls:"cw-swatches",attr:{"aria-label":label}});
      const current=()=>background?backgroundColor:color;
      const set=(value:string)=>{if(background)backgroundColor=value;else color=value;refresh();preview();};
      const refresh=()=>{
        colors.empty();for(const value of ["",...palette]){
          const button=colors.createEl("button",{cls:"cw-swatch"+(value===current()?" is-selected":""),attr:{type:"button","aria-label":background?(value?"Background "+value:tr("Default background","默认背景")):value||tr("Default color","默认颜色")}});
          button.style.setProperty("--cw-swatch",value||"var(--background-modifier-border)");button.onclick=()=>set(value);if(value===current())setIcon(button,"check");
        }
      };
      refresh();new Setting(this.contentEl).setName(background?tr("Custom background","自定义背景"):tr("Custom color","自定义颜色")).addColorPicker(p=>p.setValue(current()||"#64748b").onChange(set));
    };
    paletteField(false);paletteField(true);
    const search=this.contentEl.createEl("input",{cls:"cw-picker-search",attr:{type:"search",placeholder:tr("Search icons","搜索图标")}});
    const icons=this.contentEl.createDiv({cls:"cw-icon-grid"});
    const all=getIconIds();let limit=160;
    const render=()=>{icons.empty();const query=search.value.toLowerCase().trim();const preferred=["folder","briefcase-business","book-open","graduation-cap","plane","star","heart","file-text","image","calendar","archive","tag","list-checks","code","music","camera","globe","home","bookmark","library","layers","database","circle","sparkles","gamepad-2","shopping-cart","wallet","settings","terminal","cloud","pen-tool"];
      const filtered=[...new Set([...preferred,...all])].filter(x=>!query||x.includes(query));
      const none=icons.createEl("button",{attr:{type:"button","aria-label":tr("Default icon","默认图标")},cls:!icon?"is-selected":""});setIcon(none,"circle-slash");none.onclick=()=>{icon="";render();preview();};
      for(const name of filtered.slice(0,limit)){const button=icons.createEl("button",{attr:{type:"button","aria-label":name,title:name},cls:name===icon?"is-selected":""});setIcon(button,name);button.onclick=()=>{icon=name;render();preview();};}
      if(filtered.length>limit){const button=icons.createEl("button",{text:tr("More","更多")});button.onclick=()=>{limit+=160;render();};}
    };
    search.oninput=()=>{limit=160;render();};render();preview();
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Apply","应用")).setCta().onClick(()=>{runWorkspace(async()=>{await this.apply({icon:icon||undefined,color:color||undefined,backgroundColor:backgroundColor||undefined});this.close();});}));
  }
}
export class ViewOptionsPanel extends InlinePanel {
  constructor(private store:WorkspaceStore,private scope:string){super(store.app);}
  onOpen(){
    this.setTitle(tr("View preferences","视图偏好"));
    const update=(patch:Partial<import("./workspace-model").ViewConfig>)=>this.store.setView(this.scope,patch);
    const v=this.store.view(this.scope);
    for(const [key,label] of [["showDate",tr("Dates","日期")],["showTags",tr("Tags","标签")],["showImages",tr("Feature images","特色图片")],["descendants",tr("Include subfolders","包含子组织")],["showHidden",tr("Show hidden resources","显示隐藏资源")]] as const)new Setting(this.contentEl).setName(label).addToggle(t=>t.setValue(v[key]).onChange(value=>update({[key]:value})));
    const lines=new Setting(this.contentEl).setName(tr("Preview lines","摘要行数"));
    const stepper=lines.controlEl.createDiv({cls:"cw-stepper",attr:{role:"group","aria-label":tr("Preview lines","摘要行数")}});
    let count=v.previewLines;
    const decrease=stepper.createEl("button",{attr:{type:"button","aria-label":tr("Decrease preview lines","减少摘要行数")}});setIcon(decrease,"minus");
    const value=stepper.createEl("output",{text:String(count),attr:{"aria-live":"polite"}});
    const increase=stepper.createEl("button",{attr:{type:"button","aria-label":tr("Increase preview lines","增加摘要行数")}});setIcon(increase,"plus");
    const refresh=()=>{value.textContent=String(count);decrease.disabled=count<=0;increase.disabled=count>=5;};
    const step=(direction:number)=>{const next=Math.max(0,Math.min(5,count+direction));if(next===count)return;count=next;update({previewLines:count});refresh();};
    decrease.onclick=()=>step(-1);increase.onclick=()=>step(1);refresh();
    new Setting(this.contentEl).setName(tr("Title lines","标题行数")).addDropdown(d=>d.addOption("1","1").addOption("2","2").setValue(String(v.titleLines)).onChange(x=>update({titleLines:Number(x)})));
    new Setting(this.contentEl).setName(tr("Hidden file patterns","隐藏文件规则")).setDesc(tr("Comma-separated names or paths, * wildcard.","逗号分隔名称或路径，支持 * 通配符。")).addText(t=>t.setValue(v.hiddenPattern).onChange(hiddenPattern=>update({hiddenPattern})));
    new Setting(this.contentEl).setName(tr("Group by property","按属性分组")).addDropdown(d=>{d.addOption("","—");for(const key of this.store.propertyKeys())d.addOption(key,key);d.setValue(v.propertyKey).onChange(propertyKey=>update({propertyKey,group:propertyKey?"property":"none"}));});
  }
}
