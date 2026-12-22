import {test} from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import {Awareness} from "y-protocols/awareness";
import {
  createEditor,
  $getRoot,
  $createParagraphNode,
  $createTextNode,
  DecoratorNode,
  COLLABORATION_TAG,
  SKIP_COLLAB_TAG,
  type LexicalEditor,
  type NodeKey,
  type SerializedLexicalNode,
} from "lexical";
import {HeadingNode,$createHeadingNode} from "@lexical/rich-text";
import {ListNode,ListItemNode,$createListNode,$createListItemNode} from "@lexical/list";
import {registerMarkdownShortcuts,HEADING,UNORDERED_LIST} from "@lexical/markdown";
import {createBinding,syncYjsChangesToLexical,type Provider} from "@lexical/yjs";
import {DecoratorBinding,decoratorExclusions} from "../src/collaboration-decorators.ts";
import {
  createSafeLexicalToYjsSync,
  flushCollaborationPendingUpdates,
  flushLocalPendingUpdates,
} from "../src/collaboration-sync.ts";

class TestBlockDecorator extends DecoratorNode<null>{
  __yaml:string;
  static getType():string{return "frontmatter";}
  static clone(node:TestBlockDecorator):TestBlockDecorator{return new TestBlockDecorator(node.__yaml,node.__key);}
  static importJSON(serialized:SerializedLexicalNode&{yaml?:string}):TestBlockDecorator{
    return new TestBlockDecorator(serialized.yaml??"");
  }
  constructor(yaml="",key?:NodeKey){super(key);this.__yaml=yaml;}
  isInline():boolean{return false;}
  createDOM():HTMLElement{return null as unknown as HTMLElement;}
  updateDOM():boolean{return false;}
  decorate():null{return null;}
  exportJSON():SerializedLexicalNode&{yaml:string}{return {...super.exportJSON(),yaml:this.__yaml};}
}

function dumpY(xmlText:Y.XmlText,indent=""):string{
  let out="";
  for(const part of xmlText.toDelta()){
    if(typeof part.insert==="string")out+=part.insert;
    else if(part.insert instanceof Y.XmlText){
      out+="\n"+indent+"<"+String(part.insert.getAttribute("__type"))+">"+dumpY(part.insert,indent+"  ");
    }else if(part.insert instanceof Y.XmlElement){
      out+="\n"+indent+"<"+String(part.insert.getAttribute("__type"))+"/>";
    }
  }
  return out;
}

function makeHarness(options?:{
  beforeListener?:(editor:LexicalEditor)=>void;
  withShortcuts?:boolean;
  withDecorator?:boolean;
}){
  const doc=new Y.Doc();
  const nodes=options?.withDecorator?[HeadingNode,ListNode,ListItemNode,TestBlockDecorator]:[HeadingNode,ListNode,ListItemNode];
  const editor=createEditor({nodes,onError(error){throw error;}});
  const awareness=new Awareness(doc);
  const provider:Provider={awareness:awareness as unknown as Provider["awareness"],connect(){},disconnect(){},on(){},off(){}};
  const binding=createBinding(editor,provider,"test",doc,new Map([["test",doc]]),decoratorExclusions(editor));
  const shared=binding.root.getSharedType();
  const decorators=new DecoratorBinding(binding);
  const syncToYjs=createSafeLexicalToYjsSync(binding,provider);

  if(options?.withShortcuts)registerMarkdownShortcuts(editor,[HEADING,UNORDERED_LIST]);
  options?.beforeListener?.(editor);

  let disposed=false;
  let projectQueued=false;
  const scheduleDecoratorProject=()=>{
    if(projectQueued||disposed)return;
    projectQueued=true;
    queueMicrotask(()=>{
      projectQueued=false;
      if(!disposed)decorators.project(false);
    });
  };
  const observer=(events:Y.YEvent<Y.XmlText>[],transaction:Y.Transaction)=>{
    if(transaction.origin===binding)return;
    flushLocalPendingUpdates(editor);
    syncYjsChangesToLexical(binding,provider,events,transaction.origin instanceof Y.UndoManager,()=>{});
  };
  shared.observeDeep(observer);
  let afterTxProjects=0;
  const afterTransaction=(transaction:Y.Transaction)=>{
    if(transaction.origin===binding)return;
    const sharedChanged=transaction.changedParentTypes.has(shared);
    const decoratorsChanged=decorators.hasTransactionChanges(transaction);
    if(!sharedChanged&&!decoratorsChanged)return;
    afterTxProjects++;
    decorators.project(sharedChanged);
    flushCollaborationPendingUpdates(editor);
  };
  doc.on("afterTransaction",afterTransaction);
  const unlisten=editor.registerUpdateListener(({prevEditorState,editorState,dirtyLeaves,dirtyElements,normalizedNodes,tags})=>{
    if(tags.has(SKIP_COLLAB_TAG)||disposed)return;
    let decoratorDirty=false;
    doc.transact(()=>{
      syncToYjs(prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
      decoratorDirty=decorators.capture(prevEditorState,editorState,tags,dirtyLeaves);
    },binding);
    if(decoratorDirty)scheduleDecoratorProject();
  });

  const dispose=()=>{
    disposed=true;
    doc.off("afterTransaction",afterTransaction);
    shared.unobserveDeep(observer);
    unlisten();
    decorators.dispose();
    awareness.destroy();
    doc.destroy();
  };
  return {doc,editor,provider,binding,shared,decorators,syncToYjs,getAfterTxProjects:()=>afterTxProjects,dispose};
}

const waitMicrotasks=()=>new Promise<void>(resolve=>queueMicrotask(()=>queueMicrotask(resolve)));

test("markdown shortcuts for heading and list stay aligned despite projections, decorator projections, and remote edits",async()=>{
  const h=makeHarness({withShortcuts:true,withDecorator:true});
  try{
    const projections=h.doc.getMap<number>("compressed-markdown-projections-v1");
    h.editor.update(()=>{
      $getRoot().append(new TestBlockDecorator("title: 遂宁转场"));
      const p=$createParagraphNode().append($createTextNode("line 136"));
      $getRoot().append(p);
    },{discrete:true});
    await waitMicrotasks();

    // Type "## " character by character while projection hashes write and decorator project() runs.
    h.editor.update(()=>{const p=$createParagraphNode();$getRoot().append(p);p.select();},{discrete:true});
    for(const ch of ["#","#"," "]){
      h.editor.update(()=>{
        const p=$getRoot().getLastChild() as ReturnType<typeof $createParagraphNode>;
        const t=p.getFirstChild();
        if(t){t.setTextContent(t.getTextContent()+ch);t.selectEnd();}
        else{const nt=$createTextNode(ch);p.append(nt);nt.selectEnd();}
      },{discrete:true});
    }
    const beforeProj=h.getAfterTxProjects();
    h.doc.transact(()=>{projections.set("hash-1",Date.now());},Symbol("projection"));
    h.decorators.project(false);
    assert.equal(h.getAfterTxProjects(),beforeProj,"projection map updates must not trigger afterTransaction decorator projection");

    // IME composition sequence matching the corrupted note (执行 -> delete -> 遂宁).
    for(const text of ["\u200b","z","zh","zhi","执行","执行","","\u200b","s","su","遂宁","遂宁"]){
      h.editor.update(()=>{
        const heading=$getRoot().getLastChild() as ReturnType<typeof $createHeadingNode>;
        const first=heading.getFirstChild();
        if(!text){if(first)first.remove();}
        else if(first)first.setTextContent(text);
        else heading.append($createTextNode(text));
      },{discrete:true});
    }

    // Trigger non-discrete heading replacement directly and call decorators.project(false) before microtask flush.
    h.editor.update(()=>{
      const p=$createParagraphNode().append($createTextNode("- "));
      $getRoot().append(p);
    },{discrete:true});
    h.editor.update(()=>{
      const p=$getRoot().getLastChild()!;
      const ul=$createListNode("bullet");
      ul.append($createListItemNode());
      p.replace(ul);
    });
    h.decorators.project(false);

    // Apply a remote update to an earlier block while typing inside the list.
    const peer=new Y.Doc();
    try{
      Y.applyUpdate(peer,Y.encodeStateAsUpdate(h.doc));
      const peerRoot=peer.get("root",Y.XmlText);
      const para=(peerRoot.toDelta().find(part=>part.insert instanceof Y.XmlText&&(part.insert.getAttribute("__type")==="paragraph"))?.insert as Y.XmlText);
      assert(para,"expected paragraph in peer Yjs doc");
      peer.transact(()=>{para.insert(para.length," remote");});
      Y.applyUpdate(h.doc,Y.encodeStateAsUpdate(peer,Y.encodeStateVector(h.doc)),"remote");
    }finally{
      peer.destroy();
    }

    for(const text of ["\u200b","z","zh","执行进场程序"]){
      h.editor.update(()=>{
        const ul=$getRoot().getLastChild() as ReturnType<typeof $createListNode>;
        const li=ul.getFirstChild() as ReturnType<typeof $createListItemNode>;
        const first=li.getFirstChild();
        if(first)first.setTextContent(text);
        else li.append($createTextNode(text));
      },{discrete:true});
    }
    h.editor.update(()=>{
      const ul=$getRoot().getLastChild() as ReturnType<typeof $createListNode>;
      ul.append($createListItemNode().append($createTextNode("第二项")));
    },{discrete:true});
    await waitMicrotasks();

    const dumped=dumpY(h.shared);
    assert.equal(
      dumped,
      "\n<frontmatter/>\n<paragraph>line 136 remote\n<heading>遂宁\n<list>\n  <listitem>执行进场程序\n  <listitem>第二项"
    );
    const lexical=h.editor.getEditorState().read(()=>$getRoot().getChildren().map(n=>n.getType()+":"+n.getTextContent()));
    assert.deepEqual(lexical,["frontmatter:","paragraph:line 136 remote","heading:遂宁","list:执行进场程序\n\n第二项"]);
  }finally{
    h.dispose();
  }
});

test("decorator insertion with earlier trailing-paragraph listener does not swallow paragraph into Yjs",async()=>{
  const h=makeHarness({
    withDecorator:true,
    beforeListener(editor){
      editor.registerUpdateListener(({dirtyElements,dirtyLeaves,editorState})=>{
        if(!dirtyElements.size&&!dirtyLeaves.size)return;
        editorState.read(()=>{
          if($getRoot().getLastChild() instanceof TestBlockDecorator){
            editor.update(()=>{$getRoot().append($createParagraphNode());},{discrete:true});
          }
        });
      });
    },
  });
  try{
    h.editor.update(()=>{$getRoot().append(new TestBlockDecorator("title: test"));},{discrete:true});
    await waitMicrotasks();
    h.editor.update(()=>{$getRoot().getLastChild()!.append($createTextNode("after table"));},{discrete:true});
    await waitMicrotasks();

    assert.equal(dumpY(h.shared),"\n<frontmatter/>\n<paragraph>after table");
    const lexical=h.editor.getEditorState().read(()=>$getRoot().getChildren().map(n=>n.getType()+":"+n.getTextContent()));
    assert.deepEqual(lexical,["frontmatter:","paragraph:after table"]);
  }finally{
    h.dispose();
  }
});

test("remote Yjs update flushes pending non-discrete local append so neither edit is lost",async()=>{
  const h=makeHarness();
  const peer=new Y.Doc();
  try{
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("hello")));},{discrete:true});
    Y.applyUpdate(peer,Y.encodeStateAsUpdate(h.doc));

    // Pending non-discrete local append (like Enter creating a new paragraph).
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("new")));});

    // Remote peer edits the first paragraph before microtask commits.
    const peerPara=peer.get("root",Y.XmlText).toDelta()[0]!.insert as Y.XmlText;
    peer.transact(()=>{peerPara.insert(peerPara.length," world");});
    Y.applyUpdate(h.doc,Y.encodeStateAsUpdate(peer,Y.encodeStateVector(h.doc)),"remote");

    // Subsequent local edits in the appended paragraph.
    for(const value of ["new1","new12","new123"]){
      h.editor.update(()=>{$getRoot().getLastChild()!.getFirstChild()!.setTextContent(value);},{discrete:true});
    }
    await waitMicrotasks();

    assert.equal(dumpY(h.shared),"\n<paragraph>hello world\n<paragraph>new123");
    const lexical=h.editor.getEditorState().read(()=>$getRoot().getChildren().map(n=>n.getTextContent()));
    assert.deepEqual(lexical,["hello world","new123"]);
  }finally{
    peer.destroy();
    h.dispose();
  }
});

test("local edit immediately following a remote Yjs update in the same tick syncs cleanly",async()=>{
  const h=makeHarness();
  const peer=new Y.Doc();
  try{
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("start")));},{discrete:true});
    Y.applyUpdate(peer,Y.encodeStateAsUpdate(h.doc));

    const peerPara=peer.get("root",Y.XmlText).toDelta()[0]!.insert as Y.XmlText;
    peer.transact(()=>{peerPara.insert(peerPara.length," remote");});
    Y.applyUpdate(h.doc,Y.encodeStateAsUpdate(peer,Y.encodeStateVector(h.doc)),"remote");

    // Same-tick local update must not inherit COLLABORATION_TAG from the remote update.
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("local after remote")));});
    await waitMicrotasks();

    assert.equal(dumpY(h.shared),"\n<paragraph>start remote\n<paragraph>local after remote");
  }finally{
    peer.destroy();
    h.dispose();
  }
});

test("safe sync recovers from desynced CollabElementNode replacements (Recovery Step 1)",()=>{
  const h=makeHarness();
  try{
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("line 136")));},{discrete:true});

    // Force missed "## " -> heading replacement via SKIP_COLLAB_TAG.
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("## ")));},{discrete:true});
    h.editor.update(()=>{
      const p=$getRoot().getLastChild()!;
      p.replace($createHeadingNode("h2"));
    },{tag:SKIP_COLLAB_TAG,discrete:true});

    for(const text of ["遂","遂宁","遂宁","遂宁","遂宁"]){
      h.editor.update(()=>{
        const heading=$getRoot().getLastChild() as ReturnType<typeof $createHeadingNode>;
        const first=heading.getFirstChild();
        if(first)first.setTextContent(text);
        else heading.append($createTextNode(text));
      },{discrete:true});
    }

    // Force missed "- " -> list replacement via COLLABORATION_TAG.
    h.editor.update(()=>{$getRoot().append($createParagraphNode().append($createTextNode("- ")));},{discrete:true});
    h.editor.update(()=>{
      const p=$getRoot().getLastChild()!;
      const ul=$createListNode("bullet");
      ul.append($createListItemNode());
      p.replace(ul);
    },{tag:COLLABORATION_TAG,discrete:true});

    // Also force a missed append via SKIP_COLLAB_TAG.
    h.editor.update(()=>{
      const ul=$getRoot().getLastChild() as ReturnType<typeof $createListNode>;
      ul.append($createListItemNode().append($createTextNode("第二项")));
    },{tag:SKIP_COLLAB_TAG,discrete:true});

    for(let i=0;i<5;i++){
      h.editor.update(()=>{
        const ul=$getRoot().getLastChild() as ReturnType<typeof $createListNode>;
        const li=ul.getFirstChild() as ReturnType<typeof $createListItemNode>;
        const first=li.getFirstChild();
        if(first)first.setTextContent("执行进场程序");
        else li.append($createTextNode("执行进场程序"));
      },{discrete:true});
    }

    assert.equal(
      dumpY(h.shared),
      "\n<paragraph>line 136\n<heading>遂宁\n<list>\n  <listitem>执行进场程序\n  <listitem>第二项"
    );
  }finally{
    h.dispose();
  }
});

test("safe sync prunes misaligned stale nodes and preserves aligned siblings (Recovery Step 2)",()=>{
  const doc=new Y.Doc();
  const editor=createEditor({nodes:[HeadingNode,ListNode,ListItemNode],onError(error){throw error;}});
  const awareness=new Awareness(doc);
  const provider:Provider={awareness:awareness as unknown as Provider["awareness"],connect(){},disconnect(){},on(){},off(){}};
  const binding=createBinding(editor,provider,"test",doc,new Map([["test",doc]]));
  const shared=binding.root.getSharedType();
  const syncToYjs=createSafeLexicalToYjsSync(binding,provider);

  const warnings:string[]=[];
  const origWarn=console.warn;
  console.warn=(...args:unknown[])=>{warnings.push(args.join(" "));};
  try{
    editor.registerUpdateListener(({prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags})=>{
      if(tags.has(SKIP_COLLAB_TAG))return;
      doc.transact(()=>{
        syncToYjs(prevEditorState,editorState,dirtyElements,dirtyLeaves,normalizedNodes,tags);
      },binding);
    });

    editor.update(()=>{
      $getRoot().append(
        $createParagraphNode().append($createTextNode("keep me")),
        $createParagraphNode().append($createTextNode("## "))
      );
    },{discrete:true});

    const keepBefore=shared.toDelta()[0]!.insert as Y.XmlText;

    // Directly corrupt binding.root's second child key so it mismatches both prevEditorState and lastSyncedState.
    editor.update(()=>{
      const p=$getRoot().getLastChild()!;
      const heading=$createHeadingNode("h2").append($createTextNode("遂宁"));
      p.replace(heading);
    },{tag:SKIP_COLLAB_TAG,discrete:true});
    const bindingRootChildren=(binding.root as unknown as {_children:{_key:string}[]})._children;
    bindingRootChildren[1]!._key="dead-key-mismatch";

    // Subsequent edits must heal immediately without duplicating or recreating the intact first paragraph.
    for(const text of ["遂","遂宁","遂宁1","遂宁"]){
      editor.update(()=>{
        const heading=$getRoot().getLastChild() as ReturnType<typeof $createHeadingNode>;
        heading.getFirstChild()!.setTextContent(text);
      },{discrete:true});
    }

    assert.equal(dumpY(shared),"\n<paragraph>keep me\n<heading>遂宁");
    assert.equal(shared.toDelta()[0]!.insert,keepBefore,"aligned sibling CRDT node must be preserved");
    assert(warnings.some(w=>w.includes("recovered desynced Yjs tree")));
  }finally{
    console.warn=origWarn;
    awareness.destroy();
    doc.destroy();
  }
});
