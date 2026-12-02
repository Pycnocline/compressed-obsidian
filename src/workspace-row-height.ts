import type { ViewConfig, ViewMode } from "./workspace-model";

export interface RowMetrics {
  title:number; preview:number; meta:number; control:number;
}
export const initialRowMetrics:RowMetrics={title:19,preview:17,meta:18,control:32};
/** The CSS measures a single line in the active theme. The virtual list reserves
 * every configured line plus flex gaps, card media, padding and cell inset.
 * This must also cover asynchronous preview and tag content after mounting. */
export function resourceRowHeight(mode:ViewMode,view:ViewConfig,m:RowMetrics,hasSecondary=false):number{
  const title=m.title*view.titleLines;
  const preview=view.previewLines>0?m.preview*view.previewLines+3:0;
  // Metadata may contain a task count even when date and tag display is off.
  const detail=title+preview+m.meta+3;
  const minimum=m.control+12;
  switch(mode){
    case "summary":return Math.ceil(Math.max(minimum,detail+20,78));
    case "cards":return Math.ceil(Math.max(minimum,88+5+detail+20));
    case "gallery":return Math.ceil(Math.max(minimum,96+5+title+20));
    case "table":return Math.ceil(Math.max(minimum,title+16));
    case "timeline":return Math.ceil(Math.max(minimum,title+m.meta+20));
    default:return Math.ceil(Math.max(minimum,title+(hasSecondary?m.preview+3:0)+16));
  }
}
