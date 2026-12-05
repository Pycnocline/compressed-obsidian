import {hasControlCharacters} from "./data-validation.ts";
import type JSZip from "jszip";
export const W="http://schemas.openxmlformats.org/wordprocessingml/2006/main";
export const X="http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export const P="http://schemas.openxmlformats.org/presentationml/2006/main";
export const A="http://schemas.openxmlformats.org/drawingml/2006/main";
export const R="http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const descendants=(root:Document|Element,name:string)=>Array.from(root.getElementsByTagNameNS("*",name));
export const children=(root:Element|undefined|null,name:string)=>root?Array.from(root.children).filter(n=>n.localName===name):[];
export const child=(root:Element|undefined|null,name:string)=>children(root,name)[0];
export const attr=(el:Element|undefined|null,name:string)=>el?.getAttribute(name)??undefined;
export const nsAttr=(el:Element|undefined|null,name:string)=>el?.getAttributeNS(el.namespaceURI,name)??el?.getAttribute(name)??undefined;
export const rid=(el:Element,name="id")=>el.getAttributeNS(R,name)??Array.from(el.attributes).find(a=>a.localName===name&&a.namespaceURI?.endsWith("/relationships"))?.value;
export const number=(value:unknown,fallback=0)=>{const n=Number(value);return value!==undefined&&value!==null&&Number.isFinite(n)?n:fallback;};
export const create=(doc:Document,ns:string,name:string)=>doc.createElementNS(ns,name);
export function parseOfficeXml(value:string){
  if(/<!DOCTYPE|<!ENTITY/i.test(value))throw Error("Unsupported XML declaration");
  const doc=new DOMParser().parseFromString(value,"application/xml");
  if(doc.querySelector("parsererror")||doc.doctype)throw Error("Invalid Office XML");
  return doc;
}
export function partTarget(base:string,target:string){
  if(!target||/^(?:[\w+.-]+:|\/\/)/.test(target)||(hasControlCharacters(target)||/[\\?#]/.test(target)))return;
  const out=target.startsWith("/")?[]:base.split("/").slice(0,-1);
  try{
    for(const p of decodeURIComponent(target).split("/")){
      if(!p||p===".")continue;
      if(p===".."){if(!out.length)return;out.pop();}
      else if((hasControlCharacters(p)||/[\\:]/.test(p)))return;else out.push(p);
    }
    return out.join("/");
  }catch{return undefined;}
}
export const relationshipPart=(base:string)=>base?base.split("/").slice(0,-1).concat("_rels",base.split("/").slice(-1)[0]+".rels").join("/"):"_rels/.rels";
type Rel={id:string;path:string;type:string;node:Element};
/** Only local package relationships are resolved. External links, embedded
 * executables, scripts, network images and OLE payloads are never executed. */
export class OfficePackage{
  private docs=new Map<string,Document>();
  private dirty=new Set<string>();
  private rels=new Map<string,Rel[]>();
  constructor(readonly zip:JSZip){}
  async doc(path:string){
    const existing=this.docs.get(path);if(existing)return existing;
    const part=this.zip.file(path);if(!part)throw Error("Missing document part: "+path);
    const raw=await part.async("string");
    if(raw.length>24*1024*1024)throw Error("XML part exceeds safe limit");
    const doc=parseOfficeXml(raw);this.docs.set(path,doc);return doc;
  }
  async relationships(base:string):Promise<Rel[]>{
    const prior=this.rels.get(base);if(prior)return prior;
    const path=relationshipPart(base),rels:Rel[]=[];
    if(this.zip.file(path)){
      for(const node of descendants(await this.doc(path),"Relationship")){
        if(attr(node,"TargetMode")==="External")continue;
        const target=partTarget(base,attr(node,"Target")??""),id=attr(node,"Id");
        if(target&&id&&this.zip.file(target))rels.push({id,path:target,type:attr(node,"Type")??"",node});
      }
    }
    this.rels.set(base,rels);return rels;
  }
  async officeDocument(fallback:string){return (await this.relationships("")).find(r=>r.type.endsWith("/officeDocument"))?.path??fallback;}
  async related(base:string,id:string|undefined){return (await this.relationships(base)).find(r=>r.id===id)?.path;}
  async byType(base:string,type:string){return (await this.relationships(base)).find(r=>r.type.endsWith("/"+type))?.path;}
  touch(path:string){if(!this.docs.has(path))throw Error("Unknown XML part");this.dirty.add(path);}
  async removeRelated(base:string,type:string){
    const rel=(await this.relationships(base)).find(r=>r.type.endsWith("/"+type));if(!rel)return;
    rel.node.remove();this.touch(relationshipPart(base));this.zip.remove(rel.path);
    const ct="[Content_Types].xml";
    if(this.zip.file(ct)){const doc=await this.doc(ct);for(const el of descendants(doc,"Override"))if(attr(el,"PartName")==="/"+rel.path)el.remove();this.touch(ct);}
    this.rels.delete(base);
  }
  async image(path:string|undefined){
    if(!path)return;
    const type=/\.png$/i.test(path)?"image/png":/\.jpe?g$/i.test(path)?"image/jpeg":/\.gif$/i.test(path)?"image/gif":/\.webp$/i.test(path)?"image/webp":/\.bmp$/i.test(path)?"image/bmp":undefined;
    if(!type)return;
    const entry=this.zip.file(path);if(!entry)return;
    const bytes=await entry.async("base64");if(bytes.length>32*1024*1024)return;
    return "data:"+type+";base64,"+bytes;
  }
  async save(){
    for(const path of this.dirty){const doc=this.docs.get(path);if(doc)this.zip.file(path,new XMLSerializer().serializeToString(doc));}
    return this.zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"});
  }
}
export function setTextRuns(runs:Element[],value:string){
  const texts=runs.map(n=>n.textContent??""),before=texts.join("");
  if(before===value||!runs.length)return;
  let start=0,end=before.length,nextEnd=value.length;
  while(start<end&&start<nextEnd&&before[start]===value[start])start++;
  while(end>start&&nextEnd>start&&before[end-1]===value[nextEnd-1]){end--;nextEnd--;}
  const replacement=value.slice(start,nextEnd);let offset=0,inserted=false;
  for(const [i,run] of runs.entries()){
    const old=texts[i]!,limit=offset+old.length;
    const ownsInsertion=!inserted&&start>=offset&&(start<limit||start===limit&&(old.length>0||i===runs.length-1));
    const left=Math.max(0,Math.min(old.length,start-offset)),right=Math.max(0,Math.min(old.length,end-offset));
    const updated=old.slice(0,left)+(ownsInsertion?replacement:"")+old.slice(Math.max(left,right));
    if(ownsInsertion)inserted=true;
    if(updated!==old){run.textContent=updated;if(/^\s|\s$/.test(updated))run.setAttributeNS("http://www.w3.org/XML/1998/namespace","xml:space","preserve");}
    offset=limit;
  }
}
