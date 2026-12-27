import { useEffect, useState } from "react"
import { oibRequest } from "../../components/oib/common"
import type { TenantGroup } from "../../../shared/group-access"
import type { Assessment } from "../../../shared/frameworks/policies"

/** Saved evidence stays local. On a fresh assessment use the same permission-aware
 * group lookup as the assignment editor, falling back to the recorded IDs. */
export function useScopeNames(run: Assessment | null, tenantId?: string, appId?: string) {
  const [names, setNames] = useState<Record<string, string>>({})
  useEffect(() => {
    setNames({})
    if (!run || !tenantId || !appId || run.tenantId.toLowerCase() !== tenantId.toLowerCase()) return
    const ids = new Set<string>()
    for (const finding of run.findings) for (const observed of finding.observed) {
      for (const target of observed.targeting?.targets ?? []) if (target.groupId) ids.add(target.groupId)
    }
    let active = true
    const pending = [...ids]
    const resolveNames = async () => {
      while (active && pending.length) {
        const batch = pending.splice(0, 100)
        const result = await oibRequest<{ readable: boolean; groups: TenantGroup[] }>({ action: "oib-group-lookup", tenantId, appId, ids: batch })
        if (!active || !result.readable) return
        setNames(old => ({ ...old, ...Object.fromEntries(result.groups.map(group => [group.id.toLowerCase(), group.displayName])) }))
      }
    }
    void resolveNames().catch(() => undefined)
    return () => { active = false }
  }, [run, tenantId, appId])
  return names
}
