import html2canvas from "html2canvas";
import { jsPDF } from "jspdf";
import type { ExportAsset } from "./export-assets";
import { exportCss, loadExportImage } from "./export-render";

export async function pdfNote(title: string, article: HTMLElement, assets: ExportAsset[]): Promise<ArrayBuffer> {
  const document = article.ownerDocument;
  const container = document.createElement("div");
  container.className = "compressed-pdf-render";
  const styles = document.createElement("style");
  styles.textContent = exportCss.slice(exportCss.indexOf("  .compressed-export-prose"));
  const copy = article.cloneNode(true) as HTMLElement;
  const files = new Map(assets.map(asset => [asset.url, asset]));
  container.append(styles, copy);
  document.body.append(container);
  try {
    const pictures = Promise.all([...copy.querySelectorAll<HTMLImageElement>("img")].map(async image => {
      const file = files.get(image.dataset.compressedAsset ?? "");
      if (!file) { image.replaceWith(image.alt); return; }
      try {
        await loadExportImage(image, file);
      } catch { image.replaceWith(image.alt || file.name); }
    }));
    await Promise.all([pictures, document.fonts?.ready]);
    const pdf = new jsPDF({ unit: "mm", format: "a4", compress: true });
    pdf.setProperties({ title });
    const margin = 13;
    const width = 210 - margin * 2;
    const height = 297 - margin * 2;
    const documentWidth = copy.clientWidth;
    const scale = width / documentWidth;
    const frame = Math.floor(height / scale);
    const top = copy.getBoundingClientRect().top;
    const breaks = [...copy.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,tr,blockquote,hr,img")]
      .map(element => Math.ceil(element.getBoundingClientRect().bottom - top))
      .sort((left, right) => left - right);
    const documentHeight = copy.scrollHeight;
    let offset = 0;
    let pages = 0;
    while (offset < documentHeight) {
      if (++pages > 100) throw new Error("The note exceeds the 100-page PDF export limit.");
      const limit = Math.min(documentHeight, offset + frame);
      const boundary = limit === documentHeight ? limit :
        breaks.filter(point => point > offset + frame * 0.55 && point <= limit).pop() ?? limit;
      const length = boundary - offset;
      const canvas = await html2canvas(copy, {
        backgroundColor: "#ffffff", x: 0, y: offset, width: documentWidth, height: length,
        scale: 1.5, logging: false, windowWidth: 900,
      });
      if (pages > 1) pdf.addPage();
      pdf.addImage(canvas, "PNG", margin, margin, width, length * scale, undefined, "FAST");
      canvas.width = canvas.height = 0;
      for (const link of copy.querySelectorAll<HTMLAnchorElement>('a[href^="http"]')) {
        const rect = link.getBoundingClientRect();
        const y = rect.top - top;
        if (y >= offset && y + rect.height <= boundary) {
          pdf.link(margin + (rect.left - copy.getBoundingClientRect().left) * scale, margin + (y - offset) * scale,
            rect.width * scale, rect.height * scale, { url: link.href });
        }
      }
      offset = boundary;
    }
    return pdf.output("arraybuffer");
  } finally {
    container.remove();
  }
}
