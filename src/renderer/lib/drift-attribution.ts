import { uiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import type { DriftAttribution } from "../../main/drift/attribution"

async function request<T>(body: object): Promise<T> {
  const response = await fetch("/api/drift-attribution", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(uiText("driftAttribution.driftAttributionRequestFailed"))
  return response.json()
}

interface SettingsState {
  tenantId: string
  includeActors: boolean
  saving?: boolean
  note?: string
}

export function useDriftAttribution(tenantId: string | undefined, jobId: string | undefined) {
  const [settings, setSettings] = useState<SettingsState | null>(null)
  const [lookup, setLookup] = useState<(DriftAttribution & { tenantId: string; jobId: string }) | null>(null)
  const settingsRequest = useRef<AbortController | null>(null)
  const current = settings?.tenantId === tenantId ? settings : null
  const enabled = current?.includeActors === true && !current.saving

  useEffect(() => {
    if (!tenantId) return
    const controller = new AbortController()
    settingsRequest.current = controller
    setSettings(null)
    void request<{ includeActors: boolean }>({ tenantId, action: "settings" }).then(
      ({ includeActors }) => {
        if (!controller.signal.aborted) setSettings({ tenantId, includeActors })
      },
      () => {
        if (!controller.signal.aborted) setSettings({ tenantId, includeActors: false, note: uiText("driftAttribution.theDriftAttributionPreferenceCould") })
      },
    )
    return () => controller.abort()
  }, [tenantId])

  useEffect(() => {
    setLookup(null)
    if (!tenantId || !jobId || !enabled) return
    let stale = false
    void request<DriftAttribution>({ tenantId, jobId, action: "lookup" }).then(
      (result) => {
        if (!stale) setLookup({ ...result, tenantId, jobId })
      },
      () => {
        if (!stale) setLookup({ items: [], note: uiText("driftAttribution.theAuditLogCouldNot"), tenantId, jobId })
      },
    )
    return () => { stale = true }
  }, [tenantId, jobId, enabled])

  async function setIncludeActors(includeActors: boolean) {
    const signal = settingsRequest.current?.signal
    if (!tenantId || !current || current.saving || !signal || signal.aborted) return
    setSettings({ tenantId, includeActors, saving: true })
    try {
      const saved = await request<{ includeActors: boolean }>({ tenantId, action: "settings", includeActors })
      if (!signal.aborted) setSettings({ tenantId, includeActors: saved.includeActors })
    } catch {
      if (!signal.aborted) setSettings({ tenantId, includeActors: current.includeActors, note: uiText("driftAttribution.theDriftAttributionPreferenceCouldNot") })
    }
  }

  const attribution = enabled && lookup?.tenantId === tenantId && lookup?.jobId === jobId ? lookup : null
  return {
    includeActors: current?.includeActors === true,
    disabled: !current || current.saving === true,
    setIncludeActors,
    items: attribution?.items,
    note: current?.note ?? attribution?.note,
  }
}
