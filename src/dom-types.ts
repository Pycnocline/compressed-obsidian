/** Cross-window DOM guards, including ordinary EventTarget values. */
export function domInstance<T>(value:unknown, ctor:{prototype:T}):value is T {
  if(value===null||typeof value!=="object")return false;
  const candidate=value as {instanceOf?:(type:{prototype:T})=>boolean};
  if(typeof candidate.instanceOf==="function")return candidate.instanceOf(ctor);
  return Object.prototype.isPrototypeOf.call(ctor.prototype,value);
}
