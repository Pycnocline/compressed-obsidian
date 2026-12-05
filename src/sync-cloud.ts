import {parseRecord,isRecord,isList,optionalRecord,isString,isFiniteNumber,recordList,stringValue} from "./data-validation.ts";
import {RemoteThrottle,type Transport,type HttpRequest,type HttpResponse} from "./sync-remote.ts";
import {decodeText,textBytes,sha256,normalizeRemoteUrl,MAX_GC_BYTES,MAX_GC_OBJECTS,MAX_FILE_BYTES} from "./sync-model.ts";
export type CloudKind="onedrive"|"gdrive";
type OAuth={accessToken?:string;refreshToken?:string;clientId?:string;clientSecret?:string;tenant?:string;expiresAt?:number};
const empty=()=>new ArrayBuffer(0);
const res=(status:number,headers:Record<string,string>={},arrayBuffer=empty()):HttpResponse=>({status,headers,arrayBuffer});
const hdr=(r:HttpResponse|HttpRequest,name:string)=>Object.entries(r.headers).find(([k])=>k.toLowerCase()===name.toLowerCase())?.[1];
const json=(r:HttpResponse)=>parseRecord(decodeText(r.arrayBuffer));
const good=(r:HttpResponse,action:string,codes=[200,201,204])=>{if(!codes.includes(r.status))throw Error(action+" failed (HTTP "+r.status+")");return r;};
const fileName=/^(?:[bh]-[a-f0-9]{64}|probe-[a-f0-9]{32}|head\.json|gc)$/;
const immutable=/^[bh]-[a-f0-9]{64}$/;
const cloudName=/^(?:[bh]-[a-f0-9]{64}|cw-head-(?:empty|[a-f0-9]{64}|gc-[a-f0-9]{64}-[a-f0-9-]{36})|probe-[a-f0-9]{32}-(?:empty|[a-f0-9]{64})|tmp-[a-f0-9]{32}-[a-f0-9]{64})$/;
const safeId=/^[A-Za-z0-9!_.-]{1,512}$/;
const strong=(v:unknown):v is string=>typeof v==="string"&&/^"[^"\r\n]+"$/.test(v);
function validateOAuth(secret:string):OAuth{
  const value=secret.trim();if(!value)throw Error("Set the OAuth credentials");
  let config:OAuth;
  if(value.startsWith("{")){
    const record=parseRecord(value,"Invalid OAuth credentials");
    config={};
    for(const key of ["accessToken","refreshToken","clientId","clientSecret","tenant"] as const){
      const field=record[key];if(field!==undefined){if(typeof field!=="string")throw Error("Invalid OAuth credential field: "+key);config[key]=field;}
    }
    if(record.expiresAt!==undefined){if(!isFiniteNumber(record.expiresAt))throw Error("Invalid OAuth expiry");config.expiresAt=record.expiresAt;}
  }else config={accessToken:value};
  for(const key of ["accessToken","refreshToken","clientId","clientSecret","tenant"] as const)if(config[key]!==undefined&&(typeof config[key]!=="string"||!config[key]||config[key].length>32768||/[\r\n]/.test(config[key])))throw Error("Invalid OAuth credential field: "+key);
  if(!config.accessToken&&(!config.refreshToken||!config.clientId))throw Error("Set an access token or refresh token and OAuth client ID");
  if(config.refreshToken&&!config.clientId)throw Error("A refresh token requires its OAuth client ID");
  return config;
}
export function cloudFolder(kind:CloudKind,url:string){
  const base=new URL(normalizeRemoteUrl(url,false));
  if(kind==="onedrive"){
    if(base.hostname!=="graph.microsoft.com"||base.port||!/^\/v1\.0\/(?:me\/drive|drives\/[A-Za-z0-9!_.-]+)\/items\/[A-Za-z0-9!_.-]+\/$/.test(base.pathname))throw Error("Use https://graph.microsoft.com/v1.0/me/drive/items/<folder-id>/ or /drives/<drive-id>/items/<folder-id>/");
  }else if(base.hostname!=="drive.google.com"||base.port||!/^\/drive\/folders\/[A-Za-z0-9_-]+\/$/.test(base.pathname))throw Error("Use https://drive.google.com/drive/folders/<folder-id>/");
  return base.href;
}
class OAuthClient{
  private config:OAuth;
  private refreshJob?:Promise<void>;
  private retryAt=0;
  private async send(req:HttpRequest){
    if(Date.now()<this.retryAt)throw new RemoteThrottle(this.retryAt);
    const result=await this.raw(req);
    let limited=result.status===429||result.status===503;
    if(this.kind==="gdrive"&&result.status===403){
      try{limited=recordList(optionalRecord(json(result).error).errors).some(e=>isString(e.reason)&&["rateLimitExceeded","userRateLimitExceeded","sharingRateLimitExceeded"].includes(e.reason));}catch{/* A non-JSON error response is handled by the HTTP status. */}
    }
    if(limited){
      const value=hdr(result,"retry-after")?.trim(),now=Date.now();
      const at=value&&/^\d+$/.test(value)?now+Number(value)*1000:value?Date.parse(value):NaN;
      this.retryAt=Math.max(this.retryAt,Number.isFinite(at)&&at<=8640000000000000?Math.max(now+1000,at):now+60000);
      throw new RemoteThrottle(this.retryAt);
    }
    return result;
  }
  constructor(private kind:CloudKind,private raw:Transport,secret:string,private persist?:(secret:string)=>void|Promise<void>){this.config=validateOAuth(secret);}
  private refresh(){
    if(this.refreshJob)return this.refreshJob;
    this.refreshJob=(async()=>{
      const c=this.config;if(!c.refreshToken||!c.clientId)throw Error("OAuth access token expired; reconnect with a refresh token");
      const tenant=c.tenant||"common";
      if(!/^[a-zA-Z0-9.-]{1,128}$/.test(tenant))throw Error("Invalid OAuth tenant");
      const url=this.kind==="onedrive"?"https://login.microsoftonline.com/"+tenant+"/oauth2/v2.0/token":"https://oauth2.googleapis.com/token";
      const params=new URLSearchParams({grant_type:"refresh_token",refresh_token:c.refreshToken,client_id:c.clientId});
      if(c.clientSecret)params.set("client_secret",c.clientSecret);
      const result=await this.send({url,method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:textBytes(params.toString())});
      good(result,"OAuth refresh");const row=json(result);
      if(typeof row.access_token!=="string"||!row.access_token||!isFiniteNumber(row.expires_in))throw Error("Invalid OAuth token response");
      c.accessToken=row.access_token;c.expiresAt=Date.now()+row.expires_in*1000;
      if(typeof row.refresh_token==="string"&&row.refresh_token)c.refreshToken=row.refresh_token;
      await this.persist?.(JSON.stringify(c));
    })().finally(()=>this.refreshJob=undefined);
    return this.refreshJob;
  }
  async request(url:string,method="GET",headers:Record<string,string>={},body?:ArrayBuffer){
    const target=new URL(url);
    if(target.protocol!=="https:"||target.username||target.password||target.port||
      (this.kind==="onedrive"?target.hostname!=="graph.microsoft.com":target.hostname!=="www.googleapis.com"))throw Error("Invalid authenticated cloud API URL");
    if(!this.config.accessToken||this.config.expiresAt&&this.config.expiresAt<Date.now()+60000)await this.refresh();
    const run=()=>this.send({url,method,headers:{...headers,Authorization:"Bearer "+this.config.accessToken},body});
    let result=await run();
    if(result.status===401&&this.config.refreshToken){await this.refresh();result=await run();}
    return result;
  }
  // Preauthenticated upload/download URLs are not given OAuth bearer tokens.
  async transfer(url:string,method:string,headers:Record<string,string>={},body?:ArrayBuffer){
    const target=new URL(url);
    if(target.protocol!=="https:"||target.username||target.password||target.port)throw Error("Invalid cloud transfer URL");
    const host=target.hostname.toLowerCase();
    const allowed=this.kind==="onedrive"?["sharepoint.com","1drv.com","onedrive.com","storage.live.com","sharepointonline.com","microsoft.com"].some(s=>host===s||host.endsWith("."+s)):
      host==="www.googleapis.com"||host.endsWith(".googleapis.com")||host.endsWith(".googleusercontent.com");
    if(!allowed)throw Error("Unexpected cloud transfer host");
    return this.send({url,method,headers,body});
  }
}
type CloudItem={id:string;name:string;etag:string;size:number;modified:number;download?:string};
interface Objects {
  lookup(name:string):Promise<CloudItem|undefined>;
  list():Promise<CloudItem[]>;
  get(id:string):Promise<CloudItem|undefined>;
  create(name:string,data:ArrayBuffer):Promise<CloudItem|undefined>;
  rename(id:string,name:string,etag:string):Promise<{status:number;item?:CloudItem}>;
  read(item:CloudItem):Promise<ArrayBuffer>;
  remove(id:string):Promise<void>;
}
class GraphObjects implements Objects {
  private readonly root:string;
  private readonly folder:string;
  constructor(private oauth:OAuthClient,url:string){
    const base=cloudFolder("onedrive",url).replace(/\/$/,"");
    this.root=base.slice(0,base.lastIndexOf("/items/")+7);this.folder=base.slice(base.lastIndexOf("/")+1);
  }
  private item(value:unknown):CloudItem{
    const row=optionalRecord(value);
    if(!row||typeof row.id!=="string"||!safeId.test(row.id)||typeof row.name!=="string"||!strong(row.eTag)||row.folder||optionalRecord(row.parentReference).id!==this.folder)throw Error("Invalid OneDrive object metadata");
    return {id:row.id,name:row.name,etag:row.eTag,size:Number(row.size)||0,modified:Date.parse(stringValue(row.lastModifiedDateTime))||0,download:typeof row["@microsoft.graph.downloadUrl"]==="string"?row["@microsoft.graph.downloadUrl"]:undefined};
  }
  async get(id:string){if(!safeId.test(id))throw Error("Invalid OneDrive item ID");const r=await this.oauth.request(this.root+encodeURIComponent(id));if(r.status===404)return;return this.item(json(good(r,"Read OneDrive item")));}
  async lookup(name:string){if(!cloudName.test(name))throw Error("Invalid cloud object name");const r=await this.oauth.request(this.root+this.folder+":/"+encodeURIComponent(name));if(r.status===404)return;return this.item(json(good(r,"Find OneDrive object")));}
  async list(){
    let url=this.root+this.folder+"/children?$top=200",pages=0;const result:CloudItem[]=[];
    while(url){
      if(++pages>1000)throw Error("OneDrive listing limit");
      const data=json(good(await this.oauth.request(url),"List OneDrive folder"));
      if(!isList(data.value))throw Error("Invalid OneDrive listing");
      for(const row of data.value)if(isRecord(row)&&typeof row.name==="string"&&cloudName.test(row.name))result.push(this.item(row));
      if(result.length>MAX_GC_OBJECTS*2)throw Error("Cloud folder object limit");
      url=typeof data["@odata.nextLink"]==="string"?data["@odata.nextLink"]:"";
    }
    return result;
  }
  async create(name:string,data:ArrayBuffer){
    if(!cloudName.test(name))throw Error("Invalid cloud object name");
    const session=await this.oauth.request(this.root+this.folder+":/"+encodeURIComponent(name)+":/createUploadSession","POST",{"Content-Type":"application/json"},textBytes(JSON.stringify({item:{"@microsoft.graph.conflictBehavior":"fail",name}})));
    if(session.status===409||session.status===412)return;
    const upload=json(good(session,"Create OneDrive upload session")).uploadUrl;
    if(typeof upload!=="string")throw Error("Missing OneDrive upload URL");
    const total=data.byteLength,chunk=10*320*1024;
    if(!total)throw Error("Cloud objects cannot be empty");
    let offset=0;
    while(offset<total){
      const end=Math.min(total,offset+chunk);
      const r=await this.oauth.transfer(upload,"PUT",{"Content-Type":"application/octet-stream","Content-Range":"bytes "+offset+"-"+(end-1)+"/"+total},data.slice(offset,end));
      if(r.status===409||r.status===412)return;
      if(r.status===200||r.status===201){
        if(end!==total)throw Error("OneDrive committed before all bytes were sent");
        const row=json(r);return optionalRecord(row.parentReference).id?this.item(row):await this.get(stringValue(row.id));
      }
      if(r.status!==202)good(r,"Upload OneDrive object");
      const ranges=json(r).nextExpectedRanges,next=isList(ranges)?ranges[0]:undefined;
      if(typeof next!=="string"||Number(next.split("-")[0])!==end)throw Error("Unexpected OneDrive upload range");
      offset=end;
    }
    throw Error("OneDrive upload did not commit");
  }
  async rename(id:string,name:string,etag:string){
    if(!safeId.test(id)||!cloudName.test(name))throw Error("Invalid OneDrive pointer");
    const r=await this.oauth.request(this.root+encodeURIComponent(id),"PATCH",{"Content-Type":"application/json","If-Match":etag},textBytes(JSON.stringify({name})));
    if([409,412].includes(r.status))return {status:412};
    return {status:r.status,item:this.item(json(good(r,"Update OneDrive pointer")))};
  }
  async read(item:CloudItem){
    const current=item.download?item:await this.get(item.id);
    if(!current?.download||current.etag!==item.etag)throw Error("OneDrive immutable object changed or download unavailable");
    const r=good(await this.oauth.transfer(current.download,"GET"),"Download OneDrive object");
    if(r.arrayBuffer.byteLength!==item.size)throw Error("OneDrive object length mismatch");return r.arrayBuffer;
  }
  async remove(id:string){if(!safeId.test(id))throw Error("Invalid OneDrive item ID");good(await this.oauth.request(this.root+encodeURIComponent(id),"DELETE"),"Remove OneDrive object",[204,404]);}
}
const GAPI="https://www.googleapis.com/drive/v2/files",GUPLOAD="https://www.googleapis.com/upload/drive/v2/files";
const GFIELDS="id,title,etag,fileSize,modifiedDate,parents(id),mimeType,labels(trashed)";
class GoogleObjects implements Objects {
  private readonly folder:string;
  constructor(private oauth:OAuthClient,url:string){this.folder=new URL(cloudFolder("gdrive",url)).pathname.split("/")[3]!;}
  private item(value:unknown):CloudItem{
    const row=optionalRecord(value);
    if(!row||typeof row.id!=="string"||!safeId.test(row.id)||typeof row.title!=="string"||!strong(row.etag)||row.mimeType==="application/vnd.google-apps.folder"||optionalRecord(row.labels).trashed||!recordList(row.parents).some(p=>p.id===this.folder))throw Error("Invalid Google Drive object metadata");
    return {id:row.id,name:row.title,etag:row.etag,size:Number(row.fileSize)||0,modified:Date.parse(stringValue(row.modifiedDate))||0};
  }
  private async find(name?:string){
    if(name&&!cloudName.test(name))throw Error("Invalid cloud object name");
    let page="",pages=0;const result:CloudItem[]=[];
    do{
      if(++pages>1000)throw Error("Google Drive listing limit");
      const params=new URLSearchParams({q:"'"+this.folder+"' in parents and trashed = false"+(name?" and title = '"+name+"'":""),maxResults:"1000",supportsAllDrives:"true",includeItemsFromAllDrives:"true",fields:"nextPageToken,items("+GFIELDS+")"});
      if(page)params.set("pageToken",page);
      const row=json(good(await this.oauth.request(GAPI+"?"+params.toString()),"List Google Drive folder"));
      if(!isList(row.items))throw Error("Invalid Google Drive listing");
      for(const item of row.items)if(isRecord(item)&&typeof item.title==="string"&&cloudName.test(item.title))result.push(this.item(item));
      if(result.length>MAX_GC_OBJECTS*2)throw Error("Cloud folder object limit");
      page=typeof row.nextPageToken==="string"?row.nextPageToken:"";
    }while(page);
    return result.sort((a,b)=>a.id.localeCompare(b.id));
  }
  async list(){return this.find();}
  async lookup(name:string){const items=await this.find(name);return items[0];}
  async get(id:string){
    if(!safeId.test(id))throw Error("Invalid Google Drive file ID");
    const r=await this.oauth.request(GAPI+"/"+encodeURIComponent(id)+"?supportsAllDrives=true&fields="+encodeURIComponent(GFIELDS));
    if(r.status===404)return;return this.item(json(good(r,"Read Google Drive item")));
  }
  async create(name:string,data:ArrayBuffer){
    if(!cloudName.test(name))throw Error("Invalid cloud object name");
    const query="?uploadType=resumable&supportsAllDrives=true&fields="+encodeURIComponent(GFIELDS);
    const session=await this.oauth.request(GUPLOAD+query,"POST",{"Content-Type":"application/json","X-Upload-Content-Type":"application/octet-stream","X-Upload-Content-Length":String(data.byteLength)},textBytes(JSON.stringify({title:name,mimeType:"application/octet-stream",parents:[{id:this.folder}]})));
    good(session,"Create Google Drive upload session");const upload=hdr(session,"location");if(!upload)throw Error("Missing Google Drive upload URL");
    const total=data.byteLength,chunk=8*1024*1024;
    if(!total)throw Error("Cloud objects cannot be empty");
    let offset=0;
    while(offset<total){
      const end=Math.min(total,offset+chunk);
      const r=await this.oauth.transfer(upload,"PUT",{"Content-Type":"application/octet-stream","Content-Range":"bytes "+offset+"-"+(end-1)+"/"+total},data.slice(offset,end));
      if(r.status===200||r.status===201){if(end!==total)throw Error("Google Drive committed before all bytes were sent");const row=json(r);return recordList(row.parents).length?this.item(row):await this.get(stringValue(row.id));}
      if(r.status!==308)good(r,"Upload Google Drive object");
      const range=hdr(r,"range");if(!range||Number(range.split("-").slice(-1)[0])!==end-1)throw Error("Unexpected Google Drive upload range");
      offset=end;
    }
    throw Error("Google Drive upload did not commit");
  }
  async rename(id:string,name:string,etag:string){
    if(!safeId.test(id)||!cloudName.test(name))throw Error("Invalid Google Drive pointer");
    const r=await this.oauth.request(GAPI+"/"+encodeURIComponent(id)+"?supportsAllDrives=true&fields="+encodeURIComponent(GFIELDS),"PATCH",{"Content-Type":"application/json","If-Match":etag},textBytes(JSON.stringify({title:name})));
    if([409,412].includes(r.status))return {status:412};
    return {status:r.status,item:this.item(json(good(r,"Update Google Drive pointer")))};
  }
  async read(item:CloudItem){
    const r=good(await this.oauth.request(GAPI+"/"+encodeURIComponent(item.id)+"?alt=media&supportsAllDrives=true"),"Download Google Drive object");
    if(r.arrayBuffer.byteLength!==item.size)throw Error("Google Drive object length mismatch");return r.arrayBuffer;
  }
  async remove(id:string){
    if(!safeId.test(id))throw Error("Invalid Google Drive item ID");
    good(await this.oauth.request(GAPI+"/"+encodeURIComponent(id)+"?supportsAllDrives=true","DELETE"),"Remove Google Drive object",[204,404]);
  }
}
function objects(kind:CloudKind,url:string,raw:Transport,secret:string,persist?:(secret:string)=>void|Promise<void>):Objects{
  const oauth=new OAuthClient(kind,raw,secret,persist);
  return kind==="onedrive"?new GraphObjects(oauth,url):new GoogleObjects(oauth,url);
}
export async function initializeCloud(kind:CloudKind,url:string,raw:Transport,secret:string,persist?:(secret:string)=>void|Promise<void>,existingOnly=false){
  const api=objects(kind,url,raw,secret,persist);
  let found=(await api.list()).filter(i=>i.name.startsWith("cw-head-"));
  if(found.length>1)throw Error("Multiple repository pointers found. Use a dedicated folder with exactly one pointer.");
  if(!found.length){
    if(existingOnly)throw Error("No existing cloud repository pointer. Initialize the original device first.");
    await api.create("cw-head-empty",textBytes("Compressed Obsidian repository pointer"));
    found=(await api.list()).filter(i=>i.name.startsWith("cw-head-"));
  }
  if(found.length!==1)throw Error("Repository pointer could not be initialized uniquely");
  return found[0]!.id;
}

class CloudRepository{
  private checkedAnchor=false;
  private probes=new Map<string,{id:string;payloads:Set<string>}>();
  constructor(private api:Objects,private anchor:string){
    if(!safeId.test(anchor))throw Error("Initialize the dedicated cloud repository first");
  }
  private async anchorItem(){
    if(!this.checkedAnchor){const anchors=(await this.api.list()).filter(i=>i.name.startsWith("cw-head-"));if(anchors.length!==1||anchors[0]!.id!==this.anchor)throw Error("Cloud folder must contain exactly the configured repository pointer");this.checkedAnchor=true;}
    const item=await this.api.get(this.anchor);
    if(!item||!item.name.startsWith("cw-head-"))throw Error("Cloud repository pointer missing or moved");
    return item;
  }
  private async immutable(name:string,data:ArrayBuffer){
    if((name.startsWith("h-")||name.startsWith("tmp-"))&&await sha256(data)!==name.slice(-64))throw Error("Cloud history object hash mismatch");
    let item=await this.api.lookup(name);if(item)return item;
    item=await this.api.create(name,data);
    if(!item)item=await this.api.lookup(name);
    if(!item||item.name!==name)throw Error("Cloud object was not committed");
    return item;
  }
  private async pointer(req:HttpRequest,name:string){
    const main=name==="head.json",prefix=main?"cw-head-":name+"-";
    let pointer:CloudItem|undefined,probe=this.probes.get(name);
    if(main)pointer=await this.anchorItem();
    else if(probe)pointer=await this.api.get(probe.id);
    if(req.method==="DELETE"&&!main){
      if(pointer)await this.api.remove(pointer.id);
      if(probe)for(const object of probe.payloads){const item=await this.api.lookup(object);if(item)await this.api.remove(item.id);}
      this.probes.delete(name);return res(204);
    }
    if(pointer?.name.startsWith("cw-head-gc-"))return res(423);
    const current=pointer?.name.slice(prefix.length),exists=!!pointer&&current!=="empty";
    if(pointer&&!pointer.name.startsWith(prefix)||exists&&!/^[a-f0-9]{64}$/.test(current!))throw Error("Invalid cloud repository pointer");
    if(req.method==="GET"||req.method==="HEAD"){
      if(!exists)return res(404);
      if(hdr(req,"if-none-match")===pointer!.etag)return res(304,{ETag:pointer!.etag});
      if(req.method==="HEAD")return res(200,{ETag:pointer!.etag});
      const object=await this.api.lookup((main?"h-":"tmp-"+name.slice(6)+"-")+current);
      if(!object)throw Error("Cloud pointer target is missing");
      if(object.size>64*1024*1024)throw Error("Cloud manifest too large");
      const bytes=await this.api.read(object);
      if(await sha256(bytes)!==current)throw Error("Cloud pointer target hash mismatch");
      return res(200,{ETag:pointer!.etag,"Content-Length":String(bytes.byteLength)},bytes);
    }
    if(req.method!=="PUT"||!req.body||req.body.byteLength>64*1024*1024)return res(400);
    const match=hdr(req,"if-match"),none=hdr(req,"if-none-match");
    if(!match&&none!=="*"||match&&none)return res(428);
    if(none==="*"&&exists)return res(412);
    if(match&&!exists)return res(412);
    if(!pointer){
      if(main||match)return res(412);
      pointer=await this.api.create(prefix+"empty",textBytes("probe"));
      if(!pointer)throw Error("Unable to create cloud capability probe");
      probe={id:pointer.id,payloads:new Set()};this.probes.set(name,probe);
    }
    const hash=await sha256(req.body),object=(main?"h-":"tmp-"+name.slice(6)+"-")+hash;
    await this.immutable(object,req.body);probe?.payloads.add(object);
    // Do not locally simulate If-Match; the API must enforce it. The
    // capability probe deliberately sends a stale tag with different content.
    const result=await this.api.rename(pointer.id,prefix+hash,match??pointer.etag);
    if(result.status===412)return res(412);
    if(!result.item||result.item.name!==prefix+hash)throw Error("Cloud pointer was not updated");
    return res(exists?204:201,{ETag:result.item.etag});
  }
  async handle(req:HttpRequest):Promise<HttpResponse>{
    const name=new URL(req.url).pathname.split("/").pop()!;
    if(!fileName.test(name))return res(404);
    if(name==="gc")return this.gc(req);
    if(name==="head.json"||name.startsWith("probe-"))return this.pointer(req,name);
    const item=await this.api.lookup(name);
    if(req.method==="HEAD"||req.method==="GET"){
      if(!item)return res(404);
      if(hdr(req,"if-none-match")===item.etag)return res(304,{ETag:item.etag});
      if(item.size>MAX_FILE_BYTES+64*1024*1024)throw Error("Cloud object too large");
      return res(200,{ETag:item.etag,"Content-Length":String(item.size)},req.method==="GET"?await this.api.read(item):empty());
    }
    if(req.method!=="PUT"||hdr(req,"if-none-match")!=="*"||!req.body)return res(428);
    if(item)return res(412);
    if(req.body.byteLength>MAX_FILE_BYTES+64*1024*1024)return res(413);
    const created=await this.immutable(name,req.body);
    return res(201,{ETag:created.etag});
  }
  private async gc(req:HttpRequest):Promise<HttpResponse>{
    if(req.method==="GET"){await this.anchorItem();return res(200,{},textBytes(JSON.stringify({version:1,graceMs:86400000})));}
    if(req.method!=="POST"||!req.body||req.body.byteLength>MAX_GC_BYTES)return res(400);
    const plan=parseRecord(decodeText(req.body)),anchor=await this.anchorItem();
    if(anchor.name.startsWith("cw-head-gc-"))return res(423);
    if(hdr(req,"if-match")!==anchor.etag)return res(412);
    if(plan.version!==1||typeof plan.head!=="string"||!isList(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||!plan.keep.every((n):n is string=>isString(n)&&immutable.test(n)))return res(400);
    const data=Uint8Array.from(atob(plan.head),c=>c.charCodeAt(0)).buffer;
    if(data.byteLength>64*1024*1024)return res(413);
    const envelope=parseRecord(decodeText(data));
    if(envelope.version!==1||typeof envelope.data!=="string"||typeof envelope.salt!=="string"||!/^[a-f0-9]{32}$/.test(envelope.salt))return res(400);
    const hash=await sha256(data),headName="h-"+hash;
    await this.immutable(headName,data);
    const planHash=await sha256(req.body),planName="h-"+planHash;await this.immutable(planName,req.body);
    const keep=new Set<string>([...plan.keep,headName,planName]);
    // Upload the new manifest, then atomically fence all existing writers.
    // A crashed cleanup never releases the lock automatically: an explicit
    // administrator recovery is required to avoid deleting a new writer's data.
    const pre=new Set((await this.api.list()).map(i=>i.name));if([...keep].some(n=>!pre.has(n)))return res(409);
    const lockName="cw-head-gc-"+planHash+"-"+crypto.randomUUID();
    const locked=await this.api.rename(anchor.id,lockName,anchor.etag);
    if(locked.status===412)return res(412);
    if(!locked.item||locked.item.name!==lockName)throw Error("Cloud GC lock not acquired");
    let deleted=0,bytes=0,commit=false;
    const collect=async()=>{
      const listing=await this.api.list(),names=new Set(listing.map(i=>i.name));
      if([...keep].some(n=>!names.has(n)))return res(409);
      commit=true;
      const cutoff=Date.now()-86400000;
      for(const item of listing){
        if(!immutable.test(item.name)||keep.has(item.name)||!item.modified||item.modified>cutoff)continue;
        await this.api.remove(item.id);deleted++;bytes+=item.size;
      }
      return res(200,{},textBytes(JSON.stringify({version:1,deleted,bytes})));
    };
    let result:Awaited<ReturnType<typeof collect>>|undefined;
    let failure:unknown,failed=false;
    try{result=await collect();}catch(error){failure=error;failed=true;}

      const updated=await this.api.rename(anchor.id,commit?"cw-head-"+hash:anchor.name,locked.item.etag);
      if(updated.status===412||!updated.item)throw Error("Cloud GC lock changed; repository needs administrator recovery");
    if(failed)throw failure instanceof Error?failure:Error("Repository collection failed");
    return result!;

  }
}
export function cloudTransport(kind:CloudKind,url:string,anchor:string,secret:string,raw:Transport,persist?:(secret:string)=>void|Promise<void>):Transport{
  const repository=new CloudRepository(objects(kind,url,raw,secret,persist),anchor);
  return req=>repository.handle(req);
}
export async function recoverCloudGc(kind:CloudKind,url:string,anchor:string,secret:string,raw:Transport){
  const api=objects(kind,url,raw,secret),item=await api.get(anchor);
  const match=/^cw-head-gc-([a-f0-9]{64})-[a-f0-9-]{36}$/.exec(item?.name??"");
  if(!item||!match)throw Error("No interrupted cloud garbage-collection lock");
  const planObject=await api.lookup("h-"+match[1]);if(!planObject||planObject.size>MAX_GC_BYTES)throw Error("Maintenance plan missing");
  const rawPlan=await api.read(planObject);if(await sha256(rawPlan)!==match[1])throw Error("Maintenance plan failed verification");
  const plan=parseRecord(decodeText(rawPlan));
  if(plan.version!==1||typeof plan.head!=="string"||!isList(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||!plan.keep.every((n):n is string=>isString(n)&&immutable.test(n)))throw Error("Invalid maintenance plan");
  const head=Uint8Array.from(atob(plan.head),c=>c.charCodeAt(0)).buffer,hash=await sha256(head);
  const available=new Set((await api.list()).map(i=>i.name));
  if([...plan.keep,"h-"+hash].some(n=>!available.has(n)))throw Error("Retained cloud objects missing; repair before recovery");
  const manifest=await api.lookup("h-"+hash);if(!manifest||await sha256(await api.read(manifest))!==hash)throw Error("Compacted manifest failed verification");
  const result=await api.rename(item.id,"cw-head-"+hash,item.etag);
  if(!result.item)throw Error("Cloud lock changed during recovery");
}
