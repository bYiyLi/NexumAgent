import test from "node:test";
import assert from "node:assert/strict";
import { comparePixels, createVisualDebuggingController, validateMp4Container } from "../browser-extension/visual-debugging.js";

const image = values => ({ width: values.length / 4, height: 1, data: new Uint8ClampedArray(values) });
// Structural stream fixture; real AV1 decoding is checked separately in native Chrome.
const mp4 = (size = 48) => {
  const bytes = new Uint8Array(size), view = new DataView(bytes.buffer);
  bytes.set([0,0,0,24,102,116,121,112,105,115,111,109]);
  bytes.set([0,0,0,8,109,111,111,118],24);
  view.setUint32(32,size-32);bytes.set([109,100,97,116],36);return bytes;
};
const settle = async () => { for (let i=0; i<10; i++) await Promise.resolve(); };

function fixture({ frames = [], payload = mp4(), unsupported = false, failStop = false, initialReadFailures = 0,
  initialReadError = new Error("Read failed") } = {}) {
  const calls = [], persisted = [], scheduled = new Map();
  let sequence = 0, now = 0, running = false, available = 12, stoppingFailure = failStop;
  const target = { bootId:"boot", browserId:"browser", browserSessionId:"session", generation:1,
    tabId:"1", pageVersion:1, controlEpoch:"epoch" };
  const view = { pageX:0, pageY:0, clientWidth:10, clientHeight:10, scale:1 };
  const lease = { id:"lease", nativeStreams:new Map() };
  const chrome = { debugger:{ async sendCommand(source, method, args) {
    calls.push({source,method,args});
    if (method === "Page.startScreenRecording") {
      if (unsupported) throw new Error("'Page.startScreenRecording' wasn't found");
      running = true; return {stream:"stream"};
    }
    if (method === "Page.stopScreenRecording") {
      if (stoppingFailure) { stoppingFailure=false; throw new Error("Native connection failed"); }
      if (!running) throw new Error("No active screen recording");
      running=false; available=payload.length; return {stream:"stream"};
    }
    if (method === "IO.read") {
      if (initialReadFailures-- > 0) throw initialReadError;
      const bytes=payload.subarray(args.offset, Math.min(available,args.offset+args.size));
      return {data:Buffer.from(bytes).toString("base64"),base64Encoded:true,eof:args.offset+bytes.length>=available};
    }
    if (method === "IO.close") return {};
    throw new Error("Unexpected native call "+method);
  } } };
  const ctx = { lease,target,started:performance.now(),budgetMs:60000,signal:new AbortController().signal,
    router:{actionResult:()=>({target:{...target}}),
      page:async()=>1,
      send:async(_ctx,method,args)=>method==="Page.getLayoutMetrics"?{cssVisualViewport:{...view}}:chrome.debugger.sendCommand({tabId:1},method,args),
      screenshot:async()=>new Uint8Array([1,2,3]),
    } };
  const codec={decode:async()=>frames.shift(),png:async pixels=>new Uint8Array([137,80,78,71,...pixels.data])};
  const controller = createVisualDebuggingController({chrome,
    persist:async()=>persisted.push({recording:lease.screenRecordingTabs?.has(1)===true,streams:[...(lease.nativeStreams.get(1)??[])]}),
    codec,
    clock:()=>now,
    schedule:(callback,ms)=>{const id=++sequence;scheduled.set(id,{callback,at:now+ms});return id;},
    cancelSchedule:id=>scheduled.delete(id),
  });
  return {controller,ctx,lease,target,view,calls,persisted,scheduled,chrome,codec,
    advance:async ms=>{now+=ms;const due=[...scheduled].filter(([,value])=>value.at<=now).sort((a,b)=>a[1].at-b[1].at);for(const [id,value]of due){if(!scheduled.delete(id))continue;value.callback();}await settle();},
    makeAvailable:amount=>{available=amount;},
  };
}

test("pixel comparison counts real channel changes and emits only changed pixels", () => {
  const before=image([10,20,30,255,40,50,60,255]);
  const after=image([10,20,30,255,45,50,60,255]);
  assert.deepEqual(comparePixels(before,after),{changed:true,changedPixels:1,totalPixels:2,pixelChangeRatio:.5});
  assert.equal(comparePixels(before,after,{threshold:5}).changed,false);
  assert.deepEqual([...comparePixels(before,after,{image:true}).pixels.data],[0,0,0,0,255,0,0,255]);
  assert.throws(()=>comparePixels(before,{...after,height:2}),{code:"INVALID_TARGET"});
});

test("screenshot baselines are bound to Run, document, viewport and scroll", async () => {
  const f=fixture({frames:[image([1,2,3,255]),image([1,3,3,255]),image([1,3,3,255])]});
  const baseline=await f.controller.capture(f.ctx);
  const result=await f.controller.diff(f.ctx,baseline.id,{image:true});
  assert.equal(result.changedPixels,1);assert.equal(result.pixelChangeRatio,1);assert.equal(result.mimeType,"image/png");
  assert.ok(result.image instanceof Uint8Array);
  await assert.rejects(f.controller.diff({...f.ctx,lease:{id:"other"}},baseline.id),{code:"STALE_REF"});
  f.view.pageY=2;
  await assert.rejects(f.controller.diff(f.ctx,baseline.id),{code:"INVALID_TARGET"});
  f.target.pageVersion++;
  await assert.rejects(f.controller.diff(f.ctx,baseline.id),{code:"STALE_REF"});
  await f.controller.release(f.lease,1);
  await assert.rejects(f.controller.diff(f.ctx,baseline.id),{code:"STALE_REF"});
});

test("capture rejects a viewport race and retains a bounded number of baselines", async () => {
  const f=fixture({frames:Array.from({length:5},()=>image([1,2,3,255]))});
  for(let i=0;i<4;i++)await f.controller.capture(f.ctx);
  await assert.rejects(f.controller.capture(f.ctx),{code:"QUEUE_FULL"});
  await f.controller.release(f.lease,1);
  await f.controller.capture(f.ctx);
  const race=fixture({frames:[image([1,2,3,255])]});
  race.ctx.router.screenshot=async()=>{race.view.clientWidth++;return new Uint8Array([1]);};
  await assert.rejects(race.controller.capture(race.ctx),{code:"STALE_REF"});
});

test("the native pixel budget is checked before allocating a decoded screenshot", async () => {
  const f=fixture();f.view.clientWidth=100000;f.view.clientHeight=100000;
  let captures=0;f.ctx.router.screenshot=async()=>{captures++;throw new Error('must not capture');};
  await assert.rejects(f.controller.capture(f.ctx),{code:'OUTPUT_TOO_LARGE'});
  assert.equal(captures,0);
});

test("native video persists intent before start, drains after stop and closes the actual stream", async () => {
  const f=fixture();const started=await f.controller.start(f.ctx,{durationMs:500});
  assert.equal(f.persisted[0].recording,true);
  assert.deepEqual(f.calls[0].args,{audio:false,frameRate:10,maxWidth:1280,maxHeight:720});
  await settle();
  const result=await f.controller.stop(f.ctx,started.id);
  assert.equal(result.state,"closed");assert.equal(result.mimeType,"video/mp4");
  assert.equal(result.bytes,48);assert.deepEqual(result.artifact.data,mp4());
  assert.equal(f.calls.filter(c=>c.method==="Page.stopScreenRecording").length,1);
  assert.equal(f.calls.filter(c=>c.method==="IO.close").length,1);
  const reads=f.calls.filter(c=>c.method==="IO.read");assert.ok(reads.some(c=>c.args.offset===12));
  assert.equal(f.lease.screenRecordingTabs.size,0);assert.equal(f.lease.nativeStreams.get(1).size,0);
});

test("temporary eof is not recording completion and duration stop retains a valid final video", async () => {
  const f=fixture();const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  assert.equal(f.calls.filter(c=>c.method==="Page.stopScreenRecording").length,0);
  await f.advance(500);
  const result=await f.controller.stop(f.ctx,started.id);
  assert.equal(result.stopReason,"duration");assert.equal(result.bytes,48);
});

test("byte budget stops native recording before discarding oversize output", async () => {
  const f=fixture({payload:mp4(2048)});f.makeAvailable(2048);
  const started=await f.controller.start(f.ctx,{durationMs:500,maxBytes:1024});await settle();
  await assert.rejects(f.controller.stop(f.ctx,started.id),{code:"OUTPUT_TOO_LARGE"});
  assert.equal(f.calls.filter(c=>c.method==="Page.stopScreenRecording").length,1);
  assert.equal(f.calls.filter(c=>c.method==="IO.close").length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);
});

test("a published stream can initialize after its start reply without losing its first bytes", async () => {
  const f=fixture({initialReadFailures:1});const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  await f.advance(50);
  const result=await f.controller.stop(f.ctx,started.id);
  assert.equal(result.bytes,48);
  assert.deepEqual(result.artifact.data,mp4());
  const reads=f.calls.filter(c=>c.method==="IO.read");assert.equal(reads[0].args.offset,0);assert.equal(reads[1].args.offset,0);
});

test("the exact wrapped native initialization error retries only the same read offset", async () => {
  const initialReadError=new Error('{"code":-32000,"message":"Read failed"}');
  const f=fixture({initialReadFailures:1,initialReadError});
  const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  await f.advance(50);
  const result=await f.controller.stop(f.ctx,started.id);
  assert.deepEqual(result.artifact.data,mp4());
  const reads=f.calls.filter(c=>c.method==='IO.read');
  assert.deepEqual(reads.map(c=>c.args.offset),[0,0,12]);
  assert.equal(f.calls.filter(c=>c.method==='Page.startScreenRecording').length,1);
  assert.equal(f.calls.filter(c=>c.method==='Page.stopScreenRecording').length,1);
  assert.equal(f.calls.filter(c=>c.method==='IO.close').length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);assert.equal(f.lease.nativeStreams.get(1).size,0);
});

test("other native errors cannot be mistaken for an uninitialized recording stream", async () => {
  for(const message of [
    '{"code":-32001,"message":"Read failed"}',
    '{"code":"-32000","message":"Read failed"}',
    '{"code":-32000,"message":"Read failed."}',
    '{"code":-32000,"message":"Read failed: connection lost"}',
    '{"code":-32000,"message":"read failed"}',
    JSON.stringify({message:'{"code":-32000,"message":"Read failed"}'}),
    '[{"code":-32000,"message":"Read failed"}]',
    'null','{"code":-32000,','Native connection: Read failed','Read failed.',
  ]) {
    const initialReadError=new Error(message),f=fixture({initialReadFailures:1,initialReadError});
    const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
    await assert.rejects(f.controller.stop(f.ctx,started.id),cause=>cause===initialReadError,message);
    assert.equal(f.calls.filter(c=>c.method==='IO.read').length,1,message);
    assert.equal(f.calls.filter(c=>c.method==='Page.startScreenRecording').length,1,message);
    assert.equal(f.calls.filter(c=>c.method==='Page.stopScreenRecording').length,1,message);
    assert.equal(f.calls.filter(c=>c.method==='IO.close').length,1,message);
    assert.equal(f.lease.screenRecordingTabs.size,0,message);
  }
});

test("the known wrapped read error after native stop cannot publish or replay the recording", async () => {
  const f=fixture(),send=f.chrome.debugger.sendCommand;
  let stopped=false;
  f.chrome.debugger.sendCommand=async(source,method,args)=>{
    if(method==='Page.stopScreenRecording')stopped=true;
    if(method==='IO.read'&&stopped)throw new Error('{"code":-32000,"message":"Read failed"}');
    return send(source,method,args);
  };
  const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  await assert.rejects(f.controller.stop(f.ctx,started.id),{code:'UNKNOWN_RESULT'});
  assert.equal(f.calls.filter(c=>c.method==='Page.startScreenRecording').length,1);
  assert.equal(f.calls.filter(c=>c.method==='Page.stopScreenRecording').length,1);
  assert.equal(f.calls.filter(c=>c.method==='IO.close').length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);assert.equal(f.lease.nativeStreams.get(1).size,0);
});

test("an MP4-looking header without finalized movie and media boxes is rejected", () => {
  validateMp4Container(mp4());
  assert.throws(()=>validateMp4Container(mp4().subarray(0,24)),{code:"PROTOCOL_MISMATCH"});
  const invalid=mp4();invalid[32]=255;
  assert.throws(()=>validateMp4Container(invalid),{code:"PROTOCOL_MISMATCH"});
});

test("native stop failure retains cleanup intent and a later release confirms cleanup", async () => {
  const f=fixture({failStop:true});const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  await assert.rejects(f.controller.stop(f.ctx,started.id),{code:"UNKNOWN_RESULT"});
  assert.equal(f.lease.screenRecordingTabs.has(1),true);
  await f.controller.release(f.lease,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);
  assert.equal(f.calls.filter(c=>c.method==="IO.close").length,1);
});

test("release, recovery and unsupported native builds cannot leave an active recorder", async () => {
  const f=fixture();await f.controller.start(f.ctx,{durationMs:500});await settle();await f.controller.release(f.lease,1);
  assert.equal(f.calls.filter(c=>c.method==="Page.stopScreenRecording").length,1);
  const recovery=fixture();recovery.lease.screenRecordingTabs=new Set([1]);
  await recovery.controller.recover(recovery.lease,1);assert.equal(recovery.lease.screenRecordingTabs.size,0);
  const absent=fixture({unsupported:true});await assert.rejects(absent.controller.start(absent.ctx,{durationMs:500}),{code:"UNSUPPORTED"});
  assert.equal(absent.lease.screenRecordingTabs.size,0);
  assert.equal(absent.calls.filter(c=>c.method==="Page.stopScreenRecording").length,0);
});

test("recording identity and all recorder budgets reject before native dispatch", async () => {
  const f=fixture();
  for(const options of [{durationMs:30001},{frameRate:31},{maxWidth:1921},{maxHeight:1081},{maxBytes:33554433},{audio:true}])
    await assert.rejects(f.controller.start(f.ctx,options),{code:"INVALID_ARGUMENT"});
  assert.equal(f.calls.length,0);
  const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  await assert.rejects(f.controller.stop({...f.ctx,lease:{id:"other"}},started.id),{code:"STALE_REF"});
  await f.controller.release(f.lease,1);
});

test("typed recording cannot replace an explicitly owned raw recording", async () => {
  const f=fixture();f.lease.rawScreenRecording=new Set([1]);
  await assert.rejects(f.controller.start(f.ctx,{durationMs:500}),{code:'INVALID_TARGET'});
  assert.equal(f.calls.length,0);
  assert.equal(f.lease.rawScreenRecording.has(1),true);
});

test("concurrent captures reserve their four baseline slots before asynchronous image work", async () => {
  const f=fixture({frames:Array.from({length:5},()=>image([1,2,3,255]))});
  const gate=Promise.withResolvers();f.ctx.router.screenshot=async()=>{await gate.promise;return new Uint8Array([1]);};
  const pending=Array.from({length:5},(_,i)=>f.controller.capture({...f.ctx,target:{...f.target,tabId:String(i+1)},router:{...f.ctx.router,actionResult:()=>({target:{...f.target,tabId:String(i+1)}})}}));
  const results=Promise.allSettled(pending);gate.resolve();
  const settled=await results;
  assert.equal(settled.filter(value=>value.status==='fulfilled').length,4);
  assert.equal(settled.find(value=>value.status==='rejected').reason.code,'QUEUE_FULL');
});

test("navigation during PNG encoding rejects the old document's completed image", async () => {
  const f=fixture({frames:[image([1,2,3,255]),image([5,2,3,255])]});
  const baseline=await f.controller.capture(f.ctx),entered=Promise.withResolvers(),gate=Promise.withResolvers();
  f.codec.png=async()=>{entered.resolve();await gate.promise;return new Uint8Array([137,80,78,71]);};
  const pending=f.controller.diff(f.ctx,baseline.id,{image:true});const rejected=assert.rejects(pending,{code:'STALE_REF'});
  await entered.promise;f.target.pageVersion++;f.controller.navigation(1);gate.resolve();await rejected;
});

test("navigation waits for an admitted late native start and then stops its actual recorder", async () => {
  const f=fixture(),entered=Promise.withResolvers(),gate=Promise.withResolvers(),send=f.ctx.router.send;
  f.ctx.router.send=async(ctx,method,args)=>{if(method==='Page.startScreenRecording'){entered.resolve();await gate.promise;}return send(ctx,method,args);};
  const pending=f.controller.start(f.ctx,{durationMs:500});const rejected=assert.rejects(pending,{code:'STALE_REF'});
  await entered.promise;f.target.pageVersion++;f.controller.navigation(1);await settle();
  assert.equal(f.calls.some(call=>call.method==='Page.stopScreenRecording'),false);
  assert.equal(f.lease.screenRecordingTabs.has(1),true);
  gate.resolve();await rejected;await f.controller.release(f.lease,1);
  assert.ok(f.calls.findIndex(call=>call.method==='Page.startScreenRecording')<f.calls.findIndex(call=>call.method==='Page.stopScreenRecording'));
  assert.equal(f.lease.screenRecordingTabs.size,0);assert.equal(f.lease.nativeStreams.get(1).size,0);
});

test("a hung stream read cannot suppress the independent duration stop or released stream close", async () => {
  const f=fixture(),gate=Promise.withResolvers(),send=f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand=async(source,method,args)=>method==='IO.read'?gate.promise:send(source,method,args);
  await f.controller.start(f.ctx,{durationMs:500});await settle();
  await f.advance(500);
  assert.equal(f.calls.filter(call=>call.method==='Page.stopScreenRecording').length,1);
  await f.controller.release(f.lease,1);
  assert.equal(f.calls.filter(call=>call.method==='IO.close').length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);assert.equal(f.lease.nativeStreams.get(1).size,0);
  gate.resolve({data:Buffer.from(mp4()).toString('base64'),base64Encoded:true,eof:true});await settle();
  assert.equal(f.calls.filter(call=>call.method==='IO.close').length,1);
});

test("final draining has a finite read wait and discards unconfirmed bytes after stopping", async () => {
  const f=fixture(),gate=Promise.withResolvers(),send=f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand=async(source,method,args)=>method==='IO.read'?gate.promise:send(source,method,args);
  const started=await f.controller.start(f.ctx,{durationMs:500});await settle();await f.advance(500);await f.advance(2000);
  await assert.rejects(f.controller.stop(f.ctx,started.id),{code:'UNKNOWN_RESULT'});
  assert.equal(f.calls.filter(call=>call.method==='IO.close').length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);
});

test("release interrupts a hung final drain without publishing or replaying its recording", async () => {
  const f=fixture(),gate=Promise.withResolvers(),send=f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand=async(source,method,args)=>method==='IO.read'&&args.offset===12?gate.promise:send(source,method,args);
  const started=await f.controller.start(f.ctx,{durationMs:500});await settle();
  const stopped=f.controller.stop(f.ctx,started.id),rejected=assert.rejects(stopped,{code:'UNKNOWN_RESULT'});await settle();
  await f.controller.release(f.lease,1);await rejected;
  assert.equal(f.calls.filter(call=>call.method==='Page.stopScreenRecording').length,1);
  assert.equal(f.calls.filter(call=>call.method==='IO.close').length,1);
});

test("external detach abandons local reads and timers while preserving unconfirmed native intent", async () => {
  const f=fixture(),gate=Promise.withResolvers(),send=f.chrome.debugger.sendCommand;
  f.chrome.debugger.sendCommand=async(source,method,args)=>method==='IO.read'?gate.promise:send(source,method,args);
  await f.controller.start(f.ctx,{durationMs:500});await settle();
  f.controller.abandon(f.lease,1);await f.controller.release(f.lease,1);
  assert.equal(f.scheduled.size,0);assert.equal(f.lease.screenRecordingTabs.has(1),true);assert.equal(f.lease.nativeStreams.get(1).has('stream'),true);
  assert.equal(f.calls.filter(call=>call.method==='Page.stopScreenRecording'||call.method==='IO.close').length,0);
  gate.resolve({data:'',base64Encoded:true,eof:true});await settle();assert.equal(f.scheduled.size,0);
  await assert.rejects(f.controller.start(f.ctx,{durationMs:500}),{code:'STALE_REF'});
});

test("a late start acknowledgement after external detach cannot dispatch new cleanup commands", async () => {
  const f=fixture(),entered=Promise.withResolvers(),gate=Promise.withResolvers(),send=f.ctx.router.send;
  f.ctx.router.send=async(ctx,method,args)=>{if(method==='Page.startScreenRecording'){entered.resolve();await gate.promise;}return send(ctx,method,args);};
  const pending=f.controller.start(f.ctx,{durationMs:500}),rejected=assert.rejects(pending,{code:'STALE_REF'});
  await entered.promise;f.controller.abandon(f.lease,1);gate.resolve();await rejected;await f.controller.release(f.lease,1);
  assert.equal(f.lease.screenRecordingTabs.has(1),true);
  assert.equal(f.calls.filter(call=>call.method!=='Page.startScreenRecording').length,0);
  assert.equal(f.scheduled.size,0);
});

test("external detach interrupts pending image decoding and cannot publish a late baseline", async () => {
  const f=fixture(),entered=Promise.withResolvers(),gate=Promise.withResolvers();
  f.codec.decode=async()=>{entered.resolve();await gate.promise;return image([1,2,3,255]);};
  const pending=f.controller.capture(f.ctx),rejected=assert.rejects(pending,{code:'STALE_REF'});
  await entered.promise;f.controller.abandon(f.lease,1);await rejected;gate.resolve();await settle();
  await assert.rejects(f.controller.capture(f.ctx),{code:'STALE_REF'});
});

test("the recording duration belongs to its Run lease rather than the completed start invocation", async () => {
  const f=fixture();f.ctx.budgetMs=1000;
  const started=await f.controller.start(f.ctx,{durationMs:30000});
  assert.equal(started.durationMs,30000);assert.equal(started.state,'recording');
  await f.controller.release(f.lease,1);
  assert.equal(f.calls.filter(call=>call.method==='Page.stopScreenRecording').length,1);
  assert.equal(f.lease.screenRecordingTabs.size,0);
});
