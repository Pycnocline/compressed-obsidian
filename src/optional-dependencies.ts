/**
 * Typed optional libraries. Node unit tests use the original imports.
 * The production builder packs these exact installed modules into main.js
 * and compiles a module only when requested (see build-optional.mjs).
 */
const libraries={
  "@xterm/xterm":()=>import("@xterm/xterm"),
  "@xterm/addon-fit":()=>import("@xterm/addon-fit"),
  "prettier/standalone":()=>import("prettier/standalone"),
  "prettier/plugins/markdown":()=>import("prettier/plugins/markdown"),
  "prettier/plugins/yaml":()=>import("prettier/plugins/yaml"),
  "prettier/plugins/babel":()=>import("prettier/plugins/babel"),
  "prettier/plugins/estree":()=>import("prettier/plugins/estree"),
  "prettier/plugins/typescript":()=>import("prettier/plugins/typescript"),
  "prettier/plugins/postcss":()=>import("prettier/plugins/postcss"),
  "prettier/plugins/html":()=>import("prettier/plugins/html"),
  "prettier/plugins/graphql":()=>import("prettier/plugins/graphql"),
  "prettier/plugins/angular":()=>import("prettier/plugins/angular"),
  "prettier/plugins/flow":()=>import("prettier/plugins/flow"),
  "prettier/plugins/glimmer":()=>import("prettier/plugins/glimmer"),
  "rtf.js":()=>import("rtf.js"),
};
export function loadOptionalDependency<K extends keyof typeof libraries>(name:K):ReturnType<typeof libraries[K]>{
  return libraries[name]() as ReturnType<typeof libraries[K]>;
}
