import {hasControlCharacters,isInteger,isRecord,isSafeInteger} from "./data-validation.ts";

export const CLIENT_SERVER_PROTOCOL=1;
export const CLIENT_COLLAB_PROTOCOL=3;
export const CLIENT_WATCH_PROTOCOL=2;
export const CLIENT_STORAGE_SCHEMA=1;
export const CLIENT_SETTINGS_SCHEMA=2;

export class SchemaVersionError extends Error {
  constructor(
    readonly resource:string,
    readonly foundVersion:number,
    readonly supportedVersion:number,
  ){
    super(`${resource} uses newer schema version v${foundVersion} (this plugin supports v${supportedVersion}). Update the plugin before modifying it.`);
    this.name="SchemaVersionError";
  }
}

export class IncompatibleProtocolError extends Error {
  readonly direction:"upgrade-server"|"upgrade-plugin";
  readonly scope:"file-sync"|"collaboration"|"storage";
  readonly expectedProtocol?:number;
  readonly actualProtocol?:number;
  readonly serverVersion?:string;

  constructor(
    direction:"upgrade-server"|"upgrade-plugin",
    scope:"file-sync"|"collaboration"|"storage",
    options:{expectedProtocol?:number;actualProtocol?:number;serverVersion?:string;message?:string}={},
  ){
    const fallback=direction==="upgrade-server"
      ?`Incompatible ${scope} protocol: server uses v${options.actualProtocol??"older"}, plugin requires v${options.expectedProtocol??"newer"}. Update the sync server.`
      :`Incompatible ${scope} protocol: server uses v${options.actualProtocol??"newer"}, plugin supports v${options.expectedProtocol??"older"}. Update the plugin.`;
    super(options.message??fallback);
    this.name="IncompatibleProtocolError";
    this.direction=direction;
    this.scope=scope;
    this.expectedProtocol=options.expectedProtocol;
    this.actualProtocol=options.actualProtocol;
    this.serverVersion=options.serverVersion;
  }
}

export function isPermanentVersionError(error:unknown):boolean{
  return error instanceof SchemaVersionError||error instanceof IncompatibleProtocolError;
}

export type ServerCapabilities={
  version?:string;
  serverProtocol?:number;
  collabProtocol?:number;
  minCollabProtocol?:number;
  watchProtocol?:number;
  storageSchema?:number;
  checkedAt:number;
  source:"http-header"|"version-api"|"ws-probe"|"ws-reject";
};

export type ServerCompatibility={
  fileSync:"compatible"|"upgrade-plugin"|"upgrade-server"|"unknown";
  collaboration:"compatible"|"upgrade-server"|"upgrade-plugin"|"unknown";
  versionSkew:"match"|"server-older"|"server-newer"|"unknown";
  fileSyncBlocked:boolean;
  collabBlocked:boolean;
};

const SEMVER_PATTERN=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(raw:string){
  const match=SEMVER_PATTERN.exec(raw.trim());
  if(!match)return null;
  const major=Number(match[1]),minor=Number(match[2]),patch=Number(match[3]);
  if(!Number.isSafeInteger(major)||!Number.isSafeInteger(minor)||!Number.isSafeInteger(patch))return null;
  const prerelease=match[4]?match[4].split(".").filter(Boolean):[];
  return {major,minor,patch,prerelease};
}

export function compareSemver(a:string,b:string):number{
  const pa=parseSemver(a),pb=parseSemver(b);
  if(!pa||!pb)return 0;
  if(pa.major!==pb.major)return pa.major>pb.major?1:-1;
  if(pa.minor!==pb.minor)return pa.minor>pb.minor?1:-1;
  if(pa.patch!==pb.patch)return pa.patch>pb.patch?1:-1;
  const la=pa.prerelease.length,lb=pb.prerelease.length;
  if(!la&&!lb)return 0;
  if(!la)return 1;
  if(!lb)return -1;
  const len=Math.min(la,lb);
  for(let i=0;i<len;i++){
    const ia=pa.prerelease[i]!,ib=pb.prerelease[i]!;
    if(ia===ib)continue;
    const na=/^\d+$/.test(ia),nb=/^\d+$/.test(ib);
    if(na&&nb)return Number(ia)>Number(ib)?1:-1;
    if(na)return -1;
    if(nb)return 1;
    return ia>ib?1:-1;
  }
  return la===lb?0:la>lb?1:-1;
}

function parseProtocolInt(raw:unknown):number|undefined{
  if(typeof raw==="number"){
    return isInteger(raw)&&raw>=1&&raw<=1000?raw:undefined;
  }
  if(typeof raw==="string"&&/^\d{1,4}$/.test(raw.trim())){
    const parsed=Number(raw.trim());
    return isSafeInteger(parsed)&&parsed>=1&&parsed<=1000?parsed:undefined;
  }
  return undefined;
}

function parseVersionString(raw:unknown):string|undefined{
  if(typeof raw!=="string")return undefined;
  const trimmed=raw.trim();
  if(!trimmed||trimmed.length>64||hasControlCharacters(trimmed))return undefined;
  return trimmed;
}

export function parseServerCapabilityHeaders(headers:Record<string,string>,now=Date.now()):Partial<ServerCapabilities>|undefined{
  let version:string|undefined;
  let serverProtocol:number|undefined;
  let collabProtocol:number|undefined;
  let minCollabProtocol:number|undefined;
  for(const [k,v] of Object.entries(headers)){
    const key=k.toLowerCase();
    if(key==="x-cw-server-version")version=parseVersionString(v);
    else if(key==="x-cw-server-protocol")serverProtocol=parseProtocolInt(v);
    else if(key==="x-cw-collab-protocol")collabProtocol=parseProtocolInt(v);
    else if(key==="x-cw-min-collab-protocol")minCollabProtocol=parseProtocolInt(v);
  }
  if(version===undefined&&serverProtocol===undefined&&collabProtocol===undefined&&minCollabProtocol===undefined){
    return undefined;
  }
  return {
    ...(version!==undefined?{version}:{}),
    ...(serverProtocol!==undefined?{serverProtocol}:{}),
    ...(collabProtocol!==undefined?{collabProtocol}:{}),
    ...(minCollabProtocol!==undefined?{minCollabProtocol}:{}),
    checkedAt:now,
    source:"http-header",
  };
}

export function parseServerVersionPayload(raw:unknown,now=Date.now()):ServerCapabilities|undefined{
  if(!isRecord(raw))return undefined;
  const version=parseVersionString(raw.version);
  const serverProtocol=parseProtocolInt(raw.protocol);
  const collabProtocol=parseProtocolInt(raw.collabProtocol);
  const minCollabProtocol=parseProtocolInt(raw.minCollabProtocol);
  const watchProtocol=parseProtocolInt(raw.watchProtocol);
  const storageSchema=parseProtocolInt(raw.storageSchema);
  if(
    version===undefined&&
    serverProtocol===undefined&&
    collabProtocol===undefined&&
    minCollabProtocol===undefined&&
    watchProtocol===undefined&&
    storageSchema===undefined
  ){
    return undefined;
  }
  return {
    ...(version!==undefined?{version}:{}),
    ...(serverProtocol!==undefined?{serverProtocol}:{}),
    ...(collabProtocol!==undefined?{collabProtocol}:{}),
    ...(minCollabProtocol!==undefined?{minCollabProtocol}:{}),
    ...(watchProtocol!==undefined?{watchProtocol}:{}),
    ...(storageSchema!==undefined?{storageSchema}:{}),
    checkedAt:now,
    source:"version-api",
  };
}

export function mergeServerCapabilities(
  prev:ServerCapabilities|undefined,
  incoming:Partial<ServerCapabilities>,
):ServerCapabilities{
  const checkedAt=incoming.checkedAt??Date.now();
  const source=incoming.source??prev?.source??"version-api";
  if(incoming.version&&prev?.version&&incoming.version!==prev.version){
    return {
      ...(incoming.version!==undefined?{version:incoming.version}:{}),
      ...(incoming.serverProtocol!==undefined?{serverProtocol:incoming.serverProtocol}:{}),
      ...(incoming.collabProtocol!==undefined?{collabProtocol:incoming.collabProtocol}:{}),
      ...(incoming.minCollabProtocol!==undefined?{minCollabProtocol:incoming.minCollabProtocol}:{}),
      ...(incoming.watchProtocol!==undefined?{watchProtocol:incoming.watchProtocol}:{}),
      ...(incoming.storageSchema!==undefined?{storageSchema:incoming.storageSchema}:{}),
      checkedAt,
      source,
    };
  }
  return {
    ...(prev??{}),
    ...(incoming.version!==undefined?{version:incoming.version}:{}),
    ...(incoming.serverProtocol!==undefined?{serverProtocol:incoming.serverProtocol}:{}),
    ...(incoming.collabProtocol!==undefined?{collabProtocol:incoming.collabProtocol}:{}),
    ...(incoming.minCollabProtocol!==undefined?{minCollabProtocol:incoming.minCollabProtocol}:{}),
    ...(incoming.watchProtocol!==undefined?{watchProtocol:incoming.watchProtocol}:{}),
    ...(incoming.storageSchema!==undefined?{storageSchema:incoming.storageSchema}:{}),
    checkedAt,
    source,
  };
}

export function evaluateServerCompatibility(
  pluginVersion:string,
  server?:ServerCapabilities,
):ServerCompatibility{
  let fileSync:ServerCompatibility["fileSync"]="unknown";
  let collaboration:ServerCompatibility["collaboration"]="unknown";
  let versionSkew:ServerCompatibility["versionSkew"]="unknown";
  if(!server)return {fileSync,collaboration,versionSkew,fileSyncBlocked:false,collabBlocked:false};

  if(server.serverProtocol!==undefined){
    if(server.serverProtocol>CLIENT_SERVER_PROTOCOL)fileSync="upgrade-plugin";
    else if(server.serverProtocol<CLIENT_SERVER_PROTOCOL)fileSync="upgrade-server";
    else fileSync="compatible";
  }

  if(server.minCollabProtocol!==undefined&&server.minCollabProtocol>CLIENT_COLLAB_PROTOCOL){
    collaboration="upgrade-plugin";
  }else if(server.collabProtocol!==undefined){
    if(server.collabProtocol>CLIENT_COLLAB_PROTOCOL)collaboration="upgrade-plugin";
    else if(server.collabProtocol<CLIENT_COLLAB_PROTOCOL)collaboration="upgrade-server";
    else collaboration="compatible";
  }

  if(pluginVersion&&server.version&&parseSemver(pluginVersion)&&parseSemver(server.version)){
    const cmp=compareSemver(server.version,pluginVersion);
    versionSkew=cmp===0?"match":cmp<0?"server-older":"server-newer";
  }

  return {
    fileSync,
    collaboration,
    versionSkew,
    fileSyncBlocked:fileSync==="upgrade-plugin"||fileSync==="upgrade-server",
    collabBlocked:collaboration==="upgrade-server"||collaboration==="upgrade-plugin",
  };
}

export function classifyCollabRejection(
  message:string,
  _closeCode?:number,
  serverCollabProtocol?:number,
  code?:string,
):{direction:"upgrade-server"|"upgrade-plugin";serverCollabProtocol?:number}|undefined{
  if(serverCollabProtocol!==undefined&&isInteger(serverCollabProtocol)){
    if(serverCollabProtocol<CLIENT_COLLAB_PROTOCOL){
      return {direction:"upgrade-server",serverCollabProtocol};
    }
    if(serverCollabProtocol>CLIENT_COLLAB_PROTOCOL){
      return {direction:"upgrade-plugin",serverCollabProtocol};
    }
  }
  const text=String(message??"");
  if(/^(Unauthorized|Room is full|Access revoked|Invalid frame|Too many active rooms)/i.test(text.trim())){
    return undefined;
  }
  const protocolMatch=/protocol\s+(\d+)/i.exec(text);
  const parsedProtocol=protocolMatch?parseProtocolInt(protocolMatch[1]):undefined;
  if(parsedProtocol!==undefined){
    if(parsedProtocol<CLIENT_COLLAB_PROTOCOL){
      return {direction:"upgrade-server",serverCollabProtocol:parsedProtocol};
    }
    if(parsedProtocol>CLIENT_COLLAB_PROTOCOL){
      return {direction:"upgrade-plugin",serverCollabProtocol:parsedProtocol};
    }
  }
  if(text.includes("Unknown real-time protocol")){
    return {direction:"upgrade-server",serverCollabProtocol:2};
  }
  if(/Upgrade the collaboration service/i.test(text)){
    return {direction:"upgrade-server"};
  }
  if(code==="COLLAB_PROTOCOL_MISMATCH"){
    return {direction:"upgrade-server",...(parsedProtocol!==undefined?{serverCollabProtocol:parsedProtocol}:{})};
  }
  return undefined;
}
