import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { pageCommand } from "../browser-extension/page.js";
import { compileInputSchema } from "../../../dist/contracts/validation.js";
import { scriptHeader } from "../../../dist/runtime/scripts.js";
import { BrowserActionError } from "../browser-extension/errors.js";
import { decodeSemanticDocument, observeSemantic, filterSemanticRows, boundSemanticObservation, captureSemanticNodeBatch } from "../browser-extension/semantic-observation.js";
import { formatSemanticObservation } from "../dist/client/index.js";

function fixtureDocument(extra = []) {
  const strings = [], indexes = new Map();
  const s = value => {if(!indexes.has(value)){indexes.set(value,strings.length);strings.push(value);}return indexes.get(value);};
  const entries = [
    {parent:-1,type:9,tag:"#document"},
    {parent:0,tag:"HTML"}, {parent:1,tag:"BODY"},
    ...extra,
  ];
  const nodes = {parentIndex:[],nodeType:[],nodeName:[],nodeValue:[],backendNodeId:[],attributes:[],inputValue:{index:[],value:[]},inputChecked:{index:[]},optionSelected:{index:[]},shadowRootType:{index:[],value:[]},isClickable:{index:[],value:[]}};
  const layout = {nodeIndex:[],styles:[],bounds:[]};
  const ax = [], cssBounds = new Map();
  for (const [i,e] of entries.entries()) {
    nodes.parentIndex.push(e.parent);nodes.nodeType.push(e.type??1);nodes.nodeName.push(s(e.tag));nodes.nodeValue.push(s(e.text??""));nodes.backendNodeId.push(Object.hasOwn(e,"backendNodeId")?e.backendNodeId:i+100);nodes.attributes.push(Object.entries(e.attributes??{}).flatMap(([k,v])=>[s(k),s(v)]));
    if(e.visible!==false&&(e.type??1)!==9){layout.nodeIndex.push(i);layout.styles.push([s("visible"),s("block")]);layout.bounds.push(e.bounds??{x:i*2,y:i*3,width:80,height:24});}
    if(e.value!==undefined){nodes.inputValue.index.push(i);nodes.inputValue.value.push(s(e.value));}
    if(e.checked)nodes.inputChecked.index.push(i);
    if(e.selected)nodes.optionSelected.index.push(i);
    if(e.clickable){nodes.isClickable.index.push(i);nodes.isClickable.value.push(true);}
    if(e.shadow){nodes.shadowRootType.index.push(i);nodes.shadowRootType.value.push(s(e.shadow));}
    cssBounds.set(Object.hasOwn(e,"backendNodeId")?e.backendNodeId:i+100,e.cssBounds??e.bounds??{x:i*2,y:i*3,width:80,height:24});
    if(e.role)ax.push({backendDOMNodeId:i+100,role:{value:e.role},name:{value:e.name??""},properties:e.properties??[]});
  }
  const capture={strings,documents:[{documentURL:s("https://example.test/users?token=hidden"),title:s("Fixture"),frameId:s("main-frame"),nodes,layout}]};
  return {capture,ax,cssBounds};
}
const target = {bootId:"boot",browserId:"browser",browserSessionId:"session",generation:1,tabId:"1",pageVersion:2,controlEpoch:"epoch"};
function context(data,{readyState="loading",dialog=null,onSend,onScreenshot,resolveNode,referenceResult}={}) {
  const calls=[];
  let current={...target},url="https://example.test/users?token=hidden";
  const fixture={calls,change(){current={...current,pageVersion:current.pageVersion+1};},retake(){current={...current,controlEpoch:`${current.controlEpoch}-renewed`};},navigate(){url="https://example.test/other";},ctx:{target,lease:{},signal:new AbortController().signal,chrome:{tabs:{get:async()=>({title:"Fixture",url})}},router:{
    target:()=>current,dialog:()=>dialog,
    async page(_ctx,args){calls.push(["page",args.command]);return readyState;},
    referenceLease(){return "lease:epoch";},
    async frameContext(_ctx,frameId,world){calls.push(["frameContext",frameId,world]);return 101;},
    async send(_ctx,method,params){
      calls.push([method,params]);
      onSend?.(method,fixture);
      if(method==="DOMSnapshot.captureSnapshot")return data.capture;
      if(method==="Accessibility.getFullAXTree")return {nodes:data.ax};
      if(method==="DOM.resolveNode"){
        if(resolveNode)return resolveNode(params,fixture);
        return {object:{type:"object",subtype:"node",objectId:`node-${params.backendNodeId}`}};
      }
      if(method==="Runtime.callFunctionOn"){
        const args=params.arguments?.slice(1)??[];
        const results=args.map((arg,index)=>{
          const wantsRef=params.arguments[0].value.captureRefs?.[index]!==false;
          const reference=wantsRef
            ? referenceResult?.(arg,index)??{ref:`r_fixture_${arg.objectId}`}
            : {};
          const backendNodeId=Number(arg.objectId.replace("node-",""));
          return {...reference,bounds:data.cssBounds.get(backendNodeId)};
        });
        return {result:{value:{ok:true,value:results}}};
      }
      return {};
    },
    async screenshot(_ctx,options){calls.push(["screenshot",options]);onScreenshot?.(fixture);return Uint8Array.of(255,216,255,217);},
  }}};
  return fixture;
}

test("semantic projection keeps native ancestry, exact AX identity and dynamic control state, not raw HTML or secret values",()=>{
  const {capture,ax}=fixtureDocument([
    {parent:2,tag:"DIV",attributes:{class:"flex gap-2"}},
    {parent:3,tag:"MAIN",attributes:{id:"users"}},
    {parent:4,tag:"TABLE",attributes:{id:"table"}},
    {parent:5,tag:"TR",role:"row",attributes:{class:"user-row flex", "data-user-id":"101", "data-auth-token":"SECRET"}},
    {parent:6,tag:"TD",role:"cell",name:"Alice"},
    {parent:7,tag:"BUTTON",role:"button",name:"Edit",attributes:{id:"edit"}},
    {parent:4,tag:"INPUT",role:"textbox",name:"Username",attributes:{id:"username",value:"initial",name:"username"},value:"current"},
    {parent:4,tag:"INPUT",role:"textbox",name:"Secret",attributes:{type:"password",id:"password",value:"SECRET"},value:"SECRET"},
    {parent:4,tag:"INPUT",attributes:{type:"hidden",value:"SECRET"},value:"SECRET",visible:false},
    {parent:4,tag:"A",role:"link",name:"Users",attributes:{href:"/users?token=SECRET#hidden"}},
    {parent:4,tag:"DIV",attributes:{id:"shadow"}},
    {parent:13,tag:"BUTTON",role:"button",name:"Shadow A",shadow:"open"},
    {parent:13,tag:"BUTTON",role:"button",name:"Shadow B",shadow:"open"},
    {parent:4,tag:"DIV",attributes:{id:"closed"}},
    {parent:16,tag:"BUTTON",role:"button",name:"SECRET",shadow:"closed"},
    {parent:4,tag:"DETAILS"},
    {parent:18,tag:"SUMMARY",name:"Details",role:"button"},
    {parent:18,tag:"P",name:"CLOSED_DETAIL_SECRET",role:"paragraph"},
  ]);
  const result=decodeSemanticDocument(capture,0,ax.reverse());
  const byId=id=>result.rows.find(n=>n.attributes?.id===id);
  assert.equal(byId("username").states.value,"current");
  assert.equal(byId("username").name,"Username");
  assert.equal(byId("edit").role,"button");
  assert.equal(byId("edit").actionable,true);
  assert.equal(byId("edit").bounds,undefined);
  assert.equal(byId("table").actionable,undefined);
  assert.equal(byId("edit").depth,byId("table").depth+3);
  assert.equal(byId("password").states.valueRedacted,true);
  assert.equal(result.rows.find(n=>n.tag==="a").states.hrefRedacted,true);
  assert.equal(result.rows.find(n=>n.tag==="tr").attributes.class,"user-row");
  assert.equal(result.rows.filter(n=>n.tag==="#shadow-root"&&n.attributes.mode==="open").length,1);
  assert.equal(result.rows.filter(n=>n.name?.startsWith("Shadow")).every(n=>n.locatorSupported!==false),true);
  assert.ok(result.rows.some(n=>n.tag==="#shadow-root"&&n.attributes.mode==="closed"));
  assert.doesNotMatch(JSON.stringify(result.rows),/SECRET|initial|gap-2|backendNodeId/);
  assert.equal(result.url,"https://example.test/users");
});

test("open shadow roots support frame discovery and nested closed fragments never leak",()=>{
  const {capture,ax}=fixtureDocument([
    {parent:2,tag:"DIV",attributes:{id:"outer"},role:"group",name:"ANCESTOR_CLOSED_SECRET"},
    {parent:3,type:11,tag:"#document-fragment",shadow:"open"},
    {parent:4,tag:"IFRAME",attributes:{id:"inner-frame"}},
    {parent:4,tag:"DIV",attributes:{id:"closed-host"},role:"button",name:"CLOSED_SECRET"},
    {parent:6,type:11,tag:"#document-fragment",shadow:"closed"},
    {parent:7,tag:"DIV",attributes:{id:"hidden-open"}},
    {parent:8,type:11,tag:"#document-fragment",shadow:"open"},
    {parent:9,tag:"BUTTON",attributes:{id:"secret-button"},role:"button",name:"NESTED_SECRET"},
    {parent:4,tag:"DIV",attributes:{id:"flat-closed-host"}},
    {parent:11,tag:"BUTTON",shadow:"closed",role:"button",name:"FLAT_SECRET"},
    {parent:4,tag:"BUTTON",attributes:{id:"real-button"},role:"button",name:"Open button"},
  ]);
  const result=decodeSemanticDocument(capture,0,ax);
  const frame=result.frames.find(f=>f.row.attributes?.id==="inner-frame");
  assert.match(frame.frameSelector,/inner-frame/);
  assert.equal(result.rows.find(n=>n.attributes?.id==="real-button").locatorSupported,undefined);
  assert.equal(result.rows.filter(n=>n.tag==="#shadow-root"&&n.attributes.mode==="closed").length,2);
  assert.ok(result.warnings.includes("shadow_content_unavailable"));
  assert.ok(!result.warnings.includes("shadow_locator_unsupported"));
  assert.doesNotMatch(JSON.stringify(result.rows),/CLOSED_SECRET|NESTED_SECRET|FLAT_SECRET|secret-button|hidden-open/);
});

test("semantic observation returns mounted data while loading and does not duplicate text, require load, or impose the old AX text cap",async()=>{
  const entries=Array.from({length:2000},(_,i)=>({parent:2,tag:"P",role:"paragraph",name:`Row ${i} ${"business-text ".repeat(8)}`}));
  const f=context(fixtureDocument(entries));
  const result=await observeSemantic(f.ctx);
  assert.equal(result.readyState,"loading");assert.equal(result.nodes.length,2000);
  assert.ok(formatSemanticObservation(result).length>60000);
  assert.deepEqual(f.calls.map(x=>x[0]),["page","DOMSnapshot.captureSnapshot","Accessibility.enable","Accessibility.getFullAXTree"]);
  assert.equal(result.screenshot,undefined);
});

test("semantic observation binds actionable nodes to the existing Ref resolver and returns document CSS bounds",async()=>{
  const f=context(fixtureDocument([
    {parent:2,tag:"BUTTON",role:"button",name:"Save",attributes:{id:"save"},bounds:{x:12,y:18,width:80,height:24}},
  ]));
  const result=await observeSemantic(f.ctx);
  const save=result.nodes.find(node=>node.attributes?.id==="save");
  assert.equal(save.actionable,true);
  assert.match(save.ref,/^r_fixture_node-\d+$/);
  assert.deepEqual(save.bounds,{x:12,y:18,width:80,height:24});
  assert.equal(save.framePath,undefined);
  assert.equal(result.target.pageVersion,2);
  assert.ok(f.calls.some(call=>call[0]==="DOM.resolveNode"));
  assert.ok(f.calls.some(call=>call[0]==="Runtime.callFunctionOn"));
  assert.ok(f.calls.some(call=>call[0]==="Runtime.releaseObject"));
  const text=formatSemanticObservation(result);
  assert.match(text,/Page Version: 2/);
  assert.match(text,/actionable=true/);
  assert.match(text,/ref="r_fixture_node-/);
  assert.match(text,/bounds=/);
});

test("native semantic batches read CSSOM viewport bounds independently of snapshot scale, scroll and Frame document", async t=>{
  const originalDocument=globalThis.document;
  t.after(()=>{if(originalDocument===undefined)delete globalThis.document;else globalThis.document=originalDocument;});
  for(const scenario of [
    {dpr:1,zoom:1,scrollX:0,scrollY:0},
    {dpr:1.25,zoom:1,scrollX:4,scrollY:160},
    {dpr:2,zoom:1.5,scrollX:32,scrollY:240},
  ]){
    for(const documentName of ["main","nested-frame"]){
      const doc={name:documentName};globalThis.document=doc;
      const expected={x:8-scenario.scrollX,y:210-scenario.scrollY,width:84.85,height:21.2};
      const frameExpected={x:150-scenario.scrollX,y:300-scenario.scrollY,width:300,height:150};
      const node=bounds=>({isConnected:true,ownerDocument:doc,getBoundingClientRect:()=>({...bounds})});
      let references=0;
      const resolver=async(input,...nodes)=>{references+=nodes.length;assert.equal(input.command,"captureRefs");return {ok:true,value:nodes.map(()=>({ref:"same-native-node"}))};};
      const actual=await captureSemanticNodeBatch(resolver,{command:"captureRefs",captureRefs:[true,false]},node(expected),node(frameExpected));
      assert.equal(references,1);
      assert.deepEqual(actual.value[0],{ref:"same-native-node",bounds:expected});
      assert.deepEqual(actual.value[1],{bounds:frameExpected});
      const data=fixtureDocument([{parent:2,tag:"BUTTON",role:"button",name:"Scaled native",attributes:{id:"scaled"},bounds:{x:100*scenario.dpr*scenario.zoom,y:300*scenario.dpr*scenario.zoom,width:120*scenario.dpr*scenario.zoom,height:40*scenario.dpr*scenario.zoom},cssBounds:expected}]);
      data.capture.documents[0].scrollOffsetX=scenario.scrollX*scenario.dpr;
      data.capture.documents[0].scrollOffsetY=scenario.scrollY*scenario.dpr;
      const f=context(data);
      const observed=await observeSemantic(f.ctx);
      assert.deepEqual(observed.nodes.find(row=>row.ref).bounds,expected);
      assert.equal(f.calls.filter(([method])=>method==="DOM.resolveNode").length,1);
      assert.equal(f.calls.filter(([method])=>method==="Runtime.callFunctionOn").length,1);
    }
  }
});

test("semantic bounds are omitted with a warning when the exact native node has no usable CSS rectangle", async()=>{
  const f=context(fixtureDocument([{parent:2,tag:"BUTTON",role:"button",name:"No CSS box",bounds:{x:1,y:2,width:100,height:30},cssBounds:{x:0,y:0,width:0,height:0}}]));
  const observed=await observeSemantic(f.ctx);
  assert.ok(observed.nodes[0].ref);
  assert.equal(observed.nodes[0].bounds,undefined);
  assert.equal(observed.coverage,"partial");
  assert.ok(observed.warnings.includes("element_bounds_unavailable"));
});

test("semantic observation reports a bounded reason when an actionable node has no native identity",async()=>{
  const f=context(fixtureDocument([
    {parent:2,tag:"BUTTON",role:"button",name:"Save",attributes:{id:"save"},backendNodeId:null},
  ]));
  const result=await observeSemantic(f.ctx);
  const save=result.nodes.find(node=>node.attributes?.id==="save");
  assert.equal(save.actionable,true);
  assert.equal(save.ref,undefined);
  assert.equal(save.refUnavailable,"native_identity_unavailable");
  assert.ok(result.warnings.includes("element_ref_unavailable"));
  assert.equal(result.coverage,"partial");
  assert.match(formatSemanticObservation(result),/ref-unavailable="native_identity_unavailable"/);
});

test("semantic observation keeps a usable tree when one native node disappears during Ref binding",async()=>{
  const f=context(fixtureDocument([
    {parent:2,tag:"BUTTON",role:"button",name:"Save",attributes:{id:"save"}},
  ]),{resolveNode:async()=>{throw new Error("No node with given id found");}});
  const result=await observeSemantic(f.ctx);
  const save=result.nodes.find(node=>node.attributes?.id==="save");
  assert.equal(save.actionable,true);
  assert.equal(save.ref,undefined);
  assert.equal(save.refUnavailable,"node_unavailable");
  assert.ok(result.warnings.includes("element_ref_unavailable"));
  assert.equal(result.coverage,"partial");
});

test("semantic observation surfaces the existing page Ref budget without discarding the semantic tree",async()=>{
  const f=context(fixtureDocument([
    {parent:2,tag:"BUTTON",role:"button",name:"Save",attributes:{id:"save"}},
  ]),{referenceResult:()=>({reason:"reference_budget_exhausted"})});
  const result=await observeSemantic(f.ctx);
  const save=result.nodes.find(node=>node.attributes?.id==="save");
  assert.equal(save.ref,undefined);
  assert.equal(save.refUnavailable,"reference_budget_exhausted");
  assert.ok(result.warnings.includes("element_ref_budget_exhausted"));
  assert.equal(result.coverage,"partial");
});

test("semantic observation retains hidden and inert semantics without binding refs, and keeps disabled candidates distinct",async()=>{
  const data=fixtureDocument([
    {parent:2,tag:"DIV",attributes:{id:"hidden-parent","aria-hidden":"true"}},
    {parent:3,tag:"BUTTON",attributes:{id:"hidden-button","aria-hidden":"false"}},
    {parent:2,tag:"DIV",attributes:{id:"inert-parent",inert:""}},
    {parent:5,tag:"BUTTON",attributes:{id:"inert-button"}},
    {parent:2,tag:"BUTTON",attributes:{id:"visible-button"}},
    {parent:2,tag:"BUTTON",attributes:{id:"own-hidden","aria-hidden":"true"}},
    {parent:2,tag:"BUTTON",attributes:{id:"own-inert",inert:""}},
    {parent:2,tag:"BUTTON",attributes:{id:"disabled-button",disabled:""}},
    {parent:2,tag:"DIV",attributes:{id:"visible-parent","aria-hidden":"false"}},
    {parent:11,tag:"BUTTON",attributes:{id:"visible-child"}},
    {parent:5,type:11,tag:"#document-fragment",shadow:"open"},
    {parent:13,tag:"DIV",attributes:{id:"hidden-shadow-child",contenteditable:"true"},clickable:true},
  ]);
  const decoded=decodeSemanticDocument(data.capture,0,data.ax);
  const f=context(data),observation=await observeSemantic(f.ctx);
  const byId=(id)=>observation.nodes.find(node=>node.attributes?.id===id);
  for(const id of ["hidden-button","inert-button","own-hidden","own-inert","hidden-shadow-child"]){
    assert.ok(byId(id),`${id} must retain its semantic row`);
    assert.equal(byId(id).actionable,undefined);
    assert.equal(byId(id).ref,undefined);
    assert.equal(byId(id).refUnavailable,undefined);
  }
  assert.equal(byId("hidden-parent").states.ariaHidden,true);
  assert.equal(byId("inert-parent").states.inert,true);
  assert.equal(byId("visible-button").actionable,true);
  assert.equal(byId("visible-child").actionable,true);
  assert.equal(byId("disabled-button").actionable,true);
  assert.equal(byId("disabled-button").states.disabled,true);
  assert.ok(byId("disabled-button").ref);
  assert.equal(decoded.targets.length,3);
  assert.equal(f.calls.filter(call=>call[0]==="DOM.resolveNode").length,3);
  const hiddenFrame=decodeSemanticDocument(data.capture,0,data.ax,{interactionHidden:true});
  assert.equal(hiddenFrame.targets.length,0);
  assert.ok(hiddenFrame.rows.some(row=>row.attributes?.id==="visible-button"));
});

test("semantic observation never returns stale tree or claims a missing screenshot, and preserves the actual error",async()=>{
  const data=fixtureDocument([{parent:2,tag:"BUTTON",role:"button",name:"Save"}]);
  for(const mutate of [f=>f.change(),f=>f.navigate()]){
    const f=context(data,{onSend(method,current){if(method==="Accessibility.getFullAXTree")mutate(current);}});
    await assert.rejects(observeSemantic(f.ctx,true),{code:"STALE_REF"});
    assert.ok(!f.calls.some(x=>x[0]==="screenshot"));
  }
  const missing=context(data,{onScreenshot(){throw new BrowserActionError("OUTPUT_TOO_LARGE","Image unavailable");}});
  await assert.rejects(observeSemantic(missing.ctx,true),{code:"OUTPUT_TOO_LARGE"});
  const f=context(data,{onScreenshot(current){current.change();}});
  await assert.rejects(observeSemantic(f.ctx,true),{code:"STALE_REF"});
  const combined=context(data);
  const result=await observeSemantic(combined.ctx,true);
  assert.deepEqual(result.screenshot,Uint8Array.of(255,216,255,217));
  assert.deepEqual(combined.calls.filter(x=>x[0]==="screenshot"),[["screenshot",{}]]);
});

test("semantic filters retain ancestor context, enforce depth and measure actual UTF-8 metadata bytes", async () => {
  const rows = [
    {depth:0,tag:"main",attributes:{id:"scope"}},
    {depth:1,tag:"div",attributes:{class:"wrapper"}},
    {depth:2,tag:"button",actionable:true,ref:"save",name:"保存"},
    {depth:1,tag:"p",text:"Read only"},
    {depth:1,tag:"div",attributes:{class:"empty"}},
  ];
  assert.deepEqual(filterSemanticRows(rows,{interactiveOnly:true}),rows.slice(0,3));
  assert.deepEqual(filterSemanticRows(rows,{compact:true}),rows.slice(0,4));
  assert.deepEqual(filterSemanticRows(rows,{maxDepth:1,interactiveOnly:true}),[]);
  assert.deepEqual(filterSemanticRows(rows,{maxDepth:0}),rows.slice(0,1));
  const f=context(fixtureDocument(Array.from({length:20},(_,index)=>({parent:2,tag:"BUTTON",attributes:{id:`action-${index}`},role:"button",name:"中文多字节".repeat(6)}))));
  const observation=await observeSemantic(f.ctx,{maxBytes:1100});
  assert.equal(observation.truncated,true);
  assert.equal(observation.coverage,"partial");
  assert.ok(observation.nodes.length>0&&observation.nodes.length<20);
  assert.ok(new TextEncoder().encode(JSON.stringify(observation)).byteLength<=1100);
  assert.ok(observation.warnings.includes("observation_byte_budget_exhausted"));
  assert.throws(()=>boundSemanticObservation(observation,1),{code:"OUTPUT_TOO_LARGE"});
  await assert.rejects(observeSemantic(f.ctx,{maxDepth:65}),{code:"INVALID_ARGUMENT"});
  await assert.rejects(observeSemantic(f.ctx,{maxBytes:-1}),{code:"INVALID_ARGUMENT"});
  await assert.rejects(observeSemantic(f.ctx,{annotate:true}),{code:"INVALID_ARGUMENT"});
});

test("semantic scope starts at the actual native node without exporting unnormalized snapshot bounds", () => {
  const {capture,ax}=fixtureDocument([
    {parent:2,tag:"MAIN",attributes:{id:"scope"}},
    {parent:3,tag:"BUTTON",attributes:{id:"inside"},bounds:{x:30,y:240,width:50,height:20}},
    {parent:2,tag:"BUTTON",attributes:{id:"outside"}},
  ]);
  capture.documents[0].scrollOffsetX=10;
  capture.documents[0].scrollOffsetY=200;
  const decoded=decodeSemanticDocument(capture,0,ax,{scopeBackendNodeId:103});
  assert.deepEqual(decoded.rows.map(row=>row.attributes.id),["scope","inside"]);
  assert.equal(decoded.rows[0].depth,0);
  assert.equal(decoded.rows[1].bounds,undefined);
  assert.throws(()=>decodeSemanticDocument(capture,0,ax,{scopeBackendNodeId:999}),{code:"STALE_REF"});
});

test("semantic scope resolves the actual remote node and releases its object after success and describe failure", async () => {
  const data=fixtureDocument([
    {parent:2,tag:"MAIN",attributes:{id:"scope"}},
    {parent:3,tag:"BUTTON",attributes:{id:"inside"}},
    {parent:2,tag:"BUTTON",attributes:{id:"outside"}},
  ]);
  for(const failed of [false,true]){
    const f=context(data),send=f.ctx.router.send;
    f.ctx.router.page=async (_ctx,input)=>{
      f.calls.push(["page",input.command]);
      if(input.command==="count"){
        assert.deepEqual(input.query,{kind:"selector",selector:"#scope"});
        return 1;
      }
      return "complete";
    };
    f.ctx.router.send=async (ctx,method,input)=>{
      if(method==="Runtime.callFunctionOn"&&input.arguments[0].value.command==="nativeNodes"){
        f.calls.push([method,input]);
        assert.equal(input.executionContextId,101);
        assert.equal(input.returnByValue,false);
        assert.equal(input.arguments[0].value.query.selector,"#scope");
        return {result:{type:"object",subtype:"node",objectId:"scope-native-object"}};
      }
      if(method==="DOM.describeNode"){
        f.calls.push([method,input]);
        assert.equal(input.objectId,"scope-native-object");
        if(failed)throw Error("native scope disappeared");
        return {node:{backendNodeId:103}};
      }
      return send(ctx,method,input);
    };
    if(failed)await assert.rejects(observeSemantic(f.ctx,{scope:"#scope"}),/native scope disappeared/);
    else{
      const observation=await observeSemantic(f.ctx,{scope:"#scope"});
      assert.deepEqual(observation.nodes.map(row=>row.attributes.id),["scope","inside"]);
      assert.ok(observation.nodes[1].ref);
    }
    assert.equal(f.calls.filter(([method,input])=>method==="Runtime.releaseObject"&&input.objectId==="scope-native-object").length,1);
  }
});

test("annotation stability compares rectangle values across native object key order", async t => {
  const original={OffscreenCanvas:globalThis.OffscreenCanvas,createImageBitmap:globalThis.createImageBitmap};
  t.after(()=>Object.assign(globalThis,original));
  globalThis.createImageBitmap=async()=>({width:300,height:200,close(){}});
  globalThis.OffscreenCanvas=class {
    getContext(){return new Proxy({measureText:()=>({width:8})},{get:(target,key)=>target[key]??(()=>{})});}
    async convertToBlob(){return new Blob([Uint8Array.of(255,216,255,217)],{type:"image/jpeg"});}
  };
  const f=context(fixtureDocument([{parent:2,tag:"BUTTON",role:"button",name:"Save",attributes:{id:"save"},bounds:{x:12,y:18,width:80,height:24}}]));
  const send=f.ctx.router.send;
  f.ctx.router.send=async(ctx,method,input)=>method==="Page.getLayoutMetrics"
    ? {cssVisualViewport:{clientWidth:300,clientHeight:200,offsetX:0,offsetY:0}}
    : send(ctx,method,input);
  let geometryCalls=0;
  f.ctx.router.page=async(_ctx,input)=>input.command==="keyboardTarget"
    ? {rect:++geometryCalls===1?{height:24,width:80,x:12,y:18}:{x:12,y:18,width:80,height:24}}
    : "complete";
  const observation=await observeSemantic(f.ctx,{screenshot:true,annotate:true});
  assert.equal(observation.annotations.length,1);
  assert.equal(observation.annotations[0].name,"Save");
  assert.deepEqual({...observation.annotations[0].bounds},{x:12,y:18,width:80,height:24});
});

test("full annotation bounds tolerate fractional-edge native hit areas while rejecting clipping and real corner obstruction", async () => {
  let rect={x:30,y:96.4375,width:120,height:32},obstructed=false;
  const document={};
  const node={nodeType:1,tagName:"BUTTON",isConnected:true,ownerDocument:document,parentElement:null,
    closest:()=>null,getRootNode:()=>document,getAttribute:()=>null,matches:()=>false,
    getBoundingClientRect:()=>({...rect}),contains:other=>other===node};
  const next={nodeType:1,tagName:"BUTTON"};
  document.elementFromPoint=(_x,y)=>y>=rect.y+rect.height-(obstructed?1.5:0.75)?next:node;
  const scope=vm.createContext({document,crypto:globalThis.crypto,TextEncoder,Uint8Array,innerWidth:1200,innerHeight:746,getComputedStyle:()=>({display:"block",visibility:"visible"})});
  const execute=vm.runInContext(`(${pageCommand.toString()})`,scope);
  const bound=await execute({command:"captureRefs",pageVersion:1,leaseId:"fractional-corners"},node);
  assert.equal(bound.ok,true);
  const input={command:"keyboardTarget",pageVersion:1,leaseId:"fractional-corners",ref:bound.value[0].ref,requireFullBounds:true};
  assert.equal(document.elementFromPoint(30.5,127.9375),next);
  const actual=await execute(input);
  assert.equal(actual.ok,true);
  assert.equal(actual.value.ref,input.ref);
  assert.deepEqual(JSON.parse(JSON.stringify(actual.value.rect)),rect);
  obstructed=true;
  assert.equal((await execute(input)).value,null);
  obstructed=false;rect={...rect,x:-20};
  assert.equal((await execute(input)).value,null);
});

test("semantic diff uses current Run document identities and resets for navigation and byte truncation", async () => {
  const data=fixtureDocument([{parent:2,tag:"BUTTON",attributes:{id:"save"},role:"button",name:"Save"}]);
  const f=context(data);
  const first=await observeSemantic(f.ctx,{diff:true});
  assert.equal(first.mode,"full");
  const unchanged=await observeSemantic(f.ctx,{diff:true});
  assert.equal(unchanged.mode,"diff");
  assert.deepEqual(unchanged.diff,{added:[],removed:[],changed:[]});
  data.ax[0].name.value="Saved";
  const changed=await observeSemantic(f.ctx,{diff:true});
  assert.equal(changed.diff.changed.length,1);
  assert.equal(changed.diff.changed[0].before.name,"Save");
  assert.equal(changed.diff.changed[0].after.name,"Saved");
  assert.equal(changed.diff.changed[0].after.ref,first.nodes[0].ref);
  assert.match(formatSemanticObservation(changed),/Mode: diff[\s\S]*Changed[\s\S]*Saved/);
  Object.assign(data,fixtureDocument([
    {parent:2,tag:"BUTTON",attributes:{id:"save"},role:"button",name:"Saved"},
    {parent:2,tag:"BUTTON",attributes:{id:"new"},role:"button",name:"New"},
  ]));
  const added=await observeSemantic(f.ctx,{diff:true});
  assert.equal(added.diff.added.length,1);
  assert.equal(added.diff.added[0].name,"New");
  Object.assign(data,fixtureDocument([{parent:2,tag:"BUTTON",attributes:{id:"save"},role:"button",name:"Saved"}]));
  assert.equal((await observeSemantic(f.ctx,{diff:true})).diff.removed[0].name,"New");
  f.change();
  assert.equal((await observeSemantic(f.ctx,{diff:true})).mode,"full");
  f.retake();
  assert.equal((await observeSemantic(f.ctx,{diff:true})).mode,"full");
  data.ax[0].name.value="Long changed value".repeat(200);
  assert.equal((await observeSemantic(f.ctx,{diff:true,maxBytes:1024})).truncated,true);
  data.ax[0].name.value="Saved";
  assert.equal((await observeSemantic(f.ctx,{diff:true})).mode,"full");
  const separate=context(data);
  assert.equal((await observeSemantic(separate.ctx,{diff:true})).mode,"full");
  for(let index=0;index<12;index++)await observeSemantic(f.ctx,{diff:true,maxDepth:index});
  assert.ok(f.ctx.lease.semanticObservations.size<=8);
});

test("a known native dialog is a partial observation, never silently dismissed or represented as an observed DOM",async()=>{
  const f=context(fixtureDocument(),{dialog:{type:"confirm",message:"Save?"}});
  const result=await observeSemantic(f.ctx);
  assert.equal(result.coverage,"partial");assert.deepEqual(result.nodes,[]);assert.equal(result.dialog.message,"Save?");assert.deepEqual(f.calls,[]);
  await assert.rejects(observeSemantic(f.ctx,true),{code:"INVALID_TARGET"});
  assert.deepEqual(f.calls,[]);
});

const source=await readFile(new URL("../scripts/observe.js",import.meta.url),"utf8");
const metadata=scriptHeader(source);
assert.ok(metadata);
assert.deepEqual(scriptHeader(source.replace(/\r?\n/g,"\r\n")),metadata);
const validate=compileInputSchema(metadata.scriptInputSchema);
const execute=new (Object.getPrototypeOf(async function(){}).constructor)("context","browser",source);
function scriptFixture(error){
  const calls=[],output={type:"fixture-output"};
  const browser={browsers:{get:async input=>{calls.push(["browsers.get",input]);return {id:target.browserId,name:"Fixture",type:"extension",status:"online",bootId:target.bootId,generation:target.generation,browserSessionId:target.browserSessionId};}},tabs:{get:async input=>{calls.push(["tabs.get",input]);return {id:target.tabId,target};}},tab:{writeObservation:async input=>{calls.push(["tab.writeObservation",input]);if(error)throw error;return output;}}};
  return {calls,output,run:async input=>{validate(input);return execute({input},browser);}};
}
test("named observe input is minimal and returns the original native output without repeated calls",async()=>{
  for(const screenshot of [undefined,false,true]){
    const f=scriptFixture();const ids={browserId:target.browserId,tabId:target.tabId,...(screenshot===undefined?{}:{screenshot})};
    assert.equal(await f.run(ids),f.output);
    assert.deepEqual(f.calls.map(x=>x[0]),["browsers.get","tabs.get","tab.writeObservation"]);
    assert.equal(f.calls[2][1].screenshot,screenshot===true);
  }
  for(const input of [{},{browserId:"browser"},{browserId:"",tabId:"1"},{browserId:"browser",tabId:"1",screenshot:"true"},{browserId:"browser",tabId:"1",fullPage:true}]){
    const f=scriptFixture();await assert.rejects(f.run(input),{code:"invalid_arguments"});assert.deepEqual(f.calls,[]);
  }
  const error=new Error("offline");error.code="EXTENSION_OFFLINE";const f=scriptFixture(error);
  await assert.rejects(f.run({browserId:"browser",tabId:"1"}),{code:"EXTENSION_OFFLINE"});assert.equal(f.calls.length,3);
});
