import type {CollaborationSession} from "./collaboration-session.ts";
import {nativeReason} from "./compatibility.ts";
import {preserveFormatting} from "./markdown-format.ts";
import {detectSuspiciousCollapse,normalizeLineEndings,validateNoteText} from "./note-integrity.ts";
import {mergeNoteText} from "./sync-text.ts";

const RETRY_DELAY_MS=200;

export interface MarkdownEditorPort {
  getBackingMarkdown():string;
  writeBackingMarkdown(expectedPrevious:string,next:string):boolean;
  isRichActive():boolean;
  canMirrorRich():boolean;
  getRichMarkdown():string|undefined;
  patchRichMarkdown(expectedRich:string,nextMarkdown:string):string|undefined;
  onNeedNativeFallback(nextMarkdown:string):void;
  onRichPatchError(nextMarkdown:string,error:unknown):void;
}

export class MarkdownCollaborationBridge {
  private readonly initialBase:string;
  private editorKnownMarkdown:string;
  private lastRichMarkdown?:string;
  private formatPreserver?:(edited:string)=>string;
  private pendingRichSync=false;
  private retryCancel?:()=>void;
  private unsubSession?:()=>void;
  private unsubText?:()=>void;
  private applyingRemote=false;
  private disposed=false;

  constructor(
    private readonly session:CollaborationSession,
    private readonly port:MarkdownEditorPort,
    initialBase:string,
    private readonly scheduleRetry:(fn:()=>void,ms:number)=>()=>void,
  ){
    this.initialBase=normalizeLineEndings(initialBase);
    this.editorKnownMarkdown=normalizeLineEndings(port.getBackingMarkdown());
  }

  attach():void{
    if(this.disposed||this.unsubSession)return;
    this.unsubSession=this.session.subscribe(()=>this.tryAdopt());
    this.unsubText=this.session.onTextChange((md,meta)=>this.handleRemoteMarkdown(md,meta));
    this.tryAdopt();
  }

  private cancelRetry():void{
    this.retryCancel?.();
    this.retryCancel=undefined;
  }

  private scheduleDeferredRetry():void{
    if(this.disposed||this.retryCancel)return;
    this.retryCancel=this.scheduleRetry(()=>{
      this.retryCancel=undefined;
      if(this.disposed)return;
      if(!this.session.adopted)this.tryAdopt();
      else this.flushDeferredRichSync();
    },RETRY_DELAY_MS);
  }

  private writeBackingGuarded(next:string):boolean{
    const backingBefore=this.port.getBackingMarkdown();
    if(backingBefore===next)return true;
    this.applyingRemote=true;
    try{
      return this.port.writeBackingMarkdown(backingBefore,next);
    }finally{
      this.applyingRemote=false;
    }
  }

  private applyTargetToRich(target:string,fallbackExpected:string):boolean{
    if(!this.port.isRichActive()){
      this.pendingRichSync=false;
      this.cancelRetry();
      this.editorKnownMarkdown=target;
      return true;
    }
    if(nativeReason(target)){
      this.pendingRichSync=false;
      this.cancelRetry();
      this.editorKnownMarkdown=target;
      this.port.onNeedNativeFallback(target);
      return true;
    }
    if(!this.port.canMirrorRich()){
      this.pendingRichSync=true;
      this.scheduleDeferredRetry();
      return false;
    }
    const expectedRich=this.port.getRichMarkdown()??this.lastRichMarkdown??fallbackExpected;
    try{
      const afterRich=this.port.patchRichMarkdown(expectedRich,target);
      if(afterRich!==undefined){
        this.pendingRichSync=false;
        this.cancelRetry();
        this.editorKnownMarkdown=target;
        this.lastRichMarkdown=afterRich;
        this.formatPreserver=preserveFormatting(target,afterRich);
        return true;
      }
      this.pendingRichSync=true;
      this.scheduleDeferredRetry();
      return false;
    }catch(error){
      this.pendingRichSync=false;
      this.cancelRetry();
      this.editorKnownMarkdown=target;
      this.port.onRichPatchError(target,error);
      this.port.onNeedNativeFallback(target);
      return false;
    }
  }

  tryAdopt():void{
    if(this.disposed||this.session.adopted||!this.session.editable)return;
    const local=normalizeLineEndings(this.port.getBackingMarkdown());
    const room=normalizeLineEndings(this.session.markdown);
    const base=this.initialBase;
    let target:string;
    if(local===room){
      target=room;
    }else if(local===base){
      target=room;
    }else if(room===base){
      target=local;
    }else{
      const merged=mergeNoteText(base,local,room,true);
      if(merged===undefined){
        this.session.abort("Local and remote edits overlap. Both versions have been retained; resolve the overlapping changes before joining.",true);
        return;
      }
      target=merged;
    }
    try{
      validateNoteText(target);
    }catch(error){
      this.session.abort(error instanceof Error?error.message:String(error),true);
      return;
    }
    if(target!==local){
      const collapse=detectSuspiciousCollapse(local,target);
      if(collapse){
        this.session.abort(collapse,true);
        return;
      }
    }
    if(target!==room){
      try{
        this.session.applyLocalEdit(room,target);
        this.session.hasMergedDraft=true;
      }catch(error){
        this.session.abort(error instanceof Error?error.message:String(error),true);
        return;
      }
    }
    if(target!==local){
      this.applyingRemote=true;
      try{
        if(!this.port.writeBackingMarkdown(local,target)){
          this.scheduleDeferredRetry();
          return;
        }
        const appliedRich=this.applyTargetToRich(target,local);
        if(!appliedRich&&this.port.isRichActive()&&!nativeReason(target)){
          this.editorKnownMarkdown=local;
        }
      }finally{
        this.applyingRemote=false;
      }
    }else{
      this.editorKnownMarkdown=target;
    }
    this.session.recordDraftProjection(target);
    this.session.adopt();
  }

  handleRichInit(richMd:string):void{
    if(this.disposed)return;
    const rich=normalizeLineEndings(richMd);
    this.lastRichMarkdown=rich;
    this.formatPreserver=preserveFormatting(this.editorKnownMarkdown,rich);
  }

  handleRichChange(richMd:string):string{
    const rich=normalizeLineEndings(richMd);
    if(this.disposed||this.applyingRemote)return this.port.getBackingMarkdown();
    const candidate=this.formatPreserver
      ?normalizeLineEndings(this.formatPreserver(rich))
      :(rich&&this.editorKnownMarkdown.endsWith("\n")&&!rich.endsWith("\n")?rich+"\n":rich);
    this.lastRichMarkdown=rich;
    if(!this.session.adopted){
      this.writeBackingGuarded(candidate);
      this.editorKnownMarkdown=candidate;
      return candidate;
    }
    if(this.session.editable){
      let result:{changed:boolean;markdown:string};
      try{
        result=this.session.applyLocalEdit(this.editorKnownMarkdown,candidate);
      }catch(error){
        this.session.abort(error instanceof Error?error.message:String(error),true);
        return this.port.getBackingMarkdown();
      }
      this.writeBackingGuarded(result.markdown);
      if(result.markdown!==candidate){
        this.pendingRichSync=true;
        this.editorKnownMarkdown=candidate;
        this.scheduleDeferredRetry();
      }else{
        this.editorKnownMarkdown=result.markdown;
      }
      return result.markdown;
    }
    return this.port.getBackingMarkdown();
  }

  handleNativeChange(nextMd:string):void{
    if(this.disposed||this.applyingRemote)return;
    const next=normalizeLineEndings(nextMd);
    if(!this.session.adopted){
      this.editorKnownMarkdown=next;
      return;
    }
    if(!this.session.editable)return;
    let result:{changed:boolean;markdown:string};
    try{
      result=this.session.applyLocalEdit(this.editorKnownMarkdown,next);
    }catch(error){
      this.session.abort(error instanceof Error?error.message:String(error),true);
      return;
    }
    if(result.markdown!==next){
      this.writeBackingGuarded(result.markdown);
    }
    this.editorKnownMarkdown=result.markdown;
  }

  handleAgentOrPropertyEdit(expectedBefore:string,nextMd:string):boolean{
    if(this.disposed||!this.session.adopted||!this.session.editable)return false;
    const before=normalizeLineEndings(expectedBefore);
    const next=normalizeLineEndings(nextMd);
    if(normalizeLineEndings(this.port.getBackingMarkdown())!==before)return false;
    try{
      validateNoteText(next);
    }catch{
      return false;
    }
    if(detectSuspiciousCollapse(before,next))return false;
    let result:{changed:boolean;markdown:string};
    try{
      result=this.session.applyLocalEdit(before,next);
    }catch{
      return false;
    }
    this.applyingRemote=true;
    try{
      const backingBefore=this.port.getBackingMarkdown();
      if(backingBefore!==result.markdown&&!this.port.writeBackingMarkdown(backingBefore,result.markdown))return false;
      this.applyTargetToRich(result.markdown,before);
    }finally{
      this.applyingRemote=false;
    }
    return normalizeLineEndings(this.port.getBackingMarkdown())===result.markdown;
  }

  handleRemoteMarkdown(nextRoomMd:string,meta:{fromUndo:boolean}):void{
    if(this.disposed||!this.session.adopted)return;
    const next=normalizeLineEndings(nextRoomMd);
    try{
      validateNoteText(next);
    }catch(error){
      this.session.abort(error instanceof Error?error.message:String(error),true);
      return;
    }
    const backing=normalizeLineEndings(this.port.getBackingMarkdown());
    if(!meta.fromUndo){
      const collapse=detectSuspiciousCollapse(backing,next);
      if(collapse){
        this.session.abort(collapse,true);
        return;
      }
    }
    this.applyingRemote=true;
    try{
      if(backing!==next&&!this.port.writeBackingMarkdown(backing,next)){
        this.scheduleDeferredRetry();
        return;
      }
      this.applyTargetToRich(next,backing);
    }finally{
      this.applyingRemote=false;
    }
  }

  flushDeferredRichSync():void{
    if(this.disposed||!this.session.adopted||!this.pendingRichSync)return;
    const next=normalizeLineEndings(this.session.markdown);
    if(!this.port.isRichActive()){
      this.pendingRichSync=false;
      this.cancelRetry();
      this.editorKnownMarkdown=next;
      return;
    }
    if(!this.port.canMirrorRich()){
      this.scheduleDeferredRetry();
      return;
    }
    if(nativeReason(next)){
      this.pendingRichSync=false;
      this.cancelRetry();
      this.editorKnownMarkdown=next;
      this.port.onNeedNativeFallback(next);
      return;
    }
    this.applyingRemote=true;
    try{
      const backing=normalizeLineEndings(this.port.getBackingMarkdown());
      if(backing!==next&&!this.port.writeBackingMarkdown(backing,next)){
        this.scheduleDeferredRetry();
        return;
      }
      this.applyTargetToRich(next,this.editorKnownMarkdown);
    }finally{
      this.applyingRemote=false;
    }
  }

  dispose():void{
    this.disposed=true;
    this.cancelRetry();
    this.unsubSession?.();
    this.unsubText?.();
    this.unsubSession=undefined;
    this.unsubText=undefined;
  }
}
