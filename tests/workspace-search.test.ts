import {test} from "node:test";
import assert from "node:assert/strict";
import {searchTerms,searchBody,searchDocument,isStorageIdentifier} from "../src/workspace-search-model.ts";
test("logical search uses title, aliases, tags, virtual folders and note prose",()=>{
  const body=searchBody("---\ncompressed-id: 11111111-2222-3333-4444-555555555555\ntitle: Flight\n---\n\n航行训练 marker [[Compressed Workspace/notes/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee|Logical link]]");
  const doc={title:"航空训练记录",aliases:["Flight log"],tags:["#flight/training","#notes"],folder:"Virtual Research / School",content:body};
  const hit=(query:string,mode:"all"|"title"|"content"="all")=>searchDocument(doc,searchTerms(query,mode));
  assert(hit("航空"));
  assert(hit('title:"Flight log"'));
  assert(hit("content:航行"));
  assert(hit("tag:flight"));
  assert(hit('folder:"Virtual Research" content:marker -tag:obsolete'));
  assert(!hit("tag:train"));
  assert(!hit("content:marker -tag:flight"));
  assert(!hit("11111111-2222-3333-4444-555555555555"));
  assert(!hit("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"));
  assert(hit("Logical link"));
  assert(!hit("marker","title"));
  assert(!hit("航空","content"));
});

test("managed link text resolves logical titles rather than storage filenames",()=>{
  const id="11111111-2222-3333-4444-555555555555",hash="a".repeat(64),path="Compressed Workspace/notes/"+id,asset="Compressed Workspace/assets/"+hash+".png";
  assert(isStorageIdentifier(id+".md"));
  assert(isStorageIdentifier(asset));
  const aliases=new Map([[id,"Flight note"],[path,"Flight note"],[asset,"Diagram"]]);
  const body=searchBody("marker [[ "+id+" ]] ![["+asset+"]] [caption](Compressed%20Workspace/notes/"+id+".md) "+id,key=>aliases.get(key));
  assert(body.includes("Flight note"));
  assert(body.includes("Diagram"));
  assert(body.includes("caption"));
  assert(!body.includes(id));
  assert(!body.includes(hash));
});
