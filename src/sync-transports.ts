import {requestUrl,type App} from "obsidian";
import {isList,isRecord,parseRecord} from "./data-validation.ts";
import {readDeviceSecret,writeDeviceSecret} from "./device-secrets";
import {CLIENT_SERVER_PROTOCOL,IncompatibleProtocolError,parseServerCapabilityHeaders,parseServerVersionPayload,type ServerCapabilities} from "./protocol-compat.ts";
import {cancelTimeout,scheduleTimeout} from "./runtime-timers.ts";
import {cloudFolder,cloudTransport,initializeCloud,recoverCloudGc,type CloudKind} from "./sync-cloud";
import {archiveUrl,INDEX_KEY,limitBytes,normalizeRemoteUrl,selfHostBase,sha256,textBytes,type SyncConfig} from "./sync-model";
import {PeerLink,PeerObjectStore} from "./sync-peer";
import {ReplicatedPeerTransport} from "./sync-peer-replica";
import {WebDavRepository,type Credentials,type HttpRequest,type HttpResponse,type Transport} from "./sync-remote";
import {s3Maintenance,s3Transport} from "./sync-s3";
import {webdavMaintenance} from "./sync-webdav";
import {tr} from "./settings";

const METADATA_TIMEOUT_MS=15000;
const TRANSFER_TIMEOUT_MS=60000;

export type ActivePeer={close():void;transport:Transport;start():void};

export async function raceWithTimeout<T>(task:Promise<T>,ms:number,label="Remote network request timed out"):Promise<T>{
  let timer:ReturnType<typeof scheduleTimeout>|undefined;
  try{
    return await Promise.race([
      task,
      new Promise<never>((_,reject)=>{timer=scheduleTimeout(()=>reject(Error(label)),ms);}),
    ]);
  }finally{cancelTimeout(timer);}
}

export interface TransportHooks {
  isDisposed():boolean;
  isJobRunning():boolean;
  isCancelled():boolean;
  isReady():boolean;
  getConfig():SyncConfig;
  onServerCapabilities(caps:Partial<ServerCapabilities>):void;
  onCredentialsChanged(purpose:"sync"|"backup"|"collaboration"):void;
}

export class SyncTransportRegistry {
  private readonly session=new Map<string,Credentials>();
  readonly peers=new Map<"sync"|"backup",{key:string;link:ActivePeer}>();
  private readonly peerStarts=new Map<"sync"|"backup",{key:string;promise:Promise<ActivePeer>}>();
  readonly remotes=new Map<"sync"|"backup",{key:string;password:string;passphrase:string;repo:WebDavRepository}>();
  private readonly pendingCancelRejects=new Set<()=>void>();

  constructor(private readonly app:App,private readonly hooks:TransportHooks){}

  // --- Self-hosted first-class endpoints & credentials ---

  endpoint(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"){
    if(purpose==="collaboration")return {url:normalizeRemoteUrl(config.collaborationUrl,config.allowHttp),username:config.collaborationUsername,backend:"selfhost" as const,region:""};
    return purpose==="sync"
      ?{url:normalizeRemoteUrl(config.url,config.allowHttp),username:config.username,backend:config.syncBackend,region:config.s3Region}
      :{url:archiveUrl(config),username:config.backupUsername,backend:config.backupBackend,region:config.backupS3Region};
  }

  syncBaselineUrl(config=this.hooks.getConfig()):string{
    const url=normalizeRemoteUrl(config.url,config.allowHttp);
    return config.syncBackend==="p2p"&&config.p2pTopology==="replicated"?new URL("peer-meta/",url).href:url;
  }

  isGcSupported(config=this.hooks.getConfig()):boolean{
    return ["selfhost","onedrive","gdrive","s3","webdav"].includes(config.syncBackend)||config.syncBackend==="p2p"&&config.p2pRole==="host";
  }

  async identity(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"):Promise<string>{
    const {url,username,backend,region}=this.endpoint(config,purpose);
    const prefix=(purpose==="backup"?"backup\n":purpose==="collaboration"?"collaboration\n":"")+
      (backend==="selfhost"?"selfhost-key-v1\n":backend==="s3"?"s3\n"+region+"\n":backend==="p2p"||backend==="onedrive"||backend==="gdrive"?backend+"\n":"");
    return (await sha256(textBytes(prefix+this.app.vault.getName()+"\n"+url+"\n"+username))).slice(0,32);
  }

  managedKey(config:SyncConfig,purpose:"sync"|"backup"|"collaboration"):boolean{
    return purpose!=="collaboration"&&this.endpoint(config,purpose).backend==="selfhost";
  }

  async serverKey(config:SyncConfig,purpose:"sync"|"backup",password:string,create:boolean,cancellable=true):Promise<string>{
    const {url,username}=this.endpoint(config,purpose);
    if(!username||!password)throw Error(tr("Enter the server username and password.","请填写服务器账号和密码。"));
    const auth="Basic "+btoa(String.fromCharCode(...new Uint8Array(textBytes(username+":"+password))));
    const result=await this.executeHttp({url:new URL("repository-key",url).href,method:"POST",headers:{Authorization:auth,"X-CW-Key":"1","X-CW-Create":create?"1":"0"}},cancellable);
    if(result.status===404)throw Error(tr("No existing remote repository, or the server needs updating. Initialize a new repository on the original device.","远端仓库尚未初始化或服务端需要更新。请先在原设备创建新仓库。"));
    if(result.status===409)throw Error(tr("This repository contains data from the former encryption protocol. Create a new repository in the server dashboard. No data was overwritten.","该仓库含旧版加密数据，请在服务端新建仓库。原数据未被覆盖。"));
    if(result.status!==200)throw Error(tr("Repository authentication failed: HTTP ","仓库身份验证失败：HTTP ")+result.status);
    if(result.arrayBuffer.byteLength>1024)throw Error("Invalid repository key response");
    const parsed=parseRecord(new TextDecoder().decode(result.arrayBuffer));
    if(parsed?.version!==1||typeof parsed.key!=="string"||!/^[a-f0-9]{64}$/.test(parsed.key))throw Error("Invalid repository key response");
    return parsed.key;
  }

  async credentials(config:SyncConfig,purpose:"sync"|"backup"|"collaboration",optional=false,cancellable=true):Promise<Credentials>{
    const id=await this.identity(config,purpose),managed=this.managedKey(config,purpose);
    const cached=this.session.get(id);
    if(cached)return managed&&optional?{password:cached.password,passphrase:""}:cached;
    const password=readDeviceSecret(this.app,"compressed-sync-"+id+"-password");
    let passphrase=managed?"":readDeviceSecret(this.app,"compressed-sync-"+id+"-phrase");
    if(managed&&!optional){
      passphrase=await this.serverKey(config,purpose as "sync"|"backup",password,purpose==="backup"||config.initialSyncMode!=="join",cancellable);
      const next={password,passphrase};
      this.session.set(id,next);
      return next;
    }
    if(!optional&&!passphrase)throw Error(purpose==="sync"?tr("Set the synchronization passphrase.","请先设置同步加密口令。"):tr("Set the backup passphrase.","请先设置备份加密口令。"));
    return {password,passphrase};
  }

  async setCredentials(config:SyncConfig,password:string,passphrase:string,purpose:"sync"|"backup"|"collaboration"="sync"):Promise<boolean>{
    const id=await this.identity(config,purpose),old=await this.credentials(config,purpose,true);
    const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
    const managed=this.managedKey(config,purpose);
    if(managed)credentials.passphrase=await this.serverKey(config,purpose as "sync"|"backup",credentials.password,purpose==="backup"||config.initialSyncMode!=="join");
    if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
    this.session.set(id,credentials);
    const saved=writeDeviceSecret(this.app,"compressed-sync-"+id+"-password",credentials.password);
    if(saved)writeDeviceSecret(this.app,"compressed-sync-"+id+"-phrase",managed?"":credentials.passphrase);
    if(purpose!=="collaboration"){
      this.closePeer(purpose);
      this.remotes.delete(purpose);
    }
    this.hooks.onCredentialsChanged(purpose);
    return saved;
  }

  abortPendingRequests():void{
    const callbacks=[...this.pendingCancelRejects];
    this.pendingCancelRejects.clear();
    for(const abort of callbacks)abort();
  }

  async executeHttp(req:HttpRequest,cancellable:boolean):Promise<HttpResponse>{
    if(this.hooks.isDisposed()||(cancellable&&this.hooks.isJobRunning()&&this.hooks.isCancelled()))throw Error("Job cancelled");
    const method=(req.method||"GET").toUpperCase();
    const isTransfer=(method==="PUT"||method==="GET"||method==="POST")&&!req.url.endsWith("/repository-key")&&!req.url.endsWith("/head.json")&&!req.url.endsWith("/v1/version");
    const timeoutMs=isTransfer?TRANSFER_TIMEOUT_MS:METADATA_TIMEOUT_MS;
    let abort:(()=>void)|undefined;
    try{
      const request=raceWithTimeout(
        requestUrl({url:req.url,method:req.method,headers:req.headers,body:req.body,throw:false}),
        timeoutMs,
      );
      const result=cancellable?await Promise.race([
        request,
        new Promise<never>((_,reject)=>{
          abort=()=>{reject(Error("Job cancelled"));};
          this.pendingCancelRejects.add(abort);
        }),
      ]):await request;
      const headers=result.headers??{};
      const caps=parseServerCapabilityHeaders(headers);
      if(caps){
        this.hooks.onServerCapabilities(caps);
        if(caps.serverProtocol!==undefined&&caps.serverProtocol!==CLIENT_SERVER_PROTOCOL){
          throw new IncompatibleProtocolError(
            caps.serverProtocol>CLIENT_SERVER_PROTOCOL?"upgrade-plugin":"upgrade-server",
            "file-sync",
            {expectedProtocol:CLIENT_SERVER_PROTOCOL,actualProtocol:caps.serverProtocol,serverVersion:caps.version},
          );
        }
      }
      return {status:result.status,headers,arrayBuffer:result.arrayBuffer};
    }catch(error){
      if(error instanceof IncompatibleProtocolError)throw error;
      if(error instanceof Error&&(error.message==="Job cancelled"||error.message.includes("timed out")))throw error;
      throw Error("Remote network request failed");
    }finally{
      if(abort)this.pendingCancelRejects.delete(abort);
    }
  }

  readonly rawTransport:Transport=req=>this.executeHttp(req,true);

  async fetchServerVersion(base:string,authHeader:string):Promise<void>{
    try{
      const response=await raceWithTimeout(
        requestUrl({url:new URL("v1/version",base).href,method:"GET",headers:{Authorization:authHeader},throw:false}),
        8000,
      );
      const headerCaps=parseServerCapabilityHeaders(response.headers??{});
      if(headerCaps)this.hooks.onServerCapabilities(headerCaps);
      if(response.status!==200)return;
      const bodyCaps=parseServerVersionPayload(response.json);
      if(bodyCaps)this.hooks.onServerCapabilities(bodyCaps);
    }catch{/* Best-effort for compatibility with older servers */}
  }

  async probeSelfHostVersion(config:SyncConfig):Promise<void>{
    if(config.syncBackend!=="selfhost"||!config.url||!config.username)return;
    try{
      const base=selfHostBase(config.url,config.allowHttp);
      const saved=await this.credentials(config,"sync",true);
      if(!saved.password)return;
      const token="Basic "+btoa(String.fromCharCode(...new Uint8Array(textBytes(config.username+":"+saved.password))));
      await this.fetchServerVersion(base,token);
    }catch{/* Best-effort compatibility probe */}
  }

  async listSelfHostRepositories(config:SyncConfig,purpose:"sync"|"backup",password=""){
    const url=purpose==="sync"?config.url:config.backupUrl,username=purpose==="sync"?config.username:config.backupUsername;
    const base=selfHostBase(url,config.allowHttp);
    let secret=password;
    if(!secret){
      const current=this.hooks.getConfig(),old=purpose==="sync"?current.url:current.backupUrl,oldUser=purpose==="sync"?current.username:current.backupUsername;
      if(old&&oldUser===username&&selfHostBase(old,current.allowHttp)===base)secret=(await this.credentials(current,purpose,true)).password;
    }
    if(!username||!secret)throw Error(tr("Enter the server username and password.","请填写服务器账号和密码。"));
    const token=btoa(String.fromCharCode(...new Uint8Array(textBytes(username+":"+secret))));
    const response=await raceWithTimeout(requestUrl({url:new URL("v1/vaults",base).href,method:"GET",headers:{Authorization:"Basic "+token},throw:false}),METADATA_TIMEOUT_MS);
    if(response.status!==200)throw Error(tr("Repository list unavailable. Check credentials and update the sync server. HTTP ","无法获取仓库列表，请检查账号并更新同步服务端。HTTP ")+response.status);
    if(purpose==="sync")void this.fetchServerVersion(base,"Basic "+token);
    const raw=response.json as {vaults?:unknown};
    if(!isList(raw.vaults)||raw.vaults.length>1024)throw Error("Invalid repository listing");
    return raw.vaults
      .filter((v):v is {id:string;name:string}=>isRecord(v)&&typeof v.id==="string"&&/^[a-zA-Z0-9_-]{1,80}$/.test(v.id)&&typeof v.name==="string")
      .map(v=>({id:v.id,name:v.name.slice(0,160),url:new URL("vault/"+v.id+"/",base).href}));
  }

  async testConfiguration(config:SyncConfig,purpose:"sync"|"backup",password:string,passphrase:string,inspectInitial:(url:string)=>Promise<boolean>){
    const old=await this.credentials(config,purpose,true);
    const credentials={password:password||old.password,passphrase:passphrase||old.passphrase};
    if(this.managedKey(config,purpose))credentials.passphrase=await this.serverKey(config,purpose,credentials.password,purpose==="backup"||config.initialSyncMode!=="join");
    if(credentials.passphrase.length<12)throw Error(tr("Encryption passphrase needs at least 12 characters.","加密口令至少需要 12 个字符。"));
    const remote=await this.makeRemote(config,purpose,credentials,undefined,false);
    await remote.check();
    const head=await remote.head();
    if(purpose==="sync"&&config.syncBackend==="selfhost"){
      const base=selfHostBase(config.url,config.allowHttp);
      const token="Basic "+btoa(String.fromCharCode(...new Uint8Array(textBytes(config.username+":"+credentials.password))));
      void this.fetchServerVersion(base,token);
    }
    let initialPending=false;
    if(purpose==="sync"){
      initialPending=await inspectInitial(remote.url);
      if(initialPending&&config.initialSyncMode==="join"&&!head.etag)throw Error(tr("No existing remote repository. Check its address or initialize it on the original device.","远端同步仓库尚未创建。请检查地址，或先在原设备创建并上传。"));
      if(initialPending&&config.initialSyncMode==="create"&&head.etag)throw Error(tr("The remote repository already exists. Choose Join existing repository or Merge local and remote.","该远端同步仓库已经存在，请选择接入已有仓库或合并本地与远端。"));
    }
    if(purpose==="sync"&&this.isGcSupported(config)&&config.remoteHistoryKeep>0)await remote.checkGc();
    const files=head.entries.filter(e=>e.path.startsWith("vault/")&&e.path!==INDEX_KEY);
    return {
      password:credentials.password,
      passphrase:credentials.passphrase,
      rotated:credentials.password!==(password||old.password),
      initialPending,
      existing:!!head.etag,
      files:files.length,
      bytes:files.reduce((sum,e)=>sum+e.size,0),
    };
  }

  hasAppliedVersion(etag:string):boolean{
    return !!this.remotes.get("sync")?.repo.isAppliedVersion(etag);
  }

  resetSyncEndpoint():void{
    this.closePeer("sync");
    this.remotes.delete("sync");
  }

  resetBackupEndpoint():void{
    this.closePeer("backup");
    this.remotes.delete("backup");
  }

  clearAll():void{
    this.abortPendingRequests();
    this.remotes.clear();
    for(const p of this.peers.values())p.link.close();
    this.peers.clear();
    this.peerStarts.clear();
    this.session.clear();
  }

  // --- Legacy backends (WebDAV, S3, P2P, OneDrive, Google Drive) quarantined behind registry ---

  async remote(purpose:"sync"|"backup"="sync"):Promise<WebDavRepository>{
    const config=this.hooks.getConfig(),{url,username,backend,region}=this.endpoint(config,purpose);
    const credentials=await this.credentials(config,purpose),key=backend+"\n"+region+"\n"+url+"\n"+username;
    const cached=this.remotes.get(purpose);
    if(cached&&cached.key===key&&cached.password===credentials.password&&cached.passphrase===credentials.passphrase)return cached.repo;
    const repo=await this.makeRemote(config,purpose,credentials,()=>limitBytes(this.hooks.getConfig().maxFileMiB));
    if(purpose==="sync")repo.trackAppliedVersions();
    this.remotes.set(purpose,{key,password:credentials.password,passphrase:credentials.passphrase,repo});
    return repo;
  }

  closePeer(purpose:"sync"|"backup"):void{
    this.peerStarts.delete(purpose);
    this.peers.get(purpose)?.link.close();
    this.peers.delete(purpose);
  }

  private async peer(config:SyncConfig,purpose:"sync"|"backup",credentials:Credentials,fileLimit:()=>number):Promise<ActivePeer>{
    const {url,username}=this.endpoint(config,purpose),role=purpose==="sync"?config.p2pRole:config.backupP2pRole,stun=purpose==="sync"?config.p2pStun:config.backupP2pStun;
    const relayOnly=purpose==="sync"?config.p2pRelayOnly:config.backupP2pRelayOnly;
    const topology=purpose==="sync"?config.p2pTopology:config.backupP2pTopology;
    const key=JSON.stringify([url,username,credentials.password,role,stun,relayOnly,topology,config.allowHttp]);
    const old=this.peers.get(purpose);if(old?.key===key)return old.link;
    const pending=this.peerStarts.get(purpose);if(pending?.key===key)return pending.promise;
    this.closePeer(purpose);
    const start={key,promise:undefined as unknown as Promise<ActivePeer>};
    const publish=(link:ActivePeer)=>{
      if(this.hooks.isDisposed()||this.peerStarts.get(purpose)!==start){link.close();throw Error("P2P configuration changed");}
      this.peers.set(purpose,{key,link});link.start();return link;
    };
    start.promise=(async()=>{
      const id=await sha256(textBytes(purpose+"\\n"+url+(topology==="replicated"?"\\nreplicated":"")));
      const store=new PeerObjectStore(this.app.vault.adapter,this.app.vault.configDir+"/plugins/compressed-obsidian/peer-store/"+id,fileLimit);
      if(topology==="replicated"){
        const device=await store.replicaId(),authBytes=new Uint8Array(textBytes(username+":"+credentials.password));
        let binary="";for(let i=0;i<authBytes.length;i+=8192)binary+=String.fromCharCode(...authBytes.subarray(i,i+8192));
        const metadata:Transport=req=>{
          const name=new URL(req.url).pathname.split("/").pop()??"";
          return this.rawTransport({...req,url:new URL("peer-meta/"+name,url).href,headers:{...req.headers,Authorization:"Basic "+btoa(binary)}});
        };
        const authorize=async(name:string,etag:string)=>(await metadata({url:new URL("delete-check-"+name,url).href,method:"GET",headers:{"If-Match":etag}})).status===204;
        const local:Transport=req=>store.replica(req,authorize);
        const common={url,username,password:credentials.password,allowHttp:config.allowHttp,stun,relayOnly,topology,device,maxBody:()=>Math.max(fileLimit()+28,64*1024*1024)} as const;
        const serving=role==="host"?new PeerLink({...common,role:"host"},local):undefined;
        const client=new PeerLink({...common,role:"client"});
        const replica=new ReplicatedPeerTransport(url,metadata,async(minimum,waitPending)=>{
          if(serving)await serving.waitAuthenticated();
          const peers=await client.replicaConnections(Math.max(0,minimum-(serving?1:0)),waitPending);
          if(serving)peers.set(device,local);
          return peers;
        },role==="host");
        const link={start(){serving?.start();client.start();},close(){serving?.close();client.close();},transport:(req:HttpRequest)=>replica.handle(req)};
        return publish(link);
      }
      const link=new PeerLink({url,username,password:credentials.password,allowHttp:config.allowHttp,role,stun,relayOnly,maxBody:()=>Math.max(fileLimit()+28,64*1024*1024)},role==="host"?(req=>store.handle(req,true)):undefined);
      if(role==="host")link.setClientHandler(req=>store.handle(req,false));
      return publish(link);
    })();
    this.peerStarts.set(purpose,start);
    try{return await start.promise;}finally{if(this.peerStarts.get(purpose)===start)this.peerStarts.delete(purpose);}
  }

  async startPeerHosts():Promise<void>{
    if(!this.hooks.isReady()||this.hooks.isDisposed())return;
    const config=this.hooks.getConfig();
    for(const purpose of ["sync","backup"] as const){
      const enabled=purpose==="sync"?config.syncBackend==="p2p"&&config.p2pRole==="host"&&config.url:config.backupBackend==="p2p"&&config.backupP2pRole==="host"&&config.backupUrl;
      if(!enabled)continue;
      try{await this.peer(config,purpose,await this.credentials(config,purpose),()=>limitBytes(this.hooks.getConfig().maxFileMiB));}catch(e){console.warn("Compressed P2P host",String(e));}
    }
  }

  async initializeCloudRepository(kind:CloudKind,url:string,secret:string,purpose:"sync"|"backup",existingOnly=false){
    const config=this.hooks.getConfig();
    if(!secret){
      const current=this.endpoint(config,purpose);
      if(current.backend!==kind||current.url!==cloudFolder(kind,url))throw Error("Enter OAuth credentials first");
      secret=(await this.credentials(config,purpose,true)).password;
    }
    const id=await initializeCloud(kind,cloudFolder(kind,url),this.rawTransport,secret,value=>{secret=value;},existingOnly);
    return {id,secret};
  }

  async recoverCloudHistory():Promise<void>{
    const config=this.hooks.getConfig(),{backend,url,username,region}=this.endpoint(config,"sync");
    if(backend==="p2p"&&config.p2pTopology==="replicated"){
      const peer=await this.peer(config,"sync",await this.credentials(config,"sync"),()=>limitBytes(this.hooks.getConfig().maxFileMiB));
      const result=await peer.transport({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
      if(result.status!==200)throw Error("Replicated P2P recovery failed: "+result.status);
      this.remotes.delete("sync");return;
    }
    if(backend==="webdav"){
      const maintenance=webdavMaintenance(this.rawTransport,url,username,await this.credentials(config,"sync"),config.allowHttp);
      const result=await maintenance({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
      if(result.status!==200)throw Error("WebDAV recovery failed: "+result.status);
      this.remotes.delete("sync");return;
    }
    if(backend==="s3"){
      const maintenance=s3Maintenance(s3Transport(this.rawTransport,username,await this.credentials(config,"sync"),region),url,config.s3AddressStyle);
      const result=await maintenance({url:new URL("gc-recover",url).href,method:"POST",headers:{}});
      if(result.status!==200)throw Error("S3 recovery failed: "+result.status);
      this.remotes.delete("sync");return;
    }
    if(backend!=="onedrive"&&backend!=="gdrive")throw Error("Not a cloud drive repository");
    await recoverCloudGc(backend,url,username,(await this.credentials(config,"sync")).password,this.rawTransport);
    this.remotes.delete("sync");
  }

  private async makeRemote(config:SyncConfig,purpose:"sync"|"backup",credentials:Credentials,fileLimit=()=>limitBytes(config.maxFileMiB),persist=true):Promise<WebDavRepository>{
    const {url,username,backend,region}=this.endpoint(config,purpose),transport=this.rawTransport;
    if(backend==="onedrive"||backend==="gdrive"){
      const id=await this.identity(config,purpose);
      const adapter=cloudTransport(backend,cloudFolder(backend,url),username,credentials.password,transport,secret=>{
        const previous=credentials.password;credentials.password=secret;
        if(!persist)return;
        const current=this.session.get(id);if(current&&current.password!==previous&&current.password!==secret)return;
        this.session.set(id,{...credentials});writeDeviceSecret(this.app,"compressed-sync-"+id+"-password",secret);
        const cached=this.remotes.get(purpose);if(cached?.password===previous)cached.password=secret;
      });
      return new WebDavRepository(url,false,"",{password:"",passphrase:credentials.passphrase},adapter,purpose,fileLimit);
    }
    if(backend==="p2p"){
      const peer=await this.peer(config,purpose,credentials,fileLimit);
      const replicated=(purpose==="sync"?config.p2pTopology:config.backupP2pTopology)==="replicated";
      return new WebDavRepository(replicated?new URL("peer-meta/",url).href:url,config.allowHttp,"",{password:"",passphrase:credentials.passphrase},req=>peer.transport(req),purpose,fileLimit,replicated);
    }
    return new WebDavRepository(
      url,
      config.allowHttp,
      backend==="s3"?"":username,
      backend==="s3"?{password:"",passphrase:credentials.passphrase}:credentials,
      backend==="s3"
        ?s3Maintenance(s3Transport(transport,username,credentials,region),url,purpose==="sync"?config.s3AddressStyle:config.backupS3AddressStyle)
        :backend==="webdav"?webdavMaintenance(transport,url,username,credentials,config.allowHttp):transport,
      purpose,
      fileLimit,
    );
  }
}
