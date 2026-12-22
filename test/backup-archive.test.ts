import { expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { comparableSnapshot } from '../src/shared/intune/compare'
import { assertArchiveFileSize, importArchive, importConfirmedArchive, reviewArchive } from '../src/main/backup/archive'
import { LocalBlobStore } from '../src/main/storage/local-blob-store'
import { MAX_BACKUP_ARCHIVE_TOTAL_BYTES } from '../src/shared/constants'
const tenant = '11111111-1111-1111-1111-111111111111'
const id = 'backup-2026-09-26-120000'
async function archive(change?: (zip: JSZip) => void) {
  const zip = new JSZip(), snapshot = { id: 'policy', displayName: 'Example' }
  zip.file('DeviceConfigurations/policy.json', JSON.stringify(snapshot))
  zip.file('metadata.json', JSON.stringify({ BackupFolder: id, Status: 'Success', Failures: 0, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 }, Items: { 'DeviceConfigurations/policy': { file: 'policy.json', hash: createHash('sha256').update(JSON.stringify(comparableSnapshot(snapshot))).digest('base64').slice(0,22) } } }))
  zip.file('tenuvault-manifest.json', JSON.stringify({ version: 1, sourceTenantId: tenant, backupId: id }))
  change?.(zip)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
it('reviews a complete archive, preserves source tenant and rejects a duplicate import', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-'))
  try {
    const store = new LocalBlobStore(root, [Buffer.alloc(32, 4)]), reviewed = await reviewArchive(await archive())
    expect(reviewed).toMatchObject({ tenantId: tenant, backupId: id, count: 1 })
    await importArchive(store, reviewed)
    expect(JSON.parse((await store.get(`tvlocal-${tenant}`, 'intune-backups', `${id}/metadata.json`)).data.toString())).toMatchObject({ TenantId: tenant, SourceTenantId: tenant, Import: { sha256: reviewed.digest } })
    await expect(importArchive(store, reviewed)).rejects.toThrow('already exists')
  } finally { await rm(root, { recursive: true, force: true }) }
})
it.each(['../evil.json', '/evil.json', 'DeviceConfigurations/../evil.json'])('rejects unsafe path %s before JSZip normalization', async path => {
  await expect(reviewArchive(await archive(zip => { zip.file(path, '{}') }))).rejects.toThrow('Unsafe')
})
it('rejects missing provenance and missing or modified snapshots', async () => {
  await expect(reviewArchive(await archive(zip => { zip.remove('tenuvault-manifest.json') }))).rejects.toThrow('manifest')
  await expect(reviewArchive(await archive(zip => { zip.remove('DeviceConfigurations/policy.json') }))).rejects.toThrow('Missing')
  await expect(reviewArchive(await archive(zip => { zip.file('DeviceConfigurations/policy.json', '{"id":"policy","displayName":"Tampered"}') }))).rejects.toThrow('inventory')
  const other = async (zip: JSZip) => { const metadata = JSON.parse(await zip.file('metadata.json')!.async('string')); zip.file('metadata.json', JSON.stringify({ ...metadata, TenantId: '22222222-2222-2222-2222-222222222222' })) }
  const zip = await JSZip.loadAsync(await archive()); await other(zip)
  await expect(reviewArchive(await zip.generateAsync({ type: 'nodebuffer' }))).rejects.toThrow('another tenant')
})
it('rejects an archive whose declared expansion exceeds the limit', async () => {
  const raw = await archive(); const offset = raw.indexOf(Buffer.from([0x50,0x4b,0x01,0x02])); raw.writeUInt32LE(129 * 1024 * 1024, offset + 24)
  await expect(reviewArchive(raw)).rejects.toThrow('oversized')
})

it('attempts all rollback deletions and preserves the original write failure', async () => {
  let writes = 0
  const cleanup = vi.fn(async () => { throw new Error('cleanup failed') })
  const store = { createContainer: async () => true, list: async () => [], put: async (_account: string, _container: string, name: string) => { if (++writes === 3) throw new Error('original failure'); return { name, etag: String(writes) } }, delete: cleanup } as unknown as LocalBlobStore
  const reviewed = await reviewArchive(await archive())
  reviewed.files.set('DeviceConfigurations/second.json', Buffer.from('{}'))
  await expect(importArchive(store, reviewed)).rejects.toThrow('original failure')
  expect(cleanup).toHaveBeenCalledTimes(2)
})

it('claims a license slot for the archive tenant only after the import is confirmed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-'))
  try {
    const store = new LocalBlobStore(root, [Buffer.alloc(32, 4)]), reviewed = await reviewArchive(await archive())
    const list = async () => (await store.list(`tvlocal-${tenant}`, 'intune-backups')).map(blob => blob.name)
    // Cancelling the review leaves the license untouched and imports nothing.
    const license = vi.fn(async () => 'community')
    expect(await importConfirmedArchive(store, reviewed, async () => false, license)).toBe(false)
    expect(license).not.toHaveBeenCalled()
    expect(await list()).toEqual([])
    // A refused license stops a confirmed import before anything is written.
    const refused = vi.fn(async () => { throw new Error('Community covers one tenant') })
    await expect(importConfirmedArchive(store, reviewed, async () => true, refused)).rejects.toThrow('Community covers one tenant')
    expect(refused).toHaveBeenCalledWith(tenant)
    expect(await list()).toEqual([])
    // A confirmed import checks the license after the confirmation, then imports.
    const order: string[] = []
    expect(await importConfirmedArchive(store, reviewed, async () => { order.push('confirm'); return true }, async (id) => { order.push(`license ${id}`) })).toBe(true)
    expect(order).toEqual(['confirm', `license ${tenant}`])
    expect(await list()).toContain(`${id}/metadata.json`)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('reviews an archive with Autopilot devices, which TotalPolicies leaves out', async () => {
  const device = { id: 'ap-1', serialNumber: 'SN-0001', groupTag: 'Sales' }
  const hash = (value: Parameters<typeof comparableSnapshot>[0]) => createHash('sha256').update(JSON.stringify(comparableSnapshot(value))).digest('base64').slice(0, 22)
  const policy = { id: 'policy', displayName: 'Example' }
  const raw = await archive(zip => {
    zip.file('AutopilotDevices/SN-0001.json', JSON.stringify(device))
    zip.file('metadata.json', JSON.stringify({ BackupFolder: id, Status: 'Success', Failures: 0, ItemCounts: { DeviceConfigurations: 1, AutopilotDevices: 1, TotalPolicies: 1 }, Items: { 'DeviceConfigurations/policy': { file: 'policy.json', hash: hash(policy) }, 'AutopilotDevices/ap-1': { file: 'SN-0001.json', hash: hash(device) } } }))
  })
  expect(await reviewArchive(raw)).toMatchObject({ count: 2 })
})

it('admits an archive file up to the backup download total and refuses a larger one before reading it', () => {
  expect(() => assertArchiveFileSize(MAX_BACKUP_ARCHIVE_TOTAL_BYTES)).not.toThrow()
  expect(() => assertArchiveFileSize(64 * 1024 * 1024)).not.toThrow()
  expect(() => assertArchiveFileSize(MAX_BACKUP_ARCHIVE_TOTAL_BYTES + 1)).toThrow('Choose an archive smaller than 128 MiB')
})

it('imports metadata between 8 and 32 MiB', async () => {
  const raw = await archive(zip => {
    const backup = zip.file('metadata.json')!
    // Pad the generated metadata without changing its inventory.
    zip.file('metadata.json', backup.async('string').then(value => value + ' '.repeat(8 * 1024 * 1024)))
  })
  expect((await reviewArchive(raw)).count).toBe(1)
})

it('preserves an audit archive from a complete backup and rejects a missing audit file', async () => {
  const window = { from: '2026-09-25T12:00:00.000Z', to: '2026-09-26T12:00:00.000Z', count: 1 }
  const withAudit = async (state: 'complete' | 'missing' | 'changed') => {
    const zip = await JSZip.loadAsync(await archive())
    const metadata = JSON.parse(await zip.file('metadata.json')!.async('string'))
    const body = JSON.stringify({ window, value: [{ id: 'event', activityDateTime: window.to }] })
    zip.file('metadata.json', JSON.stringify({ ...metadata, AuditArchive: { ...window, sha256: createHash('sha256').update(body).digest('hex') } }))
    if (state !== 'missing') zip.file('AuditEvents/auditEvents.json', state === 'changed' ? body.replace('event', 'other') : body)
    return zip.generateAsync({ type: 'nodebuffer' })
  }
  const reviewed = await reviewArchive(await withAudit('complete'))
  expect(reviewed.count).toBe(1)
  expect(reviewed.files.has('AuditEvents/auditEvents.json')).toBe(true)
  for (const state of ['missing', 'changed'] as const) await expect(reviewArchive(await withAudit(state))).rejects.toThrow('Intune audit archive does not match')
})
