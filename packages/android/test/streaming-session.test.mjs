import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
const { AndroidStreamingService, androidStreamingEventTypes } = await import(process.env.NEXUM_STREAMING_MODULE ?? "../dist/streaming/session.js");
const services = [];
const createService = (options) => { const value = new AndroidStreamingService(options); services.push(value); return value; };
test.afterEach(async () => {
  for (const value of services.splice(0)) {
    try { await value.dispose(); } catch { await value.dispose(); }
  }
});

// These are explicit control/policy peers for Node lifecycle tests, not Android or Dev acceptance.
function fixture(options = {}) {
  const closure = Promise.withResolvers();
  const commands = [], publications = [], targets = [];
  let nativeId, input, nativeClosed = false, stopFailure = options.stopFailure;
  let audioEnabled = false, callerRevoked = false, produced = options.produced ?? 0, accepted = options.accepted ?? 0;
  const state = () => ({streamId:nativeId,state:nativeClosed?"closed":"awaiting_consent",closed:nativeClosed,
    durationLimitMs:input?.durationMs??1000,maxFrameRate:input?.maxFrameRate??1,audioNegotiated:input?.audio??false,
    audioEnabled,capturedFrames:0,serviceAttached:false,peerState:nativeClosed?"closed":"new",iceState:nativeClosed?"closed":"new",source:"media-projection"});
  const session = {
    device:{id:"adb:ZXhwbGljaXQtdGVzdC1wZWVy",platform:"android"},closed:closure.promise,
    async eventSourceIdentity(){return {installationId:"11111111-1111-4111-8111-111111111111",streamId:"22222222-2222-4222-8222-222222222222"};},
    streamingSourceTargets(audio){return [{type:"connection",value:this.device.id,access:audio?"streaming.audio":"streaming.read"}];},
    async streamingControl(command, context){
      if (context?.authorize) context.authorize({type:"url",value:"http://127.0.0.1:1/nexum-mobile/v1/stream/control",access:["status","offer"].includes(command.command)?"read":"write"});
      commands.push(structuredClone(command));
      if(command.command==="prepare") {nativeId=command.streamId;input={...command};audioEnabled=command.audio;if(options.prepareFailure)throw options.prepareFailure;}
      if(command.command==="stop") {nativeId??=command.streamId;if(stopFailure){stopFailure=false;throw Object.assign(new Error("private transport diagnostic"),{code:"MOBILE_OPERATION_TIMEOUT"});}nativeClosed=true;}
      if(command.command==="audio")audioEnabled=command.enabled;
      return state();
    },
  };
  const context={operationId:"explicit-node-fixture",authorize(target){targets.push({...target});if(callerRevoked&&target.access==="streaming.audio")throw Object.assign(new Error("private denial"),{code:"forbidden"});}};
  const controller=new AbortController();
  const refs=[];
  const resources={async register({kind,value}){const ref={id:"res_fixture_stream",kind,value,signal:controller.signal,report(){}};refs.push(ref);return ref;},async handoff(id){assert.equal(id,refs[0].id);return {};}};
  const publisher={sourceId:"esrc_fixture_stream",get acceptedThroughSequence(){return accepted;},authorize(target){targets.push({publisher:true,...target});if(options.denyPublisher)throw Object.assign(new Error("private policy diagnostic"),{code:"forbidden"});},
    async checkpoint(input){produced=Math.max(produced,input.producedThroughSequence);},
    async publish(event){if(options.publishFailure)throw Object.assign(new Error("private publish detail"),{code:"event_source_unavailable"});accepted=event.sequence;publications.push(structuredClone(event));return {receiptId:"receipt_fixture",status:"accepted",acceptedThroughSequence:accepted};},
    async reportGap(gap){assert.equal(gap.fromSequence,accepted+1);accepted=gap.toSequence;publications.push({gap:{...gap}});return {receiptId:"gap_fixture",status:"accepted",acceptedThroughSequence:accepted};}};
  const events={async register(registration){assert.equal(refs.length,1,"cold resource must be registered before source");assert.match(registration.key,/^streaming:[0-9a-f-]{36}:[0-9a-f-]{36}$/);return publisher;}};
  const consumer={sources:{async list(){return [{sourceId:publisher.sourceId,acceptedThroughSequence:accepted,producedThroughSequence:produced}];}}};
  return {session,context,commands,targets,publications,events,resources,consumer,refs,controller,
    revokeCaller(){callerRevoked=true;},closeSession(){nativeClosed=true;closure.resolve();},state,
  };
}

test("streaming prepare is bounded, explicit consent remains pending, stop and history confirm closure",async()=>{
  const h=fixture(), service=createService();
  const first=await service.start(h.session,{video:true,durationMs:1000},h.context);
  assert.equal(first.state,"awaiting_consent");assert.equal(first.closed,false);assert.equal(first.video,null);assert.equal(first.eventDelivery,"not_managed");
  assert.equal(JSON.stringify(first).includes(h.commands[0].streamId),false,"private Native ID must not be the public business ID");
  const stopped=await service.stop(h.session,first.streamId,{},h.context);assert.equal(stopped.closed,true);assert.equal(stopped.state,"closed");
  assert.equal((await service.status(h.session,first.streamId,h.context)).closed,true);
  await service.stop(h.session,first.streamId,{},h.context);assert.equal(h.commands.filter(x=>x.command==="stop").length,1);
  await service.dispose();
});

test("cold input rejects getters, unknown fields, overlong capture and audio without a negotiated track",async()=>{
  for(const input of [{video:true,durationMs:30001},{video:false},{video:true,unexpected:true},{video:true,retainAudio:true}]){
    const h=fixture(), service=createService();await assert.rejects(service.start(h.session,input,h.context),{code:"MOBILE_INVALID_ARGUMENT"});assert.equal(h.commands.length,0);await service.dispose();
  }
  let reads=0;const input={video:true};Object.defineProperty(input,"audio",{enumerable:true,get(){reads++;return true;}});
  const h=fixture();await assert.rejects(createService().start(h.session,input,h.context),{code:"MOBILE_INVALID_ARGUMENT"});assert.equal(reads,0);
});

test("caller sinks close even when the user never grants screen consent",async()=>{
  const h=fixture();let destroyed=false;
  const sink=new Writable({write(_c,_e,done){done();},destroy(error,done){destroyed=true;done(error);}});
  const service=createService({sinks:()=>({videoSink:sink})});
  const status=await service.start(h.session,{video:true},h.context);await service.stop(h.session,status.streamId,{},h.context);
  assert.equal(destroyed,true);assert.equal(sink.closed,true);await service.dispose();
});

test("managed streaming uses its real source and reports old produced loss without reusing sequences",async()=>{
  const h=fixture({accepted:3,produced:5}), service=createService({events:h.events});
  const status=await service.start(h.session,{video:true},h.context,{resources:h.resources,consumer:h.consumer});
  assert.equal(status.sourceId,"esrc_fixture_stream");assert.deepEqual(h.publications[0].gap,{fromSequence:4,toSequence:5,reason:"upstream_unavailable"});
  assert.equal(h.publications[1].sequence,6);assert.equal(h.publications[1].type,"streaming.stateChanged");
  await service.stop(h.session,status.streamId,{},h.context);assert.equal(h.publications.at(-1).data.closed,true);
  await h.refs[0].value.closed;await service.dispose();
});

test("managed source setup cannot borrow a cached Invocation as its background context",async()=>{
  const h=fixture(), service=createService({events:h.events});let current=true;
  const context={...h.context,authorize(target){if(!current)throw Error("old invocation was retained");h.context.authorize(target);}};
  const status=await service.start(h.session,{video:true},context,{resources:h.resources,consumer:h.consumer});current=false;
  await delay(300);assert.ok(h.targets.some(x=>x.publisher&&x.type==="url"));
  await service.stop(h.session,status.streamId,{},h.context);await service.dispose();
});

test("current audio caller permission is checked independently of producer authorization",async()=>{
  const h=fixture(),service=createService({events:h.events});
  const status=await service.start(h.session,{video:true,audio:true},h.context,{resources:h.resources,consumer:h.consumer});
  h.revokeCaller();const before=h.commands.filter(x=>x.command==="audio").length;
  await assert.rejects(async()=>service.audio(h.session,status.streamId,true,h.context),{code:"forbidden"});
  assert.equal(h.commands.filter(x=>x.command==="audio").length,before);await service.dispose();
});

test("an unknown prepare outcome is cancelled by the exact same private id without a retry",async()=>{
  const h=fixture({prepareFailure:Object.assign(new Error("private prepare diagnostic"),{code:"MOBILE_OPERATION_TIMEOUT"})});
  const service=createService();
  await assert.rejects(service.start(h.session,{video:true},h.context),error=>error.code==="MOBILE_OPERATION_TIMEOUT"&&!error.message.includes("private"));
  assert.equal(h.commands.filter(x=>x.command==="prepare").length,1);assert.equal(h.commands.filter(x=>x.command==="stop").length,1);
  assert.equal(h.commands.find(x=>x.command==="prepare").streamId,h.commands.find(x=>x.command==="stop").streamId);await service.dispose();
});

test("unconfirmed stop does not resolve physical closure and cleanup may be retried",async()=>{
  const h=fixture({stopFailure:true}),service=createService();
  const status=await service.start(h.session,{video:true},h.context);let closed=false;
  await assert.rejects(service.stop(h.session,status.streamId,{},h.context),{code:"MOBILE_OPERATION_TIMEOUT"});
  const stopped=await service.stop(h.session,status.streamId,{},h.context);closed=stopped.closed;
  assert.equal(closed,true);assert.equal(h.commands.filter(x=>x.command==="stop").length,2);await service.dispose();
});

test("different sessions cannot control a retained public stream identity",async()=>{
  const a=fixture(),b=fixture(),service=createService();const status=await service.start(a.session,{video:true},a.context);
  await assert.rejects(async()=>service.status(b.session,status.streamId,b.context),{code:"MOBILE_STREAM_NOT_FOUND"});
  await service.stop(a.session,status.streamId,{},a.context);await service.dispose();
});

test("event data declares metadata only and cold managed startup fails without its public services",async()=>{
  const schema=androidStreamingEventTypes["streaming.stateChanged"].inputSchema;
  assert.deepEqual(Object.keys(schema.properties).sort(),["audioEnabled","closed","state","streamId"]);
  const h=fixture();await assert.rejects(createService().start(h.session,{video:true},h.context,{resources:h.resources,consumer:h.consumer}),{code:"MOBILE_CAPABILITY_UNAVAILABLE"});assert.equal(h.commands.length,0);
});
