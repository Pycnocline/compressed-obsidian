import {parseRecord} from "./data-validation.ts";
import {scheduleTimeout,cancelTimeout} from "./runtime-timers.ts";

type WatchSocket=Pick<WebSocket,"readyState"|"send"|"close"|"onopen"|"onmessage"|"onerror"|"onclose">;
/** Notifications are hints only; ordinary authenticated conditional HTTP
 * reads and CAS writes remain authoritative. */
export class VersionWatch{
  private socket?:WatchSocket;
  private timeout?:ReturnType<typeof scheduleTimeout>;
  private retry?:ReturnType<typeof scheduleTimeout>;
  private delay=5000;
  private stopped=false;
  private unsupported=false;
  ready=false;
  constructor(private url:string,private username:string,private password:string,private change:(etag?:string)=>void,private status:()=>void,private factory:(url:string)=>WatchSocket=url=>new WebSocket(url)){}
  start(){
    if(this.stopped||this.unsupported||this.socket||this.retry!==undefined)return;
    let ws:WatchSocket;
    try{ws=this.factory(this.url);}catch{this.reconnect();return;}
    this.socket=ws;
    this.timeout=scheduleTimeout(()=>this.failed(ws),10000);
    ws.onopen=()=>{if(this.socket===ws)try{ws.send(JSON.stringify({type:"auth",mode:"watch",version:2,username:this.username,password:this.password}));}catch{this.failed(ws);}};
    ws.onmessage=e=>{
      if(this.socket!==ws||typeof e.data!=="string"||e.data.length>1024)return;
      try{
        const msg=parseRecord(e.data);
        if(msg.type==="watch-ready"&&msg.version===2){
          cancelTimeout(this.timeout);this.timeout=undefined;this.ready=true;this.delay=5000;this.status();this.change();
        }else if(this.ready&&msg.type==="head-changed"&&typeof msg.etag==="string"&&/^"[a-f0-9]{64}"$/.test(msg.etag))this.change(msg.etag);
        else if(msg.type==="error"){this.unsupported=!this.ready;this.failed(ws);}
      }catch{this.failed(ws);}
    };
    ws.onerror=()=>this.failed(ws);
    ws.onclose=e=>{if(this.socket===ws){if(!this.ready&&e.code===1008)this.unsupported=true;this.failed(ws);}};
  }
  private failed(ws:WatchSocket){
    if(this.socket!==ws)return;
    this.release();
    this.status();
    this.reconnect();
  }
  private release(){
    cancelTimeout(this.timeout);this.timeout=undefined;this.ready=false;
    const ws=this.socket;this.socket=undefined;
    if(ws){ws.onopen=ws.onmessage=ws.onerror=ws.onclose=null;try{ws.close();}catch{/* Socket already closed. */}}
  }
  private reconnect(){
    if(this.stopped||this.unsupported||this.retry!==undefined)return;
    this.retry=scheduleTimeout(()=>{this.retry=undefined;this.start();},this.delay);this.delay=Math.min(120000,this.delay*2);
  }
  close(){this.stopped=true;cancelTimeout(this.retry);this.retry=undefined;this.release();}
}
