import {observeDocuments} from "./workspace-documents";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import {Component,type App} from "obsidian";
import type {Text} from "@codemirror/state";
import type {NoteEditor} from "./obsidian-editor";
import {noteCountText,visibleCharacterCount} from "./note-count";

type NativeCounter={
  updateCount:(text:string)=>void;
  charCount:number;
  updateDisplay:()=>void;
  updateMobileFileInfo?:()=>void;
  onFileOpen?:()=>Promise<void>;
};
type Binding={counter:NativeCounter;original:NativeCounter["updateCount"];wrapper:NativeCounter["updateCount"]};
/** Reuse Obsidian's native word-count plugin, worker and localized labels.
 * The hidden CodeMirror selection is not the rich editor's actual selection.
 * Bind only when the native interface is available; no duplicate status item. */
export class NoteCountBridge extends Component{
  private binding?:Binding;
  private frame?:number;
  private recountTimer?:ReturnType<typeof scheduleTimeout>;
  private disposed=false;
  private lastRich?:NoteEditor;
  private lastDoc?:Text;
  private lastInput?:string;
  private lastCharInput?:string;
  private lastCharCount=0;
  private markdown?:string;
  private text="";
  constructor(private readonly app:App,private readonly active:()=>NoteEditor|undefined){super();}
  private nativeCounter():NativeCounter|undefined{
    const p=(this.app as App&{internalPlugins?:{plugins?:Record<string,{enabled?:boolean;instance?:NativeCounter}>}}).internalPlugins?.plugins?.["word-count"];
    const c=p?.instance;
    return p?.enabled!==false&&c&&typeof c.updateCount==="function"&&typeof c.updateDisplay==="function"?c:undefined;
  }
  onload(){
    this.registerEvent(this.app.workspace.on("file-open",this.schedule));
    this.registerEvent(this.app.workspace.on("layout-change",this.schedule));
    this.registerEvent(this.app.workspace.on("active-leaf-change",this.schedule));
    this.registerEvent(this.app.workspace.on("editor-change",this.schedule));
    observeDocuments(this,this.app,doc=>{doc.addEventListener("selectionchange",this.schedule);return ()=>doc.removeEventListener("selectionchange",this.schedule);});
    this.app.workspace.onLayoutReady(this.schedule);
  }
  readonly schedule=()=>{
    if(this.disposed||this.frame!==undefined)return;
    this.frame=window.requestAnimationFrame(()=>{this.frame=undefined;this.refresh(false);});
  };
  private scheduleRecount(delay=250){
    if(this.disposed)return;
    cancelTimeout(this.recountTimer);
    this.recountTimer=scheduleTimeout(()=>{
      this.recountTimer=undefined;
      if(!this.disposed)this.refresh(true);
    },delay);
  }
  private countChars(text:string):number{
    if(text===this.lastCharInput)return this.lastCharCount;
    const count=visibleCharacterCount(text);
    this.lastCharInput=text;
    this.lastCharCount=count;
    return count;
  }
  private source(editor:NoteEditor){
    const selected=editor.countSelection;
    if(selected)return selected;
    const doc=editor.countDoc;
    if(doc===this.lastDoc)return this.text;
    this.lastDoc=doc;
    const markdown=editor.countMarkdown;
    if(markdown!==this.markdown){this.markdown=markdown;this.text=noteCountText(markdown);}
    return this.text;
  }
  private restore(){
    const b=this.binding;if(!b)return;
    if(b.counter.updateCount===b.wrapper)b.counter.updateCount=b.original;
    this.binding=undefined;
  }
  private refresh(allowHeavy=false){
    const native=this.nativeCounter();
    if(native!==this.binding?.counter){
      this.restore();this.lastInput=undefined;
      if(native){
        const original=native.updateCount;
        const update=(counter:NativeCounter,value:string,heavy:boolean)=>{
          const editor=this.active();
          if(!editor||this.disposed){this.lastRich=undefined;this.lastInput=undefined;return original.call(counter,value);}
          const selected=editor.countSelection;
          if(!selected&&!heavy&&editor===this.lastRich&&editor.countDoc!==this.lastDoc&&editor.countDoc.length>=2000){
            this.scheduleRecount(250);
            return;
          }
          cancelTimeout(this.recountTimer);this.recountTimer=undefined;
          const text=selected||this.source(editor);
          this.lastRich=editor;this.lastInput=text;original.call(counter,text);counter.charCount=this.countChars(text);counter.updateDisplay();counter.updateMobileFileInfo?.();
        };
        const wrapper=function(this:NativeCounter,value:string){
          update(this,value,false);
        };
        native.updateCount=wrapper;this.binding={counter:native,original,wrapper};
      }
    }
    const editor=this.active();
    if(!native)return;
    if(editor){
      const selected=editor.countSelection;
      if(!selected&&!allowHeavy&&editor===this.lastRich&&editor.countDoc!==this.lastDoc&&editor.countDoc.length>=2000){
        this.scheduleRecount(250);
        return;
      }
      cancelTimeout(this.recountTimer);this.recountTimer=undefined;
      const text=selected||this.source(editor);
      if(editor!==this.lastRich||text!==this.lastInput){
        const original=this.binding?.original;
        if(original){
          this.lastRich=editor;this.lastInput=text;original.call(native,text);native.charCount=this.countChars(text);native.updateDisplay();native.updateMobileFileInfo?.();
        }else native.updateCount(text);
      }
    }else if(this.lastRich){
      cancelTimeout(this.recountTimer);this.recountTimer=undefined;
      this.lastRich=undefined;this.lastInput=undefined;
      void native.onFileOpen?.();
    }
  }
  onunload(){
    this.disposed=true;if(this.frame!==undefined)window.cancelAnimationFrame(this.frame);
    cancelTimeout(this.recountTimer);this.recountTimer=undefined;
    const counter=this.binding?.counter;this.restore();void counter?.onFileOpen?.();
  }
}
