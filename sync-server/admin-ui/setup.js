"use strict";
const $=id=>document.getElementById(id);
$("setup-form").onsubmit=async event=>{
 event.preventDefault();
 const error=$("setup-error"),button=$("submit");
 error.textContent="";
 if($("password").value!==$("confirm").value){error.textContent="两次输入的密码不一致";return;}
 button.disabled=true;
 try{
   const response=await fetch("/admin/api/setup",{method:"POST",credentials:"omit",headers:{"Content-Type":"application/json","X-CW-Admin":"1"},body:JSON.stringify({token:$("token").value.trim(),username:$("username").value.trim(),password:$("password").value})});
   if(!response.ok){const r=await response.json().catch(()=>({}));throw Error(r.error||"初始化失败 (HTTP "+response.status+")");}
   $("token").value=$("password").value=$("confirm").value="";$("setup-form").hidden=true;$("complete").hidden=false;
 }catch(e){error.textContent=e.message;}
 finally{button.disabled=false;}
};