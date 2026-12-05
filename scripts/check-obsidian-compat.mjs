import { ESLint } from "eslint";
// Keep the full official scan available via lint:obsidian. The compatibility
// gate prevents new unguarded host API usage without declaring legacy lint debt
// to be fixed or making all pre-existing style diagnostics release blockers.
const eslint=new ESLint();
const results=await eslint.lintFiles(["src"]);
const counts=new Map();
let failed=false;
for(const result of results){
  for(const message of result.messages){
    const rule=message.ruleId||"(parser)";
    counts.set(rule,(counts.get(rule)||0)+1);
    if(message.fatal||rule==="obsidianmd/no-unsupported-api"){
      console.error(`${result.filePath}:${message.line||0}:${message.column||0} ${message.message} [${rule}]`);
      failed=true;
    }
  }
}
console.log("Obsidian official lint diagnostics (including existing debt):");
for(const [rule,count] of [...counts].sort((a,b)=>b[1]-a[1]))console.log(`${count} ${rule}`);
if(failed)process.exitCode=1;
else console.log("PASS guarded Obsidian API compatibility");
