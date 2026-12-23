import { type UiKey, uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useId, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { cn } from "~/lib/utils"
import { GROUP_SEARCH_LIMIT, type GroupCounts, type GroupSearchResult, type TenantGroup } from "../../shared/group-access"

const KIND_LABEL: Record<TenantGroup["kind"], UiKey> = { security: uiSource("groupSearch.security"), microsoft365: uiSource("groupSearch.microsoft365"), other: uiSource("groupSearch.distribution") }
const DYNAMIC_KIND_LABEL: Record<TenantGroup["kind"], UiKey> = { security: uiSource("groupSearch.securityDynamic"), microsoft365: uiSource("groupSearch.microsoft365Dynamic"), other: uiSource("groupSearch.distributionDynamic") }

export function groupKindLabel(group: TenantGroup) {
  return group.dynamic ? uiText(DYNAMIC_KIND_LABEL[group.kind]) : uiText(KIND_LABEL[group.kind])
}

export interface GroupDirectory {
  tenantKey: string
  enabled: boolean
  search: (query: string) => Promise<GroupSearchResult>
  counts: (ids: string[]) => Promise<{ counts: Record<string, GroupCounts> }>
  onRefused: () => void
}

export function useGroupCounts(directory: GroupDirectory, ids: string[]) {
  const wanted = [...new Set(ids)].sort()
  const query = useQuery({
    queryKey: ["group-counts", directory.tenantKey, wanted],
    queryFn: () => directory.counts(wanted),
    enabled: directory.enabled && wanted.length > 0,
    retry: false,
    staleTime: 5 * 60_000,
  })
  return query.data?.counts
}

export function GroupCountLabel({ counts, scope }: { counts?: GroupCounts; scope?: "device" | "user" }) {
  const ui = useUiText()
  if (!counts) return null
  const { devices, users, groups } = counts
  const labels = [
    devices && ui("groupSearch.countDevices", { count: devices }),
    users && ui("groupSearch.countUsers", { count: users }),
    groups && ui("groupSearch.countNestedGroups", { count: groups }),
  ].filter(Boolean)
  const mismatch = scope === "device" && users > 0 && !devices && !groups ? ui("groupSearch.hasOnlyUsers")
    : scope === "user" && devices > 0 && !users && !groups ? ui("groupSearch.hasOnlyDevices") : ""
  return <span className={cn("text-xs", labels.length && !mismatch ? "text-gray-500" : "text-amber-800 dark:text-amber-300")}>
    {labels.join(", ") || ui("groupSearch.noMembers")}{mismatch && <> · {mismatch}</>}
  </span>
}

export function GroupSearch({ directory, label, scope, disabled, unavailable, candidate, onPick }: {
  directory: GroupDirectory
  label: string
  scope?: "device" | "user"
  disabled?: boolean
  unavailable?: ReadonlyMap<string, string>
  candidate?: { targetId: string; targetName: string } | null
  onPick: (group: TenantGroup) => void
}) {
  const ui = useUiText()
  const id = useId()
  const [text, setText] = useState("")
  const [answer, setAnswer] = useState<{ key: string; groups: TenantGroup[]; error?: string } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const handlers = useRef(directory)
  const { enabled, tenantKey } = directory
  const query = text.trim()
  const key = `${tenantKey}:\n${query}`
  const searching = enabled && !disabled && query.length >= 2
  const current = searching && answer?.key === key ? answer : null
  const results = current?.groups ?? []
  const counts = useGroupCounts(directory, results.map(group => group.id))

  useEffect(() => { handlers.current = directory }, [directory])
  useEffect(() => {
    setAnswer(null)
    if (!searching) return
    let live = true
    const timer = setTimeout(() => {
      void handlers.current.search(query).then(result => {
        if (!live) return
        if (!result.readable) handlers.current.onRefused()
        else setAnswer({ key, groups: result.groups })
      }).catch(error => {
        if (live) setAnswer({ key, groups: [], error: error instanceof Error ? error.message : ui("groupSearch.groupsCouldNotBeSearched") })
      })
    }, 300)
    return () => { live = false; clearTimeout(timer) }
  }, [key, query, searching])

  const blocked = (group: TenantGroup) => group.kind === "other" || !!unavailable?.has(group.id)
  const reason = (group: TenantGroup) => group.kind === "other" ? ui("groupSearch.distributionListCannotBeAssigned") : unavailable?.get(group.id)
  const pick = (group: TenantGroup) => {
    if (blocked(group)) return
    onPick(group)
    setText("")
    setAnswer(null)
    input.current?.focus()
  }

  return <div className="mt-2">
    {candidate && <button type="button" disabled={disabled} className="mb-1 text-left text-xs text-blue-700 underline dark:text-blue-300" onClick={() => {
      setText(candidate.targetId)
      input.current?.focus()
    }}>{ui("common.searchSameNameCandidate", { targetName: candidate.targetName })}</button>}
    <input ref={input} aria-label={label} value={text} disabled={disabled} onChange={event => setText(event.target.value)} autoComplete="off"
      onKeyDown={event => {
        if (event.key !== "Enter") return
        event.preventDefault()
        if (results.length === 1) pick(results[0]!)
      }}
      placeholder={ui("groupSearch.searchByTheStartOf")}
      className="h-10 w-full rounded-full border border-gray-300 bg-white px-4 text-sm dark:border-gray-700 dark:bg-gray-900" aria-describedby={id} />
    <p id={id} role="status" className="mt-1 text-xs text-gray-500">
      {searching && (current?.error ? <span className="text-red-700">{uiKnown(current.error)}</span>
        : !current ? ui("groupSearch.searching") : !results.length ? ui("groupSearch.noMatchingGroups") : results.length >= GROUP_SEARCH_LIMIT ? ui("groupSearch.showingTheFirst15Matches") : "")}
    </p>
    {results.length > 0 && <ul className="mt-1 max-h-56 overflow-auto rounded-2xl border border-gray-200 bg-white p-1 shadow-sm dark:border-gray-700 dark:bg-gray-900" aria-label={ui("groupSearch.groupsMatchingQuery", { query })}>
      {results.map(group => <li key={group.id}>
        <button type="button" disabled={blocked(group)} onClick={() => pick(group)} className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-xl px-3 py-2 text-left text-sm hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:hover:bg-gray-800">
          <span className="min-w-0 truncate" title={group.id}>{group.displayName}</span>
          <span className="text-xs text-gray-500">{uiKnown(reason(group)) ?? groupKindLabel(group)}</span>
          <GroupCountLabel counts={counts?.[group.id]} scope={scope} />
        </button>
      </li>)}
    </ul>}
  </div>
}
