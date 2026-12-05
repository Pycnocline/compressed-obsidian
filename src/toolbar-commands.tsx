import {useEffect,useState} from "react";
import {FuzzySuggestModal,Menu,Notice,Platform,type App,type Command,type MarkdownView} from "obsidian";
import {Button as ToolbarActionButton} from "@radix-ui/react-toolbar";
import {EditorIcon} from "./editor-icons";
import {tr} from "./settings";

type CommandRegistry={commands?:Record<string,Command>;executeCommandById?:(id:string)=>boolean};
type ConfigVault={getConfig?:(key:string)=>unknown;setConfig?:(key:string,value:unknown)=>void};
const configKey="mobileToolbarCommands";
const registry=(app:App)=>(app as App&{commands?:CommandRegistry}).commands;
const config=(app:App)=>app.vault as unknown as ConfigVault;
// These commands already have richer, collaboration-aware counterparts.
const builtIn=new Set(["editor:undo","editor:redo","editor:insert-wikilink","editor:insert-embed","editor:insert-tag","editor:attach-file","editor:set-heading","editor:toggle-bold","editor:toggle-italics","editor:toggle-strikethrough","editor:toggle-highlight","editor:toggle-code","editor:toggle-blockquote","editor:insert-link","editor:toggle-bullet-list","editor:toggle-numbered-list","editor:toggle-checklist-status","editor:configure-toolbar","compressed-obsidian:edit-note-tags"]);
export const registeredCommand=(app:App,id:string)=>registry(app)?.commands?.[id];
const configured=(app:App):string[]=>{
  const ids=config(app).getConfig?.(configKey);
  return Array.isArray(ids)?[...new Set(ids.filter((id):id is string=>typeof id==="string"))]:[];
};
const mobile=(view:MarkdownView)=>Platform.isMobile||view.containerEl.ownerDocument.body.classList.contains("is-mobile");
const commandAvailable=(c:Command,view:MarkdownView)=>!c.mobileOnly||mobile(view);
const selectable=(app:App,view:MarkdownView)=>Object.values(registry(app)?.commands??{}).filter(c=>!builtIn.has(c.id)&&commandAvailable(c,view));
function items(app:App,view:MarkdownView){
  return configured(app).filter(id=>!builtIn.has(id)).flatMap(id=>{
    const c=registeredCommand(app,id);return c&&commandAvailable(c,view)?[{id,name:c.name,icon:c.icon??"command"}]:[];
  });
}
class CommandPicker extends FuzzySuggestModal<Command>{
  constructor(app:App,private readonly list:Command[],private readonly choose:(command:Command)=>void){super(app);this.setPlaceholder(tr("Add a registered command","添加已注册命令"));}
  getItems(){return this.list;}
  getItemText(c:Command){return c.name;}
  onChooseItem(c:Command){this.choose(c);}
}
function manage(app:App,view:MarkdownView){
  if(mobile(view)&&registeredCommand(app,"editor:configure-toolbar")){
    registry(app)?.executeCommandById?.("editor:configure-toolbar");return;
  }
  const vault=config(app);
  if(!vault.getConfig||!vault.setConfig){new Notice(tr("Native toolbar configuration is unavailable","原生工具栏设置不可用"));return;}
  const ids=new Set(configured(app));
  new CommandPicker(app,selectable(app,view).filter(c=>!ids.has(c.id)),c=>vault.setConfig!(configKey,[...configured(app),c.id])).open();
}
export function executeRegisteredGlobalCommand(app:App,id:string){
  return registry(app)?.executeCommandById?.(id)??false;
}
/** Honor the actual native configured command order and icons, including
 * changes made by Commander. No global monkeypatch, and no extra registration
 * API for community plugins. Desktop uses the same configuration. */
export function RegisteredToolbarCommands({app,view,run,readOnly}:{app:App;view:MarkdownView;run:(id:string)=>void;readOnly:boolean}){
  const [commands,setCommands]=useState(()=>items(app,view));
  useEffect(()=>{
    const win=view.containerEl.ownerDocument.defaultView;if(!win)return;
    const refresh=()=>{if(app.workspace.getMostRecentLeaf()!==view.leaf)return;const next=items(app,view);setCommands(old=>JSON.stringify(old)===JSON.stringify(next)?old:next);};
    refresh();
    // Native config/command registry have no public subscription for all
    // registration and icon changes. Poll only the current editor.
    const timer=win.setInterval(refresh,650);
    const event=app.workspace.on("active-leaf-change",refresh);
    return()=>{win.clearInterval(timer);app.workspace.offref(event);};
  },[app,view]);
  const activate=()=>{if(app.workspace.getMostRecentLeaf()!==view.leaf)app.workspace.setActiveLeaf(view.leaf,{focus:false});};
  return <>
    {commands.map(c=><ToolbarActionButton key={c.id} type="button" data-toolbar-item data-cw-command-id={c.id} aria-label={c.name} disabled={readOnly} onMouseDown={e=>e.preventDefault()} onClick={()=>{activate();run(c.id);}} onContextMenu={e=>{
      e.preventDefault();const vault=config(app);if(!vault.setConfig)return;
      const menu=new Menu();menu.addItem(i=>i.setTitle(tr("Remove from toolbar","从工具栏移除")).setIcon("x").onClick(()=>vault.setConfig!(configKey,configured(app).filter(id=>id!==c.id))));menu.showAtMouseEvent(e.nativeEvent);
    }}><EditorIcon name={c.icon}/></ToolbarActionButton>)}
    <ToolbarActionButton type="button" data-toolbar-item data-cw-command-manage="" aria-label={tr("Configure toolbar commands","配置工具栏命令")} onMouseDown={e=>e.preventDefault()} onClick={()=>{activate();manage(app,view);}}><EditorIcon name="wrench"/></ToolbarActionButton>
  </>;
}
