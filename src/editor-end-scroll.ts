import { COLLABORATION_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, type LexicalEditor } from "lexical";

export function followNoteEnd(editor: LexicalEditor): () => void {
  let cancelFrame: (() => void) | undefined;
  const unsubscribe = editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, tags }) => {
    if ((!dirtyElements.size && !dirtyLeaves.size) || tags.has(COLLABORATION_TAG) ||
      tags.has(SKIP_DOM_SELECTION_TAG) || tags.has(SKIP_SCROLL_INTO_VIEW_TAG)) return;

    const root = editor.getRootElement();
    const doc = root?.ownerDocument;
    const win = doc?.defaultView;
    if (!root || !doc || !win || doc.activeElement !== root) return;

    cancelFrame?.();
    const id = win.requestAnimationFrame(() => {
      cancelFrame = undefined;
      if (editor.getRootElement() !== root || doc.activeElement !== root ||
        root.closest(".compressed-editor-staging")) return;
      const selection = doc.getSelection();
      const lastBlock = root.lastElementChild;
      const anchor = selection?.anchorNode;
      if (!selection?.isCollapsed || !selection.rangeCount || !anchor || !lastBlock?.contains(anchor)) return;

      const anchorElement = anchor.nodeType === 1 ? anchor as Element : anchor.parentElement;
      if (!anchorElement) return;
      const range = selection.getRangeAt(0).getBoundingClientRect();
      const caret = range.height ? range : anchorElement.getBoundingClientRect();
      const lineHeight = Number.parseFloat(win.getComputedStyle(anchorElement).lineHeight) || caret.height;
      // A long last paragraph can wrap. Leave earlier visual lines alone.
      if (!caret.height || lastBlock.getBoundingClientRect().bottom - caret.bottom > Math.max(4, lineHeight / 2)) return;

      const scroller = root.closest<HTMLElement>(".compressed-note-scroll");
      if (scroller && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    });
    cancelFrame = () => win.cancelAnimationFrame(id);
  });

  return () => {
    unsubscribe();
    cancelFrame?.();
  };
}
