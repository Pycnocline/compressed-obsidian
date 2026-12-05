import {loadPdfJs,setIcon} from "obsidian";
import {tr} from "./settings";

type Viewport={width:number;height:number};
type RenderTask={promise:Promise<void>;cancel():void};
type TextTask={render():Promise<void>;cancel():void};
type Page={getViewport(options:{scale:number}):Viewport;render(options:Record<string,unknown>):RenderTask;streamTextContent():unknown;cleanup():void};
type Document={numPages:number;getPage(n:number):Promise<Page>};
type LoadingTask={promise:Promise<Document>;destroy():Promise<void>;onProgress?: (progress:{loaded:number;total:number})=>void;onPassword?: (update:(password:string)=>void,reason:number)=>void};
type RangeTransport={requestDataRange(begin:number,end:number):void;onDataRange(begin:number,data:Uint8Array):void;abort():void};
type PdfLibrary={getDocument(options:Record<string,unknown>):LoadingTask;TextLayer?:new(options:Record<string,unknown>)=>TextTask;PDFDataRangeTransport?:new(length:number,initialData:Uint8Array,progressiveDone:boolean)=>RangeTransport};
type Source={url:string;length:number}|{data:Uint8Array};
const RANGE_CHUNK=64*1024;
async function rangeBytes(url:string,begin:number,end:number,signal:AbortSignal){
  const response=await activeWindow.fetch(url,{headers:{Range:"bytes="+begin+"-"+(end-1)},signal});
  if(!response.ok)throw Error("PDF range request failed");
  const size=end-begin,range=response.headers.get("content-range"),length=response.headers.get("content-length");
  if(range&&!range.startsWith("bytes "+begin+"-"+(end-1)+"/")||length!==null&&Number(length)!==size){await response.body?.cancel();throw Error("PDF resource does not support byte ranges");}
  // Obsidian's native resource protocol returns exact ranges as HTTP 200
  // without Content-Range. Limit the stream to avoid a whole-file copy if
  // another host ignores the header.
  const reader=response.body?.getReader();if(!reader)throw Error("PDF resource has no readable stream");
  const result=new Uint8Array(size);let offset=0;
  try{while(true){const item=await reader.read();if(item.done)break;if(offset+item.value.byteLength>size){await reader.cancel();throw Error("PDF resource returned more than the requested range");}result.set(item.value,offset);offset+=item.value.byteLength;}}
  finally{reader.releaseLock();}
  if(offset!==size)throw Error("Incomplete PDF range");return result;
}
type Slot={el:HTMLElement;canvas?:HTMLCanvasElement;page?:Page;render?:RenderTask;text?:TextTask;layer?:HTMLElement;ratio:number;renderWidth?:number;token:number;loading?:boolean;failed?:boolean};
const MAX_PIXEL_COUNT=6_000_000,MAX_PAGES=20000,MAX_ACTIVE=5;

/** One scrolling surface, lazily rendered pages. Reuse Obsidian's own
 * PDF.js engine and packaged CMaps/fonts/worker instead of shipping another
 * PDF.js or parsing/hashing the entire original PDF before opening. */
export class ContinuousPdfReader{
  private task?:LoadingTask;private document?:Document;private observer?:ResizeObserver;private rangeAbort?:AbortController;private rangeRead=0;private rangeRequests=0;
  private disposed=false;private scheduled=0;private zoom=1;
  private readonly root:HTMLElement;private readonly scroll:HTMLElement;private readonly pages:HTMLElement;
  private readonly input:HTMLInputElement;private readonly total:HTMLElement;
  private readonly loading:HTMLElement;private readonly slots:Slot[]=[];
  private readonly resident=new Set<Slot>();private passwordPending=false;
  private library?:PdfLibrary;private width=0;private busy=0;private current=1;
  constructor(host:HTMLElement){
    this.root=host.createDiv({cls:"cdv-pdf-reader"});
    const tools=this.root.createDiv({cls:"cdv-pdf-controls"});
    const button=(text:string,icon:string,action:()=>void)=>{const b=tools.createEl("button",{cls:"cdv-button",attr:{type:"button","aria-label":text,title:text}});setIcon(b,icon);b.onclick=action;return b;};
    button(tr("Previous page","上一页"),"chevron-left",()=>this.go(this.current-1));
    this.input=tools.createEl("input",{type:"number",attr:{min:"1",max:"1",value:"1","aria-label":tr("Page number","页码"),inputmode:"numeric"}});
    this.input.onchange=()=>this.go(Number(this.input.value));
    this.input.onkeydown=e=>{if(e.key==="Enter"){this.go(Number(this.input.value));this.input.blur();}};
    this.total=tools.createSpan({text:"/ –",cls:"cdv-pdf-total"});
    button(tr("Next page","下一页"),"chevron-right",()=>this.go(this.current+1));
    button(tr("Zoom out","缩小"),"minus",()=>this.setZoom(this.zoom/1.2));
    button(tr("Zoom in","放大"),"plus",()=>this.setZoom(this.zoom*1.2));
    button(tr("Fit width","适合宽度"),"maximize",()=>this.setZoom(1));
    this.scroll=this.root.createDiv({cls:"cdv-pdf-scroll",attr:{tabindex:"0","aria-label":tr("Continuous document pages","连续文档页面")}});
    this.loading=this.scroll.createDiv({cls:"cdv-pdf-loading",text:tr("Opening document…","正在打开文档…")});
    this.pages=this.scroll.createDiv({cls:"cdv-pdf-pages"});
    this.scroll.addEventListener("scroll",this.schedule,{passive:true});
    this.observer=new ResizeObserver(()=>{if(!this.disposed&&this.scroll.clientWidth>0)this.resize();});this.observer.observe(this.scroll);
  }
  private async documentSource(source:Source,lib:PdfLibrary):Promise<Record<string,unknown>>{
    if("data" in source)return source;
    const {url,length}=source,Base=lib.PDFDataRangeTransport;
    if(!Base||!Number.isSafeInteger(length)||length<=RANGE_CHUNK)return {url};
    const controller=this.rangeAbort=new AbortController();
    try{
      const initial=await rangeBytes(url,0,RANGE_CHUNK,controller.signal);
      if(this.disposed)throw Error("PDF reader closed");
      // Verify a nonzero range too, not merely a truncated response prefix.
      const tailSize=Math.min(2048,length-RANGE_CHUNK);
      const tail=await rangeBytes(url,length-tailSize,length,controller.signal);
      if(!new TextDecoder("latin1").decode(tail).includes("%%EOF"))throw Error("Could not verify PDF byte-range support");
      this.rangeRead=initial.byteLength+tail.byteLength;this.rangeRequests=2;
      const deliver=(bytes:Uint8Array)=>{if(controller.signal.aborted||this.disposed)return false;this.rangeRead+=bytes.byteLength;this.rangeRequests++;return true;};
      const failed=(error:unknown)=>{if(!controller.signal.aborted&&!this.disposed)this.rangeFailure(error);};
      class Transport extends Base{
        requestDataRange(begin:number,end:number){
          void rangeBytes(url,begin,end,controller.signal).then(bytes=>{
            if(deliver(bytes))this.onDataRange(begin,bytes);
          }).catch(failed);
        }
        abort(){controller.abort();}
      }
      return {range:new Transport(length,initial,true),length,rangeChunkSize:RANGE_CHUNK};
    }catch(error){controller.abort();if(this.disposed)throw error;return {url};}
  }
  private rangeFailure(error:unknown){
    this.rangeAbort?.abort();
    if(this.disposed)return;
    this.document=undefined;for(const slot of this.resident)this.release(slot);
    this.loading.remove();
    this.scroll.prepend(this.root.ownerDocument.createElement("div"));
    const banner=this.scroll.firstElementChild as HTMLElement;
    banner.className="cdv-pdf-loading cdv-error";banner.textContent=tr("PDF data could not be read. Reopen the document or use Native PDF: ","PDF 数据读取失败，请重新打开或使用原生 PDF：")+String(error);
    void this.task?.destroy().catch(()=>{});
  }
  async open(source:Source){
    try{
      const library=this.library=await loadPdfJs() as PdfLibrary;
      if(this.disposed)return;
      const base=new URL("/lib/pdfjs/",this.root.ownerDocument.baseURI);
      const params=await this.documentSource(source,library);if(this.disposed)return;
      const task=this.task=library.getDocument({...params,disableAutoFetch:true,disableStream:true,isEvalSupported:false,
        cMapPacked:true,cMapUrl:new URL("cmaps/",base).href,standardFontDataUrl:new URL("standard_fonts/",base).href,
        wasmUrl:new URL("wasm/",base).href,iccUrl:new URL("iccs/",base).href,enableXfa:false});
      task.onProgress=({loaded,total})=>{if(!this.disposed&&!this.passwordPending&&this.loading.isConnected&&total>0)this.loading.textContent=tr("Loading document… ","正在加载文档… ")+Math.floor(100*loaded/total)+"%";};
      task.onPassword=(update,reason)=>{
        if(this.disposed)return;
        this.passwordPending=true;this.loading.empty();this.loading.createSpan({text:reason===2?tr("Incorrect PDF password","PDF 密码错误"):tr("This PDF is password protected","此 PDF 需要密码")});
        const input=this.loading.createEl("input",{type:"password",attr:{"aria-label":tr("PDF password","PDF 密码"),autocomplete:"off"}});
        const submit=this.loading.createEl("button",{text:tr("Open","打开")});
        const unlock=()=>{const password=input.value;if(password){this.passwordPending=false;input.value="";this.loading.textContent=tr("Opening document…","正在打开文档…");update(password);}};
        submit.onclick=unlock;input.onkeydown=e=>{if(e.key==="Enter")unlock();};
      };
      const doc=await task.promise;if(this.disposed)return;
      if(!Number.isSafeInteger(doc.numPages)||doc.numPages<1||doc.numPages>MAX_PAGES)throw Error(tr("Unsupported page count; use the native PDF viewer.","页面数量超出此查看器限制，请使用原生 PDF 查看器。"));
      this.document=doc;this.total.textContent="/ "+doc.numPages;this.input.max=String(doc.numPages);
      const first=await doc.getPage(1);if(this.disposed)return;
      const v=first.getViewport({scale:1}),ratio=v.height/v.width||1.414;
      const fragment=this.root.ownerDocument.createDocumentFragment();
      for(let i=0;i<doc.numPages;i++){
        const el=this.root.ownerDocument.createElement("div");el.className="cdv-pdf-page";el.dataset.page=String(i+1);el.setAttribute("aria-label",tr("Page ","第 ")+(i+1));
        const slot:Slot={el,ratio,token:0};if(i===0){slot.page=first;this.resident.add(slot);}
        this.slots.push(slot);fragment.appendChild(el);
      }
      this.pages.appendChild(fragment);this.loading.remove();this.resize(true);this.schedule();
    }catch(error){if(!this.disposed){this.loading.textContent=String(error instanceof Error?error.message:error);this.loading.addClass("cdv-error");throw error;}}
  }
  private go(page:number){
    if(!this.slots.length)return;this.current=Math.max(1,Math.min(this.slots.length,Math.floor(page)||1));
    this.input.value=String(this.current);const slot=this.slots[this.current-1]!;
    this.scroll.scrollTop=slot.el.offsetTop;this.schedule();
  }
  private setZoom(value:number){
    const next=Math.max(.5,Math.min(3,value));if(next===this.zoom)return;
    this.zoom=next;this.resize(true);
  }
  private resize(force=false){
    const width=Math.max(80,(this.scroll.clientWidth-24)*this.zoom);
    if(!force&&Math.abs(width-this.width)<1)return;
    const current=this.current;this.width=width;
    for(const slot of this.slots){this.release(slot);slot.el.style.width=width+"px";slot.el.style.height=Math.max(1,width*slot.ratio)+"px";}
    if(this.slots.length)this.go(current);this.schedule();
  }
  private readonly schedule=()=>{
    if(this.disposed||this.scheduled)return;
    this.scheduled=window.requestAnimationFrame(()=>{this.scheduled=0;this.update();});
  };
  private indexAt(y:number){
    let low=0,high=this.slots.length-1;
    while(low<high){const middle=Math.floor((low+high)/2),el=this.slots[middle]!.el;if(el.offsetTop+el.offsetHeight<y)low=middle+1;else high=middle;}
    return low;
  }
  private update(){
    if(this.disposed||!this.document||!this.slots.length||this.scroll.clientHeight<=0)return;
    const start=this.indexAt(this.scroll.scrollTop),end=this.indexAt(this.scroll.scrollTop+this.scroll.clientHeight),center=this.indexAt(this.scroll.scrollTop+this.scroll.clientHeight/2);
    this.current=center+1;if(this.input!==this.input.ownerDocument.activeElement)this.input.value=String(this.current);
    const active=new Set<number>();for(let i=start;i<=Math.min(end,start+MAX_ACTIVE-1);i++)active.add(i);
    for(const i of [start-1,end+1,start-2,end+2])if(i>=0&&i<this.slots.length&&active.size<MAX_ACTIVE)active.add(i);
    const wanted=new Set([...active].map(i=>this.slots[i]!));
    for(const slot of this.resident)if(!wanted.has(slot))this.release(slot);
    for(const i of active){const slot=this.slots[i]!;if(this.busy>=2)break;if(!slot.loading&&!slot.failed&&slot.renderWidth!==this.width)void this.render(slot,i+1);}
  }
  private release(slot:Slot){
    this.resident.delete(slot);slot.token++;slot.render?.cancel();slot.text?.cancel();
    if(slot.canvas){slot.canvas.width=slot.canvas.height=0;slot.canvas.remove();}
    slot.layer?.remove();slot.el.querySelector(".cdv-page-error")?.remove();
    try{slot.page?.cleanup();}catch{/* Rendering may still be releasing resources. */}
    slot.canvas=undefined;slot.render=undefined;slot.text=undefined;slot.layer=undefined;slot.page=undefined;slot.renderWidth=undefined;slot.loading=false;slot.failed=false;
  }
  private async render(slot:Slot,number:number){
    const token=++slot.token,width=this.width;slot.loading=true;this.busy++;this.resident.add(slot);
    let acquired:Page|undefined;
    const valid=()=>!this.disposed&&slot.token===token;
    try{
      const page=acquired=slot.page??await this.document!.getPage(number);if(!valid())return;slot.page=page;
      const raw=page.getViewport({scale:1}),viewport=page.getViewport({scale:width/raw.width});
      slot.ratio=viewport.height/viewport.width;slot.el.style.height=viewport.height+"px";
      const canvas=slot.canvas=slot.el.createEl("canvas");canvas.setAttribute("aria-hidden","true");
      const scale=Math.max(.25,Math.min(window.devicePixelRatio||1,2,Math.sqrt(MAX_PIXEL_COUNT/(viewport.width*viewport.height))));
      canvas.width=Math.max(1,Math.floor(viewport.width*scale));canvas.height=Math.max(1,Math.floor(viewport.height*scale));canvas.classList.add("cw-pdf-canvas");
      const ctx=canvas.getContext("2d",{alpha:false});if(!ctx)throw Error("Canvas unavailable");
      const transform=[canvas.width/viewport.width,0,0,canvas.height/viewport.height,0,0];
      const task=slot.render=page.render({canvas,canvasContext:ctx,viewport,transform,background:"#ffffff"});
      await task.promise;if(!valid())return;slot.renderWidth=width;
      // Use the native library's text layer when available, without adding
      // PDF JavaScript, external links or active annotation content.
      if(this.library?.TextLayer){
        const layer=slot.layer=slot.el.createDiv({cls:"textLayer cdv-pdf-text-layer"});
        layer.style.setProperty("--scale-factor",String(width/raw.width));layer.style.setProperty("--total-scale-factor",String(width/raw.width));
        try{const text=slot.text=new this.library.TextLayer({textContentSource:page.streamTextContent(),container:layer,viewport});await text.render();}catch{if(valid())layer.remove();}
      }
    }catch(error){if(valid()){slot.failed=true;slot.el.createDiv({cls:"cdv-page-error cdv-error",text:tr("Page could not be rendered: ","页面渲染失败：")+String(error)});}}
    finally{this.busy--;if(valid())slot.loading=false;else try{acquired?.cleanup();}catch{/* The PDF rendering task may already have ended. */}this.schedule();}
  }
  dispose(){
    if(this.disposed)return;this.disposed=true;this.rangeAbort?.abort();this.observer?.disconnect();this.scroll.removeEventListener("scroll",this.schedule);window.cancelAnimationFrame(this.scheduled);
    for(const slot of this.slots)this.release(slot);this.slots.length=0;
    void this.task?.destroy().catch(()=>{});this.root.remove();
  }
}
