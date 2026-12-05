import {requireApiVersion,type App} from "obsidian";

/** Secret Storage is available from Obsidian 1.11.4. Never fall back to
 * persisted plugin settings or localStorage for passwords or API keys. */
export function readDeviceSecret(app:App,id:string):string {
  if(requireApiVersion("1.11.4"))return app.secretStorage?.getSecret(id)??"";
  return "";
}

export function writeDeviceSecret(app:App,id:string,value:string):boolean {
  if(requireApiVersion("1.11.4")&&app.secretStorage?.setSecret){
    app.secretStorage.setSecret(id,value);
    return true;
  }
  return false;
}
