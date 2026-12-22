import { useUiText } from "@desktop/lib/i18n"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { Link } from "react-router-dom"
import { useTenants } from "~/contexts/TenantContext"
import type { BackupSettings } from "../../shared/ipc"
import { needsRecoveryKeyExport } from "../lib/recovery-key"
import { settingsHref } from "../lib/settings-section"

export function RecoveryKeyNotice({ settings }: { settings: BackupSettings | null }) {
  const ui = useUiText()
  const tenants = useTenants()
  if (!needsRecoveryKeyExport(settings, tenants.map((tenant) => tenant.resources?.storageAccountName))) return null
  return <NoticeCard tone="warning" summary={ui("recoveryKeyNotice.saveYourBackupRecoveryKey")}
    details={ui("recoveryKeyNotice.startingOverDeletesTheEncryption")}
    action={<Link to={settingsHref("storage", "recovery-key")} className={noticeActionClass} onClick={() => document.getElementById("save-recovery-key")?.focus()}>{ui("recoveryKeyNotice.goToSaveRecoveryKey")}</Link>} />
}
