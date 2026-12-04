import {build} from "esbuild";
import {deflateRawSync} from "node:zlib";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";

// BRAT and Obsidian install only main.js, manifest.json and styles.css.
// Pack independent, infrequently used libraries into the same offline
// release without making the JS engine parse their implementation at boot.
// This is a build-time source transformation, not a remote module loader.
export function optionalLibraries(){
  const sourcePath=resolve("src/optional-dependencies.ts");
  return {name:"offline-optional-libraries",setup(builder){
    builder.onResolve({filter:/^\.\/optional-dependencies(?:\.ts)?$/},()=>({path:sourcePath,namespace:"optional-libraries"}));
    builder.onLoad({filter:/.*/,namespace:"optional-libraries"},async()=>{
      const source=await readFile(sourcePath,"utf8");
      const names=[...source.matchAll(/"([^"]+)":\(\)=>import\("([^"]+)"\)/g)].map(([,name,entry])=>{
        if(name!==entry)throw Error("Optional library name mismatch");
        return name;
      });
      if(!names.length||new Set(names).size!==names.length)throw Error("Invalid optional library registry");
      const entries=await Promise.all(names.map(async name=>{
        const result=await build({
          absWorkingDir:process.cwd(),stdin:{contents:"export * from "+JSON.stringify(name)+";",resolveDir:process.cwd(),sourcefile:name+".entry.js"},
          bundle:true,platform:"browser",format:"cjs",target:"es2020",charset:"utf8",minify:true,write:false,metafile:true,
          define:{"process.env.NODE_ENV":JSON.stringify("production")},legalComments:"inline"
        });
        const bytes=result.outputFiles[0].contents;
        const packed=deflateRawSync(bytes,{level:9}).toString("base64");
        // Watch all actual inputs, including transitive package sources.
        return {name,packed,watchFiles:Object.keys(result.metafile.inputs).filter(p=>!p.endsWith(".entry.js")).map(p=>resolve(p))};
      }));
      return {
        resolveDir:process.cwd(),loader:"js",watchFiles:[sourcePath,...entries.flatMap(e=>e.watchFiles)],
        contents:`import {inflateSync} from "fflate";
const payloads=Object.freeze(${JSON.stringify(Object.fromEntries(entries.map(e=>[e.name,e.packed])))});
const cache=new Map();
export function loadOptionalDependency(name){
  if(!Object.hasOwnProperty.call(payloads,name))return Promise.reject(new Error("Unknown bundled optional library"));
  if(!cache.has(name)){
    cache.set(name,Promise.resolve().then(()=>{
      const raw=atob(payloads[name]),bytes=new Uint8Array(raw.length);
      for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
      const code=new TextDecoder("utf-8",{fatal:true}).decode(inflateSync(bytes));
      const module={exports:{}};
      // Only the immutable generated payload above is ever compiled. No vault
      // file, settings value, network response or user input can supply code.
      new Function("module","exports",code+"\\n//# sourceURL=compressed-optional/"+name+".js")(module,module.exports);
      return module.exports;
    }).catch(error=>{cache.delete(name);throw error;}));
  }
  return cache.get(name);
}`
      };
    });
  }};
}
