/** A raw wiki alias pipe is legal in Obsidian but is a cell delimiter to GFM.
 * Only normalize wiki tokens in actual table rows, never literal code or the
 * source note itself. This also permits old notes with unescaped aliases. */
export function normalizeExportTableLinks(markdown:string):string{
  const lines=markdown.split(/(\r?\n)/);
  const separator=/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/;
  let fence:{char:string;length:number}|undefined,table=false,previous=-1;
  const row=(line:string)=>line.replace(/(`+)(?:(?!\1)[^\n])*?\1|!?\[\[(?:\\.|[^\[\]\\\n])+\]\]/g,token=>{
    if(token.startsWith("`"))return token;
    return token.replace(/\\.|\|/g,part=>part==="|"?"\\|":part);
  });
  for(let i=0;i<lines.length;i+=2){
    const line=lines[i]!;
    const marker=/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence){
      if(marker&&marker[1]![0]===fence.char&&marker[1]!.length>=fence.length&&!marker[2]!.trim())fence=undefined;
      previous=-1;table=false;continue;
    }
    if(marker){fence={char:marker[1]![0]!,length:marker[1]!.length};previous=-1;table=false;continue;}
    if(separator.test(line)&&previous>=0&&lines[previous]!.includes("|")){
      lines[previous]=row(lines[previous]!);table=true;continue;
    }
    if(table&&line.includes("|")&&line.trim()){lines[i]=row(line);continue;}
    table=false;previous=line.trim()?i:-1;
  }
  return lines.join("");
}

export function escapeExportLabel(value:string):string{
  // Pipe escaping is required even in a link/image label inside GFM cells.
  return value.replace(/[\r\n]+/g," ").replace(/([!#*+_~`|\\\[\]<>])/g,"\\$1");
}
