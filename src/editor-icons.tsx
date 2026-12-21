import type { IconKey } from "@mdxeditor/editor";
import { getIcon } from "obsidian";
import { memo, useLayoutEffect, useRef } from "react";

const icons: Record<IconKey, string> = {
  undo: "undo-2", redo: "redo-2", format_bold: "bold", format_italic: "italic",
  format_underlined: "underline", code: "code", strikeThrough: "strikethrough",
  superscript: "superscript", subscript: "subscript", format_list_bulleted: "list",
  format_list_numbered: "list-ordered", format_list_checked: "list-checks",
  format_highlight: "highlighter", link: "link", add_photo: "image-plus", table: "table",
  horizontal_rule: "minus", frontmatter: "list-tree", frame_source: "square-code",
  arrow_drop_down: "chevron-down", admonition: "message-square", rich_text: "type",
  difference: "diff", markdown: "file-text", open_in_new: "external-link",
  link_off: "unlink", edit: "pencil", content_copy: "copy", more_horiz: "ellipsis",
  more_vert: "ellipsis-vertical", close: "x", settings: "settings", delete_big: "trash-2",
  delete_small: "trash-2", format_align_center: "align-center", format_align_left: "align-left",
  format_align_right: "align-right", add_row: "plus", add_column: "plus",
  insert_col_left: "panel-left", insert_row_above: "panel-top",
  insert_row_below: "panel-bottom", insert_col_right: "panel-right", check: "check",
};

export const EditorIcon = memo(function EditorIcon({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const icon = getIcon(name) ?? getIcon("circle-help");
    if (icon) element.replaceChildren(icon);
  }, [name]);
  return <span className="compressed-editor-icon" aria-hidden="true" ref={ref} />;
});

export const editorIcon = (key: IconKey) => <EditorIcon name={icons[key]} />;
