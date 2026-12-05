import {tr} from "./settings";
import {OfficePackage,A,attr,child,children,descendants,number,rid,setTextRuns} from "./office-package";

type Box={x:number;y:number;w:number;h:number;angle:number;flipH:boolean;flipV:boolean};
type Slide={path:string;doc:Document;layout?:Document;master?:Document;theme?:Document;layoutPath?:string;masterPath?:string};
export type SlideState={slide:number};
const defaultSize={w:12192000,h:6858000};
const point=(node:Element|undefined,key:string)=>number(attr(node,key));
function geometry(node:Element|undefined):Box|undefined{
  const x=child(node,"off"),sz=child(node,"ext");
  if(!x||!sz)return;
  return {x:point(x,"x"),y:point(x,"y"),w:Math.max(1,point(sz,"cx")),h:Math.max(1,point(sz,"cy")),angle:point(node,"rot")/60000,flipH:attr(node,"flipH")==="1",flipV:attr(node,"flipV")==="1"};
}
const properties=(shape:Element)=>child(shape,"spPr")??child(shape,"grpSpPr")??shape;
const transform=(shape:Element)=>child(properties(shape),"xfrm")??child(shape,"xfrm");
const ph=(shape:Element)=>descendants(shape,"ph")[0];
const tree=(doc:Document|undefined)=>doc?descendants(doc,"spTree")[0]:undefined;
function placeholder(shape:Element,doc?:Document){
  const p=ph(shape);if(!p||!doc)return;
  const idx=attr(p,"idx"),type=attr(p,"type")??"body";
  const candidates=Array.from(tree(doc)?.children??[]).filter(s=>ph(s));
  return (idx!==undefined?candidates.find(s=>attr(ph(s),"idx")===idx):undefined)??candidates.find(s=>(attr(ph(s),"type")??"body")===type);
}
function shapeBox(shape:Element,slide:Slide){
  const direct=geometry(transform(shape));if(direct)return direct;
  const layout=placeholder(shape,slide.layout);
  return geometry(layout?transform(layout):undefined)??geometry((()=>{const m=placeholder(layout??shape,slide.master);return m?transform(m):undefined;})());
}
function hex(value:string|undefined){return value&&/^[\da-f]{6}$/i.test(value)?"#"+value:undefined;}
const baseColors:Record<string,string>={dk1:"#000000",lt1:"#ffffff",dk2:"#203864",lt2:"#e7e6e6",accent1:"#4472c4",accent2:"#ed7d31",accent3:"#a5a5a5",accent4:"#ffc000",accent5:"#5b9bd5",accent6:"#70ad47",hlink:"#0563c1",folHlink:"#954f72"};
function palette(slide:Slide){
  const map={...baseColors};
  const colors=slide.theme?descendants(slide.theme,"clrScheme")[0]:undefined;
  for(const el of Array.from(colors?.children??[])){
    const color=el.firstElementChild,v=hex(attr(color,"val"))??hex(attr(color,"lastClr"));if(v)map[el.localName]=v;
  }
  const cmap=slide.master?descendants(slide.master,"clrMap")[0]:undefined;
  for(const [key,fallback] of [["bg1","lt1"],["bg2","lt2"],["tx1","dk1"],["tx2","dk2"]] as const)map[key]=map[attr(cmap,key)??fallback]??baseColors[fallback]!;
  return map;
}
function fillColor(el:Element|undefined,map:Record<string,string>){
  if(!el)return;
  const color=el.firstElementChild;
  if(!color)return;
  let value=hex(attr(color,"val"))??hex(attr(color,"lastClr"))??(color.localName==="schemeClr"?map[attr(color,"val")??""]:undefined);
  if(!value)return;
  let rgb=[1,3,5].map(i=>parseInt(value.slice(i,i+2),16));
  for(const item of Array.from(color.children)){
    const factor=Math.max(0,Math.min(1,number(attr(item,"val"))/100000));
    if(item.localName==="tint")rgb=rgb.map(v=>v+(255-v)*factor);
    if(item.localName==="shade")rgb=rgb.map(v=>v*factor);
  }
  const alpha=child(color,"alpha")?Math.max(0,Math.min(1,number(attr(child(color,"alpha"),"val"))/100000)):1;
  return "rgba("+rgb.map(Math.round).join(",")+","+alpha+")";
}
function solid(el:Element|undefined,map:Record<string,string>){return fillColor(child(el,"solidFill"),map);}
function styleRun(target:HTMLElement,props:Element|undefined,map:Record<string,string>,size:number,width:number){
  const pt=Math.max(1,Math.min(300,number(attr(props,"sz"),size*100)/100));
  // A 1pt font occupies 12700 EMUs. Container-relative units scale the
  // slide on narrow touch screens without changing its source coordinates.
  target.style.fontSize=(pt*12700/width*100)+"cqw";
  if(attr(props,"b")==="1")target.classList.add("cw-office-bold");
  if(attr(props,"i")==="1")target.classList.add("cw-office-italic");
  if(attr(props,"u")&&attr(props,"u")!=="none")target.classList.add("cw-office-underlined");
  const color=solid(props,map);if(color)target.style.color=color;
}
function renderText(host:HTMLElement,body:Element,slide:Slide,source:OfficePackage,editing:boolean,map:Record<string,string>,width:number,onDirty:()=>void,placeholderSource?:Element){
  const bodyPr=child(body,"bodyPr");
  host.classList.add("cdv-slide-text");
  host.style.justifyContent=attr(bodyPr,"anchor")==="ctr"?"center":attr(bodyPr,"anchor")==="b"?"flex-end":"flex-start";
  host.style.padding=[number(attr(bodyPr,"tIns"),45720),number(attr(bodyPr,"rIns"),91440),number(attr(bodyPr,"bIns"),45720),number(attr(bodyPr,"lIns"),91440)].map(v=>(v/width*100)+"cqw").join(" ");
  for(const paragraph of children(body,"p")){
    const p=host.createDiv({cls:"cdv-slide-paragraph"});
    const pr=child(paragraph,"pPr"),level=Math.max(0,Math.min(8,number(attr(pr,"lvl"))));
    const inherited=child(child(placeholderSource,"txBody"),"lstStyle");
    const fallback=child(inherited,"lvl"+(level+1)+"pPr");
    const align=attr(pr,"algn")??attr(fallback,"algn");
    p.style.textAlign=align==="ctr"?"center":align==="r"?"right":align==="just"?"justify":"left";
    const base=child(pr,"defRPr")??child(fallback,"defRPr");
    const fontSize=number(attr(base,"sz"),1800)/100;
    styleRun(p,base,map,fontSize,width);
    if(child(pr,"buChar"))p.dataset.bullet=attr(child(pr,"buChar"),"char")??"•";
    const simple=Array.from(paragraph.children).every(n=>["pPr","r","endParaRPr"].includes(n.localName));
    const runs:Element[]=[];
    for(const run of Array.from(paragraph.children)){
      if(run.localName==="br"){p.createEl("br");continue;}
      if(!["r","fld"].includes(run.localName))continue;
      const t=child(run,"t");if(!t)continue;
      const span=p.createSpan({text:t.textContent??""});
      styleRun(span,child(run,"rPr")??base,map,fontSize,width);
      if(run.localName==="r")runs.push(t);
    }
    if(!p.textContent)p.createEl("br");
    if(editing&&simple){
      if(!runs.length){
        // Empty paragraph is only materialized as XML on an actual edit.
        p.dataset.empty="true";
      }
      p.contentEditable="plaintext-only";p.spellcheck=false;
      p.setAttribute("aria-label",tr("Slide text","幻灯片文本"));
      p.oninput=()=>{
        const text=p.innerText.replace(/\r\n?/g,"\n");
        if(!runs.length){
          const doc=paragraph.ownerDocument,r=doc.createElementNS(A,"a:r"),t=doc.createElementNS(A,"a:t");r.append(t);paragraph.insertBefore(r,child(paragraph,"endParaRPr")??null);runs.push(t);
        }
        setTextRuns(runs,text);source.touch(slide.path);onDirty();
      };
    }
  }
}
export class Presentation {
  private slides:Slide[]=[];
  private size=defaultSize;
  constructor(private pkg:OfficePackage){}
  async load(){
    const part=await this.pkg.officeDocument("ppt/presentation.xml"),doc=await this.pkg.doc(part),sz=child(doc.documentElement,"sldSz");
    this.size={w:number(attr(sz,"cx"),defaultSize.w),h:number(attr(sz,"cy"),defaultSize.h)};
    if(this.size.w<=0||this.size.h<=0||this.size.w>100000000||this.size.h>100000000)throw Error("Invalid slide size");
    const defs=children(child(doc.documentElement,"sldIdLst"),"sldId");
    if(!defs.length||defs.length>1000)throw Error("Unsupported slide count");
    for(const def of defs){
      const path=await this.pkg.related(part,rid(def));if(!path)throw Error("Missing slide");
      const slide:Slide={path,doc:await this.pkg.doc(path)};
      slide.layoutPath=await this.pkg.byType(path,"slideLayout");
      if(slide.layoutPath){slide.layout=await this.pkg.doc(slide.layoutPath);slide.masterPath=await this.pkg.byType(slide.layoutPath,"slideMaster");}
      if(slide.masterPath){
        slide.master=await this.pkg.doc(slide.masterPath);const theme=await this.pkg.byType(slide.masterPath,"theme");if(theme)slide.theme=await this.pkg.doc(theme);
      }
      this.slides.push(slide);
    }
    return this;
  }
  async render(host:HTMLElement,editing:boolean,state:SlideState,onDirty:()=>void,alive:()=>boolean){
    const controls=host.createDiv({cls:"cdv-slide-controls"});
    const prev=controls.createEl("button",{text:tr("Previous slide","上一页"),cls:"cdv-button"});
    const choice=controls.createEl("select",{attr:{"aria-label":tr("Slide","幻灯片")}});
    for(const i of this.slides.keys())choice.createEl("option",{value:String(i),text:(i+1)+" / "+this.slides.length});
    const next=controls.createEl("button",{text:tr("Next slide","下一页"),cls:"cdv-button"});
    if(editing)host.createDiv({cls:"cdv-help",text:tr("Edit slide text and table cells directly. Existing drawings, media, transitions and unedited package parts are retained. Advanced layout features may render differently from PowerPoint.","直接编辑幻灯片文本与表格单元格；保留原有图形、媒体、切换效果和未修改的文件部件。高级排版的显示可能与 PowerPoint 不同。")});
    const stageHost=host.createDiv({cls:"cdv-slide-scroll"});let serial=0;
    const draw=async()=>{
      const generation=++serial;
      state.slide=Math.max(0,Math.min(this.slides.length-1,state.slide));
      choice.value=String(state.slide);prev.disabled=state.slide===0;next.disabled=state.slide===this.slides.length-1;
      stageHost.empty();
      const slide=this.slides[state.slide]!,map=palette(slide),stage=stageHost.createDiv({cls:"cdv-slide",attr:{"data-slide":String(state.slide+1)}});
      const size=this.size;stage.style.aspectRatio=size.w+"/"+size.h;
      const bg=solid(descendants(slide.doc,"bgPr")[0],map)??solid(slide.layout?descendants(slide.layout,"bgPr")[0]:undefined,map)??solid(slide.master?descendants(slide.master,"bgPr")[0]:undefined,map)??map.bg1??"#fff";
      stage.style.background=bg;stage.style.color=map.tx1??"#222";
      let shapes=0;
      type Coordinates={x:number;y:number;w:number;h:number};
      const renderShapes=async(parent:HTMLElement,items:Element[],coords:Coordinates,path:string,editable:boolean,allowPlaceholder:boolean,depth=0)=>{
        if(depth>16)return;
        for(const shape of items){
          if(!alive()||serial!==generation)return;
          if(!["sp","pic","graphicFrame","cxnSp","grpSp"].includes(shape.localName)||!allowPlaceholder&&ph(shape))continue;
          if(++shapes>3000)throw Error("Slide shape limit exceeded");
          const box=shapeBox(shape,slide);if(!box)continue;
          const el=parent.createDiv({cls:"cdv-slide-shape"});
          const css=el.style;css.left=(box.x-coords.x)/coords.w*100+"%";css.top=(box.y-coords.y)/coords.h*100+"%";css.width=box.w/coords.w*100+"%";css.height=box.h/coords.h*100+"%";
          css.transform="rotate("+box.angle+"deg) scale("+(box.flipH?-1:1)+","+(box.flipV?-1:1)+")";
          if(shape.localName==="grpSp"){
            const xfrm=transform(shape),off=child(xfrm,"chOff"),ext=child(xfrm,"chExt");
            await renderShapes(el,Array.from(shape.children),{x:point(off,"x"),y:point(off,"y"),w:Math.max(1,number(attr(ext,"cx"),box.w)),h:Math.max(1,number(attr(ext,"cy"),box.h))},path,editable,allowPlaceholder,depth+1);
            continue;
          }
          if(shape.localName==="pic"){
            const blip=descendants(shape,"blip")[0],image=blip?await this.pkg.image(await this.pkg.related(path,rid(blip,"embed"))):undefined;
            if(image&&alive()&&serial===generation)el.createEl("img",{attr:{src:image,alt:attr(descendants(shape,"cNvPr")[0],"descr")??"",draggable:"false"}});
            continue;
          }
          const sp=properties(shape),fill=solid(sp,map),line=child(sp,"ln"),stroke=solid(line,map),geom=attr(child(sp,"prstGeom"),"prst");
          if(fill)css.backgroundColor=fill;if(stroke)css.border=Math.max(.5,Math.min(5,number(attr(line,"w"),9525)/9525))+"px solid "+stroke;
          if(geom==="ellipse")css.borderRadius="50%";if(geom==="roundRect")css.borderRadius="12%";
          if(shape.localName==="cxnSp"){css.borderTop="1px solid "+(stroke??map.tx1??"#222");css.height="0";continue;}
          const tx=child(shape,"txBody");
          if(tx)renderText(el,tx,slide,this.pkg,editable,map,size.w,onDirty,placeholder(shape,slide.layout));
          const tbl=descendants(shape,"tbl")[0];
          if(tbl){
            const table=el.createEl("table",{cls:"cdv-slide-table"});
            for(const row of children(tbl,"tr")){
              const trEl=table.createEl("tr");
              for(const cell of children(row,"tc")){
                if(attr(cell,"hMerge")==="1"||attr(cell,"vMerge")==="1")continue;
                const td=trEl.createEl("td");td.colSpan=Math.max(1,Math.min(100,number(attr(cell,"gridSpan"),1)));td.rowSpan=Math.max(1,Math.min(100,number(attr(cell,"rowSpan"),1)));
                const fill=solid(child(cell,"tcPr"),map);if(fill)td.style.background=fill;
                const body=child(cell,"txBody");if(body)renderText(td,body,slide,this.pkg,editable,map,size.w,onDirty);
              }
            }
          }
        }
      };
      const coords={x:0,y:0,...size};
      if(slide.masterPath&&attr(slide.doc.documentElement,"showMasterSp")!=="0")await renderShapes(stage,Array.from(tree(slide.master)?.children??[]),coords,slide.masterPath,false,false);
      if(slide.layoutPath)await renderShapes(stage,Array.from(tree(slide.layout)?.children??[]),coords,slide.layoutPath,false,false);
      await renderShapes(stage,Array.from(tree(slide.doc)?.children??[]),coords,slide.path,editing,true);
    };
    const run=()=>{void draw().catch(error=>{if(alive())stageHost.createDiv({cls:"cdv-error",text:String(error)});});};
    prev.onclick=()=>{state.slide--;run();};next.onclick=()=>{state.slide++;run();};choice.onchange=()=>{state.slide=Number(choice.value);run();};
    await draw();
  }
  save(){return this.pkg.save();}
}
