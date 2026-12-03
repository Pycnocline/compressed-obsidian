"use strict";
const $=id=>document.getElementById(id),node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;};
let state={vaults:[],users:[],gcEnabled:false},operation=null,busy=false;
const status=(msg,error=false)=>{$("status").textContent=msg;$("status").classList.toggle("error",error);};
async function api(route,data){
 const res=await fetch("/admin/api/"+route,{method:data===undefined?"GET":"POST",credentials:"same-origin",headers:data===undefined?{}:{"Content-Type":"application/json","X-CW-Admin":"1"},...(data===undefined?{}:{body:JSON.stringify(data)})});
 const result=await res.json().catch(()=>({error:"HTTP "+res.status}));if(!res.ok)throw Error(result.error||"HTTP "+res.status);return result;
}
const btn=(text,fn,cls)=>{const b=node("button",text,cls);b.type="button";b.onclick=fn;return b;};
const format=n=>new Intl.NumberFormat("zh-CN",{maximumFractionDigits:1}).format(n/1048576)+" MiB";
function row(parent,title,desc){
 const item=node("div",undefined,"item"),main=node("div",undefined,"item-main"),actions=node("div",undefined,"item-actions");
 main.append(node("strong",title),node("small",desc));item.append(main,actions);parent.append(item);return {main,actions};
}
function render(){
 $("vaults").replaceChildren();$("accounts").replaceChildren();
 for(const v of state.vaults){
   const r=row($("vaults"),v.name,v.id+" · "+(v.enabled?"启用":"停用")+" · /vault/"+v.id+"/");
   const metric=node("small","尚未统计存储量","metrics");r.main.append(metric);
   r.actions.append(btn("存储统计",async()=>{try{metric.textContent="统计中…";const m=await api("vaults/"+encodeURIComponent(v.id)+"/stats");metric.textContent=format(m.bytes)+" · "+m.objects+" 个对象 · "+m.rooms+" 个协作日志"+(m.modified?" · "+new Date(m.modified).toLocaleString():"")+(m.truncated?"（部分统计）":"");}catch(e){metric.textContent=e.message;} }),btn("编辑",()=>editVault(v)));
 }
 for(const u of state.users){
   const r=row($("accounts"),u.username,(u.enabled?"启用":"停用")+" · "+(u.managed?"管理账户":"部署配置")+" · "+(u.vaults.join("、")||"无仓库权限")+(u.gc?" · GC":""));
   if(u.managed)r.actions.append(btn("编辑",()=>editAccount(u)),btn("删除",async()=>{if(!confirm("删除账户 "+u.username+"？仓库数据不会删除。"))return;try{await api("account-delete",{username:u.username});await refresh();}catch(e){status(e.message,true);}},"danger"));
 }
 if(!state.vaults.length)$("vaults").append(node("div","暂无仓库","empty"));if(!state.users.length)$("accounts").append(node("div","暂无同步账户","empty"));
}
async function refresh(){if(busy)return;busy=true;$("refresh").disabled=true;try{state=await api("state");render();status("已更新 "+new Date().toLocaleTimeString());}catch(e){status(e.message,true);}finally{busy=false;$("refresh").disabled=false;}}
function field(title,value="",type="text",readonly=false){
 const label=node("label",title),input=node("input");input.type=type;input.value=value;input.readOnly=readonly;label.append(input);$("fields").append(label);return input;
}
function check(title,checked,parent=$("fields")){
 const label=node("label",undefined,"check"),input=node("input");input.type="checkbox";input.checked=checked;label.append(input,node("span",title));parent.append(label);return input;
}
function show(title,fn){$("form-title").textContent=title;$("form-error").textContent="";$("fields").replaceChildren();operation=fn;$("editor").showModal();}
function editVault(v){
 show(v?"编辑仓库":"创建仓库",()=>({route:"vault",data:{id:id.value.trim(),name:name.value.trim()||id.value.trim(),enabled:enabled.checked}}));
 const id=field("仓库标识（字母、数字、短横线、下划线）",v?.id||"","text",!!v),name=field("显示名称",v?.name||""),enabled=check("启用仓库",v?.enabled??true);
 id.required=true;id.pattern="[a-zA-Z0-9_-]{1,80}";name.maxLength=160;
}
function editAccount(u){
 const choices=[];
 show(u?"编辑账户":"创建账户",()=>({route:"account",data:{username:username.value.trim(),password:password.value,enabled:enabled.checked,gc:gc.checked,vaults:choices.filter(x=>x.input.checked).map(x=>x.id)}}));
 const username=field("用户名",u?.username||"","text",!!u),password=field(u?"新密码（留空保持原密码）":"密码（至少 16 字符）","","password");
 password.autocomplete="new-password";password.minLength=16;password.required=!u;username.required=true;
 const enabled=check("启用账户",u?.enabled??true),gc=check("允许 GC 清理",u?.gc??false);gc.disabled=!state.gcEnabled;
 const group=node("fieldset");group.append(node("legend","可访问仓库"));$("fields").append(group);
 for(const v of state.vaults)choices.push({id:v.id,input:check(v.name+" ("+v.id+")",u?.vaults.includes(v.id)??false,group)});
 if(!choices.length)group.append(node("p","请先创建仓库"));
}
$("refresh").onclick=refresh;$("new-vault").onclick=()=>editVault();$("new-account").onclick=()=>editAccount();$("cancel").onclick=()=>$("editor").close();
$("form").onsubmit=async e=>{e.preventDefault();const b=$("form").querySelector("[type=submit]");b.disabled=true;try{const op=operation();await api(op.route,op.data);$("editor").close();await refresh();}catch(error){$("form-error").textContent=error.message;}finally{b.disabled=false;}};
void refresh();