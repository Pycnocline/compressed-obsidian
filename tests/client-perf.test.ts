import {describe,it} from "node:test";
import assert from "node:assert/strict";
import {noteCountText,visibleCharacterCount} from "../src/note-count.ts";
import {formatMarkdownSpacing,spacingOffsets} from "../src/spacing.ts";
import {collectionResources,defaultQuery,defaultView,hasQuery,visibleResources,type CollectionRecord,type Resource} from "../src/workspace-model.ts";

function makeResource(id:string,overrides:Partial<Resource>={}):Resource{
  return {
    id,
    path:`Notes/${id}.md`,
    title:id,
    updated:1,
    kind:"note",
    extension:"md",
    created:1,
    modified:1,
    size:10,
    tags:[],
    properties:{},
    available:true,
    ...overrides,
  };
}

import {mkdtemp,mkdir,stat,readFile,writeFile,readdir,rename,rm,access,unlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {SyncEngine,type Source,type Scope,type Mutation} from "../src/sync-engine.ts";
import {SnapshotRepository,type LocalStorageAdapter} from "../src/sync-storage.ts";
import {WebDavRepository,type Transport} from "../src/sync-remote.ts";
import {decodeText,sha256,textBytes} from "../src/sync-model.ts";
import {createSyncServer} from "../sync-server/server.mjs";

class CountingFileAdapter implements LocalStorageAdapter{
  checkpointWrites=0;
  constructor(private root:string){}
  private p(path:string){return join(this.root,path);}
  async exists(p:string){try{await access(this.p(p));return true;}catch{return false;}}
  async stat(p:string){try{const s=await stat(this.p(p));return {type:s.isDirectory()?"folder" as const:"file" as const,mtime:s.mtimeMs,size:s.size};}catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return null;throw e;}}
  async list(p:string){const rows=await readdir(this.p(p),{withFileTypes:true});return {files:rows.filter(x=>x.isFile()).map(x=>p+"/"+x.name),folders:rows.filter(x=>x.isDirectory()).map(x=>p+"/"+x.name)};}
  async mkdir(p:string){await mkdir(this.p(p));}
  async read(p:string){return readFile(this.p(p),"utf8");}
  async readBinary(p:string){return Uint8Array.from(await readFile(this.p(p))).buffer;}
  async write(p:string,data:string){if(p.includes("checkpoint-"))this.checkpointWrites++;await writeFile(this.p(p),data);}
  async writeBinary(p:string,data:ArrayBuffer){await writeFile(this.p(p),new Uint8Array(data));}
  async rename(a:string,b:string){await rename(this.p(a),this.p(b));}
  async remove(p:string){await unlink(this.p(p));}
}
class SimpleSource implements Source{
  files=new Map<string,{bytes:ArrayBuffer;mtime:number;size:number}>();clock=0;
  set(path:string,value:string){const bytes=textBytes(value);this.files.set(path,{bytes,mtime:++this.clock,size:bytes.byteLength});}
  async flush(){}
  async list(){return [...this.files].map(([path,s])=>({path,mtime:s.mtime,size:s.size}));}
  async listChanges(_scope:Scope,paths:readonly string[]){return paths.flatMap(path=>{const s=this.files.get(path);return s?[{path,mtime:s.mtime,size:s.size}]:[];});}
  async read(path:string){const f=this.files.get(path);if(!f)throw Error("missing");return {...f,bytes:f.bytes.slice(0)};}
  async apply(m:Mutation){
    const f=this.files.get(m.path),hash=f?await sha256(f.bytes):undefined;
    if(hash!==m.expected?.hash)return false;
    if(m.target&&m.data)this.files.set(m.path,{bytes:m.data.slice(0),mtime:++this.clock,size:m.data.byteLength});
    else this.files.delete(m.path);
    return true;
  }
}
const httpTransport:Transport=async r=>{
  const result=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body,redirect:"error"});
  return {status:result.status,headers:Object.fromEntries(result.headers),arrayBuffer:await result.arrayBuffer()};
};

describe("client performance optimization invariants",()=>{
  it("preserves noteCountText and visibleCharacterCount parity for mixed CJK/ASCII markdown",()=>{
    const md="# 标题\n\n你好 world **加粗** [[Link|别名]]\n";
    const text=noteCountText(md);
    assert.ok(text.includes("你好"));
    assert.ok(text.includes("world"));
    assert.ok(visibleCharacterCount(text)>0);
  });

  it("computes CJK spacing offsets accurately inside edited spans",()=>{
    const value="中文English测试";
    assert.deepEqual(spacingOffsets(value,0,value.length),[2,9]);
    assert.deepEqual(formatMarkdownSpacing(value),[2,9]);
    // Unchanged prefix/suffix skips out-of-range edits cleanly.
    assert.deepEqual(spacingOffsets("中文English测试",2,9),[2,9]);
  });

  it("distinguishes manual folders from query folders accurately for fast-path caching",()=>{
    const folder:CollectionRecord={
      id:"f1",
      title:"Manual",
      kind:"folder",
      members:["a","b"],
      query:defaultQuery(),
      view:defaultView(),
      related:[],
      archived:false,
      updated:1,
    };
    assert.equal(hasQuery(folder.query),false);
    const all=[makeResource("a"),makeResource("b"),makeResource("c",{tags:["work"]})];
    assert.deepEqual(collectionResources(folder,all).map(r=>r.id),["a","b"]);
    const queryFolder:CollectionRecord={...folder,id:"q1",kind:"query",query:{...defaultQuery(),tag:"work"},members:[]};
    assert.equal(hasQuery(queryFolder.query),true);
    assert.deepEqual(collectionResources(queryFolder,all).map(r=>r.id),["c"]);
    assert.deepEqual(visibleResources(all,{...defaultView(),sort:"name"},true).map(r=>r.id),["a","b","c"]);
  });

  it("coalesces incremental sync checkpoint writes to at most one save per single-file push or pull",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"cw-perf-sync-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const server=createSyncServer({root:join(dir,"remote"),username:"sync",password:"test-secret"});
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    t.after(()=>new Promise<void>(r=>server.close(()=>r())));
    const port=(server.address() as {port:number}).port,url="http://127.0.0.1:"+port+"/vault/demo/";
    const creds={password:"test-secret",passphrase:"test encryption phrase 12345"};
    const adapterA=new CountingFileAdapter(dir),adapterB=new CountingFileAdapter(dir);
    const srcA=new SimpleSource(),srcB=new SimpleSource();
    const engA=new SyncEngine(srcA,new SnapshotRepository(adapterA,"store-a"));
    const engB=new SyncEngine(srcB,new SnapshotRepository(adapterB,"store-b"));
    const repoA=new WebDavRepository(url,true,"sync",creds,httpTransport);
    const repoB=new WebDavRepository(url,true,"sync",creds,httpTransport);
    const scope:Scope={config:false,plugins:false};
    srcA.set("vault/note.md","v1");
    assert.equal((await engA.sync(repoA,scope)).pushed,1);
    assert.equal((await engB.sync(repoB,scope)).pulled,1);
    adapterA.checkpointWrites=0;
    adapterB.checkpointWrites=0;
    srcA.set("vault/note.md","v2");engA.mark("vault/note.md");
    assert.equal((await engA.sync(repoA,scope,undefined,false,true)).pushed,1);
    assert.ok(adapterA.checkpointWrites<=1,`expected <=1 checkpoint write on single-file push, got ${adapterA.checkpointWrites}`);
    assert.equal((await engB.sync(repoB,scope,undefined,false,true)).pulled,1);
    assert.ok(adapterB.checkpointWrites<=1,`expected <=1 checkpoint write on single-file pull, got ${adapterB.checkpointWrites}`);
    assert.equal(decodeText(srcB.files.get("vault/note.md")!.bytes),"v2");
  });

  it("matches Intl.Segmenter exactly across ASCII, CJK, emoji, accents, Hangul, and surrogate pairs",()=>{
    const Seg=(Intl as typeof Intl&{Segmenter?:new(locale?:string,options?:{granularity:"grapheme"})=>{segment:(value:string)=>Iterable<unknown>}}).Segmenter;
    const reference=(text:string)=>{
      const seg=Seg?new Seg(undefined,{granularity:"grapheme"}):undefined;
      let count=0;
      for(const line of text.split(/\r\n|[\n\r\u2028\u2029]/)){
        if(!line.trim())continue;
        count+=seg?Array.from(seg.segment(line)).length:Array.from(line).length;
      }
      return count;
    };
    const samples=[
      "Hello, world! 123\tfoo",
      "中文测试，全角标点！（）",
      "Mixed 中文 and ASCII 123.",
      "Emoji: 👨‍👩‍👧‍👦 👍🏽 🇺🇸 😀",
      "Combining: e\u0301 a\u0300\u0323",
      "Hangul: 한글 테스트 안녕하세요",
      "Surrogates: 𠜎 𝄞",
      "Line 1\n\n   \nLine 2\r\n👨‍💻",
    ];
    for(const sample of samples){
      assert.equal(visibleCharacterCount(sample),reference(sample),`mismatch for ${JSON.stringify(sample)}`);
    }
    const longText=Array.from({length:300},(_,i)=>`Paragraph ${i}: 中文测试 Lorem ipsum dolor sit amet, bold, italic, code_${i}.`).join("\n");
    const t0=performance.now();
    const fastCount=visibleCharacterCount(longText);
    const elapsed=performance.now()-t0;
    assert.equal(fastCount,reference(longText));
    assert.ok(elapsed<50,`expected fast count <50ms for 300 paragraphs, got ${elapsed.toFixed(2)}ms`);
  });
});
