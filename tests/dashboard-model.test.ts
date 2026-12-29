import test from "node:test";
import assert from "node:assert/strict";
import {readCards,moveCard,defaultCards,dayKey} from "../src/dashboard-model.ts";
test("Dashboard cards preserve order, custom labels and wide layout",()=>{
  const cards=readCards(defaultCards);
  assert.equal(cards.length,defaultCards.length);
  assert.notEqual(cards,defaultCards);
  const command={id:"extra",kind:"command",target:"example:open",title:"Custom",wide:true} as const;
  const configured=readCards([...cards,command,{...command,title:"Duplicate"},{id:"invalid",kind:"command",target:""},{id:"invalid2",kind:"unknown"}]);
  assert.equal(configured.length,cards.length+1);
  assert.deepEqual(configured.at(-1),command);
  const moved=moveCard(configured,"extra",-1);
  assert.equal(moved.at(-2)?.id,"extra");assert.equal(configured.at(-1)?.id,"extra");
  assert.deepEqual(readCards([]),[]);
});
test("Daily keys use local calendar dates rather than UTC dates",()=>{
  assert.equal(dayKey(new Date(2034,0,2,23,59)),"2034-01-02");
});
test("Dashboard accepts gemini card kind without requiring a target",()=>{
  const cards=readCards([{id:"ai",kind:"gemini",title:"",target:"",wide:false}]);
  assert.deepEqual(cards,[{id:"ai",kind:"gemini",title:"",target:"",wide:false}]);
});
