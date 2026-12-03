import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {XMLParser,XMLValidator} from "fast-xml-parser";
import {createOfficeDocument} from "../src/office-create.ts";
import {partTarget,relationshipPart} from "../src/office-package.ts";

test("local document creation makes valid OOXML packages with resolved internal relationships",async()=>{
  const parser=new XMLParser({ignoreAttributes:false,removeNSPrefix:true});
  for(const [ext,part] of [["docx","word/document.xml"],["xlsx","xl/workbook.xml"],["pptx","ppt/presentation.xml"]]){
    const bytes=await createOfficeDocument(ext);
    assert(bytes&&bytes.byteLength>0&&bytes.byteLength<100000);
    const zip=await JSZip.loadAsync(bytes);
    assert(zip.file(part)&&zip.file("[Content_Types].xml")&&zip.file("_rels/.rels"));
    for(const [path,entry] of Object.entries(zip.files)){
      if(entry.dir||!/(?:\.xml|\.rels)$/.test(path))continue;
      const xml=await entry.async("string");
      assert.equal(XMLValidator.validate(xml),true,ext+" "+path);
      if(path.endsWith(".rels")){
        const base=path==="_rels/.rels"?"":path.replace(/(^|\/)_rels\//,"$1").slice(0,-5);
        assert.equal(relationshipPart(base),path);
        const value=parser.parse(xml).Relationships?.Relationship;
        for(const rel of value?(Array.isArray(value)?value:[value]):[]){
          if(rel["@_TargetMode"]==="External")continue;
          const target=partTarget(base,rel["@_Target"]);
          assert(target&&zip.file(target),ext+" "+path+" -> "+target);
        }
      }
    }
  }
  assert.equal(await createOfficeDocument("doc"),undefined);
});
