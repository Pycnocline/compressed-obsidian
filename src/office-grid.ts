/** Small, deterministic helpers for the local document workspace.
 * No execution of document expressions or external workbook references. */
export function columnName(index:number):string{
  if(!Number.isInteger(index)||index<0||index>=16384)throw Error("Invalid column");
  let out="";for(let i=index+1;i;i=Math.floor((i-1)/26))out=String.fromCharCode(65+(i-1)%26)+out;return out;
}
export function cellAddress(value:string):{row:number;column:number}|undefined{
  const m=/^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(value);
  if(!m)return;
  let column=0;for(const c of m[1]!.toUpperCase())column=column*26+c.charCodeAt(0)-64;
  const row=Number(m[2])-1;return row<1048576&&column<=16384?{row,column:column-1}:undefined;
}
export function parseDelimited(source:string,separator:string):string[][]{
  if(separator!==","&&separator!=="\t")throw Error("Invalid separator");
  if(source.length>24*1024*1024)throw Error("Delimited document exceeds safe limit");
  const rows:string[][]=[];let row:string[]=[],cell="",quoted=false,closed=false,count=0;
  const push=()=>{if(++count>2000000)throw Error("Too many delimited cells");row.push(cell);cell="";closed=false;if(row.length>16384)throw Error("Too many columns");};
  const line=()=>{push();rows.push(row);row=[];if(rows.length>1048576)throw Error("Too many rows");};
  // Preserve a UTF-8 BOM on write in the caller, rather than displaying it.
  for(let i=source.charCodeAt(0)===0xfeff?1:0;i<source.length;i++){
    const c=source[i]!;
    if(quoted){if(c==='"'){if(source[i+1]==='"'){cell+='"';i++;}else{quoted=false;closed=true;}}else cell+=c;continue;}
    if(c===separator){push();continue;}
    if(c==="\r"||c==="\n"){if(c==="\r"&&source[i+1]==="\n")i++;line();continue;}
    if(c==='"'&&!cell&&!closed){quoted=true;continue;}
    if(closed||c==='"')throw Error("Malformed quoted field");
    cell+=c;
  }
  if(quoted)throw Error("Unterminated quoted field");
  if(row.length||cell||closed||!rows.length)line();
  return rows;
}
export function writeDelimited(rows:string[][],separator:string,eol="\n",trailing=false,bom=false){
  const quote=(s:string)=>s.includes(separator)||/["\r\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
  return (bom?"\ufeff":"")+rows.map(r=>r.map(quote).join(separator)).join(eol)+(trailing?eol:"");
}

export type FormulaValue=number|string|boolean|null;
type Value=FormulaValue|FormulaValue[];
type Lookup=(reference:string)=>FormulaValue;
type Range=(start:string,end:string)=>FormulaValue[];
class Unsupported extends Error{}
/** Bounded parser for common arithmetic/aggregation formulas. Unsupported
 * formulas are retained in the original OOXML; Excel recalculates on open. */
export function formulaValue(source:string,lookup:Lookup,range:Range):FormulaValue{
  const formula=source.replace(/^=/,"").trim();
  if(formula.length>8192)throw new Unsupported("Formula too large");
  let at=0,budget=4096,depth=0;
  const numeric=(v:Value):number=>{
    if(Array.isArray(v))throw new Unsupported("Range outside a function");
    if(v===null||v==="")return 0;
    const n=typeof v==="boolean"?(v?1:0):Number(v);
    if(!Number.isFinite(n))throw new Unsupported("Invalid number");return n;
  };
  const scalar=(v:Value):FormulaValue=>{if(Array.isArray(v))throw new Unsupported("Range result");return v;};
  const skip=()=>{while(/\s/.test(formula[at]??"x"))at++;};
  const match=(regex:RegExp)=>{skip();const m=regex.exec(formula.slice(at));if(m)at+=m[0].length;return m;};
  const eat=(token:string)=>{skip();if(formula.slice(at,at+token.length)===token){at+=token.length;return true;}return false;};
  const reference=/^(?:(?:'(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_.]*)!)?\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?![A-Za-z0-9_.(])/;
  const fn=(name:string,args:Value[]):Value=>{
    const all=args.flatMap(v=>Array.isArray(v)?v:[v]);
    const values=all.filter((v):v is number=>typeof v==="number");
    switch(name){
      case "SUM":return values.reduce((s,n)=>s+n,0);
      case "AVERAGE":if(!values.length)throw new Unsupported("#DIV/0!");return values.reduce((s,n)=>s+n,0)/values.length;
      case "MIN":return values.length?values.reduce((a,b)=>Math.min(a,b)):0;
      case "MAX":return values.length?values.reduce((a,b)=>Math.max(a,b)):0;
      case "COUNT":return values.length;
      case "COUNTA":return all.filter(v=>v!==null&&v!=="").length;
      case "ABS":if(args.length===1)return Math.abs(numeric(args[0]!));break;
      case "ROUND":if(args.length===2){const n=numeric(args[0]!),digits=numeric(args[1]!);if(!Number.isInteger(digits)||Math.abs(digits)>15)break;const p=10**digits;return Math.sign(n)*Math.round(Math.abs(n)*p)/p;}break;
      case "IF":if(args.length===3)return numeric(args[0]!)!==0?args[1]!:args[2]!;break;
      case "AND":return all.every(v=>numeric(v)!==0);
      case "OR":return all.some(v=>numeric(v)!==0);
      case "NOT":if(args.length===1)return !numeric(args[0]!);break;
      case "CONCAT":case "CONCATENATE":return all.map(v=>v??"").join("");
      case "LEN":if(args.length===1)return String(scalar(args[0]!)??"").length;break;
    }
    throw new Unsupported("Unsupported formula function: "+name);
  };
  const primary=():Value=>{
    if(--budget<0||++depth>64)throw new Unsupported("Formula complexity limit");
    try{
      if(eat("+"))return numeric(primary());
      if(eat("-"))return -numeric(primary());
      if(eat("(")){const v=expr(0);if(!eat(")"))throw new Unsupported("Missing parenthesis");return v;}
      const str=match(/^"(?:[^"]|"")*"/);if(str)return str[0].slice(1,-1).replace(/""/g,'"');
      const number=match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?/);if(number)return Number(number[0]);
      const ref=match(reference);if(ref){if(eat(":")){const end=match(reference);if(!end)throw new Unsupported("Invalid range");return range(ref[0],end[0]);}return lookup(ref[0]);}
      const name=match(/^[A-Za-z_][A-Za-z0-9_.]*/)?.[0].toUpperCase();
      if(name==="TRUE"||name==="FALSE")return name==="TRUE";
      if(name&&eat("(")){const args:Value[]=[];if(!eat(")")){do{args.push(expr(0));}while(eat(","));if(!eat(")"))throw new Unsupported("Invalid arguments");}return fn(name,args);}
      throw new Unsupported("Unsupported expression");
    }finally{depth--;}
  };
  const precedence:Record<string,number>={"=":1,"<>":1,"<":1,">":1,"<=":1,">=":1,"&":2,"+":3,"-":3,"*":4,"/":4,"^":5};
  const expr=(min:number):Value=>{
    let left=primary();
    while(true){
      if(eat("%")){left=numeric(left)/100;continue;}
      skip();const op=/^(?:<>|<=|>=|[=<>+\-*/^&])/.exec(formula.slice(at))?.[0];
      if(!op||precedence[op]!<min)break;
      if(--budget<0)throw new Unsupported("Formula complexity limit");
      at+=op.length;const right=expr(precedence[op]!+1);
      switch(op){
        case "+":left=numeric(left)+numeric(right);break;
        case "-":left=numeric(left)-numeric(right);break;
        case "*":left=numeric(left)*numeric(right);break;
        case "/":if(numeric(right)===0)throw new Unsupported("#DIV/0!");left=numeric(left)/numeric(right);break;
        case "^":left=numeric(left)**numeric(right);break;
        case "&":left=String(scalar(left)??"")+String(scalar(right)??"");break;
        case "=":left=scalar(left)===scalar(right);break;
        case "<>":left=scalar(left)!==scalar(right);break;
        case "<":left=numeric(left)<numeric(right);break;
        case ">":left=numeric(left)>numeric(right);break;
        case "<=":left=numeric(left)<=numeric(right);break;
        case ">=":left=numeric(left)>=numeric(right);break;
      }
    }
    return left;
  };
  const result=scalar(expr(0));skip();
  if(at!==formula.length||typeof result==="number"&&!Number.isFinite(result))throw new Unsupported("Unsupported formula");
  return result;
}
