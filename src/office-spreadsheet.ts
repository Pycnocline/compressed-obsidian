import {tr} from "./settings";
import {OfficePackage,X,attr,child,children,descendants,number,rid} from "./office-package";
import {cellAddress,columnName,formulaValue,parseDelimited,writeDelimited,type FormulaValue} from "./office-grid";

type Cell={node:Element;row:number;column:number;input:string;value:FormulaValue;formula?:string;locked:boolean;style:number};
type Sheet={name:string;path:string;doc:Document;data:Element;cells:Map<string,Cell>;rows:Map<number,Element>;height:number;width:number;protected:boolean;blocked:{r1:number;r2:number;c1:number;c2:number}[];merges:{r1:number;r2:number;c1:number;c2:number}[]};
const address=(r:number,c:number)=>columnName(c)+(r+1);
const scalar=(v:FormulaValue)=>v===null?"":typeof v==="boolean"?v?"TRUE":"FALSE":String(v);
function bounds(value:string){
  const [a,b=a]=value.split(":"),x=cellAddress(a??""),y=cellAddress(b??"");
  if(!x||!y)return;
  return {r1:Math.min(x.row,y.row),r2:Math.max(x.row,y.row),c1:Math.min(x.column,y.column),c2:Math.max(x.column,y.column)};
}
const inBounds=(r:number,c:number,b:NonNullable<ReturnType<typeof bounds>>)=>r>=b.r1&&r<=b.r2&&c>=b.c1&&c<=b.c2;
const strings=(root:Element)=>descendants(root,"t").map(n=>n.textContent??"").join("");
const color=(el:Element|undefined)=>{const rgb=attr(el,"rgb");return rgb&&/^[\da-f]{6,8}$/i.test(rgb)?"#"+rgb.slice(-6):undefined;};
const finiteNumber=(v:string)=>/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v)&&Number.isFinite(Number(v));
const limits={rows:1048576,columns:16384};
export interface GridState{sheet:number;row:number;column:number}
export interface DocumentGrid{
  sheets:readonly string[];
  dimensions(sheet:number):{height:number;width:number};
  input(sheet:number,row:number,column:number):string;
  display(sheet:number,row:number,column:number):string;
  locked(sheet:number,row:number,column:number):boolean;
  style?(sheet:number,row:number,column:number,element:HTMLElement):void;
  set(sheet:number,row:number,column:number,value:string):boolean;
  merge?(sheet:number,row:number,column:number):{r1:number;r2:number;c1:number;c2:number}|undefined;
  refresh?():void;
  save():Promise<ArrayBuffer>;
}

export class Spreadsheet implements DocumentGrid{
  private sheetsData:Sheet[]=[];
  private styles?:Document;
  private workbook!:Document;
  private workbookPath="";
  private modified=false;
  private results=new Map<string,FormulaValue>();
  private invalid=new Set<string>();
  private evaluating=new Set<string>();
  private calculatedBudget=0;
  constructor(private pkg:OfficePackage){}
  get sheets(){return this.sheetsData.map(s=>s.name);}
  async load(){
    this.workbookPath=await this.pkg.officeDocument("xl/workbook.xml");
    this.workbook=await this.pkg.doc(this.workbookPath);
    const stringsPath=await this.pkg.byType(this.workbookPath,"sharedStrings");
    const shared=stringsPath?descendants(await this.pkg.doc(stringsPath),"si").map(strings):[];
    const stylesPath=await this.pkg.byType(this.workbookPath,"styles");
    if(stylesPath)this.styles=await this.pkg.doc(stylesPath);
    const definitions=children(child(this.workbook.documentElement,"sheets"),"sheet");
    if(!definitions.length||definitions.length>256)throw Error(tr("Workbook sheet count is unsupported.","工作簿的工作表数量超出支持范围。"));
    for(const def of definitions){
      const path=await this.pkg.related(this.workbookPath,rid(def));
      if(!path)throw Error("Missing worksheet relationship");
      const doc=await this.pkg.doc(path),data=child(doc.documentElement,"sheetData");
      // Chart sheets and other specialized sheets are not writable grids.
      if(!data)continue;
      const sheet:Sheet={name:attr(def,"name")??"Sheet",path,doc,data,cells:new Map(),rows:new Map(),height:1,width:1,protected:!!child(doc.documentElement,"sheetProtection"),blocked:[],merges:[]};
      let implicitRow=0;
      for(const row of children(data,"row")){
        const rowNumber=number(attr(row,"r"),implicitRow+1)-1;implicitRow=rowNumber+1;
        if(rowNumber<0||rowNumber>=limits.rows||!Number.isInteger(rowNumber))throw Error("Invalid worksheet row");
        sheet.rows.set(rowNumber,row);
        let implicitColumn=0;
        for(const node of children(row,"c")){
          const pos=cellAddress(attr(node,"r")??address(rowNumber,implicitColumn));
          if(!pos||pos.row!==rowNumber)throw Error("Invalid worksheet cell");
          implicitColumn=pos.column+1;
          const f=child(node,"f"),v=child(node,"v")?.textContent??"",type=attr(node,"t")??"n";
          const value:FormulaValue=type==="s"?shared[Number(v)]??"":type==="inlineStr"?strings(child(node,"is")??node):type==="b"?v==="1":type==="n"?(v===""?null:finiteNumber(v)?Number(v):v):v;
          const formula=f?.textContent??undefined,locked=!!f&&!!attr(f,"t")&&attr(f,"t")!=="normal";
          const input=f?formula?"="+formula:scalar(value):typeof value==="string"&&(value.startsWith("=")||value.startsWith("'")||finiteNumber(value)||/^(true|false)$/i.test(value))?"'"+value:scalar(value);
          const key=address(pos.row,pos.column);
          if(sheet.cells.has(key))throw Error("Duplicate worksheet cell");
          sheet.cells.set(key,{node,...pos,input,value,formula,locked,style:number(attr(node,"s"))});
          sheet.height=Math.max(sheet.height,pos.row+1);sheet.width=Math.max(sheet.width,pos.column+1);
          if(f&&locked&&attr(f,"ref")){const box=bounds(attr(f,"ref")!);if(box)sheet.blocked.push(box);}
        }
      }
      for(const merge of descendants(doc,"mergeCell")){const box=bounds(attr(merge,"ref")??"");if(box){sheet.merges.push(box);sheet.height=Math.max(sheet.height,box.r2+1);sheet.width=Math.max(sheet.width,box.c2+1);}}
      this.sheetsData.push(sheet);
    }
    if(!this.sheetsData.length)throw Error("No worksheets are available");
    return this;
  }
  dimensions(index:number){return this.sheetsData[index]!;}
  private cell(index:number,r:number,c:number){return this.sheetsData[index]?.cells.get(address(r,c));}
  input(index:number,r:number,c:number){return this.cell(index,r,c)?.input??"";}
  merge(index:number,r:number,c:number){return this.sheetsData[index]?.merges.find(b=>inBounds(r,c,b));}
  locked(index:number,r:number,c:number){
    const sheet=this.sheetsData[index]!,merge=this.merge(index,r,c);
    return sheet.protected||!!this.cell(index,r,c)?.locked||sheet.blocked.some(b=>inBounds(r,c,b))||!!merge&&(r!==merge.r1||c!==merge.c1);
  }
  private reference(index:number,ref:string){
    const bang=ref.lastIndexOf("!");
    const name=bang>=0?ref.slice(0,bang).replace(/^'|'$/g,"").replace(/''/g,"'"):undefined;
    const sheet=name===undefined?index:this.sheetsData.findIndex(s=>s.name.toLowerCase()===name.toLowerCase());
    const cell=cellAddress(ref.slice(bang+1));
    if(sheet<0||!cell)throw Error("Invalid reference");
    return {sheet,...cell};
  }
  private evaluate(index:number,r:number,c:number):FormulaValue{
    const cell=this.cell(index,r,c);if(!cell)return null;
    if(!cell.formula){if(child(cell.node,"f")||attr(cell.node,"t")==="e")throw Error("Unsupported formula reference");return cell.value;}
    const key=index+":"+address(r,c);
    if(this.invalid.has(key)||this.evaluating.has(key)||this.evaluating.size>128||++this.calculatedBudget>50000)throw Error("Unsupported or circular formula");
    if(this.results.has(key))return this.results.get(key)!;
    if(cell.locked)throw Error("Unsupported shared formula");
    this.evaluating.add(key);
    try{
      const v=formulaValue(cell.formula,ref=>{const p=this.reference(index,ref);return this.evaluate(p.sheet,p.row,p.column);},(start,end)=>{
        const a=this.reference(index,start),b=this.reference(a.sheet,end);
        const rows=Math.abs(b.row-a.row)+1,columns=Math.abs(b.column-a.column)+1;
        if(a.sheet!==b.sheet||rows*columns>50000||(this.calculatedBudget+=rows*columns)>200000)throw Error("Range exceeds calculation limit");
        const out:FormulaValue[]=[];for(let y=Math.min(a.row,b.row);y<=Math.max(a.row,b.row);y++)for(let x=Math.min(a.column,b.column);x<=Math.max(a.column,b.column);x++)out.push(this.evaluate(a.sheet,y,x));return out;
      });
      this.results.set(key,v);return v;
    }catch(e){this.invalid.add(key);throw e;}finally{this.evaluating.delete(key);}
  }
  display(index:number,r:number,c:number){
    const cell=this.cell(index,r,c);if(!cell)return "";
    let v=cell.value;
    if(cell.formula&&this.modified){try{v=this.evaluate(index,r,c);}catch{return scalar(cell.value)||"="+cell.formula;}}
    if(typeof v!=="number")return scalar(v);
    const xf=children(this.styles?child(this.styles.documentElement,"cellXfs"):undefined,"xf")[cell.style],id=number(attr(xf,"numFmtId"));
    const code=descendants(this.styles??cell.node,"numFmt").find(n=>number(attr(n,"numFmtId"),-1)===id)?.getAttribute("formatCode");
    if([9,10].includes(id)||code&&/^[0#.,]+%$/.test(code))return (v*100).toFixed(id===10?2:code?.includes(".")?(code.split(".")[1]?.match(/0/g)?.length??0):0)+"%";
    if([2,4].includes(id))return v.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2,useGrouping:id===4});
    if(id===3)return v.toLocaleString(undefined,{maximumFractionDigits:0});
    if(id>=14&&id<=17||id===22){
      const date1904=attr(child(this.workbook.documentElement,"workbookPr"),"date1904")==="1";
      const date=new Date((v-(date1904?24107:25569))*86400000);
      if(Number.isFinite(date.valueOf()))return date.toISOString().slice(0,10)+(id===22?" "+date.toISOString().slice(11,16):"");
    }
    return scalar(v);
  }
  style(index:number,r:number,c:number,el:HTMLElement){
    const cell=this.cell(index,r,c);if(!cell||!this.styles)return;
    const root=this.styles.documentElement,xf=children(child(root,"cellXfs"),"xf")[cell.style];
    if(!xf)return;
    const font=children(child(root,"fonts"),"font")[number(attr(xf,"fontId"))],fill=children(child(root,"fills"),"fill")[number(attr(xf,"fillId"))];
    const fg=color(child(child(fill,"patternFill"),"fgColor")),text=color(child(font,"color"));
    if(fg){el.style.backgroundColor=fg;if(text)el.style.color=text;else el.classList.add("cw-office-default-ink");}
    if(text)el.style.color=text;
    if(child(font,"b")&&attr(child(font,"b"),"val")!=="0")el.classList.add("cw-office-medium");
    if(child(font,"i")&&attr(child(font,"i"),"val")!=="0")el.classList.add("cw-office-italic");
    if(child(font,"u"))el.classList.add("cw-office-underlined");
    const align=attr(child(xf,"alignment"),"horizontal");
    if(align==="left"||align==="center"||align==="right")el.style.textAlign=align;
  }
  set(index:number,r:number,c:number,value:string){
    if(this.locked(index,r,c))throw Error("Protected worksheet cell");
    if(value.length>32767)throw Error(tr("Cell text exceeds the Excel limit.","单元格内容超过 Excel 长度限制。"));
    const sheet=this.sheetsData[index]!,existing=this.cell(index,r,c);
    if((existing?.input??"")===value)return false;
    const ns=sheet.doc.documentElement.namespaceURI??X;
    const make=(name:string)=>sheet.doc.createElementNS(ns,name);
    let node=existing?.node;
    if(!node){
      let row=sheet.rows.get(r);
      if(!row){row=make("row");row.setAttribute("r",String(r+1));const next=children(sheet.data,"row").find(n=>number(attr(n,"r"))>r+1);sheet.data.insertBefore(row,next??null);sheet.rows.set(r,row);}
      node=make("c");node.setAttribute("r",address(r,c));const next=children(row,"c").find(n=>(cellAddress(attr(n,"r")??"")?.column??0)>c);row.insertBefore(node,next??child(row,"extLst")??null);
    }
    for(const n of Array.from(node.children))if(["f","v","is"].includes(n.localName))n.remove();
    node.removeAttribute("t");
    const insert=(n:Element)=>node.insertBefore(n,child(node,"extLst")??null);
    let data:FormulaValue=null,formula:string|undefined;
    if(value.startsWith("=")&&value.length>1){
      formula=value.slice(1);const f=make("f");f.textContent=formula;insert(f);
    }else if(!value.startsWith("'")&&finiteNumber(value)){data=Number(value);const v=make("v");v.textContent=String(data);insert(v);}
    else if(!value.startsWith("'")&&/^(true|false)$/i.test(value)){data=value.toLowerCase()==="true";node.setAttribute("t","b");const v=make("v");v.textContent=data?"1":"0";insert(v);}
    else if(value){
      data=value.startsWith("'")?value.slice(1):value;node.setAttribute("t","inlineStr");const is=make("is"),t=make("t");t.setAttributeNS("http://www.w3.org/XML/1998/namespace","xml:space","preserve");t.textContent=data;is.append(t);insert(is);
    }
    sheet.cells.set(address(r,c),{node,row:r,column:c,input:value,value:data,formula,locked:false,style:number(attr(node,"s"))});
    sheet.height=Math.max(sheet.height,r+1);sheet.width=Math.max(sheet.width,c+1);
    const dimension=child(sheet.doc.documentElement,"dimension");if(dimension)dimension.setAttribute("ref","A1:"+address(sheet.height-1,sheet.width-1));
    this.pkg.touch(sheet.path);this.modified=true;this.refresh();return true;
  }
  refresh(){this.results.clear();this.invalid.clear();this.evaluating.clear();this.calculatedBudget=0;}
  async save(){
    if(this.modified){
      this.refresh();
      // Recalculate the supported subset; preserve unsupported formula text
      // and invalidate its stale cached result instead of fabricating a value.
      for(const [i,sheet] of this.sheetsData.entries())for(const cell of sheet.cells.values()){
        if(!cell.formula||cell.locked||sheet.protected)continue;
        let result:FormulaValue=null;try{result=this.evaluate(i,cell.row,cell.column);}catch{/* Recalculate in Office. */}
        const old=child(cell.node,"v");old?.remove();
        if(result!==null){
          cell.node.setAttribute("t",typeof result==="boolean"?"b":typeof result==="string"?"str":"n");
          const v=sheet.doc.createElementNS(sheet.doc.documentElement.namespaceURI??X,"v");v.textContent=typeof result==="boolean"?result?"1":"0":String(result);cell.node.insertBefore(v,child(cell.node,"extLst")??null);
        }else cell.node.removeAttribute("t");
        this.pkg.touch(sheet.path);
      }
      let calc=child(this.workbook.documentElement,"calcPr");
      if(!calc){
        calc=this.workbook.createElementNS(this.workbook.documentElement.namespaceURI??X,"calcPr");
        const following=Array.from(this.workbook.documentElement.children).find(n=>["oleSize","customWorkbookViews","pivotCaches","smartTagPr","smartTagTypes","webPublishing","fileRecoveryPr","webPublishObjects","extLst"].includes(n.localName));
        this.workbook.documentElement.insertBefore(calc,following??null);
      }
      calc.setAttribute("fullCalcOnLoad","1");calc.setAttribute("forceFullCalc","1");
      await this.pkg.removeRelated(this.workbookPath,"calcChain");this.pkg.touch(this.workbookPath);
    }
    return this.pkg.save();
  }
}

export class DelimitedGrid implements DocumentGrid{
  readonly sheets=[""];
  private rows:string[][];
  private original:string;
  private modified=false;
  constructor(source:string,private separator:string){this.original=source;this.rows=parseDelimited(source,separator);}
  dimensions(){return {height:this.rows.length,width:this.rows.reduce((n,r)=>Math.max(n,r.length),1)};}
  input(_index:number,r:number,c:number){return this.rows[r]?.[c]??"";}
  display(index:number,r:number,c:number){return this.input(index,r,c);}
  locked(){return false;}
  set(_index:number,r:number,c:number,value:string){
    if(this.input(0,r,c)===value)return false;
    if(r>200000||r*c>2000000||value.length>32767)throw Error("Delimited document limit exceeded");
    while(this.rows.length<=r)this.rows.push([""]);
    const row=this.rows[r]!;while(row.length<=c)row.push("");row[c]=value;this.modified=true;return true;
  }
  async save(){
    const eol=this.original.match(/\r\n|\r|\n/)?.[0]??"\n";
    const text=this.modified?writeDelimited(this.rows,this.separator,eol,/\r?\n$|\r$/.test(this.original),this.original.charCodeAt(0)===0xfeff):this.original;
    return new TextEncoder().encode(text).buffer;
  }
}
const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n));
/** Windowed grid keeps a bounded DOM even for very large or sparse sheets.
 * A single stable formula bar edits the selected cell without remounting the
 * table on each keystroke. */
export function renderGrid(host:HTMLElement,model:DocumentGrid,editing:boolean,state:GridState,onDirty:()=>void,onError:(error:unknown)=>void){
  const ROWS=40,COLS=12;
  state.sheet=clamp(state.sheet,0,model.sheets.length-1);
  const initial=model.dimensions(state.sheet);
  state.row=clamp(state.row,0,editing?limits.rows-1:Math.floor((initial.height-1)/ROWS)*ROWS);
  state.column=clamp(state.column,0,editing?limits.columns-1:Math.floor((initial.width-1)/COLS)*COLS);
  const chrome=host.createDiv({cls:"cdv-grid-toolbar"});
  if(model.sheets.length>1||model.sheets[0]){
    const selector=chrome.createEl("select",{attr:{"aria-label":tr("Worksheet","工作表")}});
    for(const [i,name] of model.sheets.entries())selector.createEl("option",{value:String(i),text:name});
    selector.value=String(state.sheet);selector.onchange=()=>{state.sheet=Number(selector.value);state.row=state.column=0;selected={row:0,column:0};render();};
  }
  const jump=chrome.createEl("input",{cls:"cdv-cell-address",attr:{"aria-label":tr("Go to cell","转到单元格"),type:"text",placeholder:"A1"}});
  const formula=chrome.createEl("input",{cls:"cdv-cell-formula",attr:{"aria-label":tr("Cell value or formula","单元格值或公式"),type:"text",spellcheck:"false",placeholder:tr("Select a cell","选择单元格")}});
  formula.readOnly=!editing;
  const controls=host.createDiv({cls:"cdv-grid-controls"});
  const scroll=host.createDiv({cls:"cdv-grid-scroll"});const table=scroll.createEl("table",{cls:"cdv-grid"});
  let selected={row:state.row,column:state.column};
  const syncField=()=>{
    const {row,column}=selected;const key=address(row,column);
    jump.value=key;formula.value=model.input(state.sheet,row,column);
    formula.readOnly=!editing||model.locked(state.sheet,row,column);
    for(const cell of table.querySelectorAll<HTMLElement>("[data-cell]"))cell.classList.toggle("is-selected",cell.dataset.cell===key);
  };
  const showCell=(r:number,c:number)=>{selected={row:r,column:c};syncField();};
  const apply=()=>{
    if(formula.readOnly)return;
    try{
      if(model.set(state.sheet,selected.row,selected.column,formula.value)){onDirty();for(const cell of table.querySelectorAll<HTMLElement>("[data-cell]")){
        const pos=cellAddress(cell.dataset.cell??"");if(pos)cell.textContent=model.display(state.sheet,pos.row,pos.column);
      }}
    }catch(e){onError(e);}
  };
  formula.oninput=apply;
  formula.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing){e.preventDefault();formula.blur();}};
  const moveTo=(r:number,c:number)=>{
    state.row=clamp(Math.floor(r/ROWS)*ROWS,0,limits.rows-ROWS);
    state.column=clamp(Math.floor(c/COLS)*COLS,0,limits.columns-COLS);
    selected={row:clamp(r,0,limits.rows-1),column:clamp(c,0,limits.columns-1)};render();
  };
  jump.onchange=()=>{const p=cellAddress(jump.value);if(p){const dims=model.dimensions(state.sheet);moveTo(editing?p.row:Math.min(p.row,dims.height-1),editing?p.column:Math.min(p.column,dims.width-1));}else syncField();};
  jump.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing){jump.blur();}};
  const render=()=>{
    table.empty();controls.empty();
    const dimensions=model.dimensions(state.sheet),height=editing?Math.min(limits.rows,Math.max(dimensions.height+1,state.row+ROWS)):Math.max(1,dimensions.height),width=editing?Math.min(limits.columns,Math.max(dimensions.width+1,state.column+COLS)):Math.max(1,dimensions.width);
    const rowEnd=Math.min(height,state.row+ROWS),colEnd=Math.min(width,state.column+COLS);
    const nav=(label:string,disabled:boolean,action:()=>void)=>{const b=controls.createEl("button",{text:label,cls:"cdv-button"});b.disabled=disabled;b.onclick=action;};
    nav(tr("Previous rows","上一组行"),state.row===0,()=>moveTo(Math.max(0,state.row-ROWS),state.column));
    nav(tr("Next rows","下一组行"),!editing&&rowEnd>=height||rowEnd>=limits.rows,()=>moveTo(rowEnd,state.column));
    nav(tr("Previous columns","上一组列"),state.column===0,()=>moveTo(state.row,Math.max(0,state.column-COLS)));
    nav(tr("Next columns","下一组列"),!editing&&colEnd>=width||colEnd>=limits.columns,()=>moveTo(state.row,colEnd));
    controls.createSpan({cls:"cdv-muted",text:(state.row+1)+"–"+rowEnd+" / "+columnName(state.column)+"–"+columnName(Math.max(state.column,colEnd-1))});
    const head=table.createEl("thead").createEl("tr");head.createEl("th",{text:""});
    for(let c=state.column;c<colEnd;c++)head.createEl("th",{text:columnName(c)});
    const body=table.createEl("tbody");
    for(let r=state.row;r<rowEnd;r++){
      const row=body.createEl("tr");row.createEl("th",{text:String(r+1)});
      for(let c=state.column;c<colEnd;c++){
        const merged=model.merge?.(state.sheet,r,c);
        if(merged&&merged.r1>=state.row&&merged.c1>=state.column&& (r!==merged.r1||c!==merged.c1))continue;
        const td=row.createEl("td",{text:model.display(state.sheet,r,c),attr:{"data-cell":address(r,c),tabindex:"0",role:"gridcell"}});
        if(merged&&r===merged.r1&&c===merged.c1){td.rowSpan=Math.min(merged.r2,rowEnd-1)-r+1;td.colSpan=Math.min(merged.c2,colEnd-1)-c+1;}
        model.style?.(state.sheet,r,c,td);
        td.classList.toggle("cdv-locked",model.locked(state.sheet,r,c));
        td.onclick=()=>{showCell(r,c);if(editing&&!formula.readOnly){formula.focus({preventScroll:true});formula.select();}};
        td.onkeydown=e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();td.click();}};
      }
    }
    syncField();
  };
  render();
}
