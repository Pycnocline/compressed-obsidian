import {readDeviceSecret} from "./device-secrets";
import {App,Platform,requestUrl} from "obsidian";
import {tr,type EditorSettings} from "./settings";

import {OFFICE_PREVIEW_FORMATS,officeServerUrl,officeAuthKey} from "./office-config";
export {OFFICE_PREVIEW_FORMATS,OFFICE_PREVIEW_ONLY} from "./office-config";
const MAX_RESULT=150*1024*1024;
function checkedPdf(bytes:ArrayBuffer):ArrayBuffer{
  if(bytes.byteLength<8||bytes.byteLength>MAX_RESULT||new TextDecoder().decode(bytes.slice(0,5))!=="%PDF-")throw Error("The conversion engine did not return a supported PDF");
  return bytes;
}
function nodeRequire(){
  // Electron desktop only. Mobile builds do not need Node or a desktop
  // executable. esbuild must not bundle Node modules into the plugin.
  if(!Platform.isDesktopApp)return;
  return (window as unknown as {require?:(name:string)=>any}).require;
}
let localExecutable:Promise<string|null>|undefined;
async function findLocalOffice():Promise<string|null>{
  const req=nodeRequire();if(!req)return null;
  if(localExecutable)return localExecutable;
  localExecutable=(async()=>{
    const cp=req("node:child_process"),fs=req("node:fs/promises"),path=req("node:path"),proc=req("node:process");
    const candidates:string[]=proc.platform==="win32"?[
      ...[proc.env.ProgramFiles,proc.env["ProgramFiles(x86)"]].filter(Boolean).map((p:string)=>path.join(p,"LibreOffice","program","soffice.com")),
      "soffice.com"
    ]:proc.platform==="darwin"?["/Applications/LibreOffice.app/Contents/MacOS/soffice","soffice"]:["/usr/bin/libreoffice","/usr/bin/soffice","libreoffice","soffice"];
    for(const executable of candidates){
      if(path.isAbsolute(executable)){try{await fs.access(executable);return executable;}catch{continue;}}
      const found=await new Promise<boolean>(resolve=>cp.execFile(executable,["--version"],{timeout:5000,windowsHide:true,maxBuffer:128*1024},(error:unknown)=>resolve(!error)));
      if(found)return executable;
    }
    return null;
  })().catch(()=>null);
  const result=await localExecutable;if(!result)localExecutable=undefined;return result;
}
async function localOfficePdf(bytes:ArrayBuffer,ext:string):Promise<ArrayBuffer|null>{
  const req=nodeRequire();if(!req)return null;
  const executable=await findLocalOffice();if(!executable)return null;
  const fs=req("node:fs/promises"),os=req("node:os"),path=req("node:path"),cp=req("node:child_process"),url=req("node:url");
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"compressed-office-"));
  try{
    const source=path.join(dir,"document."+ext),profile=path.join(dir,"profile"),user=path.join(profile,"user");
    await fs.mkdir(user,{recursive:true});
    // An isolated profile prevents opening a document inside a running
    // desktop office session and disables document macro execution.
    await fs.writeFile(path.join(user,"registrymodifications.xcu"),'<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item><item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item></oor:items>');
    await fs.writeFile(source,new Uint8Array(bytes));
    await new Promise<void>((resolve,reject)=>cp.execFile(executable,["-env:UserInstallation="+url.pathToFileURL(profile).href,"--headless","--nologo","--nodefault","--nofirststartwizard","--norestore","--convert-to","pdf","--outdir",dir,source],{timeout:120000,windowsHide:true,maxBuffer:1024*1024},(error:unknown)=>error?reject(Error("Local LibreOffice conversion failed. Open the file in the external app or use the conversion service.")):resolve()));
    const output=path.join(dir,"document.pdf"),stat=await fs.stat(output);
    if(stat.size>MAX_RESULT)throw Error("Converted document is too large");
    const buffer:Uint8Array=await fs.readFile(output);
    return checkedPdf(new Uint8Array(buffer).buffer);
  }finally{await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});}
}
async function serverOfficePdf(app:App,server:string,bytes:ArrayBuffer,ext:string){
  const endpoint=officeServerUrl(server);if(!endpoint)throw Error(tr("Configure a conversion service in settings.","请先在设置中配置文档转换服务。"));
  const boundary="compressed-office-"+crypto.randomUUID().replace(/-/g,"");
  const encoder=new TextEncoder(),head=encoder.encode("--"+boundary+"\r\nContent-Disposition: form-data; name=\"files\"; filename=\"document."+ext+"\"\r\nContent-Type: application/octet-stream\r\n\r\n"),tail=encoder.encode("\r\n--"+boundary+"--\r\n");
  const body=new Uint8Array(head.length+bytes.byteLength+tail.length);body.set(head);body.set(new Uint8Array(bytes),head.length);body.set(tail,head.length+bytes.byteLength);
  const headers:Record<string,string>={Accept:"application/pdf"};
  const auth=readDeviceSecret(app,await officeAuthKey(endpoint));if(auth){if(!/^(?:Bearer|Basic) [^\r\n]+$/.test(auth))throw Error("Invalid conversion service authorization");headers.Authorization=auth;}
  const response=await requestUrl({url:new URL("forms/libreoffice/convert",endpoint).href,method:"POST",contentType:"multipart/form-data; boundary="+boundary,headers,body:body.buffer,throw:false});
  if(response.status!==200)throw Error(tr("Conversion service returned HTTP ","转换服务返回 HTTP ")+response.status);
  return checkedPdf(response.arrayBuffer);
}
export type OfficePdf={bytes:ArrayBuffer;engine:"local"|"server"};
/** Keep only a small in-session conversion cache. No generated PDFs are
 * written into the vault, synchronized or retained on disk by the plugin. */
export class OfficePreview{
  private cache=new Map<string,OfficePdf>();
  private pending=new Map<string,Promise<OfficePdf|null>>();
  private closed=false;
  constructor(private app:App,private settings:()=>EditorSettings){}
  get mode(){return this.settings().officePreviewMode;}
  async render(bytes:ArrayBuffer,ext:string,hash:string):Promise<OfficePdf|null>{
    const {officePreviewMode:mode,officePreviewServer:server}=this.settings();
    if(this.closed||mode==="basic"||!OFFICE_PREVIEW_FORMATS.has(ext))return null;
    const key=[mode,server,ext,hash].join("\n");
    const cached=this.cache.get(key);if(cached){this.cache.delete(key);this.cache.set(key,cached);return cached;}
    const existing=this.pending.get(key);if(existing)return existing;
    const job=(async()=>{
      const output=mode==="server"?{bytes:await serverOfficePdf(this.app,server,bytes,ext),engine:"server" as const}:
        await localOfficePdf(bytes,ext).then(pdf=>pdf?{bytes:pdf,engine:"local" as const}:null);
      if(output&&!this.closed&&output.bytes.byteLength<=64*1024*1024){
        this.cache.set(key,output);
        let size=[...this.cache.values()].reduce((n,x)=>n+x.bytes.byteLength,0);
        while(size>96*1024*1024||this.cache.size>3){const k=this.cache.keys().next().value!;size-=this.cache.get(k)!.bytes.byteLength;this.cache.delete(k);}
      }
      return output;
    })().finally(()=>this.pending.delete(key));
    this.pending.set(key,job);return job;
  }
  clear(){this.cache.clear();}
  dispose(){this.closed=true;this.clear();}
}
