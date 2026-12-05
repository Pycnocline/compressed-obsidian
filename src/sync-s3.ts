import {isRecord,isList,optionalRecord,stringValue} from "./data-validation.ts";
import {XMLParser} from "fast-xml-parser";
import {conditionalMaintenance} from "./sync-maintenance.ts";
import {AwsV4Signer} from "aws4fetch";
import {sha256,decodeText,MAX_GC_OBJECTS} from "./sync-model.ts";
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
export function s3Maintenance(signed:Transport,base:string,style:"auto"|"path"|"virtual"="auto"):Transport{
  const list=async()=>{
    const {root,prefix}=bucketInfo(base,style),result:{name:string;modified:number;size:number}[]=[];
    let token="",pages=0;
    do{
      if(++pages>1000)throw Error("S3 listing limit");
      const url=new URL(root.href);url.searchParams.set("list-type","2");url.searchParams.set("prefix",prefix);if(token)url.searchParams.set("continuation-token",token);
      const r=await signed({url:url.href,method:"GET",headers:{}});if(r.status!==200)throw Error("S3 ListBucket permission required: "+r.status);
      if(r.arrayBuffer.byteLength>8*1024*1024)throw Error("S3 listing exceeds limit");
      const xml=decodeText(r.arrayBuffer);if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error("Invalid S3 XML");
      const parsed:unknown=new XMLParser({ignoreAttributes:true,parseTagValue:false,processEntities:true}).parse(xml);
      const page=optionalRecord(parsed).ListBucketResult;
      if(!isRecord(page))throw Error("Invalid S3 list response");
      for(const value of page.Contents===undefined?[]:isList(page.Contents)?page.Contents:[page.Contents]){
        const row=optionalRecord(value);
        if(typeof row.Key!=="string"||!row.Key.startsWith(prefix))throw Error("S3 listing escaped prefix");
        const name=row.Key.slice(prefix.length);if(objectName.test(name))result.push({name,modified:Date.parse(stringValue(row.LastModified))||0,size:Number(row.Size)||0});
      }
      if(result.length>MAX_GC_OBJECTS*2)throw Error("S3 object limit");
      token=(page.IsTruncated===true||page.IsTruncated==="true")?stringValue(page.NextContinuationToken):"";
      if((page.IsTruncated===true||page.IsTruncated==="true")&&!token)throw Error("Missing S3 continuation token");
    }while(token);
    return result;
  };
  return conditionalMaintenance(signed,base,list,"S3");
}
