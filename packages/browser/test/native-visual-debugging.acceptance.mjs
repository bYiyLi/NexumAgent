import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { nativeFixture, select, nativeConfig } from "./helpers/native.mjs";
import { validateMp4Container } from "../browser-extension/visual-debugging.js";

// These writers only receive bytes and explicit facts from the fixed pages in
// this file. Never retain an arbitrary Run, third-party page, storage or header.
/** @param {string} kind @param {unknown} facts */
function retainFacts(kind, facts) {
  if (!nativeConfig.coverageDir) return;
  const content = JSON.stringify({ kind, facts }, null, 2) + "\n";
  if (Buffer.byteLength(content) > 262144) throw Error("The owned visual facts exceeded their bound.");
  writeFileSync(path.join(nativeConfig.coverageDir, `native-visual-${kind}-${randomUUID()}.json`), content, { mode: 0o600, flag: "wx" });
}

/** @param {string} kind @param {string} extension @param {Uint8Array} bytes */
function retainBytes(kind, extension, bytes) {
  if (bytes.byteLength > 8388608) throw Error("The owned visual artifact exceeded its bound.");
  const file = `native-visual-${kind}-${randomUUID()}.${extension}`;
  if (nativeConfig.coverageDir) writeFileSync(path.join(nativeConfig.coverageDir, file), bytes, { mode: 0o600, flag: "wx" });
  return { file: nativeConfig.coverageDir ? file : null, bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

// The independent cold diagnostic does not call the stable-viewport preflight.
// Its read-only probes can themselves stabilize a loading viewport; its pass
// proves that the evidence was retained, not that visual.capture succeeded.
const nativeViewProbe = `async()=>({
  frame:await tab.cdp.send('Page.getFrameTree',{}),
  layout:await tab.cdp.send('Page.getLayoutMetrics',{}),
  document:await tab.cdp.send('Runtime.evaluate',{expression:'({readyState:document.readyState,visibility:document.visibilityState,width:innerWidth,height:innerHeight,devicePixelRatio,scrollX,scrollY,heading:(()=>{const e=document.querySelector("h1"),r=e?.getBoundingClientRect();return e?{width:r.width,height:r.height,x:r.x,y:r.y}:null;})(),paint:(()=>{const e=document.querySelector("#paint"),r=e?.getBoundingClientRect();return e?{width:r.width,height:r.height,x:r.x,y:r.y,background:getComputedStyle(e).backgroundColor}:null;})()})',returnByValue:true,userGesture:false})
})`;

// Establish a fixed native document and real viewport before dispatching the
// positive operation once. This polls reads only; it never retries a capture.
const stableViewport = `async()=>{
  const began=Date.now(),deadline=began+5000;
  /** @type {Array<Record<string,unknown>>} */
  const observations=[];
  /** @type {{frameId:string,loaderId:string}|undefined} */
  let identity;
  let previous='',consecutive=0;
  const remaining=()=>{const ms=deadline-Date.now();if(ms<=0)throw Error('The viewport precondition deadline expired');return ms;};
  /** @param {string} reason */
  const failed=reason=>({ok:false,reason,elapsedMs:Date.now()-began,identity,observations});
  while(Date.now()<deadline&&observations.length<100){
    try{
      const reply=await tab.cdp.send('Page.getFrameTree',{}, {timeoutMs:remaining()});
      if(reply===null||typeof reply!=='object'||Array.isArray(reply)||!('frameTree' in reply))return failed('invalid-frame-response');
      const tree=reply.frameTree;
      if(tree===null||typeof tree!=='object'||!('frame' in tree))return failed('invalid-frame-tree');
      const frame=tree.frame;
      if(frame===null||typeof frame!=='object'||!('id' in frame)||typeof frame.id!=='string'||!frame.id.length||!('loaderId' in frame)||typeof frame.loaderId!=='string'||!frame.loaderId.length)return failed('invalid-native-document');
      const current={frameId:frame.id,loaderId:frame.loaderId};
      const layout=await tab.cdp.send('Page.getLayoutMetrics',{}, {timeoutMs:remaining()});
      if(layout===null||typeof layout!=='object'||Array.isArray(layout))return failed('invalid-layout-response');
      const viewport='cssVisualViewport' in layout?layout.cssVisualViewport:'visualViewport' in layout?layout.visualViewport:undefined;
      if(viewport===null||typeof viewport!=='object'||!('clientWidth' in viewport)||typeof viewport.clientWidth!=='number'||!Number.isFinite(viewport.clientWidth)||viewport.clientWidth<=0||!('clientHeight' in viewport)||typeof viewport.clientHeight!=='number'||!Number.isFinite(viewport.clientHeight)||viewport.clientHeight<=0)return failed('invalid-native-viewport');
      if(!('pageX' in viewport)||typeof viewport.pageX!=='number'||!Number.isFinite(viewport.pageX)||!('pageY' in viewport)||typeof viewport.pageY!=='number'||!Number.isFinite(viewport.pageY)||!('scale' in viewport)||typeof viewport.scale!=='number'||!Number.isFinite(viewport.scale)||viewport.scale<=0)return failed('invalid-native-viewport-coordinates');
      const readyReply=await tab.cdp.send('Runtime.evaluate',{expression:'document.readyState',returnByValue:true,userGesture:false}, {timeoutMs:remaining()});
      if(readyReply===null||typeof readyReply!=='object'||Array.isArray(readyReply)||!('result' in readyReply))return failed('invalid-ready-response');
      const readyResult=readyReply.result;
      const readyState=readyResult!==null&&typeof readyResult==='object'&&'value' in readyResult?readyResult.value:undefined;
      if(typeof readyState!=='string'||!['loading','interactive','complete'].includes(readyState))return failed('invalid-native-ready-state');
      const signature=JSON.stringify({identity:current,layout});
      consecutive=readyState==='complete'?(signature===previous?consecutive+1:1):0;
      observations.push({elapsedMs:Date.now()-began,identity:current,layout,readyState,consecutive});
      if(identity&&(identity.frameId!==current.frameId||identity.loaderId!==current.loaderId))return failed('original-document-changed');
      identity??=current;
      if(Date.now()>=deadline)return failed('viewport-precondition-deadline');
      if(consecutive>=3){
        const finalReply=await tab.cdp.send('Page.getFrameTree',{}, {timeoutMs:remaining()});
        if(finalReply===null||typeof finalReply!=='object'||Array.isArray(finalReply)||!('frameTree' in finalReply))return failed('invalid-final-frame-response');
        const finalTree=finalReply.frameTree;
        if(finalTree===null||typeof finalTree!=='object'||!('frame' in finalTree))return failed('invalid-final-frame-tree');
        const finalFrame=finalTree.frame;
        if(finalFrame===null||typeof finalFrame!=='object'||!('id' in finalFrame)||typeof finalFrame.id!=='string'||!finalFrame.id.length||!('loaderId' in finalFrame)||typeof finalFrame.loaderId!=='string'||!finalFrame.loaderId.length)return failed('invalid-final-native-document');
        const finalIdentity={frameId:finalFrame.id,loaderId:finalFrame.loaderId};
        if(finalIdentity.frameId!==identity.frameId||finalIdentity.loaderId!==identity.loaderId)return {...failed('original-document-changed-after-native-probes'),finalIdentity};
        if(Date.now()>=deadline)return failed('viewport-precondition-deadline');
        return {ok:true,elapsedMs:Date.now()-began,identity,finalIdentity,observations};
      }
      previous=signature;
      const pause=Math.min(50,deadline-Date.now());if(pause<=0)break;
      await new Promise(resolve=>setTimeout(resolve,pause));
    }catch(cause){
      const code=cause!==null&&typeof cause==='object'&&'code' in cause&&typeof cause.code==='string'?cause.code:'NATIVE_PRECONDITION_FAILED';
      return {...failed('native-probe-failed'),errorCode:code};
    }
  }
  return failed('viewport-not-stable-before-deadline');
}`;

const actionErrorFacts = `/** @param {unknown} cause */
(cause)=>{
  const failure=cause!==null&&typeof cause==='object'?cause:{};
  const details='details' in failure&&failure.details!==null&&typeof failure.details==='object'?failure.details:{};
  return {code:'code' in failure?failure.code:'UNKNOWN_ACTION_FAILURE',
    effect:'effect' in failure?failure.effect:'effect' in details?details.effect:undefined,
    dispatched:'dispatched' in failure?failure.dispatched:'dispatched' in details?details.dispatched:undefined};
}`;

/** @param {any} value */
function viewFacts(value) {
  const frame = value?.frame?.frameTree?.frame;
  const viewport = value?.layout?.cssVisualViewport ?? value?.layout?.visualViewport;
  return { frame: frame ? { id: frame.id, loaderId: frame.loaderId, parentId: frame.parentId } : null,
    viewport: viewport ? { scrollX: viewport.pageX, scrollY: viewport.pageY,
      width: viewport.clientWidth ?? viewport.width, height: viewport.clientHeight ?? viewport.height,
      scale: viewport.scale } : null,
    document: value?.document?.result?.value ?? null };
}

test("native screenshot diff binds actual pixels to the original document and viewport", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html: `<!doctype html><title>Native visual comparison</title><style>body{margin:0;min-height:2000px}#paint{width:60vw;height:60vh;background:rgb(255,0,0)}</style><div id="paint"></div>` });
  const view = await f.run(select + `
    const preparation=await (${stableViewport})();
    if(!preparation.ok)return {preparation};
    try{
    const baseline=await tab.visual.capture({maxEdgePx:600});
    await tab.playwright.evaluate('()=>{document.querySelector("#paint").style.background="rgb(0,0,255)";return true;}');
    const difference=await tab.visual.diff(baseline.id,{image:true});
    if(difference.image===undefined)throw Error('The actual visual difference returned no requested PNG bytes');
    const pixels=await tab.playwright.evaluate('async bytes=>{const bitmap=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:"image/png"}));try{const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),ctx=canvas.getContext("2d");ctx.drawImage(bitmap,0,0);const rgba=ctx.getImageData(0,0,bitmap.width,bitmap.height).data;let red=0;for(let i=0;i<rgba.length;i+=4)if(rgba[i]===255&&rgba[i+1]===0&&rgba[i+2]===0&&rgba[i+3]===255)red++;return {width:bitmap.width,height:bitmap.height,red};}finally{bitmap.close();}}',Array.from(difference.image));
    await tab.scroll({y:100});
    let scrollError;try{await tab.visual.diff(baseline.id);}catch(cause){scrollError=cause!==null&&typeof cause==='object'&&'code' in cause?cause.code:undefined;}
    await tab.navigate(context.input.base+'?new-document');
    let staleError;try{await tab.visual.diff(baseline.id);}catch(cause){staleError=cause!==null&&typeof cause==='object'&&'code' in cause?cause.code:undefined;}
    const {File}=await import('node:buffer');
    return {preparation,baseline,difference:{changed:difference.changed,changedPixels:difference.changedPixels,totalPixels:difference.totalPixels,pixelChangeRatio:difference.pixelChangeRatio,mimeType:difference.mimeType,signature:Array.from(difference.image.slice(0,8))},pixels,scrollError,staleError,diffFile:new File([difference.image],'native-difference.png',{type:'image/png'})};
    }catch(cause){return {preparation,actionFailure:(${actionErrorFacts})(cause)};}
  `, { base:f.base });
  const data=view.result.data;
  retainFacts("diff-preparation", { runId: view.run.runId, cleanup: view.run.cleanup,
    preparation: data.preparation, actionFailure: data.actionFailure });
  if(!data.preparation.ok||data.actionFailure){
    assert.equal(data.preparation.ok,true,JSON.stringify(data.preparation));
    assert.equal(data.actionFailure,undefined,JSON.stringify(data.actionFailure));
  }
  retainFacts("diff-before-assert", { runId: view.run.runId, cleanup: view.run.cleanup,
    preparation: data.preparation, baseline: data.baseline, difference: data.difference, pixels: data.pixels,
    scrollError: data.scrollError, staleError: data.staleError });
  const rendered=await f.encoder.render(view.result,f.resultScope(),view.run);
  const image=rendered.content.find(item=>item.type==="image"&&item.mimeType==="image/png");
  assert.ok(image?.data, "The fixed-page difference PNG must retain its actual inline File delivery.");
  const retained=retainBytes("difference", "png", Buffer.from(image.data,"base64"));
  retainFacts("diff-delivery", { runId: view.run.runId, cleanup: view.run.cleanup, artifact: retained });
  assert.equal(data.difference.changed,true);
  assert.ok(data.difference.pixelChangeRatio>.05 && data.difference.pixelChangeRatio<.8,JSON.stringify(data.difference));
  assert.equal(data.difference.mimeType,"image/png");
  assert.deepEqual(data.difference.signature,[137,80,78,71,13,10,26,10]);
  assert.equal(data.pixels.width,data.baseline.width);assert.equal(data.pixels.height,data.baseline.height);
  assert.equal(data.pixels.red,data.difference.changedPixels);
  assert.equal(data.scrollError,"INVALID_TARGET");assert.equal(data.staleError,"STALE_REF");
  assert.deepEqual(view.run.cleanup.unconfirmed,[]);
  t.diagnostic(JSON.stringify({pixelChangeRatio:data.difference.pixelChangeRatio,changedPixels:data.difference.changedPixels,width:data.pixels.width,height:data.pixels.height}));
});

test("native bounded recording returns a playable MP4 artifact and confirms cleanup", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html: `<!doctype html><title>Native bounded video</title><style>html,body{margin:0;min-height:100%;background:red}#paint{position:fixed;inset:0;background:red;animation:change 1s infinite}h1{position:relative}@keyframes change{50%{background:blue}}</style><div id="paint"></div><h1>Bounded target recording</h1>` });
  const view=await f.run(select+`
    const prepare=${stableViewport};
    const preparation=await prepare();
    if(!preparation.ok)return {preparation,phase:'poster-viewport-preparation'};
    let recordingPreparation,phase='poster';
    try{
    const poster=await tab.screenshot({maxEdgePx:320});
    const prepared=await tab.playwright.evaluate('async bytes=>{const bitmap=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:"image/jpeg"}));try{const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),ctx=canvas.getContext("2d");ctx.drawImage(bitmap,0,0);const positions=[["center",Math.floor(bitmap.width/2),Math.floor(bitmap.height/2)],["interior",Math.max(0,bitmap.width-16),Math.max(0,bitmap.height-16)],["edge-4",bitmap.width-4,bitmap.height-4],["edge-2",bitmap.width-2,bitmap.height-2],["edge-1",bitmap.width-1,bitmap.height-1]];return {width:bitmap.width,height:bitmap.height,pixel:Array.from(ctx.getImageData(bitmap.width-2,bitmap.height-2,1,1).data),samples:positions.map(([name,x,y])=>({name,x,y,pixel:Array.from(ctx.getImageData(x,y,1,1).data)}))};}finally{bitmap.close();}}',Array.from(poster));
    phase='recording-viewport-preparation';
    recordingPreparation=await prepare();
    if(!recordingPreparation.ok)return {preparation,recordingPreparation,prepared,poster:Array.from(poster),phase};
    if(JSON.stringify(preparation.identity)!==JSON.stringify(recordingPreparation.identity))return {preparation,recordingPreparation,prepared,poster:Array.from(poster),phase,preconditionError:'original-document-changed-before-recording'};
    phase='recording-start';
    const started=await tab.visual.recording.start({durationMs:700,frameRate:5,maxWidth:320,maxHeight:240,maxBytes:1048576});
    await tab.playwright.waitForTimeout(1000);
    phase='recording-stop';
    const recording=await tab.visual.recording.stop(started.id);
    const {readFile}=await import('node:fs/promises');const {File}=await import('node:buffer');
    const bytes=await readFile(recording.artifact.path);
    const metadata=await tab.playwright.evaluate('async encoded=>{ const data=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)); const url=URL.createObjectURL(new Blob([data],{type:"video/mp4"})); const video=document.createElement("video"),events=[]; const began=performance.now(),deadline=began+5000; let timer,callbackId,done=false,loaded=false,ownPause=false,frameReceipt=null,framePixels=null; let playOutcome={status:"not_requested"}; const finite=value=>Number.isFinite(value)?value:null; const note=name=>{if(!done&&events.length<16)events.push({name,elapsedMs:performance.now()-began,readyState:video.readyState,currentTime:finite(video.currentTime),paused:video.paused});}; const facts=()=>({width:video.videoWidth,height:video.videoHeight,duration:finite(video.duration), readyState:video.readyState,currentTime:finite(video.currentTime),elapsedMs:performance.now()-began, frameReceipt,playOutcome,events:events.slice()}); const errorName=cause=>cause&&typeof cause==="object"&&["AbortError","NotAllowedError","NotSupportedError"].includes(cause.name)?cause.name:"OtherError"; try{ video.preload="auto";video.muted=true; return await new Promise(resolve=>{ const finish=(decodeStatus,reason=null)=>{ if(done)return;done=true;resolve({decodeStatus,reason,...framePixels,...facts()}); }; const failed=reason=>finish("failed",reason); const expired=()=>performance.now()>=deadline; const complete=()=>{ if(framePixels&&(playOutcome.status==="resolved"||playOutcome.status==="aborted_after_own_pause")) finish("presented"); }; timer=setTimeout(()=>failed("decode-deadline"),Math.max(0,deadline-performance.now())); video.onerror=()=>{note("video-error");failed("video-error");}; video.onloadeddata=()=>{ if(done||loaded)return;loaded=true;note("loadeddata"); if(expired())return failed("deadline-before-presentation-request"); if(typeof video.requestVideoFrameCallback!=="function")return failed("video-frame-callback-unavailable"); callbackId=video.requestVideoFrameCallback((now,metadata)=>{ if(done)return; if(expired())return failed("deadline-before-presented-callback"); frameReceipt={now:finite(now),presentationTime:finite(metadata.presentationTime), expectedDisplayTime:finite(metadata.expectedDisplayTime),mediaTime:finite(metadata.mediaTime), presentedFrames:Number.isSafeInteger(metadata.presentedFrames)?metadata.presentedFrames:null, width:metadata.width,height:metadata.height,currentTimeBeforePause:finite(video.currentTime)}; ownPause=true;video.pause();frameReceipt.currentTimeAfterPause=finite(video.currentTime); note("presented-frame"); try{ const canvas=new OffscreenCanvas(video.videoWidth,video.videoHeight),ctx=canvas.getContext("2d"); if(!ctx)return failed("canvas-unavailable"); ctx.drawImage(video,0,0); const positions=[["center",Math.floor(video.videoWidth/2),Math.floor(video.videoHeight/2)], ["interior",Math.max(0,video.videoWidth-16),Math.max(0,video.videoHeight-16)], ["edge-4",video.videoWidth-4,video.videoHeight-4],["edge-2",video.videoWidth-2,video.videoHeight-2], ["edge-1",video.videoWidth-1,video.videoHeight-1]]; framePixels={pixel:Array.from(ctx.getImageData(video.videoWidth-2,video.videoHeight-2,1,1).data), samples:positions.map(([name,x,y])=>({name,x,y,pixel:Array.from(ctx.getImageData(x,y,1,1).data)}))}; frameReceipt.currentTimeAfterDraw=finite(video.currentTime); if(expired())return failed("deadline-after-presented-copy"); complete(); }catch{failed("presented-frame-copy-failed");} }); playOutcome={status:"pending"};note("play-requested"); try{ video.play().then(()=>{ if(done)return; if(expired())return failed("deadline-before-play-settlement"); playOutcome={status:"resolved"};note("play-resolved");complete(); },cause=>{ if(done)return; if(expired())return failed("deadline-before-play-settlement"); const name=errorName(cause); if(ownPause&&frameReceipt&&name==="AbortError"){ playOutcome={status:"aborted_after_own_pause",error:name};note("play-aborted-after-own-pause");complete(); }else{ playOutcome={status:"rejected",error:name};note("play-rejected");failed("play-rejected"); } }); }catch(cause){playOutcome={status:"sync_rejected",error:errorName(cause)};failed("play-rejected");} }; video.src=url;video.load(); }); }finally{ done=true;clearTimeout(timer); if(callbackId!==undefined)video.cancelVideoFrameCallback(callbackId); video.onloadeddata=null;video.onerror=null; video.pause();video.removeAttribute("src");video.load();URL.revokeObjectURL(url); } }',bytes.toString('base64'));
    const native=await (${nativeViewProbe})();
    return {preparation,recordingPreparation,recording,metadata,prepared,native,poster:Array.from(poster),file:new File([bytes],'browser-recording.mp4',{type:'video/mp4'})};
    }catch(cause){return {preparation,recordingPreparation,phase,actionFailure:(${actionErrorFacts})(cause)};}
  `,{base:f.base},{timeoutMs:90000});
  const data=view.result.data;
  retainFacts("recording-preparation", { runId: view.run.runId, cleanup: view.run.cleanup,
    preparation: data.preparation, recordingPreparation: data.recordingPreparation,
    phase: data.phase, preconditionError: data.preconditionError, actionFailure: data.actionFailure });
  if(!data.preparation.ok||!data.recordingPreparation?.ok||data.preconditionError||data.actionFailure){
    if(Array.isArray(data.poster))retainBytes("recording-preparation-poster", "jpg", new Uint8Array(data.poster));
    assert.equal(data.preparation.ok,true,JSON.stringify(data.preparation));
    assert.equal(data.actionFailure,undefined,JSON.stringify(data.actionFailure));
    assert.equal(data.recordingPreparation?.ok,true,JSON.stringify(data.recordingPreparation));
    assert.equal(data.preconditionError,undefined,JSON.stringify(data.preconditionError));
  }
  retainFacts("recording-before-assert", { runId: view.run.runId, cleanup: view.run.cleanup,
    preparation: data.preparation, recordingPreparation: data.recordingPreparation,
    recording: { state: data.recording.state, stopReason: data.recording.stopReason,
      mimeType: data.recording.mimeType, droppedFrames: data.recording.droppedFrames,
      bytes: data.recording.bytes, artifact: { size: data.recording.artifact.size, sha256: data.recording.artifact.sha256 } },
    prepared: data.prepared, metadata: data.metadata, native: viewFacts(data.native) });
  const poster=retainBytes("recording-poster", "jpg", new Uint8Array(data.poster));
  const artifactPath=realpathSync(data.recording.artifact.path), relative=path.relative(realpathSync(f.root),artifactPath);
  assert.ok(relative && relative!==".." && !relative.startsWith(".."+path.sep) && !path.isAbsolute(relative), "The original recording must remain inside its owned fixture.");
  assert.ok(statSync(artifactPath).size<=8388608, "The native recording exceeds the test retention limit.");
  const raw=readFileSync(artifactPath), original=retainBytes("recording-original", "mp4", raw);
  retainFacts("recording-original", { runId: view.run.runId, cleanup: view.run.cleanup, original, poster });
  const rendered=await f.encoder.render(view.result,f.resultScope(),view.run);
  const link=rendered.content.find(item=>item.type==="resource_link"&&item.mimeType==="video/mp4");
  assert.ok(link?.uri,JSON.stringify(rendered.content.map(item=>({type:item.type,mimeType:item.mimeType}))));
  const resource=await f.encoder.readResource(link.uri,f.resultScope());
  const bytes=Buffer.from(resource.contents[0].blob,"base64");
  validateMp4Container(bytes);
  retainFacts("recording-delivery", { runId: view.run.runId, cleanup: view.run.cleanup, original, poster,
    deliveredBytes: bytes.length, deliveredSha256: createHash("sha256").update(bytes).digest("hex"),
    originalEqualsDelivery: raw.equals(bytes), containerValidated: true });
  assert.equal(data.recording.state,"closed");assert.equal(data.recording.stopReason,"duration");
  assert.equal(data.recording.mimeType,"video/mp4");assert.equal(data.recording.droppedFrames,null);
  assert.equal(data.prepared.pixel[3],255);
  assert.ok(Math.max(data.prepared.pixel[0],data.prepared.pixel[2])>100&&data.prepared.pixel[1]<80,JSON.stringify(data.prepared));
  assert.equal(data.metadata.decodeStatus,"presented",JSON.stringify(data.metadata));
  assert.ok(Number.isFinite(data.metadata.frameReceipt?.mediaTime)&&data.metadata.frameReceipt.mediaTime>=0,JSON.stringify(data.metadata));
  assert.ok(Number.isInteger(data.metadata.frameReceipt?.presentedFrames)&&data.metadata.frameReceipt.presentedFrames>=1,JSON.stringify(data.metadata));
  assert.ok(data.metadata.width>0&&data.metadata.width<=320);assert.ok(data.metadata.height>0&&data.metadata.height<=240);
  assert.ok(Number.isFinite(data.metadata.duration)&&data.metadata.duration>0&&data.metadata.duration<5);
  assert.ok(data.metadata.readyState>=2);assert.equal(data.metadata.pixel[3],255);
  const contentPoints=data.metadata.samples.filter(sample=>["center","interior"].includes(sample.name));
  assert.equal(contentPoints.length,2,"Both predetermined content points must be present.");
  assert.notDeepEqual([contentPoints[0].x,contentPoints[0].y],[contentPoints[1].x,contentPoints[1].y]);
  const documentFacts=viewFacts(data.native).document;
  assert.ok(documentFacts?.heading && documentFacts?.paint,"The fixed title and paint bounds must be observed.");
  for(const name of ["center","interior"]){
    const sample=contentPoints.find(sample=>sample.name===name);
    assert.ok(sample, "The predetermined content point was not decoded: "+name);
    assert.equal(sample.x,name==="center"?Math.floor(data.metadata.width/2):Math.max(0,data.metadata.width-16));
    assert.equal(sample.y,name==="center"?Math.floor(data.metadata.height/2):Math.max(0,data.metadata.height-16));
    assert.ok(sample.x>=8&&sample.x<data.metadata.width-8&&sample.y>=8&&sample.y<data.metadata.height-8,JSON.stringify(sample));
    const x=sample.x/data.metadata.width*documentFacts.width,y=sample.y/data.metadata.height*documentFacts.height;
    const heading=documentFacts.heading,paint=documentFacts.paint;
    assert.ok(x>=paint.x&&x<paint.x+paint.width&&y>=paint.y&&y<paint.y+paint.height,JSON.stringify({name,x,y,paint}));
    assert.ok(!(x>=heading.x&&x<heading.x+heading.width&&y>=heading.y&&y<heading.y+heading.height),JSON.stringify({name,x,y,heading}));
    assert.equal(sample.pixel[3],255,JSON.stringify(sample));
    assert.ok(Math.max(sample.pixel[0],sample.pixel[2])>100&&sample.pixel[1]<80,JSON.stringify(sample));
  }
  assert.equal(bytes.length,data.recording.bytes);assert.equal(bytes.length,data.recording.artifact.size);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),data.recording.artifact.sha256);
  assert.deepEqual(view.run.cleanup.unconfirmed,[]);
  assert.deepEqual((await f.cleanupFacts()).owned,[]);
  t.diagnostic(JSON.stringify({videoBytes:bytes.length,sha256:data.recording.artifact.sha256,prepared:data.prepared,metadata:data.metadata,cleanup:view.run.cleanup}));
});

test("native visual diagnostic retains native viewport identity and an independent fixed-page JPEG", { timeout: 120000 }, async t => {
  const f = await nativeFixture(t, { html: `<!doctype html><title>Native read-only visual diagnostic</title><style>body{margin:0;min-height:2000px}#paint{width:60vw;height:60vh;background:rgb(255,0,0)}</style><div id="paint"></div>` });
  const view = await f.run(select + `
    const inspect=${nativeViewProbe};
    const before=await inspect();
    let baseline=null,captureError=null;
    try{baseline=await tab.visual.capture({maxEdgePx:600});}
    catch(cause){
      const failure=cause!==null&&typeof cause==='object'?cause:{};
      const details='details' in failure&&failure.details!==null&&typeof failure.details==='object'?failure.details:{};
      captureError={code:'code' in failure?failure.code:undefined,
        effect:'effect' in failure?failure.effect:'effect' in details?details.effect:undefined,
        dispatched:'dispatched' in failure?failure.dispatched:'dispatched' in details?details.dispatched:undefined};
    }
    const after=await inspect();
    // This is a separately labelled read-only observation, not a replay of the
    // failed visual.capture, and is not claimed to be that operation's bytes.
    const jpeg=await tab.screenshot({maxEdgePx:600});
    return {before,after,baseline,captureError,jpeg:Array.from(jpeg)};
  `, { base: f.base });
  const data=view.result.data;
  const before=viewFacts(data.before), after=viewFacts(data.after);
  retainFacts("native-viewport-diagnostic", { runId: view.run.runId, cleanup: view.run.cleanup,
    before, after, baseline: data.baseline, captureAttemptCount: 1, captureError: data.captureError,
    independentScreenshotIsOriginalCapture: false });
  const jpeg=new Uint8Array(data.jpeg), artifact=retainBytes("independent-viewport-diagnostic", "jpg", jpeg);
  retainFacts("native-viewport-diagnostic-image", { runId: view.run.runId, cleanup: view.run.cleanup, artifact });
  assert.ok(before.frame?.id && after.frame?.id, "The diagnostic must retain actual native frame identities.");
  assert.ok(Number.isFinite(before.viewport?.width) && before.viewport.width>0);
  assert.ok(Number.isFinite(after.viewport?.height) && after.viewport.height>0);
  assert.ok(jpeg.length>100);
  assert.deepEqual(Array.from(jpeg.slice(0,3)),[255,216,255]);
  assert.deepEqual(view.run.cleanup.unconfirmed,[]);
  assert.deepEqual((await f.cleanupFacts()).owned,[]);
});
