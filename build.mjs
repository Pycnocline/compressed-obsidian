import { copyFile, mkdir } from "node:fs/promises";
import { build, context } from "esbuild";

const options = {
  entryPoints: { main: "src/main.ts", styles: "src/editor.css" },
  outdir: "dist",
  bundle: true,
  platform: "browser",
  format: "cjs",
  target: "es2020",
  external: ["obsidian"],
  plugins: [{
    name: "obsidian-codemirror",
    setup(builder) {
      builder.onResolve({ filter: /^@codemirror\/view$/ }, args => {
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

await mkdir("dist", { recursive: true });
await copyFile("manifest.json", "dist/manifest.json");

if (process.argv.includes("--watch")) {
  const builder = await context(options);
  await builder.watch();
} else {
  await build(options);
}
