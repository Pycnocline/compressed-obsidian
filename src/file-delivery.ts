import { Platform } from "obsidian";
import { safeExportName } from "./export-assets";
import { tr } from "./settings";

const contentTypes:Record<string,string>={pdf:"application/pdf",docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation",csv:"text/csv",tsv:"text/tab-separated-values",json:"application/json",md:"text/markdown",txt:"text/plain",html:"text/html",rtf:"application/rtf",epub:"application/epub+zip",zip:"application/zip",png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",webp:"image/webp",svg:"image/svg+xml"};
export const mimeFor=(name:string)=>contentTypes[name.slice(name.lastIndexOf(".")+1).toLowerCase()]||"application/octet-stream";
export function deliveryFile(name:string,bytes:ArrayBuffer|string):File {
  const dot=name.lastIndexOf("."),suffix=dot>0&&name.length-dot<=16?name.slice(dot):"";
  const filename=suffix?safeExportName(name.slice(0,dot)).slice(0,100-suffix.length)+safeExportName("x"+suffix).slice(1):safeExportName(name);
  return new File([bytes],filename,{type:mimeFor(name)});
}
export function canShareFiles(files:File[],nav:Navigator=navigator){
  try{return typeof nav.share==="function"&&(!nav.canShare||nav.canShare({files}));}catch{return false;}
}
type NativeBridge={
  Share?:{share:(options:{files:string[];title:string})=>Promise<unknown>};
  Filesystem?:{mkdir:(options:{path:string;directory:string;recursive:boolean})=>Promise<unknown>;writeFile:(options:{path:string;data:string;directory:string})=>Promise<{uri?:string}>;getUri?:(options:{path:string;directory:string})=>Promise<{uri:string}>;deleteFile:(options:{path:string;directory:string})=>Promise<unknown>;rmdir?:(options:{path:string;directory:string;recursive:boolean})=>Promise<unknown>}
};
function bridge(win:Window):NativeBridge|undefined {
  const native=(win as Window&{Capacitor?:{Plugins?:NativeBridge;isNativePlatform?:()=>boolean}}).Capacitor;
  return native?.isNativePlatform?.()===true?native.Plugins:undefined;
}
function toBase64(file:File):Promise<string>{
  return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>typeof reader.result==="string"?resolve(reader.result.split(",")[1]||""):reject(Error("Invalid file data"));reader.onerror=()=>reject(reader.error??Error("Could not read file"));reader.readAsDataURL(file);});
}
export interface Delivery { shareable:boolean; share:()=>Promise<void>; download:()=>void; dispose:()=>Promise<void> }
/** Prepare native cache files before the user's final tap. Do not put them in
 * the vault, and never use a text/data URL in place of actual file sharing. */
export async function prepareDelivery(files:File[],document:Document):Promise<Delivery> {
  if(!files.length)throw Error("No export files");
  const win=document.defaultView||window,nav=win.navigator;
  let native:NativeBridge|undefined,dir:string|undefined;const paths:string[]=[],uris:string[]=[];
  const cleanup=async()=>{
    if(!native?.Filesystem||!dir)return;
    const folder=dir;dir=undefined;
    for(const path of paths)await native.Filesystem.deleteFile({path,directory:"CACHE"}).catch(()=>{});
    await native.Filesystem.rmdir?.({path:folder,directory:"CACHE",recursive:false}).catch(()=>{});
  };
  const webShare=canShareFiles(files,nav);
  if(!webShare&&Platform.isMobile){
    native=bridge(win);
    if(native?.Share?.share&&native.Filesystem?.writeFile){
      try{
        dir="compressed-export-"+crypto.randomUUID();await native.Filesystem.mkdir({path:dir,directory:"CACHE",recursive:true});
        for(const [index,file] of files.entries()){
          const path=dir+"/"+(files.some((x,i)=>i<index&&x.name===file.name)?index+"-":"")+file.name;
          paths.push(path);
          const result=await native.Filesystem.writeFile({path,data:await toBase64(file),directory:"CACHE"});
          const uri=result.uri||(await native.Filesystem.getUri?.({path,directory:"CACHE"}))?.uri;
          if(!uri)throw Error("Missing cache file URI");uris.push(uri);
        }
      }catch(error){await cleanup();console.warn("Compressed Obsidian: native share unavailable",error);}
    }
  }
  const shareable=webShare||uris.length===files.length&&!!dir;
  return {
    shareable,
    share:async()=>{
      if(webShare){await nav.share({files,title:files.length===1?files[0]!.name:tr("Exported resources","导出的资源")});return;}
      if(dir&&native?.Share&&uris.length===files.length){await native.Share.share({files:uris,title:files[0]!.name});return;}
      throw Error(tr("File sharing is unavailable on this device.","此设备未提供文件共享接口。"));
    },
    download:()=>{
      for(const file of files){
        const url=URL.createObjectURL(file);const a=document.createElement("a");a.href=url;a.download=file.name;document.body.append(a);a.click();a.remove();win.setTimeout(()=>URL.revokeObjectURL(url),1500);
      }
    },
    dispose:cleanup,
  };
}
