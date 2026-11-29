import { useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Button } from "./ui/button";
import type { SourceMaintenanceInput, SourceMaintenanceResult } from "../source-maintenance";
type CopyKey = "title" | "current" | "proposed" | "configure" | "refresh" | "upgrade" | "patch" | "hint" | "credential" | "credentialHint" | "target" | "versionHint" | "refreshHint" | "prepare" | "apply" | "cancel" | "close" | "changes" | "spec" | "warning" | "working" | "succeeded" | "currentStatus" | "busy" | "changed" | "failed" | "unknown" | "unavailable" | "auth_required" | "cancelled" | "invalid" | "keys";
type SourceReview = {
  current: Record<string, unknown>; proposed?: Record<string, unknown>;
  fields: string[]; credentialKeys: string[]; canRefresh: boolean;
  packageName?: string; packageVersion?: string; targetVersion?: string;
  sourceUrl?: string; proposedSourceUrl?: string;
  beforeSpec?: string; afterSpec?: string; beforeOperations?: number; afterOperations?: number;
};
type SourceRequest = Omit<SourceMaintenanceInput, "bootId">;
type SourceStatus = SourceMaintenanceResult["status"] | "invalid";

function parseReview(value?: string): SourceReview | undefined {
  try {
    const v = JSON.parse(value ?? "") as SourceReview;
    if (!v || !v.current || typeof v.current !== "object" || Array.isArray(v.current) ||
      !Array.isArray(v.fields) || v.fields.some(x => typeof x !== "string") ||
      !Array.isArray(v.credentialKeys) || v.credentialKeys.some(x => typeof x !== "string") ||
      typeof v.canRefresh !== "boolean") return;
    return v;
  } catch { return; }
}

export function SourceMaintenanceEditor({ resource, disabled, run, copy, target, changed }: {
  resource: { id: string; revision: string; name: string; kind: "mcp" | "openapi" };
  disabled: boolean;
  run: (req: SourceRequest) => Promise<SourceMaintenanceResult>;
  copy: Record<CopyKey, string>;
  target?: string;
  changed?: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const [bound, setBound] = useState<SourceRequest>();
  const [review, setReview] = useState<SourceReview>();
  const [proposal, setProposal] = useState<SourceReview>();
  const [ticket, setTicket] = useState<string>();
  const [mode, setMode] = useState<"configure" | "refresh" | "upgrade">("configure");
  const [patch, setPatch] = useState("{}");
  const [credentials, setCredentials] = useState<Record<string,string>>({});
  const [version, setVersion] = useState("");
  const [status, setStatus] = useState<SourceStatus>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const valid = bound?.resourceId === resource.id && bound.revision === resource.revision && bound.kind === resource.kind;
  const terminal = status === "succeeded" || status === "unknown" || status === "changed";
  async function request(req: SourceRequest): Promise<SourceMaintenanceResult> {
    if (lock.current) return {status:"busy"};
    lock.current=true;setBusy(true);
    try { return await run(req); }
    catch { return {status:req.action==="apply"?"unknown":"unavailable"}; }
    finally { lock.current=false;setBusy(false); }
  }
  async function open() {
    const req: SourceRequest = {resourceId:resource.id, revision:resource.revision, kind:resource.kind, action:"inspect"};
    setBound(req);setOpened(true);setReview(undefined);setProposal(undefined);setTicket(undefined);setMode("configure");setPatch("{}");setCredentials({});setVersion("");setStatus(undefined);
    const result=await request(req);
    const current=parseReview(result.review);
    if(result.status==="available"&&current)setReview(current);
    else setStatus(result.status==="available"?"unavailable":result.status);
  }
  async function close() {
    if(lock.current)return;
    if(ticket&&bound&&valid) await request({...bound,action:"cancel",ticket});
    setOpened(false);setBound(undefined);setTicket(undefined);setProposal(undefined);setPatch("{}");setCredentials({});setVersion("");setStatus(undefined);
  }
  async function prepare() {
    if(!bound||!valid||!review||lock.current||disabled)return;
    let req:SourceRequest={...bound,action:"prepare",mode};
    if(mode==="configure"){
      try {
        const config:unknown=JSON.parse(patch);
        if(!config||typeof config!=="object"||Array.isArray(config))throw new Error("invalid config");
        req={...req,patch:JSON.stringify({config,credentials:Object.entries(credentials).filter(([,value])=>value!=="").map(([key,value])=>({key,operation:"replace",value}))})};
        if(new TextEncoder().encode(req.patch??"").length>4096)throw new Error("large patch");
      } catch {setStatus("invalid");return;}
    }
    if(mode==="refresh"){
      const replacement=Object.entries(credentials).filter(([,value])=>value!=="").map(([key,value])=>({key,operation:"replace",value}));
      if(replacement.length)req={...req,patch:JSON.stringify({credentials:replacement})};
    }
    if(mode==="upgrade"){if(!version.trim()){setStatus("invalid");return;}req={...req,version:version.trim()};}
    const result=await request(req);
    const next=parseReview(result.review);
    setStatus(result.status);
    if(result.status==="prepared"&&next&&result.ticket&&/^[0-9a-f]{64}$/.test(result.ticket)){
      setTicket(result.ticket);setProposal(next);setPatch("{}");setCredentials({});
    } else if(result.status==="prepared")setStatus("unavailable");
    else if(result.status==="auth_required"&&next){setReview({...review,credentialKeys:[...new Set([...review.credentialKeys,...next.credentialKeys])]});}
  }
  async function apply(){
    if(!bound||!ticket||!valid||disabled||lock.current)return;
    const result=await request({...bound,action:"apply",ticket});
    // Never replay a submitted confirmation, including a lost response.
    setTicket(undefined);setProposal(undefined);setStatus(result.status);
    changed?.();
  }
  const showStatus=status&&status!=="available"&&status!=="prepared"?copy[status==="current"?"currentStatus":status]:undefined;
  const form=<div className="space-y-3 text-sm">
    <p className="break-all font-medium">{[target,resource.name].filter(Boolean).join(" · ")}</p>
    {review&&<>
      <p className="text-muted-foreground">{copy.current}</p>
      {review.sourceUrl&&<p className="break-all text-xs">{review.sourceUrl}</p>}
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-md border p-2 text-xs">{JSON.stringify(review.current,null,2)}</pre>
      {!ticket&&!terminal&&<>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant={mode==="configure"?"default":"secondary"} disabled={busy} onClick={()=>{setMode("configure");setCredentials({});setStatus(undefined);}}>{copy.configure}</Button>
          {review.canRefresh&&<Button type="button" size="sm" variant={mode==="refresh"?"default":"secondary"} disabled={busy} onClick={()=>{setMode("refresh");setCredentials({});setStatus(undefined);}}>{copy.refresh}</Button>}
          {review.packageName&&review.packageVersion&&<Button type="button" size="sm" variant={mode==="upgrade"?"default":"secondary"} disabled={busy} onClick={()=>{setMode("upgrade");setCredentials({});setStatus(undefined);}}>{copy.upgrade}</Button>}
        </div>
        {mode==="configure"&&<>
          <p className="text-xs text-muted-foreground">{copy.hint}</p>
          <label className="block space-y-1"><span>{copy.patch}</span><textarea autoComplete="off" spellCheck={false} rows={5} disabled={busy} value={patch} onChange={e=>setPatch(e.target.value)} className="w-full rounded-md border bg-transparent p-2 font-mono text-xs" /></label>
        </>}
        {(mode==="configure"||mode==="refresh")&&review.credentialKeys.length>0&&<>
            <p className="text-xs text-muted-foreground">{copy.credentialHint}</p>
            <div className="max-h-40 space-y-2 overflow-auto">
              {review.credentialKeys.map(key=><label className="block space-y-1" key={key}><span className="break-all text-xs">{key}</span><input type="password" autoComplete="new-password" aria-label={key} disabled={busy} value={credentials[key]??""} onChange={e=>setCredentials(prev=>({...prev,[key]:e.target.value}))} className="w-full rounded-md border bg-transparent p-2 text-sm" /></label>)}
            </div>
          </>}
        {mode==="refresh"&&<p className="text-muted-foreground">{copy.refreshHint}</p>}
        {mode==="upgrade"&&<><p className="break-all font-mono text-xs">{review.packageName}@{review.packageVersion}</p><label className="block space-y-1"><span>{copy.target}</span><input autoComplete="off" spellCheck={false} className="w-full rounded-md border bg-transparent p-2 text-sm" value={version} onChange={e=>setVersion(e.target.value)} disabled={busy} placeholder="2.0.0"/></label><p className="text-xs text-muted-foreground">{copy.versionHint}</p></>}
      </>}
      {ticket&&proposal&&<>
        <p className="text-xs text-muted-foreground">{copy.changes}: {proposal.fields.join(", ")}</p>
        {proposal.targetVersion&&mode==="upgrade"&&<p className="font-mono text-xs">{proposal.packageVersion} → {proposal.targetVersion}</p>}
        {proposal.afterSpec&&<p className="break-all text-xs">{copy.spec}: {proposal.beforeSpec?.slice(0,12)} / {proposal.beforeOperations??0} → {proposal.afterSpec.slice(0,12)} / {proposal.afterOperations??0}</p>}
        <p>{copy.proposed}</p>{proposal.proposedSourceUrl&&<p className="break-all text-xs">{proposal.proposedSourceUrl}</p>}<pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-md border p-2 text-xs">{JSON.stringify(proposal.proposed,null,2)}</pre>
        <p className="text-xs text-muted-foreground">{copy.warning}</p>
        {mode==="upgrade"&&<p className="text-xs text-muted-foreground">{copy.versionHint}</p>}
      </>}
    </>}
    {busy&&<p role="status" className="text-muted-foreground">{copy.working}</p>}
    {showStatus&&<p role="status" className="text-muted-foreground">{showStatus}</p>}
    {!valid&&bound&&!terminal&&!busy&&<p role="status">{copy.changed}</p>}
  </div>;
  const buttons=<div className="flex justify-end gap-2">
    <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={()=>void close()}>{terminal||!review?copy.close:copy.cancel}</Button>
    {review&&!terminal&&(ticket?<Button type="button" size="sm" disabled={busy||disabled||!valid} onClick={()=>void apply()}>{copy.apply}</Button>:<Button type="button" size="sm" disabled={busy||disabled||!valid} onClick={()=>void prepare()}>{copy.prepare}</Button>)}
  </div>;
  return <><Button type="button" size="sm" variant="secondary" disabled={disabled||busy} onClick={()=>void open()}>{copy.configure}</Button>{opened&&<AlertDialog.Root open onOpenChange={value=>{if(!value&&!busy)void close()}}><AlertDialog.Portal><AlertDialog.Backdrop className="agent-material-confirm-backdrop"/><AlertDialog.Popup className="agent-material-confirm" style={{width:"min(560px, calc(100vw - 48px))"}}><AlertDialog.Title className="agent-material-confirm-title">{copy.title}</AlertDialog.Title><AlertDialog.Description className="text-xs text-muted-foreground">{copy.warning}</AlertDialog.Description><div className="mt-3">{form}</div><div className="mt-4">{buttons}</div></AlertDialog.Popup></AlertDialog.Portal></AlertDialog.Root>}</>;
}
