"use strict";
const $=id=>document.getElementById(id),node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;};
let state={vaults:[],users:[],gcEnabled:false,server:null},updateInfo=null,operation=null,busy=false,view="vault",saving=false;
const status=(msg,error=false)=>{const el=$("status");el.textContent=msg;el.hidden=!msg;el.className=error?"ui-field__error":"ui-footnote ui-secondary";};
const errors={
 "Invalid repository ID or display name":"仓库标识或名称无效",
 "Repository ID was deleted; choose a new ID":"该标识已删除，使用新的仓库标识",
 "Repository not found":"仓库不存在",
 "Confirm the repository ID":"仓库标识不匹配",
 "Repository deletion incomplete; retry deletion":"清理未完成，重试删除",
 "Managed account not found":"账户不存在",
 "Choose existing repositories":"选择有效的仓库",
 "Invalid account permissions":"账户权限无效",
 "Password must not be empty or contain control characters (maximum 1024 characters)":"密码不能为空或包含控制字符",
 "Static or administration accounts are not editable here":"此账户由服务端配置管理"
};
async function api(route,data){
 const res=await fetch("/admin/api/"+route,{method:data===undefined?"GET":"POST",credentials:"same-origin",headers:data===undefined?{}:{"Content-Type":"application/json","X-CW-Admin":"1"},...(data===undefined?{}:{body:JSON.stringify(data)})});
 const result=await res.json().catch(()=>({}));if(!res.ok)throw Error(errors[result.error]||result.error||"请求失败 (HTTP "+res.status+")");return result;
}
const btn=(text,fn,variant="secondary")=>{const b=node("button",text,"ui-button");b.type="button";b.dataset.variant=variant;b.onclick=fn;return b;};
const chip=(text,tone="neutral")=>{const n=node("span",text,"ui-chip");n.dataset.tone=tone;return n;};
const format=n=>new Intl.NumberFormat("zh-CN",{maximumFractionDigits:1}).format(n/1048576)+" MiB";
const repoUrl=id=>new URL("/vault/"+encodeURIComponent(id)+"/",location.origin).href;
function iconButton(label,path,fn){
 const b=node("button",undefined,"ui-icon-button");b.type="button";b.dataset.variant="plain";b.title=label;b.setAttribute("aria-label",label);
 const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");svg.setAttribute("stroke-width","2");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");
 for(const d of path){const p=document.createElementNS(svg.namespaceURI,"path");p.setAttribute("d",d);svg.append(p);}b.append(svg);b.onclick=fn;return b;
}
async function copy(value,label="仓库链接"){
 try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(value);status("已复制"+label);return;}}catch{}
 const input=node("textarea",undefined,"ui-textarea");input.setAttribute("aria-label",label);input.value=value;input.readOnly=true;
 show("复制"+label,null);$("fields").append(input);input.focus();input.select();
 try{if(document.execCommand("copy")){$("editor").close();status("已复制"+label);}}catch{}
}
function row(parent,title,meta){
 const item=node("div",undefined,"ui-row"),content=node("div",undefined,"ui-row__content"),main=node("div",undefined,"ui-row__body admin-row-content"),actions=node("div",undefined,"ui-row__trailing admin-row-actions");
 item.dataset.wrap="";const heading=node("div",undefined,"admin-row-title");heading.append(node("span",title,"ui-headline"),meta);main.append(heading);content.append(main,actions);item.append(content);parent.append(item);return {main,actions};
}
function empty(parent,text){const el=node("div",undefined,"ui-empty");el.append(node("p",text,"ui-empty__title"));parent.append(el);}
function formatUptime(sec){
 const s=Math.max(0,Math.floor(sec||0)),d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60);
 if(d>0)return d+" 天 "+h+" 小时";if(h>0)return h+" 小时 "+m+" 分钟";return m+" 分钟";
}
function renderVersionChip(){
 const el=$("server-version");if(!el)return;
 const ver=state.server?.version;
 el.hidden=!ver;
 if(!ver)return;
 el.replaceChildren(document.createTextNode("· v"+ver));
 if(updateInfo?.updateAvailable){const dot=node("span",undefined,"admin-update-dot");dot.title="发现新版本 v"+updateInfo.latest?.version;el.append(dot);}
}
function render(){
 $("vaults").replaceChildren();$("accounts").replaceChildren();
 renderVersionChip();
 $("vault-count").textContent=state.vaults.length+" 个";$("account-count").textContent=state.users.length+" 个";
 for(const v of state.vaults){
   const r=row($("vaults"),v.name,chip(v.deleting?"清理未完成":v.enabled?"启用":"停用",v.deleting?"warning":v.enabled?"success":"neutral"));
   if(v.deleting){r.main.append(node("span","删除未完成","ui-footnote ui-secondary"));r.actions.append(btn("重试删除",()=>deleteVault(v)));continue;}
   const url=repoUrl(v.id);const link=node("span",url,"ui-subheadline ui-secondary admin-link");link.title=url;r.main.append(link);
   const metric=node("span","","ui-footnote ui-secondary ui-num metrics");metric.hidden=true;r.main.append(metric);
   r.actions.append(iconButton("复制仓库链接",["M8 8h12v12H8z","M4 16V4h12"],()=>copy(url)),iconButton("更多操作",["M5 12h.01","M12 12h.01","M19 12h.01"],()=>showActions(v,metric)));
 }
 for(const u of state.users){
   const r=row($("accounts"),u.username,chip(u.enabled?"启用":"停用",u.enabled?"success":"neutral"));
   r.main.append(node("span",(u.vaults.map(id=>state.vaults.find(v=>v.id===id)?.name??(id==="*"?"全部仓库":id)).join("、")||"无仓库权限")+(u.gc?" · 历史清理":""),"ui-subheadline ui-secondary"));
   if(u.managed)r.actions.append(iconButton("更多操作",["M5 12h.01","M12 12h.01","M19 12h.01"],()=>accountActions(u)));
   else r.actions.append(chip("部署配置"));
 }
 if(!state.vaults.length)empty($("vaults"),"暂无仓库");if(!state.users.length)empty($("accounts"),"暂无同步账户");
}
async function refresh(){if(busy)return;busy=true;$("refresh").disabled=true;try{state=await api("state");render();status("已更新 "+new Date().toLocaleTimeString());}catch(e){status(e.message,true);}finally{busy=false;$("refresh").disabled=false;}}
function field(title,value="",type="text",readonly=false,hint=""){
 const label=node("label",undefined,"ui-field"),input=node("input",undefined,"ui-input");input.type=type;input.value=value;input.readOnly=readonly;label.append(node("span",title,"ui-field__label"),input);if(hint)label.append(node("span",hint,"ui-field__hint"));$("fields").append(label);return input;
}
function check(title,checked,parent=$("fields")){
 const label=node("label",undefined,"ui-checkbox admin-check"),input=node("input");input.type="checkbox";input.checked=checked;label.append(input,node("span",title));parent.append(label);return input;
}
function show(title,fn,action="保存",variant="primary"){
 $("form-title").textContent=title;$("form-error").textContent="";$("form-error").hidden=true;$("fields").replaceChildren();operation=fn;
 const save=$("save");save.disabled=false;save.textContent=action;save.dataset.variant=variant;save.hidden=!fn;$("cancel").textContent=fn?"取消":"关闭";
 if(!$("editor").open)$("editor").showModal();$("editor").dataset.state="open";
}
function menuAction(title,fn,danger=false){
 const b=node("button",title,"ui-row");b.type="button";b.dataset.action="";if(danger)b.dataset.danger="";
 const content=node("div",undefined,"ui-row__content");content.append(node("span",title,"ui-row__body"));b.replaceChildren(content);b.onclick=fn;return b;
}
function actionList(...actions){const list=node("div",undefined,"ui-list");list.append(...actions);$("fields").append(list);}
function showActions(v,metric){
 show(v.name,null);
 actionList(menuAction("编辑仓库",()=>editVault(v)),menuAction("存储统计",async()=>{$("editor").close();try{metric.hidden=false;metric.textContent="统计中…";const m=await api("vaults/"+encodeURIComponent(v.id)+"/stats");metric.textContent=format(m.bytes)+" · "+m.objects+" 个对象 · "+m.rooms+" 个协作日志"+(m.modified?" · "+new Date(m.modified).toLocaleString():"")+(m.truncated?"（部分统计）":"");}catch(e){metric.textContent=e.message;}}),menuAction("删除仓库",()=>deleteVault(v),true));
}
function accountActions(u){show(u.username,null);actionList(menuAction("编辑账户",()=>editAccount(u)),menuAction("删除账户",()=>{show("删除账户",()=>({route:"account-delete",data:{username:u.username}}),"删除账户","danger");$("fields").append(node("p","删除 "+u.username+" 的登录权限。"));},true));}
function editVault(v){
 show(v?"编辑仓库":"创建仓库",()=>({route:"vault",data:{id:id.value.trim(),name:name.value.trim()||id.value.trim(),enabled:enabled.checked}}),v?"保存":"创建仓库");
 const id=field("仓库标识",v?.id||"","text",!!v,"字母、数字、短横线、下划线"),name=field("显示名称",v?.name||""),enabled=check("启用仓库",v?.enabled??true);
 id.required=true;id.pattern="[a-zA-Z0-9_\\-]{1,80}";name.maxLength=160;
}
function deleteVault(v){
 show("删除仓库",()=>({route:"vault-delete",data:{id:v.id,confirm:confirmation.value.trim()}}),"删除仓库","danger");
 $("fields").append(node("p","永久删除「"+v.name+"」的远端文件、历史版本和协作记录，撤销账户权限。设备上的本地文件保留。","ui-body"));
 const confirmation=field("输入仓库标识 "+v.id+" 确认");
 confirmation.required=true;confirmation.addEventListener("input",()=>$("save").disabled=confirmation.value.trim()!==v.id);$("save").disabled=true;
}
function editAccount(u){
 const choices=[];show(u?"编辑账户":"创建账户",()=>({route:"account",data:{username:username.value.trim(),password:password.value,enabled:enabled.checked,gc:gc.checked,vaults:choices.filter(x=>x.input.checked).map(x=>x.id)}}),u?"保存":"创建账户");
 const username=field("用户名",u?.username||"","text",!!u),password=field("密码","","password",false,u?"留空保留原密码":"");
 password.autocomplete="new-password";password.maxLength=1024;password.required=!u;username.required=true;
 const enabled=check("启用账户",u?.enabled??true),gc=check("允许清理历史版本",u?.gc??false);gc.disabled=!state.gcEnabled;
 const group=node("fieldset",undefined,"admin-permissions");group.append(node("legend","可访问仓库","ui-field__label"));$("fields").append(group);
 for(const v of state.vaults.filter(v=>!v.deleting))choices.push({id:v.id,input:check(v.name+" ("+v.id+")",u?.vaults.includes(v.id)??false,group)});
 if(!choices.length)group.append(node("p","暂无仓库","ui-footnote ui-secondary"));
}
function selectView(next,focus=false){
 view=next;
 for(const id of ["vault","account"]){const selected=id===view,t=$(id+"-tab");t.toggleAttribute("data-selected",selected);t.setAttribute("aria-selected",String(selected));t.tabIndex=selected?0:-1;$(id+"-panel").hidden=!selected;$("new-"+id).hidden=!selected;}
 if(focus)$(view+"-tab").focus();
}
function infoRow(parent,label,value){
 const r=node("div",undefined,"admin-version-row");r.append(node("span",label,"ui-footnote ui-secondary"),node("span",value,"ui-footnote ui-num"));parent.append(r);
}
function cmdRow(parent,label,command){
 const box=node("div",undefined,"admin-cmd-box");box.append(node("span",label,"ui-footnote ui-secondary"));
 const line=node("div",undefined,"admin-cmd-row");line.append(node("code",command,"admin-cmd"),btn("复制",()=>copy(command,"命令")));box.append(line);parent.append(box);
}
function updateStatusChip(info){
 if(!info)return chip("未检查","neutral");
 if(info.status==="update-available")return chip("发现新版本 v"+info.latest?.version,"warning");
 if(info.status==="up-to-date")return chip("已是最新","success");
 if(info.status==="ahead")return chip("高于已发布版本","neutral");
 if(info.status==="disabled")return chip("检查已禁用","neutral");
 if(info.status==="no-releases")return chip("暂无发布","neutral");
 return chip("检查失败","warning");
}
function openVersionModal(){
 show("版本与更新",null);
 const info=state.server;
 const grid=node("div",undefined,"admin-version-grid");
 infoRow(grid,"当前版本",info?.version?"v"+info.version:"未知");
 infoRow(grid,"协议版本",info?.protocol?"v"+info.protocol:"未知");
 infoRow(grid,"运行时",(info?.node||"-")+" ("+(info?.platform||"-")+"/"+(info?.arch||"-")+")");
 infoRow(grid,"运行时长",formatUptime(info?.uptimeSec));
 if(info?.image)infoRow(grid,"镜像地址",info.image+":latest");
 $("fields").append(grid);

 const updateBox=node("div",undefined,"admin-update-box");
 const badgeSlot=node("div",undefined,"admin-update-actions");
 const detail=node("p","","ui-footnote ui-secondary");
 const checkBtn=btn("检查更新",async()=>{
  checkBtn.disabled=true;checkBtn.textContent="检查中…";
  try{updateInfo=await api("update-check?force=1");renderVersionChip();paintUpdate();}
  catch(e){detail.textContent=e.message;detail.hidden=false;}
  finally{checkBtn.disabled=false;checkBtn.textContent="检查更新";}
 },"primary");
 const paintUpdate=()=>{
  badgeSlot.replaceChildren(updateStatusChip(updateInfo),checkBtn);
  if(updateInfo?.latest?.url){
   const link=node("a","查看发布页","ui-button");link.href=updateInfo.latest.url;link.target="_blank";link.rel="noopener noreferrer";link.dataset.variant="secondary";badgeSlot.append(link);
  }
  if(updateInfo?.status==="error"){detail.textContent="检查更新失败："+(updateInfo.error||"未知错误");detail.hidden=false;}
  else if(updateInfo?.status==="disabled"){detail.textContent="服务端已通过 SYNC_UPDATE_CHECK=0 禁用在线检查。";detail.hidden=false;}
  else if(updateInfo?.status==="update-available"&&updateInfo.latest){detail.textContent="最新版本 v"+updateInfo.latest.version+(updateInfo.latest.prerelease?"（预发布）":"")+"，按下方命令更新。";detail.hidden=false;}
  else if(updateInfo?.checkedAt){detail.textContent="上次检查："+new Date(updateInfo.checkedAt).toLocaleString();detail.hidden=false;}
  else{detail.hidden=true;}
 };
 paintUpdate();
 updateBox.append(badgeSlot,detail);
 cmdRow(updateBox,"Docker Compose 更新（推荐）","docker compose pull && docker compose up -d");
 cmdRow(updateBox,"源码 / Node.js 更新","./update.sh");
 cmdRow(updateBox,"回滚上一次更新","node update.mjs --rollback");
 $("fields").append(updateBox);
}
for(const id of ["vault","account"]){const tab=$(id+"-tab");tab.onclick=()=>selectView(id);tab.onkeydown=e=>{if(["ArrowRight","ArrowLeft","Home","End"].includes(e.key)){e.preventDefault();selectView(e.key==="Home"?"vault":e.key==="End"?"account":id==="vault"?"account":"vault",true);}};}
const density=matchMedia("(max-width: 600px)");function fit(){document.documentElement.dataset.density=density.matches?"comfortable":"compact";const bar=document.querySelector(".ui-screen__bar"),actions=document.querySelector(".ui-navbar__actions");for(const id of ["new-vault","new-account"])(density.matches?bar:actions).append($(id));bar.hidden=!density.matches;}density.addEventListener("change",fit);fit();
$("refresh").onclick=refresh;$("version-btn").onclick=openVersionModal;$("new-vault").onclick=()=>editVault();$("new-account").onclick=()=>editAccount();$("cancel").onclick=()=>{if(!saving)$("editor").close();};
$("editor").addEventListener("cancel",e=>{if(saving)e.preventDefault();});$("editor").addEventListener("close",()=>{$("save").disabled=false;operation=null;});
$("form").onsubmit=async e=>{e.preventDefault();if(!operation||saving)return;const b=$("save");b.disabled=true;saving=true;$("cancel").disabled=true;
 try{const op=operation();await api(op.route,op.data);$("editor").close();await refresh();status(op.route==="vault-delete"?"仓库已删除":op.route==="account-delete"?"账户已删除":"已保存");}
 catch(error){$("form-error").textContent=error.message;$("form-error").hidden=false;}
 finally{saving=false;b.disabled=false;$("cancel").disabled=false;}
};
void refresh();
