import {Platform} from "obsidian";

/** Node builtins are available only inside the desktop host; type imports
 * have no runtime cost and never put a Node dependency in a mobile bundle. */
type Modules={
  "node:fs/promises":typeof import("node:fs/promises");
  "node:child_process":typeof import("node:child_process");
  "node:os":typeof import("node:os");
  "node:path":typeof import("node:path");
  "node:process":typeof import("node:process");
  "node:url":typeof import("node:url");
};
type DesktopRequire=<K extends keyof Modules>(module:K)=>Modules[K];
export function desktopRequire():DesktopRequire|undefined{
  if(!Platform.isDesktopApp||activeDocument.body.classList.contains("is-mobile"))return;
  const req=(window as unknown as {require?:DesktopRequire}).require;
  return typeof req==="function"?req:undefined;
}
