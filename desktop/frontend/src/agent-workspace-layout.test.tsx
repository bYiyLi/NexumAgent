import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AgentWorkspaceView } from "./components/AgentWorkspaceView";
import { messages } from "./i18n";

const chrome = process.env.NEXUM_TEST_LAYOUT_CHROME;
const noop = () => undefined;
const viewports = [[440, 740], [400, 680], [440, 678], [400, 560], [320, 504], [280, 400]] as const;

describe.runIf(Boolean(chrome))("real Chromium workspace layout (CSS viewport, not native WebView DPI)", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    it("preserves logical proportions at device scale " + scale, () => {
      const dir = mkdtempSync(join(tmpdir(), "nexum-workspace-layout-"));
      try {
        const assets = resolve("dist/assets");
        const css = readdirSync(assets).filter(name => name.endsWith(".css"))
          .map(name => readFileSync(join(assets, name), "utf8")).join("\n");
        expect(css).toContain(".agent-workspace-page");
        const frames: string[] = [];
        for (const [width, height] of viewports)
          for (const isMac of [true, false])
            for (const language of ["zh-CN", "en-US"] as const)
              for (const dark of [true, false])
                for (const degraded of [true, false]) {
              const normal = height === 680 || height === 740;
              if (!normal && (dark !== (language === "zh-CN") || degraded !== !isMac)) continue;
              const name = [width, height, isMac ? "mac" : "win", language, dark ? "dark" : "light", degraded ? "degraded" : "healthy"].join("-");
              const markup = renderToStaticMarkup(<AgentWorkspaceView
                t={messages(language)} current={{id:"local",kind:"local",name:"Local",description:"Local"}}
                isMac={isMac} profile="development" onEndPreview={noop} onOpenMarketplace={noop}
                liveSummary={{name:language === "zh-CN" ? "总管Agent" : "Test Agent",platform:isMac?"macOS":"Windows",arch:isMac?"ARM64":"x64",
                  version:"1.1.4-next.2026112807",runtime:degraded?"degraded":"healthy",management:"connected",cloud:"online"}}
                onMaintenanceAction={noop} onFactoryReset={degraded ? noop : undefined} resetIdentity="fixture"
              />);
              const js = "const main=document.querySelector('main'),grid=document.querySelector('.agent-workspace-grid'),footer=document.querySelector('footer'),mark=document.querySelector('.agent-workspace-mark');"
                + "const rows=[...grid.querySelectorAll('button')].map(x=>x.getBoundingClientRect());const frame=main.getBoundingClientRect();"
                + "const over=main.scrollHeight-main.clientHeight,horizontal=main.scrollWidth-main.clientWidth;"
                + "main.scrollTop=main.scrollHeight;const reachable=footer.getBoundingClientRect().bottom<=frame.bottom+1;"
                + "parent.postMessage({name:"+JSON.stringify(name)+",normal:"+normal+",dpr:devicePixelRatio,viewport:innerWidth,over,horizontal,reachable,cols:getComputedStyle(grid).gridTemplateColumns.split(' ').length,tileCount:rows.length,tileDelta:Math.max(...rows.map(x=>x.height))-Math.min(...rows.map(x=>x.height)),logo:mark.getBoundingClientRect().width,font:parseFloat(getComputedStyle(document.body).fontSize),scrollbar:getComputedStyle(main).scrollbarWidth,overflowY:getComputedStyle(main).overflowY,scrolled:main.scrollTop},'*')";
              const src = '<!doctype html><html lang="'+language+'" class="'+(dark?"dark":"")+'"><head><meta charset="utf-8"><style>'+css.replaceAll("</style","<\\/style")+'</style></head><body><div id="root"><div class="desktop-shell '+(isMac?"shell-mac":"shell-windows")+'"><header class="desktop-titlebar"></header><main class="desktop-content">'+markup+'</main></div></div><script>'+js+'</script></body></html>';
              const escaped = src.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;").replaceAll(">","&gt;");
              frames.push('<iframe style="width:'+width+'px;height:'+height+'px;border:0" srcdoc="'+escaped+'"></iframe>');
            }
        const file = join(dir, "layout.html");
        writeFileSync(file, '<!doctype html><meta charset="utf-8"><body><pre id="results"></pre><script>const results=[];window.addEventListener("message",e=>{results.push(e.data);document.querySelector("#results").textContent=JSON.stringify(results)})</script>'+frames.join(""));
        const dom = execFileSync(chrome!, ["--headless","--disable-gpu","--no-first-run","--no-default-browser-check","--force-device-scale-factor="+scale,"--user-data-dir="+join(dir,"chrome"),"--virtual-time-budget=4000","--dump-dom",pathToFileURL(file).href], {encoding:"utf8",timeout:30000,maxBuffer:32<<20,stdio:["ignore","pipe","ignore"]});
        const match=dom.match(/<pre id="results">([^<]*)<\/pre>/);
        expect(match).not.toBeNull();
        const results=JSON.parse(match![1].replaceAll("&amp;","&")) as Array<{name:string;normal:boolean;dpr:number;viewport:number;over:number;horizontal:number;reachable:boolean;cols:number;tileCount:number;tileDelta:number;logo:number;font:number;scrollbar:string;overflowY:string;scrolled:number}>;
        expect(results.length).toBe(frames.length);
        expect(results.filter(x=>Math.abs(x.dpr-scale)>.02||x.viewport!==Number(x.name.split("-")[0])||x.horizontal>1||!x.reachable||x.cols!==2||x.tileCount!==4||x.tileDelta>1||x.font!==13||x.scrollbar!=="none"||x.overflowY!=="auto"||(x.over>1&&x.scrolled<=0)||(x.normal&&(x.over>1||x.logo!==72)))).toEqual([]);
      } finally { rmSync(dir,{recursive:true,force:true}); }
    },45000);
  }
});
