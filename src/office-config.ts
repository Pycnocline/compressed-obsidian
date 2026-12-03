export type OfficePreviewMode="auto"|"server"|"basic";
export const OFFICE_PREVIEW_ONLY=new Set(["doc","xls","ppt","odt","ods","odp"]);
export const OFFICE_PREVIEW_FORMATS=new Set(["docx","xlsx","pptx","rtf",...OFFICE_PREVIEW_ONLY]);
export const OFFICE_AUTH_ID="cw-office-auth";

/** Only an explicitly configured server receives document content. Never
 * accept URLs from a document, credentials in the URL, or arbitrary paths. */
export function officeServerUrl(raw:string):string{
  const input=raw.trim();if(!input)return "";
  const u=new URL(input);
  if(u.username||u.password||u.search||u.hash||!["https:","http:"].includes(u.protocol))throw Error("Enter an HTTPS server base URL without credentials, query or fragment");
  if(u.protocol==="http:"&&!["127.0.0.1","localhost","[::1]"].includes(u.hostname))throw Error("HTTP is permitted only for localhost; use HTTPS for a remote converter");
  return u.href.replace(/\/+$/,"")+"/";
}
export async function officeAuthKey(server:string){const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(officeServerUrl(server))));return OFFICE_AUTH_ID+"-"+Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("").slice(0,32);}
