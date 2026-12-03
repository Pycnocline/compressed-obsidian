import {test} from "node:test";
import assert from "node:assert/strict";
import {NativeAgentRuntime} from "../src/agent-native.ts";
import {automaticAgentNamespace,nativeSettings,nativeSecretId,type AgentNote,type AgentState} from "../src/agent-config.ts";
const note:AgentNote={path:"Project/Note.md",title:"Virtual note",resourceId:"note-id",virtualPath:"Project",text:"Existing paragraph\n"};
const ref={path:note.path,title:note.title,resourceId:note.resourceId,virtualPath:note.virtualPath};
const other={path:"Other/Private.md",title:"Private",resourceId:"private-id",virtualPath:"Other"};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function ready(runtime:NativeAgentRuntime,id:string){for(let i=0;i<100;i++){const s=runtime.state(id,0) as AgentState;if(s.status==="ready")return s;await pause(10);}throw Error("Agent turn timeout");}
const call=(name:string,args:unknown,id:string)=>({id,type:"function",function:{name,arguments:JSON.stringify(args)}});
const response=(tool_calls:any[]=[],content:string|null=null)=>({choices:[{message:{role:"assistant",content,tool_calls}}]});
test("native agent executes model tools locally and respects scoped note access",async()=>{
 const config=nativeSettings({provider:"openai",endpoint:"https://example.invalid/v1",model:"fixture"});
 const requests:any[]=[],read:string[]=[];
 const answers=[
   response([call("list_notes",{query:"Virtual"},"list"),call("read_note",{path:other.path},"denied")]),
   response([call("read_note",{path:note.path},"read")]),
   response([call("replace_text",{path:note.path,old_text:"Existing paragraph",new_text:"Updated paragraph"},"edit"),call("create_note",{path:"New.md",content:"New note"},"new")]),
   response([],"Proposals ready.")
 ];
 const runtime=new NativeAgentRuntime(config,"synthetic-key",async(url,headers,body)=>{assert.equal(url,"https://example.invalid/v1/chat/completions");assert.equal(headers.Authorization,"Bearer synthetic-key");requests.push(structuredClone(body));return answers.shift();},async f=>{read.push(f.path);return {...note};});
 try{
   const s=runtime.create();runtime.prompt(s.id,"Update the project note",[],[ref]);
   const state=await ready(runtime,s.id);assert.equal(state.error,"");assert.deepEqual(read,[note.path]);assert.equal(state.changes.length,2);
   assert(requests[1].messages.some(m=>m.role==="tool"&&m.content.includes("outside the selected")));
   assert(requests[2].messages.some(m=>m.role==="tool"&&m.content.includes("Existing paragraph")));
   assert(!JSON.stringify(requests).includes("synthetic-key"));
   const change=state.changes.find(c=>c.path===note.path)!;assert.equal(change.next,"Updated paragraph\n");
   const {lease}=runtime.claim(s.id,change.id);assert.throws(()=>runtime.claim(s.id,change.id));runtime.finishClaim(s.id,lease,true);
   const rest=runtime.state(s.id,0) as AgentState;assert.equal(rest.changes.length,1);runtime.review(s.id,rest.changes[0].id,false);
   assert.equal((runtime.state(s.id,0) as AgentState).changes.length,0);
 }finally{runtime.dispose();}
});
test("Claude native API uses proper tool_use and tool_result blocks and cancellation stops late results",async()=>{
 let n=0,resolvePending:(value:unknown)=>void=()=>{};
 const requests:any[]=[];
 const runtime=new NativeAgentRuntime(nativeSettings({provider:"anthropic",model:"fixture"}),"key",async(url,headers,body)=>{
   assert.equal(url,"https://api.anthropic.com/v1/messages");assert.equal(headers["x-api-key"],"key");requests.push(structuredClone(body));
   if(n++===0)return {content:[{type:"tool_use",id:"tool-1",name:"read_note",input:{path:note.path}}],stop_reason:"tool_use"};
   if(n===2)return {content:[{type:"text",text:"Read note."}],stop_reason:"end_turn"};
   return new Promise(r=>{resolvePending=r;});
 },async()=>note);
 try{
   const s=runtime.create();runtime.prompt(s.id,"Read note",[],[ref]);
   const state=await ready(runtime,s.id);assert.equal(state.error,"");
   assert.equal(requests[1].messages.at(-1).content[0].tool_use_id,"tool-1");
   runtime.prompt(s.id,"Cancel test",[],[ref]);await pause(10);runtime.cancel(s.id);
   resolvePending({content:[{type:"tool_use",id:"late",name:"replace_text",input:{path:note.path,old_text:"Existing",new_text:"Unsafe"}}],stop_reason:"tool_use"});
   await pause(20);assert.equal((runtime.state(s.id,0) as AgentState).changes.length,0);assert.equal((runtime.state(s.id,0) as AgentState).status,"ready");
 }finally{runtime.dispose();}
});
test("automatic agent workspace identity follows shared repository instead of local vault name",async()=>{
 const a=await automaticAgentNamespace("https://host/vault/project/","Phone"),b=await automaticAgentNamespace("https://host/vault/project","Desktop");
 assert.equal(a,b);assert.notEqual(a,await automaticAgentNamespace("https://host/vault/other/","Phone"));
 assert.notEqual(await automaticAgentNamespace("","A"),await automaticAgentNamespace("","B"));
 assert.match(await nativeSecretId(nativeSettings({provider:"anthropic"})),/^[a-z0-9-]{1,64}$/);
});
