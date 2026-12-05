import {replaceControlCharacters} from "./data-validation.ts";
import { normalizeExportTableLinks, escapeExportLabel } from "./export-markdown";
import { isManagedNote } from "./workspace-model";
import { parseImageAttributes } from "./image-attributes";
import { workspaceStore } from "./workspace-store";
import { getLinkpath, normalizePath, type App, type TFile } from "obsidian";
import type { Nodes } from "mdast";
import { applySourceEdits, parseNote, visitNote, type SourceEdit } from "./note-ast";

export interface ExportAsset {
  name: string;
  path: string;
  url: string;
  contentType: string;
  bytes: ArrayBuffer;
  image: boolean;
}

export interface ExportSource {
  markdown: string;
  renderMarkdown: string;
  assets: ExportAsset[];
  missing: string[];
}

const mime: Record<string, string> = {
  png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4",
  flac: "audio/flac", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};
const placeholderImage = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const safeExternal = /^(?:https?:|mailto:|tel:)/i;
const absolute = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

export function safeExportName(value: string): string {
  const name = replaceControlCharacters(value).replace(/[\\/:*?"<>|]/g, "_").replace(/^[. ]+|[. ]+$/g, "").slice(0, 100);
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? "_" + name : name || "Note";
}

function plainLabel(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  return "children" in node ? node.children.map(plainLabel).join("") : "";
}

function splitWiki(raw: string): { target: string; label: string; embed: boolean } {
  const embed = raw.startsWith("!");
  const [target = "", ...rest] = raw.slice(embed ? 3 : 2, -2).replace(/\\\|/g, "|").split("|");
  return { target, label: rest.join("|"), embed };
}

function noteSection(markdown: string, target: string): string | undefined {
  const fragment = target.split("#").slice(1).join("#");
  if (!fragment) return markdown;
  if (fragment.startsWith("^")) {
    const marker = fragment.trim();
    const line = markdown.split(/\r?\n/).find(row => row.trimEnd().endsWith(" " + marker));
    return line?.trimEnd().slice(0, -marker.length).trimEnd();
  }
  const headings = parseNote(markdown).children.filter(node => node.type === "heading");
  const heading = headings.find(node => plainLabel(node).trim().toLowerCase() === fragment.trim().toLowerCase());
  const from = heading?.position?.start.offset;
  if (!heading || from === undefined) return;
  const following = headings.find(node => (node.position?.start.offset ?? -1) > from && node.depth <= heading.depth);
  return markdown.slice(from, following?.position?.start.offset);
}

export async function exportSource(app: App, sourceFile: TFile, source: string): Promise<ExportSource> {
  const assets = new Map<string, ExportAsset>();
  const missing = new Set<string>();
  const stack = new Set([sourceFile.path]);
  let transclusions = 0;

  function resolve(target: string, parent: TFile): TFile | null {
    let link = target;
    try { link = decodeURIComponent(link); } catch { /* The literal path may contain percent signs. */ }
    const path = getLinkpath(link);
    if (!path) return null;
    return app.metadataCache.getFirstLinkpathDest(path, parent.path) ??
      app.vault.getFileByPath(normalizePath((parent.parent?.path ?? "") + "/" + path)) ??
      app.vault.getFileByPath(normalizePath(path));
  }

  async function asset(file: TFile): Promise<ExportAsset> {
    const existing = assets.get(file.path);
    if (existing) return existing;
    const id = assets.size + 1;
    const logical=workspaceStore(app)?.titleFor(file)||file.name;
    const name=safeExportName(logical.toLowerCase().endsWith("."+file.extension.toLowerCase())||!file.extension?logical:logical+"."+file.extension);
    const contentType = mime[file.extension.toLowerCase()] ?? "application/octet-stream";
    const entry = { name, path: `attachments/${id}-${name}`, url: `#compressed-asset-${id}`,
      contentType, bytes: await app.vault.readBinary(file), image: contentType.startsWith("image/") };
    assets.set(file.path, entry);
    return entry;
  }

  async function collect(markdown: string, file: TFile): Promise<[string, string]> {
    markdown=normalizeExportTableLinks(markdown);
    const tree = parseNote(markdown);
    const definitions = new Map(tree.children.filter(node => node.type === "definition").map(node => [node.identifier, node.url]));
    const links: { from: number; to: number; target: string; label: string; embed: boolean; wiki?: boolean }[] = [];
    const frontmatter: SourceEdit[] = [];
    const internalProperties: SourceEdit[] = [];
    visitNote(tree, node => {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return;
      if (node.type === "yaml") {
        frontmatter.push({from,to,text:""});
        if(isManagedNote(file.path)){
          const original=markdown.slice(from,to);
          const clean=original.replace(/^compressed-id:[^\r\n]*(?:\r?\n|$)/gm,"");
          if(clean!==original)internalProperties.push({from,to,text:clean});
        }
      }
      if (node.type === "obsidianWikiLink") {
        links.push({ from, to, ...splitWiki(node.value), wiki: true });
        return false;
      }
      if (node.type === "link" || node.type === "image" || node.type === "linkReference" || node.type === "imageReference") {
        const target = "url" in node ? node.url : definitions.get(node.identifier);
        if (target) links.push({ from, to, target, label: "alt" in node ? node.alt ?? "" : plainLabel(node),
          embed: node.type === "image" || node.type === "imageReference" });
        return false;
      }
    });
    const portable: SourceEdit[] = [];
    const rendered: SourceEdit[] = [];
    for (const { from, to, target, label: alias, embed, wiki } of links) {
      const imageSize=embed&&wiki?parseImageAttributes(alias):undefined;
      const local=absolute.test(target)||target.startsWith("#")?null:resolve(target,file);
      const store=workspaceStore(app);
      const display=local?(store?.enabled?store.titleFor(local):local.extension==="md"?local.basename:local.name):target;
      const label=escapeExportLabel((imageSize?.width?imageSize.remark:alias)||display);
      if (target.startsWith("#") && !embed && !wiki) continue;
      if (absolute.test(target)) {
        if (embed || !safeExternal.test(target)) {
          const text = safeExternal.test(target) ? `[${label}](<${target.replace(/[<>\r\n]/g, "")}>)` : label;
          portable.push({ from, to, text });
          rendered.push({ from, to, text });
        }
        continue;
      }
      if (!local || (local.extension === "md" && !embed)) {
        if (!local && embed) missing.add(target);
        portable.push({ from, to, text: label });
        rendered.push({ from, to, text: label });
        continue;
      }
      if (local.extension === "md") {
        const section = stack.has(local.path) || stack.size >= 8 || transclusions >= 100 ? undefined :
          noteSection(await app.vault.cachedRead(local), target);
        if (section === undefined) {
          missing.add(target);
          portable.push({ from, to, text: label });
          rendered.push({ from, to, text: label });
          continue;
        }
        transclusions++;
        stack.add(local.path);
        const [portableNote, renderedNote] = await collect(section, local);
        stack.delete(local.path);
        portable.push({ from, to, text: `\n\n${portableNote.trim()}\n\n` });
        rendered.push({ from, to, text: `\n\n${renderedNote.trim()}\n\n` });
        continue;
      }
      try {
        const entry = await asset(local);
        const href = entry.path.split("/").map(encodeURIComponent).join("/");
        const image = embed && entry.image && entry.bytes.byteLength <= 12 * 1024 * 1024;
        portable.push({ from, to, text: `${image ? "!" : ""}[${label}](<${href}>)` });
        const renderedLabel=image&&imageSize?.width?`${label}\\|\\|cw-size:${imageSize.width}${imageSize.height?"x"+imageSize.height:""}`:label;
        rendered.push({ from, to, text: image ? `![${renderedLabel}](${placeholderImage}${entry.url})` : `[${label}](${entry.url})` });
      } catch {
        missing.add(target);
        portable.push({ from, to, text: label });
        rendered.push({ from, to, text: label });
      }
    }
    return [applySourceEdits(markdown, [...portable,...internalProperties]), applySourceEdits(markdown, [...rendered, ...frontmatter])];
  }
  const [markdown, renderMarkdown] = await collect(source, sourceFile);
  return { markdown, renderMarkdown, assets: [...assets.values()], missing: [...missing] };
}

export function assetHref(asset: ExportAsset): string {
  return asset.path.split("/").map(encodeURIComponent).join("/");
}
