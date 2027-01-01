import { setMainLanguage } from "../src/main/language"
import { LANGUAGES, type Language } from "../src/shared/localize"
import { POST as stats } from "../src/portal/app/api/audit/stats/route"
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POST as exportLogs } from '../src/portal/app/api/audit/export/route'
import { POST as queryLogs } from '../src/portal/app/api/audit/logs/route'
import { NextRequest } from '../src/main/api/next-server-shim'
import { actorLabel, auditExportCSV, auditExportJSON, entriesForTenant, OWN_OPERATION_NOTICE, outcomeLabel, redactAuditEntry } from '../src/portal/lib/audit/export'
import { queueEvent, setAuditOutboxStore } from '../src/portal/lib/audit/outbox'
import { AuditEventType, AuditResult, AuditSeverity, type AuditLogEntry } from '../src/portal/lib/audit/types'

const TENANT = '11111111-1111-1111-1111-111111111111'
const OTHER = '33333333-3333-3333-3333-333333333333'
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJ0aWQiOiJ4eHh4eHh4eCJ9.c2lnbmF0dXJlMTIz'
const filter = { startDate: new Date('2026-09-24T00:00:00'), endDate: new Date('2026-09-24T23:59:59') }

function entry(id: string, overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  return {
    id, timestamp: '2026-09-24T12:00:00Z', eventType: AuditEventType.RESTORE_COMPLETED, severity: AuditSeverity.INFO,
    user: { id: 'admin@contoso.com', email: 'admin@contoso.com', name: 'Admin', tenantId: TENANT }, action: `Restore ${id}`,
    resource: { type: 'backup', id: 'backup-1', name: 'Backup' }, result: AuditResult.SUCCESS, context: { ipAddress: 'unknown', userAgent: 'desktop', correlationId: 'c1' },
    ...overrides,
  }
}

/** One storage account holding entries of this tenant, another tenant and an older unstamped entry. */
function storage(entries: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'storage-token' })
    if (url.searchParams.get('comp') === 'list') return new Response((!url.searchParams.get('prefix') || url.searchParams.get('prefix')!.includes('20260924'))
      ? '<Blobs><Blob><Name>day.json</Name><Etag>daily</Etag></Blob></Blobs><NextMarker></NextMarker>' : '<Blobs />')
    return Response.json({ entries })
  }))
}

const history = () => [
  entry('mine', {
    details: { source: 'desktop', statusCode: 200, authorization: `Bearer ${JWT}`, clientSecret: 'shh', payload: { settings: [{ secret: 'x' }] }, error: { code: 'E', message: 'failed', stack: 'at secret.ts:1' } },
  }),
  entry('theirs', { user: { id: 'other@fabrikam.com', email: 'other@fabrikam.com', name: 'Other', tenantId: OTHER } }),
  entry('legacy', { timestamp: '2026-09-24T08:00:00Z', user: { id: 'unknown', email: 'unknown', name: 'Unknown user' }, result: 'INTERRUPTED' as AuditResult }),
]

const body = (extra: object) => JSON.stringify({ tenantId: TENANT, appId: 'app', clientSecret: 'test', storageAccountName: 'store', ...extra })

afterEach(() => { vi.unstubAllGlobals(); setAuditOutboxStore(undefined) })

describe('own-operation history exports', () => {
  it('redacts tokens, credentials, payloads and stack traces but keeps identity, scope and outcome', () => {
    const safe = redactAuditEntry(history()[0]!)
    const text = JSON.stringify(safe)
    for (const secret of [JWT, 'shh', 'at secret.ts:1', '"secret":"x"']) expect(text).not.toContain(secret)
    expect(safe.details?.payload).toBeUndefined()
    expect(safe.details?.statusCode).toBe(200)
    expect(safe).toMatchObject({ id: 'mine', action: 'Restore Completed', result: 'SUCCESS', user: { email: 'admin@contoso.com' }, resource: { name: 'Restore Completed' } })
  })

  it('labels unknown actors and outcomes instead of guessing', () => {
    const [, , legacy] = history()
    expect(actorLabel(legacy!)).toBe('Not recorded')
    expect(outcomeLabel(legacy!.result)).toBe('Unknown')
    expect(outcomeLabel(AuditResult.PARTIAL)).toBe('Partial')
    expect(actorLabel(history()[0]!)).toBe('Admin <admin@contoso.com>')
  })

  it('keeps only the requested tenant and older unstamped entries of its own storage', () => {
    expect(entriesForTenant(history(), TENANT, true).map(e => e.id)).toEqual(['mine', 'legacy'])
    expect(entriesForTenant(history(), TENANT).map(e => e.id)).toEqual(['mine'])
    expect(entriesForTenant(history(), OTHER.toUpperCase()).map(e => e.id)).toEqual(['theirs'])
  })

  it('states the history scope, completeness and redaction in both formats', () => {
    const meta = { tenantId: TENANT, exportedAt: '2026-09-30T00:00:00Z', filter, pendingCount: 2 }
    const json = JSON.parse(auditExportJSON(history(), meta))
    expect(json).toMatchObject({ notice: OWN_OPERATION_NOTICE, tenantId: TENANT, count: 3 })
    expect(json.Coverage.desktopWaiting).toBe(2)
    const csv = auditExportCSV(history(), { ...meta, pendingCount: null })
    expect(csv).toContain('not a complete Microsoft tenant audit')
    expect(csv).toContain('Desktop queue: count unknown.')
    expect(csv).not.toContain(JWT)
  })
})

describe('own-operation history routes', () => {
  const request = (path: string, extra: object) => new NextRequest('http://tenuvault.internal/api/audit/' + path,
    { method: 'POST', body: body(extra) })

  it('searches and exports partial legacy labels without losing the recorded tenant or actor', async () => {
    const { executionMetadata } = await import('../src/main/api/execution-metadata')
    storage([...history(), {
      ...entry('partial'), action: undefined, context: undefined,
      resource: { type: 'backup', id: 'legacy-target' }, user: { tenantId: TENANT, name: 'Earlier admin' },
    }])
    const scope = { ...filter, searchQuery: 'LEGACY-TARGET' }
    const expected = [{ id: 'partial', action: 'Restore Completed', user: { tenantId: TENANT, name: 'Earlier admin', email: '' } }]
    const page = await queryLogs(request('logs', { filter: scope }))
    expect(await page.json()).toMatchObject({ data: expected, Coverage: { unreadableFiles: 0, unassignedExcluded: 1 } })
    const mcp = await executionMetadata.run({ trigger: 'mcp' }, () => queryLogs(request('logs', { filter: { ...filter, action: 'restore completed' } })))
    expect(await mcp.json()).toMatchObject({ data: expected })
    const byIp = await queryLogs(request('logs', { filter: { ...filter, ipAddress: 'unknown' } }))
    expect(await byIp.json()).toMatchObject({ data: [{ id: 'mine' }], Coverage: { unreadableFiles: 0 } })
    const exported = await exportLogs(request('export', { exportOptions: { format: 'json', filter: scope } }))
    expect(await exported.json()).toMatchObject({ logs: expected, Coverage: { unreadableFiles: 0 } })
    const summary = await stats(request('stats', { filter: scope }))
    expect(await summary.json()).toMatchObject({ data: { totalEvents: 1 } })
  })

  it('counts a damaged daily file once and keeps valid rows isolated across history and exports', async () => {
    const { AuditStorageService } = await import('../src/portal/lib/audit/storage')
    storage([
      { ...entry('bad-item'), job: { items: [null] } },
      { ...entry('bad-items'), job: { items: {} } },
      { ...entry('bad-stamp'), user: { tenantId: 123 } },
      ...history(),
    ])
    for (const [tenantId, id] of [[TENANT, 'mine'], [OTHER, 'theirs']]) {
      const page = await queryLogs(request('logs', { tenantId, filter }))
      const coverage = { unreadableFiles: 1, unassignedExcluded: 1 }
      expect(await page.json()).toMatchObject({ data: [{ id }], Coverage: coverage })
      const exported = await exportLogs(request('export', { tenantId, exportOptions: { format: 'json', filter } }))
      expect(await exported.json()).toMatchObject({ logs: [{ id }], Coverage: coverage })
    }
    const unassigned = await queryLogs(request('logs', { unassigned: true, filter }))
    expect(await unassigned.json()).toMatchObject({ data: [{ id: 'legacy' }], unreadable: 1 })
    const strict = new AuditStorageService({ storageAccountName: 'store', accessToken: 'test' })
    await expect(strict.getStats({ tenantId: TENANT, ...filter })).rejects.toThrow('unavailable')
  })

  it('lets a direct export return only this tenant, redacted, with the notice', async () => {
    storage(history())
    const response = await exportLogs(new NextRequest('http://tenuvault.internal/api/audit/export', { method: 'POST', body: body({ exportOptions: { format: 'json', filter, includeDetails: true } }) }))
    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.notice).toBe(OWN_OPERATION_NOTICE)
    expect(json.logs.map((e: AuditLogEntry) => e.id)).toEqual(['mine'])
    expect(JSON.stringify(json)).not.toContain(JWT)
    expect(JSON.stringify(json)).not.toContain('storage-token')
  })

  it.each(Object.keys(LANGUAGES) as Language[])("labels both watcher permissions in %s exports", async language => {
    storage([entry("watcher", { action: "Desktop operation", details: { permission: "restore+config.edit" } })])
    const { default: catalog } = await import(`../src/renderer/locales/${language}.json`)
    await setMainLanguage(language)
    try {
      for (const format of ["json", "csv", "pdf"]) {
        const response = await exportLogs(new NextRequest("http://tenuvault.internal/api/audit/export", {
          method: "POST", body: body({ exportOptions: { format, filter } }),
        }))
        expect(response.status).toBe(200)
        const content = await response.text()
        expect(content).toContain(catalog.audit.restoreAndEditConfiguration)
        if (format !== "pdf") expect(content).toContain("restore+config.edit")
      }
    } finally { await setMainLanguage("en") }
  })

  it('exports operation columns without the local IP placeholder', async () => {
    storage([entry('mine', { context: { ipAddress: 'local', userAgent: 'desktop' }, duration: 125 })])
    const response = await exportLogs(new NextRequest('http://tenuvault.internal/api/audit/export', { method: 'POST', body: body({ exportOptions: { format: 'pdf', filter } }) }))
    expect(response.status).toBe(200)
    const html = await response.text()
    expect([...html.matchAll(/<th>(.*?)<\/th>/g)].map(match => match[1])).toEqual(['Timestamp', 'Event Type', 'Severity', 'User', 'Action', 'Resource', 'Result', 'Duration'])
    expect(html).toContain('<td>Restore Completed</td>')
    expect(html).toContain('<td>125ms</td>')
    expect(html).not.toContain('<td>local</td>')
  })

  it('reports events still waiting to be saved, so an interrupted write is not silently missing', async () => {
    storage(history())
    queueEvent('store', entry('pending'))
    const csv = await (await exportLogs(new NextRequest('http://tenuvault.internal/api/audit/export', { method: 'POST', body: body({ exportOptions: { format: 'csv', filter } }) }))).text()
    expect(csv).toContain('Desktop queue: 1 waiting.')
  })

  it('pages this tenant only in the history view', async () => {
    storage(history())
    const response = await queryLogs(new NextRequest('http://tenuvault.internal/api/audit/logs', { method: 'POST', body: body({ filter: { ...filter, limit: 1, offset: 1 } }) }))
    const json = await response.json()
    expect(json.data.map((e: AuditLogEntry) => e.id)).toEqual([])
    expect(JSON.stringify(json.data)).not.toContain('clientSecret":"shh')
  })
})

it('separates unassigned counts from both tenant summaries without exposing their details', async () => {
  storage(history())
  for (const tenantId of [TENANT, OTHER]) {
    const response = await stats(new NextRequest('http://tenuvault.internal/api/audit/stats', { method: 'POST', body: body({ tenantId, filter }) }))
    const { data } = await response.json()
    expect(data).toMatchObject({ totalEvents: 1, unassignedCount: 1 })
    expect(JSON.stringify(data)).not.toContain('legacy')
  }
})

it('matches review and operation filters before paging and includes filter provenance in both formats', async () => {
  storage([...history(), entry('review', { severity: AuditSeverity.WARNING })])
  const request = (path: string, extra: object) => new NextRequest('http://tenuvault.internal/api/audit/' + path,
    { method: 'POST', body: body(extra) })
  const scope = { ...filter, needsReview: true, searchQuery: 'review' }
  const logs = await queryLogs(request('logs', { filter: { ...scope, limit: 1 } }))
  expect((await logs.json()).data.map((row: AuditLogEntry) => row.id)).toEqual(['review'])
  const unrelated = await queryLogs(request('logs', { filter: { ...filter, operationId: 'unrelated' } }))
  expect((await unrelated.json()).data).toEqual([])
  for (const format of ['json', 'csv']) {
    const response = await exportLogs(request('export', { exportOptions: { format, filter: scope } }))
    const result = await response.text()
    expect(result).toContain('needsReview')
    expect(result).toContain('searchQuery')
    expect(result).toContain('review')
    expect(result).not.toContain('legacy')
    expect(result).not.toContain('theirs')
  }
})

it('keeps unstamped local history while isolating same-ID entries across tenants', async () => {
  const { AuditStorageService } = await import('../src/portal/lib/audit/storage')
  storage([history()[1]!, ...history().map(row => ({ ...row, id: row.id === 'mine' ? 'theirs' : row.id }))])
  const local = new AuditStorageService({ storageAccountName: 'tvlocal-' + TENANT, accessToken: '' })
  const shared = new AuditStorageService({ storageAccountName: 'store', accessToken: '' })
  const scope = { tenantId: TENANT, ...filter }
  expect((await local.queryLogs(scope)).map(row => row.id)).toEqual(['theirs', 'legacy'])
  expect((await shared.queryLogs(scope)).map(row => row.user.tenantId)).toEqual([TENANT])
  expect((await shared.queryLogs({ ...scope, tenantId: OTHER })).map(row => row.user.tenantId)).toEqual([OTHER])
})

it("lists unstamped history outside the filter separately, even without an actor", async () => {
  const legacy = entry("older", { timestamp: "2019-01-01T00:00:00Z" })
  Reflect.deleteProperty(legacy, "user")
  storage([...history(), legacy])
  const request = (unassigned: boolean) => queryLogs(new NextRequest("http://tenuvault.internal/api/audit/logs", {
    method: "POST", body: body({ unassigned, filter }),
  })).then(response => response.json())
  expect((await request(false)).data.map((row: AuditLogEntry) => row.id)).toEqual(["mine"])
  expect((await request(true)).data.map((row: AuditLogEntry) => row.id)).toEqual(["legacy", "older"])
})

it.each(["json", "csv"])("describes excluded and incomplete entries in %s", async format => {
  const rows = history()
  rows[0]!.job = { detailsIncomplete: true } as AuditLogEntry["job"]
  storage(rows)
  const response = await exportLogs(new NextRequest("http://tenuvault.internal/api/audit/export", {
    method: "POST", body: body({ exportOptions: { format, filter } }),
  }))
  const text = await response.text()
  expect(text).toContain("Coverage")
  expect(text).toMatch(/(?:unassignedExcluded|Entries without a tenant excluded).{1,12}1/)
  expect(text).toMatch(/(?:incompleteDetails|Entries with incomplete details).{1,12}1/)
  expect(text).toContain("does not certify")
})

it("keeps the original CSV columns after a blank line and normalizes success", () => {
  const csv = auditExportCSV([entry("one"), entry("two", { details: { outcome: "succeeded" } })],
    { tenantId: TENANT, exportedAt: "2026-09-30T00:00:00Z", filter, pendingCount: 0 })
  expect(csv.replaceAll('"', "")).toContain("\r\n\r\nTimestamp,Operation,Event type,Actor,Affected scope,Outcome,Severity,Correlation ID,Details,Event ID")
  expect(csv.match(/Succeeded/g)).toHaveLength(2)
})

it("returns the same Coverage for MCP and desktop without a verdict", async () => {
  const { executionMetadata } = await import("../src/main/api/execution-metadata")
  storage(history())
  const read = async () => (await queryLogs(new NextRequest("http://tenuvault.internal/api/audit/logs", { method: "POST", body: body({ filter }) }))).json()
  const page = await read()
  const mcp = await executionMetadata.run({ trigger: "mcp" }, read)
  expect(mcp.Coverage).toEqual({ ...page.Coverage, desktopWaiting: null })
  expect(mcp.Coverage.unassignedExcluded).toBe(1)
  expect(mcp).not.toHaveProperty("completeness")
})

it("reads the linked cloud status in page and exports and clears the notice after recovery", async () => {
  const { AuditSink, setMainAuditSink } = await import("../src/main/api/audit-sink")
  const { memoryStore } = await import("./helpers")
  const store = memoryStore()
  store.set("renderer.tenuvault_cloud_backup_" + TENANT, JSON.stringify({ tenantId: TENANT, linked: true, storageAccount: "store" }))
  setMainAuditSink(new AuditSink({ store, bind: () => undefined, transport: async () => { throw new Error() } }))
  let pending = 3
  storage([])
  const base = fetch
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => String(url).includes("cloud-backup-status-")
    ? Response.json({ Source: "TenuVault Cloud Backup", TenantId: TENANT, AuditCapability: true, AuditPending: pending })
    : base(url, init))
  try {
    const read = async () => (await queryLogs(new NextRequest("http://tenuvault.internal/api/audit/logs", { method: "POST", body: body({ filter }) }))).json()
    expect((await read()).Coverage.cloud).toMatchObject({ readable: true, waiting: 3 })
    for (const format of ["csv", "json", "pdf"]) {
      const result = await exportLogs(new NextRequest("http://tenuvault.internal/api/audit/export", { method: "POST", body: body({ exportOptions: { format, filter } }) }))
      expect(await result.text()).toMatch(/waiting.{1,12}3|at least 3 waiting/)
    }
    pending = 0
    expect((await read()).Coverage.cloud.waiting).toBe(0)
  } finally { setMainAuditSink(undefined) }
})

it.each([51, 52, 500])("reports more entries without inventing gaps in a healthy Azure list of %i", async count => {
  storage(Array.from({ length: count }, (_, index) => entry(String(index))))
  const result = await (await queryLogs(new NextRequest("http://tenuvault.internal/api/audit/logs", { method: "POST",
    body: body({ filter: { ...filter, limit: 51, offset: 0 }, pageSize: 50 }) }))).json()
  expect(result.Coverage.knownGaps).toEqual([])
  expect(result.moreEntries).toBe(true)
})
