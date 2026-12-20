import { useLayoutEffect, useEffect, useRef } from "react";
import { EditorState, Compartment,Transaction,type ChangeSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {diffChars} from "diff";
import {decoratorBindingFor,type NestedSnapshot} from "./collaboration-decorators";
import { basicSetup } from "codemirror";
import { languages } from "@codemirror/language-data";
import { $getNodeByKey, $getSelection, $setSelection, SKIP_DOM_SELECTION_TAG } from "lexical";
import { useCodeBlockEditorContext, usePublisher, useCellValue, editorInFocus$, readOnly$, $isCodeBlockNode, type CodeBlockEditorProps } from "@mdxeditor/editor";
import { EditorChoice } from "./editor-choice";
import { EditorIcon } from "./editor-icons";
import { tr } from "./settings";

const languageChoices = [
  ["", "Plain text", "纯文本"], ["bash","Shell","Shell"], ["css","CSS","CSS"],
  ["html","HTML","HTML"], ["js","JavaScript","JavaScript"], ["json","JSON","JSON"],
  ["md","Markdown","Markdown"], ["py","Python","Python"], ["ts","TypeScript","TypeScript"],
  ["yaml","YAML","YAML"], ["cpp","C++","C++"], ["java","Java","Java"],
  ["go","Go","Go"], ["rs","Rust","Rust"], ["sql","SQL","SQL"]
] as const;
const codeTheme = EditorView.theme({
  "&": {backgroundColor: "transparent", color: "var(--code-normal)", fontSize: "var(--code-size, 0.9em)"},
  ".cm-content, .cm-gutters": {fontFamily: "var(--font-monospace)", lineHeight: "1.55"},
  ".cm-content": {padding: "8px 0"},
  ".cm-line": {padding: "0 10px"},
  ".cm-scroller": {fontFamily: "var(--font-monospace)", overflowX: "auto", overflowY: "hidden"},
  ".cm-gutters": {backgroundColor: "transparent", color: "var(--text-faint)", borderRight: "1px solid var(--background-modifier-border)"},
  ".cm-activeLine, .cm-activeLineGutter": {backgroundColor: "var(--background-modifier-hover)"},
  ".cm-cursor, .cm-dropCursor": {borderLeftColor: "var(--text-accent)"},
  "&.cm-focused": {outline: "none"},
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {background: "var(--text-selection)"}
});

export function NativeCodeBlock({ language, code, nodeKey, focusEmitter }: CodeBlockEditorProps) {
  const { parentEditor, lexicalNode } = useCodeBlockEditorContext();
  const readOnly = useCellValue(readOnly$);
  const setInFocus = usePublisher(editorInFocus$);
  const holder = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const languageSlot = useRef(new Compartment());
  const readOnlySlot = useRef(new Compartment());
  const focus = useRef(() => {});
  const codeValue = useRef(code);
  const collabBase=useRef<NestedSnapshot|undefined>(undefined);
  const pendingLanguageFocus = useRef<string | null>(null);
  codeValue.current = code;
  focus.current = () => {
    const current = view.current;
    if (!current) return;
    parentEditor.update(() => {if($getSelection()!==null)$setSelection(null);}, {discrete: true, tag: SKIP_DOM_SELECTION_TAG});
    setInFocus({editorType:"codeblock", rootNode:lexicalNode, editorRef:{getCodemirror:()=>current}});
    current.focus();
  };
  useLayoutEffect(() => {
    const element = holder.current;
    if (!element) return;
    const cm = new EditorView({
      parent:element,
      state:EditorState.create({doc:codeValue.current, extensions:[
        basicSetup, codeTheme, EditorView.lineWrapping, languageSlot.current.of([]),
        readOnlySlot.current.of([EditorState.readOnly.of(readOnly),EditorView.editable.of(!readOnly)]),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.some(t => t.annotation(externalCode))) {
            const text=update.state.doc.toString(),manager=decoratorBindingFor(parentEditor);
            if(manager){
              const previous=update.startState.doc.toString();
              let base=collabBase.current;
              if(!base||base.visible!==previous)base=manager.codeBase(nodeKey,previous,base?.clientId);
              if(!base)throw Error("Collaborative code block could not bind its previous state");
              collabBase.current=manager.editNested(base,text);return;
            }
            // Persist against the latest node, not a possibly stale decorator
            // prop. The nested editor owns DOM focus during this transaction.
            parentEditor.update(()=>{
              const node=$getNodeByKey(nodeKey);
              if($isCodeBlockNode(node))node.setCode(text);
              if($getSelection()!==null)$setSelection(null);
            },{discrete:true,tag:SKIP_DOM_SELECTION_TAG});
          }
        }),
        EditorView.domEventHandlers({
          focus: () => {parentEditor.update(()=>{if($getSelection()!==null)$setSelection(null);},{discrete:true,tag:SKIP_DOM_SELECTION_TAG});setInFocus({editorType:"codeblock",rootNode:lexicalNode,editorRef:{getCodemirror:()=>cm}});}
        }),
      ]})
    });
    view.current = cm;
    collabBase.current=decoratorBindingFor(parentEditor)?.codeBase(nodeKey,cm.state.doc.toString());
    const stop = (e: Event) => e.stopPropagation();
    element.addEventListener("keydown",stop);
    return () => {element.removeEventListener("keydown",stop); view.current=null;cm.destroy();};
  }, [parentEditor, nodeKey]);
  useEffect(() => { focusEmitter.subscribe(() => focus.current()); return () => {focusEmitter.subscribe(()=>{});}; }, [focusEmitter]);
  useLayoutEffect(() => {
    const cm = view.current;
    // Ignore stale props from an earlier React render when the user has
    // already typed into the live CodeMirror view.
    const latest=parentEditor.getEditorState().read(()=>{
      const node=$getNodeByKey(nodeKey);
      return $isCodeBlockNode(node)?node.getCode():null;
    });
    if(cm&&latest!==null){
      const previous=cm.state.doc.toString();
      if(previous!==latest){
        const changes:ChangeSpec[]=[];let index=0;
        for(const part of diffChars(previous,latest)){
          if(part.removed){changes.push({from:index,to:index+part.value.length});index+=part.value.length;}
          else if(part.added)changes.push({from:index,insert:part.value});
          else index+=part.value.length;
        }
        cm.dispatch({changes,annotations:[externalCode.of(true),Transaction.addToHistory.of(false)]});
      }
      const manager=decoratorBindingFor(parentEditor),base=manager?.codeBase(nodeKey,latest,collabBase.current?.clientId);
      if(base)collabBase.current=base;
    }
  }, [code,parentEditor,nodeKey]);
  useEffect(() => {view.current?.dispatch({effects:readOnlySlot.current.reconfigure([EditorState.readOnly.of(readOnly),EditorView.editable.of(!readOnly)])});},[readOnly]);
  useEffect(() => {
    let cancelled = false;
    const canonical = language.toLowerCase();
    const found = languages.find(l=>l.name.toLowerCase()===canonical || l.alias.includes(canonical) || l.extensions.includes(canonical));
    view.current?.dispatch({effects:languageSlot.current.reconfigure([])});
    if(found) void found.load().then(support=>{
      if(!cancelled) view.current?.dispatch({effects:languageSlot.current.reconfigure(support.extension)});
    }).catch(()=>{});
    return ()=>{cancelled=true;};
  },[language]);
  // The Lexical update and portal teardown can complete after the click.
  // Restore the nested editor after the language prop commits as well as
  // synchronously within the user gesture (required by mobile keyboards).
  useLayoutEffect(() => {
    if(pendingLanguageFocus.current !== language) return;
    pendingLanguageFocus.current = null;
    const current = view.current;
    if(!current || !current.contentDOM.isConnected) return;
    if(!current.hasFocus)focus.current();
    const doc = current.contentDOM.ownerDocument, win = doc.defaultView;
    if(!win) return;
    let cancelled = false;
    const cancel = () => { cancelled = true; };
    doc.addEventListener("pointerdown", cancel, true);
    doc.addEventListener("keydown", cancel, true);
    let frame=0;
    const recoveryEnds=win.performance.now()+350;
    const recover=()=>{
      if(cancelled||view.current!==current||!current.contentDOM.isConnected)return;
      const active=doc.activeElement;
      if(!current.hasFocus&&(active===doc.body||active===null||active===parentEditor.getRootElement()))focus.current();
      // Guard the few frames in which the mobile portal and Lexical may
      // reconcile selection. Never steal focus from a different control.
      if(win.performance.now()<recoveryEnds)frame=win.requestAnimationFrame(recover);
    };
    frame=win.requestAnimationFrame(recover);
    return () => {
      win.cancelAnimationFrame(frame);
      doc.removeEventListener("pointerdown", cancel, true);
      doc.removeEventListener("keydown", cancel, true);
    };
  }, [language]);
  const changeLanguage = (next: string) => {
    if(next === language){focus.current();return;}
    pendingLanguageFocus.current = next;
    // Update the decorator and clear the outer selection atomically. The
    // default MDX setter leaves a queued DOM selection reconciliation.
    parentEditor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if($isCodeBlockNode(node)) node.setLanguage(next);
      $setSelection(null);
    }, {discrete: true, tag: SKIP_DOM_SELECTION_TAG});
    focus.current();
  };
  const items = languageChoices.map(([value,en,zh])=>({value,label:tr(en,zh)}));
  if(!items.some(x=>x.value===language)) items.push({value:language as typeof items[number]["value"],label:language});
  return <div className="compressed-code-block" data-editor-block-type="codeblock">
    <div className="compressed-code-header">
      <EditorChoice label={tr("Code language","代码语言")} value={language} items={items} disabled={readOnly} onChange={changeLanguage}/>
      <button type="button" className="compressed-code-delete clickable-icon" aria-label={tr("Delete code block","删除代码块")} disabled={readOnly}
        onMouseDown={e=>e.preventDefault()} onClick={()=>parentEditor.update(()=>{$getNodeByKey(nodeKey)?.remove();})}>
        <EditorIcon name="trash-2"/>
      </button>
    </div>
    <div className="compressed-code-body" ref={holder}/>
  </div>;
}
import { Annotation } from "@codemirror/state";
const externalCode = Annotation.define<boolean>();
