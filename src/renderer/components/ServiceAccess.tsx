import { useEffect, useState } from "react"
import { Button } from "~/components/ui/button"
import { ACCESS_ERRORS, can, normalizeAssignments, ROLES, SENSITIVE, WORKLOADS,
  type AccessSnapshot, type Activity, type ActivityPage, type Assignment, type Permission, type Principal, type Rights, type Workload } from "../../shared/managed-access"
import { toast } from "../lib/toast"
import { bridge } from "../lib/bridge"
import { uiText, uiKnown, uiLocale, useUiText } from "../lib/i18n"

const date = (time: string) => new Date(time).toLocaleString(uiLocale())
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const toggle = <T,>(values: readonly T[], value: T) => values.includes(value) ? values.filter(v => v !== value) : [...values, value]
const scope = (id: Workload) => id === "intune" ? "Intune" : "Entra ID + " + uiText("common.conditionalAccess") // i18n-ignore: product names
function roleLabels() {
  return {
    viewer: [uiText("roles.viewer"), uiText("roles.viewerInfo")],
    backupOperator: [uiText("roles.backupOperator"), uiText("roles.backupOperatorInfo")],
    restoreOperator: [uiText("roles.restoreOperator"), uiText("roles.restoreOperatorInfo")],
    administrator: [uiText("roles.administrator"), uiText("roles.administratorInfo")],
    auditor: [uiText("roles.auditor"), uiText("roles.auditorInfo")],
  }
}

function useLabels() {
  const ui = useUiText()
  const permissions: Record<Permission, string> = {
    status: ui("common.status"), "history.list": ui("backup.backupHistory"), "history.read": ui("backup.backupDetails"),
    "backup.run": ui("common.runBackup"), "schedule.edit": ui("settings.sharedSchedule"), restore: ui("common.restore"),
    "config.edit": ui("roles.configuration"), "audit.read": ui("common.auditLog"), "access.manage": ui("roles.access"),
    "recovery.key": ui("settings.exportRecoveryKey"), "raw.export": ui("roles.raw"),
  }
  return { ui, permissions }
}

function Identity({ sid, principal }: { sid: string; principal?: Principal }) {
  const ui = useUiText()
  const entra = "Entra ID" // i18n-ignore: product name
  return <div className="break-all">
    {principal && <p className="font-medium">{principal.name} · {principal.kind === "entra" ? entra : principal.kind === "group" ? ui("common.group") : ui("common.user")}</p>}
    <span className="font-mono text-xs text-muted-foreground">{sid}</span>
  </div>
}

// Resolve display names only. A deleted account must still be removable by SID.
function useNames(tenant: string, ids: string[]) {
  const [names, setNames] = useState<Record<string, Principal>>({})
  const key = [...new Set(ids)].join(",")
  useEffect(() => {
    let active = true
    async function resolve() {
      for (const sid of key.split(",").filter(Boolean)) {
        if (!active) break
        const principal = await bridge.backups.resolvePrincipal(tenant, sid).catch(() => undefined)
        if (active && principal?.sid === sid) setNames(old => ({ ...old, [sid]: principal }))
      }
    }
    void resolve()
    return () => { active = false }
  }, [tenant, key])
  return names
}

export function YourAccess({ rights, caller, name }: { rights: Rights; caller: string; name?: string }) {
  const { ui, permissions } = useLabels()
  const ordinary = (Object.keys(rights) as Permission[]).filter(p => !SENSITIVE.some(s => s === p))
  const sensitive = SENSITIVE.filter(p => can(rights, p))
  return <section className="space-y-2 rounded-xl border p-4">
    <h3 className="font-medium">{ui("roles.yourAccess")}</h3>
    <p>{ui("roles.verified")}{name && " · " + name}</p>
    <Identity sid={caller} />
    {WORKLOADS.map(id => <p key={id}><strong>{scope(id)}</strong> · {ordinary.filter(p => can(rights, p, [id])).map(p => permissions[p]).join(", ") || ui("common.none")}</p>)}
    <p className="font-medium">{ui("roles.sensitive")} · {sensitive.length ? sensitive.map(p => permissions[p] +
      (p === "raw.export" ? " (" + rights[p]!.map(scope).join(", ") + ")" : "")).join(", ") : ui("common.none")}</p>
  </section>
}

function RightsLine({ row }: { row: Assignment }) {
  const { permissions } = useLabels()
  return <div>{roleLabels()[row.role][0]} · {row.workloads.map(scope).join(", ")}
    {!!row.sensitive?.length && <strong className="block text-amber-800 dark:text-amber-300">{row.sensitive.map(p => permissions[p]).join(", ")}</strong>}
  </div>
}

function Changes({ detail }: { detail: Activity["detail"] }) {
  const ui = useUiText()
  return <>{(["removed", "added"] as const).map(key => detail[key]?.map((row, i) =>
    <div key={key + i} className="border-l-2 pl-3">
      <strong>{key === "added" ? ui("common.added") : ui("roles.removed")}</strong> · <span className="break-all">{row.sid}</span>
      <RightsLine row={row} />
    </div>))}</>
}

type Edit = { index: number; row: Assignment; remove?: boolean }
export function Assignments({ tenant, licensed, caller }: { tenant: string; licensed: boolean; caller: string }) {
  const { ui, permissions } = useLabels()
  const [snapshot, setSnapshot] = useState<AccessSnapshot>()
  const [edit, setEdit] = useState<Edit>()
  const [name, setName] = useState("")
  const [resolved, setResolved] = useState<Principal>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState(false)
  const labels = roleLabels()
  const rows = snapshot?.assignments ?? []
  const names = useNames(tenant, rows.map(row => row.sid))
  const stale = error.includes(ACCESS_ERRORS.staleAccess)
  function start(next?: Edit) {
    setEdit(next); setResolved(undefined); setName(""); setError(""); setReview(!!next?.remove)
  }
  async function perform(task: () => Promise<void>) {
    setBusy(true); setError("")
    try { await task() } catch (e) { setError(message(e)) } finally { setBusy(false) }
  }
  const load = () => perform(async () => { setSnapshot(await bridge.backups.access(tenant)); start() })
  useEffect(() => { void load() }, [tenant])
  const row = edit?.row
  const previous = edit && rows[edit.index]
  const update = (patch: Partial<Assignment>) => {
    if (edit) setEdit({ ...edit, row: { ...edit.row, ...patch } })
    setReview(false)
  }
  let next: Assignment[] = []
  let invalid = ""
  if (edit && row?.sid && snapshot) {
    try {
      const candidate = [...rows]
      candidate.splice(edit.index, previous ? 1 : 0, ...edit.remove ? [] : [row])
      next = normalizeAssignments(candidate)
      const matched = [caller, ...snapshot.matchedSids ?? []]
      if (!next.some(a => a.role === "administrator" && (!snapshot.matchedSids || matched.includes(a.sid)))) invalid = ACCESS_ERRORS.lockout
    } catch (e) { invalid = message(e) }
  }
  return <fieldset disabled={busy} className="min-w-0 space-y-3">
    <p className="text-muted-foreground">{ui("roles.hint")}</p>
    {error && <div role="alert" className="space-x-2">{stale ? ui("roles.stale") : uiKnown(error)} <Button variant="outline" size="sm" onClick={load}>{ui("shell.reload")}</Button></div>}
    {!edit && snapshot && <>
      {licensed && <Button size="sm" onClick={() => start({ index: rows.length, row: { sid: "", role: "viewer", workloads: ["intune"] } })}>{ui("roles.add")}</Button>}
      {rows.map((entry, index) => <div key={index} className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <div className="min-w-0">
          <Identity sid={entry.sid} principal={names[entry.sid]} />
          <RightsLine row={entry} />
          <p className="text-xs text-muted-foreground">{snapshot.lastSeen[entry.sid] ? ui("roles.seen", { time: date(snapshot.lastSeen[entry.sid]!) }) : ui("roles.unseen")}</p>
        </div>
        <div className="flex gap-2">
          {licensed && <Button variant="outline" size="sm" onClick={() => start({ index, row: entry })}>{ui("common.edit")}</Button>}
          <Button variant="outline" size="sm" onClick={() => start({ index, row: entry, remove: true })}>{ui("common.remove")}</Button>
        </div>
      </div>)}
    </>}
    {edit && row && snapshot && <>
      {!row.sid && <form className="space-y-2" onSubmit={event => {
        event.preventDefault()
        void perform(async () => {
          const principal = await bridge.backups.resolvePrincipal(tenant, name)
          setResolved(principal); update({ sid: principal.sid })
        })
      }}>
        <label className="block">{ui("roles.principal")}<input autoComplete="off" className="block w-full rounded-lg border bg-background p-2" value={name} onChange={e => setName(e.target.value)} /></label>
        <Button type="submit" size="sm" disabled={!name.trim()}>{ui("roles.resolve")}</Button>
      </form>}
      {row.sid && <Identity sid={row.sid} principal={resolved ?? names[row.sid]} />}
      {row.sid && !edit.remove && <>
        <p>{ui("roles.all")}</p>
        <div className="space-y-1">
          {ROLES.map(role => <label key={role} className="flex items-start gap-2">
            <input className="mt-1" type="radio" name="service-role" checked={row.role === role} onChange={() => update({ role,
              sensitive: row.role === "administrator" ? row.sensitive?.filter(p => p !== "recovery.key") : row.sensitive })} />
            <span><strong>{labels[role][0]}</strong> · {labels[role][1]}</span>
          </label>)}
        </div>
        <div className="flex flex-wrap gap-4">{WORKLOADS.map(id => <label key={id}><input type="checkbox" checked={row.workloads.includes(id)}
          onChange={() => update({ workloads: toggle(row.workloads, id) })} /> {scope(id)}</label>)}</div>
        <fieldset className="space-y-1 rounded-xl border p-3">
          <legend className="font-medium">{ui("roles.sensitive")}</legend>
          <p>{ui("roles.warning")}</p>
          {SENSITIVE.map(p => {
            const implied = p === "recovery.key" && row.role === "administrator"
            return <label key={p} className="block"><input type="checkbox" checked={implied || !!row.sensitive?.includes(p)} disabled={implied}
              onChange={() => update({ sensitive: toggle(row.sensitive ?? [], p) })} /> {permissions[p]}</label>
          })}
        </fieldset>
      </>}
      {invalid && <p role="alert">{uiKnown(invalid)}</p>}
      {review && !invalid && <div role="status" className="space-y-2 rounded-xl bg-muted p-3">
        <Changes detail={{ removed: previous ? [previous] : [], added: edit.remove ? [] : [next[edit.index]!] }} />
      </div>}
      <div className="flex gap-2">
        {row.sid && <Button size="sm" disabled={!!invalid || stale || (!licensed && !edit.remove)} onClick={() => {
          if (!review) return setReview(true)
          void perform(async () => {
            setSnapshot(await bridge.backups.saveAccess(tenant, snapshot.revision, next))
            start()
            toast(ui("roles.accessUpdated"), "success")
          })
        }}>{review ? ui("confirmDialog.confirm") : ui("common.review")}</Button>}
        <Button size="sm" variant="outline" onClick={() => start()}>{ui("common.cancel")}</Button>
      </div>
    </>}
  </fieldset>
}

function actionLabel(action: string) {
  const ui = uiText
  const labels: Record<string, string> = {
    read: ui("common.status"), cancelRenewal: ui("settings.cancelRenewal"), recoverAudit: ui("audit.recoverService"),
    retryCopies: ui("settings.retryCopies"), history: ui("settings.copyServiceHistory"), certificate: ui("settings.exportCertificate"),
    index: ui("settings.exportRecoveryIndex"), recovery: ui("settings.exportRecoveryKey"), saved: ui("settings.confirmKeySaved"),
    acknowledge: ui("settings.acknowledgeInterruption"), discard: ui("settings.discardCopies"), verify: ui("settings.verifyBackupReader"),
    save: ui("settings.saveSharedSettings"), access: ui("roles.access"), saveAccess: ui("audit.serviceAccess"),
    activity: ui("roles.activity"), broker: ui("backup.backupHistory"), audit: ui("common.auditLog"),
    notifications: ui("common.notifications"), run: ui("roles.run"), enableRoles: ui("roles.enable"), resetAccess: ui("roles.reset"),
    "desktop.restore": ui("common.restore"), "desktop.revert": ui("drift.revert"), "desktop.backup": ui("common.backup"),
    "desktop.export": ui("common.export"), "desktop.compare": ui("common.compare"), "desktop.report": ui("common.reports"),
    "desktop.settings": ui("common.settings"),
  }
  return labels[action] ?? ui("common.unknown")
}

export function ServiceActivity({ tenant }: { tenant: string }) {
  const ui = useUiText()
  const [page, setPage] = useState<ActivityPage>()
  const [history, setHistory] = useState<number[]>([])
  const [error, setError] = useState("")
  useEffect(() => {
    let current = true
    setError(""); setPage(undefined)
    void bridge.backups.activity(tenant, history.at(-1)).then(result => { if (current) setPage(result) },
      e => { if (current) setError(message(e)) })
    return () => { current = false }
  }, [tenant, history])
  return <div className="space-y-3">
    {error && <p role="alert">{uiKnown(error)}</p>}
    {!page && !error && <p role="status">{ui("common.loading")}</p>}
    <div className="flex gap-2">
      <Button size="sm" variant="outline" onClick={() => setHistory([])}>{ui("common.refresh")}</Button>
      <Button size="sm" variant="outline" disabled={!history.length} onClick={() => setHistory(history.slice(0, -1))}>{ui("common.previous")}</Button>
      <Button size="sm" variant="outline" disabled={!page?.before} onClick={() => setHistory([...history, page!.before!])}>{ui("common.next")}</Button>
    </div>
    {page && !page.entries.length && <p>{ui("common.none")}</p>}
    {page?.entries.map(entry => <article key={entry.id} className="space-y-1 border-t pt-3">
      <p>{date(entry.time)} · <strong>{actionLabel(entry.action)}</strong> · {entry.result === "succeeded" ? ui("common.completed") : entry.result === "failed" ? ui("common.failed") : ui("roles.refused")} · {ui("audit.count")} {entry.count}</p>
      <Identity principal={entry.principal} sid={entry.actor} />
      <Changes detail={entry.detail} />
      {entry.detail.workloads?.map(scope).join(", ")}
      {entry.detail.revision !== undefined && ui("settings.revisionRevision", { revision: entry.detail.revision })}
    </article>)}
  </div>
}
