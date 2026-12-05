import {Platform,requestUrl,requireApiVersion,type App,type PluginManifest} from "obsidian";
import {findPluginRepo,MAX_PLUGIN_DATA,pluginKey,readPluginProfile,releaseManifest,validPluginId,validPluginVersion,type PluginProfile} from "./sync-plugin-model";
import {decodeText,sha256,textBytes} from "./sync-model";
import type {FileStamp,Mutation,Scope} from "./sync-engine";
type HostPlugins={
  manifests:Record<string,PluginManifest>; enabledPlugins:Set<string>;
  getPluginManifest:(id:string)=>PluginManifest|null;
  isEnabled:()=>boolean; installPlugin:(repo:string,version:string,manifest:PluginManifest)=>Promise<boolean>;
  enablePluginAndSave:(id:string)=>Promise<boolean>; disablePluginAndSave:(id:string)=>Promise<void>;saveConfig?:()=>Promise<void>;
};
type Approval={ids:string[];data:boolean};
const CATALOG="https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json";
export class PluginProfiles{
  private catalog?:{until:number;rows:unknown};
  constructor(private app:App,private approval:()=>Approval,private check:()=>void){}
  private get adapter(){return this.app.vault.adapter;}
  private get host():HostPlugins{
    const p=(this.app as unknown as {plugins?:HostPlugins}).plugins;
    if(!p||typeof p.getPluginManifest!=="function"||!(p.enabledPlugins instanceof Set))throw Error("Plugin profile management is unavailable in this Obsidian version");
    return p;
  }
  private requireApproval(id:string,settings=false){
    const a=this.approval();
    if(!a.ids.includes(id)||settings&&!a.data)throw Error("Plugin profile is not approved on this device: "+id);
  }
  private meta(id:string):PluginProfile|undefined{
    const manifest=this.host.getPluginManifest(id);
    if(!manifest)return undefined;
    if(manifest.id!==id||!validPluginVersion(manifest.version))throw Error("Invalid installed plugin version: "+id);
    return {version:1,id,pluginVersion:manifest.version,enabled:this.host.enabledPlugins.has(id)};
  }
  private dataPath(id:string){
    const root=this.app.vault.configDir+"/plugins/"+id;
    const dir=this.host.getPluginManifest(id)?.dir;
    // Never follow a manifest-provided path outside the approved directory.
    if(dir&&dir!==root)throw Error("Nonstandard plugin folder; restore manually: "+id);
    return root+"/data.json";
  }
  private async stamp(bytes:ArrayBuffer){return {bytes,size:bytes.byteLength,mtime:parseInt((await sha256(bytes)).slice(0,12),16)};}
  async read(key:string){
    const profile=pluginKey(key);if(!profile)throw Error("Invalid plugin profile key");
    this.requireApproval(profile.id,profile.kind==="settings");
    if(profile.kind==="metadata"){
      const meta=this.meta(profile.id);if(!meta)throw Error("Plugin is not installed: "+profile.id);
      return this.stamp(textBytes(JSON.stringify(meta)));
    }
    const path=this.dataPath(profile.id),s=await this.adapter.stat(path);
    if(!s||s.type!=="file"||s.size>MAX_PLUGIN_DATA)throw Error("Missing or oversized plugin configuration: "+profile.id);
    const bytes=await this.adapter.readBinary(path);
    if(bytes.byteLength>MAX_PLUGIN_DATA)throw Error("Plugin configuration exceeds size limit");
    JSON.parse(decodeText(bytes));return this.stamp(bytes);
  }
  async list(scope:Scope):Promise<FileStamp[]>{
    const rows:FileStamp[]=[];
    for(const id of scope.profiles??[]){
      this.check();this.requireApproval(id);
      const meta=this.meta(id);
      if(meta){const path="profiles/"+id+"/metadata.json",s=await this.stamp(textBytes(JSON.stringify(meta)));rows.push({path,mtime:s.mtime,size:s.size});}
      if(scope.profileData&&await this.adapter.exists(this.dataPath(id))){
        const path="profiles/"+id+"/settings.json",s=await this.read(path);rows.push({path,mtime:s.mtime,size:s.size});
      }
    }
    return rows;
  }
  installedIds(){return Object.keys(this.host.manifests).filter(validPluginId).sort();}
  /** Hidden configuration writes do not reliably emit vault events on
   * mobile. Sample metadata only; content hashes are computed by sync. */
  async fingerprint(ids:string[],data:boolean){
    const rows=[];
    for(const id of ids){
      this.requireApproval(id);
      const meta=this.meta(id);
      const stamp=data?await this.adapter.stat(this.dataPath(id)):null;
      rows.push([id,meta?.pluginVersion??null,meta?.enabled??null,stamp?.type==="file"?stamp.mtime:null,stamp?.type==="file"?stamp.size:null]);
    }
    return JSON.stringify(rows);
  }

  private async getCatalog(){
    if(this.catalog&&this.catalog.until>Date.now())return this.catalog.rows;
    const response=await requestUrl({url:CATALOG,throw:false});
    if(response.status!==200||response.arrayBuffer.byteLength>8*1024*1024)throw Error("Could not read official Obsidian community plugin catalog");
    const rows:unknown=JSON.parse(response.text);this.catalog={until:Date.now()+3600000,rows};return rows;
  }
  // This method is isolated so the native-host test can supply a local
  // synthetic release without executing arbitrary third-party plugin code.
  private async official(id:string,version:string){
    const repo=findPluginRepo(await this.getCatalog(),id);
    if(!repo)throw Error("Plugin is not in the official community catalog; install it manually: "+id);
    const response=await requestUrl({url:"https://github.com/"+repo+"/releases/download/"+encodeURIComponent(version)+"/manifest.json",throw:false});
    if(response.status!==200||response.arrayBuffer.byteLength>65536)throw Error("Official release is unavailable: "+id+" "+version);
    const manifest=releaseManifest(JSON.parse(response.text),id,version);
    if(!requireApiVersion(manifest.minAppVersion)||Platform.isMobile&&manifest.isDesktopOnly)throw Error("Plugin version does not support this device: "+id);
    return {repo,manifest};
  }
  private async setEnabled(id:string,enabled:boolean){
    if(this.host.enabledPlugins.has(id)===enabled)return;
    if(!this.host.isEnabled())throw Error("Community plugins are restricted on this device");
    if(enabled){if(!await this.host.enablePluginAndSave(id))throw Error("Obsidian could not enable plugin: "+id);}
    else await this.host.disablePluginAndSave(id);
    await this.host.saveConfig?.();
    if(this.host.enabledPlugins.has(id)!==enabled)throw Error("Plugin enabled state did not change: "+id);
  }
  private async folder(path:string){
    const s=await this.adapter.stat(path);if(s?.type==="folder")return;if(s)throw Error("Plugin folder is occupied by a file");
    const parent=path.slice(0,path.lastIndexOf("/"));if(parent)await this.folder(parent);
    try{await this.adapter.mkdir(path);}catch(e){if((await this.adapter.stat(path))?.type!=="folder")throw e;}
  }
  async apply(change:Mutation){
    const profile=pluginKey(change.path);if(!profile)throw Error("Invalid plugin profile key");
    const {id,kind}=profile;this.requireApproval(id,kind==="settings");this.check();
    const current=async()=>{
      const present=kind==="metadata"?!!this.meta(id):await this.adapter.exists(this.dataPath(id));
      return present?await sha256((await this.read(change.path)).bytes):undefined;
    };
    let hash=await current();
    if(hash===change.target?.hash)return true;
    if(hash!==change.expected?.hash)return false;
    if(change.target&&(!change.data||change.target.size!==change.data.byteLength||await sha256(change.data)!==change.target.hash))throw Error("Plugin profile checksum mismatch");
    if(!this.host.isEnabled())throw Error("Community plugins are restricted on this device");
    if(kind==="metadata"){
      if(!change.target||!change.data)return false; // never uninstall automatically
      const desired=readPluginProfile(decodeText(change.data),id),before=this.meta(id);
      if(before?.pluginVersion!==desired.pluginVersion){
        const {repo,manifest}=await this.official(id,desired.pluginVersion);
        this.requireApproval(id);this.check();
        if(await current()!==hash)return false;
        // The native installer enforces Obsidian's plugin allow/revocation
        // rules and uses the official versioned release, not sync payload JS.
        if(before?.enabled)await this.setEnabled(id,false);
        try{
          if(!await this.host.installPlugin(repo,desired.pluginVersion,manifest))throw Error("Obsidian could not install official release: "+id);
          if(this.meta(id)?.pluginVersion!==desired.pluginVersion)throw Error("Installed version differs from the approved profile: "+id);
        }catch(e){if(before?.enabled&&this.meta(id)?.pluginVersion===before.pluginVersion)await this.setEnabled(id,true).catch(()=>{});throw e;}
      }
      this.requireApproval(id);this.check();await this.setEnabled(id,desired.enabled);
    }else{
      if(change.data){if(change.data.byteLength>MAX_PLUGIN_DATA)throw Error("Plugin settings exceed size limit");JSON.parse(decodeText(change.data));}
      const path=this.dataPath(id),enabled=this.host.enabledPlugins.has(id);
      // Stop a running plugin before replacing configuration so its stale
      // in-memory data cannot silently overwrite the incoming version.
      if(enabled)await this.setEnabled(id,false);
      try{
        this.check();this.requireApproval(id,true);hash=await current();
        if(hash!==change.expected?.hash)return false;
        if(change.data){
          await this.folder(path.slice(0,path.lastIndexOf("/")));
          if(await current()!==hash)return false;
          await this.adapter.writeBinary(path,change.data);
        }else if(hash!==undefined)await this.adapter.trashLocal(path);
      }finally{if(enabled)await this.setEnabled(id,true);}
    }
    return await current()===change.target?.hash;
  }
}
