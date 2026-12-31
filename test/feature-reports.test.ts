import { describe, expect, it, vi } from "vitest"
import { afterScheduledBackup, alertOnBackupComparison, MAX_AUDIT_PAGES, MAX_REPORTS, readAudit, retentionStart, routes } from "../src/main/features/reports"
import { routes as notificationRoutes } from "../src/main/features/notifications"
import { outboxOf, saveAuditWatch } from "../src/main/features/notifications/service"
import { DOMAINS } from "../src/main/features/domains"
import type { Drift, DriftResult } from "../src/shared/intune/drift"
import { fillText, setSpeaker } from "../src/shared/localize"
import { call, fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"

const PATH = "/api/reports"
const PDF = Buffer.from("%PDF-1.7 fake report")

function driftResult(comparison = "backup-2026-11-06-020000"): DriftResult {
  const drift = {
    id: "d1", tenant: "", tenantId: "", severity: "warning", type: "Settings Catalog policy", configName: "Defender", configId: "p-1", changeType: "modified",
    detectedAt: "", fromBackup: "backup-2026-11-05-020000", toBackup: comparison, description: "", impact: "", affectedPolicies: 1, affectedDevices: 0,
    backupFile: "ConfigurationPolicies/Defender.json", changes: [{ field: "passwordMinimumLength", oldValue: 8, newValue: 12 }],
  } as Drift
  return {
    drifts: [drift],
    summary: { total: 1, critical: 0, warning: 1, info: 0, added: 0, modified: 1, deleted: 0, affectedTenants: 1 },
    lastScan: "2026-11-06T07:00:00Z",
    backupsAnalyzed: 2,
    baseline: { id: "backup-2026-11-05-020000", timestamp: "2026-11-05T02:00:00.000Z", trigger: "scheduled", status: "Success" },
    comparison: { id: comparison, timestamp: "2026-11-06T02:00:00.000Z", trigger: "scheduled", status: "Success" },
    warnings: [],
    stats: { compared: 1, unchanged: 10 },
  }
}

const auditRaw = (id: string, at: string, resourceId: string, who = "admin@contoso.test") => ({
  id, activityDateTime: at, activity: "Patch DeviceManagementConfigurationPolicy", activityOperationType: "Patch", activityResult: "Success", category: "DeviceConfiguration",
  actor: { userPrincipalName: who }, resources: [{ displayName: resourceId, resourceId }],
})

function world(options: { drift?: DriftResult | { status: number; error: string }; auditStatus?: number; pdf?: Buffer; mailStatus?: number; inventoryPages?: unknown[]; now?: () => Date; auditPages?: Array<unknown[] | Error> } = {}) {
  const apiCalls: Array<{ path: string; body: Record<string, unknown> | undefined }> = []
  const graphCalls: Array<{ method: string; path: string; body: any }> = []
  const deps = fakeDeps({
    plans: { [TENANT_A]: "pro", [TENANT_B]: "community" },
    now: options.now ?? (() => new Date("2026-11-06T07:05:00Z")),
    api: async (path, _tenant, body) => {
      apiCalls.push({ path, body })
      if (path === "/api/large-backup-page" && options.inventoryPages) {
        const page = options.inventoryPages.shift()
        return page instanceof Error ? Response.json({ error: page.message }, { status: 400 }) : Response.json(page)
      }
      const drift = options.drift ?? driftResult()
      if ("error" in drift) return Response.json({ error: drift.error }, { status: drift.status })
      return Response.json(drift)
    },
    graph: (() => async (method: string, path: string, body?: unknown) => {
      graphCalls.push({ method, path, body })
      if (path.startsWith("deviceManagement/auditEvents")) {
        if (options.auditPages) {
          const index = Number(/skiptoken=(\d+)/.exec(path)?.[1] ?? 0)
          const page = options.auditPages[index]!
          if (page instanceof Error) return { status: 500, body: { error: { message: page.message } } }
          return { status: 200, body: { value: page, ...(index + 1 < options.auditPages.length ? { "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=${index + 1}` } : {}) } }
        }
        if (options.auditStatus) return { status: options.auditStatus, body: { error: { message: "Forbidden" } } }
        return { status: 200, body: { value: [{ id: "a1", activityDateTime: "2026-11-05T10:00:00Z", activity: "Patch DeviceManagementConfigurationPolicy", activityOperationType: "Patch", activityResult: "Success", category: "DeviceConfiguration", actor: { userPrincipalName: "admin@contoso.test" }, resources: [{ displayName: "Defender", resourceId: "p-1" }] }] } }
      }
      if (path === "me/sendMail") return { status: options.mailStatus ?? 202, body: options.mailStatus ? { error: { message: "Access denied" } } : {} }
      return { status: 404, body: {} }
    }) as never,
    printPdf: async () => new Uint8Array(options.pdf ?? PDF),
  })
  return { deps, routes: routes(deps), apiCalls, graphCalls }
}

async function generate(w: ReturnType<typeof world>, body: Record<string, unknown> = {}) {
  const response = await call(w.routes, PATH, { tenantId: TENANT_A, action: "generate", ...body })
  expect(response.status, JSON.stringify(response.body)).toBe(200)
  return response.body.report as { id: string; counts: Record<string, number> }
}

describe("change reports route", () => {
  it("exports the PDF in the interface language and stores and emails the report in English", async () => {
    const w = world()
    const printed: string[] = []
    w.deps.printPdf = async (html) => { printed.push(html); return new Uint8Array(PDF) }
    setSpeaker((text, values) => `[${fillText(text, values)}]`, "de")
    try {
      const { id } = await generate(w)
      const stored = w.deps.records.list<{ title: string; summary: string }>(DOMAINS.changeReports, TENANT_A)[0]!
      expect(stored.title).toMatch(/^Changes in .+, 5 Nov 2026 to 6 Nov 2026$/)
      expect(stored.summary).toBe("1 changed; 1 of 1 with matching audit events.")
      expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-export", reportId: id, format: "pdf" })).status).toBe(200)
      expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: id, recipients: [{ type: "address", address: "team@contoso.test" }] })).status).toBe(200)
      expect(printed[0]).toContain('<html lang="de">')
      expect(printed[0]).toContain("[Change report]")
      expect(printed[1]).toContain('<html lang="en">')
      expect(printed[1]).not.toContain("[Change report]")
      const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body.message
      expect(mail.subject).toContain("5 Nov 2026 to 6 Nov 2026")
      expect(mail.body.content).not.toContain("[")
    } finally {
      setSpeaker(null)
    }
  })

  it("compares the backups with documented items, reads the audit window and stores the report", async () => {
    const w = world()
    const report = await generate(w, { baseline: "backup-2026-11-05-020000", comparison: "backup-2026-11-06-020000" })
    expect(w.apiCalls).toEqual([{ path: "/api/detect-drifts", body: { baseline: "backup-2026-11-05-020000", comparison: "backup-2026-11-06-020000", documentItems: true } }])
    const audit = decodeURIComponent(w.graphCalls[0]!.path)
    expect(audit).toContain("activityDateTime gt 2026-11-05T02:00:00.000Z and activityDateTime le 2026-11-06T02:00:00.000Z")
    // No Conditional Access item, so the Entra log (an optional permission) is not read.
    expect(w.graphCalls.some((entry) => entry.path.startsWith("auditLogs/"))).toBe(false)
    expect(report.counts).toMatchObject({ modified: 1, attributed: 1 })
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.reports).toHaveLength(1)
    const full = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })
    expect(full.body.report.items[0].activity[0]).toMatchObject({ who: "admin@contoso.test", change: "updated" })
    expect(full.body.report.items[0].settings[0]).toMatchObject({ name: "Password minimum length", before: "8", after: "12" })
  })

  it("asks for both backups or neither", async () => {
    const w = world()
    const response = await call(w.routes, PATH, { tenantId: TENANT_A, action: "generate", baseline: "backup-2026-11-05-020000" })
    expect(response.status).toBe(400)
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "generate", baseline: "../etc", comparison: "backup-2026-11-06-020000" })).status).toBe(400)
  })

  it("passes on why the backups could not be compared", async () => {
    const w = world({ drift: { status: 409, error: "Drift comparison needs two complete backups." } })
    const response = await call(w.routes, PATH, { tenantId: TENANT_A, action: "generate" })
    expect(response).toEqual({ status: 409, body: { error: "Drift comparison needs two complete backups." } })
  })

  it("says when the Conditional Access audit log was cut short at the page limit", async () => {
    const entra = (index: number) => ({ id: `x${index}`, activityDateTime: "2026-11-05T10:00:00Z", activityDisplayName: "Update conditional access policy", operationType: "Update", result: "success", loggedByService: "Conditional Access", targetResources: [{ id: "ca-1", displayName: "CA001" }] })
    let entraPages = 0
    const deps = fakeDeps({
      graph: (() => async (_method: string, path: string) => {
        if (!path.startsWith("auditLogs/")) return { status: 200, body: { value: [] } }
        entraPages++
        return { status: 200, body: { value: [entra(entraPages)], "@odata.nextLink": `https://graph.microsoft.com/v1.0/auditLogs/directoryAudits?$skiptoken=${entraPages}` } }
      }) as never,
    })
    const drift = driftResult()
    drift.drifts[0]!.type = "Conditional Access policies"
    const audit = await readAudit(deps, TENANT_A, drift)
    expect(entraPages).toBe(MAX_AUDIT_PAGES)
    expect(audit).toMatchObject({ incomplete: true, note: "The Conditional Access audit log was not read to the end of this window, so some changes may have no actors." })
    expect("changes" in audit && audit.changes).toHaveLength(MAX_AUDIT_PAGES)
  })

  it("keeps the events already read when a later audit page fails, and says the log is incomplete", async () => {
    const w = world({ auditPages: [[auditRaw("a1", "2026-11-05T10:00:00Z", "p-1")], new Error("Service unavailable")] })
    const report = await generate(w)
    const full = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })
    expect(full.body.report.items[0].activity).toHaveLength(1)
    expect(full.body.report.items[0].activity[0].who).toBe("admin@contoso.test")
    expect(full.body.report.audit).toMatchObject({ status: "included", incomplete: true })
    expect(full.body.report.audit.note).toContain("The Intune audit log could not be read: Service unavailable")
    expect(full.body.report.audit.note).toContain("events read before that are kept")
    // Nothing read before the failure still means the whole log is unavailable.
    const none = world({ auditPages: [new Error("Service unavailable")] })
    const bare = await generate(none)
    expect((await call(none.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: bare.id })).body.report.audit.status).toBe("unavailable")
  })

  it("keeps every audit event that matches an item on a busy tenant and caps only the other activity", async () => {
    const pages = Array.from({ length: 14 }, (_, page) => Array.from({ length: 200 }, (_, index) => auditRaw(`o${page}-${index}`, "2026-11-05T09:00:00Z", `other-${page}-${index}`, "other@contoso.test")))
    // The matching events come last in Graph's unordered pages and are the newest ones.
    pages[13]!.push(auditRaw("m1", "2026-11-05T20:00:00Z", "p-1", "first@contoso.test"), auditRaw("m2", "2026-11-06T01:00:00Z", "p-1", "last@contoso.test"))
    const w = world({ auditPages: pages })
    const report = await generate(w)
    const full = (await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })).body.report
    expect(full.items[0].activity.map((event: { who: string }) => event.who)).toEqual(["first@contoso.test", "last@contoso.test"])
    expect(full.otherActivity).toHaveLength(100)
    expect(full.moreActivity).toBe(2800 - 100)
    expect(full.audit.incomplete).toBeUndefined()
  })

  it("reads the audit log without ordering and follows empty pages to the events, as Graph pages through its partitions", async () => {
    const paths: string[] = []
    const deps = fakeDeps({
      graph: (() => async (_method: string, path: string) => {
        paths.push(path)
        const page = paths.length
        if (page < 35) return { status: 200, body: { value: [], "@odata.nextLink": `https://graph.microsoft.com/beta/deviceManagement/auditEvents?$skiptoken=${page}` } }
        return { status: 200, body: { value: [{ id: "a1", activityDateTime: "2026-11-05T10:00:00Z", activity: "Patch", activityOperationType: "Patch", activityResult: "Success", actor: { userPrincipalName: "admin@contoso.test" }, resources: [{ displayName: "Defender", resourceId: "p-1" }] }] } }
      }) as never,
    })
    const audit = await readAudit(deps, TENANT_A, driftResult())
    expect(decodeURIComponent(paths[0]!)).not.toContain("$orderby")
    expect(paths).toHaveLength(35)
    expect(audit).toMatchObject({ note: null })
    expect("changes" in audit && audit.changes.map((change) => change.resourceId)).toEqual(["p-1"])
  })

  it("reads Conditional Access changes Entra still keeps when the window starts before its retention", async () => {
    const filters: string[] = []
    const deps = fakeDeps({
      graph: (() => async (_method: string, path: string) => {
        if (!path.startsWith("auditLogs/")) return { status: 200, body: { value: [] } }
        const filter = decodeURIComponent(path)
        filters.push(filter)
        if (filter.includes("gt 2026-11-05T02:00:00.000Z")) return { status: 400, body: { error: { code: "UnknownError", message: "Specified argument was out of the range of valid values. (Parameter 'Minimum allowed time for activityDateTime is 11/5/2026 12:00:00 PM')" } } }
        return { status: 200, body: { value: [] } }
      }) as never,
    })
    const drift = driftResult()
    drift.drifts[0]!.type = "Conditional Access policies"
    const audit = await readAudit(deps, TENANT_A, drift)
    expect(filters[1]).toContain("activityDateTime gt 2026-11-05T12:00:00.000Z and activityDateTime le 2026-11-06T02:00:00.000Z")
    expect(audit).toMatchObject({ note: "Entra keeps Conditional Access audit events only since 2026-11-05, so earlier Conditional Access changes have no actors." })
    expect(retentionStart("Minimum allowed time for activityDateTime is 10/6/2026 12:00:00 AM")).toBe("2026-10-06T00:00:00.000Z")
    expect(retentionStart("Minimum allowed time for activityDateTime is 10/6/2026 12:00:00\u202FAM")).toBe("2026-10-06T00:00:00.000Z")
    expect(retentionStart("Something else")).toBeNull()
  })

  it("turns a throttled audit read with a raw proxy error into one plain sentence", async () => {
    const deps = fakeDeps({
      graph: (() => async () => ({ status: 429, body: { error: { message: `{ "_version": 3, "Message": "An error has occurred - Operation ID: 00000000 - Url: https://proxy.example.test/StatelessAuditingFEService/tenant-id/deviceManagement/auditEvents?$filter=activityDateTime", "RetryAfter": null }` } } })) as never,
    })
    const audit = await readAudit(deps, TENANT_A, driftResult())
    expect(audit).toEqual({ error: "The Intune audit log could not be read: Microsoft Graph throttled the request (429). Generate the report again in a few minutes." })
  })

  it("keeps the report without actors when the audit log is closed", async () => {
    const w = world({ auditStatus: 403 })
    const report = await generate(w)
    const full = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })
    expect(full.body.report.audit.status).toBe("unavailable")
    expect(full.body.report.audit.note).toMatch(/403/)
  })

  it("exports PDF, Markdown and JSON", async () => {
    const w = world()
    const report = await generate(w)
    const pdf = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-export", reportId: report.id, format: "pdf" })
    expect(pdf.body).toMatchObject({ fileName: "change-report-tenant-1111-2026-11-06.pdf", encoding: "base64" })
    expect(Buffer.from(pdf.body.data, "base64").subarray(0, 5).toString()).toBe("%PDF-")
    const markdown = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-export", reportId: report.id, format: "markdown" })
    expect(markdown.body.data).toContain("# Changes in Tenant 1111")
    const json = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-export", reportId: report.id, format: "json" })
    expect(JSON.parse(json.body.data).schemaVersion).toBe(1)
  })

  it("keeps legacy and named read coverage in the email, PDF input, Markdown and JSON report", async () => {
    const w = world({ drift: { ...driftResult(), legacyReadFailure: true, unknownTypes: ["CompliancePolicies"] } })
    const print = vi.fn(async (_html: string) => new Uint8Array(PDF))
    w.deps.printPdf = print
    const report = await generate(w)
    const exportReport = (format: string) => call(w.routes, PATH, { tenantId: TENANT_A, action: "get-export", reportId: report.id, format })
    expect((await exportReport("pdf")).status).toBe(200)
    const legacy = "An older backup recorded a read failure without identifying the type."
    const named = "Types not compared: Compliance Policies."
    const markdown = (await exportReport("markdown")).body.data
    for (const output of [print.mock.calls[0]?.[0], markdown]) {
      expect(output).toContain(legacy)
      expect(output).toContain(named)
    }
    expect(JSON.parse((await exportReport("json")).body.data).comparison).toMatchObject({ unknownTypes: ["CompliancePolicies"], legacyReadFailure: true })
    const sent = await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id, recipients: [{ type: "address", address: "ops@contoso.test" }] })
    expect(sent.status).toBe(200)
    const mail = w.graphCalls.find(entry => entry.path === "me/sendMail")
    expect(mail?.body.message.body.content).toContain(legacy)
    expect(mail?.body.message.body.content).toMatch(/<b[^>]*>Types not compared<\/b>|<[^>]*>Types not compared<\//)
  })

  it("sends the report with the PDF attached and records the send", async () => {
    const w = world()
    const report = await generate(w)
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })).status).toBe(400)
    const saved = await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    expect(saved.body.settings.recipients).toEqual([{ type: "address", address: "auditor@fabrikam.test" }])
    const sent = await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    expect(sent.status).toBe(200)
    const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body
    expect(mail.message.toRecipients).toEqual([{ emailAddress: { address: "auditor@fabrikam.test" } }])
    // A warning prefix only for deletions or critical changes.
    expect(mail.message.subject).toBe("TenuVault: Changes in Tenant 1111, 5 Nov 2026 to 6 Nov 2026")
    expect(mail.message.attachments[0]).toMatchObject({ name: "change-report-tenant-1111-2026-11-06.pdf", contentType: "application/pdf" })
    expect(Buffer.from(mail.message.attachments[0].contentBytes, "base64").equals(PDF)).toBe(true)
    // The send is recorded in the tenant's audit log through the app's audit route.
    expect(w.apiCalls.find((entry) => entry.path === "/api/audit/log")?.body).toMatchObject({ logEntry: { eventType: "REPORT_SENT", action: "Send change report", details: { recipients: 1, attachment: "pdf", automatic: false } } })
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.reports[0].lastSend).toMatchObject({ ok: true, recipients: 1, attachment: "pdf" })
  })

  it("attaches Markdown instead of a PDF too large for one request", async () => {
    const w = world({ pdf: Buffer.concat([PDF, Buffer.alloc(3_000_000)]) })
    const report = await generate(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body
    expect(mail.message.attachments[0].name).toMatch(/\.md$/)
    expect(mail.message.body.content).toContain("The PDF was too large to attach")
  })

  it("says the PDF could not be created, without the error text, when printing fails", async () => {
    const w = world()
    w.deps.printPdf = async () => { throw new Error("ENOENT /tmp/tenuvault-report-abc/report.html") }
    const report = await generate(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body
    expect(mail.message.attachments[0].name).toMatch(/\.md$/)
    expect(mail.message.body.content).toContain("The PDF could not be created, so the report is attached as Markdown.")
    expect(mail.message.body.content).not.toContain("ENOENT")
  })

  it("applies the current values and actors settings when a stored report is sent", async () => {
    const w = world()
    const html: string[] = []
    w.deps.printPdf = async (document) => { html.push(document); return new Uint8Array(PDF) }
    const report = await generate(w)
    const stored = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })
    expect(stored.body.report).toMatchObject({ values: true, audit: { actors: true } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    // Switched off after the report was generated with both on.
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", includeValues: false, includeActors: false })
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })).status).toBe(200)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", attachment: "markdown" })
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })).status).toBe(200)

    const mails = w.graphCalls.filter((entry) => entry.path === "me/sendMail").map((entry) => entry.body.message)
    const markdown = Buffer.from(mails[1].attachments[0].contentBytes, "base64").toString("utf8")
    for (const output of [html[0]!, markdown, mails[0].body.content, mails[1].body.content]) {
      expect(output).not.toContain("admin@contoso.test")
      expect(output).not.toMatch(/Password minimum length[^\n]*(?:\b12\b)/)
    }
    expect(markdown).toContain("Setting values are left out of this report.")
    expect(markdown).toContain("Password minimum length")
    // The stored report keeps what was recorded, so switching the settings back on sends it in full again.
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: report.id })).body.report.items[0].activity[0].who).toBe("admin@contoso.test")
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", includeValues: true, includeActors: true })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    const again = Buffer.from(w.graphCalls.filter((entry) => entry.path === "me/sendMail").at(-1)!.body.message.attachments[0].contentBytes, "base64").toString("utf8")
    expect(again).toContain("admin@contoso.test")
  })

  it("never sends more than the report was generated with", async () => {
    const w = world()
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", includeValues: false, includeActors: false, attachment: "markdown", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    const report = await generate(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", includeValues: true, includeActors: true })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    const markdown = Buffer.from(w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body.message.attachments[0].contentBytes, "base64").toString("utf8")
    expect(markdown).not.toContain("admin@contoso.test")
    expect(markdown).toContain("Setting values are left out of this report.")
  })

  it("attaches Markdown with an accurate note when no PDF renderer exists, as in headless runs", async () => {
    const w = world()
    w.deps.printPdf = undefined
    const report = await generate(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    const sent = await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    expect(sent.body.send).toMatchObject({ ok: true, attachment: "markdown" })
    const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body
    expect(mail.message.attachments[0].name).toMatch(/\.md$/)
    expect(mail.message.body.content).toContain("PDF rendering is not available in headless runs, so the report is attached as Markdown.")
    expect(mail.message.body.content).not.toContain("could not be created")
  })

  it("reports a failed send without hiding it", async () => {
    const w = world({ mailStatus: 403 })
    const report = await generate(w)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    const sent = await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: report.id })
    expect(sent.status).toBe(502)
    expect(sent.body.error).toMatch(/403: Access denied/)
  })

  it("validates settings", async () => {
    const w = world()
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", recipients: [{ type: "address", address: "not an address" }] })).status).toBe(400)
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", attachment: "docx" })).status).toBe(400)
    const saved = await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, includeValues: false, attachment: "markdown" })
    expect(saved.body.settings).toMatchObject({ afterScheduledBackup: true, includeValues: false, includeActors: true, attachment: "markdown", skipEmpty: true })
  })

  it("keeps the newest reports only", async () => {
    const w = world()
    for (let index = 0; index < MAX_REPORTS + 2; index++) await generate(w)
    expect(w.deps.records.list(DOMAINS.changeReports, TENANT_A)).toHaveLength(MAX_REPORTS)
  })

  it("drops the oldest report by age even when a newer send updated it", async () => {
    let clock = Date.parse("2026-11-06T07:00:00Z")
    const w = world({ now: () => new Date(clock) })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", attachment: "markdown", recipients: [{ type: "address", address: "auditor@fabrikam.test" }] })
    const ids: string[] = []
    for (let index = 0; index < MAX_REPORTS; index++) {
      clock += 60_000
      ids.push((await generate(w)).id)
    }
    // Sending the oldest report updates it, which is not a reason to keep it over newer ones.
    clock += 60_000
    expect((await call(w.routes, PATH, { tenantId: TENANT_A, action: "send", reportId: ids[0] })).status).toBe(200)
    clock += 60_000
    const newest = (await generate(w)).id
    const kept = w.deps.records.list(DOMAINS.changeReports, TENANT_A).map((record) => record.id)
    expect(kept).toHaveLength(MAX_REPORTS)
    expect(kept).not.toContain(ids[0])
    expect(kept).toContain(ids[1])
    expect(kept).toContain(newest)
  })

  it("needs Pro to generate, while stored reports stay readable", async () => {
    const w = world()
    const generated = await call(w.routes, PATH, { tenantId: TENANT_B, action: "generate" })
    expect(generated.status).toBe(402)
    expect(generated.body.upgrade).toBe("changeReports")
    expect((await call(w.routes, PATH, { tenantId: TENANT_B, action: "get-status" })).status).toBe(200)
  })
})

describe("reports after scheduled backups", () => {
  const recipients = [{ type: "address", address: "auditor@fabrikam.test" }]

  it("does nothing unless the tenant asked for it", async () => {
    const w = world()
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    expect(w.apiCalls).toHaveLength(0)
  })

  it("reports and sends once per backup", async () => {
    const w = world()
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    expect(w.apiCalls.filter((entry) => entry.path === "/api/detect-drifts")).toHaveLength(1)
    expect(w.graphCalls.filter((entry) => entry.path === "me/sendMail")).toHaveLength(1)
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic).toMatchObject({ outcome: "sent", backup: "backup-2026-11-06-020000" })
    expect(status.body.reports[0]).toMatchObject({ trigger: "scheduled", lastSend: { ok: true, automatic: true } })
  })

  it("compares exactly the scheduled backup with the complete backup before it", async () => {
    const w = world()
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    expect(w.apiCalls[0]).toEqual({ path: "/api/detect-drifts", body: { comparison: "backup-2026-11-06-020000", documentItems: true } })
  })

  it("skips a backup that completed with warnings, without saving or sending a report", async () => {
    const w = world({ drift: { status: 409, error: "Backup backup-2026-11-06-020000 did not complete without warnings, so it is not compared." } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic).toMatchObject({ outcome: "skipped", message: expect.stringContaining("did not complete without warnings") })
    expect(status.body.reports).toHaveLength(0)
    expect(w.graphCalls.some((entry) => entry.path === "me/sendMail")).toBe(false)
  })

  it("sends and stores nothing when nothing changed and skipEmpty is on", async () => {
    const empty = { ...driftResult(), drifts: [] }
    const w = world({ drift: empty })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic).toMatchObject({ outcome: "skipped", message: "Nothing changed, so no report was saved or sent.", reportId: null })
    expect(status.body.reports).toHaveLength(0)
    expect(w.graphCalls.some((entry) => entry.path === "me/sendMail")).toBe(false)
  })

  it("does not let empty scheduled reports push out stored reports with changes", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    for (let index = 0; index < MAX_REPORTS; index++) await generate(w)
    const before = w.deps.records.list(DOMAINS.changeReports, TENANT_A).map((record) => record.id).sort()
    options.drift = { ...driftResult(), drifts: [] }
    for (let day = 7; day < 12; day++) await afterScheduledBackup(w.deps, TENANT_A, `backup-2026-11-${String(day).padStart(2, "0")}-020000`)
    expect(w.deps.records.list(DOMAINS.changeReports, TENANT_A).map((record) => record.id).sort()).toEqual(before)
  })

  it("still stores an empty scheduled report when skipEmpty is off", async () => {
    const w = world({ drift: { ...driftResult(), drifts: [] } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, skipEmpty: false, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic.outcome).toBe("sent")
    expect(status.body.reports).toHaveLength(1)
  })

  it("sends a scheduled report as Markdown, without a false PDF failure, when no PDF renderer exists", async () => {
    const w = world()
    w.deps.printPdf = undefined
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    const mail = w.graphCalls.find((entry) => entry.path === "me/sendMail")!.body.message
    expect(mail.attachments[0].name).toMatch(/\.md$/)
    expect(mail.body.content).toContain("PDF rendering is not available in headless runs")
    expect(mail.body.content).not.toContain("could not be created")
  })

  it("sends an incomplete scheduled comparison even if it found zero changes", async () => {
    const w = world({ drift: { ...driftResult(), drifts: [], unknownTypes: ["CompliancePolicies"] } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients, skipEmpty: true, attachment: "markdown" })
    await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic.outcome).toBe("sent")
    expect(status.body.reports[0]).toMatchObject({ unchanged: false, summary: expect.stringContaining("Types not compared: Compliance Policies.") })
    expect(w.graphCalls.some(entry => entry.path === "me/sendMail")).toBe(true)
  })

  it("never throws when the outcome itself cannot be recorded", async () => {
    const w = world({ drift: { status: 500, error: "Storage unreachable" } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    const update = w.deps.records.update.bind(w.deps.records)
    w.deps.records.update = (() => { throw new Error("The app store is locked") }) as typeof update
    await expect(afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")).resolves.toBeUndefined()
  })

  it("records a failure instead of throwing", async () => {
    const w = world({ drift: { status: 500, error: "Storage unreachable" } })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await expect(afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-06-020000")).resolves.toBeUndefined()
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic).toMatchObject({ outcome: "failed", message: "Storage unreachable" })
  })
})


describe("inventory change reports after scheduled backups", () => {
  const recipients = [{ type: "address", address: "admin@contoso.test" }]
  it.each([false, true])("counts bounded inventory changes separately with ordinary changes: %s", async mixed => {
    const drift = { ...driftResult(), drifts: mixed ? driftResult().drifts : [], largeFolders: ["Users"], inventoryBackups: { baseline: "backup-large-2026-11-05-020000", comparison: "backup-large-2026-11-06-020000" } }
    const w = world({ drift, inventoryPages: [
      { changes: [{ id: "a", change: "added" }, { id: "b", change: "removed" }], examined: 3, unchanged: 1, next: [2, 2] },
      { changes: [{ id: "c", change: "modified" }], examined: 1, unchanged: 0, next: null },
    ] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, drift.comparison.id)
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    expect(status.body.settings.lastAutomatic.outcome).toBe("sent")
    const full = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: status.body.reports[0].id })
    expect(full.body.report.comparison.inventory).toEqual([{ folder: "Users", status: "complete", added: 1, deleted: 1, modified: 1, unchanged: 1, examined: 4 }])
    expect(full.body.report.items).toHaveLength(mixed ? 1 : 0)
    expect(w.apiCalls.filter(call => call.path === "/api/large-backup-page").map(call => call.body)).toEqual([
      { baseline: drift.inventoryBackups.baseline, backupId: drift.inventoryBackups.comparison, folder: "Users", cursor: [0, 0] },
      { baseline: drift.inventoryBackups.baseline, backupId: drift.inventoryBackups.comparison, folder: "Users", cursor: [2, 2] },
    ])
  })
  async function runEmpty(state: "not-performed" | "incomplete" | "complete") {
    const drift = { ...driftResult(), drifts: [], largeFolders: ["Groups"] }
    const w = world({ drift, inventoryPages: state === "not-performed" ? [new Error("No coverage")] : [
      { changes: [], examined: 1, unchanged: 1, next: state === "complete" ? null : [1, 1] }, new Error("Shard unreadable"),
    ] })
    await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true, recipients })
    await afterScheduledBackup(w.deps, TENANT_A, drift.comparison.id)
    const status = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-status" })
    return { w, status }
  }

  it("skips and does not store an empty scheduled report after a complete inventory comparison", async () => {
    const { status } = await runEmpty("complete")
    expect(status.body.settings.lastAutomatic.outcome).toBe("skipped")
    expect(status.body.reports).toHaveLength(0)
  })

  it.each(["not-performed", "incomplete"] as const)("stores and sends an empty scheduled report after a %s inventory comparison", async state => {
    const { w, status } = await runEmpty(state)
    expect(status.body.settings.lastAutomatic.outcome).toBe("sent")
    const full = await call(w.routes, PATH, { tenantId: TENANT_A, action: "get-report", reportId: status.body.reports[0].id })
    expect(full.body.report.comparison.inventory[0].status).toBe(state)
    expect(status.body.reports[0].unchanged).toBe(false)
  })
})


describe("mass change alerts after backup", () => {
  it("compares the completed backup and queues one alert without saving a report", async () => {
    const w = world()
    const backup = "backup-2026-11-06-020000"
    const notifications = notificationRoutes(w.deps)
    const request = (action: string, body: Record<string, unknown> = {}) =>
      call(notifications, "/api/notifications", { action, tenantId: TENANT_A, ...body })
    const channel = await request("add-channel", { title: "Local", kind: "local", includeActor: false })
    expect(channel.status).toBe(200)
    const rule = { title: "Mass change", eventTypes: ["intune.massChange"], channelIds: [channel.body.channel.id] }
    expect((await request("add-rule", rule)).status).toBe(400)
    const added = await request("add-rule", { ...rule, massChange: { deleted: null, changed: 1, changeTypes: ["updated"] } })
    expect(added.status).toBe(200)
    await alertOnBackupComparison(w.deps, TENANT_A, backup)
    await alertOnBackupComparison(w.deps, TENANT_A, backup)
    expect(w.deps.records.list(DOMAINS.changeReports, TENANT_A)).toEqual([])
    expect(outboxOf(w.deps, TENANT_A).map((entry) => entry.envelope)).toMatchObject([{
      type: "intune.massChange", severity: "critical", items: [{ title: "Defender", detail: "updated" }],
    }])
    expect(w.apiCalls[0]).toEqual({ path: "/api/detect-drifts", body: { comparison: backup, documentItems: false } })
    expect(w.graphCalls).toEqual([])
  })

  it("skips backup mass change alerts when an Azure watcher owns alerts", async () => {
    const w = world()
    const notifications = notificationRoutes(w.deps)
    const request = (action: string, body: Record<string, unknown>) => call(notifications, "/api/notifications", { action, tenantId: TENANT_A, ...body })
    const channel = (await request("add-channel", { title: "Local", kind: "local" })).body.channel
    expect((await request("add-rule", { title: "Mass change", eventTypes: ["intune.massChange"], channelIds: [channel.id], massChange: { deleted: null, changed: 1, changeTypes: ["updated"] } })).status).toBe(200)
    saveAuditWatch(w.deps, TENANT_A, { externalWatcher: true }, { actor: null, reason: "setup" })
    await alertOnBackupComparison(w.deps, TENANT_A, "backup-2026-11-06-020000")
    expect(outboxOf(w.deps, TENANT_A)).toEqual([])
    expect(w.apiCalls).toEqual([])
  })

  it("does not count Entra ID policies as Intune policies", async () => {
    const drift = driftResult()
    const w = world({ drift: { ...drift, drifts: drift.drifts.map((entry) => ({ ...entry, type: "Authentication methods policy" })) } })
    const notifications = notificationRoutes(w.deps)
    const request = (action: string, body: Record<string, unknown>) => call(notifications, "/api/notifications", { action, tenantId: TENANT_A, ...body })
    const channel = (await request("add-channel", { title: "Local", kind: "local" })).body.channel
    await request("add-rule", { title: "Mass change", eventTypes: ["intune.massChange"], channelIds: [channel.id], massChange: { deleted: null, changed: 1, changeTypes: ["updated", "created"] } })
    await alertOnBackupComparison(w.deps, TENANT_A, "backup-2026-11-06-020000")
    expect(outboxOf(w.deps, TENANT_A)).toEqual([])
  })
})

it("publishes scheduled reports only to the admitted view and stops when the comparison loses access", async () => {
  const { AccessGate } = await import("../src/main/managed-backup/gate")
  const { effectiveRights } = await import("../src/shared/managed-access")
  const { ApiHost } = await import("../src/main/api/host")
  const { INTERNAL_API_ORIGIN } = await import("../src/shared/constants")
  const w = world()
  const account = w.deps.tenant(TENANT_A)!.storageAccountName
  let role: "viewer" | "restoreOperator" | "auditor" = "viewer"
  const gate = new AccessGate({ enabled: true, mode: async () => "roles", account: () => account,
    read: async () => ({ mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account,
      rights: effectiveRights([{ sid: TENANT_A, role, workloads: ["intune"] }], [TENANT_A]) } as import("../src/shared/managed-backup").ManagedStatus),
    tenants: () => [TENANT_A], jobTenant: () => undefined, selection: () => ({ services: ["intune"] }) })
  w.deps.background = (id, rule, run) => gate.background(id, rule, run)
  const host = new ApiHost({ routes: w.routes, guard: (req, meta) => gate.guard(req, meta.trigger, meta),
    bindAccess: (req, body, meta) => gate.bindAccess(new URL(req.url).pathname, JSON.parse(body), meta) })
  const read = (action: string, reportId?: string) => host.dispatch(new Request(INTERNAL_API_ORIGIN + PATH, {
    method: "POST", body: JSON.stringify({ action, tenantId: TENANT_A, reportId }) }))
  await call(w.routes, PATH, { tenantId: TENANT_A, action: "save-settings", afterScheduledBackup: true })
  await afterScheduledBackup(w.deps, TENANT_A, driftResult().comparison.id)
  const view = await (await read("get-status")).json()
  expect(view.reports).toHaveLength(1)
  expect((await read("get-report", view.reports[0].id)).status).toBe(200)
  role = "restoreOperator"
  await gate.status(TENANT_A, true)
  expect(view.settings.lastAutomatic.reportId).toBe(view.reports[0].id)
  expect(await (await read("get-status")).json()).toMatchObject({ reports: [], settings: { lastAutomatic: null } })
  expect((await read("get-report", view.reports[0].id)).status).toBe(404)
  w.deps.api = async () => { role = "auditor"; return Response.json(driftResult()) }
  await afterScheduledBackup(w.deps, TENANT_A, "backup-2026-11-07-020000")
  expect(w.deps.records.list(DOMAINS.changeReports, TENANT_A)).toHaveLength(1)
  expect((await read("get-status")).status).toBe(403)
})
