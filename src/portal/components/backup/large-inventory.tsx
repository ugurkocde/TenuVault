import { type UiKey, uiKnown, uiLanguage, uiLocale, uiSource, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Loader2, Minus, PencilLine, Plus } from "lucide-react"
import { FilterChips, SearchInput } from "@desktop/components/FilterControls"
import { NoticeCard, noticeActionClass } from "@desktop/components/NoticeCard"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { backupDate } from "~/lib/backup-job-display"
import { cn } from "~/lib/utils"
import { typeForFolder } from "../../../shared/intune/registry"
import { LARGE_SEARCH_MATCHES, LARGE_SHARD_ITEMS } from "../../../shared/large-backup"
import { ACCESS_ERRORS } from "../../../shared/managed-access"
import type { Plan } from "../../../shared/plans"
import type { BackupTenant } from "./types"
import { DirectoryRestore } from "./directory-restore"
import { useTenantAccess } from "@desktop/lib/tenant-access"
import { GatedButton } from "@desktop/components/PlanGate"

interface SavedObject { id: string; name?: string }
interface ObjectPage { count: number; items: SavedObject[]; next: number | null }
type Change = "added" | "modified" | "removed"
interface ComparisonPage { changes: Array<SavedObject & { change: Change }>; examined: number; unchanged: number; next: [number, number] | null }

/** A type whose saved objects can be listed, with its total in the backup. */
export interface InventoryType { folder: string; count: number }

const typeLabel = (folder: string) => {
  const label = uiKnown(typeForFolder(folder)?.label ?? folder)
  return label.charAt(0).toUpperCase() + label.slice(1)
}
const number = (value: number) => value.toLocaleString(uiLocale())

async function post<T>(path: string, body: Record<string, unknown>, signal: AbortSignal, fallback: string): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error ?? fallback)
  return result
}

/** One page of a type's saved objects, or with a term every match from that page on until the answer is full. */
export async function readObjects({ credentials, backupId, folder, page, term }: { credentials: Record<string, unknown>; backupId: string; folder: string; page: number; term: string }, signal: AbortSignal, fallback: string, onPart?: (part: ObjectPage) => void): Promise<ObjectPage> {
  const items: SavedObject[] = []
  let next: number | null = page
  for (;;) {
    const read: ObjectPage = await post<ObjectPage>("/api/list-backup-contents", { ...credentials, subscriptionId: "local", resourceGroupName: "local", backupId, largeFolder: folder, largePage: next, ...(term ? { largeSearch: term } : {}) }, signal, fallback)
    signal.throwIfAborted()
    items.push(...read.items)
    next = read.next
    const part = { count: read.count, items: [...items], next }
    if (!term || next === null || items.length >= LARGE_SEARCH_MATCHES) return part
    onPart?.(part)
  }
}

/** Name first, with the object ID beside it: names such as a default device name are not unique. */
function ObjectName({ item }: { item: SavedObject }) {
  return <span className="flex min-w-0 flex-1 flex-col gap-x-4 sm:flex-row sm:items-baseline sm:justify-between">
    {item.name && <span className="min-w-0 break-words text-gray-900">{item.name}</span>}
    <span className={cn("break-all font-mono text-xs", item.name ? "text-gray-500 sm:shrink-0" : "text-gray-900")}>{item.id}</span>
  </span>
}

/** The saved objects of the types too large for the manifest, such as groups and devices. */
export function InventoryDialog({ credentials, backupId, timestamp, types, folder, onFolderChange, onClose }: {
  credentials: Record<string, unknown>; backupId: string; timestamp: string; types: InventoryType[]
  /** The type shown. Null keeps the dialog closed. */
  folder: string | null; onFolderChange: (folder: string) => void; onClose: () => void
}) {
  const ui = useUiText()
  const type = types.find(entry => entry.folder === folder)
  return <Dialog open={Boolean(type)} onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="flex h-[85vh] max-h-[46rem] max-w-3xl flex-col">
      <DialogHeader>
        <DialogTitle>{ui("largeInventory.savedObjects")}</DialogTitle>
        <DialogDescription>{ui("largeInventory.backupFromDate", { date: backupDate(timestamp) })}</DialogDescription>
      </DialogHeader>
      {type && types.length > 1 && <FilterChips label={ui("largeInventory.objectType")} value={type.folder} onChange={onFolderChange}
        options={types.map(entry => ({ value: entry.folder, label: `${typeLabel(entry.folder)} ${number(entry.count)}` }))} />}
      {type && <ObjectList key={`${backupId}/${type.folder}`} credentials={credentials} backupId={backupId} type={type} />}
    </DialogContent>
  </Dialog>
}

function ObjectList({ credentials, backupId, type }: { credentials: Record<string, unknown>; backupId: string; type: InventoryType }) {
  const ui = useUiText()
  const [query, setQuery] = useState("")
  // The page to read. Searching reads on from it until enough matches are found.
  const [view, setView] = useState({ term: "", page: 0, attempt: 0 })
  const [result, setResult] = useState<(ObjectPage & { term: string; page: number; earlier: SavedObject[] }) | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const list = useRef<HTMLDivElement>(null)
  const connection = JSON.stringify(credentials)

  useEffect(() => {
    const term = query.trim()
    if (term === view.term) return
    const timer = setTimeout(() => setView(current => ({ ...current, term, page: 0 })), 250)
    return () => clearTimeout(timer)
  }, [query, view.term])

  useEffect(() => {
    const controller = new AbortController()
    const { term, page } = view
    // A retry reads the same page again, replacing any partial matches from that page.
    const earlier = term && page > 0 && result?.term === term
      ? (result.page === page ? result.earlier : result.items)
      : []
    setLoading(true); setError("")
    const show = (part: ObjectPage) => setResult({ ...part, items: [...earlier, ...part.items], term, page, earlier })
    void readObjects({ credentials, backupId, folder: type.folder, page, term }, controller.signal, ui("largeInventory.inventoryCouldNotBeRead"), show).then(read => {
      show(read)
      setLoading(false)
      if (!earlier.length) list.current?.scrollTo?.({ top: 0 })
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      setError(failure instanceof Error ? failure.message : String(failure))
      setLoading(false)
    })
    return () => controller.abort()
  }, [connection, backupId, type.folder, view])

  const rows = useMemo(() => {
    const { compare } = new Intl.Collator(uiLanguage(), { numeric: true, sensitivity: "base" })
    return [...result?.items ?? []].sort((a, b) => Number(!a.name) - Number(!b.name) || compare(a.name ?? a.id, b.name ?? b.id))
  }, [result])
  const paged = (result?.count ?? type.count) > LARGE_SHARD_ITEMS
  const first = (result?.page ?? 0) * LARGE_SHARD_ITEMS
  const status = !result ? "" : result.term && loading ? ui("groupSearch.searching")
    : result.term ? result.next !== null ? ui("largeInventory.firstCountMatches", { total: number(rows.length) }) : ui("largeInventory.countMatches", { count: rows.length, total: number(rows.length) })
    : paged ? ui("largeInventory.fromToOfTotal", { from: number(first + 1), to: number(first + rows.length), total: number(result.count) })
    : ui("largeInventory.countObjects", { count: rows.length, total: number(rows.length) })

  return <>
    <SearchInput className="sm:w-full" value={query} onChange={value => setQuery(value.slice(0, 200))} label={ui("largeInventory.searchByNameOrId")} placeholder={ui("largeInventory.searchByNameOrId")} />
    {error && <NoticeCard tone="error" summary={uiKnown(error)} action={<button type="button" className={noticeActionClass} onClick={() => setView(current => ({ ...current, attempt: current.attempt + 1 }))}>{ui("common.tryAgain")}</button>} />}
    <div ref={list} tabIndex={0} role="region" aria-label={typeLabel(type.folder)} aria-busy={loading} className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-gray-200 text-sm">
      {!result && loading && <p className="flex items-center gap-2 p-4 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("largeInventory.readingObjects")}</p>}
      {result && rows.length === 0 && !(result.term && loading) && <p className="p-4 text-gray-500">{result.term ? ui("largeInventory.noObjectMatches", { term: result.term }) : ui("backup.noneInTheTenant")}</p>}
      {rows.length > 0 && <ul className={cn("divide-y divide-gray-100", loading && "opacity-60")}>
        {rows.map(item => <li key={item.id} className="flex px-4 py-2.5 [contain-intrinsic-size:auto_41px] [content-visibility:auto]"><ObjectName item={item} /></li>)}
      </ul>}
    </div>
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-gray-500">
      <p><span aria-live="polite">{status}</span>{result && !result.term && paged && <span className="block">{ui("largeInventory.eachPageIsSortedByName")}</span>}</p>
      {result?.term ? result.next !== null && <Button variant="outline" size="sm" disabled={loading} onClick={() => setView(current => ({ ...current, page: result.next! }))}>{ui("largeInventory.showMoreMatches")}</Button>
        : result && paged && <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={loading || result.page === 0} onClick={() => setView(current => ({ ...current, page: result.page - 1 }))}>{ui("common.previousPage")}</Button>
          <Button variant="outline" size="sm" disabled={loading || result.next === null} onClick={() => setView(current => ({ ...current, page: result.next! }))}>{ui("common.nextPage")}</Button>
        </div>}
    </div>
  </>
}

const CHANGES: Record<Change, { label: UiKey; tone: string; Icon: typeof Plus }> = {
  added: { label: uiSource("common.added"), tone: "bg-green-50 text-green-700", Icon: Plus },
  modified: { label: uiSource("common.changed"), tone: "bg-amber-50 text-amber-800", Icon: PencilLine },
  removed: { label: uiSource("common.deleted"), tone: "bg-red-50 text-red-700", Icon: Minus },
}

interface MemberChanges { added: string[]; removed: string[]; addedCount: number; removedCount: number }

/** A page can show hundreds of changes. Subscribe to account changes only for reviews the admin opens. */
function GroupReview({ tenant, baseline, id, plan, denied, unavailable, onBusyChange }: { denied?: string; unavailable: boolean; tenant: BackupTenant; baseline: string; id: string; plan: Plan | null; onBusyChange: (busy: boolean) => void }) {
  const ui = useUiText()
  const [opened, setOpened] = useState(false)
  const description = useId()
  const [activity, setActivity] = useState<"idle" | "busy" | "restore">("idle")
  const [keepResult, setKeepResult] = useState(false)
  const busy = activity !== "idle"
  const lostAccess = !!denied && !unavailable
  useLayoutEffect(() => { if (lostAccess && activity === "restore") setKeepResult(true) }, [lostAccess, activity])
  const close = lostAccess && !busy && !keepResult
  useEffect(() => { if (close) setOpened(false) }, [close])
  const reportBusy = useCallback((value: boolean, restoring: boolean) => { setActivity(restoring ? "restore" : value ? "busy" : "idle"); onBusyChange(value) }, [onBusyChange])
  return <>
    {denied && <p id={description} className="ml-11 text-sm text-muted-foreground">{denied}</p>}
    {opened && !close
      ? <fieldset disabled={unavailable && !busy && !keepResult} className="min-w-0">
        <DirectoryRestore tenant={tenant} backupId={baseline} path={`${baseline}/Groups/${id}.json`} plan={plan} autoOpen active={!keepResult} resultOnly={keepResult && !busy} onBusyChange={reportBusy} />
        {keepResult && !busy && <Button className="ml-11" size="sm" variant="outline" onClick={() => { setKeepResult(false); setOpened(false) }}>{ui("common.close")}</Button>}
      </fieldset>
      : <GatedButton disabled={!!denied} aria-describedby={denied ? description : undefined} className="ml-11" feature="directoryRestore" plan={plan} size="sm" variant="outline" aria-expanded={false} onClick={() => setOpened(true)}>{ui("directoryRestore.reviewThisGroup")}</GatedButton>}
  </>
}

/** Member IDs are read on demand and kept only while this group is open. */
function GroupMembers({ credentials, backupId, baseline, groupId }: { credentials: Record<string, unknown>; backupId: string; baseline: string; groupId: string }) {
  const ui = useUiText()
  const [members, setMembers] = useState<MemberChanges | null>(null)
  const [error, setError] = useState("")
  const connection = JSON.stringify(credentials)
  useEffect(() => {
    const controller = new AbortController()
    void post<MemberChanges>("/api/large-backup-page", { ...credentials, backupId, baseline, folder: "Groups", groupId }, controller.signal, ui("largeInventory.inventoryCouldNotBeCompared"))
      .then(result => { if (!controller.signal.aborted) setMembers(result) })
      .catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [connection, backupId, baseline, groupId])
  if (error) return <NoticeCard tone="error" summary={uiKnown(error)} />
  if (!members) return <p role="status">{ui("largeInventory.comparingObjects")}</p>
  return <div className="space-y-2 rounded-xl bg-gray-50 p-3">
    <p>{ui("largeInventory.membershipCounts", { added: number(members.addedCount), removed: number(members.removedCount) })}</p>
    {(["added", "removed"] as const).map(kind => members[kind].length > 0 && <div key={kind}>
      <p className="font-medium">{kind === "added" ? ui("largeInventory.addedMembers") : ui("largeInventory.removedMembers")}</p>
      <ul className="break-all font-mono text-xs">{members[kind].map(id => <li key={id}>{id}</li>)}</ul>
      {members[kind].length < members[kind === "added" ? "addedCount" : "removedCount"] && <p>{ui("largeInventory.firstCountMatches", { total: number(members[kind].length) })}</p>}
    </div>)}
  </div>
}

/** Inventory browsing reads one bounded window and replaces it on navigation. */
export function LargeComparison({ credentials, tenantName, plan = null, backupId, baseline, baselineByFolder, folders, onBusyChange }: { credentials: BackupTenant["credentials"] & { storageAccountName: string }; tenantName?: string; plan?: Plan | null; backupId: string; baseline: string; baselineByFolder?: Record<string, string>; folders: string[]; onBusyChange?: (busy: boolean) => void }) {
  const ui = useUiText()
  const [busyGroups, setBusyGroups] = useState(0)
  const groupBusyChanged = useCallback((busy: boolean) => setBusyGroups(count => count + (busy ? 1 : -1)), [])
  const busy = busyGroups > 0
  useLayoutEffect(() => {
    if (!busy || !onBusyChange) return
    onBusyChange(true)
    return () => onBusyChange(false)
  }, [busy, onBusyChange])
  const [folder, setFolder] = useState(folders[0] ?? "")
  const [cursor, setCursor] = useState<[number, number]>([0, 0])
  const [page, setPage] = useState<ComparisonPage | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [error, setError] = useState("")
  const selectedBaseline = baselineByFolder?.[folder] ?? baseline
  const connection = JSON.stringify(credentials)
  const tenant = credentials.tenantId
  const { access, reason } = useTenantAccess(tenant)
  const restoreDenied = reason("restore", ["entra"])
  const unavailable = access?.available === false && access.message !== ACCESS_ERRORS.denied
  const storage = credentials.storageAccountName
  useEffect(() => { setFolder(folders[0] ?? ""); setCursor([0, 0]); setPage(null) }, [tenant, storage, backupId, baseline, folders.join(",")])
  useEffect(() => {
    if (!folder) return
    const controller = new AbortController()
    setPage(null); setError(""); setExpanded(null)
    void post<ComparisonPage>("/api/large-backup-page", { ...credentials, backupId, baseline: selectedBaseline, folder, cursor }, controller.signal, ui("largeInventory.inventoryCouldNotBeCompared"))
      .then(result => { if (!controller.signal.aborted) setPage(result) })
      .catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [connection, tenant, storage, backupId, selectedBaseline, folder, cursor[0], cursor[1]])
  if (!folders.length) return null
  const started = cursor[0] > 0 || cursor[1] > 0
  const paged = started || Boolean(page?.next)
  return <section aria-label={ui("largeInventory.directoryObjects")} className="space-y-4 rounded-3xl bg-white p-6 text-sm text-gray-700">
    <div>
      <h2 className="text-lg font-medium tracking-tight text-gray-900">{ui("largeInventory.directoryObjects")}</h2>
      <p className="mt-1 text-gray-500">{ui("largeInventory.comparedSeparately")}</p>
    </div>
    {folders.length > 1 && <fieldset disabled={busy} className="disabled:opacity-50">
      <FilterChips label={ui("largeInventory.objectType")} value={folder} onChange={value => { setFolder(value); setCursor([0, 0]) }} options={folders.map(value => ({ value, label: typeLabel(value) }))} />
    </fieldset>}
    {error && <NoticeCard tone="error" summary={uiKnown(error)} />}
    {!page && !error && <p className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{ui("largeInventory.comparingObjects")}</p>}
    {page && (page.changes.length === 0
      ? <p>{paged ? ui("largeInventory.noChangesOnThisPage") : ui("largeInventory.noChangesInType", { type: typeLabel(folder) })}</p>
      : <ul className="max-h-96 divide-y divide-gray-100 overflow-y-auto rounded-2xl border border-gray-200">
        {page.changes.map(change => {
          const { label, tone, Icon } = CHANGES[change.change]
          const reviewGroup = folder === "Groups" && change.change !== "added"
          return <li className="space-y-2 px-4 py-2.5" key={change.id}>
            <div className="flex flex-wrap items-center gap-3">
              <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-full", tone)} title={ui(label)}><Icon className="size-3.5" aria-hidden="true" /><span className="sr-only">{ui(label)}</span></span>
              <ObjectName item={change} />
              {reviewGroup && change.change === "modified" && <Button variant="outline" size="sm" aria-expanded={expanded === change.id} onClick={() => setExpanded(expanded === change.id ? null : change.id)}>{ui("largeInventory.compareMembers")}</Button>}
            </div>
            {reviewGroup && expanded === change.id && <GroupMembers credentials={credentials} backupId={backupId} baseline={selectedBaseline} groupId={change.id} />}
            {reviewGroup && <GroupReview denied={restoreDenied} unavailable={unavailable} tenant={{ credentials, name: tenantName ?? tenant, storageAccountName: storage }} baseline={selectedBaseline} id={change.id} plan={plan} onBusyChange={groupBusyChanged} />}
          </li>
        })}
      </ul>)}
    {page && <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs text-gray-500">
      <p>{ui(paged ? "largeInventory.checkedUnchangedOnPage" : "largeInventory.checkedUnchanged", { examined: number(page.examined), unchanged: number(page.unchanged) })}</p>
      {paged && <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={busy || !started} onClick={() => setCursor([0, 0])}>{ui("largeInventory.firstPage")}</Button>
        <Button variant="outline" size="sm" disabled={busy || !page.next} onClick={() => { if (page.next) setCursor(page.next) }}>{ui("common.nextPage")}</Button>
      </div>}
    </div>}
  </section>
}
