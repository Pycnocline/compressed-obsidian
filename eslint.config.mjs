import {defineConfig,globalIgnores} from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores(["dist/**","tests/**","agent-server/**","sync-server/**","office-renderer/**","build*.mjs"]),
  ...obsidianmd.configs.recommended,
  {languageOptions:{parserOptions:{projectService:{allowDefaultProject:["eslint.config.mjs","manifest.json","package.json"]},tsconfigRootDir:import.meta.dirname,extraFileExtensions:[".json"]}}},
]);
