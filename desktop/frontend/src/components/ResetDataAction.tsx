import { useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { Messages } from "../i18n";
import { Button } from "./ui/button";

// Confirmation is shared by the two independent recovery scopes. It never
// runs from preview data or a generic settings reset.
export function ResetDataAction({t,scope,target,identity,onConfirm,disabled=false}:{t:Messages;scope:"desktop"|"agent";target:string;identity:string;onConfirm:()=>void;disabled?:boolean}) {
  const [openedFor,setOpenedFor]=useState<string|null>(null);
  const cancel=useRef<HTMLButtonElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const title=scope==="desktop"?t.desktopResetData:t.agentResetInitialize;
  return <>
    <Button ref={trigger} type="button" variant="link" size="sm" className="reset-data-action" disabled={disabled}
      onClick={()=>setOpenedFor(identity)}>{title}</Button>
    <AlertDialog.Root open={openedFor===identity&&!disabled} onOpenChange={open=>{if(!open)setOpenedFor(null);}}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="agent-material-confirm-backdrop"/>
        <AlertDialog.Popup className="agent-material-confirm" initialFocus={cancel} finalFocus={trigger}>
          <AlertDialog.Title className="agent-material-confirm-title">{title}</AlertDialog.Title>
          <p className="agent-material-confirm-location">{target}</p>
          <AlertDialog.Description className="agent-material-confirm-description">{scope==="desktop"?t.desktopResetDataDetail:t.agentResetInitializeDetail}</AlertDialog.Description>
          <div className="agent-material-confirm-actions">
            <AlertDialog.Close render={<Button ref={cancel} type="button" variant="secondary" size="sm"/>}>{t.remoteCancel}</AlertDialog.Close>
            <Button type="button" size="sm" className="agent-material-confirm-delete" disabled={disabled} onClick={()=>{if(openedFor!==identity||disabled)return;setOpenedFor(null);onConfirm();}}>{title}</Button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  </>;
}
