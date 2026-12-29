import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { AlertTriangle, Download, Loader2 } from "lucide-react"
import { settingsHref } from "../lib/settings-section"
import { useUpdateStatus } from "../lib/update-status"
import { toast } from "../lib/toast"
import { cn } from "~/lib/utils"

/** A restart requested during download applies only to the selected build. */
export function UpdateSidebarLabel() {
  const ui = useUiText()
  const { status, install } = useUpdateStatus()
  const [requested, setRequested] = useState<string>()
  const started = useRef(false)

  useEffect(() => {
    if (!requested) return
    if (status.state === "error") {
      toast(ui("updateSidebarLabel.updateFailedMessage", { message: uiKnown(status.message) }), "error")
    } else if ("version" in status && status.version === requested) {
      if (status.state === "ready" && !started.current) {
        started.current = true
        void install(requested).catch((error: unknown) => {
          started.current = false
          setRequested(undefined)
          toast(error instanceof Error ? error.message : ui("updateSidebarLabel.couldNotInstallTheUpdate"), "error")
        })
      }
      return
    }
    started.current = false
    setRequested(undefined)
  }, [status, requested, install, ui])

  const busy = Boolean(requested) || status.state === "installing"
  const warning = status.state !== "installing" && (status.previousInstall || status.state === "error" && status.phase === "install") && (
    <Link to={settingsHref("updates")} className="flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900 underline">
      <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
      {ui("updateSidebarLabel.reviewUpdate")}
    </Link>
  )
  if (status.state !== "downloading" && status.state !== "ready" && status.state !== "installing") return warning || null
  const downloading = status.state === "downloading"
  const label = !busy ? downloading ? ui("updateSidebarLabel.restartAfterDownload") : ui("settings.restartAndUpdate")
    : downloading ? ui("updateSidebarLabel.downloadingPercent", { percent: status.percent }) : ui("updateSidebarLabel.installingUpdate")
  const ariaLabel = !busy ? `${label} · ${ui("common.tenuvaultVersion", { version: status.version })}`
    : downloading
      ? ui("updateSidebarLabel.downloadingPercentPercentTenuvaultVersion", { percent: status.percent, version: status.version })
      : ui("updateSidebarLabel.installingUpdateTenuvaultVersion", { version: status.version })
  return <>
    {warning}
    <button
      type="button"
      aria-disabled={busy || undefined}
      onClick={() => { if (!busy) setRequested(status.version) }}
      title={ui("common.tenuvaultVersion", { version: status.version })}
      aria-label={ariaLabel}
      className={cn(
        "flex min-h-10 w-full items-center gap-2 rounded-full bg-green-700 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-green-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
        busy && "cursor-default hover:bg-green-700",
      )}
    >
      {busy ? (
        <Loader2 className="h-[18px] w-[18px] flex-shrink-0 motion-safe:animate-spin" aria-hidden="true" />
      ) : (
        <Download className="h-[18px] w-[18px] flex-shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 text-left">{label}</span>
      {!busy && status.version.length <= 6 && <span className="ml-auto shrink-0 text-right text-[11px] text-white" aria-hidden="true">{status.version}</span>}
    </button>
  </>
}
