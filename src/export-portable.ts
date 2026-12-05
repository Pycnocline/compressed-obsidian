import JSZip from "jszip";
import { assetHref, type ExportAsset } from "./export-assets";
import { escapeXml, exportCss, loadExportImage, portableHtml, portableText } from "./export-render";

export async function zipNote(title: string, fileName: string, language: string, markdown: string, article: HTMLElement, assets: ExportAsset[]) {
  const zip = new JSZip();
  zip.file(`${fileName}.md`, markdown);
  zip.file(`${fileName}.html`, portableHtml(article, title, language));
  zip.file(`${fileName}.txt`, portableText(article));
  for (const asset of assets) zip.file(asset.path, asset.bytes);
  return zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
}

export async function epubNote(title: string, language: string, article: HTMLElement, assets: ExportAsset[]) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const safeTitle = escapeXml(title);
  const lang = escapeXml(language);
  const xml = '<?xml version="1.0" encoding="UTF-8"?>';
  const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}">`;
  const contents = article.cloneNode(true) as HTMLElement;
  contents.querySelectorAll("[data-compressed-asset]").forEach(element => element.removeAttribute("data-compressed-asset"));
  const serializer = new XMLSerializer();
  zip.file("OEBPS/note.xhtml", `${xml}${xhtml}<head><title>${safeTitle}</title><link rel="stylesheet" href="note.css"/></head><body>${serializer.serializeToString(contents)}</body></html>`);
  zip.file("OEBPS/nav.xhtml", `${xml}${xhtml}<head><title>${safeTitle}</title></head><body><nav epub:type="toc"><ol><li><a href="note.xhtml">${safeTitle}</a></li></ol></nav></body></html>`);
  zip.file("OEBPS/note.css", exportCss);
  const assetItems = assets.map((asset, index) => `<item id="asset${index}" href="${escapeXml(assetHref(asset))}" media-type="${escapeXml(asset.contentType)}"/>`).join("");
  const id = `urn:uuid:${globalThis.crypto.randomUUID()}`;
  zip.file("OEBPS/book.opf", `${xml}<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bookid">${id}</dc:identifier><dc:title>${safeTitle}</dc:title><dc:language>${lang}</dc:language><meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</meta></metadata><manifest><item id="note" href="note.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="style" href="note.css" media-type="text/css"/>${assetItems}</manifest><spine><itemref idref="note"/></spine></package>`);
  for (const asset of assets) zip.file(`OEBPS/${asset.path}`, asset.bytes);
  return zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
}

function rtfText(text: string): string {
  return text.replace(/[\\{}\n\r\t\x80-\uffff]/g, char => {
    if (char === "\n") return "\\line ";
    if (char === "\r") return "";
    if (char === "\t") return "\\tab ";
    if (/[\\{}]/.test(char)) return "\\" + char;
    const code = char.charCodeAt(0);
    return `\\u${code > 32767 ? code - 65536 : code}?`;
  });
}

export async function rtfNote(article: HTMLElement, assets: ExportAsset[]): Promise<string> {
  const links = new Map(assets.map(asset => [asset.url, asset]));
  const output: string[] = ["{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}{\\f1 Consolas;}}{\\stylesheet{\\s0 Normal;}{\\s1\\b\\fs48 Title;}{\\s2\\b\\fs36\\outlinelevel0 Heading 1;}{\\s3\\b\\fs30\\outlinelevel1 Heading 2;}{\\s4\\b\\fs26\\outlinelevel2 Heading 3;}}\\uc1\\paperw11906\\paperh16838\\margl1134\\margr1134\\margt1134\\margb1134\\fs22 "];
  const write = async (node: Node): Promise<void> => {
    if (node.nodeType === 3) { output.push(rtfText(node.textContent ?? "")); return; }
    if (node.nodeType !== 1) return;
    const element = node as HTMLElement;
    const name = element.localName;
    const asset = links.get(element.dataset.compressedAsset ?? "");
    if (name === "img" && asset) {
      const image = article.ownerDocument.createElement("img");
      try {
        await loadExportImage(image, asset);
        const width = Math.min(image.naturalWidth, 620);
        const height = Math.max(1, Math.round(image.naturalHeight * width / image.naturalWidth));
        const canvas = article.ownerDocument.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
        const bytes = atob(canvas.toDataURL("image/png").split(",")[1] ?? "");
        const hex = Array.from(bytes, char => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
        output.push(`{\\pict\\pngblip\\picw${width}\\pich${height}\\picwgoal${width * 15}\\pichgoal${height * 15} ${hex}}`);
      } catch { output.push(rtfText(element.getAttribute("alt") ?? asset.name)); }
      return;
    }
    if(name==="table"){
      const rows=[...element.querySelectorAll(":scope > tr,:scope > thead > tr,:scope > tbody > tr,:scope > tfoot > tr")];
      const cols=Math.max(1,...rows.map(row=>[...row.children].reduce((n,cell)=>n+Math.max(1,Number(cell.getAttribute("colspan"))||1),0)));
      for(const row of rows){
        const cells=[...row.children];let column=0;
        output.push("\\trowd\\trgaph90\\trleft0");
        for(const cell of cells){
          column+=Math.max(1,Number(cell.getAttribute("colspan"))||1);
          output.push("\\clbrdrt\\brdrs\\brdrw10\\clbrdrl\\brdrs\\brdrw10\\clbrdrb\\brdrs\\brdrw10\\clbrdrr\\brdrs\\brdrw10\\cellx"+Math.round(9638*column/cols));
        }
        output.push("\n");
        for(const cell of cells){
          output.push("\\pard\\intbl ");
          if(cell.localName==="th")output.push("{\\b ");
          for(const child of cell.childNodes)await write(child);
          if(cell.localName==="th")output.push("}");
          output.push("\\cell ");
        }
        output.push("\\row\n");
      }
      output.push("\\pard\\par\n");return;
    }
    let style = /^(b|strong)$/.test(name) ? "\\b" : /^(i|em)$/.test(name) ? "\\i" : "";
    if(element.dataset.documentTitle==="true")style="\\s1\\b\\fs48\\sa320";
    else if (/^h[1-6]$/.test(name)) style = "\\s"+Math.min(4,Number(name.slice(1))+1)+"\\b\\fs"+Math.max(22,38-Number(name.slice(1))*2)+"\\sb240\\sa120";
    if(name==="pre"||name==="code")style+="\\f1\\fs19";
    if(name==="u")style+="\\ul";if(name==="s"||name==="del")style+="\\strike";
    if (style) output.push("{", style, " ");
    if (name === "li") output.push("\\bullet ");
    for (const child of node.childNodes) await write(child);
    if (style) output.push("}");
    if (/^(p|h[1-6]|li|pre|blockquote|tr)$/.test(name)) output.push("\\par\n");
    if (/^t[dh]$/.test(name)) output.push("\\tab ");
    if (name === "br") output.push("\\line ");
  };
  await write(article);
  output.push("}");
  return output.join("");
}
