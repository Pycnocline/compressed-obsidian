/** Unicode-aware preceding character, without lookbehind (iOS < 16.4). */
export function previousCharacter(text:string,index:number):string {
  if(index<=0)return "";
  const low=text.charCodeAt(index-1),high=text.charCodeAt(index-2);
  return low>=0xdc00&&low<=0xdfff&&high>=0xd800&&high<=0xdbff?text.slice(index-2,index):text[index-1]??"";
}

/** Rejected matches must not consume potential overlapping matches. */
export function* scanMatches(text:string,pattern:RegExp,accept:(match:RegExpExecArray)=>boolean=()=>true,start=0):Generator<RegExpExecArray> {
  const regex=new RegExp(pattern.source,pattern.flags.includes("g")?pattern.flags:pattern.flags+"g");
  regex.lastIndex=start;
  let match:RegExpExecArray|null;
  while((match=regex.exec(text))){
    if(accept(match)){
      yield match;
      if(!match[0].length)regex.lastIndex=match.index+((text.codePointAt(match.index)??0)>0xffff?2:1);
    }else{
      const code=text.codePointAt(match.index)??0;
      regex.lastIndex=match.index+(code>0xffff?2:1);
    }
  }
}

export function replaceMatches(text:string,matches:Iterable<RegExpExecArray>,replace:(match:RegExpExecArray)=>string):string{
  let result="",cursor=0;
  for(const match of matches){result+=text.slice(cursor,match.index)+replace(match);cursor=match.index+match[0].length;}
  return result+text.slice(cursor);
}
