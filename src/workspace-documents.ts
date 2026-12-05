import type { App, Component } from "obsidian";

/** Enumerate the main and all existing popout documents, not just the focused one. */
export function workspaceDocuments(app:App):Document[]{
  const docs=new Set<Document>();
  if(app.workspace.rootSplit?.doc)docs.add(app.workspace.rootSplit.doc);
  app.workspace.iterateAllLeaves(leaf=>docs.add(leaf.view.containerEl.ownerDocument));
  if(!docs.size)docs.add(activeDocument);
  return [...docs];
}
export function workspaceElements<T extends Element>(app:App,selector:string):T[]{
  return workspaceDocuments(app).flatMap(doc=>[...doc.querySelectorAll<T>(selector)]);
}
/** Attach per-document resources and release them when a window closes or the plugin unloads. */
export function observeDocuments(owner:Component,app:App,attach:(doc:Document)=>void|(()=>void)){
  const attached=new Map<Document,void|(()=>void)>();
  const add=(doc:Document)=>{if(!attached.has(doc))attached.set(doc,attach(doc));};
  const remove=(doc:Document)=>{attached.get(doc)?.();attached.delete(doc);};
  for(const doc of workspaceDocuments(app))add(doc);
  owner.registerEvent(app.workspace.on("window-open",(_win,win)=>add(win.document)));
  owner.registerEvent(app.workspace.on("window-close",(win)=>remove(win.doc)));
  owner.register(()=>{for(const doc of attached.keys())remove(doc);});
}
