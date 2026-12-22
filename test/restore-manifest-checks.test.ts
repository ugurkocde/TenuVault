import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { POST } from '../src/portal/app/api/restore-backup/route'
import { NextRequest } from '../src/main/api/next-server-shim'
import { AuditSink, setMainAuditSink } from '../src/main/api/audit-sink'
import { AuditStorageService } from '../src/portal/lib/audit/storage'
import { pendingEvents, setAuditOutboxStore } from '../src/portal/lib/audit/outbox'
import { AuditEventType } from '../src/portal/lib/audit/types'
import { Restorer, type GraphCall } from '../src/portal/lib/policies/graph-restore'
import { comparableSnapshot } from '../src/shared/intune/compare'
import type { Item } from '../src/shared/intune/registry'

const backupId = 'backup-2026-09-25-120000'
const policyPath = `${backupId}/DeviceConfigurations/Example.json`
const baseBody = { tenantId: 'tenant', appId: 'app', clientSecret: 'placeholder', storageAccountName: 'storage', backupId }
const request = (data: object) => new NextRequest('http://tenuvault.internal/api/restore-backup', { method: 'POST', body: JSON.stringify(data) })
afterEach(() => { vi.unstubAllGlobals(); setMainAuditSink(undefined); setAuditOutboxStore() })

const snapshotHash = (snapshot: Item) => createHash('sha256').update(JSON.stringify(comparableSnapshot(snapshot))).digest('base64').slice(0, 22)

/** Stubs token, blob and Graph fetches. `blobs` maps blob names to JSON bodies. */
function stubFetch(blobs: Record<string, Item>, options: { list?: string[]; token?: string | ((url: URL, init?: RequestInit) => string); failedSignIn?: string } = {}) {
  const graphWrites: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'login.microsoftonline.com') {
      if (url.pathname.startsWith(`/${options.failedSignIn}/`)) return new Response(null, { status: 401 })
      return Response.json({ access_token: typeof options.token === 'function' ? options.token(url, init) : options.token ?? 'test' })
    }
    if (url.hostname.endsWith('.blob.core.windows.net')) {
      if (url.searchParams.get('comp') === 'list') {
        const names = (options.list ?? []).map((name) => `<Blob><Name>${name}</Name></Blob>`).join('')
        return new Response(`<EnumerationResults><Blobs>${names}</Blobs><NextMarker></NextMarker></EnumerationResults>`)
      }
      const name = url.pathname.split('/').slice(2).map(decodeURIComponent).join('/')
      const blob = blobs[name]
      if (!blob) return new Response('', { status: 404 })
      return typeof blob === 'string' ? new Response(blob) : Response.json(blob)
    }
    if (url.hostname === 'graph.microsoft.com') {
      graphWrites.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      return Response.json({ id: 'created' }, { status: 201 })
    }
    throw new Error(`Unexpected request ${url}`)
  }))
  return graphWrites
}

describe('Restore manifest checks', () => {
  it('fails preflight with zero Graph writes when any destination cannot sign in', async () => {
    const source = '11111111-1111-1111-1111-111111111111'
    const reachable = '22222222-2222-2222-2222-222222222222'
    const blocked = '33333333-3333-3333-3333-333333333333'
    const appId = '44444444-4444-4444-4444-444444444444'
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const graphWrites = stubFetch({ [policyPath]: snapshot, [`${backupId}/.tenuvault-owner.json`]: { TenantId: source } }, { failedSignIn: blocked })
    setMainAuditSink(new AuditSink({
      bind: tenantId => tenantId === source ? { tenantId, storageAccountName: baseBody.storageAccountName,
        user: { id: 'storage-user', email: '', name: 'Storage user' } } : undefined,
      transport: async () => { throw new Error('Audit storage unavailable') },
    }))
    const response = await POST(request({ ...baseBody, tenantId: source, restoreType: 'selective',
      selectedPolicies: [{ path: policyPath }], targetTenants: [reachable, blocked].map(tenantId => ({ tenantId, appId })) }))
    expect(response.status).toBe(500)
    expect(graphWrites).toEqual([])
    const entries = pendingEvents(baseBody.storageAccountName)
    expect(entries.map(entry => entry.job?.destinationTenantId).sort()).toEqual([reachable, blocked])
    expect(new Set(entries.map(entry => entry.job?.operationId)).size).toBe(1)
    for (const entry of entries) {
      expect(entry).toMatchObject({ eventType: AuditEventType.RESTORE_FAILED, job: { status: 'failed', reason: 'RESTORE_PREPARATION_FAILED' } })
    }
    expect(await response.json()).toEqual({ error: 'Failed to get access token' })
  })

  it.each([false, true])('records a cross-tenant copy with its executing identity (destination storage configured: %s)', async (hasDestinationStorage) => {
    const source = '11111111-1111-1111-1111-111111111111'
    const destination = '22222222-2222-2222-2222-222222222222'
    const actor = '33333333-3333-3333-3333-333333333333'
    const token = `test.${Buffer.from(JSON.stringify({ tid: destination, oid: actor, scp: 'test' })).toString('base64url')}.test`
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    stubFetch({ [policyPath]: snapshot, [`${backupId}/.tenuvault-owner.json`]: { TenantId: source } }, { token })
    const auditAccount = hasDestinationStorage ? 'destinationstore' : baseBody.storageAccountName
    const storageTenant = hasDestinationStorage ? destination : source
    const fetchAudit = vi.fn<typeof fetch>(async () => new Response(null, { status: 201 }))
    setMainAuditSink(new AuditSink({
      bind: tenantId => tenantId === source || (tenantId === destination && hasDestinationStorage)
        ? { tenantId, storageAccountName: tenantId === source ? baseBody.storageAccountName : 'destinationstore',
          user: { id: 'storage-user', email: '', name: 'Storage user' } }
        : undefined,
      transport: async storageAccountName => new AuditStorageService({ storageAccountName, accessToken: '', provisionContainer: false, fetch: fetchAudit }),
    }))
    const response = await POST(request({ ...baseBody, tenantId: source, restoreType: 'selective',
      selectedPolicies: [{ path: policyPath }], targetTenants: [{ tenantId: destination, appId: actor }] }))
    expect((await response.json()).details.results).toMatchObject([{ success: true, targetTenantId: destination }])
    await vi.waitFor(() => expect(fetchAudit).toHaveBeenCalledTimes(1))
    const [url, init] = fetchAudit.mock.calls[0]!
    expect(new URL(String(url)).hostname).toBe(`${auditAccount}.blob.core.windows.net`)
    expect(JSON.parse(String(init?.body)).entries).toMatchObject([{
      eventType: AuditEventType.RESTORE_COMPLETED, user: { id: actor, tenantId: storageTenant },
      job: { status: 'completed', ...(hasDestinationStorage ? {} : { destinationTenantId: destination }), items: [{ outcome: 'created' }] },
    }])
  })

  it('executes repeated bulk restore destinations in order and audits each entry', async () => {
    const source = '11111111-1111-4111-8111-111111111111'
    const repeated = '22222222-2222-4222-8222-222222222222'
    const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const appId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const alternateAppId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const targetTenants = [
      { tenantId: repeated, appId },
      { tenantId: repeated, appId: alternateAppId },
      { tenantId: other, appId },
    ]
    const path = `${backupId}/DeviceCategories/Example.json`
    const graphWrites = stubFetch({ [path]: { displayName: 'Example' } }, {
      token: (url, init) => {
        const tid = url.pathname.split('/')[1]
        const oid = new URLSearchParams(String(init?.body)).get('client_id')
        return `test.${Buffer.from(JSON.stringify({ tid, oid })).toString('base64url')}.test`
      },
    })
    const fetchAudit = vi.fn<typeof fetch>(async () => new Response(null, { status: 201 }))
    const storageAccountName = baseBody.storageAccountName
    setMainAuditSink(new AuditSink({
      bind: tenantId => tenantId === source
        ? { tenantId, storageAccountName, user: { id: 'storage-user', email: '', name: 'Storage user' } }
        : undefined,
      transport: async () => new AuditStorageService({ storageAccountName, accessToken: '', provisionContainer: false, fetch: fetchAudit }),
    }))

    const response = await POST(request({ ...baseBody, tenantId: source, appId, restoreType: 'selective',
      selectedPolicies: [{ path }], targetTenants }))
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(graphWrites).toEqual(Array(3).fill('POST /beta/deviceManagement/deviceCategories'))
    const graphActors = vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).hostname === 'graph.microsoft.com')
      .map(([, init]) => {
        const token = new Headers(init?.headers).get('authorization')!.split('.')[1]!
        const { tid, oid } = JSON.parse(Buffer.from(token, 'base64url').toString())
        return { tenantId: tid, appId: oid }
      })
    expect(graphActors).toEqual(targetTenants)
    expect(body).toEqual({
      success: true, status: 'Completed', jobId: expect.any(String), message: 'Copied 3 items to 3 tenants; 0 failed',
      details: {
        approvalCount: 0, restoredCount: 3, failedCount: 0, partialCount: 0, skippedCount: 0, unchangedCount: 0,
        duration: expect.any(Number),
        results: targetTenants.map(({ tenantId }) => ({
          path, policyId: 'created', policyName: 'Example', success: true, action: 'created', targetTenantId: tenantId,
          adminLink: { url: 'https://intune.microsoft.com/#view/Microsoft_Intune_DeviceSettings/DevicesMenu/~/deviceCategories', center: 'Intune', exact: false },
        })),
      },
    })

    await vi.waitFor(() => expect(fetchAudit).toHaveBeenCalledTimes(3))
    const entries = fetchAudit.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).entries[0])
    expect(new Set(entries.map(entry => entry.id)).size).toBe(3)
    expect(entries).toMatchObject(targetTenants.map(({ tenantId, appId }) => ({
      user: { id: appId }, eventType: AuditEventType.RESTORE_COMPLETED,
      job: { operationId: body.jobId, runId: body.jobId, stage: 'terminal', destinationTenantId: tenantId,
        status: 'completed', counts: { created: 1 } },
    })))
  })

  it('restores a copy with its assignments from a plain backup that records this tenant', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Plain', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [], assignments: [{ target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } }] }
    const graphWrites = stubFetch({ [policyPath]: snapshot, [`${backupId}/.tenuvault-owner.json`]: { TenantId: 'tenant' } as Item })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: true }))
    const result = await response.json()
    expect(result.details.results[0]).toMatchObject({ success: true })
    expect(result.details.restoredCount).toBe(1)
    expect(graphWrites.some((call) => call.startsWith('POST ') && call.endsWith('/assign'))).toBe(true)
  })

  it.each([
    ['replace in place', { mode: 'replace', assignments: false }],
    ['a copy with assignments', { mode: 'copy', assignments: true }],
  ])('refuses %s from a backup that records no tenant, before any Graph call', async (_kind, options) => {
    const snapshot: Item = { id: 'original', displayName: 'Untagged', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const graphWrites = stubFetch({ [policyPath]: snapshot })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], ...options }))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('This backup does not record its tenant. Restore it as a copy instead.')
    expect(graphWrites).toEqual([])
  })

  it('still restores an unassigned copy from a backup that records no tenant', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Untagged', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const graphWrites = stubFetch({ [policyPath]: snapshot })
    const result = await (await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))).json()
    expect(result.details.restoredCount).toBe(1)
    expect(graphWrites.some((call) => call.startsWith('POST '))).toBe(true)
  })

  it.each([
    ['is not JSON', 'not json'],
    ['names no tenant', { Source: 'TenuVault Desktop' }],
  ])('refuses a backup whose ownership marker %s, even as a copy', async (_kind, marker) => {
    const snapshot: Item = { id: 'original', displayName: 'Damaged', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const graphWrites = stubFetch({ [policyPath]: snapshot, [`${backupId}/.tenuvault-owner.json`]: marker as Item })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))
    expect(response.status).toBe(403)
    expect((await response.json()).error).toContain('ownership record is damaged')
    expect(graphWrites).toEqual([])
  })

  it('checks a replace restore from a plain backup against the fingerprints in its manifest', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const metadata: Item = { TenantId: 'tenant', Status: 'Success', Failures: 0, FailedTypes: [], Items: { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash({ ...snapshot, displayName: 'Changed after the backup' }) } } }
    const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: metadata, [policyPath]: snapshot }, { list: [policyPath] })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'replace', assignments: false }))
    const result = await response.json()
    expect(result.details.results[0]).toMatchObject({ success: false, error: expect.stringContaining('does not match its recorded fingerprint') })
    expect(graphWrites).toEqual([])
  })

  it('restores a recorded policy even when other items in its type failed', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Contoso configuration', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const metadata: Item = {
      TenantId: 'tenant', Status: 'CompletedWithWarnings', Failures: 1, FailedTypes: ['DeviceConfigurations'],
      Outcomes: [{ Folder: 'DeviceConfigurations', Outcome: 'failed', Saved: 1 }],
      Items: { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash(snapshot) } },
    }
    const graphWrites = stubFetch({ [policyPath]: snapshot, [`${backupId}/metadata.json`]: metadata })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy' }))
    const result = await response.json()
    expect(response.status, JSON.stringify(result)).toBe(200)
    expect(result.details.results).toMatchObject([{ path: policyPath, success: true }])
    expect(graphWrites.some(call => call.startsWith('POST '))).toBe(true)
  })

  it('refuses a full restore of an incomplete backup before any Graph call', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const metadata: Item = {
      Status: 'CompletedWithWarnings',
      Failures: 1,
      FailedTypes: [],
      Items: { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash(snapshot) } },
    }
    const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: metadata, [policyPath]: snapshot }, { list: [policyPath] })
    const response = await POST(request({ ...baseBody, restoreType: 'full', mode: 'copy', assignments: false }))
    const result = await response.json()
    expect(response.status).toBe(400)
    expect(result.error).toContain('incomplete')
    expect(graphWrites).toEqual([])
  })

  it('refuses a full restore of a backup with no completion record, before any Graph call', async () => {
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const graphWrites = stubFetch({ [policyPath]: snapshot }, { list: [policyPath] })
    const response = await POST(request({ ...baseBody, restoreType: 'full', mode: 'copy', assignments: false }))
    const result = await response.json()
    expect(response.status).toBe(400)
    expect(result.error).toContain('incomplete')
    expect(graphWrites).toEqual([])
  })

  describe('a backup cancelled by an earlier version, recorded as Failed with the cancel message', () => {
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const failed = (items: Item | undefined): Item => ({ Status: 'Failed', Failures: 0, FailedTypes: [], Error: 'Backup cancelled by you. This run is never offered as a complete backup.', ...(items ? { Items: items } : {}) })
    const listed = { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash(snapshot) } }

    it('restores a saved policy it lists on its own', async () => {
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: failed(listed), [policyPath]: snapshot }, { list: [policyPath] })
      const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))
      const result = await response.json()
      expect(response.status).toBe(200)
      expect(result.details.restoredCount).toBe(1)
      expect(graphWrites.some((call) => call.startsWith('POST '))).toBe(true)
    })

    it('refuses a full restore, before any Graph call', async () => {
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: failed(listed), [policyPath]: snapshot }, { list: [policyPath] })
      const response = await POST(request({ ...baseBody, restoreType: 'full', mode: 'copy', assignments: false }))
      const result = await response.json()
      expect(response.status).toBe(400)
      expect(result.error).toBe('This backup is recorded as cancelled and is incomplete. Restore selected items from it, or restore from a complete backup instead.')
      expect(graphWrites).toEqual([])
    })

    it('refuses a file the failed manifest does not list, before any Graph call', async () => {
      const unlisted = `${backupId}/DeviceConfigurations/Landed later.json`
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: failed(listed), [unlisted]: snapshot }, { list: [policyPath, unlisted] })
      const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: unlisted }], mode: 'copy', assignments: false }))
      expect(response.status).toBe(400)
      expect((await response.json()).error).toContain('not listed in the backup manifest')
      expect(graphWrites).toEqual([])
    })

    it('refuses a selective restore when the failed manifest records no items', async () => {
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: failed(undefined), [policyPath]: snapshot }, { list: [policyPath] })
      const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('This backup is recorded as cancelled and is incomplete. Restore from a complete backup instead.')
      expect(graphWrites).toEqual([])
    })
  })

  describe('a backup the user cancelled after it claimed its folder', () => {
    const snapshot: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const cancelled: Item = { Status: 'Cancelled', Failures: 0, FailedTypes: [], Error: 'Backup cancelled by you. This run is never offered as a complete backup.', Items: { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash(snapshot) } } }

    it('refuses a full restore like a failed backup, before any Graph call', async () => {
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: cancelled, [policyPath]: snapshot }, { list: [policyPath] })
      const response = await POST(request({ ...baseBody, restoreType: 'full', mode: 'copy', assignments: false }))
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe('This backup is recorded as cancelled and is incomplete. Restore selected items from it, or restore from a complete backup instead.')
      expect(graphWrites).toEqual([])
    })

    it('restores a saved policy it lists on its own', async () => {
      const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: cancelled, [policyPath]: snapshot }, { list: [policyPath] })
      const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))
      expect(response.status).toBe(200)
      expect((await response.json()).details.restoredCount).toBe(1)
      expect(graphWrites.some((call) => call.startsWith('POST '))).toBe(true)
    })
  })

  it('refuses a snapshot whose content no longer matches its recorded fingerprint, before any Graph call', async () => {
    const recorded: Item = { id: 'original', displayName: 'Example', '@odata.type': '#microsoft.graph.windows10CustomConfiguration', omaSettings: [] }
    const tampered: Item = { ...recorded, displayName: 'Changed after backup' }
    const metadata: Item = {
      Status: 'Success',
      Failures: 0,
      FailedTypes: [],
      Items: { 'DeviceConfigurations/original': { file: 'Example.json', hash: snapshotHash(recorded) } },
    }
    const graphWrites = stubFetch({ [`${backupId}/metadata.json`]: metadata, [policyPath]: tampered })
    const response = await POST(request({ ...baseBody, restoreType: 'selective', selectedPolicies: [{ path: policyPath }], mode: 'copy', assignments: false }))
    const result = await response.json()
    expect(result.details.results[0]).toMatchObject({ success: false, error: expect.stringContaining('fingerprint') })
    expect(result.details.restoredCount).toBe(0)
    expect(graphWrites).toEqual([])
  })
})

describe('Same tenant dependency checks', () => {
  const app: Item = { id: 'source-app', displayName: 'Web', '@odata.type': '#microsoft.graph.webApp', appUrl: 'https://example.com', categories: [{ id: 'category-1' }] }

  it('fails a same tenant create whose dependency is missing, before any write', async () => {
    const writes: string[] = []
    const graph = vi.fn<GraphCall>(async (method, path) => {
      if (method !== 'GET') writes.push(`${method} ${path}`)
      if (path === 'deviceAppManagement/mobileAppCategories/category-1') return { status: 404, body: {} as Item }
      return { status: 201, body: { id: 'created' } }
    })
    const result = await new Restorer(graph, { mode: 'copy', assignments: false }).restore('backup/Apps/app.json', app)
    expect(result.success).toBe(false)
    expect(result.error).toContain('Unresolved')
    expect(writes).toEqual([])
  })

  it('creates a same tenant item whose dependency still exists live', async () => {
    const graph = vi.fn<GraphCall>(async (method, path) => {
      if (path === 'deviceAppManagement/mobileAppCategories/category-1') return { status: 200, body: { id: 'category-1' } }
      return { status: 201, body: { id: 'created-app' } }
    })
    const result = await new Restorer(graph, { mode: 'copy', assignments: false }).restore('backup/Apps/app.json', app)
    expect(result.success).toBe(true)
    expect(graph.mock.calls.some(([method]) => method === 'POST')).toBe(true)
  })

  it('does not treat a failed dependency check as a missing dependency', async () => {
    const graph = vi.fn<GraphCall>(async (_method, path) => {
      if (path === 'deviceAppManagement/mobileAppCategories/category-1') return { status: 403, body: { error: { message: 'Forbidden' } } as Item }
      return { status: 201, body: { id: 'created-app' } }
    })
    const result = await new Restorer(graph, { mode: 'copy', assignments: false }).restore('backup/Apps/app.json', app)
    expect(result.success).toBe(true)
  })

  it('creates a same tenant policy set whose payloads were not recreated in this run', async () => {
    const graph = vi.fn<GraphCall>(async () => ({ status: 201, body: { id: 'created-set' } }))
    const snapshot: Item = { displayName: 'Set', items: [{ payloadId: 'live-payload' }] }
    const result = await new Restorer(graph, { mode: 'copy', assignments: false }).restore('backup/PolicySets/set.json', snapshot)
    expect(result.success).toBe(true)
    expect(graph.mock.calls.some(([method]) => method === 'POST')).toBe(true)
  })
})
