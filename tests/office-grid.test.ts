import test from "node:test";
import assert from "node:assert/strict";
import {cellAddress,columnName,parseDelimited,writeDelimited,formulaValue} from "../src/office-grid.ts";

test("Office cell addresses support full modern spreadsheet bounds",()=>{
  assert.equal(columnName(0),"A");assert.equal(columnName(25),"Z");assert.equal(columnName(26),"AA");
  assert.equal(columnName(16383),"XFD");
  assert.deepEqual(cellAddress("$XFD$1048576"),{row:1048575,column:16383});
  assert.equal(cellAddress("XFE1"),undefined);assert.equal(cellAddress("A0"),undefined);
  assert.equal(cellAddress("A1048577"),undefined);assert.throws(()=>columnName(16384));
});
test("CSV and TSV preserve quoted fields, line breaks, empty columns and UTF-8 BOM",()=>{
  const csv='\ufeffName,Description,End\r\nAlpha,"comma, quote ""inside""\r\nsecond line",\r\n';
  const rows=parseDelimited(csv,",");
  assert.deepEqual(rows,[["Name","Description","End"],["Alpha",'comma, quote "inside"\r\nsecond line',""]]);
  assert.equal(writeDelimited(rows,",","\r\n",true,true),csv);
  const tsv='A\t"B\tC"\n"D""E"\tF';
  assert.equal(writeDelimited(parseDelimited(tsv,"\t"),"\t"),tsv);
  assert.deepEqual(parseDelimited("\n",","),[[""]]);
  assert.deepEqual(parseDelimited("a,b,",","),[["a","b",""]]);
  assert.throws(()=>parseDelimited('a,"unclosed',","));
  assert.throws(()=>parseDelimited('"a"b,c',","));
});
test("Local formula engine handles references, arithmetic, aggregation and strings without executing code",()=>{
  const values:Record<string,number>={A1:2,B1:3,A2:5};
  const lookup=(s:string)=>values[s.replace(/\$/g,"")]??null;
  const range=(a:string,b:string)=>{assert.equal(a,"A1");assert.equal(b,"A2");return [2,5];};
  const calc=(s:string)=>formulaValue(s,lookup,range);
  assert.equal(calc("=A1+B1*2"),8);
  assert.equal(calc("=SUM(A1:A2, B1)"),10);
  assert.equal(calc("=AVERAGE(A1:A2)"),3.5);
  assert.equal(calc("=IF(A1<B1,ROUND(10/3,2),0)"),3.33);
  assert.equal(calc('=CONCAT("x",A1,"y")'),"x2y");
  assert.equal(calc("=$A$1^3+25%"),8.25);
  assert.throws(()=>calc("=WEBSERVICE(\"https://example.invalid/\")"));
  assert.throws(()=>calc("=1/0"));
  assert.throws(()=>calc("=1+"));
  assert.throws(()=>calc("=".concat("(".repeat(100),"1",")".repeat(100))));
});
