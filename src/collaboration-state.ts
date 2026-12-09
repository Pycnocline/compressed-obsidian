import * as Y from "yjs";

/** Delete payloads kept by local undo need not travel with a checkpoint.
 * Preserve the item's ID, length and deletion state on a GC-enabled copy,
 * leaving the bound editor's undo stack and relative positions intact. */
export function encodeCollaborationSnapshot(doc:Y.Doc,vector?:Uint8Array):Uint8Array{
  for(const structs of doc.store.clients.values()){
    if(!structs.some(item=>item instanceof Y.Item&&item.deleted&&!(item.content instanceof Y.ContentDeleted)))continue;
    const collected=new Y.Doc();
    try{
      Y.applyUpdate(collected,Y.encodeStateAsUpdate(doc));
      return Y.encodeStateAsUpdate(collected,vector);
    }finally{collected.destroy();}
  }
  return Y.encodeStateAsUpdate(doc,vector);
}
