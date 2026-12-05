import {isList,isRecord,optionalRecord,stringValue} from "./data-validation.ts";
import {XMLParser} from "fast-xml-parser";
import {conditionalMaintenance,type RemoteObjectInventory} from "./sync-maintenance.ts";
import {decodeText,textBytes,MAX_GC_OBJECTS,normalizeRemoteUrl} from "./sync-model.ts";
import type {Credentials,Transport} from "./sync-remote.ts";

const objectName=/^[bh]-[a-f0-9]{64}$/;
const rows=(value:unknown)=>value===undefined?[]:isList(value)?value.map(optionalRecord):[optionalRecord(value)];
const query=textBytes('<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getlastmodified/><D:getcontentlength/></D:prop></D:propfind>');
const auth=(username:string,password:string)=>{
  const bytes=new Uint8Array(textBytes(username+":"+password));
  let value="";for(let i=0;i<bytes.length;i+=16384)value+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return "Basic "+btoa(value);
};
/** Accept only direct objects of the explicitly selected collection. Never
 * follow an href or issue a recursive delete based on server-supplied XML. */
export function parseDavInventory(xml:string,base:string):RemoteObjectInventory{
  if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error("Unsafe WebDAV listing XML");
  const parsed:unknown=new XMLParser({ignoreAttributes:true,removeNSPrefix:true,parseTagValue:false,trimValues:true,processEntities:true}).parse(xml);
  const root=optionalRecord(parsed).multistatus;
  if(!isRecord(root))throw Error("Invalid WebDAV multistatus");
  const folder=new URL(base),prefix=decodeURIComponent(folder.pathname);
  const found=new Map<string,{name:string;modified:number;size:number}>();
  let collection=false;
  for(const response of rows(root.response)){
    if(typeof response?.href!=="string")throw Error("Invalid WebDAV listing href");
    const href=new URL(response.href,folder);
    if(href.origin!==folder.origin||href.username||href.password||href.search||href.hash)throw Error("WebDAV listing escaped repository origin");
    const path=decodeURIComponent(href.pathname);
    const props=rows(response.propstat).filter(p=>typeof p?.status==="string"&&/^HTTP\/\d(?:\.\d)? 200(?: |$)/.test(p.status)).map(p=>optionalRecord(p.prop));
    if(path===prefix||path+"/"===prefix){collection=props.some(p=>p.resourcetype&&typeof p.resourcetype==="object"&&Object.prototype.hasOwnProperty.call(p.resourcetype,"collection"));continue;}
    if(!path.startsWith(prefix))throw Error("WebDAV listing escaped repository collection");
    const name=path.slice(prefix.length);
    if(!objectName.test(name))continue;
    if(props.some(p=>p.resourcetype&&typeof p.resourcetype==="object"&&Object.prototype.hasOwnProperty.call(p.resourcetype,"collection")))throw Error("Repository object is a WebDAV collection");
    // A failed or omitted required property makes deletion ineligible.
    // Require a valid resource type, byte count and modification time.
    const type=props.find(p=>Object.prototype.hasOwnProperty.call(p,"resourcetype"))?.resourcetype;
    const date=props.find(p=>typeof p.getlastmodified==="string")?.getlastmodified;
    const sizeText=props.find(p=>typeof p.getcontentlength==="string")?.getcontentlength;
    const size=typeof sizeText==="string"&&/^\d+$/.test(sizeText)?Number(sizeText):-1;
    const modified=Date.parse(stringValue(date));
    if(type===undefined||!Number.isFinite(modified)||!Number.isSafeInteger(size)||size<0)throw Error("WebDAV object lacks required collection metadata");
    if(found.has(name))throw Error("Duplicate WebDAV object listing");
    found.set(name,{name,modified,size});
    if(found.size>MAX_GC_OBJECTS*2)throw Error("WebDAV object limit");
  }
  if(!collection)throw Error("PROPFIND did not identify the repository collection");
  return [...found.values()];
}
export function webdavMaintenance(raw:Transport,address:string,username:string,credentials:Credentials,allowHttp=false):Transport{
  const base=normalizeRemoteUrl(address,allowHttp),origin=new URL(base).origin;
  const transport:Transport=req=>{
    const url=new URL(req.url);
    if(url.origin!==origin||!url.href.startsWith(base))throw Error("Invalid WebDAV request target");
    return raw({...req,headers:{...req.headers,...(username||credentials.password?{Authorization:auth(username,credentials.password)}:{}),"Cache-Control":"no-cache"}});
  };
  const list=async()=>{
    const result=await transport({url:base,method:"PROPFIND",headers:{Depth:"1","Content-Type":"application/xml; charset=utf-8"},body:query});
    if(result.status!==207)throw Error("WebDAV history cleanup requires Depth: 1 PROPFIND (HTTP "+result.status+")");
    if(result.arrayBuffer.byteLength>32*1024*1024)throw Error("WebDAV inventory exceeds limit");
    return parseDavInventory(decodeText(result.arrayBuffer),base);
  };
  return conditionalMaintenance(transport,base,list,"WebDAV");
}
