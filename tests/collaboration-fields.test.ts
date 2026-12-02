import test from "node:test";
import assert from "node:assert/strict";
import {DecoratorDocument,normalizeField,sameField} from "../src/collaboration-fields.ts";
const cell=(value:string)=>({type:"tableCell",children:value?[{type:"text",value}]:[]});
const row=(...values:string[])=>({type:"tableRow",children:values.map(cell)});
const table=(...rows:ReturnType<typeof row>[])=>({__mdastNode:{type:"table",children:rows}});
const clone=(v:any)=>structuredClone(v);
const canonical=(v:unknown)=>normalizeField(v);
function peers(type:string,base:any){const a=new DecoratorDocument(type,base),b=new DecoratorDocument(type,base);return {a,b,merge:(aa:Uint8Array,bb:Uint8Array)=>{a.apply(bb);b.apply(aa);assert.deepEqual(canonical(a.value()),canonical(b.value()));}};}
test("decorator text uses deterministic Yjs seeds and merges same-position code edits",()=>{
  const {a,b,merge}=peers("codeblock",{__code:"alpha 😀 omega",__language:"js",__meta:""});
  const av=a.value(),bv=b.value();
  const ua=a.patch(av,{...av,__code:"alpha LEFT 😀 omega"}),ub=b.patch(bv,{...bv,__code:"alpha RIGHT 😀 omega",__language:"ts"});
  merge(ua,ub);const result=a.value();
  assert.match(result.__code as string,/LEFT/);assert.match(result.__code as string,/RIGHT/);assert.match(result.__code as string,/😀/);
  assert.equal(result.__language,"ts");
  // Replay into a third freshly seeded document; seed structs are identical.
  const c=new DecoratorDocument("codeblock",{__code:"alpha 😀 omega",__language:"js",__meta:""});
  c.apply(ub);c.apply(ua);assert.deepEqual(c.value(),result);a.destroy();b.destroy();c.destroy();
});
test("table cells retain concurrent text and marks, independent cells, and row/column insertions",()=>{
  const {a,b,merge}=peers("table",table(row("alpha center omega","second"),row("third","fourth")));
  let av:any=a.value(),bv:any=b.value(),an=clone(av),bn=clone(bv);
  an.__mdastNode.children[0].children[0].children[0].value="alpha LEFT center omega";
  bn.__mdastNode.children[0].children[0].children[0].value="alpha RIGHT center omega";
  bn.__mdastNode.children[1].children[1].children[0].value="fourth edit";
  merge(a.patch(av,an),b.patch(bv,bn));
  const contents=(model:DecoratorDocument,r:number,c:number)=>(model.value() as any).__mdastNode.children[r].children[c].children;
  const merged=contents(a,0,0)[0].value;assert(merged.includes("LEFT")&&merged.includes("RIGHT"));assert.equal(contents(a,1,1)[0].value,"fourth edit");
  av=a.value();bv=b.value();an=clone(av);bn=clone(bv);
  an.__mdastNode.children[0].children[0].children=[{type:"strong",children:contents(a,0,0)}];
  bn.__mdastNode.children[0].children[0].children[0].value+=" additional";
  merge(a.patch(av,an),b.patch(bv,bn));
  const rich=JSON.stringify(contents(a,0,0));assert(rich.includes("strong")&&rich.includes("additional")&&rich.includes("LEFT")&&rich.includes("RIGHT"));
  av=a.value();bv=b.value();an=clone(av);bn=clone(bv);
  an.__mdastNode.children.splice(1,0,row("new row one","new row two"));
  bn.__mdastNode.children.forEach((r:any,i:number)=>r.children.splice(1,0,cell("new column "+i)));
  merge(a.patch(av,an),b.patch(bv,bn));
  const result:any=a.value();assert.equal(result.__mdastNode.children.length,3);assert(result.__mdastNode.children.every((r:any)=>r.children.length===3));
  assert(JSON.stringify(result).includes("new row one"));assert(JSON.stringify(result).includes("new column 0"));
  assert.equal(contents(a,1,1).length,0,"concurrent row/column intersection is empty");
  a.destroy();b.destroy();
});
test("decorator properties merge independent metadata fields and character edits",()=>{
  const {a,b,merge}=peers("image",{__altText:"illustration",__title:"title",__width:100,__height:80,__rest:[]});
  const av=a.value(),bv=b.value();merge(a.patch(av,{...av,__altText:"left illustration",__width:200}),b.patch(bv,{...bv,__altText:"illustration right",__height:160}));
  assert.deepEqual(a.value(),{__altText:"left illustration right",__height:160,__rest:[],__title:"title",__width:200});
  a.destroy();b.destroy();
});

test("nested editor updates based on an older visible snapshot preserve concurrent inserts and support local undo",()=>{
  const {a,b}=peers("codeblock",{__code:"center",__language:"js"});
  const original=a.snapshot(),old=b.value(),remote=b.patch(old,{...old,__code:"remote center"});
  a.apply(remote);
  const local=a.patchNested(original,"code","center","center local",undefined,undefined,12345);
  b.apply(local.update);
  assert.equal(a.codeValue(),"remote center local");
  assert.equal(b.codeValue(),"remote center local");
  const undone=a.undoChange();assert(undone);b.apply(undone);
  assert.equal(a.codeValue(),"remote center");assert.equal(b.codeValue(),"remote center");
  const redo=a.undoChange(true);assert(redo);b.apply(redo);
  assert.equal(b.codeValue(),"remote center local");
  a.destroy();b.destroy();
});
