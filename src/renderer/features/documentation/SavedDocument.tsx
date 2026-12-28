import { useState } from "react"
import { CheckCircle2, ExternalLink, Loader2, Send } from "lucide-react"
import { Button } from "~/components/ui/button"
import type { DocumentFormat, SavedFileAction, SavedFileResult } from "../../../shared/documentation"
import { bridge } from "../../lib/bridge"
import { useUiText } from "../../lib/i18n"

export function SavedDocument({ handle, job, format }: { handle: string; job: string; format: DocumentFormat }) {
  const ui = useUiText()
  const [pending, setPending] = useState<SavedFileAction>()
  const [notice, setNotice] = useState<Exclude<SavedFileResult, "ok" | "failed"> | SavedFileAction>()
  async function run(action: SavedFileAction) {
    if (pending) return
    setPending(action)
    setNotice(undefined)
    try {
      const result = await bridge.documentation.savedFile(handle, job, action)
      if (result !== "ok") setNotice(result === "failed" ? action : result)
    } catch { setNotice(action) }
    finally { setPending(undefined) }
  }
  if (notice === "unavailable") return <p role="alert" className="text-sm text-red-700">{ui("documentation.fileUnavailable")}</p>
  return <div className="rounded-2xl bg-secondary/60 p-2">
    <p role="status" className="flex items-center gap-2 px-2 py-2 font-medium">
      <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      {ui("documentation.liveSaved")}
      <span className="ml-auto text-xs text-muted-foreground">{format.toUpperCase()}</span>
    </p>
    <div className="mt-1 flex flex-wrap gap-1 border-t pt-1">
      {(["open", "send"] as const).map(action => {
        const Icon = pending === action ? Loader2 : action === "open" ? ExternalLink : Send
        return <Button key={action} variant="ghost" disabled={!!pending} onClick={() => void run(action)}
          className="h-auto min-h-9 min-w-0 flex-[1_1_11rem] justify-start rounded-xl px-2 text-left whitespace-normal hover:bg-card has-[>svg]:px-2">
          <Icon aria-hidden className={pending === action ? "motion-safe:animate-spin" : undefined} />
          {ui(action === "open" ? "documentation.openDocument" : "documentation.sendDocument")}
        </Button>
      })}
    </div>
    {bridge.windowChrome.kind === "windows" && !notice && <p className="px-2 pt-1 pb-2 text-xs leading-relaxed text-muted-foreground">{ui("documentation.outlookDraft")}</p>}
    {(notice === "revealed" || notice === "draftUnconfirmed") && <p role="status" className="p-2 text-xs">
      {ui(notice === "revealed" ? "documentation.shareFallback" : "documentation.outlookUnconfirmed")}
    </p>}
    {(notice === "open" || notice === "send") && <p role="alert" className="p-2 text-xs text-red-700">
      {ui(notice === "open" ? "documentation.openFailed" : "documentation.shareFailed")}
    </p>}
  </div>
}
