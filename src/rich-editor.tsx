import {domInstance} from "./dom-types";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { InlinePanel, InlinePicker } from "./inline-panel";
import {
  BoldItalicUnderlineToggles, CodeToggle,
  HighlightToggle, InsertFrontmatter,
  InsertThematicBreak, ListsToggle, MDXEditor, Separator, StrikeThroughSupSubToggles, UndoRedo,
  codeBlockPlugin, frontmatterPlugin, headingsPlugin, imagePlugin,
  linkDialogPlugin, linkPlugin, listsPlugin, markdownProcessingError$, markdownShortcutPlugin, quotePlugin, tablePlugin,
  thematicBreakPlugin, usePublisher, insertMarkdown$, addTopAreaChild$, addTableCellEditorChild$, addNestedEditorChild$,
  addExportVisitor$, createRootEditorSubscription$, currentSelection$, activeEditor$, rootEditor$, realmPlugin, useCellValue, currentBlockType$, editorInTable$, editorInFocus$, readOnly$, $createTableNode, $createCodeBlockNode, type Translation,
} from "@mdxeditor/editor";
import { Root as ToolbarRoot, Button as ToolbarActionButton } from "@radix-ui/react-toolbar";
import { Notice, Platform, Setting, type App, type MarkdownView, type TFile } from "obsidian";
import { Component, createContext, useContext, useMemo, type ErrorInfo, type ReactNode, type FC } from "react";
import { createPortal } from "react-dom";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot, $getSelection, $getNodeByKey, $getNearestNodeFromDOMNode, $isRangeSelection, $setSelection, $createParagraphNode, $isLineBreakNode, HISTORIC_TAG, HISTORY_PUSH_TAG, UNDO_COMMAND, REDO_COMMAND, FOCUS_COMMAND, BLUR_COMMAND, SELECTION_CHANGE_COMMAND, COMMAND_PRIORITY_BEFORE_CRITICAL, COMMAND_PRIORITY_LOW, SKIP_SCROLL_INTO_VIEW_TAG, SKIP_DOM_SELECTION_TAG, type LexicalEditor, type RangeSelection } from "lexical";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import { $insertNodeToNearestRoot } from "@lexical/utils";
import { $setBlocksType } from "@lexical/selection";
import { EditorChoice } from "./editor-choice";
import { followNoteEnd } from "./editor-end-scroll";
import { NativeCodeBlock } from "./editor-code-block";
import { NativeImageToolbar, portableImagePlugin } from "./image-properties";
import { tr, type EditorSettings } from "./settings";
import { spacingPlugin } from "./rich-spacing";
import { NoteContext, wikiPlugin } from "./wiki";
import { EditorIcon, editorIcon } from "./editor-icons";
import { workspaceStore } from "./workspace-store";
import { workspaceImportPlugin } from "./workspace-import";
import { isMetadata } from "./workspace-model";
import {makeDraftBridge,type DraftBridge} from "./collaboration-draft";
// MDXEditor exports these importer functions at runtime in the pinned 4.x
// release, although its API extractor omits their declarations.
import {importMarkdownToLexical,mdastExtensions$} from "@mdxeditor/editor";
import {markdown$,importVisitors$,syntaxExtensions$,jsxComponentDescriptors$,jsxKindMismatchPolicy$,directiveDescriptors$,codeBlockEditorDescriptors$,defaultCodeBlockLanguage$} from "@mdxeditor/editor";
import {captureToolbarSelection,restoreToolbarSelection} from "./toolbar-selection";
import {RegisteredToolbarCommands} from "./toolbar-commands";
import {exportVisitors$,jsxIsAvailable$} from "@mdxeditor/editor";
// Runtime exports of the pinned MDXEditor version, omitted from its API declarations.
import {exportLexicalTreeToMdast,exportMarkdownFromLexical,toMarkdownExtensions$,toMarkdownOptions$} from "@mdxeditor/editor";
import type {CollaborationSession} from "./collaboration-session";

const labels: Record<string, string> = {
  "toolbar.blockTypes.paragraph": "正文",
  "toolbar.blockTypes.quote": "引用",
  "toolbar.blockTypes.heading": "标题 {{level}}",
  "toolbar.blockTypeSelect.selectBlockTypeTooltip": "切换段落样式",
  "toolbar.blockTypeSelect.placeholder": "段落样式",
  "toolbar.undo": "撤销 {{shortcut}}",
  "toolbar.redo": "重做 {{shortcut}}",
  "toolbar.bold": "加粗",
  "toolbar.removeBold": "取消加粗",
  "toolbar.italic": "斜体",
  "toolbar.removeItalic": "取消斜体",
  "toolbar.strikethrough": "删除线",
  "toolbar.removeStrikethrough": "取消删除线",
  "toolbar.highlight": "高亮",
  "toolbar.removeHighlight": "取消高亮",
  "toolbar.bulletedList": "无序列表",
  "toolbar.numberedList": "有序列表",
  "toolbar.checkList": "任务列表",
  "toolbar.codeBlock": "插入代码块",
  "toolbar.table": "插入表格",
  "toolbar.editFrontmatter": "编辑属性",
  "toolbar.insertFrontmatter": "插入属性",
  "linkPreview.edit": "编辑链接",
  "linkPreview.copyToClipboard": "复制链接",
  "linkPreview.remove": "移除链接",
  "linkPreview.copied": "已复制",
  "linkPreview.open": "打开 {{url}}",
};

const translateEditor: Translation = (key, fallback, interpolations) => {
  if (key === "contentArea.editableMarkdown") return "";
  let result = labels[key] ? tr(fallback, labels[key]) : fallback;
  for (const [name, value] of Object.entries(interpolations ?? {})) {
    result = result.split(`{{${name}}}`).join(String(value));
  }
  return result;
};

// MDXEditor's default export flattens Lexical LineBreakNodes into ordinary
// Markdown newlines. A hard break must remain a break on save/reopen.
const hardBreakPlugin=realmPlugin({
  init(realm){realm.pub(addExportVisitor$,{
    priority:30,testLexicalNode:$isLineBreakNode,
    visitLexicalNode:({mdastParent,actions})=>actions.appendToParent(mdastParent,{type:"break"})
  });}
});

const CollaborationContext = createContext<CollaborationSession | undefined>(undefined);

const collaborativeUndoPlugin = realmPlugin<{ getSession: () => CollaborationSession | undefined }>({
  init(realm, options) {
    if (!options) return;
    realm.pub(createRootEditorSubscription$, (editor: LexicalEditor) => {
      const unsubUndo = editor.registerCommand(UNDO_COMMAND, () => {
        const s = options.getSession();
        if (!s?.adopted || !s.editable) return false;
        s.undo();
        return true;
      }, COMMAND_PRIORITY_BEFORE_CRITICAL);
      const unsubRedo = editor.registerCommand(REDO_COMMAND, () => {
        const s = options.getSession();
        if (!s?.adopted || !s.editable) return false;
        s.redo();
        return true;
      }, COMMAND_PRIORITY_BEFORE_CRITICAL);
      const unsubFocus = editor.registerCommand(FOCUS_COMMAND, () => {
        options.getSession()?.setFocus(true);
        return false;
      }, COMMAND_PRIORITY_LOW);
      const unsubBlur = editor.registerCommand(BLUR_COMMAND, () => {
        options.getSession()?.setFocus(false);
        return false;
      }, COMMAND_PRIORITY_LOW);
      return () => { unsubUndo(); unsubRedo(); unsubFocus(); unsubBlur(); };
    });
  },
});

const editorChromePlugin = realmPlugin<{ toolbar: HTMLElement; labelId: string; toolbarLabelId: string; onReady:(bridge:DraftBridge)=>void;onError:(error:unknown)=>void;runCommand:(id:string)=>void }>({
  init(realm, options) {
    if (!options) return;
    const NestedSelectionGuard: FC = () => {
      const [nestedEditor] = useLexicalComposerContext();
      useLayoutEffect(() => nestedEditor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          if ($getSelection() !== null) return false;
          const root = realm.getValue(rootEditor$);
          if (root && root !== nestedEditor && realm.getValue(activeEditor$) === nestedEditor) {
            realm.pub(activeEditor$, root);
          }
          return true;
        },
        COMMAND_PRIORITY_BEFORE_CRITICAL,
      ), [nestedEditor]);
      return null;
    };
    const TableCellLiveSync: FC = () => {
      const [cellEditor] = useLexicalComposerContext();
      useEffect(() => cellEditor.registerUpdateListener(({ dirtyElements, dirtyLeaves, tags, editorState }) => {
        if ((!dirtyElements.size && !dirtyLeaves.size) || tags.has(HISTORIC_TAG) || tags.has(SKIP_DOM_SELECTION_TAG) || cellEditor.isComposing()) return;
        const rootEditor = realm.getValue(rootEditor$);
        if (!rootEditor || !rootEditor.isEditable()) return;
        const element = cellEditor.getRootElement()?.closest<HTMLTableCellElement>("td,th");
        const row = element?.parentElement;
        const body = row?.parentElement;
        const table = body?.closest("table");
        if (!element || !row || !body || !table || body.tagName !== "TBODY") return;
        const y = Array.from(body.children).indexOf(row);
        const x = Array.from(row.children).filter(cell => !cell.hasAttribute("data-tool-cell")).indexOf(element);
        if (x < 0 || y < 0) return;
        const nextContents = editorState.read(() => {
          const mdast = exportLexicalTreeToMdast({
            root: $getRoot(),
            visitors: realm.getValue(exportVisitors$),
            jsxComponentDescriptors: realm.getValue(jsxComponentDescriptors$),
            jsxIsAvailable: realm.getValue(jsxIsAvailable$),
            addImportStatements: false,
          });
          const paragraph = mdast.children.find(node => node.type === "paragraph");
          return paragraph && "children" in paragraph ? paragraph.children : [];
        }, { editor: cellEditor });
        rootEditor.update(() => {
          const node = $getNearestNodeFromDOMNode(table);
          if (!node || node.getType() !== "table") return;
          const tableNode = node as unknown as {
            getRowCount?: () => number;
            getColCount?: () => number;
            updateCellContents?: (col: number, row: number, children: unknown[]) => void;
          };
          if (y >= (tableNode.getRowCount?.() ?? 0) || x >= (tableNode.getColCount?.() ?? 0)) return;
          tableNode.updateCellContents?.(x, y, nextContents);
          if ($getSelection() !== null) $setSelection(null);
        }, { discrete: true, tag: SKIP_DOM_SELECTION_TAG });
      }), [cellEditor]);
      return null;
    };
    const TableCellEditorChild: FC = () => (
      <>
        <NestedSelectionGuard />
        <TableCellLiveSync />
      </>
    );
    realm.pubIn({
      [createRootEditorSubscription$]: (editor: LexicalEditor) => {
        const unsubError = realm.sub(markdownProcessingError$, err => {
          if (err) options.onError(new Error(err.error || "Markdown processing failed"));
        });
        const unsubRoot = editor.registerRootListener(element => {
          if(element){
            element.setAttribute("aria-labelledby",options.labelId);
            const parseError=realm.getValue(markdownProcessingError$);
            if(parseError){
              queueMicrotask(()=>options.onError(new Error(parseError.error||"Markdown processing failed")));
              return;
            }
            const bridge=makeDraftBridge(editor,()=>realm.getValue(markdown$),(root,markdown)=>importMarkdownToLexical({
              root,markdown,visitors:[...realm.getValue(importVisitors$)],
              mdastExtensions:realm.getValue(mdastExtensions$),syntaxExtensions:realm.getValue(syntaxExtensions$),
              jsxComponentDescriptors:realm.getValue(jsxComponentDescriptors$),jsxKindMismatchPolicy:realm.getValue(jsxKindMismatchPolicy$),
              directiveDescriptors:realm.getValue(directiveDescriptors$),codeBlockEditorDescriptors:realm.getValue(codeBlockEditorDescriptors$),
              defaultCodeBlockLanguage:realm.getValue(defaultCodeBlockLanguage$)
            }));
            const exportMarkdown=(visitors=realm.getValue(exportVisitors$))=>exportMarkdownFromLexical({
              root:$getRoot(),visitors,jsxComponentDescriptors:realm.getValue(jsxComponentDescriptors$),
              jsxIsAvailable:realm.getValue(jsxIsAvailable$),toMarkdownExtensions:realm.getValue(toMarkdownExtensions$),
              toMarkdownOptions:realm.getValue(toMarkdownOptions$)
            }).trim();
            bridge.sourceSelection=source=>realm.getValue(activeEditor$)&&realm.getValue(activeEditor$)!==editor?undefined:
              captureToolbarSelection(editor,realm.getValue(currentSelection$),exportMarkdown,realm.getValue(exportVisitors$),source);
            bridge.restoreSourceSelection=(source,range)=>restoreToolbarSelection(editor,exportMarkdown,realm.getValue(exportVisitors$),source,range);
            queueMicrotask(()=>{
              const lateError=realm.getValue(markdownProcessingError$);
              if(lateError)options.onError(new Error(lateError.error||"Markdown processing failed"));
              else options.onReady(bridge);
            });
          }
        });
        return () => { unsubError(); unsubRoot(); };
      },
      [addTableCellEditorChild$]: TableCellEditorChild,
      [addNestedEditorChild$]: NestedSelectionGuard,
      [addTopAreaChild$]: () => createPortal(
        <ToolbarRoot className="mdxeditor-toolbar compressed-toolbar" aria-labelledby={options.toolbarLabelId}>
          <Toolbar getEditor={() => realm.getValue(activeEditor$) ?? realm.getValue(rootEditor$)} getSelection={() => realm.getValue(currentSelection$)} runCommand={options.runCommand} />
        </ToolbarRoot>,
        options.toolbar,
      ),
    });
    realm.pub(createRootEditorSubscription$, (root: LexicalEditor) => root.registerCommand(
      SELECTION_CHANGE_COMMAND,
      (_, candidate) => {
        if (candidate === root || candidate.read("pending", () => $getSelection() !== null)) return false;
        if (realm.getValue(activeEditor$) === candidate) realm.pub(activeEditor$, root);
        return true;
      },
      COMMAND_PRIORITY_BEFORE_CRITICAL,
    ));
    realm.pub(createRootEditorSubscription$, followNoteEnd);
  },
});

const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic", "heif", "tif", "tiff", "ico"]);
type PickerKind = "note" | "attachment" | "image";

function validWikiPath(file: TFile): boolean {
  return !/[\r\n|#^[\]]/.test(file.path);
}

function wikiMarkup(app: App, file: TFile, path: string, embed: boolean): string {
  const store=workspaceStore(app);
  if(store?.enabled)return store.link(file,path,embed);
  const target = app.metadataCache.fileToLinktext(file, path, file.extension === "md");
  return `${embed ? "!" : ""}[[${target.replace(/[\\\]]/g, "\\$&")}]]`;
}

async function saveAttachment(app: App, path: string, file: File): Promise<TFile> {
  const store=workspaceStore(app);
  if(store?.enabled)return store.importFile(file);
  // File.name is a basename; remove characters which cannot be represented in vault links.
  const name = file.name.replace(/[\\/:*?"<>|#^[\]\r\n]/g, "_").trim() || "attachment";
  const destination = await app.fileManager.getAvailablePathForAttachment(name, path);
  return app.vault.createBinary(destination, await file.arrayBuffer());
}

class VaultPicker extends InlinePicker<TFile> {
  constructor(app: App, private readonly kind: PickerKind, private readonly choose: (file: TFile) => void) {
    super(app,"editor");
    this.setPlaceholder(kind === "note" ? tr("Choose a note to link", "选择要链接的笔记") :
      kind === "image" ? tr("Choose a vault image", "选择库内图片") : tr("Choose a vault file", "选择库内文件"));
  }

  getItems(): TFile[] {
    const files = this.kind === "note" ? this.app.vault.getMarkdownFiles() : this.app.vault.getFiles();
    return files.filter(file => !isMetadata(file.path) && validWikiPath(file) && (this.kind !== "image" || imageExtensions.has(file.extension.toLowerCase())));
  }

  getItemText(file: TFile): string { const store=workspaceStore(this.app);return store?.enabled?store.titleFor(file)+" · "+file.path:file.path; }
  onChooseItem(file: TFile): void { this.choose(file); }
}

class AttachmentModal extends InlinePanel {
  constructor(app: App, private readonly kind: "image" | "attachment", private readonly path: string,
    private readonly valid: () => boolean, private readonly insert: (markdown: string) => void) { super(app,"editor"); }

  onOpen(): void {
    this.setTitle(this.kind === "image" ? tr("Insert image", "插入图片") : tr("Insert attachment", "插入附件"));
    const input = this.contentEl.createEl("input", { attr: { type: "file", multiple: "" } });
    input.hidden = true;
    if (this.kind === "image") input.accept = "image/*";
    new Setting(this.contentEl).setName(this.kind === "image" ? tr("Import image from device", "从设备导入图片") : tr("Import file from device", "从设备导入文件"))
      .setDesc(workspaceStore(this.app)?.enabled?tr("Store and deduplicate automatically.","自动存储并去重。"):tr("Save in the configured attachment folder.", "保存到 Obsidian 设置的附件目录。"))
      .addButton(button => button.setButtonText(tr("Import", "导入")).onClick(() => input.click()));
    const importFiles=async () => {
      const files = Array.from(input.files ?? []);
      if (!files.length || !this.valid()) return;
      this.close();
      const links: string[] = [];
      for (const file of files) {
        if (!this.valid()) break;
        try {
          if (this.kind === "image" && !file.type.startsWith("image/") && !imageExtensions.has(file.name.split(".").pop()?.toLowerCase() ?? "")) {
            throw new Error("Not an image");
          }
          const saved = await saveAttachment(this.app, this.path, file);
          links.push(wikiMarkup(this.app, saved, this.path, true));
        } catch (error) {
          console.warn("Compressed Obsidian: attachment import failed", error);
          new Notice(tr("Unable to import: ", "无法导入：") + file.name);
        }
      }
      if (links.length && this.valid()) this.insert(links.join("\n\n"));
      else if (links.length) new Notice(tr("Files were saved in the vault; the original note is no longer active.", "文件已保存到笔记库，但原笔记已不再处于编辑状态。"));
    };
    input.addEventListener("change",()=>{void importFiles().catch(error=>{console.warn("Attachment import failed",error);new Notice(tr("Unable to import files","无法导入文件"));});});
    if (this.kind === "image"){
      const row=new Setting(this.contentEl).setName(tr("Image URL","网络图片"));
      const fields=this.contentEl.createDiv({cls:"cw-url-fields"});fields.hidden=true;
      let initialized=false;
      row.addButton(button=>button.setButtonText(tr("Enter URL","输入链接")).onClick(()=>{
        fields.hidden=!fields.hidden;button.setButtonText(fields.hidden?tr("Enter URL","输入链接"):tr("Cancel","取消"));
        if(!fields.hidden&&!initialized){
          initialized=true;renderUrlFields(fields,true,"",markdown=>{if(this.valid()){this.close();this.insert(markdown);}});
        }
      }));
    }
    this.contentEl.createEl("h4",{cls:"cw-action-section-title",text:tr("From vault","来自笔记库")});
    const results=this.contentEl.createDiv({cls:"cw-attachment-results"});
    const search=results.createEl("input",{cls:"cw-picker-search",attr:{type:"search",placeholder:tr("Search vault resources","搜索库内资源")}});
    const list=results.createDiv({cls:"cw-picker-results"});
    let limit=60;
    const render=()=>{
      list.empty();const store=workspaceStore(this.app),query=search.value.toLocaleLowerCase().trim();
      const files=this.app.vault.getFiles().filter(f=>!isMetadata(f.path)&&validWikiPath(f)&&(this.kind!=="image"||imageExtensions.has(f.extension.toLowerCase()))).filter(f=>(store?.titleFor(f)||f.name).toLocaleLowerCase().includes(query)||f.path.toLocaleLowerCase().includes(query));
      for(const file of files.slice(0,limit)){
        const title=store?.titleFor(file)||file.name;
        const button=list.createEl("button",{cls:"cw-picker-item",text:title});
        if(title!==file.name)button.createSpan({cls:"cw-picker-path",text:" · "+file.path});
        button.onclick=()=>{if(this.valid()){this.close();this.insert(wikiMarkup(this.app,file,this.path,true));}};
      }
      if(!files.length)list.createEl("p",{cls:"cw-empty-text",text:tr("No matching resources","暂无匹配资源")});
      if(files.length>limit){const more=list.createEl("button",{cls:"cw-picker-more",text:tr("Show more","显示更多")});more.onclick=()=>{limit+=60;render();};}
    };
    search.addEventListener("input",()=>{limit=60;render();});render();

  }
  onClose(): void { this.contentEl.empty(); }
}

function renderUrlFields(host:HTMLElement,image:boolean,initial:string,insert:(markdown:string)=>void){
  let url="",text=initial;
  new Setting(host).setName(tr("URL","链接地址")).addText(control=>{
    control.inputEl.type="url";control.inputEl.autocapitalize="none";control.inputEl.spellcheck=false;
    control.setPlaceholder("https://").onChange(value=>url=value.trim());
  });
  new Setting(host).setName(image?tr("Alt text","替代文本"):tr("Display text","显示文字")).addText(control=>control.setValue(text).onChange(value=>text=value));
  new Setting(host).addButton(button=>button.setButtonText(tr("Insert","插入")).setCta().onClick(()=>{
    const allowed=image?/^https?:\/\//i:/^(?:https?:\/\/|mailto:|tel:|obsidian:)/i;
    if(!allowed.test(url)||/[\s<>]/.test(url)){new Notice(tr("Enter a valid URL.","请输入有效链接。"));return;}
    const label=(text||(image?"":url)).replace(/[\\[\]]/g,"\\$&").replace(/[\r\n]+/g," ");
    insert(`${image?"!":""}[${label}](<${url}>)`);
  }));
}
class UrlModal extends InlinePanel {
  constructor(app:App,private readonly image:boolean,private text:string,private readonly insert:(markdown:string)=>void){super(app,"editor");}
  onOpen(){
    this.setTitle(this.image?tr("Image URL","网络图片"):tr("Insert link","插入链接"));
    renderUrlFields(this.contentEl,this.image,this.text,markdown=>{this.close();this.insert(markdown);});
  }
  onClose(){this.contentEl.empty();}
}

function focusInsertedBlock(editor: LexicalEditor, key: string) {
  const win=editor.getRootElement()?.ownerDocument.defaultView;
  if(!win) return;
  let attempts=0;
  const tryFocus=()=>{
    const host=editor.getElementByKey(key);
    if(!host?.isConnected){
      if(++attempts<30)win.requestAnimationFrame(tryFocus);
      return;
    }
    const cell=host.querySelector<HTMLElement>("table tr > :is(th,td):not([data-tool-cell]) [contenteditable=true]");
    const code=host.querySelector<HTMLElement>(".compressed-code-body .cm-content");
    const target=cell??code;
    if(!target){if(++attempts<30)win.requestAnimationFrame(tryFocus);return;}
    // The root selection was never scrolled into view. Focus the real nested
    // editor once, then adjust only the document scroller if necessary.
    if(cell)cell.closest("td,th")?.dispatchEvent(new MouseEvent("click",{bubbles:true}));
    target.focus({preventScroll:true});
    const scroll=host.closest<HTMLElement>(".compressed-note-scroll");
    if(scroll){
      const b=target.getBoundingClientRect(),r=scroll.getBoundingClientRect(),style=getComputedStyle(scroll);
      const top=r.top+(parseFloat(style.scrollPaddingTop)||0)+12;
      const bottom=r.bottom-(parseFloat(style.scrollPaddingBottom)||0)-12;
      if(b.bottom>bottom)scroll.scrollTop+=b.bottom-bottom;
      else if(b.top<top)scroll.scrollTop-=top-b.top;
    }
  };
  win.requestAnimationFrame(tryFocus);
}

function ToolbarButton({title,onClick,disabled=false,children,className}:{title:string;onClick:()=>void;disabled?:boolean;children:ReactNode;className?:string}){
  return <ToolbarActionButton type="button" className={className} data-toolbar-item aria-label={title} disabled={disabled} onMouseDown={e=>e.preventDefault()} onClick={onClick}>{children}</ToolbarActionButton>;
}
function CollaborationUndoRedo({session,getEditor,readOnly}:{session:CollaborationSession;getEditor:()=>LexicalEditor|null;readOnly:boolean}){
  const {undo,redo}=useSyncExternalStore(listener=>session.subscribe(listener),()=>session.historyAvailability);
  const commandKey=Platform.isMacOS||Platform.isIosApp?"⌘":"Ctrl+";
  return <>
    <ToolbarButton title={tr("Undo","撤销")+" "+commandKey+"Z"} disabled={readOnly||!undo}
      onClick={()=>getEditor()?.dispatchCommand(UNDO_COMMAND,undefined)}><EditorIcon name="undo-2" /></ToolbarButton>
    <ToolbarButton title={tr("Redo","重做")+" "+commandKey+"Y"} disabled={readOnly||!redo}
      onClick={()=>getEditor()?.dispatchCommand(REDO_COMMAND,undefined)}><EditorIcon name="redo-2" /></ToolbarButton>
  </>;
}
function Toolbar({ getEditor, getSelection,runCommand }: { getEditor: () => LexicalEditor | null; getSelection: () => RangeSelection | null; runCommand:(id:string)=>void }) {
  const collaboration = useContext(CollaborationContext);
  const note = useContext(NoteContext);
  const insert = usePublisher(insertMarkdown$);
  const blockType = useCellValue(currentBlockType$);
  const inTable = useCellValue(editorInTable$);
  const editorFocus = useCellValue(editorInFocus$);
  const readOnly = useCellValue(readOnly$);
  const inCode = editorFocus?.editorType === "codeblock";
  const blockChoices = [{value:"paragraph",label:tr("Paragraph","正文")},{value:"quote",label:tr("Quote","引用")},...Array.from({length:6},(_,i)=>({value:"h"+(i+1),label:tr("Heading "+(i+1),"标题 "+(i+1))}))];
  const changeBlock = (type:string) => {
    const editor=getEditor(); if(!editor) return;
    editor.update(()=>{
      let selection=$getSelection();
      if(!$isRangeSelection(selection)){
        const saved=getSelection();
        if(saved && $getNodeByKey(saved.anchor.key) && $getNodeByKey(saved.focus.key)){
          selection=saved.clone();$setSelection(selection);
        }
      }
      if($isRangeSelection(selection)){
        $setBlocksType(selection,()=> type==="quote"?$createQuoteNode():type==="paragraph"?$createParagraphNode():$createHeadingNode(type as "h1"|"h2"|"h3"|"h4"|"h5"|"h6"));
      }
    },{tag:[HISTORY_PUSH_TAG,SKIP_SCROLL_INTO_VIEW_TAG]});
    editor.getRootElement()?.focus({preventScroll:true});
  };
  const insertBlock = (kind:"table"|"code") => {
    const editor=getEditor();if(!editor || inTable || inCode || readOnly)return;
    let key:string|undefined;
    editor.update(()=>{
      if(!$isRangeSelection($getSelection())){
        const saved=getSelection();
        if(saved && $getNodeByKey(saved.anchor.key) && $getNodeByKey(saved.focus.key))$setSelection(saved.clone());
        else $getRoot().selectEnd();
      }
      const node=kind==="table"?$createTableNode({type:"table",children:Array.from({length:3},()=>({type:"tableRow",children:Array.from({length:3},()=>({type:"tableCell",children:[]}))}))}):$createCodeBlockNode({code:"",language:"",meta:""});
      $insertNodeToNearestRoot(node);
      key=node.getKey();
      $setSelection(null);
    },{tag:[HISTORY_PUSH_TAG,SKIP_DOM_SELECTION_TAG,SKIP_SCROLL_INTO_VIEW_TAG],onUpdate:()=>{if(key)focusInsertedBlock(editor,key);}});
  };
  const capture = () => {
    const editor = getEditor();
    if (!note || !editor) return;
    const range = editor.getEditorState().read(() => {
      const selection = $getSelection() ?? getSelection();
      return $isRangeSelection(selection) && $getNodeByKey(selection.anchor.key) && $getNodeByKey(selection.focus.key) ? selection.clone() : null;
    });
    const selectedText = editor.getEditorState().read(() => range?.getTextContent() ?? "");
    const valid = () => getEditor() === editor && !!editor.getRootElement()?.isConnected && note.view.file?.path === note.path;
    const apply = (markdown: string) => {
      if (!valid()) {
        new Notice(tr("The original note is no longer active.", "原笔记已不再处于编辑状态。")); return;
      }
      try {
        editor.update(() => {
          if (range && $getNodeByKey(range.anchor.key) && $getNodeByKey(range.focus.key)) $setSelection(range.clone());
          else $getRoot().selectEnd();
        }, { discrete: true });
        insert(markdown);
      } catch (error) {
        console.warn("Compressed Obsidian: unable to restore insertion point", error);
        new Notice(tr("Could not insert at the original cursor.", "无法在原光标位置插入。"));
      }
    };
    return { valid, apply, selectedText };
  };
  const openPicker = () => {
    const selection = capture();
    if (note && selection) new VaultPicker(note.app, "note", file => selection.apply(wikiMarkup(note.app, file, note.path, false))).open();
  };
  const openAttachment = (kind: "image" | "attachment") => {
    const selection = capture();
    if (note && selection) new AttachmentModal(note.app, kind, note.path, selection.valid, selection.apply).open();
  };
  const openLink = () => {
    const selection = capture();
    if (note && selection) new UrlModal(note.app, false, selection.selectedText, selection.apply).open();
  };

  return (
    <>
      {collaboration?<CollaborationUndoRedo session={collaboration} getEditor={getEditor} readOnly={readOnly}/>:<UndoRedo />}
      {note?.editTags&&<ToolbarButton className="cw-note-tags-button" title={tr("Edit note tags","编辑笔记标签")} disabled={readOnly} onClick={note.editTags}><EditorIcon name="tags"/></ToolbarButton>}
      <Separator />
      <EditorChoice label={tr("Block type","段落样式")} value={blockType||"paragraph"} items={blockChoices} onChange={changeBlock} disabled={inCode||inTable||readOnly} />
      <BoldItalicUnderlineToggles options={["Bold", "Italic"]} />
      <StrikeThroughSupSubToggles options={["Strikethrough"]} />
      <HighlightToggle />
      <CodeToggle />
      <ListsToggle />
      <Separator />
      <ToolbarButton title={tr("Insert link", "插入链接")} onClick={openLink}><EditorIcon name="link" /></ToolbarButton>
      <ToolbarButton title={tr("Insert wikilink", "插入双链")} onClick={openPicker}><EditorIcon name="link-2" /></ToolbarButton>
      <ToolbarButton title={tr("Insert attachment", "插入附件")} onClick={() => openAttachment("attachment")}><EditorIcon name="paperclip" /></ToolbarButton>
      <ToolbarButton title={tr("Insert image", "插入图片")} onClick={() => openAttachment("image")}><EditorIcon name="image-plus" /></ToolbarButton>
      <ToolbarButton title={tr("Insert Table","插入表格")} disabled={inTable||inCode||readOnly} onClick={()=>insertBlock("table")}><EditorIcon name="table"/></ToolbarButton>
      <ToolbarButton title={tr("Insert Code Block","插入代码块")} disabled={inTable||inCode||readOnly} onClick={()=>insertBlock("code")}><EditorIcon name="square-code"/></ToolbarButton>
      <InsertThematicBreak />
      <InsertFrontmatter />
      {note&&<><Separator/><RegisteredToolbarCommands app={note.app} view={note.view} run={runCommand} readOnly={readOnly}/></>}
    </>
  );
}

export class RichEditorBoundary extends Component<{
  children: ReactNode; onError: (error: unknown) => void;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Compressed Obsidian: rich editor failed", error, info.componentStack);
    this.props.onError(error);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

interface RichEditorProps {
  app: App;
  view: MarkdownView;
  path: string;
  source: string;
  settings: EditorSettings;
  autoSpacing: () => boolean;
  overlay: HTMLElement;
  toolbarHost: HTMLElement;
  contentLabelId: string;
  toolbarLabelId: string;
  onEditTags:()=>void;
  onToolbarCommand:(id:string)=>void;
  onChange: (markdown: string, initial: boolean) => void;
  onError: (error: unknown) => void;
  onReady:(bridge:DraftBridge)=>void;
  collaboration?:CollaborationSession;
}

export function RichEditor({ app, view, path, source, settings, autoSpacing, overlay, toolbarHost, contentLabelId, toolbarLabelId, onEditTags, onToolbarCommand, onChange, onError, onReady, collaboration }: RichEditorProps) {
  const editTagsRef = useRef(onEditTags);
  editTagsRef.current = onEditTags;
  const toolbarCommandRef = useRef(onToolbarCommand);
  toolbarCommandRef.current = onToolbarCommand;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const collaborationRef = useRef(collaboration);
  collaborationRef.current = collaboration;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const stableEditTags = useMemo(() => () => editTagsRef.current(), []);
  const stableToolbarCommand = useMemo(() => (id: string) => toolbarCommandRef.current(id), []);
  const stableError = useMemo(() => (error: unknown) => errorRef.current(error), []);
  const stableChange = useMemo(() => (md: string, initial: boolean) => changeRef.current(md, initial), []);
  useEffect(()=>{
    const doc=toolbarHost.ownerDocument,win=doc.defaultView;
    if(!win)return;
    let timer:number|undefined,anchor:HTMLElement|undefined,tooltip:HTMLElement|undefined,dismissBound=false;
    const unbindDismiss=()=>{
      if(!dismissBound)return;dismissBound=false;
      doc.removeEventListener("scroll",hide,true);doc.removeEventListener("keydown",hide,true);
      win.removeEventListener("resize",hide);win.visualViewport?.removeEventListener("resize",hide);win.visualViewport?.removeEventListener("scroll",hide);
    };
    const bindDismiss=()=>{
      if(dismissBound)return;dismissBound=true;
      doc.addEventListener("scroll",hide,{capture:true,passive:true});doc.addEventListener("keydown",hide,true);
      win.addEventListener("resize",hide,{passive:true});win.visualViewport?.addEventListener("resize",hide,{passive:true});win.visualViewport?.addEventListener("scroll",hide,{passive:true});
    };
    const hide=()=>{
      if(timer!==undefined)win.clearTimeout(timer);
      timer=undefined;anchor=undefined;tooltip?.remove();tooltip=undefined;
      unbindDismiss();
    };
    const target=(event:Event)=>domInstance(event.target,Element)?event.target.closest<HTMLElement>(".compressed-toolbar button[aria-label]"):null;
    const show=(button:HTMLElement)=>{
      if(!button.isConnected||!toolbarHost.contains(button)||button.matches(":disabled,[data-disabled]"))return;
      const label=button.getAttribute("aria-label");if(!label)return;
      bindDismiss();
      tooltip=doc.createElement("div");tooltip.className="tooltip compressed-toolbar-tooltip";tooltip.textContent=label;tooltip.classList.add("cw-tooltip-pending");
      tooltip.setAttribute("aria-hidden","true");
      // Append to the window body rather than the clipped editor viewport.
      doc.body.append(tooltip);
      const r=button.getBoundingClientRect(),t=tooltip.getBoundingClientRect(),vv=win.visualViewport;
      const left=(vv?.offsetLeft??0)+6,right=Math.min(win.innerWidth,vv?vv.offsetLeft+vv.width:win.innerWidth)-6;
      const top=(vv?.offsetTop??0)+6,bottom=Math.min(win.innerHeight,vv?vv.offsetTop+vv.height:win.innerHeight)-6;
      const x=Math.max(left,Math.min((r.left+r.right-t.width)/2,right-t.width));
      const y=r.bottom+t.height+8<=bottom?r.bottom+8:Math.max(top,r.top-t.height-8);
      tooltip.style.left=Math.round(x)+"px";tooltip.style.top=Math.round(y)+"px";tooltip.classList.remove("cw-tooltip-pending");
    };
    const schedule=(button:HTMLElement)=>{
      if(anchor===button)return;
      hide();anchor=button;bindDismiss();timer=win.setTimeout(()=>{timer=undefined;show(button);},350);
    };
    const over=(event:PointerEvent)=>{if(event.pointerType!=="mouse")return;const button=target(event);if(button)schedule(button);};
    const out=(event:PointerEvent)=>{if(anchor&&!(domInstance(event.relatedTarget,Node)&&anchor.contains(event.relatedTarget)))hide();};
    const focus=(event:FocusEvent)=>{const button=target(event);if(button?.matches(":focus-visible"))schedule(button);};
    const normalize=()=>{for(const button of toolbarHost.querySelectorAll<HTMLElement>("button[title]"))button.removeAttribute("title");};
    const observer=new MutationObserver(normalize);observer.observe(toolbarHost,{childList:true,subtree:true,attributes:true,attributeFilter:["title"]});normalize();
    toolbarHost.addEventListener("pointerover",over);
    toolbarHost.addEventListener("pointerout",out);
    toolbarHost.addEventListener("focusin",focus);
    toolbarHost.addEventListener("focusout",hide);
    toolbarHost.addEventListener("pointerdown",hide,true);
    return()=>{hide();observer.disconnect();toolbarHost.removeEventListener("pointerover",over);toolbarHost.removeEventListener("pointerout",out);toolbarHost.removeEventListener("focusin",focus);toolbarHost.removeEventListener("focusout",hide);toolbarHost.removeEventListener("pointerdown",hide,true);};
  },[toolbarHost]);
  const note = useMemo(() => ({ app, view, path, autoImageNameFromRemark:settings.autoImageNameFromRemark,editTags:settings.workspaceEnabled?stableEditTags:undefined }), [app, path, view,settings.autoImageNameFromRemark,settings.workspaceEnabled,stableEditTags]);
  const plugins = useMemo(() => {
    const openLink = (url: string) => {
      if (/^(?:https?:|mailto:|tel:|obsidian:)/i.test(url)) {
        overlay.ownerDocument.defaultView?.open(url, "_blank", "noopener,noreferrer");
      } else if (!/^(?:[\w+.-]+:|\/\/)/.test(url)) {
        app.workspace.setActiveLeaf(view.leaf, { focus: false });
        void app.workspace.openLinkText(url, path, false);
      }
    };

    return [
      wikiPlugin(), workspaceImportPlugin({app,view,path}), spacingPlugin({ enabled: autoSpacing }), headingsPlugin(), listsPlugin(), quotePlugin(), thematicBreakPlugin(),
      tablePlugin(), frontmatterPlugin(), linkPlugin({ disableAutoLink: false }),
      linkDialogPlugin({ onClickLinkCallback: openLink }),
      imagePlugin({
        allowSetImageDimensions: false,
        EditImageToolbar: NativeImageToolbar as unknown as FC,
        disableImageResize: true,
        imagePreviewHandler: async url => {
          if (/^(?:[\w+.-]+:|\/\/)/.test(url)) return url;
          let link = url;
          try { link = decodeURIComponent(url); } catch { /* Keep a literal percent sign. */ }
          const file = app.metadataCache.getFirstLinkpathDest(link, path);
          return file ? app.vault.getResourcePath(file) : url;
        },
        imageUploadHandler: async image => {
          const file = await saveAttachment(app, path, image);
          const link = app.metadataCache.fileToLinktext(file, path, false);
          return link.split("/").map(part => encodeURIComponent(part).replace(/[()]/g,
            character => character === "(" ? "%28" : "%29")).join("/");
        },
      }),
      portableImagePlugin(),hardBreakPlugin(),
      codeBlockPlugin({codeBlockEditorDescriptors:[{match:()=>true,priority:0,Editor:NativeCodeBlock}]}),
      markdownShortcutPlugin(),
      editorChromePlugin({ toolbar: toolbarHost, labelId: contentLabelId, toolbarLabelId,onReady,onError:stableError,runCommand:stableToolbarCommand }),
      collaborativeUndoPlugin({ getSession: () => collaborationRef.current }),
    ];
  }, [app, autoSpacing, contentLabelId, overlay, path, toolbarHost, toolbarLabelId, view,stableError,stableToolbarCommand]);

  return (
    <NoteContext.Provider value={note}>
      <CollaborationContext.Provider value={collaboration}>
        <RichEditorBoundary onError={onError}>
          <MDXEditor
            markdown={source}
            readOnly={false}
            plugins={plugins}
            onChange={stableChange}
            onError={onError}
            overlayContainer={overlay}
            iconComponentFor={editorIcon}
            translation={translateEditor}
            spellCheck={settings.spellcheck}
            trim={false}
            suppressHtmlProcessing
            contentEditableClassName="compressed-note-content markdown-rendered"
            toMarkdownOptions={{ bullet: "-", fences: true }}
          />
        </RichEditorBoundary>
      </CollaborationContext.Provider>
    </NoteContext.Provider>
  );
}
