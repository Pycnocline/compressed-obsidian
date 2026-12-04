import {spawn} from "node:child_process";
import {randomBytes, randomInt} from "node:crypto";
import {createSocket} from "node:dgram";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer, createConnection} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";

const loopback="127.0.0.1";
const blockSize=105;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Reserve both protocols, including the alternate and relay ports. Keep
// the entire block outside Linux's ephemeral range so Electron and the
// other host fixtures cannot accidentally be assigned these ports.
async function availableBlock(base){
  const sockets=[];
  try {
    for(let port=base;port<base+blockSize;port++){
      const tcp=createServer();
      await new Promise((resolve,reject)=>{
        tcp.once("error",reject);
        tcp.listen({host:loopback,port,exclusive:true},resolve);
      });
      sockets.push(()=>new Promise(resolve=>tcp.close(resolve)));
      const udp=createSocket("udp4");
      try {
        await new Promise((resolve,reject)=>{
          udp.once("error",reject);
          udp.bind({address:loopback,port,exclusive:true},resolve);
        });
      } catch(error) {
        udp.close();
        throw error;
      }
      sockets.push(()=>new Promise(resolve=>udp.close(resolve)));
    }
    return true;
  } catch(error) {
    if(error.code==="EADDRINUSE"||error.code==="EACCES")return false;
    throw error;
  } finally {
    await Promise.all(sockets.map(close=>close()));
  }
}

async function pickPorts(){
  const [low,high]=(await readFile("/proc/sys/net/ipv4/ip_local_port_range","utf8")).trim().split(/\s+/).map(Number);
  const candidates=[];
  for(let base=10000;base+blockSize<=65536;base+=blockSize){
    if(base+blockSize-1<low||base>high)candidates.push(base);
  }
  while(candidates.length){
    const [base]=candidates.splice(randomInt(candidates.length),1);
    if(await availableBlock(base))return base;
  }
  throw Error("No free non-ephemeral TURN port block");
}

// A live process is not necessarily listening. Verify a real STUN
// transaction on UDP and that the TCP listener accepts connections.
async function probeUdp(port){
  const request=Buffer.alloc(20);
  request.writeUInt16BE(1,0);
  request.writeUInt32BE(0x2112a442,4);
  randomBytes(12).copy(request,8);
  const socket=createSocket("udp4");
  try {
    return await new Promise(resolve=>{
      const timer=setTimeout(()=>resolve(false),500);
      const finish=ok=>{clearTimeout(timer);resolve(ok);};
      socket.once("error",()=>finish(false));
      socket.on("message",(reply,peer)=>{
        if(peer.address===loopback&&peer.port===port&&reply.length>=20&&reply.readUInt16BE(0)===0x0101&&reply.subarray(4,20).equals(request.subarray(4,20)))finish(true);
      });
      socket.send(request,port,loopback,error=>{if(error)finish(false);});
    });
  } finally {socket.close();}
}
async function probeTcp(port){
  const socket=createConnection({host:loopback,port});
  try {
    return await new Promise(resolve=>{
      socket.setTimeout(500,()=>resolve(false));
      socket.once("error",()=>resolve(false));
      socket.once("connect",()=>resolve(true));
    });
  } finally {socket.destroy();}
}

function launch(command,args,options={}){
  const process=spawn(command,args,options);
  const done=new Promise((resolve,reject)=>{
    process.once("error",reject);
    process.once("exit",(code,signal)=>resolve({code,signal}));
  });
  // A spawn error must not become an unhandled rejection during readiness.
  done.catch(()=>{});
  return {process,done};
}

async function stop(child){
  if(child.process.exitCode===null&&child.process.signalCode===null)child.process.kill("SIGTERM");
  const result=await Promise.race([child.done.catch(()=>null),sleep(3000).then(()=>undefined)]);
  if(result===undefined){
    child.process.kill("SIGKILL");
    await child.done.catch(()=>{});
  }
}

const directory=await mkdtemp(join(tmpdir(),"cw-turn-host-"));
const secret=randomBytes(24).toString("hex");
const executable=process.env.TURN_TEST_EXECUTABLE||"turnserver";
let turn,test;
let logs="";
try {
  let base;
  for(let attempt=1;attempt<=3;attempt++){
    base=await pickPorts();
    logs="";
    console.log("Starting isolated TURN on "+base+", relay "+(base+4)+"-"+(base+blockSize-1));
    turn=launch(executable,[
      "-n","--listening-ip="+loopback,"--relay-ip="+loopback,
      "--allow-loopback-peers","--no-multicast-peers","--no-tls","--no-dtls","--no-cli",
      "--use-auth-secret","--static-auth-secret="+secret,"--realm=compressed-fixture",
      "--listening-port="+base,"--alt-listening-port="+(base+1),
      "--tls-listening-port="+(base+2),"--alt-tls-listening-port="+(base+3),
      "--min-port="+(base+4),"--max-port="+(base+blockSize-1),
      "--relay-threads=1","--pidfile="+join(directory,"turn.pid"),"--log-file=stdout","--simple-log"
    ],{stdio:["ignore","pipe","pipe"]});
    const collect=data=>{logs=(logs+data.toString()).slice(-64000);};
    turn.process.stdout.on("data",collect);
    turn.process.stderr.on("data",collect);
    let ready=false;
    const deadline=Date.now()+10000;
    while(Date.now()<deadline){
      if(/Address already in use|Cannot bind local socket/i.test(logs))break;
      if(turn.process.exitCode!==null||turn.process.signalCode!==null)break;
      if(await probeUdp(base)&&await probeTcp(base)){
        // Give all listener threads time to report bind failures.
        await sleep(200);
        ready=!/Address already in use|Cannot bind local socket/i.test(logs);
        if(ready)break;
      }
      await sleep(100);
    }
    if(ready)break;
    await stop(turn);
    turn=undefined;
    console.error("TURN startup failed on port "+base+"\n"+logs.replaceAll(secret,"[fixture secret]"));
    if(attempt===3||!/Address already in use|Cannot bind local socket/i.test(logs))throw Error("TURN listeners did not become ready");
  }
  console.log("PASS TURN UDP STUN and TCP readiness");
  // Do not retry a failed product test or fall back to direct connections.
  // The existing host suite requires a nominated relay candidate.
  test=launch(process.execPath,[join("tests","sync-host.mjs")],{
    env:{...process.env,PEER_ONLY:"1",TURN_TEST_URL:"turn:"+loopback+":"+base,TURN_TEST_SECRET:secret},
    stdio:"inherit"
  });
  const result=await test.done;
  if(result.code!==0)throw Error("TURN host test failed: "+JSON.stringify(result));
} catch(error) {
  console.error(logs.replaceAll(secret,"[fixture secret]"));
  throw error;
} finally {
  if(test)await stop(test);
  if(turn)await stop(turn);
  await rm(directory,{recursive:true,force:true});
}
