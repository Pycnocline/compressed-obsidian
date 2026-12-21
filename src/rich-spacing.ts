import { createRootEditorSubscription$, realmPlugin } from "@mdxeditor/editor";
import {
  $getNodeByKey, $getSelection, $hasUpdateTag, $isRangeSelection, $isTextNode,
  COMMAND_PRIORITY_HIGH, COMPOSITION_END_COMMAND, HISTORIC_TAG, TextNode,
} from "lexical";
import { spacingOffsets } from "./spacing";

export const spacingPlugin = realmPlugin<{ enabled: () => boolean }>({
  init(realm, options) {
    realm.pub(createRootEditorSubscription$, editor => {
      let composition = "";
      const unbindComposition = editor.registerCommand(COMPOSITION_END_COMMAND, event => {
        composition = event.data ?? "";
        queueMicrotask(() => { composition = ""; });
        return false;
      }, COMMAND_PRIORITY_HIGH);

      const unbindTransform = editor.registerNodeTransform(TextNode, node => {
        if (!options?.enabled() || editor.isComposing() || $hasUpdateTag(HISTORIC_TAG) ||
          node.hasFormat("code") || node.isToken() || node.isSegmented()) return;

        const selection = $getSelection();
        const key = node.getKey();
        if (!$isRangeSelection(selection) || !selection.isCollapsed() ||
          selection.anchor.key !== key || selection.anchor.type !== "text") return;

        const root = editor.getRootElement();
        if (!root?.contains(root.ownerDocument.activeElement)) return;
        if (node.getParents().some(parent => ["link", "autolink", "code"].includes(parent.getType()))) return;

        const value = node.getTextContent();
        const previous = editor.getEditorState().read(() => {
          const oldNode = $getNodeByKey(key);
          return $isTextNode(oldNode) ? oldNode.getTextContent() : "";
        });
        let from = 0;
        let to = value.length;
        let oldEnd = previous.length;
        while (from < to && from < oldEnd && value[from] === previous[from]) from++;
        while (to > from && oldEnd > from && value[to - 1] === previous[oldEnd - 1]) {
          to--;
          oldEnd--;
        }
        if (from === to && composition) {
          to = selection.anchor.offset;
          from = Math.max(0, to - composition.length);
        }
        if (from === to) return;
        const offsets = spacingOffsets(value, from, to);
        if (!offsets.length) return;

        const caret = selection.anchor.offset;
        let insertedBeforeCaret = 0;
        for (const offset of offsets.reverse()) {
          node.spliceText(offset, 0, " ");
          if (offset < caret) insertedBeforeCaret++;
        }
        if (insertedBeforeCaret) node.select(caret + insertedBeforeCaret, caret + insertedBeforeCaret);
      });
      return () => {
        unbindTransform();
        unbindComposition();
      };
    });
  },
});
