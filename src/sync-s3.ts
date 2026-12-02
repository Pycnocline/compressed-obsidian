import {XMLParser} from "fast-xml-parser";
import {AwsV4Signer} from "aws4fetch";
import {sha256,textBytes,decodeText,MAX_GC_BYTES,MAX_GC_OBJECTS} from "./sync-model.ts";
import type {Transport,Credentials} from "./sync-remote.ts";
export function s3Transport(transport:Transport,accessKey:string,credentials:Credentials,region:string):Transport{
  if(!accessKey||!credentials.password||!region)throw Error("Set the S3 access key, secret key and region");
  const cache=new Map<string,ArrayBuffer>();
  return async request=>{
    const headers=new Headers(request.headers);headers.delete("authorization");
    // Sign the real payload rather than relying on UNSIGNED-PAYLOAD.
    headers.set("x-amz-content-sha256",await sha256(request.body??new ArrayBuffer(0)));
    const signed=await new AwsV4Signer({url:request.url,method:request.method,headers,body:request.body,
      accessKeyId:accessKey,secretAccessKey:credentials.password,service:"s3",region,cache}).sign();
    const outgoing:Record<string,string>={};signed.headers.forEach((value,key)=>{outgoing[key]=value;});
    const response=await transport({...request,url:signed.url.href,headers:outgoing});
    return response;
  };
}

const objectName=/^[bh]-[a-f0-9]{64}$/;
const gcResponse=(status:number,data?:unknown)=>({status,headers:{},arrayBuffer:data===undefined?new ArrayBuffer(0):textBytes(JSON.stringify(data))});
const header=(r:{headers:Record<string,string>},name:string)=>Object.entries(r.headers).find(([k])=>k.toLowerCase()===name)?.[1];
function bucketInfo(base:string,style:"auto"|"path"|"virtual"){
  const root=new URL(base);if(root.search||root.hash)throw Error("Invalid S3 repository address");
  const parts=root.pathname.split("/").filter(Boolean);
  const virtual=style==="virtual"||style==="auto"&&/\.s3(?:[.-]|$)/i.test(root.hostname);
  const bucket=virtual?"":parts.shift();if(!virtual&&!bucket)throw Error("Path-style S3 URL requires a bucket");
  root.pathname=virtual?"/":"/"+bucket+"/";
  const prefix=parts.map(decodeURIComponent).join("/")+(parts.length?"/":"");
  if(!prefix)throw Error("Remote cleanup requires a dedicated nonempty S3 object prefix");
  return {root,prefix};
}
function readLock(body:ArrayBuffer):{gcLock:1;plan:string;id:string}|undefined{
  if(body.byteLength>MAX_GC_BYTES)throw Error("S3 metadata exceeds limit");
  const value=JSON.parse(decodeText(body));
  if(value?.gcLock!==1)return;
  if(typeof value.plan!=="string"||!/^h-[a-f0-9]{64}$/.test(value.plan)||typeof value.id!=="string")throw Error("Invalid S3 maintenance lock");
  return value;
}
export function s3Maintenance(signed:Transport,base:string,style:"auto"|"path"|"virtual"="auto"):Transport{
  const raw=(name:string,method:string,headers:Record<string,string>={},body?:ArrayBuffer)=>signed({url:new URL(name,base).href,method,headers,body});
  const put=async(name:string,data:ArrayBuffer)=>{const r=await raw(name,"PUT",{"If-None-Match":"*"},data);if(![200,201,204,412].includes(r.status))throw Error("S3 maintenance object write failed: "+r.status);};
  const list=async()=>{
    const {root,prefix}=bucketInfo(base,style),result:{name:string;modified:number;size:number}[]=[];
    let token="",pages=0;
    do{
      if(++pages>1000)throw Error("S3 listing limit");
      const url=new URL(root.href);url.searchParams.set("list-type","2");url.searchParams.set("prefix",prefix);if(token)url.searchParams.set("continuation-token",token);
      const r=await signed({url:url.href,method:"GET",headers:{}});if(r.status!==200)throw Error("S3 ListBucket permission required: "+r.status);
      if(r.arrayBuffer.byteLength>8*1024*1024)throw Error("S3 listing exceeds limit");
      const xml=decodeText(r.arrayBuffer);if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error("Invalid S3 XML");
      const page=new XMLParser({ignoreAttributes:true,parseTagValue:false,processEntities:true}).parse(xml).ListBucketResult;
      if(!page||typeof page!=="object")throw Error("Invalid S3 list response");
      for(const row of page.Contents===undefined?[]:Array.isArray(page.Contents)?page.Contents:[page.Contents]){
        if(typeof row.Key!=="string"||!row.Key.startsWith(prefix))throw Error("S3 listing escaped prefix");
        const name=row.Key.slice(prefix.length);if(objectName.test(name))result.push({name,modified:Date.parse(row.LastModified)||0,size:Number(row.Size)||0});
      }
      if(result.length>MAX_GC_OBJECTS*2)throw Error("S3 object limit");
      token=String(page.IsTruncated)==="true"?String(page.NextContinuationToken||""):"";
      if(String(page.IsTruncated)==="true"&&!token)throw Error("Missing S3 continuation token");
    }while(token);
    return result;
  };
  const validatePlan=(body:ArrayBuffer)=>{
    if(body.byteLength>MAX_GC_BYTES)throw Error("S3 cleanup plan exceeds limit");
    const plan=JSON.parse(decodeText(body));
    if(plan.version!==1||typeof plan.head!=="string"||!Array.isArray(plan.keep)||plan.keep.length>MAX_GC_OBJECTS||plan.keep.some((n:unknown)=>typeof n!=="string"||!objectName.test(n)))throw Error("Invalid S3 cleanup plan");
    const head=Uint8Array.from(atob(plan.head),c=>c.charCodeAt(0)).buffer;
    const envelope=JSON.parse(decodeText(head));if(head.byteLength>64*1024*1024||envelope.version!==1||typeof envelope.data!=="string"||!/^[a-f0-9]{32}$/.test(envelope.salt))throw Error("Invalid compacted head");
    return {head,keep:new Set<string>(plan.keep)};
  };
  return async req=>{
    const name=new URL(req.url).pathname.split("/").pop();
    if(name==="gc-recover"&&req.method==="POST"){
      const current=await raw("head.json","GET");if(current.status!==200)return current;
      const lock=readLock(current.arrayBuffer),etag=header(current,"etag");if(!lock||!etag)return gcResponse(409);
      const stored=await raw(lock.plan,"GET");if(stored.status!==200||"h-"+await sha256(stored.arrayBuffer)!==lock.plan)throw Error("Missing or damaged S3 maintenance plan");
      const {head,keep}=validatePlan(stored.arrayBuffer);const available=new Set((await list()).map(i=>i.name));
      if([...keep].some(n=>!available.has(n)))throw Error("Retained S3 objects missing; repair before recovery");
      const r=await raw("head.json","PUT",{"If-Match":etag},head);return [200,201,204].includes(r.status)?gcResponse(200,{recovered:true}):r;
    }
    if(name==="head.json"&&req.method==="GET"){
      const r=await signed(req);if(r.status===200&&readLock(r.arrayBuffer))return gcResponse(423);return r;
    }
    if(name!=="gc")return signed(req);
    if(req.method==="GET"){await list();return gcResponse(200,{version:1,graceMs:86400000});}
    if(req.method!=="POST"||!req.body)return gcResponse(400);
    const {head,keep}=validatePlan(req.body),current=await raw("head.json","GET");
    if(current.status!==200)return current;
    if(readLock(current.arrayBuffer))return gcResponse(423);
    const etag=header(current,"etag");if(!etag||header(req,"if-match")!==etag)return gcResponse(412);
    const planName="h-"+await sha256(req.body);await put(planName,req.body);keep.add(planName);
    const before=new Set((await list()).map(i=>i.name));if([...keep].some(n=>!before.has(n)))return gcResponse(409);
    const lock=textBytes(JSON.stringify({gcLock:1,plan:planName,id:crypto.randomUUID()}));
    const locked=await raw("head.json","PUT",{"If-Match":etag},lock);
    if([409,412].includes(locked.status))return gcResponse(412);
    if(![200,201,204].includes(locked.status))return locked;
    const lockTag=header(locked,"etag");if(!lockTag)throw Error("S3 maintenance lock lacks ETag; recover explicitly");
    let deleted=0,bytes=0,commit=false;
    try{
      const items=await list(),names=new Set(items.map(i=>i.name));
      if([...keep].some(n=>!names.has(n)))return gcResponse(409);
      commit=true;
      const cutoff=Date.now()-86400000;
      for(const item of items){
        if(keep.has(item.name)||!item.modified||item.modified>cutoff)continue;
        const r=await raw(item.name,"DELETE");if(![200,204,404].includes(r.status))throw Error("S3 object deletion failed: "+r.status);
        deleted++;bytes+=item.size;
      }
      return gcResponse(200,{version:1,deleted,bytes});
    }finally{
      const r=await raw("head.json","PUT",{"If-Match":lockTag},commit?head:current.arrayBuffer);
      if(![200,201,204].includes(r.status))throw Error("S3 maintenance lock interrupted; recover explicitly");
    }
  };
}
