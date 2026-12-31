import { useEffect, useState } from "react"
import { can, WORKLOADS, type EffectiveAccess, type Permission, type Workload } from "../../shared/managed-access"
import { uiKnown, useUiText } from "./i18n"

const unrestricted: EffectiveAccess = { available: true, governed: false, rights: {}, mode: "none" }
const unavailable: EffectiveAccess = { available: false, governed: true, rights: {}, mode: "unknown" }
// One event subscription per window even on portfolio pages with many controls.
const watchers = new Set<(id: string) => void>()
let unsubscribe: (() => void) | undefined
const pending = new Map<string, Promise<EffectiveAccess>>()

function lookup(id: string) {
  const running = pending.get(id)
  if (running) return running
  const promise = window.tenuvault.backups.effectiveAccess(id).catch(() => unavailable).finally(() => {
    if (pending.get(id) === promise) pending.delete(id)
  })
  pending.set(id, promise)
  return promise
}

export function useTenantAccess(tenantId?: string | readonly string[] | null) {
  const ui = useUiText()
  const tenants = typeof tenantId === "string" ? [tenantId] : tenantId ?? []
  const key = typeof window !== "undefined" && navigator.platform?.startsWith("Win") &&
    !(typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__) && typeof window.tenuvault?.backups?.effectiveAccess === "function"
    ? [...new Set(tenants.filter(Boolean).map(id => id.toLowerCase()))].sort().join(",") : ""
  const [result, setResult] = useState<{ key: string; entries: EffectiveAccess[] }>()
  useEffect(() => {
    if (!key) return
    const ids = key.split(",")
    let version = 0
    const load = () => {
      const request = ++version
      void Promise.all(ids.map(lookup)).then(entries => { if (request === version) setResult({ key, entries }) })
    }
    load()
    const refresh = (id: string) => { if (ids.includes(id)) load() }
    watchers.add(refresh)
    unsubscribe ??= window.tenuvault.backups.onAccessChanged(changed => {
      const id = changed.toLowerCase()
      pending.delete(id)
      for (const listener of watchers) listener(id)
    })
    window.addEventListener("focus", load)
    return () => {
      version++
      watchers.delete(refresh)
      if (!watchers.size) { unsubscribe?.(); unsubscribe = undefined }
      window.removeEventListener("focus", load)
    }
  }, [key])
  const entries = !key ? [unrestricted] : result?.key === key ? result.entries : []
  function denied(access: EffectiveAccess, permission: Permission, workloads?: readonly Workload[]) {
    if (!access || !access.governed) return undefined
    if (!access.available) return uiKnown(access.message) || ui("known.managedBackup.cannotVerifyWindowsServiceAccess")
    const scope = workloads ?? (permission === "backup.run" ? access.backupWorkloads :
      permission === "raw.export" ? WORKLOADS : undefined)
    if (can(access.rights, permission, scope)) return undefined
    const role = permission === "backup.run" ? ui("roles.backupOperator") : permission === "restore" ? ui("roles.restoreOperator")
      : permission === "audit.read" ? ui("roles.auditor") : permission === "history.read" ? ui("roles.viewer")
      : permission === "raw.export" ? ui("roles.raw") : permission === "recovery.key" ? ui("settings.exportRecoveryKey") : ui("roles.administrator")
    return ui("roles.required", { role })
  }
  function reason(permission: Permission, workloads?: readonly Workload[]) {
    for (const entry of entries) {
      const issue = denied(entry, permission, workloads)
      if (issue) return issue
    }
  }
  function accessFor(id: string) {
    return key ? entries[key.split(",").indexOf(id.toLowerCase())] : unrestricted
  }
  function forTenant(id: string | undefined, permission: Permission, workloads?: readonly Workload[]) {
    const entry = id && accessFor(id)
    return entry ? denied(entry, permission, workloads) : undefined
  }
  return { access: entries[0], accessFor, reason, forTenant }
}
