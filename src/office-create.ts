import JSZip from "jszip";
import {W,X,P,A,R} from "./office-package.ts";
const REL="http://schemas.openxmlformats.org/package/2006/relationships";
const CT="http://schemas.openxmlformats.org/package/2006/content-types";
const header='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const rels=(items:[string,string,string][])=>header+'<Relationships xmlns="'+REL+'">'+items.map(([id,type,target])=>'<Relationship Id="'+id+'" Type="'+R+'/'+type+'" Target="'+target+'"/>').join("")+"</Relationships>";
const types=(items:[string,string][])=>header+'<Types xmlns="'+CT+'"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'+items.map(([path,type])=>'<Override PartName="/'+path+'" ContentType="application/vnd.openxmlformats-officedocument.'+type+'+xml"/>').join("")+"</Types>";
const shapeTree='<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const pptNs=' xmlns:p="'+P+'" xmlns:a="'+A+'" xmlns:r="'+R+'"';
const clrMap='<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const clrOverride='<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>';
function theme(){
  const colors=[["dk1","000000"],["lt1","FFFFFF"],["dk2","203864"],["lt2","E7E6E6"],["accent1","4472C4"],["accent2","ED7D31"],["accent3","A5A5A5"],["accent4","FFC000"],["accent5","5B9BD5"],["accent6","70AD47"],["hlink","0563C1"],["folHlink","954F72"]];
  const font='<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>';
  const fill='<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line='<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr">'+fill+'<a:prstDash val="solid"/></a:ln>';
  return header+'<a:theme xmlns:a="'+A+'" name="Default"><a:themeElements><a:clrScheme name="Default">'+colors.map(([k,v])=>'<a:'+k+'><a:srgbClr val="'+v+'"/></a:'+k+'>').join("")+'</a:clrScheme><a:fontScheme name="Default"><a:majorFont>'+font+'</a:majorFont><a:minorFont>'+font+'</a:minorFont></a:fontScheme><a:fmtScheme name="Default"><a:fillStyleLst>'+fill.repeat(3)+'</a:fillStyleLst><a:lnStyleLst>'+line.repeat(3)+'</a:lnStyleLst><a:effectStyleLst>'+('<a:effectStyle><a:effectLst/></a:effectStyle>').repeat(3)+'</a:effectStyleLst><a:bgFillStyleLst>'+fill.repeat(3)+'</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
}
export const blankWorksheet=()=>header+'<worksheet xmlns="'+X+'" xmlns:r="'+R+'"><dimension ref="A1"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><sheetData/></worksheet>';
export function blankSlide(){
  const title='<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="762000" y="609600"/><a:ext cx="10668000" cy="1524000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="3200"/></a:pPr><a:r><a:rPr lang="en-US" sz="3200"/><a:t></a:t></a:r><a:endParaRPr lang="en-US" sz="3200"/></a:p></p:txBody></p:sp>';
  return header+'<p:sld'+pptNs+'><p:cSld>'+shapeTree+title+'</p:spTree></p:cSld>'+clrOverride+'</p:sld>';
}
/** Produce valid, small packages locally. No templates, service or binaries
 * are downloaded when creating an Office document. */
export async function createOfficeDocument(extension:string):Promise<ArrayBuffer|undefined>{
  if(extension==="docx"){
    const {Document,Paragraph,Packer}=await import("docx");
    return Packer.toArrayBuffer(new Document({sections:[{children:[new Paragraph("")]}]}));
  }
  if(extension!=="xlsx"&&extension!=="pptx")return;
  const zip=new JSZip();
  if(extension==="xlsx"){
    zip.file("[Content_Types].xml",types([["xl/workbook.xml","spreadsheetml.sheet.main"],["xl/worksheets/sheet1.xml","spreadsheetml.worksheet"]]));
    zip.file("_rels/.rels",rels([["rId1","officeDocument","xl/workbook.xml"]]));
    zip.file("xl/workbook.xml",header+'<workbook xmlns="'+X+'" xmlns:r="'+R+'"><bookViews><workbookView/></bookViews><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets><calcPr fullCalcOnLoad="1"/></workbook>');
    zip.file("xl/_rels/workbook.xml.rels",rels([["rId1","worksheet","worksheets/sheet1.xml"]]));
    zip.file("xl/worksheets/sheet1.xml",blankWorksheet());
  }else{
    zip.file("[Content_Types].xml",types([["ppt/presentation.xml","presentationml.presentation.main"],["ppt/slides/slide1.xml","presentationml.slide"],["ppt/slideMasters/slideMaster1.xml","presentationml.slideMaster"],["ppt/slideLayouts/slideLayout1.xml","presentationml.slideLayout"],["ppt/theme/theme1.xml","theme"]]));
    zip.file("_rels/.rels",rels([["rId1","officeDocument","ppt/presentation.xml"]]));
    zip.file("ppt/presentation.xml",header+'<p:presentation'+pptNs+'><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>');
    zip.file("ppt/_rels/presentation.xml.rels",rels([["rId1","slideMaster","slideMasters/slideMaster1.xml"],["rId2","slide","slides/slide1.xml"]]));
    zip.file("ppt/slides/slide1.xml",blankSlide());
    zip.file("ppt/slides/_rels/slide1.xml.rels",rels([["rId1","slideLayout","../slideLayouts/slideLayout1.xml"]]));
    zip.file("ppt/slideMasters/slideMaster1.xml",header+'<p:sldMaster'+pptNs+'><p:cSld name="Default">'+shapeTree+'</p:spTree></p:cSld>'+clrMap+'<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>');
    zip.file("ppt/slideMasters/_rels/slideMaster1.xml.rels",rels([["rId1","slideLayout","../slideLayouts/slideLayout1.xml"],["rId2","theme","../theme/theme1.xml"]]));
    zip.file("ppt/slideLayouts/slideLayout1.xml",header+'<p:sldLayout'+pptNs+' type="blank" preserve="1"><p:cSld name="Blank">'+shapeTree+'</p:spTree></p:cSld>'+clrOverride+'</p:sldLayout>');
    zip.file("ppt/slideLayouts/_rels/slideLayout1.xml.rels",rels([["rId1","slideMaster","../slideMasters/slideMaster1.xml"]]));
    zip.file("ppt/theme/theme1.xml",theme());
  }
  return zip.generateAsync({type:"arraybuffer",compression:"DEFLATE"});
}
