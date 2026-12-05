import html2canvas from "html2canvas";
import { jsPDF } from "jspdf";
import type { ExportAsset } from "./export-assets";
import { exportProseCss, loadExportImage } from "./export-render";

const PAGE_WIDTH = 696;
const RASTER_SCALE = 1.5;
const MAX_CAPTURE_PIXELS = 5_000_000;
const MAX_PAGES = 100;

export async function pdfNote(title: string, article: HTMLElement, assets: ExportAsset[]): Promise<ArrayBuffer> {
  const host = article.ownerDocument;
  // html2canvas clones the source element's entire ownerDocument on each
  // capture. Isolate the actual export document from the Obsidian workspace,
  // theme, open notes, toolbar, plugins, and their unrelated images/fonts.
  const frame = host.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:"+PAGE_WIDTH+"px;height:1100px;border:0;pointer-events:none;";
  host.body.append(frame);
  try {
    const doc = frame.contentDocument;
    if (!doc?.body) throw Error("Could not initialize PDF render document");
    doc.documentElement.style.cssText = "color-scheme:light;background:#fff;";
    doc.body.style.cssText = "margin:0;padding:0;background:#fff;color:#202124;";
    const styles = doc.createElement("style");
    styles.textContent = exportProseCss + "\n.compressed-export-prose {width:"+PAGE_WIDTH+"px;margin:0;padding:0;}";
    doc.head.append(styles);
    const copy = doc.importNode(article, true);
    const files = new Map(assets.map(asset => [asset.url, asset]));
    // Resolve images before insertion; no vault-relative URLs or external
    // requests may escape into the isolated export document.
    const pictures = Promise.all([...copy.querySelectorAll<HTMLImageElement>("img")].map(async image => {
      const file = files.get(image.dataset.compressedAsset ?? "");
      image.removeAttribute("src");
      if (!file) { image.replaceWith(image.alt); return; }
      try { await loadExportImage(image, file); }
      catch { image.replaceWith(image.alt || file.name); }
    }));
    doc.body.append(copy);
    await pictures;
    // Only wait for fonts used by this document, not all fonts in the host.
    await doc.fonts?.ready;
    const pdf = new jsPDF({ unit: "mm", format: "a4", compress: true });
    pdf.setProperties({ title });
    const margin = 13, width = 210 - margin * 2, height = 297 - margin * 2;
    const documentWidth = copy.clientWidth;
    if (documentWidth <= 0) throw Error("PDF render document has no width");
    const scale = width / documentWidth, pageHeight = Math.floor(height / scale);
    const bounds = copy.getBoundingClientRect();
    const breaks = [...copy.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,tr,blockquote,hr,img")]
      .map(element => Math.ceil(element.getBoundingClientRect().bottom - bounds.top))
      .sort((a,b) => a-b);
    const documentHeight = Math.max(1, copy.scrollHeight);
    // Plan all page boundaries once. Prefer paragraph/row boundaries rather
    // than splitting text or normal-height table rows through their middle.
    const spans: {start:number;end:number}[] = [];
    let cursor=0, offset=0;
    while(offset<documentHeight){
      if(spans.length>=MAX_PAGES)throw Error("The note exceeds the 100-page PDF export limit.");
      const limit=Math.min(documentHeight,offset+pageHeight);
      while(cursor<breaks.length&&breaks[cursor]!<=limit)cursor++;
      const candidate=breaks[cursor-1]??0;
      const end=limit===documentHeight?limit:candidate>offset+pageHeight*.55?candidate:limit;
      spans.push({start:offset,end});
      offset=end;
    }
    const links=[...copy.querySelectorAll<HTMLAnchorElement>('a[href^="http"]')].map(link=>{
      const rect=link.getBoundingClientRect();
      return {url:link.href,x:rect.left-bounds.left,y:rect.top-bounds.top,width:rect.width,height:rect.height};
    });
    // Render several pages per capture, but bound peak canvas dimensions for
    // phones and long notes. Copy each planned page to a reusable scratch
    // canvas so PNG text remains crisp (no lossy JPEG conversion).
    const maxHeight=Math.min(3*pageHeight,Math.floor(MAX_CAPTURE_PIXELS/(documentWidth*RASTER_SCALE*RASTER_SCALE)));
    const scratch=doc.createElement("canvas");
    let first=0;
    while(first<spans.length){
      const start=spans[first]!.start;
      let last=first+1;
      while(last<spans.length&&spans[last]!.end-start<=maxHeight)last++;
      const end=spans[last-1]!.end;
      const canvas=await html2canvas(copy,{
        backgroundColor:"#ffffff",x:0,y:start,width:documentWidth,height:end-start,
        scale:RASTER_SCALE,logging:false,windowWidth:documentWidth,windowHeight:pageHeight,
        scrollX:0,scrollY:0,imageTimeout:6000,removeContainer:true,
      });
      try{
        for(let i=first;i<last;i++){
          const span=spans[i]!,length=span.end-span.start;
          const y=Math.round((span.start-start)*RASTER_SCALE),bottom=Math.min(canvas.height,Math.round((span.end-start)*RASTER_SCALE));
          scratch.width=canvas.width;scratch.height=Math.max(1,bottom-y);
          const context=scratch.getContext("2d");if(!context)throw Error("PDF page canvas unavailable");
          context.fillStyle="#fff";context.fillRect(0,0,scratch.width,scratch.height);
          context.drawImage(canvas,0,y,canvas.width,scratch.height,0,0,scratch.width,scratch.height);
          if(i>0)pdf.addPage();
          pdf.addImage(scratch,"PNG",margin,margin,width,length*scale,undefined,"FAST");
          for(const link of links)if(link.y>=span.start&&link.y+link.height<=span.end)
            pdf.link(margin+link.x*scale,margin+(link.y-span.start)*scale,link.width*scale,link.height*scale,{url:link.url});
        }
      }finally{canvas.width=canvas.height=0;scratch.width=scratch.height=0;}
      first=last;
    }
    return pdf.output("arraybuffer");
  } finally { frame.remove(); }
}
