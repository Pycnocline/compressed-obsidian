import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chmod,mkdtemp,mkdir,readFile,rm,stat,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {deflateRawSync} from "node:zlib";
import {
  SERVER_VERSION,
  compareVersions,
  parseSemver,
  selectLatestRelease,
} from "../sync-server/version.mjs";
import {
  applyUpdateFromZip,
  extractZip,
  parseChecksums,
  rollbackUpdate,
  runUpdateCli,
  verifySha256,
} from "../sync-server/update.mjs";
import {RoomCrypto,clearRoomCryptoCache} from "../src/collaboration-session.ts";

const CRC_TABLE=(()=>{
  const table=new Uint32Array(256);
  for(let i=0;i<256;i++){
    let c=i;
    for(let j=0;j<8;j++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
    table[i]=c>>>0;
  }
  return table;
})();

function crc32(bytes:Buffer){
  let c=0xffffffff;
  for(let i=0;i<bytes.length;i++)c=CRC_TABLE[(c^bytes[i]!)&0xff]!^(c>>>8);
  return (c^0xffffffff)>>>0;
}

function buildZip(entries:Array<{name:string;content:string|Buffer;deflate?:boolean}>){
  const locals:Buffer[]=[];
  const centrals:Buffer[]=[];
  let offset=0;
  for(const entry of entries){
    const nameBuf=Buffer.from(entry.name,"utf8");
    const raw=Buffer.isBuffer(entry.content)?entry.content:Buffer.from(entry.content,"utf8");
    const compressed=entry.deflate?deflateRawSync(raw):raw;
    const method=entry.deflate?8:0;
    const crc=crc32(raw);

    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(0,6);
    local.writeUInt16LE(method,8);
    local.writeUInt32LE(crc,14);
    local.writeUInt32LE(compressed.length,18);
    local.writeUInt32LE(raw.length,22);
    local.writeUInt16LE(nameBuf.length,26);
    locals.push(local,nameBuf,compressed);

    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0,8);
    central.writeUInt16LE(method,10);
    central.writeUInt32LE(crc,16);
    central.writeUInt32LE(compressed.length,20);
    central.writeUInt32LE(raw.length,24);
    central.writeUInt16LE(nameBuf.length,28);
    central.writeUInt32LE(offset,42);
    centrals.push(central,nameBuf);

    offset+=local.length+nameBuf.length+compressed.length;
  }
  const cd=Buffer.concat(centrals);
  const eocd=Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50,0);
  eocd.writeUInt16LE(entries.length,8);
  eocd.writeUInt16LE(entries.length,10);
  eocd.writeUInt32LE(cd.length,12);
  eocd.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,cd,eocd]);
}

test("semver parsing, comparison and prerelease-aware release selection",()=>{
  assert.deepEqual(parseSemver("v0.16.20-rc.1"),{major:0,minor:16,patch:20,prerelease:["rc","1"],raw:"0.16.20-rc.1"});
  assert.equal(parseSemver("not-a-version"),null);
  assert.equal(compareVersions("0.16.20","0.16.19"),1);
  assert.equal(compareVersions("0.16.19","0.16.20"),-1);
  assert.equal(compareVersions("0.16.20","0.16.20"),0);
  assert.equal(compareVersions("0.16.20","0.16.20-rc.1"),1);
  assert.equal(compareVersions("0.16.20-rc.2","0.16.20-rc.10"),-1);
  const picked=selectLatestRelease([
    {tag_name:"0.16.19",draft:false,prerelease:true,html_url:"https://example/19",assets:[]},
    {tag_name:"0.16.21",draft:true,prerelease:false,html_url:"https://example/21",assets:[]},
    {
      tag_name:"0.16.20",
      draft:false,
      prerelease:true,
      html_url:"https://example/20",
      published_at:"2026-12-20T00:00:00Z",
      assets:[
        {name:"sync-server.zip",browser_download_url:"https://example/sync-server.zip",size:1234,digest:"sha256:"+"a".repeat(64)},
        {name:"SHA256SUMS.txt",browser_download_url:"https://example/SHA256SUMS.txt"},
      ],
    },
  ]);
  assert.equal(picked?.version,"0.16.20");
  assert.equal(picked?.prerelease,true);
  assert.equal(picked?.zipUrl,"https://example/sync-server.zip");
  assert.equal(picked?.checksumsUrl,"https://example/SHA256SUMS.txt");
});

test("extractZip supports stored/deflate entries and rejects unsafe or corrupted archives",()=>{
  const zip=buildZip([
    {name:"sync-server/server.mjs",content:"export const ok = true;\n",deflate:true},
    {name:"sync-server/package.json",content:'{"version":"0.16.20"}',deflate:false},
  ]);
  const extracted=extractZip(zip);
  assert.equal(extracted.get("sync-server/server.mjs")?.toString("utf8"),"export const ok = true;\n");
  assert.equal(extracted.get("sync-server/package.json")?.toString("utf8"),'{"version":"0.16.20"}');

  const traversal=buildZip([{name:"../escape.txt",content:"bad"}]);
  assert.throws(()=>extractZip(traversal),/traversal/i);
  const absolute=buildZip([{name:"/etc/passwd",content:"bad"}]);
  assert.throws(()=>extractZip(absolute),/Absolute/i);

  const corrupted=buildZip([{name:"sync-server/a.txt",content:"hello"}]);
  const cdPos=corrupted.readUInt32LE(corrupted.length-6);
  corrupted.writeUInt32LE(0xdeadbeef,cdPos+16);
  assert.throws(()=>extractZip(corrupted),/CRC-32 mismatch/);
});

test("parseChecksums and verifySha256 validate release integrity",()=>{
  const data=Buffer.from("release-payload");
  const hex=createHash("sha256").update(data).digest("hex");
  const map=parseChecksums(`${hex}  sync-server.zip\n${"0".repeat(64)} *main.js\n`);
  assert.equal(map.get("sync-server.zip"),hex);
  assert.equal(map.get("main.js"),"0".repeat(64));
  assert.equal(verifySha256(data,"sha256:"+hex),hex);
  assert.throws(()=>verifySha256(data,"0".repeat(64)),/SHA-256 mismatch/);
});

test("applyUpdateFromZip and rollbackUpdate preserve runtime state and support CLI updates",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cw-sync-update-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,"data"),{recursive:true});
  await mkdir(join(dir,"config"),{recursive:true});
  await writeFile(join(dir,"package.json"),JSON.stringify({version:"0.16.19"}));
  await writeFile(join(dir,"package-lock.json"),JSON.stringify({lockfileVersion:3,version:"0.16.19"}));
  await writeFile(join(dir,"server.mjs"),"// old server\n");
  await writeFile(join(dir,".env"),"SYNC_USERNAME=keep\n");
  await writeFile(join(dir,"data",".admin-registry.json"),'{"keep":true}');
  await writeFile(join(dir,"data",".repository-key"),"secret-key");
  await writeFile(join(dir,"config","accounts.json"),"[]");
  await writeFile(join(dir,"update.sh"),"#!/usr/bin/env bash\necho old\n");
  await chmod(join(dir,"update.sh"),0o644);

  const zip=buildZip([
    {name:"sync-server/package.json",content:JSON.stringify({version:"0.16.21"}),deflate:true},
    {name:"sync-server/package-lock.json",content:JSON.stringify({lockfileVersion:3,version:"0.16.21"}),deflate:true},
    {name:"sync-server/server.mjs",content:"// new server\n",deflate:true},
    {name:"sync-server/new-helper.mjs",content:"export const x = 1;\n",deflate:false},
    {name:"sync-server/update.sh",content:"#!/usr/bin/env bash\necho new\n",deflate:false},
    // Malicious/runtime files inside zip must never overwrite local state.
    {name:"sync-server/.env",content:"OVERWRITTEN=1"},
    {name:"sync-server/data/.repository-key",content:"bad"},
    {name:"sync-server/config/accounts.json",content:"bad"},
  ]);
  const sha=createHash("sha256").update(zip).digest("hex");

  await assert.rejects(
    ()=>applyUpdateFromZip({targetDir:dir,zipBuffer:zip,targetVersion:"0.16.21"}),
    /unverified/i,
  );
  await assert.rejects(
    ()=>applyUpdateFromZip({targetDir:dir,zipBuffer:zip,targetVersion:"0.16.21",expectedSha256:"0".repeat(64)}),
    /SHA-256 mismatch/,
  );

  const applied=await applyUpdateFromZip({targetDir:dir,zipBuffer:zip,targetVersion:"0.16.21",expectedSha256:sha});
  assert.equal(applied.previousVersion,"0.16.19");
  assert.equal(applied.targetVersion,"0.16.21");
  assert.equal(applied.dependenciesChanged,true);
  assert.equal(await readFile(join(dir,"server.mjs"),"utf8"),"// new server\n");
  assert.equal(await readFile(join(dir,"new-helper.mjs"),"utf8"),"export const x = 1;\n");
  assert.equal(await readFile(join(dir,".env"),"utf8"),"SYNC_USERNAME=keep\n");
  assert.equal(await readFile(join(dir,"data",".repository-key"),"utf8"),"secret-key");
  assert.equal(await readFile(join(dir,"config","accounts.json"),"utf8"),"[]");
  const shMode=(await stat(join(dir,"update.sh"))).mode&0o111;
  assert(shMode>0,"update.sh must be executable");

  const rolled=await rollbackUpdate({targetDir:dir,backupName:applied.backupName});
  assert.equal(rolled.previousVersion,"0.16.19");
  assert.equal(await readFile(join(dir,"server.mjs"),"utf8"),"// old server\n");
  await assert.rejects(stat(join(dir,"new-helper.mjs")),{code:"ENOENT"});
  assert.equal(await readFile(join(dir,".env"),"utf8"),"SYNC_USERNAME=keep\n");

  const logs:string[]=[];
  const mockFetch=async(url:string)=>{
    if(url.includes("/releases?")){
      return new Response(JSON.stringify([{
        tag_name:"0.16.22",
        draft:false,
        prerelease:true,
        html_url:"https://example/0.16.22",
        assets:[
          {name:"sync-server.zip",browser_download_url:"https://example/dl/sync-server.zip"},
          {name:"SHA256SUMS.txt",browser_download_url:"https://example/dl/SHA256SUMS.txt"},
        ],
      }]),{status:200,headers:{"content-type":"application/json"}});
    }
    if(url.endsWith("/SHA256SUMS.txt"))return new Response(`${sha}  sync-server.zip\n`,{status:200});
    if(url.endsWith("/sync-server.zip"))return new Response(zip,{status:200});
    return new Response("not found",{status:404});
  };
  await runUpdateCli(["--dir",dir,"--check"],{fetchImpl:mockFetch as any,log:m=>logs.push(m)});
  assert(logs.some(l=>l.includes("Update available")));
  logs.length=0;
  await runUpdateCli(["--dir",dir],{fetchImpl:mockFetch as any,log:m=>logs.push(m)});
  assert.equal(await readFile(join(dir,"server.mjs"),"utf8"),"// new server\n");
  assert.equal(SERVER_VERSION,JSON.parse(await readFile("manifest.json","utf8")).version);
});

test("RoomCrypto caches derived keys per room/passphrase and clears cleanly",async()=>{
  clearRoomCryptoCache();
  const cfg={
    url:"https://sync.example/vault/demo/",
    allowHttp:false,
    username:"u",
    password:"p",
    passphrase:"a-strong-passphrase-1234",
    document:"Note.md",
    displayName:"Tester",
  };
  const first=await RoomCrypto.create(cfg);
  const second=await RoomCrypto.create(cfg);
  assert.equal(first,second,"repeat RoomCrypto.create should reuse cached key");
  clearRoomCryptoCache();
  const third=await RoomCrypto.create(cfg);
  assert.notEqual(first,third,"clearRoomCryptoCache should drop cached instance");
  assert.equal(first.room,third.room,"derived room identity must remain stable");
});
