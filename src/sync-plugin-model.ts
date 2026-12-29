import {parseRecord,isList,isRecord} from "./data-validation.ts";
import {SchemaVersionError} from "./protocol-compat.ts";
/** Synthetic plugin profile objects. They are never vault files or code. */
export const validPluginId=(id:unknown):id is string=>typeof id==="string"&&id!=="compressed-obsidian"&&/^[a-z0-9][a-z0-9_-]{0,127}$/.test(id);
export const validPluginVersion=(v:unknown):v is string=>typeof v==="string"&&/^[0-9][A-Za-z0-9.+_-]{0,63}$/.test(v)&&!v.includes("..");
export function pluginKey(path:string){
  const m=/^profiles\/([a-z0-9][a-z0-9_-]{0,127})\/(metadata|settings)\.json$/.exec(path);
  return m&&validPluginId(m[1])?{id:m[1],kind:m[2] as "metadata"|"settings"}:undefined;
}
export const MAX_PLUGIN_DATA=4*1024*1024;
export type PluginProfile={version:1;id:string;pluginVersion:string;enabled:boolean};
export function readPluginProfile(raw:string,id:string):PluginProfile{
  if(raw.length>4096)throw Error("Plugin profile is too large");
  const v=parseRecord(raw);
  if(typeof v?.version==="number"&&Number.isInteger(v.version)&&v.version>1)throw new SchemaVersionError("plugin-profile",v.version,1);
  if(v?.version!==1||v.id!==id||!validPluginId(id)||!validPluginVersion(v.pluginVersion)||typeof v.enabled!=="boolean")throw Error("Invalid plugin profile: "+id);
  return {version:1,id,pluginVersion:v.pluginVersion,enabled:v.enabled};
}
export function profileIds(value:unknown):string[]{
  return Array.isArray(value)?[...new Set(value.filter(validPluginId))].sort().slice(0,256):[];
}
export function findPluginRepo(catalog:unknown,id:string):string|undefined{
  if(!validPluginId(id)||!isList(catalog))return undefined;
  const rows=catalog.filter(isRecord).filter(x=>x.id===id);
  if(rows.length!==1)return undefined;
  const repo=rows[0]?.repo;
  return typeof repo==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo)&&!repo.includes("..")?repo:undefined;
}
export function releaseManifest(value:unknown,id:string,version:string){
  const v=value as Record<string,unknown>;
  if(!v||v.id!==id||v.version!==version||!validPluginVersion(version)||typeof v.name!=="string"||typeof v.author!=="string"||typeof v.description!=="string"||typeof v.minAppVersion!=="string"||!/^\d+\.\d+(?:\.\d+)?$/.test(v.minAppVersion)||v.isDesktopOnly!==undefined&&typeof v.isDesktopOnly!=="boolean")throw Error("Incompatible or invalid official release manifest: "+id);
  return {id,name:v.name,author:v.author,description:v.description,version,minAppVersion:v.minAppVersion,isDesktopOnly:v.isDesktopOnly===true};
}
