import { copyFile, mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, context } from "esbuild";
import {optionalLibraries} from "./build-optional.mjs";

export const options = {
  entryPoints: { main: "src/main.ts", styles: "src/editor.css" },
  outdir: "dist",
  bundle: true,
  platform: "browser",
  format: "cjs",
  target: "es2020",
  charset: "utf8",
  external: ["obsidian"],
  plugins: [optionalLibraries(),{
    name: "jszip-browser-only",
    setup(builder) {
      // JSZip ships a browserify UMD bundle whose fallback loader probes
      // Node's stream module. Obsidian mobile reports even a caught probe.
      // Keep its internal browser modules, but isolate the host require.
      builder.onLoad({filter:/[\\/]jszip[\\/]dist[\\/]jszip\.min\.js$/},async args=>({
        contents:"(function(require){\n"+await readFile(args.path,"utf8")+"\n}).call(this,undefined);",
        loader:"js",watchFiles:[args.path],
      }));
    },
  },{
    name: "agent-runner-source",
    setup(builder) {
      builder.onResolve({filter:/\.mjs\?raw$/}, args => ({path:resolve(args.resolveDir,args.path.slice(0,-4)),namespace:"runner-source"}));
      builder.onLoad({filter:/.*/,namespace:"runner-source"}, async args => ({contents:await readFile(args.path,"utf8"),loader:"text",watchFiles:[args.path]}));
    }
  },{
    name: "obsidian-codemirror",
    setup(builder) {
      builder.onResolve({ filter: /^@codemirror\/(?:state|view)$/ }, args => {
        // Host extensions and transaction annotations must use host identities.
        // Standalone embedded editors keep their bundled CodeMirror runtime.
        if (args.importer.endsWith("obsidian-editor.tsx")) {
          return { path: args.path, external: true };
        }
      });
    },
  }],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  legalComments: "inline",
  minify: true,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await mkdir("dist", { recursive: true });
  await copyFile("manifest.json", "dist/manifest.json");

  if (process.argv.includes("--watch")) {
    const builder = await context(options);
    await builder.watch();
  } else {
    await build(options);
  }
}
