import {tr} from "./settings";
import {OfficePackage,W,attr,child,children,descendants,nsAttr,number,rid,setTextRuns} from "./office-package";

const wordValue=(el:Element|undefined)=>nsAttr(el,"val");
const on=(el:Element|undefined)=>!!el&&!["0","false","off","none"].includes(wordValue(el)??"true");
const length=(el:Element|undefined,name:string)=>number(nsAttr(el,name));
const directRuns=(p:Element)=>children(p,"r");
function simpleParagraph(p:Element){
  return Array.from(p.children).every(e=>e.localName==="pPr"||e.localName==="r"&&Array.from(e.children).every(n=>["rPr","t"].includes(n.localName)));
}
function property(root:Element,name:string,order:string[]){
  let n=child(root,name);if(n)return n;
  n=root.ownerDocument.createElementNS(root.namespaceURI??W,"w:"+name);
  const pos=order.indexOf(name),next=Array.from(root.children).find(e=>order.indexOf(e.localName)>pos);
  root.insertBefore(n,next??null);return n;
}
const runOrder="rStyle rFonts b bCs i iCs caps smallCaps strike dstrike outline shadow emboss imprint noProof snapToGrid vanish webHidden color spacing w kern position sz szCs highlight u effect bdr shd fitText vertAlign rtl cs em lang eastAsianLayout specVanish oMath rPrChange".split(" ");
const paraOrder="pStyle keepNext keepLines pageBreakBefore framePr widowControl numPr suppressLineNumbers pBdr shd tabs suppressAutoHyphens kinsoku wordWrap overflowPunct topLinePunct autoSpaceDE autoSpaceDN bidi adjustRightInd snapToGrid spacing ind contextualSpacing mirrorIndents suppressOverlap jc textDirection textAlignment textboxTightWrap outlineLvl divId cnfStyle rPr sectPr pPrChange".split(" ");
const hex=(s:string|undefined)=>s&&/^[0-9a-f]{6}$/i.test(s)?"#"+s:undefined;
type Selection={p:Element;el:HTMLElement};
export class WordDocument{
  private path="";
  private doc!:Document;
  private body!:Element;
  private styles=new Map<string,Element>();
  private defaults?:Element;
  private restricted=false;
  constructor(private pkg:OfficePackage){}
  async load(){
    this.path=await this.pkg.officeDocument("word/document.xml");this.doc=await this.pkg.doc(this.path);
    const body=child(this.doc.documentElement,"body");if(!body)throw Error("Missing Word document body");this.body=body;
    const stylePart=await this.pkg.byType(this.path,"styles");
    if(stylePart){
      const styles=await this.pkg.doc(stylePart);this.defaults=descendants(styles,"docDefaults")[0];
      for(const style of descendants(styles,"style")){const id=nsAttr(style,"styleId");if(id)this.styles.set(id,style);}
    }
    const settings=await this.pkg.byType(this.path,"settings");
    if(settings){const protection=descendants(await this.pkg.doc(settings),"documentProtection")[0];this.restricted=!!protection&&["1","true","on"].includes(nsAttr(protection,"enforcement")??"");}
    return this;
  }
  private styleChain(id:string|undefined){
    const out:Element[]=[],seen=new Set<string>();
    for(let i=0;id&&i<24&&!seen.has(id);i++){
      seen.add(id);const style=this.styles.get(id);if(!style)break;out.unshift(style);id=wordValue(child(style,"basedOn"));
    }
    return out;
  }
  private styleRun(el:HTMLElement,props:(Element|undefined)[]){
    for(const p of props){
      if(!p)continue;
      const size=wordValue(child(p,"sz"));if(size!==undefined)el.style.fontSize=Math.max(6,Math.min(144,number(size,22)/2))+"pt";
      const fonts=child(p,"rFonts"),family=nsAttr(fonts,"ascii")??nsAttr(fonts,"hAnsi");if(family&&family.length<100)el.style.fontFamily='"'+family.replace(/["\\]/g,"")+'", serif';
      if(child(p,"b"))el.style.fontWeight=on(child(p,"b"))?"bold":"normal";
      if(child(p,"i"))el.style.fontStyle=on(child(p,"i"))?"italic":"normal";
      const decorations=[];if(on(child(p,"u")))decorations.push("underline");if(on(child(p,"strike")))decorations.push("line-through");
      if(child(p,"u")||child(p,"strike"))el.style.textDecoration=decorations.join(" ")||"none";
      const color=hex(wordValue(child(p,"color")));if(color)el.style.color=color;
      const highlight=wordValue(child(p,"highlight"));if(highlight&&/^(yellow|green|cyan|magenta|blue|red|darkBlue|darkCyan|darkGreen|darkMagenta|darkRed|darkYellow|darkGray|lightGray|black|white)$/i.test(highlight))el.style.backgroundColor=highlight;
      const position=wordValue(child(p,"vertAlign"));if(position==="superscript"||position==="subscript"){el.style.verticalAlign=position==="superscript"?"super":"sub";el.classList.add("cw-office-small");}
    }
  }
  private paragraphStyle(el:HTMLElement,p:Element){
    const pr=child(p,"pPr"),styleId=wordValue(child(pr,"pStyle"));
    const chain=this.styleChain(styleId??[...this.styles].find(([,s])=>nsAttr(s,"type")==="paragraph"&&nsAttr(s,"default")==="1")?.[0]);
    const props=[child(child(this.defaults,"pPrDefault"),"pPr"),...chain.map(s=>child(s,"pPr")),pr];
    for(const node of props){
      const align=wordValue(child(node,"jc"));if(align)el.style.textAlign=align==="both"?"justify":align==="center"?"center":align==="right"?"right":"left";
      const space=child(node,"spacing"),ind=child(node,"ind");
      if(space){el.style.marginTop=Math.max(0,Math.min(80,length(space,"before")/20))+"pt";el.style.marginBottom=Math.max(0,Math.min(80,length(space,"after")/20))+"pt";}
      if(ind){el.style.paddingInlineStart=Math.max(0,Math.min(200,length(ind,"left")/20))+"pt";el.style.paddingInlineEnd=Math.max(0,Math.min(200,length(ind,"right")/20))+"pt";}
    }
    this.styleRun(el,[child(child(this.defaults,"rPrDefault"),"rPr"),...chain.map(s=>child(s,"rPr")),child(pr,"rPr")]);
    return chain;
  }
  async render(host:HTMLElement,onDirty:()=>void,alive:()=>boolean){
    const editable=!this.restricted;
    host.createDiv({cls:"cdv-help",text:editable?tr("Quick edit: modify existing paragraphs and table cells, preserving untouched Word package parts. Use Preview to check the actual pagination with the selected engine. Complex fields and embedded objects are not edited.","快捷编辑：直接修改段落和表格单元格，保留未修改的 Word 原文件部件；使用预览模式检查排版引擎生成的分页。不编辑复杂域及嵌入对象。"):tr("This Word document has editing protection. It can be viewed but not modified.","此 Word 文档已启用编辑保护，仅允许查看。")});
    const toolbar=host.createDiv({cls:"cdv-word-toolbar"}),scroll=host.createDiv({cls:"cdv-word-scroll"}),page=scroll.createDiv({cls:"cdv-word-page"});
    const section=children(this.body,"sectPr").slice(-1)[0],margin=child(section,"pgMar"),size=child(section,"pgSz");
    const maxWidth=number(nsAttr(size,"w"),12240)/15;
    page.style.maxWidth=Math.max(320,Math.min(1200,maxWidth))+"px";
    page.style.setProperty("--word-margin",Math.max(12,Math.min(64,number(nsAttr(margin,"left"),1080)/20))+"px");
    let selected:Selection|undefined,removed:HTMLButtonElement|undefined;
    const choose=(value:Selection)=>{
      if(selected?.p!==value.p&&removed){delete removed.dataset.confirm;removed.textContent=tr("Delete paragraph","删除段落");}
      selected?.el.classList.remove("cdv-word-selected");selected=value;value.el.classList.add("cdv-word-selected");
      if(removed)removed.disabled=!editable||value.p.parentElement!==this.body||!simpleParagraph(value.p);
    };
    const changed=()=>{this.pkg.touch(this.path);onDirty();};
    const action=(label:string,fn:()=>void)=>{const b=toolbar.createEl("button",{cls:"cdv-button",text:label});b.disabled=!editable;b.onmousedown=e=>e.preventDefault();b.onclick=fn;return b;};
    const addTextRun=(p:Element)=>{
      const run=this.doc.createElementNS(p.namespaceURI??W,"w:r"),t=this.doc.createElementNS(p.namespaceURI??W,"w:t");run.append(t);p.append(run);return t;
    };
    const fmt=(kind:"b"|"i"|"u")=>{
      if(!editable||!selected)return;
      const runs=directRuns(selected.p);
      if(!runs.length)return;
      const next=!runs.every(r=>on(child(child(r,"rPr"),kind)));
      for(const r of runs){
        let pr=child(r,"rPr");if(!pr){pr=this.doc.createElementNS(r.namespaceURI??W,"w:rPr");r.prepend(pr);}
        const n=property(pr,kind,runOrder);n.setAttributeNS(r.namespaceURI??W,"w:val",kind==="u"?(next?"single":"none"):(next?"1":"0"));
      }
      const css=selected.el;
      if(kind==="b")css.style.fontWeight=next?"bold":"normal";if(kind==="i")css.style.fontStyle=next?"italic":"normal";if(kind==="u")css.style.textDecoration=next?"underline":"none";
      // Existing explicit run styles remain in the XML, not flattened.
      for(const span of selected.el.querySelectorAll<HTMLElement>(".cdv-word-run")){if(kind==="b")span.style.fontWeight=next?"bold":"normal";if(kind==="i")span.style.fontStyle=next?"italic":"normal";if(kind==="u")span.style.textDecoration=next?"underline":"none";}
      changed();
    };
    // Formatting operates on the selected paragraph's existing text runs,
    // preserving its other properties and the surrounding OOXML.
    action(tr("Bold","加粗"),()=>fmt("b"));action(tr("Italic","斜体"),()=>fmt("i"));action(tr("Underline","下划线"),()=>fmt("u"));
    const align=toolbar.createEl("select",{attr:{"aria-label":tr("Paragraph alignment","段落对齐")}});align.disabled=!editable;
    for(const [v,en,zh] of [["","Alignment","对齐方式"],["left","Left","左对齐"],["center","Center","居中"],["right","Right","右对齐"],["both","Justify","两端对齐"]] as const)align.createEl("option",{value:v,text:tr(en,zh)});
    align.onchange=()=>{
      if(!selected||!align.value)return;
      let pr=child(selected.p,"pPr");if(!pr){pr=this.doc.createElementNS(selected.p.namespaceURI??W,"w:pPr");selected.p.prepend(pr);}
      property(pr,"jc",paraOrder).setAttributeNS(selected.p.namespaceURI??W,"w:val",align.value);
      selected.el.style.textAlign=align.value==="both"?"justify":align.value;changed();
    };
    let count=0;
    const renderParagraph=async(p:Element,parent:HTMLElement)=>{
      if(++count>15000)throw Error("Word document layout exceeds safe limit");
      const el=parent.createDiv({cls:"cdv-word-paragraph"});const chain=this.paragraphStyle(el,p),simple=simpleParagraph(p);
      const runs:Element[]=[];
      const addRun=async(run:Element)=>{
        const span=el.createSpan({cls:"cdv-word-run"}),pr=child(run,"rPr"),character=wordValue(child(pr,"rStyle"));
        this.styleRun(span,[...chain.map(s=>child(s,"rPr")),...this.styleChain(character).map(s=>child(s,"rPr")),pr]);
        for(const n of Array.from(run.children)){
          if(n.localName==="t"){
            const t=span.createSpan({text:n.textContent??""});if(simple)runs.push(n);
            if(editable&&!simple){
              t.contentEditable="plaintext-only";t.setAttribute("aria-label",tr("Word text","Word 文本"));
              t.oninput=()=>{n.textContent=t.innerText.replace(/\r?\n/g," ");n.setAttributeNS("http://www.w3.org/XML/1998/namespace","xml:space","preserve");changed();};
            }
          }else if(n.localName==="tab")span.createSpan({text:"\t"});
          else if(n.localName==="br"||n.localName==="cr")span.createEl("br");
          else if(n.localName==="drawing"||n.localName==="pict"){
            const blip=descendants(n,"blip")[0],image=blip?await this.pkg.image(await this.pkg.related(this.path,rid(blip,"embed"))):undefined;
            if(image&&alive()){
              const img=span.createEl("img",{attr:{src:image,alt:""}}),ext=descendants(n,"extent")[0],w=number(attr(ext,"cx"))/9525;
              if(w>0)img.style.width=Math.min(1200,w)+"px";
            }
          }
        }
      };
      for(const item of Array.from(p.children)){
        if(item.localName==="r")await addRun(item);
        else if(item.localName==="hyperlink"||item.localName==="sdt"||item.localName==="ins")for(const run of descendants(item,"r"))await addRun(run);
      }
      if(!el.textContent&&!el.querySelector("img"))el.createEl("br");
      el.addEventListener("focusin",()=>choose({p,el}));
      el.addEventListener("pointerdown",()=>choose({p,el}));
      if(editable&&simple){
        el.contentEditable="plaintext-only";el.setAttribute("aria-label",tr("Word paragraph","Word 段落"));el.spellcheck=false;
        el.oninput=()=>{
          if(!runs.length)runs.push(addTextRun(p));
          setTextRuns(runs,el.innerText.replace(/\r?\n/g," "));changed();
        };
        el.onbeforeinput=e=>{if(e.inputType==="insertParagraph"||e.inputType==="insertLineBreak"){e.preventDefault();if(p.parentElement===this.body)void insert(p,el);}};
      }
      return el;
    };
    const renderBlocks=async(parent:HTMLElement,block:Element,depth=0)=>{
      if(depth>12)throw Error("Word table nesting exceeds safe limit");
      for(const node of Array.from(block.children)){
        if(!alive())return;
        if(node.localName==="p")await renderParagraph(node,parent);
        else if(node.localName==="tbl"){
          const table=parent.createEl("table",{cls:"cdv-word-table"});
          for(const row of children(node,"tr")){
            const trEl=table.createEl("tr");
            for(const cell of children(row,"tc")){
              const td=trEl.createEl("td"),pr=child(cell,"tcPr"),span=number(wordValue(child(pr,"gridSpan")),1);
              td.colSpan=Math.max(1,Math.min(100,span));const fill=hex(nsAttr(child(pr,"shd"),"fill"));if(fill)td.style.backgroundColor=fill;
              await renderBlocks(td,cell,depth+1);
            }
          }
        }else if(node.localName==="sdt"){const content=child(node,"sdtContent");if(content)await renderBlocks(parent,content,depth+1);}
      }
    };
    const insert=async(after?:Element,afterEl?:HTMLElement)=>{
      if(!editable)return;
      const p=this.doc.createElementNS(this.body.namespaceURI??W,"w:p");addTextRun(p);
      this.body.insertBefore(p,after?.nextSibling??child(this.body,"sectPr")??null);
      const el=await renderParagraph(p,page);
      if(afterEl?.parentElement===page)afterEl.after(el);
      changed();choose({p,el});el.focus();
    };
    action(tr("Insert paragraph","插入段落"),()=>{void insert(selected?.p.parentElement===this.body?selected.p:undefined,selected?.el);});
    removed=action(tr("Delete paragraph","删除段落"),()=>{
      if(!selected||selected.p.parentElement!==this.body||!simpleParagraph(selected.p))return;
      const target=selected;
      if(!target.el.dataset.deleteId||removed?.dataset.confirm!==target.el.dataset.deleteId){
        target.el.dataset.deleteId=crypto.randomUUID();removed!.dataset.confirm=target.el.dataset.deleteId;removed!.textContent=tr("Confirm deletion","确认删除");return;
      }
      target.p.remove();target.el.remove();selected=undefined;removed.disabled=true;removed.textContent=tr("Delete paragraph","删除段落");delete removed.dataset.confirm;changed();
    });
    removed.classList.add("mod-warning");removed.disabled=true;
    await renderBlocks(page,this.body);
  }
  save(){return this.pkg.save();}
}
