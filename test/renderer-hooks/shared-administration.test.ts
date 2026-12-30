import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SharedAdministration } from "../../src/renderer/components/SharedAdministration"
import { SecondaryCopies } from "../../src/renderer/components/SecondaryCopies"
import { useTenantAccess } from "../../src/renderer/lib/tenant-access"
import { ACCESS_ERRORS, effectiveRights, WORKLOADS, type Role } from "../../src/shared/managed-access"
import { SERVICE_BUSY } from "../../src/shared/managed-backup"

const mocks = vi.hoisted(() => ({ license: vi.fn(), managed: vi.fn(), copies: vi.fn(), access: vi.fn(), resolvePrincipal: vi.fn(), saveAccess: vi.fn(),
  saveChannels: vi.fn(), runManaged: vi.fn(), activity: vi.fn(), openExternal: vi.fn() }))
vi.mock("../../src/renderer/lib/license", async importOriginal => ({ ...await importOriginal<object>(), useLicense: mocks.license }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { backups: mocks, app: mocks } }))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [{ id: 1, name: "Example", credentials: { tenantId: "tenant" } }] }))
vi.mock("~/components/ConfirmDialog", () => ({ useConfirm: () => ({}) }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const copies = { location: { kind: "folder", root: "Example" }, lastBackup: "backup-2026-12-15-010000",
  lastObject: "a".repeat(64) + ".tvc", capturedAt: "2026-12-15T01:00:00Z", lastVerified: Date.now(), needsAttention: 1, pending: 0 }
const service = { auditPending: 2, revision: 3, account: "tvlocal-example", copies, pending: 1, secondaryId: "id",
  policy: { schedule: { enabled: true, frequency: "daily", time: "01:00", timeZone: "Europe/Berlin" }, scope: { excluded: [] }, retentionDays: 30 },
  lastTick: "2026-12-16T04:00:00Z", lastSuccess: { time: copies.capturedAt, backup: copies.lastBackup },
  operations: [{ actor: "S-1-5-21-42", action: "recovery", completed: true, time: copies.capturedAt }] }
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  vi.resetAllMocks()
  mocks.license.mockReturnValue({ status: { tenants: [{ tenantId: "tenant", plan: "pro", entitled: true }] } })
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true })
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  mocks.managed.mockResolvedValue(service)
  mocks.copies.mockResolvedValue(copies)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, "tenuvault")
  Reflect.deleteProperty(navigator, "platform")
})

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === label)
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}

it("keeps the setup guide on connection errors and distinguishes a paused licence from a scheduled run", async () => {
  mocks.managed.mockRejectedValueOnce(new Error("Cannot reach"))
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  expect(container.textContent).toContain("Cannot reach")
  await click("Open the Windows service setup guide")
  expect(mocks.openExternal).toHaveBeenCalledWith(expect.stringContaining("/multiple-admins/#share-a-schedule-on-one-windows-computer"))
  await click("Connect to this computer’s service")
  expect(container.textContent).toContain("Paused, refresh the service licence")
  expect(container.textContent).toContain("Last successful backup")
  expect(container.textContent).toContain("Last service check")
  expect(container.textContent).toContain("2 audit event(s) remain unsaved")
  expect(container.textContent).toContain("Export recovery key · Completed")
  expect(container.textContent).toContain("S-1-5-21-42")
  expect(container.textContent).toContain("Copies are failing, retention is paused")
  mocks.managed.mockResolvedValue({ ...service, expires: new Date(Date.now() + 3600000).toISOString() })
  await click("Reload shared settings")
  expect(container.textContent).toContain("Scheduled · Revision 3")
  const zone = [...container.querySelectorAll("select")].find(s => s.value === "Europe/Berlin")!
  await act(async () => { zone.value = "UTC"; zone.dispatchEvent(new Event("change", { bubbles: true })) })
  await click("Save shared settings")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", expect.objectContaining({ policy: expect.objectContaining({
    schedule: expect.objectContaining({ timeZone: "UTC" }),
  }) }))
  await click("Save service recovery index…")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", { action: "index" })
})

it("shows capture time and keeps retry and discard available for exhausted sources", async () => {
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  await click("Recover a backup")
  expect(container.textContent).toContain("Selected backup captured " + new Date(copies.capturedAt).toLocaleString())
  expect(container.textContent).toContain("Copies are failing, retention is paused")
  await click("Save recovery index…")
  await click("Retry now")
  await click("Discard pending and stop…")
  for (const action of ["index", "retry", "abandon"]) expect(mocks.copies).toHaveBeenCalledWith("tenant", { action })
})

it("keeps unsaved shared settings when reconnecting after a busy service", async () => {
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  const retention = () => [...container.querySelectorAll("label")].find(l => l.textContent?.startsWith("Retention in days"))!.querySelector("input")!
  expect(retention().value).toBe("30")
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(retention(), "45")
    retention().dispatchEvent(new Event("input", { bubbles: true }))
  })
  mocks.managed.mockRejectedValueOnce(new Error(SERVICE_BUSY))
  await click("Save shared settings")
  expect(container.textContent).toContain(SERVICE_BUSY)
  await click("Retry connection")
  expect(container.textContent).not.toContain(SERVICE_BUSY)
  expect(retention().value).toBe("45")
  // A policy another operator changed in the meantime replaces the edits.
  mocks.managed.mockRejectedValueOnce(new Error(SERVICE_BUSY))
  await click("Save shared settings")
  mocks.managed.mockResolvedValueOnce({ ...service, revision: 4 })
  await click("Retry connection")
  expect(retention().value).toBe("30")
})

it.each([["community", undefined, false], ["pro", false, false], ["pro", undefined, true], ["msp", false, true]] as const)(
  "shows service damage as alerts only with audit access (%s, claim %s)", async (plan, auditLog, alerts) => {
    mocks.license.mockReturnValue({ status: { tenants: [{ tenantId: "tenant", plan, entitled: true, auditLog }] } })
    mocks.managed.mockResolvedValue({ ...service, auditGaps: [{ id: "gap", count: 2 }],
      auditFailure: { first: copies.capturedAt, last: copies.capturedAt, count: 1 } })
    await act(async () => root.render(createElement(SharedAdministration)))
    await click("Connect to this computer’s service")
    for (const text of ["Damaged queue entry", "Recording failed."]) {
      const row = [...container.querySelectorAll("p")].find(p => p.textContent?.startsWith(text))
      expect(row).toBeDefined()
      expect(row!.getAttribute("role")).toBe(alerts ? "alert" : null)
    }
  })

const sid = "S-1-5-21-1-2-3-1000"
const colleague = "S-1-5-21-1-2-3-1001"
const admin = { sid, role: "administrator", workloads: WORKLOADS, sensitive: ["recovery.key"] }
const snapshot = { revision: 6, assignments: [admin], lastSeen: {}, matchedSids: [sid] }
async function connect(role: Role, options = {}) {
  const status = { ...service, mode: "roles", caller: sid, workloads: WORKLOADS, expires: "2100-01-01",
    rights: effectiveRights([{ sid, role, workloads: WORKLOADS }], [sid]), ...options }
  mocks.managed.mockResolvedValue(status)
  mocks.access.mockResolvedValue(snapshot)
  mocks.resolvePrincipal.mockImplementation(async (value, input) => ({ sid: input === sid ? sid : colleague, kind: "group", name: "Contoso Team" }))
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  return status
}
const buttons = () => [...container.querySelectorAll("button[aria-pressed]")].map(b => b.textContent)
it.each([
  ["viewer", ["Status"]], ["backupOperator", ["Status", "Schedule"]], ["restoreOperator", ["Status"]],
  ["auditor", ["Status", "Activity"]], ["administrator", ["Status", "Schedule", "Configuration", "Notifications", "Access", "Activity"]],
] as const)("shows only the service sections for %s", async (role, sections) => {
  await connect(role)
  expect(buttons()).toEqual(sections)
  expect(container.textContent).toContain(sid)
  expect(container.textContent).toContain("Your access")
  expect(container.textContent).not.toContain("Save public certificate")
  expect([...container.querySelectorAll("button")].some(b => b.textContent === "Run now")).toBe(role === "backupOperator")
})

it("keeps operators mode and opens the roles guide", async () => {
  mocks.managed.mockResolvedValue({ ...service, mode: "operators" })
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  expect(buttons()).toEqual([])
  expect(container.textContent).toContain("Save shared settings")
  await click("Learn more")
  expect(mocks.openExternal).toHaveBeenCalledWith("https://docs.tenuvault.com/getting-started/multiple-admins/#give-each-admin-a-role")
})

it("sends the original scope, retention and hidden copy approval with a schedule-only change", async () => {
  const policy = { ...service.policy, secondaryId: "approved", selection: { services: ["intune", "entra"] }, scope: { excluded: ["Apps"] } }
  await connect("backupOperator", { policy, secondaryId: null })
  await click("Schedule")
  expect(container.textContent).not.toContain("Retention in days")
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await click("Save shared settings")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", { action: "save", expected: 3, policy: { ...policy, schedule: { ...policy.schedule, enabled: false } } })
})

it("requires a resolved principal, highlights sensitive grants and preserves a stale draft", async () => {
  await connect("administrator")
  await click("Access")
  expect(container.textContent).toContain("Not seen yet")
  await click("Add assignment")
  const input = container.querySelector("form input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Contoso Team")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  mocks.resolvePrincipal.mockRejectedValueOnce(new Error(ACCESS_ERRORS.principal))
  await click("Check account")
  expect(container.textContent).toContain(ACCESS_ERRORS.principal)
  expect(mocks.saveAccess).not.toHaveBeenCalled()
  await click("Check account")
  expect(container.textContent).toContain(colleague)
  await act(async () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!.click())
  await click("Review")
  expect(container.querySelector('[role="status"] strong.block')?.textContent).toContain("Export raw files")
  expect(mocks.saveAccess).not.toHaveBeenCalled()
  mocks.saveAccess.mockRejectedValueOnce(new Error(ACCESS_ERRORS.staleAccess))
  await click("Confirm")
  expect(mocks.saveAccess).toHaveBeenCalledWith("tenant", 6, [admin, { sid: colleague, role: "viewer", workloads: ["intune"], sensitive: ["raw.export"] }])
  expect(container.textContent).toContain("A colleague changed access")
  expect(container.textContent).toContain(colleague)
  expect([...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!.checked).toBe(true)
  await click("Reload")
  expect(container.textContent).not.toContain(colleague)
})

it("keeps roles enforced after expiry and prevents removing the caller’s only admin group", async () => {
  await connect("administrator", { expires: "2001-01-01" })
  expect(container.textContent).toContain("Roles still apply")
  await click("Access")
  expect(container.textContent).not.toContain("Add assignment")
  await click("Remove")
  expect(container.textContent).toContain(ACCESS_ERRORS.lockout)
  await click("Confirm")
  expect(mocks.saveAccess).not.toHaveBeenCalled()
})

it("paginates activity for an Auditor without reading assignments", async () => {
  const entry = { id: 21, actor: sid, action: "saveAccess", result: "succeeded", count: 2, time: copies.capturedAt, detail: { added: [admin] } }
  mocks.activity.mockResolvedValueOnce({ entries: [entry], before: 21 }).mockResolvedValueOnce({ entries: [] })
  await connect("auditor")
  await click("Activity")
  expect(container.textContent).toContain("Change service access")
  expect(container.textContent).toContain("Export recovery key")
  await click("Next")
  expect(mocks.activity).toHaveBeenLastCalledWith("tenant", 21)
  expect(mocks.access).not.toHaveBeenCalled()
})

it("does not prefill secret inputs and requires an explicit clear", async () => {
  await connect("administrator", { channels: [{ kind: "webhook", host: "alerts.example", hasSecret: true }] })
  await click("Notifications")
  expect(container.textContent).toContain("alerts.example")
  expect(container.textContent).toContain("Secret set")
  await click("Add channel")
  expect([...container.querySelectorAll<HTMLInputElement>('input[type="password"]')].map(i => i.value)).toEqual(["", ""])
  await click("Cancel")
  await click("Clear all channels")
  expect(mocks.saveChannels).not.toHaveBeenCalled()
  mocks.saveChannels.mockResolvedValue({ channels: [] })
  await click("Confirm · Clear all channels")
  expect(mocks.saveChannels).toHaveBeenCalledWith("tenant", [])
})

it("shows a busy run refusal", async () => {
  await connect("backupOperator")
  mocks.runManaged.mockRejectedValue(new Error(ACCESS_ERRORS.busy))
  await click("Run now")
  expect(container.textContent).toContain(ACCESS_ERRORS.busy)
})

it("leaves standalone tenants unrestricted and refreshes governed rights when access changes", async () => {
  let changed: (id: string) => void
  const off = vi.fn()
  const effectiveAccess = vi.fn().mockResolvedValue({ governed: false, available: true, mode: "none", rights: {} })
  Object.defineProperty(window, "tenuvault", { configurable: true, value: { backups: {
    effectiveAccess, onAccessChanged: (fn: typeof changed) => { changed = fn; return off },
  } } })
  function Example() { return createElement("p", null, useTenantAccess("tenant").reason("restore")) }
  await act(async () => root.render(createElement(Example)))
  expect(container.textContent).toBe("")
  effectiveAccess.mockResolvedValue({ governed: true, available: true, mode: "roles", rights: {} })
  await act(async () => changed("TENANT"))
  expect(container.textContent).toContain("Restore Operator")
  effectiveAccess.mockRejectedValue(new Error("offline"))
  await act(async () => changed("tenant"))
  expect(container.textContent).toContain("Cannot verify Windows service access")
  await act(async () => root.render(null))
  expect(off).toHaveBeenCalledOnce()
})

it("reviews edits and removals against the returned revision", async () => {
  await connect("administrator")
  const other = { sid: colleague, role: "viewer", workloads: ["intune"], sensitive: [] }
  mocks.access.mockResolvedValue({ ...snapshot, assignments: [other, admin] })
  await click("Access")
  await click("Edit")
  await act(async () => container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[3]!.click())
  await click("Review")
  expect(container.textContent).toContain("Removed")
  expect(container.textContent).toContain("Added")
  const assignments = [{ ...other, role: "auditor" }, admin]
  mocks.saveAccess.mockResolvedValue({ ...snapshot, revision: 7, assignments })
  await click("Confirm")
  expect(mocks.saveAccess).toHaveBeenCalledWith("tenant", 6, assignments)
  await click("Remove")
  expect(mocks.saveAccess).toHaveBeenCalledOnce()
  mocks.saveAccess.mockResolvedValue({ ...snapshot, revision: 8 })
  await click("Confirm")
  expect(mocks.saveAccess).toHaveBeenLastCalledWith("tenant", 7, [admin])
})

it("requires every policy workload for a shared run or schedule", async () => {
  await connect("backupOperator", { rights: effectiveRights([{ sid, role: "backupOperator", workloads: ["intune"] }], [sid]) })
  expect(buttons()).toEqual(["Status"])
  expect(container.textContent).not.toContain("Run now")
  expect(container.textContent).toContain("every workload")
})

it("allows a recovery-only viewer to export the key without seeing certificate or scope controls", async () => {
  await connect("viewer", { rights: effectiveRights([{ sid, role: "viewer", workloads: WORKLOADS, sensitive: ["recovery.key"] }], [sid]) })
  await click("Configuration")
  expect(container.textContent).toContain("Save service recovery key")
  expect(container.textContent).not.toContain("Retention in days")
  expect(container.textContent).not.toContain("Save public certificate")
})

it.each([ACCESS_ERRORS.denied, "Incompatible Windows service. Run Install-TenuVaultService.ps1 with -Update."])(
  "shows a service error without exposing previously loaded settings (%s)", async error => {
    await connect("administrator")
    mocks.managed.mockRejectedValueOnce(new Error(error))
    await click("Reload shared settings")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(error)
    expect(buttons()).toEqual([])
  })

const bucket = { kind: "s3", region: "eu-north-1", owner: "123456789012", prefix: "samples", bucket: "example-archive" }
const latest = { backupId: copies.lastBackup, capturedAt: copies.capturedAt, catalog: copies.lastObject }
const older = { backupId: "backup-2026-12-01-010000", capturedAt: "2026-12-01T01:00:00Z", catalog: "b".repeat(64) + ".tvc" }
function control(label: string) {
  const match = [...container.querySelectorAll("label")].find(element => element.textContent?.startsWith(label))
  return match!.querySelector("input, select")! as HTMLInputElement | HTMLSelectElement
}
async function selectOption(label: string, value: string) {
  const input = control(label)
  await act(async () => { input.value = value; input.dispatchEvent(new Event("change", { bubbles: true })) })
}

it("prefills legacy S3 recovery, checks an older backup without importing and shows optional bucket details", async () => {
  const state = { ...copies, location: bucket, needsAttention: 0, lastUploaded: Date.now(), sizeBytes: 2048, segmentCount: 2, keyFingerprint: "1234-5678-90AB" }
  mocks.copies.mockImplementation(async (_, request) => {
    if (request.action === "history") return { ...state, history: { destination: bucket, entries: [latest, older] } }
    if (request.action === "recover" && request.verifyOnly) return { ...state, verifiedCopy: { backupId: request.backup, count: 15 } }
    if (request.action === "inspect") return { ...state, bucketStatus: { versioning: "enabled", expiresAt: Date.now() } }
    return state
  })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  expect(container.textContent).toContain("1234-5678-90AB")
  expect(container.textContent).toContain("2.0 KB")
  await click("Check bucket settings")
  expect(container.textContent).toContain("Bucket versioning · Enabled")
  expect(container.textContent).toContain("Object Lock · Unavailable")
  expect(container.textContent).toContain("Catalog expires")
  await click("Recover a backup")
  expect(control("Bucket").value).toBe(bucket.bucket)
  expect(control("Region").value).toBe(bucket.region)
  expect(control("AWS account ID").value).toBe(bucket.owner)
  expect(control("Object prefix").value).toBe(bucket.prefix)
  expect(control("Recovery file").value).toBe(latest.catalog)
  await selectOption("Backup", older.catalog)
  expect(control("Recovery file").value).toBe(older.catalog)
  await click("Verify recoverability")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "recover", name: older.catalog, backup: older.backupId, verifyOnly: true })
  expect(container.textContent).toContain("Verified " + older.backupId + " · 15 snapshots. Nothing was imported.")
  await selectOption("Backup", latest.catalog)
  expect(container.textContent).not.toContain("Nothing was imported")
  await click("Review and import locally")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "recover", name: latest.catalog, backup: latest.backupId, verifyOnly: false })
  await click("Recover a backup")
  await click("Change destination")
  await click("Amazon S3")
  expect(control("Copy format").value).toBe("encrypted")
})

it("defaults new S3 destinations to encryption and warns on explicit JSON opt-in", async () => {
  mocks.copies.mockResolvedValue({ pending: 0, failed: 0 })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  await click("Amazon S3")
  expect(control("Copy format").value).toBe("encrypted")
  expect(container.textContent).not.toContain("can see sensitive settings")
  await selectOption("Copy format", "json")
  expect(container.textContent).toContain("can see sensitive settings")
})

it("uses a saved JSON index without enrollment and clears verification when a file picker is cancelled", async () => {
  const state = { pending: 0, failed: 0 }
  const entry = { ...latest, catalog: "d".repeat(64) + ".json" }
  const destination = { ...bucket, format: "json" }
  mocks.copies.mockImplementation(async (_, request) => {
    if (request.action === "openIndex") return { ...state, history: { destination, entries: [entry] } }
    if (request.action === "recover") return { ...state, verifiedCopy: { backupId: request.backup, count: 12 } }
    return state
  })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  await click("Recover a backup")
  await click("Import recovery index…")
  expect(control("Bucket").value).toBe(bucket.bucket)
  expect(control("Recovery file").value).toBe(entry.catalog)
  expect(container.textContent).toContain("Only use JSON copies from a trusted source")
  await click("Verify recoverability")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "recover", name: entry.catalog, backup: entry.backupId, source: destination, verifyOnly: true })
  expect(container.textContent).toContain("Nothing was imported")
  await selectOption("Source", "disk")
  await click("Verify recoverability")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "file", verifyOnly: true })
  expect(container.textContent).not.toContain("Nothing was imported")
  expect(mocks.copies).not.toHaveBeenCalledWith("tenant", expect.objectContaining({ action: "s3" }))
})

it("shows the readable S3 warning in the administrator configuration section", async () => {
  await connect("administrator", { copies: { ...copies, location: { ...bucket, format: "json" } } })
  expect(container.textContent).not.toContain("can see sensitive settings")
  await click("Configuration")
  expect(container.textContent).toContain("can see sensitive settings")
})

it("lets a raw export viewer recover copies without editing or inspecting the bucket", async () => {
  const rights = effectiveRights([{ sid, role: "viewer", workloads: WORKLOADS, sensitive: ["raw.export"] }], [sid])
  Object.defineProperty(window, "tenuvault", { configurable: true, value: { backups: {
    effectiveAccess: async () => ({ governed: true, available: true, mode: "roles", rights }), onAccessChanged: () => () => {},
  } } })
  mocks.copies.mockResolvedValue({ ...copies, location: bucket })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  expect(container.textContent).not.toContain("Check bucket settings")
  expect(container.textContent).not.toContain("Change destination")
  await click("Save recovery index…")
  await click("Recover a backup")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "history" })
  expect(container.textContent).toContain("Import recovery index")
})

it.each(["Access", "Schedule", "Notifications"])("preserves the %s draft through an outage and reconnect", async section => {
  await connect("administrator")
  await click(section)
  if (section === "Access") await click("Add assignment")
  if (section === "Notifications") await click("Add channel")
  const input = container.querySelector<HTMLInputElement>(section === "Schedule" ? 'input[type="time"]' : "form input")!
  const value = section === "Schedule" ? "03:30" : section === "Access" ? "Contoso" : "https://alerts.example.org/channel"
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  if (section === "Notifications") {
    mocks.saveChannels.mockRejectedValueOnce(new Error(SERVICE_BUSY))
    await click("Replace all channels")
    expect(mocks.saveChannels).toHaveBeenCalledWith("tenant", [expect.objectContaining({ url: value })])
    expect(input.value).toBe(value)
  }
  mocks.managed.mockRejectedValueOnce(new Error("Cannot reach"))
  await click("Reload shared settings")
  expect(input.isConnected).toBe(true)
  expect(input.matches(":disabled")).toBe(true)
  await click("Reload shared settings")
  expect(input.isConnected).toBe(true)
  expect(input.matches(":disabled")).toBe(false)
  expect(input.value).toBe(value)
})

it("keeps a disabled notification draft when effective access temporarily cannot be read", async () => {
  const rights = effectiveRights([{ sid, role: "administrator", workloads: WORKLOADS }], [sid])
  const effectiveAccess = vi.fn().mockResolvedValue({ governed: true, available: true, mode: "roles", rights })
  let changed: (id: string) => void
  Object.defineProperty(window, "tenuvault", { configurable: true, value: { backups: {
    effectiveAccess, onAccessChanged: (fn: typeof changed) => { changed = fn; return () => {} },
  } } })
  await connect("administrator")
  await click("Notifications")
  await click("Add channel")
  const input = container.querySelector<HTMLInputElement>('input[type="password"]')!
  input.value = "https://alerts.example.org/channel"
  effectiveAccess.mockRejectedValueOnce(new Error("offline"))
  await act(async () => changed("tenant"))
  expect(input.isConnected && input.matches(":disabled")).toBe(true)
  await act(async () => changed("tenant"))
  expect(input.isConnected && input.matches(":enabled")).toBe(true)
  expect(input.value).toBe("https://alerts.example.org/channel")
})

it("keeps configuration available to a scoped administrator without letting them reschedule a broader policy", async () => {
  await connect("administrator", { rights: effectiveRights([{ sid, role: "administrator", workloads: ["intune"] }], [sid]) })
  expect(buttons()).toContain("Configuration")
  expect(buttons()).not.toContain("Schedule")
})

it.each(["community", null, "pro", "msp"])("keeps recovery available and gates sending by this tenant's plan (%s)", async plan => {
  const canSend = plan === "pro" || plan === "msp"
  mocks.license.mockReturnValue({ status: { plan: "msp", tenants: [
    { tenantId: "tenant", plan, entitled: canSend },
    { tenantId: "another", plan: "msp", entitled: true },
  ] } })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  const buttons = [...container.querySelectorAll("button")]
  expect(buttons.find(b => b.textContent === "Retry now")?.disabled).toBe(!canSend)
  expect(buttons.some(b => b.textContent === "Amazon S3")).toBe(canSend)
  expect(container.textContent?.includes("requires Pro or Enterprise for this tenant")).toBe(!canSend)
  expect(buttons.find(b => b.textContent === "Save recovery index…")?.disabled).toBe(false)
  expect(buttons.find(b => b.textContent === "Discard pending and stop…")?.disabled).toBe(false)
  await click("Recover a backup")
  expect(container.textContent).toContain("Selected backup captured")
})

it("scopes desktop actions independently and preserves saved JSON when editing a dual destination", async () => {
  const s3 = { ...copies, location: { ...bucket, format: "json" }, destinationId: "s3-id", needsAttention: 0, lastObject: "c".repeat(64) + ".json" }
  const folder = { ...copies, destinationId: "folder-id" }
  mocks.copies.mockResolvedValue({ pending: 0, failed: 0, needsAttention: 1, destinations: [folder, s3] })
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  expect(container.textContent).toContain("s3://example-archive/samples")
  await click("Retry now")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "retry", destinationId: "folder-id" })
  const second = async (label: string) => {
    const buttons = [...container.querySelectorAll("button")].filter(b => b.textContent === label)
    expect(buttons).toHaveLength(2)
    await act(async () => buttons[1]!.click())
  }
  await second("Save recovery index…")
  expect(mocks.copies).toHaveBeenCalledWith("tenant", { action: "index", destinationId: "s3-id" })
  await second("Change destination")
  await click("Amazon S3")
  expect(control("Copy format").value).toBe("json")
  expect(container.textContent).toContain("can see sensitive settings")
})

it("selects both service folders and S3 and routes each recovery index to the right destination", async () => {
  const folder = { ...copies, destinationId: "folder-id" }
  const share = { ...copies, location: { kind: "folder", root: "//fileserver/backups" }, destinationId: "share-id" }
  const s3 = { ...copies, location: bucket, needsAttention: 0, destinationId: "s3-id" }
  const result = { ...service, secondaryId: "folder-id", copies: { pending: 0, failed: 0, destinations: [folder, s3, share] },
    policy: { ...service.policy, secondaryId: "folder-id" } }
  mocks.managed.mockImplementation(async (_, request) => ({ ...result, policy: request.policy ?? result.policy }))
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  const labels = [...container.querySelectorAll("label")].filter(label => label.textContent?.includes("administrator-approved"))
  expect(labels).toHaveLength(3)
  expect(labels[0]!.querySelector("input")!.checked).toBe(true)
  await act(async () => labels[1]!.querySelector("input")!.click())
  await act(async () => labels[2]!.querySelector("input")!.click())
  await click("Save shared settings")
  expect(mocks.managed).toHaveBeenCalledWith("tenant", expect.objectContaining({ action: "save",
    policy: expect.objectContaining({ secondaryId: "folder-id", additionalId: "s3-id", thirdId: "share-id" }) }))
  expect(labels.every(label => label.querySelector("input")!.checked)).toBe(true)
  await act(async () => labels[0]!.querySelector("input")!.click())
  await click("Save shared settings")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", expect.objectContaining({ action: "save",
    policy: expect.objectContaining({ secondaryId: "s3-id", additionalId: "share-id", thirdId: undefined }) }))
  for (const [label, destinationId] of [["Example", "folder-id"], ["s3://example-archive/samples", "s3-id"], ["//fileserver/backups", "share-id"]]) {
    const group = container.querySelector('[role="group"][aria-label="' + label + '"]')!
    const button = [...group.querySelectorAll("button")].find(element => element.textContent === "Save service recovery index…")!
    await act(async () => button.click())
    expect(mocks.managed).toHaveBeenLastCalledWith("tenant", { action: "index", destinationId })
  }
})

it("starts recovery from a source tenant ID with no connection and drops the imported index when the ID changes", async () => {
  const { OfflineCopyRecovery } = await import("../../src/renderer/components/CopyRecovery")
  const id = "11111111-2222-3333-4444-555555555555"
  mocks.copies.mockImplementation(async (_, request) => request.action === "openIndex"
    ? { history: { destination: bucket, entries: [latest] } }
    : request.verifyOnly ? { verifiedCopy: { backupId: request.backup, count: 3 } } : { importedCopy: request.backup })
  await act(async () => root.render(createElement(OfflineCopyRecovery)))
  const enter = async (text: string) => {
    const input = control("Source tenant ID")
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  await enter("wrong")
  expect(container.textContent).not.toContain("Verify recoverability")
  expect(mocks.copies).not.toHaveBeenCalled()
  await enter(id)
  await click("Import recovery index…")
  await click("Verify recoverability")
  expect(container.textContent).toContain("Nothing was imported")
  await click("Review and import locally")
  expect(container.textContent).toContain("Imported " + latest.backupId)
  expect(mocks.copies).toHaveBeenCalledWith(id, { action: "recover", name: latest.catalog, backup: latest.backupId,
    source: { ...bucket, format: "encrypted" }, offline: true, verifyOnly: true })
  expect(mocks.copies.mock.calls.every(([tenant, request]) => tenant === id && request.offline && !request.destinationId)).toBe(true)
  await enter("22222222-2222-3333-4444-555555555555")
  expect(control("Recovery file").value).toBe("")
  expect(container.textContent).not.toContain(latest.backupId)
})
