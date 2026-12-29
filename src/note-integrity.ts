import type * as Y from "yjs";
import {editorChanges} from "./sync-text.ts";

export const MAX_NOTE_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function validateNoteText(text: string, maxBytes: number = MAX_NOTE_BYTES): void {
  if (text.includes("\0")) {
    throw Error("Note content contains NUL bytes and cannot be processed as Markdown text.");
  }
  const bytes = encoder.encode(text).byteLength;
  if (bytes > maxBytes) {
    throw Error(`Note content exceeds maximum allowed limit (${bytes} > ${maxBytes} bytes).`);
  }
}

export function detectSuspiciousCollapse(previous: string, next: string, allowEmpty = false): string | null {
  if (allowEmpty) return null;
  const trimmedPrev = previous.trim();
  if (trimmedPrev.length > 64 && next.trim().length === 0) {
    return `Refusing to replace a ${trimmedPrev.length}-character note with empty content`;
  }
  return null;
}

export function computeTextSplice(
  previous: string,
  next: string,
): { index: number; deleteCount: number; insert: string } | null {
  if (previous === next) return null;
  const minLen = Math.min(previous.length, next.length);
  let start = 0;
  while (start < minLen && previous.charCodeAt(start) === next.charCodeAt(start)) {
    start++;
  }
  if (
    start > 0 &&
    isHighSurrogate(previous.charCodeAt(start - 1)) &&
    ((start < previous.length && isLowSurrogate(previous.charCodeAt(start))) ||
      (start < next.length && isLowSurrogate(next.charCodeAt(start))))
  ) {
    start--;
  }

  let oldEnd = previous.length;
  let newEnd = next.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    previous.charCodeAt(oldEnd - 1) === next.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }
  if (
    (oldEnd > 0 &&
      oldEnd < previous.length &&
      isHighSurrogate(previous.charCodeAt(oldEnd - 1)) &&
      isLowSurrogate(previous.charCodeAt(oldEnd))) ||
    (newEnd > 0 &&
      newEnd < next.length &&
      isHighSurrogate(next.charCodeAt(newEnd - 1)) &&
      isLowSurrogate(next.charCodeAt(newEnd)))
  ) {
    oldEnd++;
    newEnd++;
  }

  return {
    index: start,
    deleteCount: oldEnd - start,
    insert: next.slice(start, newEnd),
  };
}

export function verifyRoundTrip(expected: string, actual: string, context: string): void {
  if (expected !== actual) {
    throw Error(
      `Note integrity verification failed (${context}): expected ${expected.length} chars, got ${actual.length} chars.`,
    );
  }
}

export function applyTextDiffToYText(yText: Y.Text, expectedBefore: string, next: string): boolean {
  const current = yText.toString();
  if (current !== expectedBefore) {
    throw Error(
      `Collaborative text is stale (expected ${expectedBefore.length} chars, found ${current.length} chars).`,
    );
  }
  if (expectedBefore === next) return false;

  const changes =
    expectedBefore.length + next.length <= 200_000
      ? editorChanges(expectedBefore, next)
      : undefined;

  if (changes && changes.length > 0) {
    for (let i = changes.length - 1; i >= 0; i--) {
      const change = changes[i]!;
      const delCount = change.to - change.from;
      if (delCount > 0) yText.delete(change.from, delCount);
      if (change.insert) yText.insert(change.from, change.insert);
    }
  } else {
    const splice = computeTextSplice(expectedBefore, next);
    if (!splice) return false;
    if (splice.deleteCount > 0) yText.delete(splice.index, splice.deleteCount);
    if (splice.insert) yText.insert(splice.index, splice.insert);
  }

  verifyRoundTrip(next, yText.toString(), "applyTextDiffToYText");
  return true;
}
