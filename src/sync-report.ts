import type {SyncReport} from "./sync-engine";
type Translate=(en:string,zh:string)=>string;
export const conflictCount=(r:SyncReport)=>new Set(r.conflicts.map(c=>c.group??c.path)).size;
export const needsResolution=(r:SyncReport)=>!!(r.conflicts.length||r.errors.length);
export const syncResultText=(r:SyncReport,tr:Translate)=>{
  const counts=[tr("Uploaded ","上传 ")+r.pushed,tr("Received ","接收 ")+r.pulled];
  if(r.merged)counts.push(tr("Merged ","合并 ")+r.merged);
  if(r.deferred.length)counts.push(tr("Pending ","待同步 ")+r.deferred.length);
  if(r.conflicts.length)counts.push(tr("Conflicts ","冲突 ")+conflictCount(r));
  if(r.errors.length)counts.push(tr("Errors ","错误 ")+r.errors.length);
  return (r.errors.length?tr("Sync incomplete","同步未完成"):r.conflicts.length?tr("Conflicts to resolve","存在冲突"):r.deferred.length||r.joining||r.followup?tr("Changes pending","等待同步"):tr("Sync complete","同步完成"))+" · "+counts.join(" · ");
};

export const conflictReasonText=(c:SyncReport["conflicts"][number],tr:Translate):string=>{
  if(c.invalid?.length)return tr("Invalid metadata","元数据损坏");
  const labels:Record<string,[string,string]>={
    "Divergent rename":["Different renames","两端重命名不同"],
    "Related rename":["Related rename","关联重命名"],
    "Rename conflicts with a modification or deletion":["Rename and edit/delete","重命名与修改或删除冲突"],
    "Case or Unicode path collision":["Filename collision","文件名大小写或编码冲突"],
    "Duplicate resource identity":["Duplicate resource identity","资源标识重复"],
    "File/folder path collision":["File/folder collision","文件与文件夹路径冲突"],
    "Related path conflict":["Related paths","关联路径冲突"],
    "Required metadata is missing":["Missing metadata","元数据缺失"]
  };
  const label=labels[c.reason??""];
  if(label)return tr(...label);
  if(!c.local||!c.remote)return tr("Deletion and modification","删除与修改冲突");
  if(!c.base)return tr("Different new versions","两端新建版本不同");
  return tr("Different modifications","两端修改不同");
};
