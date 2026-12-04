import {EditorSelection,EditorState,type TransactionSpec} from "@codemirror/state";
import {indentMore,indentLess,insertNewlineAndIndent,moveLineUp,moveLineDown} from "@codemirror/commands";
import type {Editor,EditorPosition,EditorSelectionOrCaret,EditorTransaction,EditorCommandName,EditorRange,EditorChange} from "obsidian";

/** Transactional subset of Obsidian's public Editor interface. Commands work
 * against the current Markdown and commit through the rich editor, never the
 * hidden native editor. Unsupported native layout/CM internals fail explicitly. */
export class ToolbarCommandEditor implements Editor {
  private state:EditorState;
  private closed=false;
  constructor(source:string,anchor:number,head:number){
    this.state=EditorState.create({doc:source,selection:EditorSelection.single(anchor,head),extensions:[EditorState.allowMultipleSelections.of(true)]});
  }
  finish(){this.closed=true;return this.getValue();}
  private check(){if(this.closed)throw Error("Editor command has finished");}
  private change(spec:TransactionSpec){this.check();this.state=this.state.update(spec).state;}
  getDoc(){return this;}
  refresh(){}
  getValue(){return this.state.doc.toString();}
  setValue(content:string){this.change({changes:{from:0,to:this.state.doc.length,insert:content}});}
  getLine(line:number){return this.state.doc.line(line+1).text;}
  setLine(line:number,text:string){const l=this.state.doc.line(line+1);this.change({changes:{from:l.from,to:l.to,insert:text}});}
  lineCount(){return this.state.doc.lines;}
  lastLine(){return this.lineCount()-1;}
  getSelection(){const r=this.state.selection.main;return this.state.sliceDoc(r.from,r.to);}
  somethingSelected(){return this.state.selection.ranges.some(r=>!r.empty);}
  getRange(from:EditorPosition,to:EditorPosition){return this.state.sliceDoc(this.posToOffset(from),this.posToOffset(to));}
  replaceSelection(replacement:string){this.check();this.state=this.state.update(this.state.replaceSelection(replacement)).state;}
  replaceRange(replacement:string,from:EditorPosition,to=from){this.change({changes:{from:this.posToOffset(from),to:this.posToOffset(to),insert:replacement}});}
  getCursor(side:"from"|"to"|"head"|"anchor"="head"){return this.offsetToPos(this.state.selection.main[side]);}
  listSelections(){return this.state.selection.ranges.map(r=>({anchor:this.offsetToPos(r.anchor),head:this.offsetToPos(r.head)}));}
  setCursor(pos:EditorPosition|number,ch=0){this.setSelection(typeof pos==="number"?{line:pos,ch}:pos);}
  setSelection(anchor:EditorPosition,head=anchor){this.change({selection:EditorSelection.single(this.posToOffset(anchor),this.posToOffset(head))});}
  setSelections(ranges:EditorSelectionOrCaret[],main=0){this.change({selection:EditorSelection.create(ranges.map(r=>EditorSelection.range(this.posToOffset(r.anchor),this.posToOffset(r.head??r.anchor))),main)});}
  focus(){}
  blur(){}
  hasFocus(){return !this.closed;}
  getScrollInfo():never{throw Error("Native editor scroll metrics are not available in a rich-text command");}
  scrollTo(_x?:number|null,_y?:number|null){throw Error("Native editor scroll is not available in a rich-text command");}
  scrollIntoView(_range:EditorRange,_center?:boolean){throw Error("Native editor range scrolling is not available in a rich-text command");}
  undo(){throw Error("Use the rich editor's Undo action");}
  redo(){throw Error("Use the rich editor's Redo action");}
  exec(command:EditorCommandName){
    this.check();
    const target={state:this.state,dispatch:(transaction:ReturnType<EditorState["update"]>)=>{this.state=transaction.state;}};
    const stateCommands={indentMore,indentLess,newlineAndIndent:insertNewlineAndIndent,swapLineUp:moveLineUp,swapLineDown:moveLineDown};
    if(command in stateCommands){stateCommands[command as keyof typeof stateCommands](target);return;}
    const cursor=this.getCursor(),offset=this.state.selection.main.head;
    switch(command){
      case "deleteLine":{const line=this.state.doc.lineAt(offset),from=line.from,to=line.to<this.state.doc.length?line.to+1:line.to;this.change({changes:{from,to}});break;}
      case "goStart":this.setCursor(0,0);break;
      case "goEnd":this.setCursor(this.lastLine(),this.getLine(this.lastLine()).length);break;
      case "goLeft":this.setCursor(this.offsetToPos(Math.max(0,offset-1)));break;
      case "goRight":this.setCursor(this.offsetToPos(Math.min(this.state.doc.length,offset+1)));break;
      case "goUp":this.setCursor(Math.max(0,cursor.line-1),cursor.ch);break;
      case "goDown":this.setCursor(Math.min(this.lastLine(),cursor.line+1),cursor.ch);break;
      default:throw Error("Native editor command unavailable: "+command);
    }
  }
  transaction(tx:EditorTransaction){
    this.check();
    if(tx.replaceSelection!==undefined&&tx.changes?.length)throw Error("Conflicting editor transaction changes");
    if(tx.replaceSelection!==undefined)this.replaceSelection(tx.replaceSelection);
    else if(tx.changes?.length)this.change({changes:tx.changes.map(c=>({from:this.posToOffset(c.from),to:this.posToOffset(c.to??c.from),insert:c.text}))});
    const selections=tx.selections??(tx.selection?[tx.selection]:undefined);
    if(selections?.length)this.setSelections(selections.map(r=>({anchor:r.from,head:r.to})));
  }
  wordAt(pos:EditorPosition){const r=this.state.wordAt(this.posToOffset(pos));return r?{from:this.offsetToPos(r.from),to:this.offsetToPos(r.to)}:null;}
  posToOffset(pos:EditorPosition){const line=this.state.doc.line(Math.max(1,Math.min(this.state.doc.lines,pos.line+1)));return line.from+Math.max(0,Math.min(line.length,pos.ch));}
  offsetToPos(offset:number){const at=Math.max(0,Math.min(this.state.doc.length,offset)),line=this.state.doc.lineAt(at);return {line:line.number-1,ch:at-line.from};}
  processLines<T>(read:(line:number,lineText:string)=>T|null,write:(line:number,lineText:string,value:T|null)=>EditorChange|void,ignoreEmpty=false){
    this.check();const lines=new Set<number>();
    for(const r of this.state.selection.ranges){const first=this.state.doc.lineAt(r.from).number,last=this.state.doc.lineAt(r.to).number;for(let i=first;i<=last;i++)lines.add(i-1);}
    const values=[...lines].sort((a,b)=>a-b).filter(line=>!ignoreEmpty||!!this.getLine(line).trim()).map(line=>{const text=this.getLine(line);return {line,text,value:read(line,text)};});
    const changes=values.map(x=>write(x.line,x.text,x.value)).filter((x):x is EditorChange=>!!x);
    this.transaction({changes});
  }
  offsets(){const r=this.state.selection.main;return {anchor:r.anchor,head:r.head};}
}
