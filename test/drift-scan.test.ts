import { afterEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from '../src/main/api/next-server-shim'
import { POST as drift } from '../src/portal/app/api/detect-drifts/route'
import { selectBackupPair, DriftPairError, type BackupMetadata } from '../src/shared/intune/drift'
import { DriftJobs, driftScanRoutes, DriftJobError } from '../src/main/drift/jobs'
import { apiBody } from '../src/main/features/deps'
import { call, TENANT_A } from './feature-helpers'
import { memoryStore } from './helpers'
import { parseBackupName } from '../src/shared/intune/backup-names'
import { POST as backupChanges } from '../src/portal/app/api/backup-changes/route'
import { POST as listBackups } from '../src/portal/app/api/list-backups/route'
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"
import { compareBackups, summarize } from '../src/shared/intune/backup-changes'
import { createAuditRecorder } from '../src/main/api/audit'
import { CANCELLED_HEADER, registerDriftScan } from '../src/portal/lib/drift/scan-hooks'
import type { DriftScanProgress } from '../src/shared/intune/drift'
import { listBlobPages } from '../src/portal/lib/storage/list'
import { LegacySealedError } from '../src/main/api/network-error'
import { LEGACY_SEALED_MESSAGE } from '../src/shared/legacy-sealed'
import { endlessBody } from './helpers'

afterEach(() => vi.unstubAllGlobals())

const OTHER_TENANT = '22222222-2222-2222-2222-222222222222'

describe('Backup pair selection', () => {
  const folders = [
    { name: 'backup-2026-09-26-120000', timestamp: '2026-09-26T12:00:00.000Z' },
    { name: 'backup-2026-09-25-120000', timestamp: '2026-09-25T12:00:00.000Z' },
    { name: 'backup-2026-09-24-120000', timestamp: '2026-09-24T12:00:00.000Z' },
    { name: 'backup-2026-09-23-120000', timestamp: '2026-09-23T12:00:00.000Z' },
    { name: 'backup-2026-09-22-120000', timestamp: '2026-09-22T12:00:00.000Z' },
    { name: 'backup-2026-09-21-120000', timestamp: '2026-09-21T12:00:00.000Z' },
  ]
  const metadata: Record<string, BackupMetadata | null> = {
    'backup-2026-09-26-120000': null, // still running
    'backup-2026-09-25-120000': { Status: 'CompletedWithWarnings', TenantId: TENANT_A },
    'backup-2026-09-24-120000': { Status: 'Success', TenantId: OTHER_TENANT },
    'backup-2026-09-23-120000': { Status: 'Success', TenantId: TENANT_A },
    'backup-2026-09-22-120000': { Status: 'Completed' }, // made before backups recorded their tenant
    'backup-2026-09-21-120000': { Status: 'Success', TenantId: TENANT_A },
  }
  const select = (pair: { baseline?: string; comparison?: string } = {}) => {
    const load = vi.fn(async (name: string) => metadata[name] ?? null)
    return { load, result: selectBackupPair({ folders, tenantId: TENANT_A.toUpperCase(), load, ...pair }) }
  }
  const refusal = async (pair: { baseline?: string; comparison?: string }) => {
    const error = await select(pair).result.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DriftPairError)
    return error as DriftPairError
  }

  it('defaults to the two newest complete backups of the tenant and stops reading once found', async () => {
    const { load, result } = select()
    const pair = await result
    expect(pair.comparison.name).toBe('backup-2026-09-23-120000')
    expect(pair.baseline.name).toBe('backup-2026-09-22-120000')
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('compares only the comparison asked for with the complete backup of the tenant before it', async () => {
    const pair = await select({ comparison: 'backup-2026-09-23-120000' }).result
    expect([pair.baseline.name, pair.comparison.name]).toEqual(['backup-2026-09-22-120000', 'backup-2026-09-23-120000'])
    // A newer backup, another tenant's backup in between, or one with warnings never takes its place.
    expect((await select({ comparison: 'backup-2026-09-22-120000' }).result).baseline.name).toBe('backup-2026-09-21-120000')
    expect(await refusal({ comparison: 'backup-2026-09-25-120000' })).toMatchObject({ code: 'BACKUP_INCOMPLETE', status: 409 })
    expect(await refusal({ comparison: 'backup-2026-09-24-120000' })).toMatchObject({ code: 'BACKUP_INCOMPLETE', status: 409 })
    expect(await refusal({ comparison: 'backup-2026-09-21-120000' })).toMatchObject({ code: 'INSUFFICIENT_BACKUPS', status: 409 })
    expect(await refusal({ comparison: 'backup-2026-09-20-120000' })).toMatchObject({ code: 'BACKUP_NOT_FOUND', status: 404 })
  })

  it('compares exactly the pair asked for, including one that completed with warnings', async () => {
    const pair = await select({ baseline: 'backup-2026-09-21-120000', comparison: 'backup-2026-09-25-120000' }).result
    expect([pair.baseline.name, pair.comparison.name]).toEqual(['backup-2026-09-21-120000', 'backup-2026-09-25-120000'])
  })

  it('rejects a reversed pair, the same backup twice, or only one backup', async () => {
    expect(await refusal({ baseline: 'backup-2026-09-23-120000', comparison: 'backup-2026-09-21-120000' })).toMatchObject({ code: 'INVALID_PAIR', status: 400, message: expect.stringContaining('older') })
    expect(await refusal({ baseline: 'backup-2026-09-23-120000', comparison: 'backup-2026-09-23-120000' })).toMatchObject({ code: 'INVALID_PAIR' })
    expect(await refusal({ baseline: 'backup-2026-09-23-120000' })).toMatchObject({ code: 'INVALID_PAIR' })
  })

  it('rejects incomplete, missing and other tenants\' backups', async () => {
    expect(await refusal({ baseline: 'backup-2026-09-23-120000', comparison: 'backup-2026-09-26-120000' })).toMatchObject({ code: 'BACKUP_INCOMPLETE', status: 409 })
    expect(await refusal({ baseline: 'backup-2026-09-20-120000', comparison: 'backup-2026-09-23-120000' })).toMatchObject({ code: 'BACKUP_NOT_FOUND', status: 404 })
    expect(await refusal({ baseline: 'backup-2026-09-23-120000', comparison: 'backup-2026-09-24-120000' })).toMatchObject({ code: 'BACKUP_OTHER_TENANT', status: 403 })
  })

  it('looks past any number of newer failed backups, as the drift page does', async () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ name: `backup-2026-09-${String(28 - i).padStart(2, '0')}-120000`, timestamp: `2026-09-${String(28 - i).padStart(2, '0')}T12:00:00.000Z` }))
    const load = async (name: string) => ({ Status: many.slice(-2).some(folder => folder.name === name) ? 'Success' : 'Failed' })
    const pair = await selectBackupPair({ folders: many, tenantId: TENANT_A, load })
    expect([pair.baseline.name, pair.comparison.name]).toEqual(['backup-2026-09-15-120000', 'backup-2026-09-16-120000'])
    // An explicit limit, as older callers send, still applies.
    await expect(selectBackupPair({ folders: many, tenantId: TENANT_A, load, limit: 10 })).rejects.toMatchObject({ code: 'INSUFFICIENT_BACKUPS' })
  })

  it('reports fewer than two complete backups as an unmet prerequisite', async () => {
    const load = async () => ({ Status: 'CompletedWithWarnings' })
    await expect(selectBackupPair({ folders, tenantId: TENANT_A, load })).rejects.toMatchObject({ code: 'INSUFFICIENT_BACKUPS', status: 409 })
  })
})

/** A storage account with backups, served the way the blob endpoints answer the route. */
interface FakeBackup { metadata: Record<string, unknown> | null; files: Record<string, unknown> }
function fakeStorage(backups: Record<string, FakeBackup>, options: { unreadable?: string[]; sealed?: string[]; otherTenant?: string[]; oversized?: Array<{ path: string; body: ReturnType<typeof endlessBody> }>; beforeRead?: (path: string) => Promise<void> | void } = {}) {
  const reads: string[] = []
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'test' })
    if (url.pathname === '/api/revert-metadata') return Response.json({ reverts: {} })
    // Setting definitions, as Microsoft Graph $batch answers for deviceManagement/configurationSettings/{id}.
    if (url.hostname === 'graph.microsoft.com') {
      const requests = (JSON.parse(String(init?.body ?? '{}')) as { requests?: Array<{ id: string; url: string }> }).requests ?? []
      return Response.json({
        responses: requests.map(request => {
          const id = decodeURIComponent(request.url.split('/').pop()!)
          return { id: request.id, status: 200, body: { id, displayName: `Name of ${id}`, options: [0, 1].map(n => ({ itemId: `${id}_${n}`, displayName: n ? 'Enabled' : 'Disabled' })) } }
        }),
      })
    }
    if (url.searchParams.get('delimiter')) return new Response(Object.keys(backups).map(name => `<BlobPrefix><Name>${name}/</Name></BlobPrefix>`).join(''))
    const prefix = url.searchParams.get('prefix')
    if (prefix) {
      // Every blob whose name starts with the prefix, as Azure lists them.
      const names = Object.entries(backups).flatMap(([backup, { files }]) => Object.keys(files).map(path => `${backup}/${path}`)).filter(name => name.startsWith(prefix))
      return new Response(names.map(name => `<Blob><Name>${name}</Name></Blob>`).join(''))
    }
    const [, , backup, ...rest] = url.pathname.split('/').map(decodeURIComponent)
    const path = rest.join('/')
    // A manifest an earlier version encrypted with a key this device lacks fails as the legacy reader does.
    if (path === 'metadata.json' && options.sealed?.includes(backup!)) throw new LegacySealedError()
    const oversized = options.oversized?.find((entry) => entry.path === `${backup}/${path}`)
    if (oversized) return new Response(oversized.body.body)
    if (path === 'metadata.json' && options.otherTenant?.includes(backup!)) throw new LegacySealedError(undefined, true)
    if (path === 'metadata.json') return backups[backup!]?.metadata ? Response.json(backups[backup!]!.metadata) : new Response('', { status: 404 })
    reads.push(`${backup}/${path}`)
    await options.beforeRead?.(`${backup}/${path}`)
    if (options.unreadable?.includes(`${backup}/${path}`)) return new Response('', { status: 403 })
    const content = backups[backup!]?.files[path]
    return content === undefined ? new Response('', { status: 404 }) : Response.json(content)
  })
  vi.stubGlobal('fetch', stub)
  return { reads, stub }
}

const OLD = 'backup-2026-09-22-120000'
const NEW = 'backup-2026-09-23-120000'
const policy = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, displayName: name, '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', ...extra })

/** Two backups: A unchanged, B changed, C added, D deleted, E changed only in a volatile timestamp. */
function twoBackups(withItems: boolean): Record<string, FakeBackup> {
  const items = (entries: Record<string, { file: string; hash: string }>) => (withItems ? { Items: entries } : {})
  return {
    [NEW]: {
      metadata: { Status: 'Success', TenantId: TENANT_A, Trigger: 'scheduled', ...items({ 'DeviceConfigurations/a': { file: 'A.json', hash: 'ha' }, 'DeviceConfigurations/b': { file: 'B.json', hash: 'hb2' }, 'DeviceConfigurations/c': { file: 'C.json', hash: 'hc' }, 'DeviceConfigurations/e': { file: 'E.json', hash: 'he' } }) },
      files: {
        'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 8 }),
        'DeviceConfigurations/B.json': policy('b', 'B', { passwordMinimumLength: 12, omaSettings: [{ displayName: 'Setting', omaUri: './x', value: 2 }] }),
        'DeviceConfigurations/C.json': policy('c', 'C'),
        'DeviceConfigurations/E.json': policy('e', 'E', { modifiedDateTime: '2026-09-23T00:00:00Z' }),
      },
    },
    [OLD]: {
      metadata: { Status: 'Success', TenantId: TENANT_A, Trigger: 'manual', ...items({ 'DeviceConfigurations/a': { file: 'A.json', hash: 'ha' }, 'DeviceConfigurations/b': { file: 'B.json', hash: 'hb1' }, 'DeviceConfigurations/d': { file: 'D.json', hash: 'hd' }, 'DeviceConfigurations/e': { file: 'E.json', hash: 'he' } }) },
      files: {
        'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 8 }),
        'DeviceConfigurations/B.json': policy('b', 'B', { passwordMinimumLength: 8, omaSettings: [{ displayName: 'Setting', omaUri: './x', value: 1 }] }),
        'DeviceConfigurations/D.json': policy('d', 'D'),
        'DeviceConfigurations/E.json': policy('e', 'E', { modifiedDateTime: '2026-09-22T00:00:00Z' }),
      },
    },
  }
}

const request = (body: Record<string, unknown> = {}) => new NextRequest('http://tenuvault.internal/api/detect-drifts', { method: 'POST', body: JSON.stringify({ tenantId: TENANT_A, appId: 'app', clientSecret: 'test', storageAccountName: 'store', ...body }) })
const comparable = (drifts: any[]) => drifts.map(({ id: _id, detectedAt: _at, ...rest }) => rest).sort((a, b) => a.backupFile.localeCompare(b.backupFile))

describe('Drift scan', () => {
  it.each([true, false])('uses only verified companions for group comparison (same run %s)', async linked => {
    const backups = twoBackups(true)
    for (const id of [OLD, NEW]) {
      const companion = id.replace('backup-', 'backup-large-')
      const outcomes = [{ Folder: 'Groups', Outcome: 'saved', Saved: 1 }]
      Object.assign(backups[id]!.metadata!, { BackupFolder: id, RunId: id, CompanionBackup: companion, LargeBackupOutcomes: outcomes })
      backups[companion] = { files: {}, metadata: {
        Status: 'Success', Coverage: 'Complete', Failures: 0, TenantId: TENANT_A, BackupFolder: companion, CompanionBackup: id,
        RunId: linked || id === NEW ? id : 'other-run', Scope: { Included: ['Groups'] }, Outcomes: outcomes,
        LargeItems: { Groups: { version: 1, count: 1, shards: 1, complete: true } },
      } }
    }
    fakeStorage(backups)
    const response = await drift(request({ baseline: OLD, comparison: NEW }))
    expect(response.status).toBe(200)
    const result = await response.json()
    if (linked) {
      expect(result.inventoryBackups).toEqual({ baseline: OLD.replace('backup-', 'backup-large-'), comparison: NEW.replace('backup-', 'backup-large-') })
      expect(result.largeFolders).toEqual(['Groups'])
      expect(result.unknownTypes ?? []).not.toContain('Groups')
    } else {
      expect(result.inventoryBackups).toBeUndefined()
      expect(result.largeFolders).toBeUndefined()
      expect(result.unknownTypes).toContain('Groups')
    }
  })

  it('offers assignment review only for a readable baseline with restorable assignments', async () => {
    const backups = twoBackups(true)
    backups[OLD]!.files['DeviceConfigurations/D.json'] = policy('d', 'D', { assignments: [{ target: { groupId: 'target' } }] })
    fakeStorage(backups)
    const response = await drift(request({ baseline: OLD, comparison: NEW }))
    const { drifts } = await response.json()
    expect(drifts.find((entry: any) => entry.configId === 'd')).toMatchObject({ changeType: 'deleted', reviewAssignments: true })
    expect(drifts.filter((entry: any) => entry.reviewAssignments)).toHaveLength(1)
  })

  it('reports unread Users declared on the ordinary manifest in an interactive comparison', async () => {
    const files = { 'DeviceConfigurations/A.json': policy('a', 'A') }
    const ordinary = { TenantId: TENANT_A, Scope: { Included: ['DeviceConfigurations'] }, Outcomes: [{ Folder: 'DeviceConfigurations', Outcome: 'saved', Saved: 1 }] }
    fakeStorage({
      [OLD]: { metadata: { ...ordinary, Status: 'Success' }, files },
      [NEW]: { metadata: { ...ordinary, Status: 'Success',
        LargeBackupOutcomes: [{ Folder: 'Users', Outcome: 'failed', Saved: 0, Error: 'Could not read Users.' }] }, files },
    })
    const response = await drift(request({ baseline: OLD, comparison: NEW }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ drifts: [], unknownTypes: ['Users'], summary: { deleted: 0 } })
  })

  it.each([OLD, NEW])('keeps legacy compliance deletions when %s carries large inventory', async largeBackup => {
    const backups: Record<string, FakeBackup> = {
      [OLD]: { metadata: { TenantId: TENANT_A, Status: 'Success', Scope: { Included: ['CompliancePolicies', 'DeviceConfigurations'] } }, files: {
        'DeviceCompliancePolicies/Legacy.json': { id: 'legacy', displayName: 'Legacy compliance', '@odata.type': '#microsoft.graph.windows10CompliancePolicy', passwordRequired: true },
      } },
      [NEW]: { metadata: { TenantId: TENANT_A, Status: 'Success', Scope: { Included: ['CompliancePolicies', 'DeviceConfigurations'] } }, files: {} },
    }
    backups[largeBackup]!.metadata!.LargeItems = { DeviceConfigurations: { version: 1, count: 150000, shards: 150, complete: true } }
    const { stub } = fakeStorage(backups)
    const response = await drift(request({ baseline: OLD, comparison: NEW }))
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.drifts).toMatchObject([{ changeType: 'deleted', configId: 'legacy', configName: 'Legacy compliance' }])
    const prefixes = stub.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('prefix')).filter(Boolean)
    expect(prefixes.sort()).toEqual([`${OLD}/CompliancePolicies/`, `${OLD}/DeviceCompliancePolicies/`, `${NEW}/CompliancePolicies/`, `${NEW}/DeviceCompliancePolicies/`].sort())
  })

  it('skips items whose stored fingerprints match and finds the same drift as a full compare', async () => {
    const full = fakeStorage(twoBackups(false))
    const fullResponse = await drift(request())
    expect(fullResponse.status).toBe(200)
    const fullResult = await fullResponse.json()

    const skipping = fakeStorage(twoBackups(true))
    const skipResponse = await drift(request())
    expect(skipResponse.status).toBe(200)
    const skipResult = await skipResponse.json()

    expect(comparable(skipResult.drifts)).toEqual(comparable(fullResult.drifts))
    expect(skipResult.drifts.map((d: any) => `${d.changeType}:${d.configName}`).sort()).toEqual(['added:C', 'deleted:D', 'modified:B'])
    expect(skipResult.drifts.find((d: any) => d.configName === 'B').changes.map((c: any) => c.field).sort()).toEqual(['omaSettings[Setting].value', 'passwordMinimumLength'])
    // A and E have matching fingerprints, so neither copy is read.
    expect(skipping.reads.filter(path => /\/(A|E)\.json$/.test(path))).toEqual([])
    expect(full.reads.filter(path => /\/(A|E)\.json$/.test(path))).toHaveLength(4)
    expect(skipResult.stats).toEqual({ compared: 3, unchanged: 2 })
    expect(skipResult.summary).toMatchObject({ total: 3, added: 1, modified: 1, deleted: 1 })
    expect(skipResult.baseline).toEqual({ id: OLD, timestamp: '2026-09-22T12:00:00.000Z', trigger: 'manual', status: 'Success' })
    expect(skipResult.comparison).toMatchObject({ id: NEW, trigger: 'scheduled' })
  })

  it('skips a newer backup it cannot open when it picks the pair, and names the key when that backup is chosen', async () => {
    const SEALED = 'backup-2026-09-24-120000'
    fakeStorage({ ...twoBackups(true), [SEALED]: { metadata: { Status: 'Success' }, files: {} } }, { sealed: [SEALED] })
    const picked = await drift(request())
    expect(picked.status).toBe(200)
    const result = await picked.json()
    expect([result.baseline.id, result.comparison.id]).toEqual([OLD, NEW])

    const chosen = await drift(request({ baseline: NEW, comparison: SEALED }))
    expect(chosen.status).toBe(409)
    expect(await chosen.json()).toMatchObject({ error: LEGACY_SEALED_MESSAGE, code: 'BACKUP_UNREADABLE' })
  })

  it('places manifests that record no tenant by their markers: another tenant is skipped or refused (review repro)', async () => {
    const theirs = (name: string): FakeBackup => ({ metadata: { Status: 'Success' }, files: { '.tenuvault-owner.json': { TenantId: OTHER_TENANT, RunId: name }, 'DeviceConfigurations/X.json': policy('x', 'X') } })
    const B1 = 'backup-2026-09-24-120000', B2 = 'backup-2026-09-25-120000'
    const storage = fakeStorage({ ...twoBackups(true), [B1]: theirs(B1), [B2]: theirs(B2) })
    const chosen = await drift(request({ baseline: B1, comparison: B2 }))
    expect(chosen.status).toBe(403)
    expect(await chosen.json()).toMatchObject({ code: 'BACKUP_OTHER_TENANT' })
    expect(storage.reads).toContain(`${B1}/.tenuvault-owner.json`)
    const picked = await drift(request())
    expect(picked.status).toBe(200)
    const result = await picked.json()
    expect([result.baseline.id, result.comparison.id]).toEqual([OLD, NEW])
  })

  it('skips a backup whose marker is damaged when it picks the pair, and refuses it when chosen', async () => {
    const DAMAGED = 'backup-2026-09-24-120000'
    fakeStorage({ ...twoBackups(true), [DAMAGED]: { metadata: { Status: 'Success' }, files: { '.tenuvault-owner.json': { Source: 'TenuVault Desktop' } } } })
    const picked = await drift(request())
    expect(picked.status).toBe(200)
    expect((await picked.json()).comparison.id).toBe(NEW)
    const chosen = await drift(request({ baseline: NEW, comparison: DAMAGED }))
    expect(chosen.status).toBe(409)
    expect(await chosen.json()).toMatchObject({ code: 'BACKUP_UNREADABLE', error: expect.stringContaining('ownership record is damaged') })
  })

  it('refuses another tenant\'s backup as such before missing or unreadable handling, and skips it when picking', async () => {
    const MANIFESTLESS = 'backup-2026-09-24-120000', SEALED = 'backup-2026-09-25-120000'
    fakeStorage({
      ...twoBackups(true),
      // Another tenant's run that stopped before its manifest.
      [MANIFESTLESS]: { metadata: null, files: { '.tenuvault-owner.json': { TenantId: OTHER_TENANT } } },
      // An older encrypted manifest that a key here opens only for another signed-in tenant.
      [SEALED]: { metadata: { Status: 'Success' }, files: {} },
    }, { sealed: [], otherTenant: [SEALED] })
    for (const comparison of [MANIFESTLESS, SEALED]) {
      const chosen = await drift(request({ baseline: NEW, comparison }))
      expect(chosen.status).toBe(403)
      expect(await chosen.json()).toMatchObject({ code: 'BACKUP_OTHER_TENANT' })
    }
    const picked = await drift(request())
    expect(picked.status).toBe(200)
    const result = await picked.json()
    expect([result.baseline.id, result.comparison.id]).toEqual([OLD, NEW])
  })

  it('skips a backup whose marker is oversized when it picks the pair, and refuses it when chosen, reading it only to the cap', async () => {
    const BIG = 'backup-2026-09-24-120000'
    const bodies = [endlessBody(40, new TextEncoder().encode('{"TenantId":"')), endlessBody(40, new TextEncoder().encode('{"TenantId":"'))]
    const backups = { ...twoBackups(true), [BIG]: { metadata: { Status: 'Success' }, files: {} } }
    fakeStorage(backups, { oversized: [{ path: `${BIG}/.tenuvault-owner.json`, body: bodies[0]! }] })
    const picked = await drift(request())
    expect(picked.status).toBe(200)
    expect((await picked.json()).comparison.id).toBe(NEW)
    fakeStorage(backups, { oversized: [{ path: `${BIG}/.tenuvault-owner.json`, body: bodies[1]! }] })
    const chosen = await drift(request({ baseline: NEW, comparison: BIG }))
    expect(chosen.status).toBe(409)
    expect(await chosen.json()).toMatchObject({ code: 'BACKUP_UNREADABLE', error: expect.stringContaining('32 MiB') })
    for (const body of bodies) expect(body.pulled()).toBeLessThan(40)
  })

  it('reports an unreadable file as a warning instead of failing the scan', async () => {
    fakeStorage(twoBackups(true), { unreadable: [`${NEW}/DeviceConfigurations/B.json`] })
    const response = await drift(request())
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.warnings).toEqual([{ file: 'DeviceConfigurations/B.json', backup: NEW, message: expect.stringContaining('403') }])
    expect(result.drifts.map((d: any) => d.configName).sort()).toEqual(['C', 'D'])
  })

  it('lists each compared backup once and reports progress while checking and listing', async () => {
    const storage = fakeStorage(twoBackups(true))
    const progress: DriftScanProgress[] = []
    const unregister = registerDriftScan('scan-progress', { tenantId: TENANT_A, signal: new AbortController().signal, onProgress: (step) => void progress.push(step) })
    const response = await drift(request({ scanId: 'scan-progress' }))
    unregister()
    expect(response.status).toBe(200)
    expect((await response.json()).summary.total).toBe(3)

    // Both discovery namespaces, then each backup once. Listing every type folder of
    // both backups took 1 + 2 x 40 requests.
    const lists = storage.stub.mock.calls.map(([input]) => new URL(String(input))).filter(url => url.searchParams.get('comp') === 'list')
    expect(lists.map(url => url.searchParams.get('prefix'))).toEqual([null, 'backup-large-', `${NEW}/`, `${OLD}/`])

    // Found the backups, read both metadata files, listed both backups, then compared.
    expect(progress.slice(0, 7).map(step => `${step.phase} ${step.done}/${step.total}`)).toEqual([
      'checking 0/0', 'checking 1/0', 'checking 2/0', 'checking 3/0', 'listing 0/2', 'listing 1/2', 'listing 2/2',
    ])
    expect(progress[7]).toMatchObject({ phase: 'comparing', done: 0, total: 3 })
  })

  it('passes the scan signal to the revert history request', async () => {
    const storage = fakeStorage(twoBackups(false))
    const controller = new AbortController()
    const unregister = registerDriftScan('scan-signal', { tenantId: TENANT_A, signal: controller.signal, onProgress: () => {} })
    const response = await drift(request({ scanId: 'scan-signal' }))
    unregister()
    expect(response.status).toBe(200)
    const historyCall = storage.stub.mock.calls.find(([input]) => new URL(String(input)).pathname === '/api/revert-metadata')
    expect(historyCall).toBeDefined()
    expect(historyCall![1]?.signal).toBe(controller.signal)
  })

  it('requests no further listing pages once the scan is cancelled', async () => {
    const controller = new AbortController()
    const stub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal)
      // The scan is cancelled while the first page is read; that page still names a next one.
      controller.abort()
      return new Response('<Blobs /><NextMarker>page-2</NextMarker>')
    })
    vi.stubGlobal('fetch', stub)
    await expect(listBlobPages('https://store.blob.core.windows.net/intune-backups?restype=container&comp=list', 'test', controller.signal)).rejects.toThrow()
    expect(stub).toHaveBeenCalledTimes(1)
  })

  it('compares an explicit pair and refuses another tenant\'s backup', async () => {
    const backups = twoBackups(true)
    backups['backup-2026-09-21-120000'] = { metadata: { Status: 'Success', TenantId: OTHER_TENANT }, files: {} }
    fakeStorage(backups)
    const ok = await drift(request({ baseline: OLD, comparison: NEW }))
    expect(ok.status).toBe(200)
    expect((await ok.json()).baseline.id).toBe(OLD)
    const refused = await drift(request({ baseline: 'backup-2026-09-21-120000', comparison: NEW }))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'BACKUP_OTHER_TENANT' })
    const reversed = await drift(request({ baseline: NEW, comparison: OLD }))
    expect(reversed.status).toBe(400)
  })
})

describe('Drift item matching', () => {
  const meta = (items: Record<string, { file: string; hash: string }> | null) => ({ Status: 'Success', TenantId: TENANT_A, ...(items ? { Items: items } : {}) })

  it('reports a renamed item with the same Intune ID as modified, with the name and setting changes', async () => {
    const reads = fakeStorage({
      [NEW]: { metadata: meta({ 'ConfigurationPolicies/p1': { file: 'Login v3.8.json', hash: 'h2' } }), files: { 'ConfigurationPolicies/Login v3.8.json': { id: 'p1', name: 'Login v3.8', settings: [{ settingInstance: { settingDefinitionId: 'device_vendor_msft_policy_config_a_b', choiceSettingValue: { value: 'device_vendor_msft_policy_config_a_b_1', children: [] } } }] } } },
      [OLD]: { metadata: meta({ 'ConfigurationPolicies/p1': { file: 'Login v3.1.json', hash: 'h1' } }), files: { 'ConfigurationPolicies/Login v3.1.json': { id: 'p1', name: 'Login v3.1', settings: [{ settingInstance: { settingDefinitionId: 'device_vendor_msft_policy_config_a_b', choiceSettingValue: { value: 'device_vendor_msft_policy_config_a_b_0', children: [] } } }] } } },
    })
    const result = await (await drift(request())).json()
    expect(result.drifts).toHaveLength(1)
    expect(result.drifts[0]).toMatchObject({ changeType: 'modified', configName: 'Login v3.8', previousName: 'Login v3.1', configId: 'p1', backupFile: 'ConfigurationPolicies/Login v3.1.json', fromBackup: OLD })
    expect(result.drifts[0].changes.map((change: any) => change.field).sort()).toEqual(['name', 'settings[device_vendor_msft_policy_config_a_b].settingInstance.choiceSettingValue.value'])
    expect(result.summary).toMatchObject({ added: 0, modified: 1, deleted: 0 })
    expect(reads.reads).toHaveLength(2)
    // The changed setting's name and choices come from its Graph definition.
    expect(result.settingNames).toEqual({
      settings: { device_vendor_msft_policy_config_a_b: 'Name of device_vendor_msft_policy_config_a_b' },
      options: { device_vendor_msft_policy_config_a_b_0: 'Disabled', device_vendor_msft_policy_config_a_b_1: 'Enabled' },
    })
  })

  it('keeps a new ID that reuses a deleted item\'s file name as added and deleted', async () => {
    fakeStorage({
      [NEW]: { metadata: meta({ 'DeviceConfigurations/new': { file: 'A.json', hash: 'hn' } }), files: { 'DeviceConfigurations/A.json': policy('new', 'A') } },
      [OLD]: { metadata: meta({ 'DeviceConfigurations/old': { file: 'A.json', hash: 'ho' } }), files: { 'DeviceConfigurations/A.json': policy('old', 'A') } },
    })
    const result = await (await drift(request())).json()
    expect(result.drifts.map((d: any) => `${d.changeType}:${d.configId}`).sort()).toEqual(['added:new', 'deleted:old'])
  })

  it('matches by file name when a backup has no Items', async () => {
    fakeStorage({
      [NEW]: { metadata: meta({ 'DeviceConfigurations/a': { file: 'A.json', hash: 'h2' } }), files: { 'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 12 }) } },
      [OLD]: { metadata: meta(null), files: { 'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 8 }) } },
    })
    const result = await (await drift(request())).json()
    expect(result.drifts.map((d: any) => d.changeType)).toEqual(['modified'])
    expect(result.drifts[0].previousName).toBeUndefined()
  })

  it('reports an item whose file is missing from either backup as a warning, not as added or deleted', async () => {
    const items = { 'DeviceConfigurations/a': { file: 'A.json', hash: 'h1' }, 'DeviceConfigurations/b': { file: 'B.json', hash: 'h1' } }
    const changed = { 'DeviceConfigurations/a': { file: 'A.json', hash: 'h2' }, 'DeviceConfigurations/b': { file: 'B.json', hash: 'h2' } }
    fakeStorage({
      // A is missing from the comparison backup, B from the baseline.
      [NEW]: { metadata: meta(changed), files: { 'DeviceConfigurations/B.json': policy('b', 'B') } },
      [OLD]: { metadata: meta(items), files: { 'DeviceConfigurations/A.json': policy('a', 'A') } },
    })
    const result = await (await drift(request())).json()
    expect(result.drifts).toEqual([])
    expect(result.warnings).toEqual([
      { file: 'DeviceConfigurations/A.json', backup: NEW, message: expect.stringContaining('missing') },
      { file: 'DeviceConfigurations/B.json', backup: OLD, message: expect.stringContaining('missing') },
    ])
  })

  it('names the renamed newer file when it cannot be read', async () => {
    fakeStorage({
      [NEW]: { metadata: meta({ 'DeviceConfigurations/a': { file: 'A v2.json', hash: 'h2' } }), files: { 'DeviceConfigurations/A v2.json': policy('a', 'A v2') } },
      [OLD]: { metadata: meta({ 'DeviceConfigurations/a': { file: 'A v1.json', hash: 'h1' } }), files: { 'DeviceConfigurations/A v1.json': policy('a', 'A v1') } },
    }, { unreadable: [`${NEW}/DeviceConfigurations/A v2.json`] })
    const result = await (await drift(request())).json()
    expect(result.drifts).toEqual([])
    expect(result.warnings).toEqual([{ file: 'DeviceConfigurations/A v2.json', backup: NEW, message: expect.stringContaining('403') }])
  })

  it.each([
    ['own registration', 'own-app', 'TermsOfUseAgreements', 'NamedLocations', 'DeviceConfigurations'],
    ['TenuVault app', TENUVAULT_CLIENT_ID, 'NamedLocations', 'DeviceConfigurations', 'TermsOfUseAgreements'],
  ])('omits unread types in all services from backup changes and drift for %s', async (_method, appId, excluded, refused, unresolved) => {
    const covered = 'CompliancePolicies'
    const folders = [excluded, refused, unresolved, covered]
    const oldItems = Object.fromEntries(folders.map(folder => [`${folder}/a`, { file: 'A.json', hash: 'old' }]))
    const before = {
      Status: 'Success', TenantId: TENANT_A, AuthMode: 'delegated', Scope: { Included: folders }, Items: oldItems,
      Outcomes: folders.map(Folder => ({ Folder, Outcome: 'saved', Saved: 1 })),
    }
    const after = {
      Status: 'Success', TenantId: TENANT_A, AuthMode: 'delegated', Scope: { Included: [refused, unresolved, covered], Excluded: [excluded] },
      Items: { [`${refused}/b`]: { file: 'B.json', hash: 'partial' } }, Coverage: 'Incomplete',
      Outcomes: [{ Folder: refused, Outcome: 'skipped', Cause: 'role', Saved: 1 }, { Folder: covered, Outcome: 'notConfigured' }],
    }
    const { reads } = fakeStorage({
      [OLD]: { metadata: before, files: Object.fromEntries(folders.map(folder => [`${folder}/A.json`, policy('a', folder)])) },
      [NEW]: { metadata: after, files: { [`${refused}/B.json`]: policy('b', 'Partially captured') } },
    })
    expect(compareBackups(before, after)).toMatchObject([{ folder: covered, change: 'removed' }])
    expect(compareBackups(after, before)).toMatchObject([{ folder: covered, change: 'added' }])
    const changed = await (await backupChanges(request({ appId, backupId: NEW }))).json()
    expect(changed.changes).toMatchObject([{ folder: covered, change: 'removed' }])
    expect(new Set(changed.unknownTypes)).toEqual(new Set([excluded, refused, unresolved]))
    const listed = await (await listBackups(request({ appId, subscriptionId: 'local', resourceGroupName: 'local' }))).json()
    expect(listed.backups[0].changes).toEqual({ added: 0, modified: 0, removed: 1 })
    for (const documentItems of [false, true]) {
      const result = await (await drift(request({ appId, documentItems }))).json()
      expect(result.drifts).toMatchObject([{ backupFile: `${covered}/A.json`, changeType: 'deleted' }])
      expect(new Set(result.unknownTypes)).toEqual(new Set([excluded, refused, unresolved]))
    }
    expect(reads.filter(file => [excluded, refused, unresolved].some(folder => file.includes(`/${folder}/`)))).toEqual([])
  })

  it('preserves legacy changes and warns when a read failure did not name a type', async () => {
    const backups = twoBackups(true)
    backups[NEW]!.metadata!.Failures = 1
    backups[NEW]!.metadata!.Status = 'CompletedWithWarnings'
    fakeStorage(backups)
    const changes = summarize(compareBackups(backups[OLD]!.metadata!, backups[NEW]!.metadata!))
    expect(changes).toEqual({ added: 1, modified: 1, removed: 1 })
    const body = { appId: 'app', backupId: NEW }
    const changed = await (await backupChanges(request(body))).json()
    expect(changed).toMatchObject({ legacyReadFailure: true, changes: expect.arrayContaining([expect.objectContaining({ change: 'removed', id: 'd' })]) })
    const listed = await (await listBackups(request({ subscriptionId: 'local', resourceGroupName: 'local' }))).json()
    expect(listed.backups[0]).toMatchObject({ legacyReadFailure: true, changes })
    const result = await (await drift(request({ baseline: OLD, comparison: NEW }))).json()
    expect(result).toMatchObject({ legacyReadFailure: true, summary: { added: 1, modified: 1, deleted: 1 } })
    expect(result.unknownTypes).toBeUndefined()
  })

  it('agrees with the backup list counts for the same pair', async () => {
    const backups = twoBackups(true)
    fakeStorage(backups)
    const result = await (await drift(request())).json()
    const listed = summarize(compareBackups(backups[OLD]!.metadata as any, backups[NEW]!.metadata as any))
    expect({ added: result.summary.added, modified: result.summary.modified, removed: result.summary.deleted }).toEqual(listed)
  })
})

describe('Backup folder names', () => {
  const DAY_OLD = '2024-08-01'
  const UNDERSCORE_NEW = '2024-08-02_09-30-00_1722591000000'

  it('parses every format the backup list and drift detection share', () => {
    expect(parseBackupName('backup-2026-09-25-120000')).toEqual({ name: 'backup-2026-09-25-120000', timestamp: '2026-09-25T12:00:00.000Z', precision: 'second' })
    expect(parseBackupName('2026-09-25_12-00-00')).toMatchObject({ timestamp: '2026-09-25T12:00:00.000Z', precision: 'second' })
    expect(parseBackupName(UNDERSCORE_NEW)).toMatchObject({ timestamp: '2024-08-02T09:30:00.000Z' })
    expect(parseBackupName(DAY_OLD)).toEqual({ name: DAY_OLD, timestamp: DAY_OLD, precision: 'day' })
    for (const name of ['backup-2026-13-45-999999', 'tenant-metadata.json', 'backup-2026-09-25', '2026-09-25_12']) expect(parseBackupName(name)).toBeNull()
  })

  it('lists and compares legacy day-only and underscore backups alike', async () => {
    const backups: Record<string, FakeBackup> = {
      [UNDERSCORE_NEW]: { metadata: { Status: 'Success' }, files: { 'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 12 }) } },
      [DAY_OLD]: { metadata: { Status: 'Success' }, files: { 'DeviceConfigurations/A.json': policy('a', 'A', { passwordMinimumLength: 8 }) } },
    }
    fakeStorage(backups)
    const listed = await (await listBackups(new NextRequest('http://tenuvault.internal/api/list-backups', { method: 'POST', body: JSON.stringify({ tenantId: TENANT_A, appId: 'app', clientSecret: 'test', storageAccountName: 'store', subscriptionId: 'local', resourceGroupName: 'local' }) }))).json()
    expect(listed.backups.map((backup: any) => [backup.id, backup.timestamp])).toEqual([[UNDERSCORE_NEW, '2024-08-02T09:30:00.000Z'], [DAY_OLD, DAY_OLD]])

    const byDefault = await (await drift(request())).json()
    expect([byDefault.baseline.id, byDefault.comparison.id]).toEqual([DAY_OLD, UNDERSCORE_NEW])
    expect(byDefault.drifts.map((d: any) => d.changeType)).toEqual(['modified'])
    expect((await drift(request({ baseline: DAY_OLD, comparison: UNDERSCORE_NEW }))).status).toBe(200)
  })

  it('lets the scan job start an explicit legacy pair', async () => {
    fakeStorage({})
    const jobs = new DriftJobs({ store: memoryStore(), tenant: () => ({ tenantId: TENANT_A, name: 'Contoso', clientId: 'app', storageAccountName: 'store' }), plan: async () => 'community', api: async () => Response.json({ error: 'x' }, { status: 500 }) })
    const job = await jobs.start(TENANT_A, { baseline: DAY_OLD, comparison: UNDERSCORE_NEW })
    expect(job).toMatchObject({ baseline: DAY_OLD, comparison: UNDERSCORE_NEW })
    await jobs.settled(job.jobId)
  })
})

describe('Drift scan jobs', () => {
  const setup = () => {
    const store = memoryStore()
    const notified: string[] = []
    const profile = { tenantId: TENANT_A, name: 'Contoso', clientId: 'app', storageAccountName: 'store' }
    const jobs = new DriftJobs({
      store,
      tenant: (id) => (id.toLowerCase() === TENANT_A ? profile : null),
      plan: async () => 'community',
      // The API host, reduced to the route: the tenant's credentials are filled in by apiBody.
      api: (path, tenantId, body) => drift(new NextRequest(`http://tenuvault.internal${path}`, { method: 'POST', body: JSON.stringify(apiBody(tenantId, { clientId: 'app', storageAccountName: 'store' }, body)) })),
      notify: (job) => void notified.push(job.status),
    })
    return { jobs, store, notified, profile }
  }

  it("uses the same distinct IDs for attribution and display when reading overlapping legacy rows", () => {
    const { store, jobs } = setup()
    const drifts = ["a", "b"].map(configId => ({ id: "drift-1", configId }))
    store.set(`drift.result.v1.${TENANT_A}`, JSON.stringify({ schemaVersion: 1, tenantId: TENANT_A, jobId: "old", storageAccountName: "store", drifts, baseline: { id: OLD }, comparison: { id: NEW } }))
    const result = jobs.result(TENANT_A)!
    expect(new Set(result.drifts.map(drift => drift.id)).size).toBe(2)
    expect(jobs.result(TENANT_A)?.drifts).toEqual(result.drifts)
  })

  /** Holds every policy read until released. */
  function gate() {
    let release!: () => void
    const opened = new Promise<void>(resolve => { release = resolve })
    let firstRead!: () => void
    const started = new Promise<void>(resolve => { firstRead = resolve })
    return { release, started, beforeRead: async () => { firstRead(); await opened } }
  }

  it('starts in the background, reports progress, runs once per tenant and saves the result', async () => {
    const reads = gate()
    fakeStorage(twoBackups(true), { beforeRead: reads.beforeRead })
    const { jobs, store, notified } = setup()

    const job = await jobs.start(TENANT_A)
    expect(job).toMatchObject({ status: 'running', tenantId: TENANT_A, baseline: null })
    await reads.started
    const running = jobs.list().find(entry => entry.jobId === job.jobId)!
    expect(running).toMatchObject({ phase: 'comparing', total: 3, detail: expect.stringContaining('of 3') })
    expect(running.percent).toBeGreaterThanOrEqual(10)

    // One scan per tenant: the default pair joins the running scan, another pair is refused.
    expect((await jobs.start(TENANT_A)).jobId).toBe(job.jobId)
    await expect(jobs.start(TENANT_A, { baseline: OLD, comparison: NEW })).rejects.toMatchObject({ status: 409 })

    reads.release()
    await jobs.settled(job.jobId)
    expect(jobs.list()[0]).toMatchObject({ status: 'completed', percent: 100, summary: { total: 3 } })
    expect(notified).toEqual(['completed'])
    const saved = jobs.result(TENANT_A)!
    expect(saved).toMatchObject({ tenantId: TENANT_A, jobId: job.jobId, baseline: { id: OLD }, comparison: { id: NEW } })
    expect(saved.drifts).toHaveLength(3)
    expect(store.values.has(`drift.result.v1.${TENANT_A}`)).toBe(true)
    expect(saved.storageAccountName).toBe('store')
  })

  it('moves the progress bar between listing the two backups', async () => {
    const storage = fakeStorage(twoBackups(true))
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    // The older backup's listing waits, so the scan stays between its two listings.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).searchParams.get('prefix') === `${OLD}/`) await held
      return storage.stub(input)
    }))
    const { jobs } = setup()
    const job = await jobs.start(TENANT_A)
    await vi.waitFor(() => expect(jobs.list()[0]).toMatchObject({ phase: 'listing', done: 1, total: 2 }))
    // Past checking (at most 5) and short of comparing (from 10).
    expect(jobs.list()[0]!.percent).toBe(8)
    release()
    await jobs.settled(job.jobId)
    expect(jobs.list()[0]).toMatchObject({ status: 'completed', percent: 100 })
  })

  it('does not show a result saved for the storage account the tenant used before', async () => {
    fakeStorage(twoBackups(true))
    const { jobs, profile } = setup()
    const job = await jobs.start(TENANT_A)
    await jobs.settled(job.jobId)
    expect(jobs.result(TENANT_A)).not.toBeNull()
    profile.storageAccountName = `tvlocal-${TENANT_A}`
    expect(jobs.result(TENANT_A)).toBeNull()
  })

  it('falls back to the saved result when an oversized in-memory result belongs to another storage account', async () => {
    const store = memoryStore()
    const profile = { tenantId: TENANT_A, name: 'Contoso', clientId: 'app', storageAccountName: 'store-b' }
    store.set(`drift.result.v1.${TENANT_A}`, JSON.stringify({ schemaVersion: 1, tenantId: TENANT_A, jobId: 'earlier-a', storageAccountName: 'store-a', drifts: [], baseline: { id: OLD }, comparison: { id: NEW } }))
    const jobs = new DriftJobs({
      store,
      tenant: (id) => (id.toLowerCase() === TENANT_A ? profile : null),
      plan: async () => 'community',
      api: async () => Response.json({ drifts: [{ blob: 'x'.repeat(4_100_000) }], baseline: { id: OLD }, comparison: { id: NEW }, summary: { total: 1 } }),
    })
    const job = await jobs.start(TENANT_A)
    await jobs.settled(job.jobId)
    expect(jobs.result(TENANT_A)?.jobId).toBe(job.jobId)
    profile.storageAccountName = 'store-a'
    expect(jobs.result(TENANT_A)?.jobId).toBe('earlier-a')
  })

  it('does not audit read-only drift scans, including cancelled scans', async () => {
    const dispatch = vi.fn(async () => new Response('{}'))
    const record = createAuditRecorder(dispatch, () => null)
    const scan = new Request('http://tenuvault.internal/api/detect-drifts', { method: 'POST' })
    const body = JSON.stringify({ tenantId: TENANT_A, appId: 'app', clientSecret: 'x', storageAccountName: 'store' })
    record(scan, body, Response.json({ code: 'CANCELLED' }, { status: 409, headers: { [CANCELLED_HEADER]: '1' } }))
    expect(dispatch).not.toHaveBeenCalled()
    record(scan, body, Response.json({ drifts: [] }))
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('stops reading backup files once cancelled and keeps the previous result', async () => {
    const reads = gate()
    // More changed items than are read at once, so the cancel lands with reads still to come.
    const files = (version: number) => Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`DeviceConfigurations/P${i}.json`, policy(`p${i}`, `P${i}`, { passwordMinimumLength: version })]))
    const storage = fakeStorage({
      [NEW]: { metadata: { Status: 'Success', TenantId: TENANT_A }, files: files(12) },
      [OLD]: { metadata: { Status: 'Success', TenantId: TENANT_A }, files: files(8) },
    }, { beforeRead: reads.beforeRead })
    const { jobs, store, notified } = setup()
    store.set(`drift.result.v1.${TENANT_A}`, JSON.stringify({ schemaVersion: 1, tenantId: TENANT_A, jobId: 'earlier', storageAccountName: 'store', drifts: [], baseline: { id: OLD }, comparison: { id: NEW } }))

    const job = await jobs.start(TENANT_A)
    await reads.started
    expect(jobs.cancel(TENANT_A, job.jobId).status).toBe('cancelled')
    const inFlight = storage.reads.length
    reads.release()
    await jobs.settled(job.jobId)

    // Reads already sent finish; no new file is read after the cancel.
    expect(inFlight).toBeLessThan(60)
    expect(storage.reads.length).toBe(inFlight)
    expect(storage.stub.mock.calls.some(([input]) => new URL(String(input)).pathname === '/api/revert-metadata')).toBe(false)
    expect(jobs.list()[0]).toMatchObject({ status: 'cancelled' })
    expect(jobs.result(TENANT_A)?.jobId).toBe('earlier')
    expect(notified).toEqual(['cancelled'])
  })

  it('records why a scan could not run', async () => {
    fakeStorage({ [NEW]: twoBackups(true)[NEW]! })
    const { jobs } = setup()
    const job = await jobs.start(TENANT_A)
    await jobs.settled(job.jobId)
    expect(jobs.list()[0]).toMatchObject({ status: 'failed', code: 'INSUFFICIENT_BACKUPS' })
    expect(jobs.result(TENANT_A)).toBeNull()
  })

  it('answers the drift-scan route actions', async () => {
    fakeStorage(twoBackups(true))
    const { jobs } = setup()
    const routes = driftScanRoutes(jobs)
    expect((await call(routes, '/api/drift-scan', { action: 'start', tenantId: OTHER_TENANT })).status).toBe(404)
    expect((await call(routes, '/api/drift-scan', { action: 'start', tenantId: TENANT_A, baseline: OLD })).status).toBe(400)
    const started = await call(routes, '/api/drift-scan', { action: 'start', tenantId: TENANT_A, baseline: OLD, comparison: NEW })
    expect(started).toMatchObject({ status: 200, body: { job: { status: 'running', baseline: OLD, comparison: NEW } } })
    await jobs.settled(started.body.job.jobId)
    expect((await call(routes, '/api/drift-scan', { action: 'jobs' })).body.jobs).toHaveLength(1)
    const result = await call(routes, '/api/drift-scan', { action: 'result', tenantId: TENANT_A })
    expect(result.body.result.summary.total).toBe(3)
    expect((await call(routes, '/api/drift-scan', { action: 'cancel', tenantId: TENANT_A, jobId: 'missing' })).status).toBe(404)
    expect(new DriftJobError('x').status).toBe(400)
  })
})


it("selects an ordinary pair past a lone newer large backup and refuses cross-class pairs", async () => {
  const folders = [
    { name: "backup-large-2026-11-17-120000", timestamp: "2026-11-17T12:00:00Z" },
    { name: "backup-2026-11-16-120000", timestamp: "2026-11-16T12:00:00Z" },
    { name: "backup-2026-11-15-120000", timestamp: "2026-11-15T12:00:00Z" },
  ]
  const options = { folders, tenantId: TENANT_A, load: async () => ({ Status: "Success" }) }
  const pair = await selectBackupPair(options)
  expect(pair.comparison.name).toBe(folders[1]!.name)
  expect(pair.baseline.name).toBe(folders[2]!.name)
  await expect(selectBackupPair({ ...options, baseline: folders[2]!.name, comparison: folders[0]!.name })).rejects.toMatchObject({ code: "INVALID_PAIR" })
})

it("compares a weekly profile with the newest earlier capture of each category", async () => {
  const priorWeekly = "backup-2026-09-16-120000"
  const compliance = "CompliancePolicies"
  const configuration = "DeviceConfigurations"
  const capture = (profile: string, folders: string[], revision: number): FakeBackup => ({
    metadata: {
      TenantId: TENANT_A, Status: "Success", Profile: profile, Scope: { Included: folders },
      Items: Object.fromEntries(folders.map(folder => [`${folder}/a`, { file: "A.json", hash: String(revision) }])),
    },
    files: Object.fromEntries(folders.map(folder => [`${folder}/A.json`, policy("a", "A", { revision })])),
  })
  fakeStorage({
    [NEW]: capture("weekly", [compliance, configuration], 3),
    [OLD]: capture("daily", [compliance], 2),
    [priorWeekly]: capture("weekly", [compliance, configuration], 1),
  })
  const baselineByFolder = { [configuration]: priorWeekly, [compliance]: OLD }
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  const detected = await drift(request()).then(response => response.json()).finally(() => clock.mockRestore())
  expect(new Set(detected.drifts.map((row: { id: string }) => row.id)).size).toBe(2)
  expect(detected).toMatchObject({ baselineByFolder, summary: { modified: 2, added: 0, deleted: 0 } })
  expect(detected.drifts).toEqual(expect.arrayContaining([
    expect.objectContaining({ backupFile: `${compliance}/A.json`, fromBackup: OLD }),
    expect.objectContaining({ backupFile: `${configuration}/A.json`, fromBackup: priorWeekly }),
  ]))
  const changes = await (await backupChanges(request({ backupId: NEW }))).json()
  expect(changes).toMatchObject({ baselineByFolder, comparedWith: OLD, changes: expect.arrayContaining([
    expect.objectContaining({ folder: configuration, fields: [expect.objectContaining({ oldValue: 1, newValue: 3 })] }),
  ]) })
  const listing = await (await listBackups(request({ subscriptionId: "local", resourceGroupName: "local" }))).json()
  expect(listing.backups[0]).toMatchObject({ profile: "weekly", baselineByFolder, changes: { modified: 2 } })
  const explicit = await (await drift(request({ baseline: OLD, comparison: NEW }))).json()
  expect(explicit.summary.modified).toBe(1)
})
