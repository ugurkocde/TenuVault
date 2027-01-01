import { useEffect, useState } from "react"
import { SearchInput } from "@desktop/components/FilterControls"
import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { backupDate } from "~/lib/backup-job-display"

interface SavedItem { path: string; displayName: string }
interface Contents { content: { groups: { folder: string; policies: SavedItem[] }[] } }

function useContents<T>(body: string) {
  const ui = useUiText()
  const [attempt, setAttempt] = useState(0)
  const [data, setData] = useState<T>()
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void fetch("/api/list-backup-contents", { method: "POST", headers: { "Content-Type": "application/json" }, body, signal })
      .then(async response => {
        const result = await response.json()
        if (!response.ok) throw new Error(result.error)
        if (!signal.aborted) setData(result)
      }).catch(reason => {
        if (!signal.aborted) setError(reason.message || uiKnown("The backup file could not be read."))
      })
    return () => controller.abort()
  }, [body, attempt])
  const status = error ? <p role="alert">{uiKnown(error)}{" "}
    <button className="text-blue-700 underline" onClick={() => { setError(""); setAttempt(n => n + 1) }}>{ui("common.tryAgain")}</button>
  </p> : <p role="status">{ui("common.loading")}</p>
  return { data, status }
}

function Snapshot({ body }: { body: string }) {
  const { data, status } = useContents<{ snapshot: unknown }>(body)
  return data ? <pre tabIndex={0} className="mt-2 max-h-64 max-w-xl overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(data.snapshot, null, 2)}</pre> : status
}

export function SavedItemsDialog({ credentials, backupId, timestamp, type, onClose }: {
  credentials: Record<string, unknown>; backupId: string; timestamp: string
  type: { folder: string; label: string }; onClose: () => void
}) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<string | null>(null)
  const request = { ...credentials, subscriptionId: "local", resourceGroupName: "local", backupId }
  const { data, status } = useContents<Contents>(JSON.stringify(request))
  const label = uiKnown(type.label)
  const items = data?.content.groups.find(group => group.folder === type.folder)?.policies ?? []
  const matches = items.filter(item => item.displayName.toLowerCase().includes(query.trim().toLowerCase()))
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="flex h-[85vh] max-h-[46rem] max-w-3xl flex-col">
      <DialogHeader>
        <DialogTitle>{label.charAt(0).toUpperCase() + label.slice(1)}</DialogTitle>
        <DialogDescription>{ui("largeInventory.backupFromDate", { date: backupDate(timestamp) })}<span className="block">{ui("backup.savedSettingsHint")}</span></DialogDescription>
      </DialogHeader>
      <SearchInput value={query} onChange={setQuery} label={ui("common.search")} placeholder={ui("common.search")} />
      <div className="min-h-0 overflow-y-auto text-sm">
        {!data ? status : !matches.length ? <p role="status">{ui("frameworks.noItemsMatchTheSearch")}</p> : matches.map(({ path, displayName }) =>
          <div key={path} className="border-b p-2">
            <button type="button" className="w-full break-all text-left text-blue-700 underline" aria-expanded={expanded === path}
              onClick={() => setExpanded(expanded === path ? null : path)}>{displayName}</button>
            {expanded === path && <Snapshot body={JSON.stringify({ ...request, itemPath: path })} />}
          </div>)}
      </div>
    </DialogContent>
  </Dialog>
}
