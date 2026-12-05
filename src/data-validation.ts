/** Narrow untrusted JSON, YAML and external protocol values at their boundary. */
export type DataRecord=Record<string,unknown>;
export const isRecord=(value:unknown):value is DataRecord=>value!==null&&typeof value==="object"&&!Array.isArray(value);
export const isList=(value:unknown):value is unknown[]=>Array.isArray(value);
export const isFiniteNumber=(value:unknown):value is number=>typeof value==="number"&&Number.isFinite(value);
export const isSafeInteger=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value);
export const isInteger=(value:unknown):value is number=>typeof value==="number"&&Number.isInteger(value);
export function dataRecord(value:unknown,message="Expected an object"):DataRecord{
  if(!isRecord(value))throw Error(message);
  return value;
}
export const optionalRecord=(value:unknown):DataRecord=>isRecord(value)?value:{};
export function parseRecord(text:string,message="Invalid JSON object"):DataRecord{
  const value:unknown=JSON.parse(text);
  return dataRecord(value,message);
}
export const stringValue=(value:unknown,fallback=""):string=>typeof value==="string"?value:fallback;
export const recordList=(value:unknown):DataRecord[]=>isList(value)?value.filter(isRecord):[];
export const isString=(value:unknown):value is string=>typeof value==="string";

export const hasControlCharacters=(value:string)=>Array.from(value).some(c=>c.charCodeAt(0)<32);
export const replaceControlCharacters=(value:string)=>Array.from(value,c=>c.charCodeAt(0)<32?"_":c).join("");
export function errorObject(value:unknown,message="Operation failed"):Error{
  return value instanceof Error?value:Error(typeof value==="string"?value:message);
}
