import {
  Document as WordDocument, ExternalHyperlink, HeadingLevel, ImageRun, LevelFormat, Packer,
  Paragraph, Table, TableCell, TableRow, TextRun, WidthType, type IImageOptions, type IParagraphOptions,
} from "docx";
import { loadExportImage } from "./export-render";
import type { ExportAsset } from "./export-assets";

type Part = TextRun | ImageRun | ExternalHyperlink;
type Block = Paragraph | Table;
type RunStyle = { bold?: boolean; italics?: boolean; strike?: boolean; underline?: {}; font?: string; color?: string };
const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];

async function wordImage(asset: ExportAsset, document: Document): Promise<IImageOptions> {
  const image = document.createElement("img");
  await loadExportImage(image, asset);
  const scale = Math.min(1, 625 / image.naturalWidth, 840 / image.naturalHeight);
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const conventional = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/bmp": "bmp" } as const;
  const type = conventional[asset.contentType as keyof typeof conventional];
  if (type) return { type, data: asset.bytes, transformation: { width, height },
    altText: { name: asset.name, title: asset.name, description: asset.name } };
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
  return { type: "png", data: canvas.toDataURL("image/png"), transformation: { width, height },
    altText: { name: asset.name, title: asset.name, description: asset.name } };
}

export async function wordNote(title: string, article: HTMLElement, assets: ExportAsset[]): Promise<ArrayBuffer> {
  const sources = new Map(assets.map(asset => [asset.url, asset]));
  const images = new Map<string, Promise<IImageOptions>>();
  let listInstance = 0;
  async function inline(node: Node, style: RunStyle = {}): Promise<Part[]> {
    if (node.nodeType === 3) {
      const value = node.textContent ?? "";
      return value ? [new TextRun({ ...style, text: value })] : [];
    }
    if (node.nodeType !== 1) return [];
    const element = node as HTMLElement;
    const tag = element.localName;
    if (tag === "br") return [new TextRun({ break: 1 })];
    if (tag === "img") {
      const source = sources.get(element.dataset.compressedAsset ?? "");
      if (!source) return [];
      try {
        let picture = images.get(source.path);
        if (!picture) {
          picture = wordImage(source, article.ownerDocument);
          images.set(source.path, picture);
        }
        return [new ImageRun(await picture)];
      } catch {
        return [new TextRun(element.getAttribute("alt") || source.name)];
      }
    }
    const nested: RunStyle = {
      ...style,
      ...(/^(?:b|strong)$/.test(tag) ? { bold: true } : {}),
      ...(/^(?:i|em)$/.test(tag) ? { italics: true } : {}),
      ...(/^(?:s|del)$/.test(tag) ? { strike: true } : {}),
      ...(tag === "u" ? { underline: {} } : {}),
      ...(/^(?:code|kbd)$/.test(tag) ? { font: "Consolas" } : {}),
      ...(tag === "a" ? { color: "2856A8", underline: {} } : {}),
    };
    const runs = (await Promise.all([...element.childNodes].map(child => inline(child, nested)))).flat();
    const link = element.getAttribute("href");
    if (tag === "a" && link && !link.startsWith("#")) {
      return [new ExternalHyperlink({ link, children: runs })];
    }
    return runs;
  }

  async function blocks(parent: HTMLElement, depth = 0): Promise<Block[]> {
    const result: Block[] = [];
    let trailing: Part[] = [];
    const flush = () => {
      if (trailing.length) result.push(new Paragraph({ children: trailing }));
      trailing = [];
    };
    for (const node of parent.childNodes) {
      if (node.nodeType !== 1) {
        if (node.textContent?.trim()) trailing.push(...await inline(node));
        continue;
      }
      const element = node as HTMLElement;
      const tag = element.localName;
      if (tag === "table") {
        flush();
        const rows: TableRow[] = [];
        for (const row of element.querySelectorAll(":scope > tr, :scope > thead > tr, :scope > tbody > tr")) {
          const cells: TableCell[] = [];
          for (const cell of row.children) {
            cells.push(new TableCell({ children: [new Paragraph({ children: await inline(cell, { bold: cell.localName === "th" }) })] }));
          }
          if (cells.length) rows.push(new TableRow({ children: cells, tableHeader: row.parentElement?.localName === "thead" }));
        }
        if (rows.length) result.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
      } else if (tag === "ul" || tag === "ol") {
        flush();
        const instance = ++listInstance;
        for (const item of [...element.children].filter(child => child.localName === "li")) {
          const parts: Part[] = [];
          const sublists: HTMLElement[] = [];
          for (const child of item.childNodes) {
            if (child.nodeType === 1 && /^(ul|ol)$/.test((child as Element).localName)) sublists.push(child as HTMLElement);
            else parts.push(...await inline(child));
          }
          const level = Math.min(depth, 8);
          const options: IParagraphOptions = tag === "ol" ? { numbering: { reference: "ordered", level, instance } } : { bullet: { level } };
          result.push(new Paragraph({ ...options, children: parts }));
          for (const list of sublists) {
            const wrapper = article.ownerDocument.createElement("div");
            wrapper.append(list.cloneNode(true));
            result.push(...await blocks(wrapper, depth + 1));
          }
        }
      } else if (/^(?:article|section|div|blockquote|details)$/.test(tag)) {
        flush();
        result.push(...await blocks(element, depth));
      } else if (tag === "pre") {
        flush();
        for (const line of (element.textContent ?? "").trimEnd().split("\n")) {
          result.push(new Paragraph({ children: [new TextRun({ text: line, font: "Consolas" })], spacing: { after: 0 } }));
        }
      } else if (/^(?:p|h[1-6]|summary|hr|figcaption)$/.test(tag)) {
        flush();
        const level = /^h([1-6])$/.exec(tag);
        result.push(new Paragraph({ heading: level ? headings[Number(level[1]) - 1] : undefined,
          children: await inline(element), spacing: { after: 120 } }));
      } else {
        trailing.push(...await inline(element));
      }
    }
    flush();
    return result;
  }
  const children = await blocks(article);
  const document = new WordDocument({
    title,
    creator: "Compressed Obsidian",
    numbering: { config: [{ reference: "ordered", levels: Array.from({ length: 9 }, (_, level) => ({
      level, format: LevelFormat.DECIMAL, text: `%${level + 1}.`,
      style: { paragraph: { indent: { left: 480 + level * 360, hanging: 300 } } },
    })) }] },
    sections: [{ children }],
  });
  return Packer.toArrayBuffer(document);
}
