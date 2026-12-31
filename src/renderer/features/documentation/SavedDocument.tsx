import { useLayoutEffect, useRef, useState } from "react"
import { CheckCircle2, ExternalLink, FolderOpen, Loader2, Send } from "lucide-react"
import { Button } from "~/components/ui/button"
import type { DocumentFormat, SavedFileAction, SavedFileResult } from "../../../shared/documentation"
import { bridge } from "../../lib/bridge"
import { useUiText } from "../../lib/i18n"

export function SavedDocument({ handle, job, format }: { handle: string; job: string; format: DocumentFormat }) {
  const ui = useUiText()
  const [pending, setPending] = useState<SavedFileAction>()
  const [handedOff, setHandedOff] = useState(false)
  const checking = useRef(false)
  const [notice, setNotice] = useState<Exclude<SavedFileResult, "failed" | "cancelled"> | SavedFileAction>()
  useLayoutEffect(() => {
    const unsubscribe = bridge.documentation.onProgress(event => {
      if (event.job === job && "phase" in event && event.phase === "handoff") {
        checking.current = false
        setHandedOff(true)
      }
    })
    return () => {
      unsubscribe()
      if (checking.current) void bridge.documentation.cancel(job).catch(() => undefined)
    }
  }, [job])
  async function run(action: SavedFileAction) {
    if (pending) return
    checking.current = true
    setHandedOff(false)
    setPending(action)
    setNotice(undefined)
    try {
      const result = await bridge.documentation.savedFile(handle, job, action)
      if (result === "ok") {
        if (action === "open") setNotice("ok")
      } else if (result !== "cancelled") setNotice(result === "failed" ? action : result)
    } catch { setNotice(action) }
    finally { checking.current = false; setPending(undefined) }
  }
  if (notice === "unavailable") return <p role="alert" className="text-sm text-red-700">{ui("documentation.fileUnavailable")}</p>
  return <div className="rounded-2xl bg-secondary/60 p-2">
    <p role="status" className="flex items-center gap-2 px-2 py-2 font-medium">
      <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      {ui("documentation.liveSaved")}
      <span className="ml-auto text-xs text-muted-foreground">{format.toUpperCase()}</span>
    </p>
    <div className="mt-1 flex flex-wrap gap-1 border-t pt-1">
      {(["open", "reveal", "send"] as const).map(action => {
        const Icon = pending === action ? Loader2 : action === "open" ? ExternalLink : action === "reveal" ? FolderOpen : Send
        return <Button key={action} variant="ghost" disabled={!!pending} onClick={() => void run(action)}
          className="h-auto min-h-9 min-w-0 flex-[1_1_11rem] justify-start rounded-xl px-2 text-left whitespace-normal hover:bg-card has-[>svg]:px-2">
          <Icon aria-hidden className={pending === action ? "motion-safe:animate-spin" : undefined} />
          {ui(action === "open" ? "documentation.openDocument" : action === "reveal" ? "documentation.showFile" : "documentation.sendDocument")}
        </Button>
      })}
    </div>
    {pending && <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1 text-xs">
      <p role="status">{ui(!handedOff ? "documentation.verifying" : pending === "open" ? "documentation.opening" :
        pending === "reveal" ? "appBackup.openingFolder" : "documentation.sharing")}</p>
      {!handedOff && <Button variant="outline" size="sm" onClick={() => void bridge.documentation.cancel(job).catch(() => undefined)}>
        {ui("common.cancel")}
      </Button>}
    </div>}
    {(notice === "ok" || notice === "openUnconfirmed") && <p role="status" className="p-2 text-xs">
      {ui(notice === "ok" ? "documentation.openRequested" : "documentation.openUnconfirmed")}
    </p>}
    {bridge.windowChrome.kind === "windows" && notice !== "draftUnconfirmed" && <p className="px-2 pt-1 pb-2 text-xs leading-relaxed text-muted-foreground">{ui("documentation.outlookDraft")}</p>}
    {(notice === "revealed" || notice === "draftUnconfirmed") && <p role="status" className="p-2 text-xs">
      {ui(notice === "revealed" ? "documentation.shareFallback" : "documentation.outlookUnconfirmed")}
    </p>}
    {(notice === "open" || notice === "send" || notice === "reveal") && <p role="alert" className="p-2 text-xs text-red-700">
      {ui(notice === "open" ? "documentation.openFailed" : notice === "reveal" ? "documentation.revealFailed" : "documentation.shareFailed")}
    </p>}
  </div>
}
