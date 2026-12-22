import { uiKnown, uiLocale, useUiText } from "@desktop/lib/i18n"
import { matchesBackupService, type BackupServiceFilter } from "@desktop/lib/backup-service"
import { useEffect, useState } from "react"
import { Button } from "~/components/ui/button"
import { typeForFolder } from "../../../shared/intune/registry"

interface Page { changes: Array<{ id: string; change: string }>; examined: number; unchanged: number; next: [number, number] | null }
/** Inventory browsing reads one bounded window and replaces it on navigation. */
export function LargeComparison({ credentials, backupId, baseline, baselineByFolder, folders }: { credentials: Record<string, unknown>; backupId: string; baseline: string; baselineByFolder?: Record<string, string>; folders: string[] }) {
  const ui = useUiText()
  const [folder, setFolder] = useState(folders[0] ?? "")
  const [cursor, setCursor] = useState<[number, number]>([0, 0])
  const [page, setPage] = useState<Page | null>(null)
  const [error, setError] = useState("")
  const selectedBaseline = baselineByFolder?.[folder] ?? baseline
  const connection = JSON.stringify(credentials)
  const tenant = credentials.tenantId
  const storage = credentials.storageAccountName
  useEffect(() => { setFolder(folders[0] ?? ""); setCursor([0, 0]); setPage(null) }, [tenant, storage, backupId, baseline, folders.join(",")])
  useEffect(() => {
    if (!folder) return
    const controller = new AbortController()
    setPage(null); setError("")
    void fetch("/api/large-backup-page", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...credentials, backupId, baseline: selectedBaseline, folder, cursor }), signal: controller.signal }).then(async response => {
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? ui("largeInventory.inventoryCouldNotBeCompared"))
      if (!controller.signal.aborted) setPage(result)
    }).catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [connection, tenant, storage, backupId, selectedBaseline, folder, cursor[0], cursor[1]])
  if (!folders.length) return null
  return <div className="space-y-3 rounded-2xl bg-blue-50 p-5 text-sm text-blue-900">
    <p className="font-medium">{ui("largeInventory.largeInventoryComparison")}</p>
    <p>{ui("largeInventory.inventoryIsComparedInPages")}</p>
    <label>{ui("largeInventory.inventory")} <select className="rounded border bg-white p-2 text-gray-900" value={folder} onChange={event => { setFolder(event.target.value); setCursor([0, 0]) }}>{folders.map(value => <option key={value} value={value}>{uiKnown(typeForFolder(value)?.label ?? value)}</option>)}</select></label>
    {error && <p role="alert">{uiKnown(error)}</p>}
    {!page && !error && <p>{ui("largeInventory.readingInventoryPage")}</p>}
    {page && <><p>{ui("largeInventory.examinedObjectsCheckedUnchangedUnchanged", { examined: page.examined, unchanged: page.unchanged })}</p><ul className="max-h-80 overflow-auto">{page.changes.map(change => <li className="break-all py-1 font-mono" key={change.id}>{change.id}: {uiKnown(change.change)}</li>)}</ul><div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" disabled={!cursor[0] && !cursor[1]} onClick={() => setCursor([0, 0])}>{ui("largeInventory.firstPage")}</Button><Button variant="outline" size="sm" disabled={!page.next} onClick={() => { if (page.next) setCursor(page.next) }}>{ui("common.nextPage")}</Button></div></>}
  </div>
}

export function LargeContents({ credentials, backupId, service = "all" }: { credentials: Record<string, unknown>; backupId: string; service?: BackupServiceFilter }) {
  const ui = useUiText()
  const [page, setPage] = useState(0)
  const [data, setData] = useState<{ hasMore: boolean; groups: Array<{ folder: string; label: string; count: number; policies: Array<{ path: string; displayName: string }> }> } | null>(null)
  const [error, setError] = useState("")
  const connection = JSON.stringify(credentials)
  const tenant = credentials.tenantId, storage = credentials.storageAccountName
  useEffect(() => { setPage(0); setData(null) }, [tenant, storage, backupId])
  useEffect(() => {
    const controller = new AbortController()
    setData(null); setError("")
    void fetch("/api/list-backup-contents", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...credentials, subscriptionId: "local", resourceGroupName: "local", backupId, largePage: page }), signal: controller.signal }).then(async response => {
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? ui("largeInventory.inventoryCouldNotBeRead"))
      if (!controller.signal.aborted) setData({ hasMore: result.hasMore === true, groups: result.content.groups.filter((group: { folder: string }) => result.content.metadata.LargeItems[group.folder]) })
    }).catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [connection, tenant, storage, backupId, page])
  return <div className="space-y-3 rounded-2xl bg-blue-50 p-5 text-sm text-blue-900"><p className="font-medium">{ui("largeInventory.largeInventoryPagePage", { page: page + 1 })}</p>{error && <p role="alert">{uiKnown(error)}</p>}{data?.groups.filter(group => matchesBackupService(group.folder, service)).map(group => <details key={group.folder}><summary>{ui("largeInventory.typeTotalObjects", { type: uiKnown(group.label), total: group.count.toLocaleString(uiLocale()) })}</summary><ul className="max-h-64 overflow-auto">{group.policies.map(item => <li className="break-all py-1 font-mono" key={item.path}>{item.displayName}</li>)}</ul></details>)}<div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" disabled={page === 0 || !data} onClick={() => setPage(value => value - 1)}>{ui("common.previousPage")}</Button><Button variant="outline" size="sm" disabled={!data?.hasMore} onClick={() => setPage(value => value + 1)}>{ui("common.nextPage")}</Button></div></div>
}
