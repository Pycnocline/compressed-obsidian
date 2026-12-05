import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {mkdtemp,mkdir,writeFile,copyFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import JSZip from "jszip";
import {PDFDocument,PDFName,PDFDict,PDFRawStream,PDFNumber,decodePDFRawStream} from "pdf-lib";
import {build} from "esbuild";
import {options as productionBuildOptions} from "../build.mjs";

const executable=process.env.OBSIDIAN_TEST_EXECUTABLE;
if(!executable||process.platform!=="linux")throw Error("Set OBSIDIAN_TEST_EXECUTABLE on a Linux test host");
const root=await mkdtemp(join(tmpdir(),"cw-export-host-")),vault=join(root,"vault"),config=join(root,"config"),id="compressed-obsidian",pluginDir=join(vault,".obsidian","plugins",id);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function wait(fn,label,timeout=25000){
  const until=Date.now()+timeout;let last;
  while(Date.now()<until){try{last=await fn();if(last)return last;}catch(e){last=e.message;}await sleep(80);}
  throw Error("Timed out: "+label+"; "+JSON.stringify(last));
}
const listener=createServer();await new Promise(r=>listener.listen(0,"127.0.0.1",r));const port=listener.address().port;await new Promise(r=>listener.close(r));
let child,socket,logs="";
try{
  await mkdir(pluginDir,{recursive:true});await mkdir(join(config,"obsidian"),{recursive:true});
  for(const file of ["manifest.json","styles.css"])await copyFile(resolve("dist",file),join(pluginDir,file));
  // The normal plugin is loaded with a test-only entry point exposing the
  // production export function in the same module graph (same workspace store).
  // Never add this hook to a release build.
  await build({
    ...productionBuildOptions,entryPoints:undefined,outdir:undefined,
    stdin:{contents:'import Plugin from "./src/main.ts";import {buildNoteExport} from "./src/export-note.ts";globalThis.__cwBuildNoteExport=buildNoteExport;export default Plugin;',resolveDir:process.cwd(),loader:"ts"},
    outfile:join(pluginDir,"main.js")
  });
  await writeFile(join(vault,".obsidian","community-plugins.json"),JSON.stringify([id]));
  await writeFile(join(config,"obsidian","obsidian.json"),JSON.stringify({vaults:{test:{path:vault,ts:Date.now(),open:true}}}));
  await writeFile(join(vault,".obsidian","app.json"),JSON.stringify({livePreview:true,showInlineTitle:true,showViewHeader:true}));
  await writeFile(join(vault,"Start.md"),"Start\n");
  await writeFile(join(vault,"fixture.png"),Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC","base64"));
  const flags=["--disable-gpu","--remote-debugging-port="+port];if(process.getuid?.()===0||process.env.CI)flags.push("--no-sandbox");
  child=spawn(process.env.DISPLAY?executable:"xvfb-run",process.env.DISPLAY?flags:["-a","-s","-screen 0 1600x1200x24",executable,...flags],{env:{...process.env,XDG_CONFIG_HOME:config},detached:true,stdio:["ignore","pipe","pipe"]});
  for(const s of [child.stdout,child.stderr])s.on("data",d=>logs=(logs+d).slice(-12000));
  const target=await wait(async()=>(await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"&&t.url.startsWith("app://obsidian")),"Obsidian startup",40000);
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let seq=0;const pending=new Map();
  socket.onmessage=({data})=>{const m=JSON.parse(data),p=pending.get(m.id);if(m.method==="Runtime.exceptionThrown"||m.method==="Runtime.consoleAPICalled"&&["warn","warning","error"].includes(m.params.type))logs=(logs+JSON.stringify(m.params)).slice(-12000);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout "+method));},30000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
  const ev=async expression=>{const response=await send("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true});if(response.exceptionDetails)throw Error(response.exceptionDetails.exception?.description||response.exceptionDetails.text);return response.result.value;};
  await send("Runtime.enable");
  await wait(()=>ev("typeof app!=='undefined'&&app.workspace?.layoutReady"),"layout ready");
  assert.equal(await ev("app.vault.adapter.getBasePath()"),vault);
  await ev('[...document.querySelectorAll("button")].find(b=>b.textContent==="Trust author and enable plugins")?.click()');
  await wait(()=>ev('!!app.plugins.plugins["compressed-obsidian"]?.workspaceController?.store.initialized'),"workspace store");
  const setup=await ev(`(async()=>{
    const store=app.plugins.plugins["compressed-obsidian"].workspaceController.store;
    const other=await store.createNote("逻辑链接标题","", "Referenced body");
    const link=other.path.replace(/\\.md$/,"");
    const body="# 正文标题\\n\\n**加粗** *斜体* <u>下划线</u> <mark>高亮</mark>\\n\\n[["+link+"]]\\n\\n| 项目 | 结果 |\\n| :--- | ---: |\\n| [["+link+"\\\\|显示\\\\|名称]] | **通过** |\\n| A \\\\| B | <u>表格正文</u> |\\n| [["+link+"|未转义|别名]] | 保留第二列 |\\n\\n![[fixture.png|图片备注|100]]\\n\\n"+Array.from({length:90},(_,i)=>"段落 "+i+"："+("这是用于测试分页、中文显示和导出速度的正文。".repeat(6))).join("\\n\\n");
    const file=await store.createNote("逻辑导出标题","",body);
    const leaf=app.workspace.getLeaf(false);await leaf.openFile(file,{state:{mode:"source",source:false}});app.workspace.setActiveLeaf(leaf,{focus:false});
    return {path:file.path,target:other.path,source:await app.vault.read(file)};
  })()`);
  await wait(()=>ev("app.metadataCache.getFileCache(app.vault.getFileByPath("+JSON.stringify(setup.path)+"))"),"note cache");
  await wait(()=>ev("!!document.querySelector('.workspace-leaf.mod-active .cm-editor')"),"active editor");
  await sleep(500);
  await ev('app.workspace.activeLeaf.view.editor.focus()');
  // Exercise the latest editor buffer, not a stale disk snapshot.
  await ev(`app.workspace.activeLeaf.view.editor.replaceRange("\\n\\nLATEST_BUFFER_MARKER",app.workspace.activeLeaf.view.editor.offsetToPos(app.workspace.activeLeaf.view.editor.getValue().length))`);
  async function exportFormat(format){
    const result=await ev(`(async()=>{
      const file=app.vault.getFileByPath(${JSON.stringify(setup.path)}),view=app.workspace.getLeavesOfType("markdown").map(l=>l.view).find(v=>v.file===file);
      const start=performance.now();
      const result=await window.__cwBuildNoteExport(app,document,file,view.editor.getValue(),${JSON.stringify(format)});
      const elapsed=Math.round(performance.now()-start),bytes=typeof result.content==="string"?new TextEncoder().encode(result.content):new Uint8Array(result.content);
      return {elapsed,name:app.plugins.plugins["compressed-obsidian"].workspaceController.store.titleFor(file)+"."+ ${JSON.stringify(format)},bytes:Array.from(bytes)};
    })()`);
    console.log(format+" preparation: "+result.elapsed+"ms; "+result.bytes.length+" bytes");
    return {...result,bytes:Buffer.from(result.bytes)};
  }
  const html=await exportFormat("html"),htmlText=html.bytes.toString();
  const pdf=await exportFormat("pdf"),document=await PDFDocument.load(pdf.bytes);
  const word=await exportFormat("docx"),rtf=await exportFormat("rtf"),markdown=await exportFormat("md"),zip=await JSZip.loadAsync(word.bytes),xml=await zip.file("word/document.xml").async("string");
  if(process.env.CW_EXPORT_SAMPLE_DIR){await mkdir(process.env.CW_EXPORT_SAMPLE_DIR,{recursive:true});for(const file of [html,pdf,word,rtf,markdown])await writeFile(join(process.env.CW_EXPORT_SAMPLE_DIR,file.name),file.bytes);}
  console.log("HTML tables:",(htmlText.match(/<table>/g)||[]).length,"PDF pages:",document.getPageCount(),"Word tables:",(xml.match(/<w:tbl>/g)||[]).length);

  if(process.env.CW_EXPORT_BASELINE!=="1"){
    assert.equal(html.name,"逻辑导出标题.html");
    assert.equal(pdf.name,"逻辑导出标题.pdf");
    assert(htmlText.includes("逻辑链接标题")&&htmlText.includes("显示|名称"),"logical names, not storage UUIDs");
    assert(!htmlText.includes(setup.target.replace(/\\.md$/,"")),"no managed storage path");
    assert(!htmlText.includes("compressed-id:"),"no internal properties");
    assert(htmlText.includes("<table")&&htmlText.includes("<thead")&&htmlText.includes("<tbody")&&htmlText.includes("表格正文"),"semantic GFM table");
    assert(/显示\|名称<\/td>\s*<td[^>]*><strong>通过<\/strong><\/td>/.test(htmlText),"escaped alias stays in one cell and adjacent value survives");
    assert(htmlText.includes("text-align: right;"),"GFM column alignment");
    assert(/未转义\|别名<\/td>\s*<td[^>]*>保留第二列<\/td>/.test(htmlText),"legacy raw wiki aliases preserve both columns");
    const native=await ev(`(async()=>{
      const file=app.vault.getFileByPath(${JSON.stringify(setup.path)});
      return (await window.__cwBuildNoteExport(app,document,file,"> [!NOTE]\\n> Native callout\\n\\n%% PRIVATE_COMMENT %%\\n\\nVisible body","html")).content;
    })()`);
    assert(native.includes("Native callout")&&native.includes("Visible body")&&!native.includes("PRIVATE_COMMENT"),"native-only syntax still hides Obsidian comments");
    assert(!markdown.bytes.toString().includes("compressed-id:"),"portable Markdown must not retain the vault identity");
    assert(rtf.bytes.toString().includes("\\trowd")&&rtf.bytes.toString().includes("\\cellx"),"RTF has real table structure");
    assert(htmlText.includes("<u>下划线</u>")&&htmlText.includes("<mark>高亮</mark>"),"rich formatting");
    assert(htmlText.includes("LATEST_BUFFER_MARKER"),"latest buffer");
    assert(htmlText.includes("data:image/png;base64,"),"embedded attachment");
    assert(xml.includes("<w:tbl>")&&xml.includes("表格正文")&&xml.includes("逻辑链接标题"),"real editable Word table and labels");
    assert(document.getPageCount()>2,"multipage PDF");
    assert.equal(document.getTitle(),"逻辑导出标题");
    assert(pdf.bytes.length>10000);
    // Validate actual pixels in the generated PDF, not just a PDF signature.
    // jsPDF emits PNG-filtered RGB images for the raster pages.
    for(const index of [0,1,document.getPageCount()-1]){
      const page=document.getPage(index);
      const contents=page.node.Contents();
      assert(contents instanceof PDFRawStream,"page content stream");
      const operations=Buffer.from(decodePDFRawStream(contents).decode()).toString("ascii");
      const imageName=/\/(I\d+)\s+Do/.exec(operations)?.[1];assert(imageName,"page has a drawn raster");
      const xobjects=page.node.Resources().lookup(PDFName.of("XObject"),PDFDict);
      const image=document.context.lookup(xobjects.get(PDFName.of(imageName)));
      assert(image instanceof PDFRawStream);
      const w=image.dict.lookup(PDFName.of("Width"),PDFNumber).asNumber(),h=image.dict.lookup(PDFName.of("Height"),PDFNumber).asNumber();
      const stride=w*3,encoded=decodePDFRawStream(image).decode(),pixels=new Uint8Array(stride*h);
      assert.equal(encoded.length,(stride+1)*h,"PNG-filtered RGB rows");
      let dark=0,header=0,border=0;
      for(let y=0;y<h;y++){
        const filter=encoded[y*(stride+1)];assert(filter>=0&&filter<=4);
        for(let x=0;x<stride;x++){
          const p=y*stride+x,a=x>=3?pixels[p-3]:0,b=y?pixels[p-stride]:0,c=y&&x>=3?pixels[p-stride-3]:0;
          let prediction=0;
          if(filter===1)prediction=a;
          else if(filter===2)prediction=b;
          else if(filter===3)prediction=Math.floor((a+b)/2);
          else if(filter===4){const k=a+b-c,pa=Math.abs(k-a),pb=Math.abs(k-b),pc=Math.abs(k-c);prediction=pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
          pixels[p]=(encoded[y*(stride+1)+x+1]+prediction)&255;
        }
        for(let x=0;x<stride;x+=3){
          const p=y*stride+x,r=pixels[p],g=pixels[p+1],b=pixels[p+2];
          if(r<100&&g<100&&b<100)dark++;
          if(r===232&&g===237&&b===244)header++;
          if(r===175&&g===178&&b===184)border++;
        }
      }
      assert(dark>1000,"nonblank PDF page "+(index+1));
      if(index===0){assert(header>1000,"visible PDF table header fill");assert(border>200,"visible PDF table borders");}
    }
    console.log("PASS real-host export: logical titles, GFM tables, rich inline formatting, live buffer, embedded image and multipage PDF");
  }
}catch(e){console.error(e);console.error(logs);process.exitCode=1;}
finally{socket?.close();if(child?.pid){try{process.kill(-child.pid,"SIGTERM");}catch{}await sleep(500);try{process.kill(-child.pid,"SIGKILL");}catch{}}await rm(root,{recursive:true,force:true,maxRetries:3});}
