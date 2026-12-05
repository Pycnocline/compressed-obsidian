import { InlinePanel } from "./inline-panel";
import { Notice, Setting, getLinkpath, type App } from "obsidian";
import { useContext, useLayoutEffect, useRef } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $createImageNode, $isImageNode, addExportVisitor$, addImportVisitor$, realmPlugin, type LexicalExportVisitor, type MdastImportVisitor, type ImageNode } from "@mdxeditor/editor";
import { $getNodeByKey, HISTORY_PUSH_TAG, SKIP_DOM_SELECTION_TAG, SKIP_SCROLL_INTO_VIEW_TAG } from "lexical";
import type { Image } from "mdast";
import { NoteContext } from "./wiki";
import { formatImageAttributes, parseImageAttributes, type ImageAttributes } from "./image-attributes";
import { ImageZoomModal } from "./image-zoom";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";
import { useImageGestures } from "./image-gestures";
import { workspaceStore } from "./workspace-store";
import { validTitle } from "./workspace-model";

export async function renameImageFromRemark(note:{app:App;path:string;autoImageNameFromRemark?:boolean},source:string,remark:string){
  if(!note.autoImageNameFromRemark||!validTitle(remark)||/^(?:[\w+.-]+:|\/\/)/.test(source))return;
  let path=source;try{path=decodeURIComponent(source);}catch{/* Leave malformed optional image metadata unchanged. */}
  const file=note.app.metadataCache.getFirstLinkpathDest(getLinkpath(path),note.path);
  const store=workspaceStore(note.app);
  if(!file||!store)return;
  try{
    const resource=store.resourceFor(file);
    if(resource.kind!=="image")return;
    const name=remark.trim();if(resource.title!==name)await store.renameResource(resource.id,name);
  }catch(error){console.warn("Compressed Obsidian: image name update failed",error);new Notice(tr("Could not update the image name.","图片名称更新失败。"));}
}


export class ImagePropertiesModal extends InlinePanel {
  constructor(app: App, private attributes: ImageAttributes, private readonly save: (attrs: ImageAttributes) => void) {super(app,"editor");}
  onOpen(): void {
    this.modalEl.classList.add("compressed-image-properties");
    this.setTitle(tr("Image properties", "图片属性"));
    let width = this.attributes.width?.toString() ?? "";
    let height = this.attributes.height?.toString() ?? "";
    let remark = this.attributes.remark;
    new Setting(this.contentEl).setName(tr("Width (px)", "宽度（像素）"))
      .setDesc(tr("Leave blank for original size.", "留空使用原始尺寸。"))
      .addText(c=>{c.inputEl.type="number";c.inputEl.inputMode="numeric";c.inputEl.min="1";c.setPlaceholder(tr("Auto","自动")).setValue(width).onChange(v=>width=v.trim());});
    new Setting(this.contentEl).setName(tr("Height (px)", "高度（像素）"))
      .setDesc(tr("Leave blank to keep aspect ratio.", "留空保持宽高比。"))
      .addText(c=>{c.inputEl.type="number";c.inputEl.inputMode="numeric";c.inputEl.min="1";c.setPlaceholder(tr("Auto","自动")).setValue(height).onChange(v=>height=v.trim());});
    new Setting(this.contentEl).setName(tr("Image remark", "图片备注")).setDesc(tr("Saved as the image's alternative text.", "保存为图片的替代文字，并在编辑器中显示。"))
      .addText(c=>c.setValue(remark).onChange(v=>remark=v));
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Apply", "应用")).setCta().onClick(()=>{
      const dimension = (v:string) => !v || (/^\d+$/.test(v)&&Number(v)>0&&Number(v)<=100000);
      if(!dimension(width)||!dimension(height)||(!width&&height)){
        new Notice(tr("Enter a positive width; height is optional.", "请输入有效的正整数宽度，高度可留空。"));return;
      }
      // Wikilink alt text must not contain link delimiters or line breaks.
      if(/[|\r\n[\]\\]/.test(remark)||/^\d+(?:x\d+)?$/.test(remark.trim())){
        new Notice(tr("Use a remark without brackets, pipes, or a size-only value.", "备注不能包含方括号、竖线、反斜杠、换行或仅由尺寸数字组成。"));return;
      }
      const attrs={remark:remark.trim(),width:width?Number(width):undefined,height:height?Number(height):undefined};
      this.close();this.save(attrs);
    }));
  }
  onClose(): void {this.contentEl.empty();}
}

export function ImageActionRow({remark, onEdit, onDelete, onPreview}: {remark:string;onEdit:()=>void;onDelete:()=>void;onPreview?:()=>void}) {
  return <span className="compressed-image-actions" contentEditable={false}>
    {remark && <span className="compressed-image-remark">{remark}</span>}
    <span className="compressed-image-controls">
      {onPreview && <button type="button" className="clickable-icon" aria-label={tr("Enlarge image","放大预览")} title={tr("Enlarge image","放大预览")}
        onMouseDown={e=>e.preventDefault()} onClick={e=>{e.preventDefault();e.stopPropagation();onPreview();}}><EditorIcon name="maximize"/></button>}

      <button type="button" className="clickable-icon compressed-image-edit" aria-label={tr("Image properties","图片属性")} title={tr("Image properties","图片属性")}
        onMouseDown={e=>e.preventDefault()} onClick={e=>{e.preventDefault();e.stopPropagation();onEdit();}}><EditorIcon name="settings"/></button>
      <button type="button" className="clickable-icon" aria-label={tr("Delete image","删除图片")} title={tr("Delete image","删除图片")}
        onMouseDown={e=>e.preventDefault()} onClick={e=>{e.preventDefault();e.stopPropagation();onDelete();}}><EditorIcon name="trash-2"/></button>
    </span>
  </span>;
}

export function NativeImageToolbar({nodeKey,alt,title,width,height,imageSource,initialImagePath}:{
  nodeKey:string; alt:string; title:string; imageSource:string; initialImagePath?:string; width?:number|"inherit";height?:number|"inherit";
}) {
  const note=useContext(NoteContext);
  const [editor]=useLexicalComposerContext();
  const actions=useRef<HTMLSpanElement>(null);
  useLayoutEffect(()=>{
    const img=actions.current?.closest('[data-editor-block-type="image"]')?.querySelector("img");
    if(!img)return;
    const w=typeof width==="number"?width:undefined,h=typeof height==="number"?height:undefined;
    img.style.width=w?w+"px":"";
    img.classList.add("cw-image-auto");
    img.style.aspectRatio=w&&h?w+" / "+h:"";
    img.style.objectFit=w&&h?"fill":"contain";
    img.classList.add("cw-image-zoomable");
    const preview=(e:MouseEvent)=>{if(note){e.preventDefault();e.stopPropagation();new ImageZoomModal(note.app,img.currentSrc||imageSource,alt||title).open();}};
    img.addEventListener("click",preview);
    return ()=>img.removeEventListener("click",preview);
  },[note,imageSource,width,height,alt,title]);
  const update=(attrs:ImageAttributes)=>{
    let source=initialImagePath||"";
    editor.update(()=>{
      const node=$getNodeByKey(nodeKey);
      if($isImageNode(node)){
        source=node.getSrc();
        node.setAltText(attrs.remark);
        node.setWidthAndHeight(attrs.width??"inherit",attrs.height??"inherit");
      }
    },{discrete:true,tag:[HISTORY_PUSH_TAG,SKIP_DOM_SELECTION_TAG,SKIP_SCROLL_INTO_VIEW_TAG]});
    if(note&&attrs.remark!==alt&&source)void renameImageFromRemark(note,source,attrs.remark);
  };
  useImageGestures(actions,editor,nodeKey,el=>el.closest('[data-editor-block-type="image"]'),size=>update({remark:alt,...size}));
  return <span ref={actions} className="compressed-image-action-wrapper"><ImageActionRow remark={alt || title} onPreview={()=>{if(note)new ImageZoomModal(note.app,imageSource,alt||title).open();}} onEdit={()=>{
    if(note)new ImagePropertiesModal(note.app,{remark:alt||"",width:typeof width==="number"?width:undefined,height:typeof height==="number"?height:undefined},update).open();
  }} onDelete={()=>editor.update(()=>{$getNodeByKey(nodeKey)?.remove();},{tag:SKIP_SCROLL_INTO_VIEW_TAG})}/></span>;
}

// Keep dimensions in portable Markdown instead of the default HTML export.
const importImage:MdastImportVisitor<Image>={
  testNode:"image",priority:10,
  visitNode:({mdastNode,actions})=>{
    const attrs=parseImageAttributes(mdastNode.alt??"");
    actions.addAndStepInto($createImageNode({src:mdastNode.url,altText:attrs.remark,title:mdastNode.title??undefined,width:attrs.width,height:attrs.height}));
  }
};
const exportImage:LexicalExportVisitor<ImageNode,Image>={
  testLexicalNode:$isImageNode,priority:10,
  visitLexicalNode:({lexicalNode:n,mdastParent,actions})=>{
    const width=n.getWidth(),height=n.getHeight();
    actions.appendToParent(mdastParent,{type:"image",url:n.getSrc(),alt:formatImageAttributes({remark:n.getAltText(),width:typeof width==="number"?width:undefined,height:typeof height==="number"?height:undefined}),title:n.getTitle()??null});
  }
};
export const portableImagePlugin=realmPlugin({
  init(realm){realm.pubIn({[addImportVisitor$]:importImage,[addExportVisitor$]:exportImage});}
});
