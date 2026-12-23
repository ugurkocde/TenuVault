import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Button } from "~/components/ui/button"
import { enrollmentPolicy } from "../../shared/intune/entra-scope"
import { restoreCapability, typeForFolder } from "../../shared/intune/registry"
import type { ConnectionHealthReport } from "../../shared/connection-health/model"
import { moduleForFolder, MODULE_BY_ID, type ModuleId } from "../../shared/services/modules"
import { missingPackScopes, servicePack } from "../../shared/services/permission-packs"
import { backupServiceForFolder, BACKUP_SERVICES } from "../../shared/services/presentation"
import { isTenuVaultApp } from "../../shared/tenant-connection"
import { bridge } from "../lib/bridge"
import { settingsHref } from "../lib/settings-section"
import { NoticeCard, noticeActionClass } from "./NoticeCard"
import { PermissionRoutes } from "./ServicesSettings"
import { TenuVaultConsent } from "./TenuVaultConsent"

type Credentials = { tenantId: string; appId: string }
type AccessIssue = { id: ModuleId; label: string; missing: string[]; method: "tenuvaultApp" | "ownApp"; enabled?: boolean; areas?: string[]; disabledArea?: string }
const CHECK_FAILED = uiSource("restoreAccess.couldNotCheckRestoreAccess")

export function useRestoreAccess(credentials: Credentials | undefined, active: boolean) {
  const tenantId = credentials?.tenantId.toLowerCase()
  const clientId = credentials?.appId.toLowerCase()
  const method = isTenuVaultApp(clientId) ? "tenuvaultApp" : "ownApp"
  const [report, setReport] = useState<ConnectionHealthReport | null>(null)
  const [verified, setVerified] = useState<{ tenantId: string; scopes: string[] } | null>(null)
  const [checking, setChecking] = useState(active)
  const [error, setError] = useState<string | UiKey>("")
  const generation = useRef(0)
  const refresh = useCallback(async (again = false) => {
    const sent = ++generation.current
    setVerified(null)
    if (!tenantId || !clientId || !bridge.health?.check) {
      setChecking(false)
      setError("")
      return
    }
    setChecking(true)
    setError("")
    try {
      const [health, connection] = await Promise.all([
        bridge.health.check(tenantId, again),
        method === "tenuvaultApp" ? (async () => {
          await bridge.auth.refreshRestoreAccess(tenantId)
          return bridge.auth.connection(tenantId)
        })() : null,
      ])
      if (sent !== generation.current) return
      const matchesHealth = health.tenantId.toLowerCase() === tenantId && health.clientId.toLowerCase() === clientId
      if (matchesHealth) setReport(health)
      if (matchesHealth && !health.graph?.class && connection?.clientId.toLowerCase() === clientId) {
        setVerified({ tenantId, scopes: connection.graphScopes ?? [] })
      }
    } catch {
      if (sent === generation.current && again) setError(CHECK_FAILED)
    } finally {
      if (sent === generation.current) setChecking(false)
    }
  }, [tenantId, clientId, method])

  useEffect(() => {
    if (!active) return
    void refresh()
    return () => { generation.current++ }
  }, [active, refresh])

  const current = report?.tenantId.toLowerCase() === tenantId && report?.clientId.toLowerCase() === clientId ? report : null
  const granted = current?.granted ? new Set(current.granted) : null
  const sharedScopes = verified?.tenantId === tenantId ? new Set(verified?.scopes) : null

  const issueFor = (folder: string): AccessIssue | undefined => {
    const type = typeForFolder(folder)
    const entry = moduleForFolder(folder)
    if (!entry || !type || ["none", "metadata"].includes(restoreCapability(type))) return
    // The per-policy preview explains how to add this permission manually. No pack requests it.
    if (enrollmentPolicy(folder)) return
    const id = entry.module.id
    const label = BACKUP_SERVICES.find(service => service.id === backupServiceForFolder(folder))?.label ?? entry.module.label
    if (method === "tenuvaultApp" && current && sharedScopes) {
      if (entry.part.restore.delegated === "unsupported") return
      const service = current.services.find(service => service.id === id)
      if (!service) return
      const areas = service.areas.filter(area => area.optIn && area.enabled).map(area => area.id)
      if (entry.area.id === "windows365" && !areas.includes(entry.area.id) && entry.part.restore.delegated.some(group => group.every(scope => !sharedScopes.has(scope)))) {
        return { id, label, missing: [], method, enabled: service.enabled, disabledArea: entry.area.label }
      }
      const pack = servicePack(id, "restore", areas)
      const missing = missingPackScopes(pack.scopes, sharedScopes)
      // A restore pack the TenuVault app already holds restores at any stored level, as the main process admits it.
      if (!service.enabled || missing.length) return { id, label, missing, method, enabled: service.enabled, areas }
    }
    if (method !== "ownApp" || !granted || entry.part.restore.delegated === "unsupported") return
    const missing = entry.part.restore.delegated.filter(group => !group.some(scope => granted.has(scope))).map(group => group[0]!)
    if (missing.length) return { id, label, missing, method }
  }

  const issuesFor = (folders: readonly string[]): AccessIssue[] => {
    const issues = new Map<ModuleId, AccessIssue>()
    for (const folder of new Set(folders)) {
      const issue = issueFor(folder)
      if (!issue) continue
      const previous = issues.get(issue.id)
      issues.set(issue.id, previous ? { ...issue, disabledArea: previous.disabledArea ?? issue.disabledArea, missing: [...new Set([...previous.missing, ...issue.missing])] } : issue)
    }
    return [...issues.values()]
  }

  const unverified = active && method === "tenuvaultApp" && (!current || !sharedScopes)
  return { issuesFor, issueFor, refresh, checking: active && checking, unverified, error: unverified && !checking ? CHECK_FAILED : error }
}

export function RestoreAccess({ credentials, issues, checking, error, onCheck }: {
  credentials: Credentials
  issues: readonly AccessIssue[]
  checking: boolean
  error: string | UiKey
  onCheck: () => Promise<void> | void
}) {
  const ui = useUiText()
  const { tenantId, appId: clientId } = credentials
  const services = [...new Set(issues.map(issue => issue.label))]
  const restoreIssues = issues.filter(issue => issue.method === "tenuvaultApp" && issue.enabled && !issue.disabledArea)
  const needsSettings = restoreIssues.length < issues.length
  return <div className="space-y-2" data-no-select>
    {services.length > 0 && <NoticeCard
      summary={services.length === 1 ? ui("restoreAccess.needsRestoreAccessForService", { service: uiKnown(services[0]) }) : ui("restoreAccess.needsRestoreAccessForCount", { count: services.length })}
      action={<>
        {restoreIssues.map(issue => <TenuVaultConsent key={issue.id} tenantId={tenantId}
          label={issues.length === 1 ? ui("common.addAccess") : ui("restoreAccess.addAccessForIssueLabel", { issueLabel: uiKnown(issue.label) })}
          plan={{ packs: [servicePack(issue.id, "restore", issue.areas)] }} active
          restore={{ id: issue.id, label: MODULE_BY_ID.get(issue.id)!.label }} onRestoreVerified={() => void onCheck()} />)}
        {needsSettings && <Link className={noticeActionClass} to={`${settingsHref("services")}&tenant=${encodeURIComponent(tenantId)}`}>{ui("common.addAccess")}</Link>}
      </>}
      details={<>
        {services.map(label => {
          const related = issues.filter(issue => issue.label === label)
          const permissions = new Set(related.flatMap(issue => issue.missing))
          return <section key={label} className="space-y-2">
            <p className="font-medium">{uiKnown(label)}{permissions.size > 0 && <>{" "}{ui("restoreAccess.countMissing", { count: permissions.size })}</>}</p>
            {related.map(issue => {
              const module = MODULE_BY_ID.get(issue.id)!
              return issue.method === "tenuvaultApp"
                ? issue.disabledArea
                  ? <p key={issue.id}>{ui("restoreAccess.turnOnModuleLabelIn", { moduleLabel: uiKnown(issue.disabledArea) })}</p>
                  : !issue.enabled && <p key={issue.id}>{ui("restoreAccess.turnOnModuleLabelIn", { moduleLabel: uiKnown(module.label) })}</p>
                : <PermissionRoutes key={issue.id} report={{ tenantId, clientId }} missing={issue.missing} inApp restoring />
            })}
          </section>
        })}
        <Button variant="outline" size="sm" disabled={checking} onClick={() => void onCheck()}>{ui("common.checkAgain")}</Button>
      </>}
    />}
    {error && <NoticeCard tone="error" summary={uiKnown(error)} action={isTenuVaultApp(clientId) &&
      <Button variant="outline" size="sm" disabled={checking} onClick={() => void onCheck()}>{ui("common.checkAgain")}</Button>
    } />}
  </div>
}

export function RestoreTargetAccess({ credentials, folders, name, onBlockedChange }: { credentials: Credentials; folders: readonly string[]; name?: string; onBlockedChange?: (blocked: boolean) => void }) {
  const access = useRestoreAccess(credentials, folders.length > 0)
  const issues = access.issuesFor(folders)
  // Lets a review keep its action disabled while this target is still checked or lacks restore access.
  const blocked = folders.length > 0 && (access.checking || access.unverified || issues.length > 0)
  useEffect(() => { onBlockedChange?.(blocked) }, [blocked, onBlockedChange])
  if (!issues.length && !(access.unverified && access.error)) return null
  return <div className="space-y-2">
    {name && <p className="text-sm font-medium text-gray-900">{name}</p>}
    <RestoreAccess credentials={credentials} issues={issues} checking={access.checking} error={access.error} onCheck={() => access.refresh(true)} />
  </div>
}
