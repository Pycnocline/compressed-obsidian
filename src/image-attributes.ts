export interface ImageAttributes {
  remark: string;
  width?: number;
  height?: number;
}

/** Obsidian's native image alias convention: remark|widthxheight. */
export function parseImageAttributes(value: string): ImageAttributes {
  const parts = value.split("|");
  const size = /^(\d+)(?:x(\d+))?$/.exec(parts[parts.length - 1] ?? "");
  const width = size ? Number(size[1]) : undefined;
  const height = size?.[2] ? Number(size[2]) : undefined;
  if (width && Number.isSafeInteger(width) && (height === undefined || (height > 0 && Number.isSafeInteger(height)))) {
    return {remark:parts.slice(0,-1).join("|"),width,height};
  }
  return {remark:value};
}

export function formatImageAttributes({remark,width,height}: ImageAttributes): string {
  const size = width ? String(width) + (height ? "x" + height : "") : "";
  return [remark, size].filter(Boolean).join("|");
}
