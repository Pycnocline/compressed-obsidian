import {readFileSync} from "node:fs";

export const SERVER_PROTOCOL=1;
export const COLLAB_PROTOCOL_VERSION=3;
export const WATCH_PROTOCOL_VERSION=2;
export const STORAGE_SCHEMA_VERSION=1;
export const DEFAULT_UPDATE_REPO="Pycnocline/compressed-obsidian";

let loadedVersion="0.0.0";
try{
  const pkg=JSON.parse(readFileSync(new URL("./package.json",import.meta.url),"utf8"));
  if(typeof pkg?.version==="string"&&pkg.version.trim())loadedVersion=pkg.version.trim();
}catch{
  loadedVersion="0.0.0";
}

export const SERVER_VERSION=loadedVersion;

export function serverCapabilityHeaders(){
  return {
    "X-CW-Server-Version":SERVER_VERSION,
    "X-CW-Server-Protocol":String(SERVER_PROTOCOL),
    "X-CW-Collab-Protocol":String(COLLAB_PROTOCOL_VERSION),
    "X-CW-Min-Collab-Protocol":String(COLLAB_PROTOCOL_VERSION),
  };
}

const REPO_PATTERN=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_PATTERN=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DEFAULT_TTL_MS=5*60*1000;
const DEFAULT_TIMEOUT_MS=8000;

export function parseSemver(raw){
  if(typeof raw!=="string")return null;
  const match=SEMVER_PATTERN.exec(raw.trim());
  if(!match)return null;
  const major=Number(match[1]),minor=Number(match[2]),patch=Number(match[3]);
  if(!Number.isSafeInteger(major)||!Number.isSafeInteger(minor)||!Number.isSafeInteger(patch))return null;
  const prerelease=match[4]?match[4].split(".").filter(Boolean):[];
  return {major,minor,patch,prerelease,raw:raw.trim().replace(/^v/,"")};
}

export function compareVersions(a,b){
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
    const ia=pa.prerelease[i],ib=pb.prerelease[i];
    if(ia===ib)continue;
    const na=/^\d+$/.test(ia),nb=/^\d+$/.test(ib);
    if(na&&nb)return Number(ia)>Number(ib)?1:-1;
    if(na)return -1;
    if(nb)return 1;
    return ia>ib?1:-1;
  }
  return la===lb?0:la>lb?1:-1;
}

export function normalizeRepo(repo){
  const candidate=typeof repo==="string"&&repo.trim()?repo.trim():DEFAULT_UPDATE_REPO;
  return REPO_PATTERN.test(candidate)?candidate:DEFAULT_UPDATE_REPO;
}

export function imageForRepo(repo){
  const normalized=normalizeRepo(repo);
  return "ghcr.io/"+normalized.split("/")[0].toLowerCase()+"/compressed-sync-server";
}

export function getServerInfo({startedAt=Date.now(),repo=DEFAULT_UPDATE_REPO,updateCheckEnabled=true,version=SERVER_VERSION}={}){
  const normalizedRepo=normalizeRepo(repo);
  return {
    name:"compressed-sync-server",
    version,
    protocol:SERVER_PROTOCOL,
    collabProtocol:COLLAB_PROTOCOL_VERSION,
    minCollabProtocol:COLLAB_PROTOCOL_VERSION,
    watchProtocol:WATCH_PROTOCOL_VERSION,
    storageSchema:STORAGE_SCHEMA_VERSION,
    capabilities:{collabV3:true,mcp:true,managedKey:true,gc:true},
    node:process.version,
    platform:process.platform,
    arch:process.arch,
    startedAt,
    uptimeSec:Math.max(0,Math.floor((Date.now()-startedAt)/1000)),
    repo:normalizedRepo,
    updateCheckEnabled:!!updateCheckEnabled,
    image:imageForRepo(normalizedRepo),
  };
}

export function selectLatestRelease(releases){
  if(!Array.isArray(releases))return null;
  let best=null;
  for(const release of releases){
    if(!release||typeof release!=="object"||release.draft)continue;
    const tag=typeof release.tag_name==="string"?release.tag_name.trim():"";
    if(!parseSemver(tag))continue;
    if(!best||compareVersions(tag,best.tag)>0){
      const assets=Array.isArray(release.assets)?release.assets:[];
      const zip=assets.find(a=>a?.name==="sync-server.zip"&&typeof a.browser_download_url==="string")??null;
      const sums=assets.find(a=>a?.name==="SHA256SUMS.txt"&&typeof a.browser_download_url==="string")??null;
      best={
        version:tag.replace(/^v/,""),
        tag,
        url:typeof release.html_url==="string"?release.html_url:"",
        publishedAt:typeof release.published_at==="string"?release.published_at:null,
        prerelease:!!release.prerelease,
        zipUrl:zip?.browser_download_url??null,
        zipSize:typeof zip?.size==="number"?zip.size:null,
        zipDigest:typeof zip?.digest==="string"?zip.digest:null,
        checksumsUrl:sums?.browser_download_url??null,
      };
    }
  }
  return best;
}

export function createUpdateChecker({
  repo=DEFAULT_UPDATE_REPO,
  enabled=true,
  current=SERVER_VERSION,
  fetchImpl=globalThis.fetch,
  ttlMs=DEFAULT_TTL_MS,
  timeoutMs=DEFAULT_TIMEOUT_MS,
}={}){
  const normalizedRepo=normalizeRepo(repo);
  let cached=null,cachedAt=0,inFlight=null;

  async function run(){
    const checkedAt=new Date().toISOString();
    if(!enabled){
      return {checkedAt,current,enabled:false,repo:normalizedRepo,status:"disabled",updateAvailable:false,latest:null};
    }
    if(typeof fetchImpl!=="function"){
      return {checkedAt,current,enabled:true,repo:normalizedRepo,status:"error",updateAvailable:false,latest:null,error:"Fetch API unavailable"};
    }
    try{
      const url="https://api.github.com/repos/"+normalizedRepo+"/releases?per_page=15";
      const res=await fetchImpl(url,{
        headers:{
          Accept:"application/vnd.github+json",
          "User-Agent":"compressed-sync-server/"+current,
        },
        signal:AbortSignal.timeout(timeoutMs),
      });
      if(!res.ok){
        return {checkedAt,current,enabled:true,repo:normalizedRepo,status:"error",updateAvailable:false,latest:null,error:"GitHub API HTTP "+res.status};
      }
      const releases=await res.json();
      const latest=selectLatestRelease(releases);
      if(!latest){
        const value={checkedAt,current,enabled:true,repo:normalizedRepo,status:"no-releases",updateAvailable:false,latest:null};
        cached=value;cachedAt=Date.now();return value;
      }
      const cmp=compareVersions(latest.version,current);
      const status=cmp>0?"update-available":cmp===0?"up-to-date":"ahead";
      const value={checkedAt,current,enabled:true,repo:normalizedRepo,status,updateAvailable:cmp>0,latest};
      cached=value;cachedAt=Date.now();return value;
    }catch(error){
      const msg=error?.name==="TimeoutError"?"请求超时":error?.message?String(error.message):"检查更新失败";
      return {checkedAt,current,enabled:true,repo:normalizedRepo,status:"error",updateAvailable:false,latest:null,error:msg};
    }
  }

  return {
    async check({force=false}={}){
      if(!enabled)return run();
      if(!force&&cached&&Date.now()-cachedAt<ttlMs)return cached;
      if(!force&&inFlight)return inFlight;
      const promise=run();
      inFlight=promise;
      try{return await promise;}finally{if(inFlight===promise)inFlight=null;}
    },
    clearCache(){cached=null;cachedAt=0;},
  };
}
