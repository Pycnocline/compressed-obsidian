import {isInteger,isList,isRecord} from "./data-validation.ts";
import {CLIENT_SETTINGS_SCHEMA,SchemaVersionError} from "./protocol-compat.ts";
import {validKey} from "./sync-model.ts";

export const SETTINGS_SCHEMA_VERSION=CLIENT_SETTINGS_SCHEMA;
export const LEGACY_V2_STATE_FILE=/^[a-f0-9]{64}\.state$/;

export const KNOWN_SETTINGS_KEYS=new Set<string>([
  "enabled",
  "sync",
  "agent",
  "agentEnabled",
  "gemini",
  "workspaceEnabled",
  "dashboardEnabled",
  "dashboardCards",
  "dailyNoteScope",
  "workspaceTwoColumnWidth",
  "workspaceToolbar",
  "workspaceCalendarPosition",
  "workspaceTagDragEnabled",
  "workspaceHideEmptyUnreferenced",
  "workspaceHideEmptyShortcuts",
  "autoImageNameFromRemark",
  "hideLinkExtension",
  "documentViewsEnabled",
  "officePreviewMode",
  "officePreviewServer",
  "replaceSourceMode",
  "toolbar",
  "mobileToolbarPosition",
  "spellcheck",
  "autoSpacing",
  "readableLineLength",
  "showFallbackNotice",
  "format",
  "settingsVersion",
  "lastPluginVersion",
]);

const FORBIDDEN_KEYS=new Set<string>(["__proto__","constructor","prototype"]);

export interface SettingsPersistenceMeta {
  schemaVersion:number;
  pluginVersion:string;
  preservedUnknown:Record<string,unknown>;
  futureVersion?:number;
  futurePluginVersion?:string;
}

export interface SettingsMigrationResult {
  rawForLoad:Record<string,unknown>;
  migrated:boolean;
  fromVersion:number;
  toVersion:number;
  futureVersion?:number;
  meta:SettingsPersistenceMeta;
}

export function prepareSettingsMigration(raw:unknown,currentPluginVersion:string):SettingsMigrationResult{
  if(raw===null||raw===undefined){
    return {
      rawForLoad:{},
      migrated:false,
      fromVersion:SETTINGS_SCHEMA_VERSION,
      toVersion:SETTINGS_SCHEMA_VERSION,
      meta:{
        schemaVersion:SETTINGS_SCHEMA_VERSION,
        pluginVersion:currentPluginVersion,
        preservedUnknown:{},
      },
    };
  }
  if(!isRecord(raw)){
    return {
      rawForLoad:{},
      migrated:false,
      fromVersion:SETTINGS_SCHEMA_VERSION,
      toVersion:SETTINGS_SCHEMA_VERSION,
      meta:{
        schemaVersion:SETTINGS_SCHEMA_VERSION,
        pluginVersion:currentPluginVersion,
        preservedUnknown:{},
      },
    };
  }
  const preservedUnknown:Record<string,unknown>={};
  for(const [key,value] of Object.entries(raw)){
    if(!KNOWN_SETTINGS_KEYS.has(key)&&!FORBIDDEN_KEYS.has(key)){
      preservedUnknown[key]=value;
    }
  }
  const rawVersion=isInteger(raw.settingsVersion)&&raw.settingsVersion>=1?raw.settingsVersion:1;
  if(rawVersion>SETTINGS_SCHEMA_VERSION){
    const futurePluginVersion=typeof raw.lastPluginVersion==="string"?raw.lastPluginVersion:undefined;
    return {
      rawForLoad:raw,
      migrated:false,
      fromVersion:rawVersion,
      toVersion:rawVersion,
      futureVersion:rawVersion,
      meta:{
        schemaVersion:SETTINGS_SCHEMA_VERSION,
        pluginVersion:currentPluginVersion,
        preservedUnknown,
        futureVersion:rawVersion,
        ...(futurePluginVersion!==undefined?{futurePluginVersion}:{}),
      },
    };
  }
  const migrated=rawVersion<SETTINGS_SCHEMA_VERSION;
  return {
    rawForLoad:raw,
    migrated,
    fromVersion:rawVersion,
    toVersion:SETTINGS_SCHEMA_VERSION,
    meta:{
      schemaVersion:SETTINGS_SCHEMA_VERSION,
      pluginVersion:currentPluginVersion,
      preservedUnknown,
    },
  };
}

export function serializeSettings(settings:object,meta:SettingsPersistenceMeta):Record<string,unknown>{
  return {
    ...meta.preservedUnknown,
    ...(settings as Record<string,unknown>),
    settingsVersion:meta.futureVersion??meta.schemaVersion,
    lastPluginVersion:meta.futureVersion?(meta.futurePluginVersion??meta.pluginVersion):meta.pluginVersion,
  };
}

function validatePausedEntries(entries:unknown):[string,string][]{
  if(
    !isList(entries)||
    entries.length>10000||
    !entries.every((x):x is [string,string]=>
      isList(x)&&
      x.length===2&&
      typeof x[0]==="string"&&
      validKey("vault/"+x[0])&&
      typeof x[1]==="string"&&
      x[1].length<=4096,
    )
  ){
    throw Error("Invalid protected collaboration records");
  }
  return entries;
}

export function parsePausedRecords(raw:unknown):[string,string][]{
  if(isRecord(raw)){
    if(typeof raw.version==="number"&&Number.isInteger(raw.version)&&raw.version>1){
      throw new SchemaVersionError("collaboration-paused",raw.version,1);
    }
    if(raw.version===1&&isList(raw.entries)){
      return validatePausedEntries(raw.entries);
    }
    throw Error("Invalid protected collaboration records");
  }
  if(isList(raw)){
    return validatePausedEntries(raw);
  }
  throw Error("Invalid protected collaboration records");
}
