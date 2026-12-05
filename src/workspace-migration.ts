import {parseRecord,isList,isRecord,isString} from "./data-validation.ts";
import { getLinkpath, parseYaml, stringifyYaml, MarkdownView, type App } from "obsidian";
import { ASSET_ROOT, NOTE_ROOT, WORKSPACE_ROOT, INDEX_PATH, isMetadata, contentHash, newId, safeExtension, validPath, readIndex, type Resource } from "./workspace-model";
import { WorkspaceStore, ROOT_SCOPE } from "./workspace-store";
import { parseNote, visitNote, applySourceEdits, type SourceEdit } from "./note-ast";
import { InlinePanel } from "./inline-panel";
import { Setting, Notice } from "obsidian";
import { tr } from "./settings";
import {tagValues,sourceTags,addSourceTags} from "./workspace-tags";
import { parseShortcut, serializeShortcut } from "./link/shortcut";

const RECOVERY=".compressed-workspace-recovery";
const safeBinary=/^(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?|ico|pdf|docx|doc|xlsx|xls|pptx|ppt|rtf|epub|zip|7z|rar|mp[34]|wav|flac|m4[av]|ogg|ogv|opus|aac|mov|webm|mkv|woff2?|ttf|otf)$/i;
const encode=new TextEncoder();
type Move={oldPath:string;newPath:string;id:string;title:string;hash?:string;duplicateOf?:string;beforeHash:string};
type Write={oldPath:string;newPath:string;beforeHash:string;afterHash:string;before:string;text:string};
type JournalEntry={oldPath:string;newPath:string;beforeHash:string;afterHash:string;duplicateOf?:string;backup:string};
interface Journal {version:1;id:string;stage:"backup"|"moving"|"complete"|"restored";entries:JournalEntry[];indexBefore:string;indexAfter?:string}
export interface MigrationPlan {id:string;original:Resource[];folders:string[];moves:Move[];writes:Write[];retained:string[];unresolved:string[];duplicates:number;canvasWarnings:string[]}
const hashText=(text:string)=>contentHash(encode.encode(text).buffer);
const filePath=(path:string)=>path.includes("/")?path.slice(0,path.lastIndexOf("/")):"";
const decoded=(s:string)=>{try{return decodeURIComponent(s);}catch{return s;}};
const basename=(path:string)=>path.slice(path.lastIndexOf("/")+1);
const external=/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
function relativeLink(from:string,to:string){
  const a=filePath(from).split("/").filter(Boolean),b=to.split("/");
  while(a.length&&b.length&&a[0]===b[0]){a.shift();b.shift();}
  return [...a.map(()=>".."),...b.map(encodeURIComponent)].join("/");
}
export interface LinkTarget {path:string;title:string;extension:string}
type Resolver=(target:string)=>LinkTarget|undefined;
type CanvasNode={type:string;file?:string;text?:string;background?:string;[key:string]:unknown};
type CanvasDocument={nodes:CanvasNode[];edges?:unknown[];[key:string]:unknown};
function readMigrationCanvas(source:string):CanvasDocument{
  const value=parseRecord(source);
  if(!isList(value.nodes)||value.edges!==undefined&&!isList(value.edges))throw Error("Invalid canvas structure");
  for(const node of value.nodes){
    if(!isRecord(node)||!isString(node.type)||!["text","file","link","group"].includes(node.type))throw Error("Unsupported canvas node");
    if(node.file!==undefined&&!isString(node.file)||node.text!==undefined&&!isString(node.text)||node.type==="file"&&typeof node.file!=="string"||node.type==="text"&&typeof node.text!=="string"||node.background!==undefined&&typeof node.background!=="string")throw Error("Invalid canvas node");
  }
  return {...value,nodes:value.nodes as CanvasNode[],edges:value.edges};
}
function rewriteMigrationCanvas(source:string,oldPath:string,newPath:string,resolve:Resolver,relocations:Map<string,string>,unresolved:Set<string>){
  const canvas=readMigrationCanvas(source);let changed=false;
  for(const node of canvas.nodes){
    // Canvas file nodes and group background images are vault-relative paths.
    for(const field of ["file","background"] as const){
      const raw=node[field];if(typeof raw!=="string"||!raw||external.test(raw))continue;
      const dest=relocations.get(raw)||relocations.get(decoded(raw))||(resolve(decoded(raw))?relocations.get(resolve(decoded(raw))!.path):undefined);
      if(dest&&dest!==raw){node[field]=dest;changed=true;}
    }
    if(node.type==="text"&&typeof node.text==="string"){
      const text=rewriteMigrationMarkdown(node.text,oldPath,newPath,resolve,relocations,unresolved);
      if(text!==node.text){node.text=text;changed=true;}
    }
  }
  return changed?JSON.stringify(canvas,null,2)+"\n":source;
}

/** Rewrite only parsed Markdown links, not code spans/fences or arbitrary
 * prose. Resolve every link against the pre-migration vault. */
export function rewriteMigrationMarkdown(source:string,oldPath:string,newPath:string,resolve:Resolver,relocations:Map<string,string>,unresolved:Set<string>,note?:{id:string;title:string}):string{
  const tree=parseNote(source),edits:SourceEdit[]=[];
  const resolvePath=(raw:string)=>{
    if(!raw||raw.startsWith("#")||external.test(raw))return undefined;
    const clean=decoded(raw),part=getLinkpath(clean),found=resolve(part);
    if(!found){if(newPath!==oldPath)unresolved.add(oldPath+": "+raw);return undefined;}
    const mapped=relocations.get(found.path)||found.path;
    if(mapped===found.path&&newPath===oldPath)return undefined;
    return {found,mapped,fragment:clean.slice(part.length)};
  };
  const wiki=(raw:string)=>{
    const embedded=raw.startsWith("!"),prefix=embedded?"![[":"[[",interior=raw.slice(prefix.length,-2);
    const split=interior.indexOf("|"),target=split<0?interior:interior.slice(0,split),alias=split<0?"":interior.slice(split);
    const dest=resolvePath(target);if(!dest)return raw;
    const mapped=dest.found.extension==="md"?dest.mapped.replace(/\.md$/i,""):dest.mapped;
    if(/[|[\]#^\r\n]/.test(mapped))throw Error("Cannot safely migrate link to "+dest.mapped);
    const label=!embedded&&!alias&&dest.mapped!==dest.found.path?"|"+dest.found.title.replace(/[|[\]\r\n]/g,"_"):"";
    return prefix+mapped+dest.fragment+alias+label+"]]";
  };
  const markdownUrl=(raw:string)=>{
    const dest=resolvePath(raw);return dest?relativeLink(newPath,dest.mapped)+dest.fragment.replace(/ /g,"%20"):undefined;
  };
  let foundYaml=false;
  visitNote(tree,node=>{
    const from=node.position?.start.offset,to=node.position?.end.offset;
    if(from===undefined||to===undefined)return;
    if(node.type==="obsidianWikiLink"){
      const raw=source.slice(from,to),value=wiki(raw);if(value!==raw)edits.push({from,to,text:value});return false;
    }
    if(node.type==="link"||node.type==="image"){
      const url=markdownUrl(node.url);
      if(url){
        const raw=source.slice(from,to),split=raw.lastIndexOf("](");
        if(split<0)throw Error("Cannot safely rewrite Markdown link: "+oldPath);
        const title=node.title?" "+JSON.stringify(node.title):"";
        edits.push({from,to,text:raw.slice(0,split+2)+"<"+url+">"+title+")"});
      }
      return false;
    }
    if(node.type==="definition"){
      const url=markdownUrl(node.url);
      if(url){const raw=source.slice(from,to),split=raw.indexOf("]:");if(split<0)throw Error("Unsupported reference definition");edits.push({from,to,text:raw.slice(0,split+2)+" <"+url+">"+(node.title?" "+JSON.stringify(node.title):"")});}
    }
    if(node.type==="yaml"){
      foundYaml=true;
      const fm:unknown=parseYaml(node.value);
      if(fm!==null&&fm!==undefined&&(typeof fm!=="object"||Array.isArray(fm)))throw Error("Invalid properties in "+oldPath);
      let changed=false;
      const transform=(v:unknown):unknown=>{
        if(typeof v==="string"){const next=v.replace(/!?\[\[[^\]\r\n]+\]\]/g,wiki);if(next!==v)changed=true;return next;}
        if(Array.isArray(v))return v.map(transform);
        if(v&&typeof v==="object"&&!(v instanceof Date))return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,transform(x)]));
        return v;
      };
      const properties=(transform(fm||{})||{}) as Record<string,unknown>;
      if(note){
        const aliases=isList(properties.aliases)?properties.aliases:typeof properties.aliases==="string"?[properties.aliases]:[];
        const tags=tagValues(properties.tags,properties.tag).map(tag=>tag.slice(1));
        const rawTags=isList(properties.tags)?properties.tags:properties.tags==null?[]:[properties.tags];
        if(tags.length)properties.tags=[...new Set([...rawTags.filter(v=>typeof v!=="string"||!tagValues(v).length),...tags])];
        properties["compressed-id"]=note.id;properties.title=note.title;
        properties.aliases=[...new Set([...aliases,note.title,basename(oldPath).replace(/\.md$/i,"")])];changed=true;
      }
      if(changed)edits.push({from,to,text:"---\n"+stringifyYaml(properties).trimEnd()+"\n---"});
      return false;
    }
  });
  let result=applySourceEdits(source,edits);
  if(note&&!foundYaml)result="---\n"+stringifyYaml({"compressed-id":note.id,title:note.title,aliases:[...new Set([note.title,basename(oldPath).replace(/\.md$/i,"")])]}).trimEnd()+"\n---\n\n"+result;
  // A path migration must never discard a tag. Compare the parsed source
  // before/after and append only tags that were otherwise lost.
  if(note&&/#|(?:^|\n)\s*tags?:/m.test(source)){
    const current=new Set(sourceTags(result).map(t=>t.toLocaleLowerCase()));
    const missing=sourceTags(source).filter(t=>!current.has(t.toLocaleLowerCase()));
    if(missing.length)result=addSourceTags(result,missing);
  }
  return result;
}
async function saveEditors(app:App){
  for(const leaf of app.workspace.getLeavesOfType("markdown"))await (leaf.view as MarkdownView).save();
}
export async function prepareMigration(store:WorkspaceStore,physical:boolean,progress:(message:string)=>void=()=>{}):Promise<MigrationPlan>{
  await store.ready;await store.flush();if(store.storageBlocked)throw Error("Workspace metadata unavailable");
  await saveEditors(store.app);
  const app=store.app,files=app.vault.getFiles().filter(f=>!isMetadata(f.path));
  const original=files.filter(f=>!f.path.startsWith(WORKSPACE_ROOT+"/")).map(f=>store.resourceFor(f));
  const folders=[...new Set([...store.physicalFolders().filter(p=>!p.startsWith(".")),...original.flatMap(r=>{const parts=filePath(r.path).split("/").filter(Boolean);return parts.map((_,i)=>parts.slice(0,i+1).join("/"));})])].sort((a,b)=>a.split("/").length-b.split("/").length||a.localeCompare(b));
  const plan:MigrationPlan={id:newId(),original,folders,moves:[],writes:[],retained:[],unresolved:[],duplicates:0,canvasWarnings:[]};
  if(!physical)return plan;
  const relocations=new Map<string,string>(),reserved=new Set(files.map(f=>f.path)),byHash=new Map<string,string>();
  // Third-party structured/text formats can contain paths with unknown
  // semantics. Keep those referenced files in place rather than guessing.
  const protectedPaths=new Set<string>();
  const textFormats=/^(base|html?|svg|json|yaml|yml|xml|css|js|ts|txt|csv)$/i;
  for(const file of files.filter(f=>textFormats.test(f.extension)&&f.stat.size<=2*1024*1024)){
    const text=await app.vault.read(file);
    for(const r of original){if(r.path!==file.path&&(text.includes(r.path)||text.includes(basename(r.path))))protectedPaths.add(r.path);}
  }
  for(const file of files.filter(f=>f.extension==="link")){
    try{
      const doc=parseShortcut(await app.vault.read(file));
      if(doc.target.kind==="view"){
        const state=JSON.stringify(doc.target.state);
        for(const r of original)if(state.includes(r.path)||state.includes(basename(r.path)))protectedPaths.add(r.path);
      }
    }catch{/* An invalid shortcut is retained without guessing its contents. */}
  }
  for(const file of files.filter(f=>f.extension==="md"&&f.stat.size<=2*1024*1024)){
    const source=await app.vault.read(file);
    for(const match of source.matchAll(/<(?:img|a|video|audio|source|iframe)\b[^>]*(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi)){
      if(match[1]&&!external.test(match[1])&&!match[1].startsWith("#")){
        protectedPaths.add(file.path);const dest=app.metadataCache.getFirstLinkpathDest(decoded(match[1]),file.path);if(dest)protectedPaths.add(dest.path);
      }
    }
  }
  const canvasSources=new Map<string,string>(),retainedCanvases=new Set<string>();
  const retainCanvas=(path:string,source:string|undefined,error:unknown)=>{
    if(retainedCanvases.has(path))return;
    retainedCanvases.add(path);protectedPaths.add(path);
    plan.canvasWarnings.push(path+": "+(error instanceof Error?error.message:String(error)));
    // Unknown or damaged Canvas data is never rewritten. Conservatively
    // retain files it may refer to, including extensionless wiki-link names.
    // An unreadable Canvas cannot be inspected at all: preserve all paths.
    if(source===undefined){for(const r of original)protectedPaths.add(r.path);return;}
    let decodedSource=source;
    try{decodedSource=JSON.stringify(JSON.parse(source));}catch{/* An unreadable optional recovery entry is skipped. */}
    const haystack=(source+"\n"+decodedSource+"\n"+decoded(source)).toLocaleLowerCase();
    for(const r of original){
      const path=r.path.toLocaleLowerCase(),name=basename(path),stem=name.replace(/\.md$/i,"");
      if(haystack.includes(path)||haystack.includes(name)||stem!==name&&haystack.includes(stem)||haystack.includes(JSON.stringify(path).slice(1,-1)))protectedPaths.add(r.path);
    }
  };
  for(const file of files.filter(f=>f.extension==="canvas")){
    let source:string|undefined;
    try{
      source=await app.vault.read(file);readMigrationCanvas(source);
      if(await hashText(source)!==await contentHash(await app.vault.readBinary(file)))throw Error("Unsupported text encoding");
      canvasSources.set(file.path,source);
    }catch(error){retainCanvas(file.path,source,error);}
  }
  // Rebuild the plan if a valid-looking Canvas cannot be rewritten safely.
  // Each retry protects at least one new Canvas and all its known references.
  // No files have been modified at this stage.
  while(true){
  plan.moves=[];plan.writes=[];plan.retained=[];plan.duplicates=0;
  relocations.clear();reserved.clear();for(const f of files)reserved.add(f.path);byHash.clear();
  // Reuse managed binary files only after checking their actual contents.
  for(const file of files.filter(f=>f.path.startsWith(ASSET_ROOT+"/")&&safeBinary.test(f.extension))){
    const hash=await contentHash(await app.vault.readBinary(file));byHash.set(hash+":"+file.extension.toLowerCase(),file.path);
  }
  for(const [i,r] of original.entries()){
    progress(tr("Scanning ","正在扫描 ")+(i+1)+"/"+original.length);
    const file=app.vault.getFileByPath(r.path);if(!file)throw Error("File changed: "+r.path);
    if(protectedPaths.has(file.path)||(!["md","canvas"].includes(file.extension)&&!safeBinary.test(file.extension))){plan.retained.push(file.path);continue;}
    const hash=await contentHash(await app.vault.readBinary(file));
    let newPath:string,duplicateOf:string|undefined;
    if(file.extension==="md"||file.extension==="canvas")newPath=NOTE_ROOT+"/"+newId()+"."+file.extension;
    else{
      const existing=byHash.get(hash+":"+file.extension.toLowerCase());
      if(existing){newPath=existing;duplicateOf=existing;plan.duplicates++;}
      else{const dir=ASSET_ROOT+"/"+hash.slice(0,2);newPath=dir+"/"+hash+(safeExtension(file.name)?"."+safeExtension(file.name):"");if(reserved.has(newPath))newPath=dir+"/"+hash+"-"+newId()+"."+file.extension;byHash.set(hash+":"+file.extension.toLowerCase(),newPath);}
    }
    reserved.add(newPath);relocations.set(file.path,newPath);
    plan.moves.push({oldPath:file.path,newPath,id:r.id,title:r.title||file.basename,hash:file.extension==="md"||file.extension==="canvas"?undefined:hash,duplicateOf,beforeHash:hash});
  }
  const moved=new Map(plan.moves.map(m=>[m.oldPath,m])),unresolved=new Set<string>();
  let retry=false;
  // References in all notes, including existing managed notes, must be
  // rewritten before retiring duplicates. Canvas file nodes are also covered.
  for(const [i,file] of files.filter(f=>f.extension==="md"||f.extension==="canvas"||f.extension==="link").entries()){
    progress(tr("Checking links ","正在检查链接 ")+(i+1));
    if(retainedCanvases.has(file.path))continue;
    const before=file.extension==="canvas"?canvasSources.get(file.path)!:await app.vault.read(file),target=relocations.get(file.path)||file.path;
    const resolve:Resolver=raw=>{
      const dest=app.metadataCache.getFirstLinkpathDest(raw,file.path)||app.vault.getFileByPath(raw);
      return dest?{path:dest.path,title:store.titleFor(dest),extension:dest.extension}:undefined;
    };
    let after=before;const move=moved.get(file.path);
    if(file.extension==="md")after=rewriteMigrationMarkdown(before,file.path,target,resolve,relocations,unresolved,move?{id:move.id,title:move.title}:undefined);
    else if(file.extension==="link"){
      try{
        const doc=parseShortcut(before),cover=doc.cover?(relocations.get(doc.cover)||doc.cover):undefined;
        const target=doc.target.kind==="file"?{...doc.target,path:relocations.get(doc.target.path)||doc.target.path}:doc.target;
        if(cover!==doc.cover||target.kind==="file"&&doc.target.kind==="file"&&target.path!==doc.target.path)after=serializeShortcut(target,cover);
      }catch{/* Retain invalid legacy files unchanged for the repair action. */}
    }else{
      try{after=rewriteMigrationCanvas(before,file.path,target,resolve,relocations,unresolved);}
      catch(error){retainCanvas(file.path,before,error);retry=true;break;}
    }
    if(after!==before){const beforeHash=await hashText(before);if(move&&beforeHash!==move.beforeHash)throw Error("Unsupported text encoding: "+file.path);plan.writes.push({oldPath:file.path,newPath:target,beforeHash,afterHash:await hashText(after),before,text:after});}
  }
  if(retry)continue;
  plan.unresolved=[...unresolved];return plan;
  }
}
async function adapterFolder(app:App,path:string){
  let current="";for(const part of path.split("/")){current=current?current+"/"+part:part;if(!await app.vault.adapter.exists(current))await app.vault.adapter.mkdir(current);}
}
const journalPath=(id:string)=>RECOVERY+"/"+id+"/journal.json";
async function writeJournal(app:App,journal:Journal){await app.vault.adapter.write(journalPath(journal.id),JSON.stringify(journal,null,2)+"\n");}
async function indexRaw(store:WorkspaceStore){await store.flush();const file=store.app.vault.getFileByPath(INDEX_PATH);return file?await store.app.vault.read(file):'{"version":1,"resources":[],"collections":[],"scopes":[]}';}
function verifyHash(expected:string,actual:string,path:string){if(expected!==actual)throw Error("File changed since migration preview: "+path);}
async function makeOrganizations(store:WorkspaceStore,plan:MigrationPlan,ids:Map<string,string>){
  const existing=new Map(store.listCollections(true).filter(c=>c.originalFolder!==undefined).map(c=>[c.originalFolder!,c]));
  const ensure=(path:string,parent?:string)=>{
    let item=existing.get(path);if(item)return item;
    item=store.createCollection(path?basename(path):tr("Imported vault","迁移的原始仓库"),"folder",parent);
    item=store.updateCollection(item.id,{originalFolder:path,view:{...item.view,descendants:true}});existing.set(path,item);return item;
  };
  const root=ensure("");
  for(const path of plan.folders){const parent=ensure(filePath(path),root.id);ensure(path,parent.id);}
  const members=new Map<string,string[]>();
  for(const r of plan.original){const folder=ensure(filePath(r.path),root.id),id=ids.get(r.id)||r.id;const list=members.get(folder.id)||[];list.push(id);members.set(folder.id,list);}
  for(const [id,list] of members)store.addMembers(id,list);
  const nav=store.view(ROOT_SCOPE);if(!nav.navSections.includes("tags"))store.setView(ROOT_SCOPE,{navSections:[...nav.navSections,"tags"]});
  await store.flush();return root.id;
}
export async function executeMigration(store:WorkspaceStore,plan:MigrationPlan,progress:(message:string)=>void=()=>{}):Promise<string>{
  await saveEditors(store.app);
  if(!plan.moves.length)return makeOrganizations(store,plan,new Map());
  const app=store.app,adapter=app.vault.adapter;
  if(await adapter.exists(journalPath(plan.id)))throw Error("Migration already started");
  const beforeIndex=await indexRaw(store);
  const paths=new Map<string,JournalEntry>();
  for(const move of plan.moves)paths.set(move.oldPath,{oldPath:move.oldPath,newPath:move.newPath,beforeHash:move.beforeHash,afterHash:move.beforeHash,duplicateOf:move.duplicateOf,backup:""});
  for(const change of plan.writes){const previous=paths.get(change.oldPath);if(previous)previous.afterHash=change.afterHash;else paths.set(change.oldPath,{oldPath:change.oldPath,newPath:change.newPath,beforeHash:change.beforeHash,afterHash:change.afterHash,backup:""});}
  const journal:Journal={version:1,id:plan.id,stage:"backup",entries:[...paths.values()],indexBefore:beforeIndex};
  await adapterFolder(app,RECOVERY+"/"+plan.id+"/files");
  // Complete and verify every backup before any actual path changes.
  for(const [i,entry] of journal.entries.entries()){
    progress(tr("Backing up ","正在备份 ")+(i+1)+"/"+journal.entries.length);
    const file=app.vault.getFileByPath(entry.oldPath);if(!file)throw Error("Missing source "+entry.oldPath);
    const bytes=await app.vault.readBinary(file);verifyHash(entry.beforeHash,await contentHash(bytes),entry.oldPath);
    entry.backup=RECOVERY+"/"+plan.id+"/files/"+i+".bin";await adapter.writeBinary(entry.backup,bytes);
    verifyHash(entry.beforeHash,await contentHash(await adapter.readBinary(entry.backup)),entry.backup);
  }
  journal.stage="moving";await writeJournal(app,journal);
  // Preflight destination occupancy after backup, and re-check every source
  // before mutation. No file is overwritten or deleted if it changed.
  for(const move of plan.moves)if(!move.duplicateOf&&app.vault.getAbstractFileByPath(move.newPath))throw Error("Destination already exists: "+move.newPath);
  for(const [i,move] of plan.moves.entries()){
    if(move.duplicateOf)continue;
    progress(tr("Relocating ","正在迁移 ")+(i+1)+"/"+plan.moves.length);
    const file=app.vault.getFileByPath(move.oldPath);if(!file)throw Error("Missing source "+move.oldPath);
    verifyHash(move.beforeHash,await contentHash(await app.vault.readBinary(file)),file.path);
    await store.ensureFolder(filePath(move.newPath));
    await app.vault.rename(file,move.newPath);
    await store.adoptMigrated(file,move.id,move.title,move.hash);
  }
  for(const [i,change] of plan.writes.entries()){
    progress(tr("Updating references ","正在更新引用 ")+(i+1)+"/"+plan.writes.length);
    const file=app.vault.getFileByPath(change.newPath);if(!file)throw Error("Missing relocated file: "+change.newPath);
    // Vault.process serializes with the host and refuses concurrent edits.
    await app.vault.process(file,text=>{if(text!==change.before)throw Error("File changed: "+file.path);return change.text;});
    verifyHash(change.afterHash,await hashText(await app.vault.read(file)),file.path);
  }
  const ids=new Map<string,string>();
  for(const move of plan.moves.filter(m=>!!m.duplicateOf)){
    const duplicate=app.vault.getFileByPath(move.oldPath),canonical=app.vault.getFileByPath(move.newPath);
    if(!duplicate||!canonical)throw Error("Duplicate or canonical file missing");
    verifyHash(move.beforeHash,await contentHash(await app.vault.readBinary(duplicate)),duplicate.path);
    verifyHash(move.beforeHash,await contentHash(await app.vault.readBinary(canonical)),canonical.path);
    const id=store.resourceFor(canonical).id;ids.set(move.id,id);
    await store.mergeMigratedResource(move.id,id);
    // The original is retained in the verified recovery backup; honor the
    // host deletion preference only after that backup has been verified.
    await app.fileManager.trashFile(duplicate);
  }
  const root=await makeOrganizations(store,plan,ids);
  await store.flush();
  store.refreshMigratedMetadata();
  journal.indexAfter=await indexRaw(store);journal.stage="complete";await writeJournal(app,journal);
  return root;
}
export async function recoveryJournals(store:WorkspaceStore):Promise<Journal[]>{
  const adapter=store.app.vault.adapter;if(!await adapter.exists(RECOVERY))return [];
  const dirs=(await adapter.list(RECOVERY)).folders;const result:Journal[]=[];
  for(const dir of dirs){try{const raw=JSON.parse(await adapter.read(dir+"/journal.json")) as Journal;if(raw.version===1&&raw.stage!=="restored"&&/^[0-9a-f-]{36}$/.test(raw.id)&&Array.isArray(raw.entries)&&raw.entries.every(e=>validPath(e.oldPath)&&validPath(e.newPath)&&validPath(e.backup)&&e.backup.startsWith(RECOVERY+"/"+raw.id+"/files/")&&/^\d+\.bin$/.test(e.backup.slice((RECOVERY+"/"+raw.id+"/files/").length))&&!e.oldPath.startsWith(".")&&!e.newPath.startsWith(".")&&!isMetadata(e.oldPath)&&!isMetadata(e.newPath)&&/^[0-9a-f]{64}$/.test(e.beforeHash)&&/^[0-9a-f]{64}$/.test(e.afterHash)))result.push(raw);}catch{/* An unreadable optional recovery entry is skipped. */}}
  return result.reverse();
}
export async function rollbackMigration(store:WorkspaceStore,journal:Journal,progress:(message:string)=>void=()=>{}){
  await saveEditors(store.app);
  const app=store.app;
  const structural=(raw:string)=>JSON.stringify(JSON.parse(raw),(key:string,value:unknown)=>["scroll","recentIds","selected","session","sessionStates","updated","navClosed","navSections"].includes(key)?undefined:value);
  if(journal.stage==="complete"&&journal.indexAfter&&structural(await indexRaw(store))!==structural(journal.indexAfter))throw Error(tr("Workspace metadata changed after migration. Automatic rollback would overwrite newer changes. Use the recovery copy instead.","迁移后工作台元数据已变化，自动回滚可能覆盖新修改，请使用恢复备份。"));
  // Check all paths before restoring a single byte.
  for(const e of journal.entries){
    const old=app.vault.getFileByPath(e.oldPath),next=e.duplicateOf?null:app.vault.getFileByPath(e.newPath);
    if(old&&next&&old!==next)throw Error("Both paths exist: "+e.oldPath);
    const current=old||next;
    if(current){const hash=await contentHash(await app.vault.readBinary(current));if(hash!==e.beforeHash&&hash!==e.afterHash)throw Error("Newer edit at "+current.path);}
    verifyHash(e.beforeHash,await contentHash(await app.vault.adapter.readBinary(e.backup)),e.backup);
  }
  for(const [i,e] of journal.entries.entries()){
    progress(tr("Restoring ","正在恢复 ")+(i+1)+"/"+journal.entries.length);
    let file=app.vault.getFileByPath(e.oldPath);
    if(!file&&!e.duplicateOf){const next=app.vault.getFileByPath(e.newPath);if(next){if(filePath(e.oldPath))await store.ensureFolder(filePath(e.oldPath));await app.vault.rename(next,e.oldPath);file=next;}}
    const bytes=await app.vault.adapter.readBinary(e.backup);
    if(file)await app.vault.modifyBinary(file,bytes);
    else{const dir=filePath(e.oldPath);if(dir)await store.ensureFolder(dir);await app.vault.createBinary(e.oldPath,bytes);}
  }
  await store.restoreMigrationIndex(journal.indexBefore);
  journal.stage="restored";await writeJournal(app,journal);
}

type TagRecoveryEntry={path:string;title:string;before:string;after:string;missing:string[]};
type TagRecoveryPlan={entries:TagRecoveryEntry[];skipped:string[]};
async function previewTagRecovery(store:WorkspaceStore,journal:Journal):Promise<TagRecoveryPlan>{
  await saveEditors(store.app);
  const result:TagRecoveryPlan={entries:[],skipped:[]};
  if(journal.stage!=="complete"||!journal.indexAfter)return result;
  const index=new Map(readIndex(journal.indexAfter).resources.map(r=>[r.path,r]));
  const app=store.app,decoder=new TextDecoder("utf-8",{fatal:true});
  for(const entry of journal.entries){
    if(!entry.oldPath.endsWith(".md")||!entry.newPath.endsWith(".md")||entry.duplicateOf)continue;
    try{
      const file=app.vault.getFileByPath(entry.newPath),expected=index.get(entry.newPath);
      if(!file||!expected||store.resourceFor(file).id!==expected.id)throw Error("Original resource is no longer at the migrated path");
      const bytes=await app.vault.adapter.readBinary(entry.backup);
      verifyHash(entry.beforeHash,await contentHash(bytes),entry.backup);
      const old=sourceTags(decoder.decode(bytes)),before=await app.vault.read(file);
      const current=new Set(sourceTags(before).map(t=>t.toLocaleLowerCase()));
      const missing=old.filter(t=>!current.has(t.toLocaleLowerCase()));
      if(missing.length){const after=addSourceTags(before,missing);if(after!==before)result.entries.push({path:file.path,title:store.titleFor(file),before,after,missing});}
    }catch(error){result.skipped.push(entry.oldPath+": "+(error instanceof Error?error.message:String(error)));}
  }
  return result;
}
async function restoreMissingTags(store:WorkspaceStore,plan:TagRecoveryPlan){
  const app=store.app;await saveEditors(app);
  // Refuse an outdated preview rather than overwrite a later edit.
  for(const item of plan.entries){const file=app.vault.getFileByPath(item.path);if(!file||await app.vault.read(file)!==item.before)throw Error("File changed: "+item.path);}
  for(const item of plan.entries){const file=app.vault.getFileByPath(item.path);if(!file)throw Error("Missing file: "+item.path);await app.vault.process(file,source=>{if(source!==item.before)throw Error("File changed: "+item.path);return item.after;});}
  store.refreshMigratedMetadata();
  const root=store.view(ROOT_SCOPE);if(!root.navSections.includes("tags"))store.setView(ROOT_SCOPE,{navSections:[...root.navSections,"tags"]});
  await store.flush();
}

export class MigrationPanel extends InlinePanel {
  private plan?:MigrationPlan;private busy=false;private status?:HTMLElement;
  constructor(private store:WorkspaceStore,private done:(id:string)=>void){super(store.app);}
  onOpen(){this.setTitle(tr("Migrate existing vault","迁移现有仓库"));this.options();}
  private options(){
    this.contentEl.empty();this.contentEl.createEl("p",{text:tr("Import the current folder structure into virtual organizations. Optional physical migration gives Markdown/Canvas stable paths and deduplicates supported binary attachments. Other file types keep their paths; no migration runs automatically.","将当前目录结构导入虚拟组织。可选择物理迁移，为 Markdown/Canvas 分配稳定路径，并对支持的二进制附件去重。其他文件保留原路径；不会自动执行迁移。")});
    let physical=true;
    new Setting(this.contentEl).setName(tr("Move physical files","迁移实际文件")).setDesc(tr("Creates a verified local recovery backup before modifying paths or links. Pause synchronization and close other editors first.","修改路径和引用前创建经校验的本地恢复备份。请先暂停同步并关闭其他编辑器。")).addToggle(t=>t.setValue(physical).onChange(v=>physical=v));
    new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Scan and preview","扫描并预览")).setCta().onClick(()=>void this.scan(physical)));
    void recoveryJournals(this.store).then(items=>{if(!items.length||!this.modalEl.isConnected)return;const section=this.contentEl.createDiv({cls:"cw-recovery"});section.createEl("h4",{text:tr("Recovery backups","迁移恢复备份")});for(const item of items){
      const row=new Setting(section).setName(item.id.slice(0,8)+" · "+item.stage);
      row.addButton(b=>b.setButtonText(tr("Restore","回滚")).onClick(()=>{this.contentEl.empty();this.contentEl.createEl("p",{text:tr("Restore original paths and content from this recovery copy. Newer edits cause rollback to stop.","从恢复备份恢复原路径与内容，检测到新修改时停止。")});new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Confirm rollback","确认回滚")).setClass("mod-warning").onClick(()=>void this.restore(item)));}));
      if(item.stage==="complete"&&item.indexAfter)row.addButton(b=>b.setButtonText(tr("Recover tags","恢复标签")).onClick(()=>void this.scanTags(item)));
    }});
  }
  private async scanTags(journal:Journal){
    if(this.busy)return;this.busy=true;this.contentEl.empty();this.contentEl.createEl("p",{text:tr("Checking original note tags…","正在检查原始笔记标签…")});
    try{
      const plan=await previewTagRecovery(this.store,journal);if(!this.modalEl.isConnected)return;
      this.contentEl.empty();
      this.contentEl.createEl("p",{text:plan.entries.length+" "+tr("notes have tags present in the verified migration backup but missing now.","篇笔记存在于经校验的迁移备份中、但当前已缺失的标签。")});
      this.contentEl.createEl("p",{cls:"setting-item-description",text:tr("Only add these tags to current note properties. Paths and note bodies will remain unchanged. Review intentionally removed tags before confirming.","仅将这些标签补入当前笔记属性，不回滚路径或正文。请检查是否包含主动删除的标签。")});
      const list=this.contentEl.createEl("ul");
      for(const item of plan.entries)list.createEl("li",{text:item.title+"："+item.missing.join(" ")});
      if(plan.skipped.length){const detail=this.contentEl.createEl("details",{cls:"cw-warning"});detail.createEl("summary",{text:tr("Skipped notes: ","无法安全核对的笔记：")+plan.skipped.length});const ul=detail.createEl("ul");for(const text of plan.skipped)ul.createEl("li",{text});}
      new Setting(this.contentEl).addButton(b=>b.setButtonText(tr("Restore missing tags","补回缺失标签")).setCta().setDisabled(!plan.entries.length).onClick(async()=>{
        if(this.busy)return;this.busy=true;b.setDisabled(true);
        try{await restoreMissingTags(this.store,plan);new Notice(tr("Missing tags restored","缺失标签已恢复"));this.close();}
        catch(error){new Notice((error as Error).message);this.options();}finally{this.busy=false;}
      })).addButton(b=>b.setButtonText(tr("Back","返回")).onClick(()=>this.options()));
    }catch(error){new Notice((error as Error).message);this.options();}finally{this.busy=false;}
  }
  private async scan(physical:boolean){
    if(this.busy)return;this.busy=true;this.contentEl.empty();this.status=this.contentEl.createEl("p");
    try{this.plan=await prepareMigration(this.store,physical,m=>{if(this.status)this.status.textContent=m;});if(this.modalEl.isConnected)this.preview();}
    catch(error){new Notice((error as Error).message);this.options();}finally{this.busy=false;}
  }
  private preview(){
    const plan=this.plan!;this.contentEl.empty();
    this.contentEl.createEl("p",{text:tr("Resources: ","资源：")+plan.original.length+" · "+tr("Folders: ","目录：")+plan.folders.length});
    this.contentEl.createEl("p",{text:tr("Moves: ","迁移：")+plan.moves.length+" · "+tr("Duplicates: ","重复附件：")+plan.duplicates+" · "+tr("Link updates: ","引用更新：")+plan.writes.length});
    if(plan.retained.length)this.contentEl.createEl("p",{cls:"cw-warning",text:tr("Keep original paths for unsupported/link-bearing files: ","以下未支持或可能包含路径的文件保留原路径：")+plan.retained.slice(0,8).join(", ")+(plan.retained.length>8?" …":"")});
    if(plan.canvasWarnings.length){
      const details=this.contentEl.createEl("details",{cls:"cw-warning"});
      details.createEl("summary",{text:tr("Canvas files retained without modification: ","以下 Canvas 文件保留原路径与内容：")+plan.canvasWarnings.length});
      const items=details.createEl("ul");for(const warning of plan.canvasWarnings)items.createEl("li",{text:warning});
    }
    if(plan.unresolved.length)this.contentEl.createEl("p",{cls:"cw-warning",text:tr("Existing unresolved references will remain unresolved: ","现有未解析引用会保留：")+plan.unresolved.slice(0,5).join(", ")});
    if(plan.moves.length){this.contentEl.createEl("p",{cls:"setting-item-description",text:tr("Markdown and Canvas references are rewritten. Third-party plugin settings, raw HTML and external paths are not guaranteed. A recovery copy is stored in the hidden local folder ","会改写 Markdown 和 Canvas 引用。第三方插件配置、原始 HTML 和外部路径不保证更新。恢复备份存储在本地隐藏目录 ")+RECOVERY+"/"+plan.id});}
    let confirmed=!plan.moves.length;
    if(plan.moves.length)new Setting(this.contentEl).setName(tr("I paused sync and reviewed the risks","已暂停同步并确认迁移风险")).addToggle(t=>t.onChange(v=>{confirmed=v;button?.setDisabled(!v);}));
    let button:import("obsidian").ButtonComponent|undefined;
    new Setting(this.contentEl).addButton(b=>{button=b;b.setButtonText(tr("Start migration","开始迁移")).setCta().setDisabled(!confirmed).onClick(()=>{if(confirmed)void this.apply();});}).addButton(b=>b.setButtonText(tr("Back","返回")).onClick(()=>this.options()));
  }
  private async apply(){
    if(this.busy||!this.plan)return;this.busy=true;this.contentEl.empty();this.status=this.contentEl.createEl("p");
    try{const id=await executeMigration(this.store,this.plan,m=>{if(this.status)this.status.textContent=m;});new Notice(tr("Migration completed","迁移完成"));this.close();this.done(id);}
    catch(error){new Notice(tr("Migration stopped. Recovery backup retained: ","迁移已停止，恢复备份已保留：")+(error as Error).message,10000);this.options();}
    finally{this.busy=false;}
  }
  private async restore(journal:Journal){
    if(this.busy)return;this.busy=true;this.contentEl.empty();this.status=this.contentEl.createEl("p");
    try{await rollbackMigration(this.store,journal,m=>{if(this.status)this.status.textContent=m;});new Notice(tr("Migration restored","迁移已回滚"));this.close();}
    catch(error){new Notice((error as Error).message,8000);this.options();}finally{this.busy=false;}
  }
}
