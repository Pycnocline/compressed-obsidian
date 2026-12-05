import {FileSystemAdapter,ItemView,Notice,Platform,type Plugin,type WorkspaceLeaf} from "obsidian";
import type {Terminal,IDisposable} from "@xterm/xterm";
import type {FitAddon} from "@xterm/addon-fit";
import {loadOptionalDependency} from "./optional-dependencies";
import {LocalAgentRunner} from "./agent-transport";
import {TerminalTransport,TerminalHttpError,type TerminalHealth,type TerminalSession,type TerminalDimensions} from "./terminal-transport";
import {tr} from "./settings";

export const TERMINAL_VIEW="compressed-terminal";
type PendingInput={data:string;binary:boolean};
type Tab={
  session:TerminalSession;host:HTMLElement;term:Terminal;fit:FitAddon;subscriptions:IDisposable[];
  cursor:number;closed:boolean;reading:boolean;drained:boolean;writeResolve?:()=>void;timer?:ReturnType<typeof setTimeout>;flushTimer?:ReturnType<typeof setTimeout>;
  queue:PendingInput[];queued:number;writing:boolean;desired?:TerminalDimensions;sent:TerminalDimensions;
  error:string;transport:TerminalTransport;
};
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
const MAX_PENDING=128*1024;

export function registerTerminalView(plugin:Plugin){
  plugin.registerView(TERMINAL_VIEW,leaf=>new TerminalView(leaf));
  const open=async()=>{
    const workspace=plugin.app.workspace;
    const leaf=workspace.getLeavesOfType(TERMINAL_VIEW)[0]??workspace.getRightLeaf(false);
    if(!leaf)throw Error(tr("Right sidebar is unavailable","右侧栏不可用"));
    if(leaf.view.getViewType()!==TERMINAL_VIEW)await leaf.setViewState({type:TERMINAL_VIEW,active:true});
    await workspace.revealLeaf(leaf);await leaf.loadIfDeferred();
  };
  const run=()=>{void open().catch(e=>new Notice(message(e)));};
  plugin.addCommand({id:"open-terminal",name:tr("Open terminal","打开终端"),callback:run});
  plugin.addRibbonIcon("terminal",tr("Terminal","终端"),run);
  plugin.register(()=>plugin.app.workspace.detachLeavesOfType(TERMINAL_VIEW));
}

export class TerminalView extends ItemView{
  private root!:HTMLElement;
  private status!:HTMLElement;
  private details!:HTMLElement;
  private body!:HTMLElement;
  private controls!:HTMLElement;
  private profile!:HTMLSelectElement;
  private sessions!:HTMLSelectElement;
  private remoteUrl!:HTMLInputElement;
  private remoteToken!:HTMLInputElement;
  private localButton!:HTMLButtonElement;
  private remoteButton!:HTMLButtonElement;
  private startButton!:HTMLButtonElement;
  private closeButton!:HTMLButtonElement;
  private disconnectButton!:HTMLButtonElement;
  private runner?:LocalAgentRunner;
  private transport?:TerminalTransport;
  private health?:TerminalHealth;
  private tabs=new Map<string,Tab>();
  private active="";
  private disposed=false;
  private connecting=false;
  private generation=0;
  private fontSize=13;
  private observer?:ResizeObserver;
  private fitFrame?:number;
  private creating=false;
  getViewType(){return TERMINAL_VIEW;}
  getDisplayText(){return tr("Terminal","终端");}
  getIcon(){return "terminal";}
  private button(parent:HTMLElement,label:string,run:()=>void){
    const b=parent.createEl("button",{text:label});b.type="button";b.addEventListener("click",run);return b;
  }
  private localRoot(){
    const adapter=this.app.vault.adapter;
    return Platform.isDesktopApp&&adapter instanceof FileSystemAdapter?adapter.getBasePath():undefined;
  }
  async onOpen(){
    this.disposed=false;
    this.contentEl.empty();this.contentEl.addClass("cw-terminal-host");
    this.root=this.contentEl.createDiv({cls:"cw-terminal"});
    this.details=this.root.createDiv({cls:"cw-terminal-details"});
    const path=this.localRoot();
    this.details.createEl("p",{text:tr("A terminal runs real OS commands with your account's permissions. Files are changed directly, without the Agent review workflow.","终端以当前系统账户权限执行真实命令，直接修改文件，不经过智能体的审查应用流程。")});
    if(path)this.details.createEl("p",{cls:"cw-terminal-path",text:tr("Local working directory: ","本机初始工作目录：")+path});
    else this.details.createEl("p",{text:tr("This device cannot launch a desktop helper. Use an explicitly started Termux or trusted remote PTY helper.","此设备无法启动桌面运行端，可连接手动启动的 Termux 或可信远程 PTY 运行端。")});
    const connections=this.details.createDiv({cls:"cw-terminal-buttons"});
    this.localButton=this.button(connections,tr("Allow local terminal","授权并连接本机终端"),()=>{void this.connectLocal();});this.localButton.disabled=!path;
    const remote=this.details.createDiv({cls:"cw-terminal-remote"});
    this.remoteUrl=remote.createEl("input",{type:"url",placeholder:"https://runner.example/"});this.remoteUrl.setAttribute("aria-label",tr("Terminal endpoint","终端地址"));
    this.remoteToken=remote.createEl("input",{type:"password",placeholder:tr("Separate terminal token","独立终端令牌")});this.remoteToken.autocomplete="off";this.remoteToken.setAttribute("aria-label",tr("Terminal token","终端令牌"));
    this.remoteButton=this.button(remote,tr("Connect trusted helper","连接可信运行端"),()=>{void this.connectRemote();});
    this.status=this.root.createDiv({cls:"cw-terminal-status",text:tr("Not connected","未连接")});this.status.setAttribute("role","status");
    this.controls=this.root.createDiv({cls:"cw-terminal-controls"});
    this.profile=this.controls.createEl("select");this.profile.setAttribute("aria-label",tr("Installed shell or CLI","已安装的 Shell 或 CLI"));
    this.startButton=this.button(this.controls,tr("New session","新建会话"),()=>{void this.create();});
    this.sessions=this.controls.createEl("select");this.sessions.setAttribute("aria-label",tr("Terminal sessions","终端会话"));this.sessions.addEventListener("change",()=>this.select(this.sessions.value));
    this.closeButton=this.button(this.controls,tr("Close session","关闭会话"),()=>{void this.closeSession();});
    const tools=this.root.createDiv({cls:"cw-terminal-buttons"});
    this.button(tools,"A−",()=>this.zoom(-1)).setAttribute("aria-label",tr("Decrease font size","缩小字体"));
    this.button(tools,"A+",()=>this.zoom(1)).setAttribute("aria-label",tr("Increase font size","放大字体"));
    this.button(tools,"Ctrl+C",()=>{const t=this.tabs.get(this.active);if(t){this.enqueue(t,"\x03",false);t.term.focus();}});
    this.disconnectButton=this.button(tools,tr("Disconnect","断开连接"),()=>{this.disconnect();});
    this.body=this.root.createDiv({cls:"cw-terminal-body"});
    this.observer=new ResizeObserver(()=>this.scheduleFit());this.observer.observe(this.body);
    this.update();
  }
  private showStatus(value:string){if(!this.disposed)this.status.textContent=value;}
  private update(){
    if(this.disposed)return;
    this.details.hidden=!!this.transport;
    this.localButton.disabled=!this.localRoot()||this.connecting;
    this.remoteButton.disabled=this.connecting;
    this.startButton.disabled=!this.health?.pty||!this.profile.value||this.creating||this.tabs.size>=8;
    this.profile.disabled=!this.health?.pty||this.creating;
    this.sessions.disabled=this.tabs.size===0;
    this.closeButton.disabled=!this.active||this.creating;
    this.disconnectButton.disabled=!this.transport&&!this.connecting;
    this.controls.hidden=!this.transport;
  }
  private async connectLocal(){
    const root=this.localRoot();if(!root||this.connecting||this.transport)return;
    await this.connect(async()=>{
      const runner=this.runner=new LocalAgentRunner(root);
      const connection=await runner.connect();return new TerminalTransport(connection);
    });
  }
  private async connectRemote(){
    if(this.connecting||this.transport)return;
    const url=this.remoteUrl.value,token=this.remoteToken.value;
    this.remoteToken.value="";
    await this.connect(async()=>new TerminalTransport({url,token}));
  }
  private async connect(factory:()=>Promise<TerminalTransport>){
    const generation=++this.generation;
    this.connecting=true;this.update();this.showStatus(tr("Connecting to PTY helper…","正在连接 PTY 运行端…"));
    try{
      const transport=await factory(),health=await transport.health();
      if(this.disposed||generation!==this.generation)return;
      if(!health.pty)throw Error(health.reason||"PTY unavailable");
      const existing=await transport.list();
      if(this.disposed||generation!==this.generation)return;
      this.transport=transport;this.health=health;
      this.profile.empty();
      for(const p of health.profiles){const option=this.profile.createEl("option",{text:p.name,value:p.id});option.value=p.id;}
      for(const session of existing){
        if(this.disposed||generation!==this.generation)break;
        await this.attach(session,transport,generation);
      }
      if(this.disposed||generation!==this.generation)return;
      this.renderSessions();
      this.showStatus(health.device+" · "+health.platform+" · "+health.cwd);
    }catch(e){
      if(generation===this.generation&&!this.disposed){this.disconnect(false);this.showStatus(message(e));}
    }finally{
      if(generation===this.generation){this.connecting=false;this.update();}
    }
  }
  private async makeTab(transport:TerminalTransport,generation:number){
    const [{Terminal},{FitAddon}]=await Promise.all([loadOptionalDependency("@xterm/xterm"),loadOptionalDependency("@xterm/addon-fit")]);
    if(this.disposed||generation!==this.generation)throw Error("Terminal connection changed");
    // Use xterm's own composition textarea, VT parser and keyboard handling;
    // no keydown-to-text emulation (which breaks Chinese IME).
    const host=this.body.createDiv({cls:"cw-terminal-instance"});
    const win=host.ownerDocument.defaultView!;
    const style=win.getComputedStyle(host);
    const background=style.backgroundColor,foreground=style.color;
    // CSS variables may resolve to arbitrary CSS syntax; xterm uses actual
    // computed colors from the host rather than assuming hex.
    const term=new Terminal({fontFamily:style.fontFamily||"monospace",fontSize:this.fontSize,cursorBlink:true,scrollback:5000,allowProposedApi:false,
      theme:{background:background||"#1e1e1e",foreground:foreground||"#e8e8e8"}});
    const fit=new FitAddon();
    try{term.loadAddon(fit);term.open(host);host.hidden=true;}
    catch(e){term.dispose();host.remove();throw e;}
    const tab:Tab={session:{id:"",profile:"",cwd:"",exit:null,cols:80,rows:24},host,term,fit,subscriptions:[],cursor:0,closed:false,reading:false,drained:false,queue:[],queued:0,writing:false,sent:{cols:80,rows:24},error:"",transport};
    return tab;
  }
  private async attach(session:TerminalSession,transport:TerminalTransport,generation:number){
    if(this.tabs.has(session.id))return;
    const tab=await this.makeTab(transport,generation);
    this.bindTab(tab,session);
  }
  private bindTab(tab:Tab,session:TerminalSession){
    tab.session=session;tab.sent={cols:session.cols,rows:session.rows};this.tabs.set(session.id,tab);
    tab.subscriptions.push(tab.term.onData(data=>this.enqueue(tab,data,false)),tab.term.onBinary(data=>this.enqueue(tab,data,true)),
      tab.term.onResize(({cols,rows})=>this.queueResize(tab,{cols,rows})));
    this.select(session.id);this.poll(tab);
  }
  private async create(){
    const transport=this.transport,generation=this.generation,profile=this.profile.value;
    if(!transport||!profile||this.creating||this.tabs.size>=8)return;
    this.creating=true;this.update();
    let tab:Tab|undefined,session:TerminalSession|undefined;
    try{
      tab=await this.makeTab(transport,generation);
      // Measure the new terminal in its actual visible pane before spawn.
      const old=this.tabs.get(this.active);if(old)old.host.hidden=true;
      tab.host.hidden=false;
      if(tab.host.clientWidth>0&&tab.host.clientHeight>0)tab.fit.fit();
      const dimensions=this.dimensions(tab);
      session=await transport.create(profile,dimensions);
      if(this.disposed||generation!==this.generation){await transport.close(session.id).catch(()=>{});throw Error("Terminal connection changed");}
      this.bindTab(tab,session);tab.term.focus();tab=undefined;this.renderSessions();
    }catch(e){
      if(tab)this.destroyTab(tab);
      if(!this.disposed&&generation===this.generation){
        this.select(this.active);this.showStatus(message(e));
      }
    }finally{
      if(generation===this.generation){this.creating=false;this.update();}
    }
  }
  private dimensions(tab:Tab){
    return {cols:Math.max(2,Math.min(500,tab.term.cols)),rows:Math.max(2,Math.min(300,tab.term.rows))};
  }
  private select(id:string){
    this.active=this.tabs.has(id)?id:"";
    for(const [key,tab] of this.tabs)tab.host.hidden=key!==this.active;
    const tab=this.tabs.get(this.active);
    if(tab){this.sessions.value=id;this.showTabStatus(tab);this.scheduleFit();}
    else if(this.health)this.showStatus(this.health.device+" · "+this.health.platform+" · "+this.health.cwd);
    this.update();
  }
  private renderSessions(){
    this.sessions.empty();
    for(const [id,tab] of this.tabs){
      const profile=this.health?.profiles.find(p=>p.id===tab.session.profile)?.name||tab.session.profile;
      this.sessions.createEl("option",{value:id,text:profile+" · "+id.slice(0,6)+(tab.session.exit?" ("+tr("exited","已退出")+")":"")});
    }
    this.sessions.value=this.active;this.update();
  }
  private showTabStatus(tab:Tab){
    if(this.active!==tab.session.id)return;
    const suffix=tab.error?" · "+tab.error:tab.session.exit?" · "+tr("Exit code ","退出码 ")+tab.session.exit.code:"";
    this.showStatus((this.health?.device||"")+" · "+tab.session.cwd+suffix);
  }
  private scheduleFit(){
    if(this.disposed||this.fitFrame!==undefined)return;
    this.fitFrame=this.contentEl.ownerDocument.defaultView!.requestAnimationFrame(()=>{
      this.fitFrame=undefined;
      const tab=this.tabs.get(this.active);
      if(!tab||tab.closed||tab.host.clientWidth<1||tab.host.clientHeight<1)return;
      try{tab.fit.fit();this.queueResize(tab,this.dimensions(tab));}catch(e){tab.error=message(e);this.showTabStatus(tab);}
    });
  }
  private zoom(delta:number){
    this.fontSize=Math.min(28,Math.max(9,this.fontSize+delta));
    for(const tab of this.tabs.values())tab.term.options.fontSize=this.fontSize;
    this.scheduleFit();
  }
  private queueResize(tab:Tab,dimensions:TerminalDimensions){
    if(tab.closed||tab.session.exit)return;
    const next={cols:Math.max(2,Math.min(500,dimensions.cols)),rows:Math.max(2,Math.min(300,dimensions.rows))};
    if(next.cols===tab.sent.cols&&next.rows===tab.sent.rows&&!tab.writing){tab.desired=undefined;return;}
    tab.desired=next;this.flushSoon(tab);
  }
  private enqueue(tab:Tab,data:string,binary:boolean){
    if(!data||tab.closed||tab.session.exit)return;
    if(tab.queued+data.length>MAX_PENDING){tab.error=tr("Input queue full; input was not sent","输入队列已满，本次输入未发送");this.showTabStatus(tab);return;}
    // Preserve order and Unicode surrogate pairs when splitting large pastes.
    for(let offset=0;offset<data.length;){
      let end=Math.min(offset+8192,data.length);
      if(end<data.length&&/[\uD800-\uDBFF]/.test(data[end-1]!))end--;
      const chunk=data.slice(offset,end);offset=end;
      const last=tab.queue[tab.queue.length-1];
      if(last&&last.binary===binary&&last.data.length+chunk.length<=8192)last.data+=chunk;
      else tab.queue.push({data:chunk,binary});
      tab.queued+=chunk.length;
    }
    this.flushSoon(tab);
  }
  private flushSoon(tab:Tab){
    if(tab.closed||tab.writing||tab.flushTimer)return;
    tab.flushTimer=setTimeout(()=>{tab.flushTimer=undefined;void this.flush(tab);},12);
  }
  private async flush(tab:Tab){
    if(tab.writing||tab.closed||tab.session.exit)return;
    tab.writing=true;
    try{
      while(!tab.closed&&!tab.session.exit&&(tab.desired||tab.queue.length)){
        if(tab.desired){const dimensions=tab.desired;tab.desired=undefined;await tab.transport.resize(tab.session.id,dimensions);tab.sent=dimensions;}
        const next=tab.queue.shift();
        if(next){tab.queued-=next.data.length;await tab.transport.input(tab.session.id,next.data,next.binary);}
      }
    }catch(e){
      // Never retry an ambiguous write: the helper may have received it
      // before the connection failed. Discard unsent input visibly.
      tab.queue=[];tab.queued=0;tab.desired=undefined;tab.error=tr("Input/resize failed; unsent input discarded: ","输入或缩放失败，未发送的输入已丢弃：")+message(e);this.showTabStatus(tab);
    }finally{
      tab.writing=false;if(!tab.closed&&(tab.queue.length||tab.desired))this.flushSoon(tab);
    }
  }
  private poll(tab:Tab){
    if(tab.closed||tab.reading||tab.drained)return;
    tab.reading=true;
    void (async()=>{
      let wait=tab.session.id===this.active?80:250;
      try{
        const result=await tab.transport.read(tab.session.id,tab.cursor);
        if(tab.closed)return;
        if(result.gap){tab.term.reset();tab.term.writeln(tr("[Output history truncated while disconnected]","[断开期间的部分终端输出已被回收]"));}
        if(result.data)await new Promise<void>(resolve=>{tab.writeResolve=resolve;tab.term.write(result.data,resolve);});
        tab.writeResolve=undefined;
        if(tab.closed)return;
        tab.cursor=result.cursor;
        if(result.exit){tab.drained=true;tab.session.exit=result.exit;tab.term.options.disableStdin=true;this.renderSessions();}
        if(tab.error.startsWith("PTY connection: ")||tab.error.startsWith("PTY 连接："))tab.error="";
        this.showTabStatus(tab);
        if(result.data)wait=15;
      }catch(e){
        if(!tab.closed){
          if(e instanceof TerminalHttpError&&e.status===404){tab.drained=true;tab.session.exit={code:-1,signal:null};tab.term.options.disableStdin=true;tab.error=tr("Session expired or closed on helper","运行端会话已回收或关闭");this.renderSessions();}
          else{tab.error=tr("PTY connection: ","PTY 连接：")+message(e);wait=1500;}
          this.showTabStatus(tab);
        }
      }finally{
        tab.reading=false;
        if(!tab.closed&&!tab.drained)tab.timer=setTimeout(()=>this.poll(tab),wait);
      }
    })();
  }
  private async closeSession(){
    const tab=this.tabs.get(this.active);
    if(!tab||this.creating)return;
    try{await tab.transport.close(tab.session.id);}
    catch(e){if(!(e instanceof TerminalHttpError&&e.status===404)){if(!tab.closed){tab.error=message(e);this.showTabStatus(tab);}return;}}
    if(tab.closed)return;
    this.tabs.delete(tab.session.id);this.destroyTab(tab);this.select(this.tabs.keys().next().value??"");this.renderSessions();
  }
  private destroyTab(tab:Tab){
    if(tab.closed)return;tab.closed=true;tab.writeResolve?.();clearTimeout(tab.timer);clearTimeout(tab.flushTimer);
    for(const subscription of tab.subscriptions)subscription.dispose();
    tab.term.dispose();tab.host.remove();
  }
  private disconnect(show=true){
    ++this.generation;this.connecting=false;this.creating=false;
    // A local helper owns only this terminal view and is stopped on close.
    // A remote helper may be reattached; its independent idle reaper
    // disposes sessions if the client never reconnects.
    this.runner?.dispose();this.runner=undefined;
    this.transport=undefined;this.health=undefined;
    for(const tab of this.tabs.values())this.destroyTab(tab);
    this.tabs.clear();this.active="";
    if(!this.disposed){this.profile.empty();this.sessions.empty();this.update();if(show)this.showStatus(tr("Disconnected. Remote sessions can be reattached until idle timeout.","已断开。远程会话可在空闲回收前重新连接。"));}
  }
  async onClose(){
    this.disposed=true;this.observer?.disconnect();this.observer=undefined;
    if(this.fitFrame!==undefined)this.contentEl.ownerDocument.defaultView?.cancelAnimationFrame(this.fitFrame);
    this.fitFrame=undefined;this.disconnect();this.contentEl.empty();
  }
}
