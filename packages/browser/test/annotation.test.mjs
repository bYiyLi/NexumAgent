import assert from "node:assert/strict";
import test from "node:test";
import { annotateScreenshot } from "../browser-extension/annotation.js";

test("annotation composition scales the actual native image and always releases its bitmap", async t => {
  const calls=[];
  const original={OffscreenCanvas:globalThis.OffscreenCanvas,createImageBitmap:globalThis.createImageBitmap};
  t.after(()=>Object.assign(globalThis,original));
  globalThis.createImageBitmap=async blob=>{
    assert.equal(blob.type,"image/jpeg");
    return {width:600,height:400,close(){calls.push(["close"]);}};
  };
  globalThis.OffscreenCanvas=class {
    constructor(width,height){calls.push(["canvas",width,height]);}
    getContext(){return new Proxy({measureText:text=>({width:text.length*8})},{get(target,key){return target[key]??((...args)=>calls.push([key,...args]));}});}
    async convertToBlob(options){assert.equal(options.type,"image/jpeg");return new Blob([Uint8Array.of(255,216,255,217)],{type:"image/jpeg"});}
  };
  const bytes=await annotateScreenshot(Uint8Array.of(255,216),[{label:"1",ref:"actual-ref",bounds:{x:20,y:30,width:40,height:25}}],{width:300,height:200},new AbortController().signal);
  assert.deepEqual(bytes,Uint8Array.of(255,216,255,217));
  assert.ok(calls.some(call=>call[0]==="scale"&&call[1]===2&&call[2]===2));
  assert.ok(calls.some(call=>call[0]==="strokeRect"&&call.slice(1).join(",")==="20,30,40,25"));
  assert.deepEqual(calls.at(-1),["close"]);
  const controller=new AbortController();controller.abort(Error("cancel composition"));
  await assert.rejects(annotateScreenshot(bytes,[],{width:300,height:200},controller.signal),/cancel composition/);
});

test("annotation composition reports an unavailable extension canvas without editing a page", async t=>{
  const original=globalThis.OffscreenCanvas;t.after(()=>{globalThis.OffscreenCanvas=original;});
  globalThis.OffscreenCanvas=undefined;
  await assert.rejects(annotateScreenshot(Uint8Array.of(255,216),[],{width:300,height:200}),{code:"CAPABILITY_NOT_ALLOWED"});
});
