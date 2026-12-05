import DOMPurify from "dompurify";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";
import { Component, MarkdownRenderer, getLanguage, type App } from "obsidian";
import { toHast } from "mdast-util-to-hast";
import { toHtml } from "hast-util-to-html";
import { parseNote } from "./note-ast";
import { nativeReason } from "./compatibility";
import { assetHref, type ExportAsset, type ExportSource } from "./export-assets";

const tags = new Set([
  "a", "abbr", "article", "b", "blockquote", "br", "caption", "code", "dd", "del", "details", "div",
  "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img",
  "input", "kbd", "li", "mark", "ol", "p", "pre", "s", "section", "small", "span", "strong", "sub",
  "summary", "sup", "table", "tbody", "tfoot", "td", "th", "thead", "tr", "u", "ul",
]);
const blocked = new Set(["audio", "canvas", "embed", "iframe", "object", "script", "style", "template", "video"]);
const safeLink = /^(?:https?:|mailto:|tel:|#)/i;

export const exportProseCss = `
  .compressed-export-prose { display: flow-root; color: #202124; background: #fff; font: 15px/1.55 system-ui, "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; overflow-wrap: anywhere; }
  .compressed-export-prose *, .compressed-export-prose *::before, .compressed-export-prose *::after { box-sizing: border-box; }
  .compressed-export-prose :is(h1,h2,h3,h4,h5,h6) { line-height: 1.23; margin: 1.1em 0 .45em; }
  .compressed-export-prose h1 { font-size: 2em; }
  .compressed-export-prose h1[data-document-title] { margin-top: 0; margin-bottom: .85em; }
  .compressed-export-prose p { margin: .6em 0; }
  .compressed-export-prose img { display: inline-block; max-width: 100%; max-height: 900px; width: auto; height: auto; }
  .compressed-export-prose blockquote { border-left: 3px solid #888; margin: .8em 0; padding: .2em 1em; }
  .compressed-export-prose pre { padding: .6em; background: #f2f3f5; white-space: pre-wrap; overflow-wrap: anywhere; }
  .compressed-export-prose code { font-family: ui-monospace, monospace; white-space: pre-wrap; }
  .compressed-export-prose table { display: table; border-collapse: collapse; width: 100%; max-width: 100%; table-layout: fixed; margin: .9em 0; }
  .compressed-export-prose :is(td,th) { display: table-cell; border: 1px solid #afb2b8; padding: .4em .55em; vertical-align: top; overflow-wrap: anywhere; }
  .compressed-export-prose th { background: #e8edf4; font-weight: 650; }
  .compressed-export-prose td p, .compressed-export-prose th p { margin: 0; }
  .compressed-export-prose mark { background: #fff1a8; color: inherit; }
  .compressed-export-prose a { color: #2856a8; text-decoration: underline; }
  .compressed-export-prose hr { border: 0; border-top: 1px solid #999; margin-block: 1em; }
`;
export const exportCss = ` :root { color-scheme: light; } body { margin: 0 auto; max-width: 55rem; padding: 2rem; background: #fff; color: #202124; } ` + exportProseCss;

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function assetDataUrl(asset: ExportAsset, document: Document): Promise<string> {
  return new Promise((resolve, reject) => {
    const Reader = document.defaultView?.FileReader ?? FileReader;
    const reader = new Reader();
    reader.onload = () => typeof reader.result==="string"?resolve(reader.result):reject(Error("Invalid export image data"));
    reader.onerror = () => reject(reader.error??Error("Could not read export image"));
    reader.readAsDataURL(new Blob([asset.bytes], { type: asset.contentType }));
  });
}

export async function loadExportImage(image: HTMLImageElement, asset: ExportAsset): Promise<void> {
  const url = await assetDataUrl(asset, image.ownerDocument);
  await new Promise<void>((resolve, reject) => {
    const done = (error?: Error) => {
      cancelTimeout(timer);
      image.removeEventListener("load", loaded);
      image.removeEventListener("error", failed);
      if (error) reject(error);
      else resolve();
    };
    const loaded = () => done();
    const failed = () => done(new Error("Unable to load " + asset.name));
    const timer = scheduleTimeout(failed, 6000);
    image.addEventListener("load", loaded);
    image.addEventListener("error", failed);
    image.src = url;
    if (image.complete && image.naturalWidth) done();
  });
}

export async function renderExport(app: App, document: Document, path: string, title: string, source: ExportSource) {
  // Render the portable projection with the same GFM/wiki parser as the editor.
  // Unlike Obsidian's reading view, this is independent of async postprocessors,
  // live vault paths, host CSS and editor controls. Raw inline HTML from the
  // editor is parsed only in an inert template, then copied through the allowlist.
  const reason=nativeReason(source.renderMarkdown);
  // Keep native-only constructs (e.g. Obsidian comments, math and
  // callouts) on their existing renderer. The source has already been
  // normalized and its links resolved; ordinary GFM needs no host renderer.
  const native=!!reason&&reason!=="html"&&reason!=="table-link";
  const component=native?new Component():undefined;
  const container=document.createElement("div");
  try{
    let root:Node;
    if(component){
      component.load();
      await MarkdownRenderer.render(app,source.renderMarkdown,container,path,component);
      root=container;
    }else{
      const tree=toHast(parseNote(source.renderMarkdown),{allowDangerousHtml:true,handlers:{
        obsidianWikiLink:(_state,node)=>({type:"text",value:String((node as {value?:string}).value??"")})
      }});
      root=DOMPurify.sanitize(toHtml(tree,{allowDangerousHtml:true}),{RETURN_DOM_FRAGMENT:true,ALLOWED_TAGS:[...tags],ALLOWED_ATTR:["href","src","alt","title","type","checked","align","start","colspan","rowspan","width","height","style","class","id"],FORBID_TAGS:[...blocked],ALLOW_DATA_ATTR:false});
    }
    const assets = new Map(source.assets.map(asset => [asset.url, asset]));
    const article = document.createElement("article");
    article.className = "compressed-export-prose";
    const heading = document.createElement("h1");
    heading.textContent = title;
    heading.dataset.documentTitle="true";
    article.append(heading);

    function copy(original: Node, parent: HTMLElement): void {
      if (original.nodeType === 3) {
        parent.append(document.createTextNode(original.textContent ?? ""));
        return;
      }
      if (original.nodeType !== 1) return;
      const children = original as Element;
      const tag = children.localName;
      if (blocked.has(tag)) return;
      const element = tags.has(tag) ? document.createElement(tag) : parent;
      if (element !== parent) {
        if (tag === "input") {
          if (children.getAttribute("type") === "checkbox") parent.append(children.hasAttribute("checked") ? "☑ " : "☐ ");
          return;
        }
        for (const attribute of ["id", "title", "alt", "colspan", "rowspan", "start", "width", "height"]) {
          const value = children.getAttribute(attribute);
          if (value !== null) element.setAttribute(attribute, value);
        }
        if (tag === "details") element.setAttribute("open", "");
        if(tag==="p"||/^h[1-6]$/.test(tag)||tag==="td"||tag==="th"){
          const align=(children as HTMLElement).style.textAlign||children.getAttribute("align")||"";if(["left","right","center","justify"].includes(align))element.style.textAlign=align;
        }
        if (tag === "a" || tag === "img") {
          const attr = tag === "a" ? "href" : "src";
          const uri = children.getAttribute(attr) ?? "";
          const key = /#compressed-asset-\d+$/.exec(uri)?.[0] ?? "";
          const item = assets.get(key);
          if (item) {
            element.setAttribute(attr, assetHref(item));
            element.dataset.compressedAsset = item.url;
            if(tag==="img"){const alt=element.getAttribute("alt")||"",size=/\|\|cw-size:(\d+)(?:x(\d+))?$/.exec(alt);if(size){element.setAttribute("alt",alt.slice(0,size.index));element.setAttribute("width",size[1]!);element.style.width=size[1]+"px";if(size[2]){element.setAttribute("height",size[2]);element.style.height=size[2]+"px";}}}
          } else if (tag === "a" && safeLink.test(uri)) {
            element.setAttribute("href", uri);
          } else if (tag === "img") {
            parent.append(children.getAttribute("alt") ?? "");
            return;
          }
        }
        parent.append(element);
      }
      for (const node of children.childNodes) copy(node, element);
    }
    for (const child of root.childNodes) copy(child, article);
    // Suppress only a duplicated leading H1, not later section headings.
    const first=heading.nextElementSibling;
    if(first?.localName==="h1"&&first.textContent?.trim()===title.trim())first.remove();
    if (source.assets.some(asset => !asset.image)) {
      const appendix = document.createElement("section");
      const label = document.createElement("h2");
      label.textContent = getLanguage().startsWith("zh") ? "附件" : "Attachments";
      const links = document.createElement("ul");
      for (const asset of source.assets.filter(item => !item.image)) {
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = assetHref(asset);
        link.dataset.compressedAsset = asset.url;
        link.textContent = asset.name;
        item.append(link);
        links.append(item);
      }
      appendix.append(label, links);
      article.append(appendix);
    }
    return article;
  }finally{component?.unload();container.remove();}
}

export function portableHtml(article: HTMLElement, title: string, language: string): string {
  const clone = article.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("[data-compressed-asset]").forEach(element => element.removeAttribute("data-compressed-asset"));
  return `<!doctype html><html lang="${escapeXml(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeXml(title)}</title><style>${exportCss}</style></head><body>${clone.outerHTML}</body></html>`;
}

export function portableText(article: HTMLElement): string {
  const lines: string[] = [];
  function write(node: Node): void {
    if (node.nodeType === 3) { lines.push(node.textContent ?? ""); return; }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.localName === "img") { lines.push(element.getAttribute("alt") ?? ""); return; }
    if (element.localName === "li") lines.push("• ");
    for (const child of node.childNodes) write(child);
    if (/^(?:br|hr|li|tr)$/.test(element.localName)) lines.push("\n");
    else if (/^(?:p|h[1-6]|blockquote|pre|section|ul|ol|table)$/.test(element.localName)) lines.push("\n\n");
    else if (/^t[dh]$/.test(element.localName)) lines.push("\t");
  }
  write(article);
  return lines.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Single portable HTML file: vault assets are embedded, external scripts are
 * never copied, and the document does not depend on Obsidian URLs. */
export async function standaloneHtml(article:HTMLElement,title:string,language:string,assets:ExportAsset[]){
  const clone=article.cloneNode(true) as HTMLElement;
  for(const element of clone.querySelectorAll<HTMLElement>("[data-compressed-asset]")){
    const asset=assets.find(a=>a.url===element.dataset.compressedAsset);if(!asset)continue;
    const uri=await assetDataUrl(asset,article.ownerDocument);
    if(element.localName==="img")element.setAttribute("src",uri);else if(element.localName==="a"){element.setAttribute("href",uri);element.setAttribute("download",asset.name);}
  }
  return portableHtml(clone,title,language);
}
