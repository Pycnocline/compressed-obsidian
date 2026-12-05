import {readFile,readdir} from "node:fs/promises";
import path from "node:path";
import {zipSync} from "fflate";

const packageRoot=path.resolve("node_modules/node-pty");
async function collect(dir,relative,files,accept){
  for(const entry of await readdir(dir,{withFileTypes:true})){
    const name=relative+entry.name,file=path.join(dir,entry.name);
    if(entry.isDirectory())await collect(file,name+"/",files,accept);
    else if(entry.isFile()&&accept(name))files["node_modules/node-pty/"+name]=new Uint8Array(await readFile(file));
  }
}
export async function createPtyPayloads(){
  const common={};
  for(const name of ["package.json","LICENSE"])common["node_modules/node-pty/"+name]=new Uint8Array(await readFile(path.join(packageRoot,name)));
  await collect(path.join(packageRoot,"lib"),"lib/",common,name=>name.endsWith(".js")&&!name.endsWith(".test.js"));
  const result={};
  for(const target of ["win32-x64","win32-arm64","darwin-x64","darwin-arm64"]){
    const files={...common},relative="prebuilds/"+target+"/";
    await collect(path.join(packageRoot,relative),relative,files,name=>target.startsWith("win32")?/\/conpty(?:_console_list)?\.node$/.test(name)||/\/conpty\/[^/]+\.(dll|exe)$/i.test(name):name.endsWith("/pty.node")||name.endsWith("/spawn-helper"));
    const required=target.startsWith("win32")?["conpty.node","conpty_console_list.node","conpty/conpty.dll","conpty/OpenConsole.exe"]:["pty.node","spawn-helper"];
    for(const name of required)if(!files["node_modules/node-pty/"+relative+name])throw Error("Missing node-pty runtime: "+target+"/"+name);
    result[target]=Buffer.from(zipSync(files,{level:9})).toString("base64");
  }
  // Linux has no upstream prebuilt in this pinned npm version. Package only
  // the build host's native binary; glibc/architecture compatibility is checked
  // by loading it in the helper. Never substitute a pipe-based shell.
  if(process.platform==="linux"){
    const files={...common};
    await collect(path.join(packageRoot,"build/Release"),"build/Release/",files,name=>name.endsWith(".node")||name.endsWith("/spawn-helper"));
    if(!files["node_modules/node-pty/build/Release/pty.node"])throw Error("Linux node-pty build missing; npm rebuild node-pty");
    result["linux-"+process.arch]=Buffer.from(zipSync(files,{level:9})).toString("base64");
  }
  return result;
}
export function terminalPayloads(){
  return {name:"terminal-native-payloads",setup(builder){
    builder.onResolve({filter:/pty-payloads\?raw$/},()=>({path:"pty-payloads",namespace:"terminal-native"}));
    builder.onLoad({filter:/.*/,namespace:"terminal-native"},async()=>({contents:"export default "+JSON.stringify(await createPtyPayloads())+";",loader:"js"}));
  }};
}
