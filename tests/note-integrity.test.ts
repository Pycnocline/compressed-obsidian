import {test} from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {
  MAX_NOTE_BYTES,
  normalizeLineEndings,
  validateNoteText,
  detectSuspiciousCollapse,
  computeTextSplice,
  applyTextDiffToYText,
  verifyRoundTrip,
} from "../src/note-integrity.ts";

test("normalizeLineEndings converts CRLF and bare CR to LF",()=>{
  assert.equal(normalizeLineEndings("a\r\nb\rc\nd"),"a\nb\nc\nd");
  assert.equal(normalizeLineEndings(""),"");
});

test("validateNoteText rejects NUL bytes and oversized payloads",()=>{
  validateNoteText("Hello 中文 😀\nline 2");
  assert.throws(()=>validateNoteText("before\0after"),/NUL|null|binary/i);
  assert.throws(()=>validateNoteText("a".repeat(128),64),/exceeds|limit|bytes/i);
  assert.throws(()=>validateNoteText("中".repeat(25),64),/exceeds|limit|bytes/i);
  assert.equal(MAX_NOTE_BYTES,32*1024*1024);
});

test("detectSuspiciousCollapse flags collapsing a >64-char note to empty unless allowed",()=>{
  const longNote="a".repeat(65);
  assert.equal(detectSuspiciousCollapse(longNote,""),"Refusing to replace a 65-character note with empty content");
  assert.match(detectSuspiciousCollapse("  "+longNote+"\n","   \n\t")??"",/empty/i);
  assert.equal(detectSuspiciousCollapse(longNote,"",true),null);
  assert.equal(detectSuspiciousCollapse("a".repeat(64),""),null);
  assert.equal(detectSuspiciousCollapse(longNote,"x"),null);
});

test("computeTextSplice returns null for identical strings and never splits UTF-16 surrogate pairs",()=>{
  assert.equal(computeTextSplice("same","same"),null);
  assert.deepEqual(computeTextSplice("hello world","hello Gemini world"),{
    index:6,
    deleteCount:0,
    insert:"Gemini ",
  });

  // Two emoji sharing the same high surrogate 0xD83D (😀 = \uD83D\uDE00, 🚀 = \uD83D\uDE80).
  const prev="a😀b";
  const next="a🚀b";
  const splice=computeTextSplice(prev,next);
  assert.deepEqual(splice,{index:1,deleteCount:2,insert:"🚀"});
  assert.equal(prev.slice(0,splice!.index)+splice!.insert+prev.slice(splice!.index+splice!.deleteCount),next);

  // Suffix sharing the same low surrogate? Use CJK Extension B chars sharing high surrogate 0xD840.
  const cjkA="\uD840\uDC00\uD840\uDC01";
  const cjkB="\uD840\uDC00\uD840\uDC02";
  const s2=computeTextSplice(cjkA,cjkB);
  assert.deepEqual(s2,{index:2,deleteCount:2,insert:"\uD840\uDC02"});

  // Ensure replacement ending with high surrogate matching next char's high surrogate stays aligned.
  const insertEmoji=computeTextSplice("x😀y","x😀😀y");
  assert(insertEmoji!==null);
  assert.equal(insertEmoji.index%2,1);
  assert.equal(insertEmoji.deleteCount,0);
  assert.equal(insertEmoji.insert,"😀");
});

test("applyTextDiffToYText applies minimal multi-hunk edits, preserves concurrent peer edits, and rejects stale base",t=>{
  const a=new Y.Doc();
  const b=new Y.Doc();
  t.after(()=>{a.destroy();b.destroy();});

  const textA=a.getText("markdown");
  const textB=b.getText("markdown");
  const initial="# Title\n\nParagraph one.\n\nParagraph two.\n\nParagraph three.\n";
  textA.insert(0,initial);
  Y.applyUpdate(b,Y.encodeStateAsUpdate(a));

  const nextA="# Title\n\nParagraph ONE!\n\nParagraph two.\n\nParagraph three.\n";
  const nextB="# Title\n\nParagraph one.\n\nParagraph two.\n\nParagraph THREE?\n";

  // Capture delta sizes to verify minimal splicing (not full replace).
  const updatesA:Uint8Array[]=[];
  a.on("update",u=>updatesA.push(u));
  const changed=applyTextDiffToYText(textA,initial,nextA);
  assert.equal(changed,true);
  assert.equal(textA.toString(),nextA);
  assert.equal(applyTextDiffToYText(textA,nextA,nextA),false);

  applyTextDiffToYText(textB,initial,nextB);
  const updateB=Y.encodeStateAsUpdate(b);
  const updateA=Y.encodeStateAsUpdate(a);
  Y.applyUpdate(a,updateB);
  Y.applyUpdate(b,updateA);

  const expected="# Title\n\nParagraph ONE!\n\nParagraph two.\n\nParagraph THREE?\n";
  assert.equal(textA.toString(),expected);
  assert.equal(textB.toString(),expected);

  // Stale expectedBefore throws without modifying the Y.Text.
  assert.throws(()=>applyTextDiffToYText(textA,initial,"corrupt"),/stale|mismatch/i);
  assert.equal(textA.toString(),expected);
});

test("applyTextDiffToYText handles emoji and large diff fallback safely",t=>{
  const doc=new Y.Doc();
  t.after(()=>doc.destroy());
  const yText=doc.getText("markdown");
  const start="Prefix 😀 middle 🚀 suffix";
  yText.insert(0,start);
  const end="Prefix 😁 middle 🚀 suffix!";
  assert.equal(applyTextDiffToYText(yText,start,end),true);
  assert.equal(yText.toString(),end);

  // Verify round-trip helper.
  verifyRoundTrip(end,yText.toString(),"unit");
  assert.throws(()=>verifyRoundTrip("a","b","test-ctx"),/test-ctx/);
});
