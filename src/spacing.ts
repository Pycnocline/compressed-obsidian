import {previousCharacter,scanMatches} from "./regex-scan.ts";
import type { Nodes } from "mdast";
import { parseNote } from "./note-ast.ts";

const han = /\p{Script=Han}/u;
const latinOrDigit = /[\p{Script=Latin}0-9]/u;
const protectedPatterns = [
  /(`+)[\s\S]*?(?:\1|$)/, // Inline code and code fences.
  /!?\[\[[^\r\n\]]*(?:\]\]|$)/,
  /%%[\s\S]*?(?:%%|$)|<!--[\s\S]*?(?:-->|$)/,
  /<\/?[a-zA-Z][^>\r\n]*(?:>|$)/,
  /\$\$[\s\S]*?(?:\$\$|$)|\$[^$\r\n]+\$|\$(?=[^\s\d$])[^$\r\n]+$/,
  /\[[^[\]\r\n]+\](?:\([^\r\n)]*\))?/,
  /https?:\/\/[^\s<>()]+|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[a-zA-Z]{2,}/u,
  /[#^][\p{L}\p{N}_/-]+/u,
];

function protectedRanges(value: string): { from: number; to: number }[] {
  const ranges:{from:number;to:number}[]=[];
  // Merge the match streams with the original leftmost/alternative priority.
  const next=(i:number,start:number)=>scanMatches(value,new RegExp(protectedPatterns[i]!.source,"gu"),match=>{
    const previous=previousCharacter(value,match.index);
    return (i!==4||previous!=="\\")&&(i!==7||!/[\p{L}\p{N}_]/u.test(previous));
  },start).next();
  const heads=protectedPatterns.map((_,i)=>next(i,0));
  let cursor=0;
  while(true){
    let best:RegExpExecArray|undefined;
    for(let i=0;i<heads.length;i++){
      let head=heads[i]!;
      if(!head.done&&head.value.index<cursor)head=heads[i]=next(i,cursor);
      if(!head.done&&(!best||head.value.index<best.index))best=head.value;
    }
    if(!best)break;
    cursor=best.index+best[0].length;ranges.push({from:best.index,to:cursor});
  }
  return ranges;
}

export function spacingOffsets(value: string, from = 0, to = value.length): number[] {
  const ranges = protectedRanges(value);
  let range = 0;
  let previous = "";
  let offset = 0;
  const offsets: number[] = [];
  for (const character of value) {
    if (offset > to) break;
    while (ranges[range] && ranges[range]!.to <= offset) range++;
    if (offset >= from && !(ranges[range] && ranges[range]!.from < offset) &&
      ((han.test(previous) && latinOrDigit.test(character)) ||
        (latinOrDigit.test(previous) && han.test(character)))) {
      offsets.push(offset);
    }
    previous = character;
    offset += character.length;
  }
  return offsets;
}

export function formatMarkdownSpacing(markdown: string): number[] {
  const tree = parseNote(markdown);
  const protectedSource = protectedRanges(markdown);
  const offsets: number[] = [];
  let range = 0;
  const visit = (node: Nodes): void => {
    if (node.type === "text") {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from === undefined || to === undefined) return;
      for (const relative of spacingOffsets(markdown.slice(from, to))) {
        const offset = from + relative;
        while (protectedSource[range] && protectedSource[range]!.to <= offset) range++;
        if (!protectedSource[range] || protectedSource[range]!.from >= offset) offsets.push(offset);
      }
      return;
    }
    if (node.type === "link" || node.type === "linkReference" || !("children" in node)) return;
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return offsets;
}
