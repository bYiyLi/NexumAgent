import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentLifecycleView } from "./components/AgentLifecycleView";
import { parseLifecycleSnapshot } from "./agent-lifecycle";
import { messages } from "./i18n";
import type { AgentLifecycle } from "./use-agent-lifecycle";
const chrome=process.env.NEXUM_TEST_LAYOUT_CHROME;
describe.runIf(Boolean(chrome))("real Chromium lifecycle layout",()=>{
 it("keeps the main content and actions visible while details scroll independently",()=>{
  const dir=mkdtempSync(join(tmpdir(),"nexum-layout-test-"));
  try {
   const assets=resolve("dist/assets");
   const css=readdirSync(assets).filter(name=>name.endsWith(".css")).map(name=>readFileSync(join(assets,name),"utf8")).join("\n");
   expect(css).toContain(".lifecycle-page");
   const noop=()=>undefined;
   const frames:string[]=[];
   for(const [width,height] of [[440,740],[400,680],[440,678],[400,560],[384,504],[304,420]])for(const language of ["zh-CN","en-US"] as const)for(const stage of ["repair","blocked","install_readiness"] as const){
    const name=[width,height,language,stage].join("-");
    const snapshot=parseLifecycleSnapshot({revision:1,targetId:"local",operationId:"0123456789abcdef0123456789abcdef",stage,reason:stage==="repair"?"service_missing":stage==="blocked"?"repair_release_hash_mismatch":"",diagnostic:stage==="repair"?"service_registration_unconfirmed":undefined,version:"1.2.3",requiredVersion:"1.2.3",busy:stage==="install_readiness",summary:null,waitingForRuntime:false,observedStages:Array.from({length:24},()=>"repair_verify"),runtimeProgress:stage==="install_readiness"?{stage:"node_download_mirror",downloadedBytes:21,totalBytes:54}:undefined},"local");
    const lifecycle:AgentLifecycle={snapshot,busy:snapshot.busy,unavailable:false,recheck:noop,start:noop,repair:noop,authorize:noop,cancel:noop,reopen:noop,maintenance:noop};
    const html=renderToStaticMarkup(<AgentLifecycleView current={{id:"local",kind:"local",name:"Local",description:"Windows test"}} t={messages(language)} lifecycle={lifecycle}/>);
    const body='<div id="root"><div class="desktop-shell shell-windows"><header class="desktop-titlebar"></header><main class="desktop-content">'+html+'</main></div></div>';
    const js='function measure(open){const main=document.querySelector("main"),details=document.querySelector("details"),footer=document.querySelector("footer"),word=document.querySelector(".startup-wordmark"),section=document.querySelector(".startup-status");if(details)details.open=open;const m=main.getBoundingClientRect(),f=footer.getBoundingClientRect(),w=word.getBoundingClientRect(),s=section.getBoundingClientRect();return {open,over:main.scrollHeight-main.clientHeight,footer:f.bottom<=m.bottom+1,word:w.top>=m.top-1,status:s.bottom<=f.top+1,detail:!open||!details||(details.scrollHeight>details.clientHeight&&getComputedStyle(details).scrollbarWidth==="none"&&getComputedStyle(details).overflowY==="auto"&&(details.scrollTop=details.scrollHeight,details.scrollTop>0))}};setTimeout(()=>parent.postMessage({name:'+JSON.stringify(name)+',closed:measure(false),expanded:measure(true)},"*"),50);';
    const src='<!doctype html><html><head><meta charset="utf-8"><style>'+css.replaceAll("</style","<\\/style")+'</style></head><body>'+body+'<script>'+js+'</script></body></html>';
    const escaped=src.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;").replaceAll(">","&gt;");
    frames.push('<iframe style="width:'+width+'px;height:'+height+'px;border:0" srcdoc="'+escaped+'"></iframe>');
   }
   const file=join(dir,"layout.html");
   writeFileSync(file,'<!doctype html><meta charset="utf-8"><body><pre id="results"></pre><script>const results=[];window.addEventListener("message",e=>{results.push(e.data);document.querySelector("#results").textContent=JSON.stringify(results)})</script>'+frames.join(""));
   const dom=execFileSync(chrome!,["--headless","--disable-gpu","--no-first-run","--no-default-browser-check","--user-data-dir="+join(dir,"chrome"),"--virtual-time-budget=4000","--dump-dom","file://"+file],{encoding:"utf8",timeout:30000,maxBuffer:32<<20,stdio:["ignore","pipe","ignore"]});
   const match=dom.match(/<pre id="results">([^<]*)<\/pre>/);
   expect(match).not.toBeNull();
   const results=JSON.parse(match![1].replaceAll("&amp;","&")) as Array<{name:string;closed:{over:number;footer:boolean;word:boolean;status:boolean};expanded:{over:number;footer:boolean;word:boolean;status:boolean;detail:boolean}}>;
   expect(results.length).toBe(frames.length);
   const failures=results.filter(x=>x.closed.over>1||!x.closed.footer||!x.closed.word||!x.closed.status||x.expanded.over>1||!x.expanded.footer||!x.expanded.word||!x.expanded.status||!x.expanded.detail);
   expect(failures).toEqual([]);
  } finally {rmSync(dir,{recursive:true,force:true})}
 },45000);
});
