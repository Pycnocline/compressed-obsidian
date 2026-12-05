import {
  Document as WordDocument, ExternalHyperlink, HeadingLevel, ImageRun, LevelFormat, Packer, AlignmentType, BorderStyle, ShadingType, PageOrientation,
  Paragraph, Table, TableCell, TableRow, TextRun, WidthType, type IImageOptions, type IParagraphOptions,
} from "docx";
import { loadExportImage } from "./export-render";
import type { ExportAsset } from "./export-assets";

type Part = TextRun | ImageRun | ExternalHyperlink;
type Block = Paragraph | Table;
type RunStyle = { bold?: boolean; italics?: boolean; strike?: boolean; underline?: Record<string,never>; font?: string; color?: string; highlight?:"yellow"; subScript?:boolean; superScript?:boolean };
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
        const key=source.path+":"+element.getAttribute("width")+":"+element.getAttribute("height");
        let picture = images.get(key);
        if (!picture) {
          picture = wordImage(source, article.ownerDocument).then(value=>{
            const width=Number(element.getAttribute("width")),height=Number(element.getAttribute("height"));
            if(width>0){const scale=Math.min(1,625/width);return {...value,transformation:{width:Math.round(width*scale),height:Math.max(1,Math.round((height>0?height:width*value.transformation.height/value.transformation.width)*scale))}};}
            return value;
          });
          images.set(key, picture);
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
      ...(tag === "mark" ? { highlight: "yellow" as const } : {}),
      ...(tag === "sub" ? { subScript: true } : {}),
      ...(tag === "sup" ? { superScript: true } : {}),
      ...(/^(?:code|kbd)$/.test(tag) ? { font: "Consolas" } : {}),
      ...(tag === "a" ? { color: "2856A8", underline: {} } : {}),
    };
    const runs = (await Promise.all([...element.childNodes].map(child => inline(child, nested)))).flat();
    const link = element.getAttribute("href");
    if (tag === "a" && link && /^(https?:|mailto:|tel:)/i.test(link)) {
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
            cells.push(new TableCell({columnSpan:Math.max(1,Number(cell.getAttribute("colspan"))||1),margins:{top:80,bottom:80,left:100,right:100},shading:cell.localName==="th"?{type:ShadingType.CLEAR,fill:"E8EDF4"}:undefined,children: [new Paragraph({children:await inline(cell,{bold:cell.localName==="th"}),alignment:(cell as HTMLElement).style.textAlign==="right"?AlignmentType.RIGHT:(cell as HTMLElement).style.textAlign==="center"?AlignmentType.CENTER:(cell as HTMLElement).style.textAlign==="left"?AlignmentType.LEFT:undefined,spacing:{after:0}})]}));
          }
          if (cells.length) rows.push(new TableRow({ children: cells, tableHeader: row.parentElement?.localName === "thead" }));
        }
        if (rows.length) result.push(new Table({rows,width:{size:100,type:WidthType.PERCENTAGE},borders:{top:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"},bottom:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"},left:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"},right:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"},insideHorizontal:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"},insideVertical:{style:BorderStyle.SINGLE,size:4,color:"C7CED8"}}}));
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
      } else if(tag==="blockquote"){
        flush();for(const child of element.children){result.push(new Paragraph({children:await inline(child),style:"Quote",border:{left:{style:BorderStyle.SINGLE,color:"9DA8B7",size:16,space:8}},indent:{left:320},spacing:{before:100,after:100}}));}
      } else if (/^(?:article|section|div|details|figure)$/.test(tag)) {
        flush();
        result.push(...await blocks(element, depth));
      } else if (tag === "pre") {
        flush();
        for (const line of (element.textContent ?? "").trimEnd().split("\n")) {
          result.push(new Paragraph({ children: [new TextRun({ text: line, font: "Consolas",size:19 })], style:"CodeBlock",spacing: { after: 0 },shading:{type:ShadingType.CLEAR,fill:"F3F5F7"} }));
        }
      } else if (/^(?:p|h[1-6]|summary|hr|figcaption)$/.test(tag)) {
        flush();
        const level = /^h([1-6])$/.exec(tag);
        const documentTitle=element.dataset.documentTitle==="true";
        const alignment=element.style.textAlign==="center"?AlignmentType.CENTER:element.style.textAlign==="right"?AlignmentType.RIGHT:element.style.textAlign==="justify"?AlignmentType.JUSTIFIED:undefined;
        result.push(new Paragraph({heading:documentTitle?HeadingLevel.TITLE:level?headings[Number(level[1])-1]:undefined,
          children:await inline(element),alignment,keepNext:documentTitle||!!level,keepLines:documentTitle||!!level,
          ...(tag==="hr"?{border:{bottom:{style:BorderStyle.SINGLE,size:5,color:"A0A8B4",space:4}}}:{}),
          spacing:documentTitle?{before:0,after:320}:level?{before:240,after:120}:{after:140,line:300}}));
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
    styles:{
      default:{document:{run:{font:{ascii:"Aptos",hAnsi:"Aptos",eastAsia:"Microsoft YaHei",cs:"Aptos"},size:22,color:"222222"},paragraph:{spacing:{after:140,line:300}}}},
      paragraphStyles:[
        {id:"Title",name:"Title",basedOn:"Normal",next:"Normal",quickFormat:true,run:{size:52,bold:true,color:"192433",font:{ascii:"Aptos Display",hAnsi:"Aptos Display",eastAsia:"Microsoft YaHei"}},paragraph:{keepNext:true,keepLines:true,spacing:{after:320}}},
        ...Array.from({length:6},(_,i)=>({id:"Heading"+(i+1),name:"Heading "+(i+1),basedOn:"Normal",next:"Normal",quickFormat:true,run:{size:[36,30,26,24,22,22][i]!,bold:true,color:"25374B"},paragraph:{outlineLevel:i,keepNext:true,keepLines:true,spacing:{before:240,after:120}}})),
        {id:"CodeBlock",name:"Code Block",basedOn:"Normal",run:{font:"Consolas",size:19},paragraph:{spacing:{after:0,line:260}}},
        {id:"Quote",name:"Quote",basedOn:"Normal",run:{italics:true,color:"566575"}}
      ]
    },
    numbering: { config: [{ reference: "ordered", levels: Array.from({ length: 9 }, (_, level) => ({
      level, format: LevelFormat.DECIMAL, text: `%${level + 1}.`,
      style: { paragraph: { indent: { left: 480 + level * 360, hanging: 300 } } },
    })) }] },
    sections: [{properties:{page:{size:{width:11906,height:16838,orientation:PageOrientation.PORTRAIT},margin:{top:1134,bottom:1134,left:1134,right:1134}}},children}],
  });
  return Packer.toArrayBuffer(document);
}
