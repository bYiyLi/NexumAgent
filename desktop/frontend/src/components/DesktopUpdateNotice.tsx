import { ArrowUpCircle } from "lucide-react";
import type { Messages } from "../i18n";

export function DesktopUpdateNotice({t,version,disabled,onUpdate}:{t:Messages;version:string;disabled:boolean;onUpdate:()=>void}) {
  return <aside className="desktop-update-notice" role="status" aria-label={t.desktopUpdateAvailable}>
    <ArrowUpCircle aria-hidden="true" size={19}/>
    <div className="desktop-update-copy"><strong>{t.desktopUpdateAvailable}</strong><span>{version}</span></div>
    <button type="button" disabled={disabled} onClick={onUpdate}>{t.desktopRestartUpdate}</button>
  </aside>;
}
