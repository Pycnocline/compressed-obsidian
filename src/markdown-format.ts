import { diffArrays } from "diff";

interface OriginalLines {
  from: number;
  to: number;
  lines: string[];
}

const editableLines = (markdown: string): string[] => markdown.replace(/\n+$/, "").split("\n");
const boundedDiff = { maxEditLength: 400 };

export function preserveFormatting(original: string, normalized: string): (edited: string) => string {
  const baseline = editableLines(normalized);
  const normalization = diffArrays(baseline, editableLines(original), boundedDiff);
  const originalLines: OriginalLines[] = [];
  let offset = 0;
  let region: OriginalLines | undefined;

  for (const change of normalization ?? []) {
    if (!change.added && !change.removed) {
      region = undefined;
      offset += change.count;
      continue;
    }
    if (!region) {
      region = { from: offset, to: offset, lines: [] };
      originalLines.push(region);
    }
    if (change.removed) {
      offset += change.count;
      region.to = offset;
    } else {
      region.lines.push(...change.value);
    }
  }

  const ending = original.match(/\n+$/)?.[0] ?? "";
  return edited => {
    if (edited === normalized) return original;
    if (edited === "") return "";
    const result = editableLines(edited);
    const changes = originalLines.length ? diffArrays(baseline, result, boundedDiff) : undefined;
    const restores: OriginalLines[] = [];
    let oldOffset = 0;
    let newOffset = 0;

    for (const change of changes ?? []) {
      if (change.added) {
        newOffset += change.count;
        continue;
      }
      if (change.removed) {
        oldOffset += change.count;
        continue;
      }
      const end = oldOffset + change.count;
      for (const original of originalLines) {
        if (original.from < oldOffset || original.to > end) continue;
        if (original.from === original.to &&
          ((original.from === oldOffset && oldOffset !== 0) || (original.to === end && end !== baseline.length))) {
          continue;
        }
        const shift = newOffset - oldOffset;
        restores.push({ from: original.from + shift, to: original.to + shift, lines: original.lines });
      }
      oldOffset = end;
      newOffset += change.count;
    }

    for (const { from, to, lines } of restores.reverse()) {
      result.splice(from, to - from, ...lines);
    }
    return result.join("\n") + ending;
  };
}
