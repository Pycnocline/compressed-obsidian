/** Stable action IDs are shared by settings, toolbar and overflow. */
export const NAV_ACTIONS=["layout","reorder","calendar","newOrganization","collapse","hidden","migration"] as const;
export const LIST_ACTIONS=["layout","view","select","add","organization","previous","next"] as const;
export type NavAction=typeof NAV_ACTIONS[number];
export type ListAction=typeof LIST_ACTIONS[number];
export type ToolbarAction=NavAction|ListAction;
export interface ToolbarPreferences {nav:NavAction[];list:ListAction[]}
export const defaultToolbar:ToolbarPreferences={nav:["layout","reorder","calendar","newOrganization"],list:["layout","view","select","add","organization","previous","next"]};
export const actionLabels:Record<ToolbarAction,[string,string]>={layout:["Workspace layout","工作台布局"],reorder:["Reorder navigation","重排导航"],calendar:["Calendar","日历"],newOrganization:["New folder or project","新建文件夹或项目"],collapse:["Collapse or expand all","折叠或展开全部"],hidden:["Toggle hidden resources","显示或隐藏资源"],migration:["Migrate existing vault","迁移现有仓库"],view:["View and filters","视图与筛选"],select:["Select resources","选择资源"],add:["Add resource","添加资源"],organization:["Folder options","文件夹操作"],previous:["Previous location","上一个位置"],next:["Next location","下一个位置"]};
function normalize<T extends string>(value:unknown,allowed:readonly T[],fallback:readonly T[]):T[]{
  return Array.isArray(value)?allowed.filter(id=>value.includes(id)):[...fallback];
}
export function readToolbar(value:unknown):ToolbarPreferences{
  const v=value&&typeof value==="object"?value as Record<string,unknown>:{};
  return {nav:normalize(v.nav,NAV_ACTIONS,defaultToolbar.nav),list:normalize(v.list,LIST_ACTIONS,defaultToolbar.list)};
}
/** Width is the actual pane width, not the device viewport. Keep the title
 * and an overflow slot. Unpinned or displaced commands appear once in more. */
export function partitionToolbar<T extends string>(available:readonly T[],pinned:readonly T[],capacity:number){
  const wanted=new Set(pinned),ids=[...new Set(available)];
  const preferred=ids.filter(id=>wanted.has(id));
  const cap=Math.max(0,Math.floor(capacity));
  const reserve=preferred.length<ids.length||preferred.length>cap?1:0;
  const external=preferred.slice(0,Math.max(0,cap-reserve)),outside=new Set(external);
  return {external,overflow:ids.filter(id=>!outside.has(id))};
}
