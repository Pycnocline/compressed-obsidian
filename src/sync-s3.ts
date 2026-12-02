import {AwsV4Signer} from "aws4fetch";
import {sha256} from "./sync-model.ts";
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
