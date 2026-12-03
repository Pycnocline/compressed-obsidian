// Synthetic ACP v1 agent for isolated integration tests. No model or account.
import {createInterface} from "node:readline";
import {promises as fs} from "node:fs";
import path from "node:path";
const input=createInterface({input:process.stdin});
const sessionId="fixture-session";
let serial=0,promptId,turn=0,aborted=false,config="fixture-fast";
const pending=new Map(),send=value=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...value})+"\n");
const reply=(id,result)=>send({id,result});
const update=update=>send({method:"session/update",params:{sessionId,update}});
const message=text=>update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
const options=()=>[{id:"model",name:"Model",category:"model",type:"select",currentValue:config,options:[{value:"fixture-fast",name:"Fixture fast"},{value:"fixture-deep",name:"Fixture deep"}]}];
function call(method,params){const id="agent-"+(++serial);return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});send({id,method,params:{sessionId,...params}});});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function prompt(id,params){
  promptId=id;const thisTurn=++turn;aborted=false;
  const active=()=>!aborted&&turn===thisTurn;
  try{
    const value=params.prompt[0].text;
    if(value.includes("wait-cancel")){
      message("Waiting for cancellation");while(active())await sleep(100);
      return;
    }
    if(value.includes("try-escape")){
      let blocked=false;
      try{await call("fs/write_text_file",{path:path.resolve("..","escaped.md"),content:"UNSAFE"});}catch{blocked=true;}
      message(blocked?"Escape blocked":"Escape unexpectedly allowed");
      reply(id,{stopReason:"end_turn"});promptId=undefined;return;
    }
    const manifest=JSON.parse(await fs.readFile("CW_CONTEXT.json","utf8"));
    const note=manifest[0],file=note?path.resolve(note.file):path.resolve("vault","Agent-created.md");
    const toolCallId="tool-"+turn;
    update({sessionUpdate:"plan",entries:[{content:"Review attached note",priority:"high",status:"in_progress"}]});
    update({sessionUpdate:"tool_call",toolCallId,title:"Edit staged note",kind:"edit",status:"pending",rawInput:{path:file,operation:"replace test text"},locations:[{path:file}]});
    message("Preparing ");await sleep(200);if(!active())return;message("a staged edit.\n");
    const permission=await call("session/request_permission",{toolCall:{toolCallId},options:[{optionId:"yes",kind:"allow_once",name:"Allow once"},{optionId:"no",kind:"reject_once",name:"Reject"},{optionId:"always",kind:"allow_always",name:"Always allow"}]});
    if(!active())return;
    if(permission.outcome?.optionId!=="yes"){
      update({sessionUpdate:"tool_call_update",toolCallId,status:"failed"});message("Permission denied.");reply(id,{stopReason:"end_turn"});promptId=undefined;return;
    }
    update({sessionUpdate:"tool_call_update",toolCallId,status:"in_progress"});
    const old=note?(await call("fs/read_text_file",{path:file})).content:"";
    let next=old.includes("Agent collaboration base")?old.replace("Agent collaboration base","Agent collaboration revised"):old+"\nAgent approved change.\n";
    if(value.includes("overlap"))next=old.replace("Agent collaboration revised","Agent conflict version");
    if(value.includes("new-note")){await fs.writeFile(path.resolve("vault","Agent-created.md"),"Created by agent.\n");}
    else if(value.includes("symlink")){
      await fs.symlink(path.resolve("AGENTS.md"),path.resolve("vault","External.md"));
      await fs.writeFile(file,next);
    }
    else await call("fs/write_text_file",{path:file,content:next});
    update({sessionUpdate:"tool_call_update",toolCallId,status:"completed",content:[{type:"diff",path:file,oldText:old,newText:next}]});
    update({sessionUpdate:"plan",entries:[{content:"Review attached note",priority:"high",status:"completed"}]});
    message("Change ready for review.\n");
    if(value.includes("live")){for(let i=0;i<(value.includes("live-long")?300:80)&&active();i++)await sleep(100);}
    if(!active())return;
    if(value.includes("second-version"))await call("fs/write_text_file",{path:file,content:next+"Second version.\n"});
    reply(id,{stopReason:"end_turn"});promptId=undefined;
  }catch(error){if(active()){send({id,error:{code:-32603,message:String(error)}});promptId=undefined;}}
}
input.on("line",line=>{
  let request;try{request=JSON.parse(line);}catch{return;}
  if(!request.method){
    const p=pending.get(request.id);if(p){pending.delete(request.id);if(request.error)p.reject(Error(request.error.message));else p.resolve(request.result);}return;
  }
  const {id,method,params}=request;
  if(method==="initialize"){reply(id,{protocolVersion:1,agentCapabilities:{promptCapabilities:{}},agentInfo:{name:"fixture",version:"1.0.0"},authMethods:[]});return;}
  if(method==="session/new"){reply(id,{sessionId,configOptions:options()});return;}
  if(method==="session/set_config_option"){config=params.value;reply(id,{configOptions:options()});return;}
  if(method==="session/prompt"){void prompt(id,params);return;}
  if(method==="session/cancel"){
    aborted=true;
    if(promptId!==undefined){reply(promptId,{stopReason:"cancelled"});promptId=undefined;}
    return;
  }
  if(id!==undefined)send({id,error:{code:-32601,message:"Fixture method not found"}});
});
