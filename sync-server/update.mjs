import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {chmod,copyFile,mkdir,readFile,readdir,rename,stat,unlink,writeFile} from "node:fs/promises";
import {dirname,join,posix,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {inflateRawSync} from "node:zlib";
import {DEFAULT_UPDATE_REPO,SERVER_VERSION,compareVersions,normalizeRepo,parseSemver,selectLatestRelease} from "./version.mjs";

const MAX_ZIP_ENTRIES=256;
const MAX_TOTAL_BYTES=32*1024*1024;
const MAX_ENTRY_BYTES=8*1024*1024;
const BACKUP_DIR=".update-backups";
const PROTECTED_TOP=new Set([".env","data","config","accounts.json","node_modules",BACKUP_DIR,".admin-registry.json",".mcp-oauth.json",".repository-key",".git"]);

// Standard CRC-32 lookup table (IEEE 802.3) for ZIP integrity verification.
const CRC_TABLE=(()=>{
  const table=new Uint32Array(256);
  for(let i=0;i<256;i++){
    let c=i;
    for(let j=0;j<8;j++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
    table[i]=c>>>0;
  }
  return table;
})();

function crc32(bytes){
  let c=0xffffffff;
  for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i])&0xff]^(c>>>8);
  return (c^0xffffffff)>>>0;
}

function isProtectedPath(rel){
  const parts=rel.split("/");
  if(!parts.length||parts.some(p=>!p||p==="."||p===".."))return true;
  if(PROTECTED_TOP.has(parts[0]))return true;
  if(parts[0].startsWith(".env."))return true;
  if(parts.includes(".admin-registry.json")||parts.includes(".mcp-oauth.json")||parts.includes(".repository-key"))return true;
  return false;
}

function sanitizeZipPath(rawName){
  if(typeof rawName!=="string"||!rawName||rawName.includes("\0")||rawName.includes("\\"))throw Error("Invalid archive entry path: "+rawName);
  if(rawName.startsWith("/")||/^[A-Za-z]:/.test(rawName))throw Error("Absolute archive path rejected: "+rawName);
  const normalized=posix.normalize(rawName);
  if(normalized==="."||normalized===".."||normalized.startsWith("../")||normalized.includes("/../"))throw Error("Path traversal rejected in archive: "+rawName);
  return normalized;
}

/** Pure Node.js ZIP extractor supporting stored (0) and deflate (8) entries. */
export function extractZip(buffer){
  const buf=Buffer.isBuffer(buffer)?buffer:Buffer.from(buffer);
  if(buf.length<22)throw Error("Archive is too small to be a valid ZIP");
  const minOffset=Math.max(0,buf.length-65557);
  let eocd=-1;
  for(let i=buf.length-22;i>=minOffset;i--){
    if(buf.readUInt32LE(i)===0x06054b50){eocd=i;break;}
  }
  if(eocd<0)throw Error("ZIP end-of-central-directory record not found");
  const totalEntries=buf.readUInt16LE(eocd+10);
  const cdSize=buf.readUInt32LE(eocd+12);
  const cdOffset=buf.readUInt32LE(eocd+16);
  if(totalEntries>MAX_ZIP_ENTRIES)throw Error("ZIP contains too many entries ("+totalEntries+")");
  if(cdOffset+cdSize>eocd)throw Error("ZIP central directory out of bounds");

  const files=new Map();
  let offset=cdOffset,totalBytes=0;
  for(let i=0;i<totalEntries;i++){
    if(offset+46>buf.length||buf.readUInt32LE(offset)!==0x02014b50)throw Error("Invalid ZIP central directory header");
    const flags=buf.readUInt16LE(offset+8);
    const method=buf.readUInt16LE(offset+10);
    const expectedCrc=buf.readUInt32LE(offset+16);
    const compressedSize=buf.readUInt32LE(offset+20);
    const uncompressedSize=buf.readUInt32LE(offset+24);
    const nameLen=buf.readUInt16LE(offset+28);
    const extraLen=buf.readUInt16LE(offset+30);
    const commentLen=buf.readUInt16LE(offset+32);
    const externalAttr=buf.readUInt32LE(offset+38);
    const localOffset=buf.readUInt32LE(offset+42);
    if(flags&1)throw Error("Encrypted ZIP entries are not supported");
    const rawName=buf.subarray(offset+46,offset+46+nameLen).toString("utf8");
    offset+=46+nameLen+extraLen+commentLen;

    // Reject POSIX symlinks (S_IFLNK = 0o120000 in upper 16 bits).
    const unixMode=(externalAttr>>>16)&0o170000;
    if(unixMode===0o120000)throw Error("Symlink entry rejected in archive: "+rawName);
    if(rawName.endsWith("/"))continue;
    const cleanName=sanitizeZipPath(rawName);
    if(uncompressedSize>MAX_ENTRY_BYTES)throw Error("Archive entry exceeds size limit: "+cleanName);
    totalBytes+=uncompressedSize;
    if(totalBytes>MAX_TOTAL_BYTES)throw Error("Archive exceeds total uncompressed size limit");

    if(localOffset+30>buf.length||buf.readUInt32LE(localOffset)!==0x04034b50)throw Error("Invalid ZIP local file header: "+cleanName);
    const localNameLen=buf.readUInt16LE(localOffset+26);
    const localExtraLen=buf.readUInt16LE(localOffset+28);
    const dataStart=localOffset+30+localNameLen+localExtraLen;
    const dataEnd=dataStart+compressedSize;
    if(dataEnd>buf.length)throw Error("Truncated ZIP entry data: "+cleanName);
    const compressed=buf.subarray(dataStart,dataEnd);
    let data;
    if(method===0)data=Buffer.from(compressed);
    else if(method===8)data=inflateRawSync(compressed,{maxOutputLength:MAX_ENTRY_BYTES});
    else throw Error("Unsupported ZIP compression method ("+method+") for "+cleanName);
    if(data.length!==uncompressedSize)throw Error("ZIP size mismatch for "+cleanName);
    if(crc32(data)!==expectedCrc)throw Error("ZIP CRC-32 mismatch for "+cleanName);
    files.set(cleanName,data);
  }
  return files;
}

export function parseChecksums(text){
  const map=new Map();
  if(typeof text!=="string")return map;
  for(const line of text.split(/\r?\n/)){
    const match=/^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if(match)map.set(match[2].trim(),match[1].toLowerCase());
  }
  return map;
}

export function verifySha256(bytes,expectedDigest){
  if(typeof expectedDigest!=="string")throw Error("Missing SHA-256 digest");
  const normalized=expectedDigest.trim().toLowerCase().replace(/^sha256:/,"");
  if(!/^[a-f0-9]{64}$/.test(normalized))throw Error("Invalid SHA-256 digest format");
  const actual=createHash("sha256").update(bytes).digest("hex");
  if(actual!==normalized)throw Error("SHA-256 mismatch (expected "+normalized+", got "+actual+")");
  return actual;
}

async function readLocalVersion(dir){
  try{
    const pkg=JSON.parse(await readFile(join(dir,"package.json"),"utf8"));
    return typeof pkg?.version==="string"&&pkg.version.trim()?pkg.version.trim():"0.0.0";
  }catch{
    return "0.0.0";
  }
}

async function fileSha256(path){
  try{return createHash("sha256").update(await readFile(path)).digest("hex");}
  catch(e){if(e?.code==="ENOENT")return null;throw e;}
}

export function extractProtocolsFromText(versionText,realtimeText){
  const parseConst=(text,name)=>{
    if(typeof text!=="string")return null;
    const match=new RegExp("export\\s+const\\s+"+name+"\\s*=\\s*(\\d+)").exec(text);
    if(!match)return null;
    const num=Number(match[1]);
    return Number.isSafeInteger(num)&&num>=1?num:null;
  };
  const serverProtocol=parseConst(versionText,"SERVER_PROTOCOL");
  const collabProtocol=parseConst(versionText,"COLLAB_PROTOCOL_VERSION")??parseConst(realtimeText,"COLLAB_PROTOCOL_VERSION");
  return {serverProtocol,collabProtocol};
}

async function readProtocolsFromDir(dir){
  const readText=async name=>{
    try{return await readFile(join(dir,name),"utf8");}
    catch(e){if(e?.code==="ENOENT")return null;throw e;}
  };
  const [versionText,realtimeText]=await Promise.all([readText("version.mjs"),readText("realtime.mjs")]);
  return extractProtocolsFromText(versionText,realtimeText);
}

/** Apply an update from a sync-server.zip Buffer, creating a rollback backup first. */
export async function applyUpdateFromZip({
  targetDir,
  zipBuffer,
  targetVersion,
  expectedSha256,
  allowUnverified=false,
  allowProtocolDowngrade=false,
  stateDir,
}){
  const dir=resolve(targetDir);
  if(expectedSha256){
    verifySha256(zipBuffer,expectedSha256);
  }else if(!allowUnverified){
    throw Error("Refusing unverified archive without SHA-256 checksum (use --allow-unverified to override)");
  }

  const allEntries=extractZip(zipBuffer);
  const updates=new Map();
  for(const [name,data] of allEntries){
    const rel=name.startsWith("sync-server/")?name.slice("sync-server/".length):name;
    if(!rel||rel.endsWith("/")||isProtectedPath(rel))continue;
    updates.set(rel,data);
  }
  if(!updates.size||!updates.has("server.mjs")||!updates.has("package.json")){
    throw Error("Archive does not contain a valid sync-server bundle");
  }

  const previousProtocols=await readProtocolsFromDir(dir);
  const targetProtocols=extractProtocolsFromText(
    updates.get("version.mjs")?.toString("utf8")??null,
    updates.get("realtime.mjs")?.toString("utf8")??null,
  );
  if(!allowProtocolDowngrade){
    if(previousProtocols.serverProtocol!==null&&targetProtocols.serverProtocol!==null&&targetProtocols.serverProtocol<previousProtocols.serverProtocol){
      throw Error(`Refusing protocol downgrade without --force (sync protocol v${previousProtocols.serverProtocol} -> v${targetProtocols.serverProtocol})`);
    }
    if(previousProtocols.collabProtocol!==null&&targetProtocols.collabProtocol!==null&&targetProtocols.collabProtocol<previousProtocols.collabProtocol){
      throw Error(`Refusing protocol downgrade without --force (collaboration protocol v${previousProtocols.collabProtocol} -> v${targetProtocols.collabProtocol})`);
    }
  }

  const previousVersion=await readLocalVersion(dir);
  const oldLockHash=await fileSha256(join(dir,"package-lock.json"));
  const newLockBytes=updates.get("package-lock.json");
  const newLockHash=newLockBytes?createHash("sha256").update(newLockBytes).digest("hex"):null;
  const dependenciesChanged=oldLockHash!==newLockHash;

  const stamp=new Date().toISOString().replace(/[:.]/g,"-");
  const backupName=previousVersion.replace(/[^0-9A-Za-z._-]/g,"_")+"-"+stamp;
  const backupRoot=join(dir,BACKUP_DIR,backupName);
  const backupFilesDir=join(backupRoot,"files");
  await mkdir(backupFilesDir,{recursive:true});

  const resolvedStateDir=resolve(stateDir||process.env.SYNC_ROOT||join(dir,"data"));
  const stateSnapshotFiles=[];
  for(const stateFile of [".admin-registry.json",".mcp-oauth.json"]){
    const src=join(resolvedStateDir,stateFile);
    const exists=await stat(src).then(s=>s.isFile()).catch(e=>{if(e?.code==="ENOENT")return false;throw e;});
    if(!exists)continue;
    const snapDir=join(backupRoot,"state-snapshot");
    await mkdir(snapDir,{recursive:true});
    const dest=join(snapDir,stateFile);
    await copyFile(src,dest);
    await chmod(dest,0o600).catch(()=>{});
    stateSnapshotFiles.push(stateFile);
  }

  const replaced=[],added=[];
  for(const rel of updates.keys()){
    const dest=join(dir,rel);
    const exists=await stat(dest).then(s=>s.isFile()).catch(e=>{if(e?.code==="ENOENT")return false;throw e;});
    if(exists){
      const backupDest=join(backupFilesDir,rel);
      await mkdir(dirname(backupDest),{recursive:true});
      await copyFile(dest,backupDest);
      replaced.push(rel);
    }else{
      added.push(rel);
    }
  }
  await writeFile(join(backupRoot,"manifest.json"),JSON.stringify({
    previousVersion,
    targetVersion:targetVersion||"unknown",
    previousProtocol:previousProtocols.serverProtocol,
    targetProtocol:targetProtocols.serverProtocol,
    previousCollabProtocol:previousProtocols.collabProtocol,
    targetCollabProtocol:targetProtocols.collabProtocol,
    stateSnapshotFiles,
    createdAt:new Date().toISOString(),
    replaced,
    added,
  },null,2));

  // Atomically replace files using temp siblings so interrupted writes never leave partials.
  const written=[];
  try{
    for(const [rel,data] of updates){
      const dest=join(dir,rel);
      await mkdir(dirname(dest),{recursive:true});
      const tmp=dest+".update-"+process.pid+"-"+written.length;
      await writeFile(tmp,data);
      await rename(tmp,dest);
      if(rel==="update.sh")await chmod(dest,0o755).catch(()=>{});
      written.push(rel);
    }
  }catch(error){
    // Best-effort immediate rollback on write error.
    await rollbackUpdate({targetDir:dir,backupName}).catch(()=>{});
    throw error;
  }

  const protocolChanges={
    serverProtocolChanged:
      previousProtocols.serverProtocol!==null&&
      targetProtocols.serverProtocol!==null&&
      previousProtocols.serverProtocol!==targetProtocols.serverProtocol,
    collabProtocolChanged:
      previousProtocols.collabProtocol!==null&&
      targetProtocols.collabProtocol!==null&&
      previousProtocols.collabProtocol!==targetProtocols.collabProtocol,
    previousProtocol:previousProtocols.serverProtocol,
    targetProtocol:targetProtocols.serverProtocol,
    previousCollabProtocol:previousProtocols.collabProtocol,
    targetCollabProtocol:targetProtocols.collabProtocol,
  };

  return {previousVersion,targetVersion:targetVersion||await readLocalVersion(dir),backupName,updatedFiles:written.length,dependenciesChanged,stateSnapshotFiles,protocolChanges};
}

/** Restore files from a previous backup snapshot under .update-backups/. */
export async function rollbackUpdate({targetDir,backupName}={}){
  const dir=resolve(targetDir);
  const root=join(dir,BACKUP_DIR);
  const entries=(await readdir(root,{withFileTypes:true}).catch(e=>{if(e?.code==="ENOENT")return [];throw e;}))
    .filter(e=>e.isDirectory())
    .map(e=>e.name)
    .sort();
  if(!entries.length)throw Error("No update backups found in "+root);
  const chosen=backupName||entries[entries.length-1];
  if(!entries.includes(chosen)||chosen.includes("/")||chosen.includes("\\")||chosen.includes(".."))throw Error("Backup not found: "+chosen);
  const backupRoot=join(root,chosen);
  const manifest=JSON.parse(await readFile(join(backupRoot,"manifest.json"),"utf8"));
  for(const rel of manifest.replaced??[]){
    if(isProtectedPath(rel))continue;
    const src=join(backupRoot,"files",rel),dest=join(dir,rel);
    await mkdir(dirname(dest),{recursive:true});
    const tmp=dest+".rollback-"+process.pid;
    await copyFile(src,tmp);
    await rename(tmp,dest);
    if(rel==="update.sh")await chmod(dest,0o755).catch(()=>{});
  }
  for(const rel of manifest.added??[]){
    if(isProtectedPath(rel))continue;
    await unlink(join(dir,rel)).catch(e=>{if(e?.code!=="ENOENT")throw e;});
  }
  return {restoredBackup:chosen,previousVersion:manifest.previousVersion,restoredCount:(manifest.replaced??[]).length,removedCount:(manifest.added??[]).length};
}

function parseArgs(argv){
  const opts={
    dir:dirname(fileURLToPath(import.meta.url)),
    repo:process.env.SYNC_UPDATE_REPO||DEFAULT_UPDATE_REPO,
    check:false,
    force:false,
    install:false,
    docker:false,
    dockerPull:false,
    allowUnverified:false,
    rollback:false,
    backupName:undefined,
    version:undefined,
    help:false,
  };
  for(let i=0;i<argv.length;i++){
    const arg=argv[i];
    if(arg==="--check")opts.check=true;
    else if(arg==="--force")opts.force=true;
    else if(arg==="--install")opts.install=true;
    else if(arg==="--docker")opts.docker=true;
    else if(arg==="--docker-pull")opts.dockerPull=true;
    else if(arg==="--allow-unverified")opts.allowUnverified=true;
    else if(arg==="--help"||arg==="-h")opts.help=true;
    else if(arg==="--rollback"){
      opts.rollback=true;
      const next=argv[i+1];
      if(next&&!next.startsWith("--")){opts.backupName=next;i++;}
    }else if(arg==="--dir"&&argv[i+1])opts.dir=argv[++i];
    else if(arg==="--repo"&&argv[i+1])opts.repo=argv[++i];
    else if(arg==="--version"&&argv[i+1])opts.version=argv[++i];
    else throw Error("Unknown argument: "+arg);
  }
  return opts;
}

function runCommand(cmd,args,cwd){
  const result=spawnSync(cmd,args,{cwd,stdio:"inherit"});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error(cmd+" "+args.join(" ")+" exited with status "+result.status);
}

function dockerComposeBin(){
  const probe=spawnSync("docker",["compose","version"],{stdio:"ignore"});
  if(probe.status===0)return ["docker",["compose"]];
  const legacy=spawnSync("docker-compose",["version"],{stdio:"ignore"});
  if(legacy.status===0)return ["docker-compose",[]];
  throw Error("Docker Compose not found");
}

function usage(){
  return [
    "Compressed Sync Server updater (v"+SERVER_VERSION+")",
    "",
    "Usage:",
    "  node update.mjs --check                  Check latest release on GitHub",
    "  node update.mjs [--version <tag>]        Download, verify SHA-256, and update code files",
    "  node update.mjs --install                Also run npm ci --omit=dev when dependencies change",
    "  node update.mjs --docker                 Rebuild & restart container after updating code",
    "  node update.mjs --docker-pull            Pull prebuilt GHCR image and restart via Compose",
    "  node update.mjs --rollback [backup-name] Restore files from .update-backups/",
    "",
    "Options:",
    "  --dir <path>            Target sync-server directory (default: script directory)",
    "  --repo <owner/repo>     GitHub repository (default: "+DEFAULT_UPDATE_REPO+")",
    "  --force                 Reinstall even if target version <= current version",
    "  --allow-unverified      Allow installing if release has no SHA-256 checksum",
  ].join("\n");
}

async function findRelease({repo,version,fetchImpl}){
  const normalized=normalizeRepo(repo);
  const headers={Accept:"application/vnd.github+json","User-Agent":"compressed-sync-server-updater/"+SERVER_VERSION};
  if(version){
    const tag=version.replace(/^v/,"");
    const res=await fetchImpl("https://api.github.com/repos/"+normalized+"/releases/tags/"+encodeURIComponent(tag),{headers,signal:AbortSignal.timeout(15000)});
    if(!res.ok)throw Error("Failed to fetch release "+tag+" (HTTP "+res.status+")");
    const release=await res.json();
    const picked=selectLatestRelease([release]);
    if(!picked)throw Error("Release "+tag+" has no valid semver tag");
    return picked;
  }
  const res=await fetchImpl("https://api.github.com/repos/"+normalized+"/releases?per_page=15",{headers,signal:AbortSignal.timeout(15000)});
  if(!res.ok)throw Error("Failed to list releases (HTTP "+res.status+")");
  const releases=await res.json();
  const picked=selectLatestRelease(releases);
  if(!picked)throw Error("No releases found for "+normalized);
  return picked;
}

export async function runUpdateCli(argv=process.argv.slice(2),{fetchImpl=globalThis.fetch,log=console.log}={}){
  const opts=parseArgs(argv);
  if(opts.help){log(usage());return 0;}
  const dir=resolve(opts.dir);

  if(opts.dockerPull){
    const [bin,base]=dockerComposeBin();
    runCommand(bin,[...base,"pull"],dir);
    runCommand(bin,[...base,"up","-d"],dir);
    log("Docker Compose image updated and restarted.");
    return 0;
  }

  if(opts.rollback){
    const result=await rollbackUpdate({targetDir:dir,backupName:opts.backupName});
    log("Rolled back to "+result.restoredBackup+" (version "+result.previousVersion+", restored "+result.restoredCount+" files, removed "+result.removedCount+" added files).");
    log("Restart the sync server to apply the rollback.");
    return 0;
  }

  const current=await readLocalVersion(dir);
  const latest=await findRelease({repo:opts.repo,version:opts.version,fetchImpl});
  const cmp=parseSemver(latest.version)&&parseSemver(current)?compareVersions(latest.version,current):0;

  if(opts.check){
    log("Current version: v"+current);
    log("Latest release:  v"+latest.version+(latest.prerelease?" (prerelease)":""));
    if(cmp>0)log("Update available: "+latest.url);
    else if(cmp===0)log("Already up to date.");
    else log("Current version is ahead of latest release.");
    return 0;
  }

  if(!opts.force&&!opts.version&&cmp<=0){
    log("Already up to date (current v"+current+", latest v"+latest.version+"). Use --force to reinstall.");
    return 0;
  }
  if(!latest.zipUrl)throw Error("Release "+latest.tag+" does not include sync-server.zip");

  log("Downloading sync-server.zip for v"+latest.version+"...");
  const zipRes=await fetchImpl(latest.zipUrl,{signal:AbortSignal.timeout(60000)});
  if(!zipRes.ok)throw Error("Failed to download sync-server.zip (HTTP "+zipRes.status+")");
  const zipBuffer=Buffer.from(await zipRes.arrayBuffer());

  let expectedSha=latest.zipDigest??null;
  if(!expectedSha&&latest.checksumsUrl){
    const sumRes=await fetchImpl(latest.checksumsUrl,{signal:AbortSignal.timeout(15000)});
    if(sumRes.ok){
      const sums=parseChecksums(await sumRes.text());
      expectedSha=sums.get("sync-server.zip")??null;
    }
  }

  const applied=await applyUpdateFromZip({
    targetDir:dir,
    zipBuffer,
    targetVersion:latest.version,
    expectedSha256:expectedSha,
    allowUnverified:opts.allowUnverified,
    allowProtocolDowngrade:opts.force,
  });
  log("Updated v"+applied.previousVersion+" -> v"+applied.targetVersion+" ("+applied.updatedFiles+" files).");
  log("Backup saved to "+join(BACKUP_DIR,applied.backupName));
  if(applied.stateSnapshotFiles?.length){
    log("State snapshot saved: "+applied.stateSnapshotFiles.join(", "));
  }
  if(applied.protocolChanges?.collabProtocolChanged){
    log(`Note: collaboration protocol changed v${applied.protocolChanges.previousCollabProtocol} -> v${applied.protocolChanges.targetCollabProtocol}. Update Obsidian plugins for real-time collaboration; v1 file sync remains compatible.`);
  }
  if(applied.protocolChanges?.serverProtocolChanged){
    log(`Warning: sync protocol changed v${applied.protocolChanges.previousProtocol} -> v${applied.protocolChanges.targetProtocol}. Update all Obsidian clients before syncing.`);
  }

  if(opts.install&&applied.dependenciesChanged){
    log("Dependencies changed; running npm ci --omit=dev --ignore-scripts...");
    runCommand("npm",["ci","--omit=dev","--ignore-scripts"],dir);
  }else if(applied.dependenciesChanged&&!opts.docker){
    log("Note: package-lock.json changed. Run: npm ci --omit=dev --ignore-scripts");
  }

  if(opts.docker){
    const [bin,base]=dockerComposeBin();
    runCommand(bin,[...base,"up","-d","--build"],dir);
    log("Docker Compose rebuilt and restarted.");
  }else{
    log("Restart the sync server (e.g. systemctl restart compressed-sync) to activate v"+applied.targetVersion+".");
  }
  return 0;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  runUpdateCli().then(code=>{process.exitCode=code;}).catch(error=>{
    console.error("Update failed:",error?.message||error);
    process.exitCode=1;
  });
}
