import {test} from "node:test";
import assert from "node:assert/strict";
import {createEditor,$getRoot,$createParagraphNode,$createTextNode,ElementNode} from "lexical";
import {makeDraftBridge} from "../src/collaboration-draft.ts";

test("draft reconciliation walks siblings once and preserves unchanged block identities",()=>{
  const editor=createEditor({onError(error){throw error;}});
  const parse=(parent:ElementNode,value:string)=>{
    for(const line of value.split("\n"))parent.append($createParagraphNode().append($createTextNode(line)));
  };
  const read=()=>editor.getEditorState().read(()=>$getRoot().getChildren().map(n=>n.getTextContent()).join("\n"));
  const keys=()=>editor.getEditorState().read(()=>$getRoot().getChildrenKeys());
  const lines=Array.from({length:1000},(_,i)=>"line "+i);
  const before=lines.join("\n");
  editor.update(()=>parse($getRoot(),before),{discrete:true});
  const original=keys();
  lines.splice(5,1,"edited");
  lines.splice(15,0,"added");
  lines.splice(25,1);
  const after=lines.join("\n");
  const bridge=makeDraftBridge(editor,read,parse);
  const lookup=ElementNode.prototype.getChildAtIndex;
  let indexed=0;
  ElementNode.prototype.getChildAtIndex=function(index){if(index>=50&&index<this.getChildrenSize()-50)indexed++;return lookup.call(this,index);};
  try{assert.equal(bridge.patch(before,after,true),after);}
  finally{ElementNode.prototype.getChildAtIndex=lookup;}
  assert.equal(keys()[5],original[5]);
  assert.equal(keys()[16],original[15]);
  assert.equal(keys().at(-1),original.at(-1));
  assert(indexed<20,"avoid per-row linked-list scans: "+indexed);
});
