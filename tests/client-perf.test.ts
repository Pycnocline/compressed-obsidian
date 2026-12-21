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
});
