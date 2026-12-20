import {parseRecord,isList,isRecord,isString,isFiniteNumber} from "./data-validation.ts";
import {domInstance} from "./dom-types";
import { Component, MarkdownRenderer, getLinkpath, type TFile } from "obsidian";
import { useContext, useEffect, useRef, useState } from "react";
import { NoteContext } from "./wiki";
import { workspaceStore } from "./workspace-store";
import { ImageZoomModal } from "./image-zoom";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";
import { isDocumentFormat, documentViewsEnabled, openDocumentResource } from "./document-view";

export const imagePath = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic|heif|tiff?|ico)(?:[?#].*)?$/i;
export const audioPath = /\.(?:mp3|wav|m4a|3gp|flac|ogg|oga|opus|aac)(?:[?#].*)?$/i;
export const videoPath = /\.(?:mp4|webm|ogv|mov|mkv|m4v)(?:[?#].*)?$/i;
export const nonImageAttachment = /\.(?:pdf|md|canvas|base|txt|csv|json|zip|docx|rtf|epub|html?|xml|xlsx|pptx|mp3|wav|m4a|3gp|flac|ogg|oga|opus|aac|mp4|webm|ogv|mov|mkv|m4v)(?:[?#].*)?$/i;
const external = /^https?:\/\//i;

type CanvasNode = {id:string;x:number;y:number;width:number;height:number;type:string;text?:string;file?:string;url?:string;label?:string};
type CanvasEdge = {fromNode:string;toNode:string};

/** Canvas has a native file-card embed, not an inline canvas surface. Provide a
 * bounded read-only overview while keeping the native open-in-canvas action. */
function CanvasOverview({file}: {file:TFile}) {
  const note=useContext(NoteContext);
  const [graph,setGraph]=useState<{nodes:CanvasNode[];edges:CanvasEdge[]}>();
  useEffect(()=>{
    if(!note || file.stat.size>2_000_000) return;
    let alive=true;
    const load=async()=>{
      try{
        const data=parseRecord(await note.app.vault.cachedRead(file));
        if(!isList(data.nodes))return;
        const nodes:CanvasNode[]=data.nodes.slice(0,500).filter((n):n is CanvasNode=>isRecord(n)&&isString(n.id)&&isFiniteNumber(n.x)&&isFiniteNumber(n.y)&&isFiniteNumber(n.width)&&isFiniteNumber(n.height)&&n.width>0&&n.height>0&&["type","text","file","url","label","color"].every(k=>n[k]===undefined||isString(n[k])));
        const edges:CanvasEdge[]=isList(data.edges)?data.edges.slice(0,1000).filter((e):e is CanvasEdge=>isRecord(e)&&isString(e.fromNode)&&isString(e.toNode)):[];
        if(alive)setGraph({nodes,edges});
      }catch{if(alive)setGraph(undefined);}
    };
    void load();
    const event=note.app.vault.on("modify",changed=>{if(changed===file)void load();});
    return()=>{alive=false;note.app.vault.offref(event);};
  },[note,file]);
  if(!graph?.nodes.length)return null;
  const {nodes,edges}=graph;
  const minX=Math.min(...nodes.map(n=>n.x))-24,minY=Math.min(...nodes.map(n=>n.y))-24;
  const width=Math.max(...nodes.map(n=>n.x+n.width))-minX+24,height=Math.max(...nodes.map(n=>n.y+n.height))-minY+24;
  const byId=new Map(nodes.map(n=>[n.id,n]));
  const font=Math.max(14,Math.min(width,height)/26);
  const label=(n:CanvasNode)=>String(n.label||n.text||n.file||n.url||n.type||"").replace(/\s+/g," ").slice(0,80);
  return <span className="compressed-canvas-overview"><svg role="img" aria-label={tr("Canvas overview","白板预览")} viewBox={`${minX} ${minY} ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
    {edges.map((e,i)=>{const a=byId.get(e.fromNode),b=byId.get(e.toNode);return a&&b?<line key={i} x1={a.x+a.width/2} y1={a.y+a.height/2} x2={b.x+b.width/2} y2={b.y+b.height/2} stroke="var(--text-faint)" strokeWidth={Math.max(2,font/8)}/>:null;})}
    {[...nodes].sort((a,b)=>Number(b.type==="group")-Number(a.type==="group")).map(n=><g key={n.id}>
      <rect x={n.x} y={n.y} width={n.width} height={n.height} rx={Math.min(12,font/2)} fill={n.type==="group"?"none":"var(--background-secondary)"} stroke="var(--background-modifier-border-focus)" strokeWidth={Math.max(2,font/10)}/>
      <text x={n.x+font*.5} y={n.y+font*1.3} fontSize={font} fill="var(--text-normal)">{label(n).slice(0,Math.max(1,Math.floor(n.width/(font*.65))-2))}</text>
    </g>)}
  </svg></span>;
}

export function AttachmentPreview({markdown,target,remark="",image=false}: {markdown:string;target:string;remark?:string;image?:boolean}) {
  const note=useContext(NoteContext);
  const element=useRef<HTMLSpanElement>(null);
  const [failed,setFailed]=useState(false);
  const file=note&&!external.test(target)?note.app.metadataCache.getFirstLinkpathDest(getLinkpath(target),note.path):null;
  const isCanvas=file?.extension==="canvas";
  const store=note?workspaceStore(note.app):undefined;
  const open=()=>{
    if(!note)return;
    if(external.test(target)) {element.current?.ownerDocument.defaultView?.open(target,"_blank","noopener,noreferrer");return;}
    note.app.workspace.setActiveLeaf(note.view.leaf,{focus:false});
    if(file&&isDocumentFormat(file)&&documentViewsEnabled(note.app)){void openDocumentResource(note.app,file);return;}
    void note.app.workspace.openLinkText(target,note.path,false);
  };
  const isRemoteMedia=external.test(target)&&(videoPath.test(target)||audioPath.test(target));
  useEffect(()=>{
    if(!note||!element.current||isRemoteMedia)return;
    setFailed(false);
    const outer=element.current;
    const host=outer.ownerDocument.createElement("span");
    host.className="compressed-embed-surface markdown-rendered";
    outer.append(host);
    const child=new Component();child.load();
    let alive=true,pending=false;
    const normalize=()=>{
      // MarkdownRenderer may use Obsidian's single-page snapshot mode. Its
      // canvas is moved out of the interactive PDF viewer by the host itself.
      for (const pdf of host.querySelectorAll(".pdf-embed")) {
        pdf.classList.toggle("compressed-pdf-static", !!pdf.querySelector(":scope > .canvasWrapper > canvas"));
      }
      for (const img of host.querySelectorAll("img")) {
        img.decoding = "async";
        const w = Number(img.getAttribute("width")), h = Number(img.getAttribute("height"));
        if (w > 0) img.style.width = w + "px";
        if (w > 0 && h > 0) { img.style.aspectRatio = w + " / " + h; img.classList.add("cw-image-stretched"); }
        img.classList.add("cw-image-auto");
      }
      for(const media of host.querySelectorAll("video")){
        media.playsInline=true;media.setAttribute("playsinline","");
        media.preload="metadata";
      }
    };
    const scheduleNormalize=()=>{
      if(!alive||pending)return;
      pending=true;
      queueMicrotask(()=>{pending=false;if(alive)normalize();});
    };
    const observer=new MutationObserver(scheduleNormalize);observer.observe(host,{childList:true,subtree:true});
    void MarkdownRenderer.render(note.app,markdown,host,note.path,child).then(()=>{
      if(alive)normalize();
    }).catch(error=>{
      if(alive){setFailed(true);console.warn("Compressed Obsidian: embed preview failed",error);}
    });
    return()=>{alive=false;observer.disconnect();child.unload();host.remove();};
  },[note,markdown,isRemoteMedia]);
  return <span className={"compressed-attachment-preview"+(image?" compressed-image-preview-inline":"")} contentEditable={false}>
    <span className="compressed-embed-render" ref={element} onClick={event=>{
      const img=domInstance(event.target,HTMLImageElement)?event.target:null;
      if(img && image && note){event.preventDefault();event.stopPropagation();new ImageZoomModal(note.app,img.currentSrc||img.src,remark||img.alt).open();}
    }}>
      {isRemoteMedia && (videoPath.test(target)?<video src={target} controls playsInline preload="metadata"/>:<audio src={target} controls preload="metadata"/>)}
    </span>
    {isCanvas && file && <CanvasOverview file={file}/>}
    {!image && <span className="compressed-attachment-footer">
      <span className="compressed-attachment-name">{remark||(file&&store?.enabled?store.titleFor(file):file?.name)||target}</span>
      <button type="button" className="clickable-icon" aria-label={tr("Open attachment","打开附件")} title={tr("Open attachment","打开附件")} onMouseDown={e=>e.preventDefault()} onClick={e=>{e.stopPropagation();open();}}>
        <EditorIcon name="external-link"/>
      </button>
    </span>}
    {failed&&<span className="compressed-attachment-error">{tr("Preview unavailable","无法预览")}</span>}
  </span>;
}
