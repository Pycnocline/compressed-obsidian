import { useLayoutEffect, useEffect, useRef } from "react";
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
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
  ".cm-scroller": {fontFamily: "var(--font-monospace)", overflow: "auto"},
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
  const cancelFocusHandoff = useRef<() => void>(()=>{});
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
            const text=update.state.doc.toString();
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
    if (cm && latest!==null && cm.state.doc.toString() !== latest) cm.dispatch({changes:{from:0,to:cm.state.doc.length,insert:latest}, annotations:externalCode.of(true)});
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
  // A touch click can be followed by native selection reconciliation even
  // after the menu and Lexical update have committed. Keep the handoff alive
  // only for this gesture, not for an unrelated later user interaction.
  useEffect(()=>()=>cancelFocusHandoff.current(),[]);
  const restoreLanguageFocus = () => {
    cancelFocusHandoff.current();
    const current=view.current;
    if(!current)return;
    const doc=current.contentDOM.ownerDocument, win=doc.defaultView;
    if(!win)return;
    let stopped=false;
    const timers:number[]=[];
    const stop=()=>{
      if(stopped)return;
      stopped=true;
      for(const timer of timers)win.clearTimeout(timer);
      doc.removeEventListener("pointerdown",stop,true);
      doc.removeEventListener("keydown",keyDown,true);
      doc.removeEventListener("focusout",lost,true);
      doc.removeEventListener("selectionchange",selectionChanged);
      if(cancelFocusHandoff.current===stop)cancelFocusHandoff.current=()=>{};
    };
    const recover=()=>{
      if(stopped||view.current!==current||!current.contentDOM.isConnected){stop();return;}
      const active=doc.activeElement;
      if(active!==current.contentDOM && active!==doc.body && active!==null && active!==parentEditor.getRootElement()){stop();return;}
      const selected=doc.getSelection()?.anchorNode;
      if(active!==current.contentDOM)focus.current();
      else if(!selected||!current.contentDOM.contains(selected))current.focus();
    };
    const keyDown=(event:globalThis.KeyboardEvent)=>{
      if(event.key==="Escape"||!current.dom.contains(event.target as Node))stop();
      else if(event.key.length===1||event.key==="Backspace"||event.key==="Delete")stop();
    };
    const lost=(event:FocusEvent)=>{
      if(current.dom.contains(event.target as Node))timers.push(win.setTimeout(recover,0));
    };
    const selectionChanged=()=>{timers.push(win.setTimeout(recover,0));};
    cancelFocusHandoff.current=stop;
    doc.addEventListener("pointerdown",stop,true);
    doc.addEventListener("keydown",keyDown,true);
    doc.addEventListener("focusout",lost,true);
    doc.addEventListener("selectionchange",selectionChanged);
    // Synchronous focus is needed by mobile virtual keyboards. Timers cover
    // the end of the native gesture and asynchronous language reconfigure.
    focus.current();
    for(const ms of [0,32,100,220,400,750])timers.push(win.setTimeout(recover,ms));
    timers.push(win.setTimeout(stop,1000));
  };
  const changeLanguage = (next: string) => {
    if(next!==language){
      parentEditor.update(()=>{
        const node=$getNodeByKey(nodeKey);
        if($isCodeBlockNode(node))node.setLanguage(next);
        if($getSelection()!==null)$setSelection(null);
      },{discrete:true,tag:SKIP_DOM_SELECTION_TAG});
    }
    restoreLanguageFocus();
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
