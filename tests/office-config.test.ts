import {test} from "node:test";
import assert from "node:assert/strict";
import {officeServerUrl,officeAuthKey,OFFICE_PREVIEW_FORMATS,OFFICE_PREVIEW_ONLY} from "../src/office-config.ts";
test("Office converter accepts only explicit secure endpoints or local loopback",async()=>{
  assert.equal(officeServerUrl(""),"");
  assert.equal(officeServerUrl(" https://office.example.org/converter "),"https://office.example.org/converter/");
  assert.equal(officeServerUrl("http://127.0.0.1:31987"),"http://127.0.0.1:31987/");
  for(const url of ["http://office.example.org","file:///tmp/doc","https://user:pass@example.org/","https://example.org/?key=x","https://example.org/#key","ftp://example.org"])assert.throws(()=>officeServerUrl(url));
  assert.equal(await officeAuthKey("https://example.org"),await officeAuthKey("https://example.org/"));
  assert.match(await officeAuthKey("https://example.org"),/^[a-z0-9-]{1,64}$/);
  assert.notEqual(await officeAuthKey("https://example.org"),await officeAuthKey("https://another.example.org"));
  assert(OFFICE_PREVIEW_FORMATS.has("docx")&&OFFICE_PREVIEW_FORMATS.has("xlsx")&&OFFICE_PREVIEW_FORMATS.has("pptx"));
  assert(OFFICE_PREVIEW_ONLY.has("doc")&&!OFFICE_PREVIEW_FORMATS.has("docm"));
});
