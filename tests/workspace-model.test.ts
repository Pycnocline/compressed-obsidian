import { defaultToolbar, readToolbar, partitionToolbar, NAV_ACTIONS, LIST_ACTIONS } from "../src/workspace-toolbar.ts";
import { resourceRowHeight } from "../src/workspace-row-height.ts";
import { orderedIds,replaceOrderSubset,treeOrder } from "../src/manual-order.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ASSET_ROOT, NOTE_ROOT, INDEX_PATH, collectionResources, contentHash, defaultQuery, defaultView, emptyIndex, groupKey, legacyId, managedAssetHash, managedId, matchesRule, matchesSearch, hiddenMatch, readAppearance, readProject, survivingCollection, mergeIndex, readIndex, readView, resourceKind, safeName, validPath, visibleResources, virtualCollectionPath, wouldCycle, type CollectionRecord, type Resource } from "../src/workspace-model.ts";

function resource(id:string,title:string,properties:Record<string,unknown>={},tags:string[]=[]):Resource {
  return {id,title,path:title+".md",kind:"note",extension:"md",created:1,modified:2,size:10,tags,properties,available:true,updated:1};
}
function folder(id:string,patch:Partial<CollectionRecord>={}):CollectionRecord {
  return {id,title:id,kind:"folder",members:[],related:[],query:defaultQuery(),view:defaultView(),archived:false,updated:1,...patch};
}
test("resource identity is independent from logical title and content hash",async()=>{
  const id="7a07304b-2040-4948-ae3f-7b7fdd00b02d";
  assert.equal(managedId(NOTE_ROOT+"/"+id+".md"),id);
  assert.equal(legacyId("Old folder/Note.md"),"legacy:Old folder/Note.md");
  const bytes=new TextEncoder().encode("same data");
  const hash=await contentHash(bytes.buffer);
  assert.equal(hash.length,64);
  assert.equal(await contentHash(bytes.buffer),hash);
  assert.notEqual(await contentHash(new TextEncoder().encode("other").buffer),hash);
  assert.equal(managedAssetHash(ASSET_ROOT+"/"+hash.slice(0,2)+"/"+hash+".png"),hash);
  assert.equal(managedId(ASSET_ROOT+"/"+hash.slice(0,2)+"/"+hash+".png"),"sha256:"+hash);
  assert.equal(managedId(ASSET_ROOT+"/"+hash.slice(0,2)+"/"+hash+"-"+id+".png"),"asset:"+id);
});
test("resource type and path validation",()=>{
  assert.equal(resourceKind("PNG"),"image");assert.equal(resourceKind("webm"),"video");
  assert.equal(resourceKind("opus"),"audio");assert.equal(resourceKind("pdf"),"pdf");
  assert.equal(resourceKind("canvas"),"other");
  assert.equal(safeName("../a:b?.png"),".._a_b_.png");
  for(const p of ["/outside","../escape","a/../b","a//b","a\\b",""])assert.equal(validPath(p),false);
  assert(validPath("笔记库/资料.md"));
});
test("multi-membership and dynamic rules select the same resource",()=>{
  const a=resource("a","Flight Manual",{status:"Ready",aircraft:"SR20"},["#flight/training"]);
  const b=resource("b","Exam notes",{status:"Draft"},["#exam"]);
  const c=resource("c","Other",{status:"Ready"},["#flight"]);
  const resources=[a,b,c];
  const library=folder("library",{members:["a"]});
  const training=folder("training",{kind:"project",members:["a"],query:{...defaultQuery(),tag:"flight",property:"status",value:"ready"}});
  assert.deepEqual(collectionResources(library,resources),[a]);
  assert.deepEqual(collectionResources(training,resources),[a,c]);
  assert.equal(matchesRule(a,{...defaultQuery(),text:"sr20",tag:"flight",property:"status",value:"Ready"}),true);
  assert.equal(matchesRule(b,{...defaultQuery(),tag:"flight"}),false);
});
test("folder cycles are rejected and independent view configs retained",()=>{
  const a=folder("a"),b=folder("b",{parent:"a"}),c=folder("c",{parent:"b"});
  assert(wouldCycle("a","c",[a,b,c]));assert(wouldCycle("b","b",[a,b,c]));assert(!wouldCycle("c","a",[a,b,c]));
  const v=readView({mode:"canvas",sort:"manual",pinned:["a","a"],positions:{a:{x:45,y:75},bad:{x:NaN,y:0}},scroll:90,session:["a"]});
  assert.equal(v.mode,"canvas");assert.deepEqual(v.pinned,["a"]);assert.deepEqual(v.positions,{a:{x:45,y:75}});assert.equal(v.scroll,90);
});
test("metadata merges independent edits and retains tombstones, rejects damaged input",()=>{
  const disk={...emptyIndex(),collections:[folder("A",{title:"Remote",updated:3}),folder("B")]};
  const local={...emptyIndex(),collections:[folder("A",{title:"Old",updated:2}),folder("C"),folder("B",{deleted:true,updated:4})]};
  const merged=mergeIndex(disk,local);
  assert.equal(merged.collections.find(c=>c.id==="A")?.title,"Remote");
  assert(merged.collections.find(c=>c.id==="B")?.deleted);
  assert(merged.collections.some(c=>c.id==="C"));
  assert.equal(readIndex(JSON.stringify(merged)).collections.length,3);
  assert.throws(()=>readIndex('{"version":2}'));
  assert.throws(()=>readIndex(JSON.stringify({...emptyIndex(),resources:[{id:"x",path:"../bad",updated:0}]})));
  assert.throws(()=>readIndex(JSON.stringify({...emptyIndex(),resources:[{id:"x",path:INDEX_PATH,updated:0}]})));
});
test("view filtering, pinning, manual ordering and groups",()=>{
  const a=resource("a","Note 10",{status:"Done"},["#tag"]),b=resource("b","Note 2",{status:"Todo"}),c=resource("c","Note 1");
  assert.deepEqual(visibleResources([a,b,c],defaultView()).map(r=>r.id),["c","b","a"]);
  assert.deepEqual(visibleResources([a,b,c],{...defaultView(),pinned:["a"]}).map(r=>r.id),["a","c","b"]);
  assert.deepEqual(visibleResources([a,b,c],{...defaultView(),sort:"manual",order:["b","a","c"]}).map(r=>r.id),["b","a","c"]);
  assert.deepEqual(visibleResources([a,b,c],{...defaultView(),filter:"done"}).map(r=>r.id),["a"]);
  assert.equal(groupKey(a,"status"),"Done");assert.equal(groupKey(a,"tag"),"#tag");assert.equal(groupKey(a,"type"),"note");
});
test("1k, 10k and 50k metadata-only resource sorting and filtering",()=>{
  for(const count of [1000,10000,50000]){
    const resources=Array.from({length:count},(_,i)=>resource("id"+i,"Note "+(count-i),{status:i%2===0?"Ready":"Draft"},["#topic/"+(i%5)]));
    const start=performance.now();
    const sorted=visibleResources(resources,defaultView());
    const filtered=collectionResources(folder("dynamic",{kind:"query",query:{...defaultQuery(),property:"status",value:"Ready"}}),resources);
    const elapsed=performance.now()-start;
    assert.equal(sorted.length,count);assert.equal(sorted[0]?.title,"Note 1");assert.equal(filtered.length,count/2);
    assert(elapsed<5000,"metadata-only operations exceeded five seconds");
    console.log("Workspace model "+count+" resources: "+elapsed.toFixed(1)+" ms (sort + query)");
  }
});

test("concurrent collection membership changes merge independently",()=>{
  const left=folder("shared",{members:["a","b"],membership:{a:{present:true,updated:1},b:{present:true,updated:3}},updated:3});
  const right=folder("shared",{members:["c"],membership:{a:{present:false,updated:4},c:{present:true,updated:4}},updated:4});
  const merged=mergeIndex({...emptyIndex(),collections:[left]},{...emptyIndex(),collections:[right]}).collections[0]!;
  assert.deepEqual(new Set(merged.members),new Set(["b","c"]));
  assert.equal(merged.membership?.a?.present,false);
});


test("advanced filters combine phrases, tags, property values, alternatives and exclusions",()=>{
  const a={...resource("a","Flight Manual",{status:"Ready",aliases:["SR20 handbook"]},["#flight/training"]),path:"Training/Manual.md",tasks:{done:1,total:2},modified:new Date(2026,11,2,12).getTime()};
  assert(matchesSearch(a,'"Flight Manual" AND #flight .status=ready ext:md folder:training has:task'));
  assert(matchesSearch(a,'unknown OR "SR20 handbook"'));
  assert(matchesSearch(a,'@2026-12-02 -#exam'));
  assert(!matchesSearch(a,'#flight -has:task'));
  assert(!matchesSearch(a,'unknown OR'));
  assert(!matchesSearch(a,'folder:/other'));
});
test("appearance and navigation preferences validate and survive serialization",()=>{
  assert.deepEqual(readAppearance({icon:"folder-open",color:"#127acf",hidden:true}),{icon:"folder-open",color:"#127acf",hidden:true});
  assert.deepEqual(readAppearance({icon:"<script>",color:"url(x)",hidden:1}),{icon:undefined,color:undefined,hidden:false});
  const v=readView({icon:"book",color:"#abcdef",navWidth:900,previewLines:8,titleLines:0,shortcutIds:["a","a","b"],recentIds:["b","a"],group:"property",propertyKey:"status"});
  assert.equal(v.navWidth,500);assert.equal(v.previewLines,5);assert.equal(v.titleLines,1);
  assert.deepEqual(v.shortcutIds,["a","b"]);
  assert.deepEqual(readView(JSON.parse(JSON.stringify(v))),v);
});
test("hidden patterns respect literal punctuation and explicit visibility",()=>{
  const a=resource("a","Report (draft)"),b=resource("b","Report final");
  assert(hiddenMatch(a,"Report (draft)*"));
  assert(!hiddenMatch(b,"Report (draft)*"));
  assert(hiddenMatch({...b,hidden:true},""));
  assert.deepEqual(visibleResources([a,b],{...defaultView(),hiddenPattern:"*draft*"}).map(r=>r.id),["b"]);
  assert.equal(visibleResources([a,b],{...defaultView(),hiddenPattern:"*draft*",showHidden:true}).length,2);
});

test("project metadata defaults, validates and survives index roundtrip",()=>{
  const project=folder("project",{kind:"project",project:readProject({goal:"Learn",status:"active",due:"2027-01-20",tasks:[{id:"1",title:"Review",done:true},{id:"1",title:"duplicate"},{id:"2",title:""}],plan:"plan"})});
  const index=readIndex(JSON.stringify({...emptyIndex(),collections:[project,folder("legacy",{kind:"project"}),folder("folder")]}));
  assert.deepEqual(index.collections[0]?.project,project.project);
  assert.deepEqual(index.collections[1]?.project,{goal:"",status:"planned",due:"",tasks:[]});
  assert.equal(index.collections[2]?.project,undefined);
  assert.equal(readProject({due:"2026-02-30",status:"invalid"}).due,"");
});
test("deleted logical scope resolves nearest live ancestor, unrelated and surviving children stay",()=>{
  const rows=[folder("parent"),folder("removed",{parent:"parent",deleted:true}),folder("nested",{parent:"removed",deleted:true}),folder("child",{parent:"parent"}),folder("other")];
  const map=new Map(rows.map(c=>[c.id,c]));
  assert.equal(survivingCollection("nested",map),"parent");
  assert.equal(survivingCollection("removed",map),"parent");
  assert.equal(survivingCollection("child",map),"child");
  assert.equal(survivingCollection("other",map),"other");
  assert.equal(survivingCollection("missing",map),undefined);
});
test("independent background and foreground colors validate and survive roundtrip",()=>{
  const c=folder("a",{color:"#345678",backgroundColor:"#abcdef"});
  assert.deepEqual(readAppearance(c),{icon:undefined,color:"#345678",backgroundColor:"#abcdef",hidden:false});
  assert.equal(readAppearance({backgroundColor:"url(x)"}).backgroundColor,undefined);
  assert.equal(readIndex(JSON.stringify({...emptyIndex(),collections:[c]})).collections[0]?.backgroundColor,"#abcdef");
});

test("manual order preserves hidden siblings, unrelated groups and new IDs",()=>{
  assert.deepEqual(orderedIds(["a","b","c","new"],["b","a"]),["b","a","c","new"]);
  assert.deepEqual(replaceOrderSubset(["a","hidden","b","other","c"],["a","b","c"],"c","a",false),["c","hidden","a","other","b"]);
  assert.deepEqual(replaceOrderSubset(["a","other"],["a","b","c"],"c","a",false),["c","other","a","b"]);
  assert.equal(replaceOrderSubset(["a","b"],["a"],"a","b",true),undefined);
});
test("manual tag sorting keeps each nested subtree with its parent",()=>{
  const tags=["#a","#a/one","#a/two","#b","#b/one","#b/two","#c"];
  const parent=(tag:string)=>tag.includes("/")?tag.slice(0,tag.lastIndexOf("/")):"";
  assert.deepEqual(treeOrder(tags,t=>t,parent,["#b","#a","#a/two","#a/one"]),["#b","#b/one","#b/two","#a","#a/two","#a/one","#c"]);
  const view=readView({...defaultView(),navOrder:["#b","#a","#a/two"],order:["c","a"]});
  assert.deepEqual(view.navOrder,["#b","#a","#a/two"]);assert.deepEqual(view.order,["c","a"]);
});

test("virtual row heights reserve all configured lines, metadata, thumbnail and padding",()=>{
  const view={...defaultView(),titleLines:2,previewLines:5};
  for(const m of [{title:19,preview:17,meta:18,control:28},{title:28,preview:25,meta:25,control:32}]){
    assert(resourceRowHeight("summary",view,m)>=2*m.title+5*m.preview+m.meta+20);
    assert(resourceRowHeight("cards",view,m)>=88+2*m.title+5*m.preview+m.meta+25);
    assert(resourceRowHeight("gallery",view,m)>=96+2*m.title+25);
    assert.equal(resourceRowHeight("list",view,m,true),resourceRowHeight("list",view,m));
    assert(resourceRowHeight("timeline",view,m)>=2*m.title+m.meta+20);
  }
  const compact={...defaultView(),previewLines:2};
  assert(resourceRowHeight("summary",compact,{title:18,preview:17,meta:17,control:28})>=75);
});
test("logical resource archive roundtrip preserves identity and membership independently",()=>{
  const r={...resource("note-id","Note"),archived:true};
  const c=folder("group",{members:["note-id"]});
  const index=readIndex(JSON.stringify({...emptyIndex(),resources:[r],collections:[c]}));
  assert.equal(index.resources[0]?.archived,true);
  assert.equal(index.resources[0]?.path,r.path);
  assert.deepEqual(index.collections[0]?.members,["note-id"]);
  const restored=mergeIndex(index,{...emptyIndex(),resources:[{...r,archived:false,updated:2}]});
  assert.equal(restored.resources[0]?.archived,false);
  assert.deepEqual(restored.collections[0]?.members,["note-id"]);
  assert.equal(readIndex(JSON.stringify({...emptyIndex(),resources:[resource("old","Old")]})).resources[0]?.archived,false);
});

test("toolbar preferences validate IDs, preserve explicit empty lists and default older settings",()=>{
  assert.deepEqual(readToolbar(undefined),defaultToolbar);
  assert.deepEqual(readToolbar({nav:[],list:["view","view","unknown",23,"add"]}),{nav:[],list:["view","add"]});
  assert.deepEqual(readToolbar({nav:["calendar"],list:null}),{nav:["calendar"],list:defaultToolbar.list});
  const x=readToolbar(undefined);x.nav.length=0;assert(defaultToolbar.nav.length>0);
});
test("toolbar partition is exhaustive, never repeats a command and reserves overflow",()=>{
  for(const available of [NAV_ACTIONS,LIST_ACTIONS]){
    for(let mask=0;mask<1<<available.length;mask++){
      const pinned=available.filter((_,i)=>mask>>i&1);
      for(let cap=1;cap<10;cap++){
        const {external,overflow}=partitionToolbar(available,pinned,cap);
        assert.equal(new Set([...external,...overflow]).size,available.length);
        assert.equal(external.length+overflow.length,available.length);
        assert(external.every(id=>pinned.includes(id)));
        assert(external.length+(overflow.length?1:0)<=cap);
        assert.deepEqual(overflow,available.filter(id=>!external.includes(id)));
      }
    }
  }
});

test("virtual document location follows opening membership without exposing storage paths",()=>{
  const file={...resource("doc","Document"),path:"Private/physical/hash.pdf",kind:"pdf" as const,extension:"pdf"};
  const parent=resource("note","Flight notes");
  const root=folder("project",{title:"Project"}),sub=folder("sub",{title:"Subfolder",parent:root.id,members:[file.id,parent.id]}),other=folder("other",{title:"Other",members:[file.id]});
  assert.deepEqual(virtualCollectionPath(file,[root,sub,other],sub.id),["Project","Subfolder"]);
  assert.deepEqual(virtualCollectionPath(file,[root,sub,other],other.id),["Other"]);
  assert.deepEqual(virtualCollectionPath(file,[root,{...sub,members:[parent.id]}],sub.id,[parent]),["Project","Subfolder","Flight notes"]);
  assert.deepEqual(virtualCollectionPath(file,[root,{...sub,deleted:true}],sub.id),[]);
});
