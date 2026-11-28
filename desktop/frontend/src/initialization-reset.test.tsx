import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BootstrapView } from "./components/BootstrapView";
import { AgentLifecycleView } from "./components/AgentLifecycleView";
import { parseLifecycleSnapshot } from "./agent-lifecycle";
import { messages } from "./i18n";
import type { AgentLifecycle } from "./use-agent-lifecycle";

const noop=()=>undefined;
const target={id:"local",kind:"local" as const,name:"Local",description:"Fixture"};
const base={revision:2,targetId:"local",operationId:"0123456789abcdef0123456789abcdef",stage:"repair",reason:"program_missing",version:"",requiredVersion:"",busy:false,summary:null,canResetData:true};
describe("isolated initialization recovery",()=>{
  it("only offers Desktop reset for a real, eligible data failure",()=>{
    for(const locale of ["zh-CN","en-US"] as const){
      const t=messages(locale);
      const props={t,onRetry:noop,onExit:noop,onEndPreview:noop,onResetData:noop,resetTarget:"Nexum Desktop Dev",resetIdentity:"development:2"};
      expect(renderToStaticMarkup(<BootstrapView {...props} preview={false} state={{phase:"initializationFailed"}}/>)).toContain(t.desktopResetData);
      expect(renderToStaticMarkup(<BootstrapView {...props} preview state={{phase:"initializationFailed"}}/>)).not.toContain(t.desktopResetData);
      expect(renderToStaticMarkup(<BootstrapView {...props} preview={false} state={{phase:"incompatible"}}/>)).not.toContain(t.desktopResetData);
    }
  });
  it("does not offer repeated reset after an unknown result, or expose a preview mutation",()=>{
    for(const locale of ["zh-CN","en-US"] as const){
      const t=messages(locale);
      const view=(raw:unknown,preview=false)=>{
        const snapshot=parseLifecycleSnapshot(raw,"local");
        const lifecycle:AgentLifecycle={snapshot,busy:snapshot.busy,unavailable:false,recheck:noop,start:noop,authorize:noop,repair:noop,cancel:noop,reopen:noop,maintenance:noop,factoryReset:noop};
        return renderToStaticMarkup(<AgentLifecycleView t={t} current={target} profile="development" lifecycle={lifecycle} previewControls={preview?<span>Preview only</span>:undefined}/>);
      };
      expect(view(base)).toContain(t.agentResetInitialize);
      expect(view(base,true)).not.toContain(t.agentResetInitialize);
      expect(view({...base,busy:true})).not.toContain(t.agentResetInitialize);
      expect(view({...base,stage:"unknown",reason:"reset_outcome_unconfirmed"})).not.toContain(t.agentResetInitialize);
      expect(view({...base,stage:"unknown",reason:"reset_outcome_unconfirmed"})).toContain(t.agentResetOutcomeUnknown);
      expect(view({...base,stage:"reset_backup",busy:true})).toContain(t.agentResetBackupDetail);
      const completed=view({...base,stage:"initialize",reason:"reset_complete",canResetData:false,resetBackup:"/fixture/backup/profile"});
      expect(completed).toContain(t.agentResetComplete);expect(completed).toContain(t.resetBackupSaved);expect(completed).toContain(t.installOpenBrowser);
    }
  });
});
