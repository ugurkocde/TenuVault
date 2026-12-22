import { describe, expect, it, vi } from 'vitest'
import { bindRestoreConnection } from '../src/main/restore/dispatch'
import { typeForFolder } from '../src/shared/intune/registry'
import { buildUpdatePlan } from '../src/shared/intune/restore-plan'
import { resolveReplacement, Restorer, type GraphCall } from '../src/portal/lib/policies/graph-restore'
import { saveWrite, setRestoreJournalStore, writeKey } from '../src/main/storage/restore-journal'

const folders = ['AutopilotProfiles', 'AppleEnrollmentProfiles', 'TermsAndConditions', 'RoleDefinitions']
describe.each(folders)('%s assignment replacement guard', folder => {
  const type = typeForFolder(folder)!
  it.each(['addition', 'removal', 'empty', 'repeat'])('blocks unsupported %s before any write', async scenario => {
    const desired = scenario === 'empty' ? [] : [{ id: 'desired', target: { groupId: 'group-new' } }]
    const snapshot = { id: 'object', displayName: 'Wanted', assignments: desired, roleAssignments: desired }
    const current = { ...snapshot, displayName: 'Current', assignments: [{ id: 'old' }], roleAssignments: [] }
    expect(() => buildUpdatePlan(type, snapshot, 'object', { includeAssignments: true, current })).toThrow('Assignment replacement is not supported')
    const graph = vi.fn<GraphCall>(async (method, path) => ({ status: 200, body: path.split('?')[0]!.endsWith('/object') ? current : { value: [] } }))
    const restorer = new Restorer(graph, { mode: 'replace', assignments: true })
    for (let count = 0; count < 2; count++) {
      const result = await restorer.restore(`backup/${folder}/object.json`, snapshot)
      expect(result.success).toBe(false)
      expect(result.error).toContain('Assignment replacement is not supported')
    }
    expect(graph.mock.calls.every(([method]) => method === 'GET')).toBe(true)
    expect(buildUpdatePlan(type, snapshot, 'object', { includeAssignments: false, current }).every(step => step.kind === 'content')).toBe(true)
  })
})

describe('RoleDefinitions restore with assignments', () => {
  const snapshot = { id: 'role', displayName: 'Helpdesk', rolePermissions: [], roleAssignments: [{ id: 'ra', displayName: 'Helpdesk team', members: ['group-a'], resourceScopes: ['group-b'] }] }
  const run = async (assignments: boolean) => {
    const graph = vi.fn<GraphCall>(async (method) => ({ status: method === 'POST' ? 201 : 200, body: { id: 'new-role' } }))
    const result = await new Restorer(graph, { mode: 'copy', assignments }).restore('backup/RoleDefinitions/Helpdesk.json', snapshot)
    return { result, posts: graph.mock.calls.filter(([method]) => method === 'POST').map(([, path]) => path) }
  }

  it('warns that restored role assignments recreate revoked memberships', async () => {
    const { result, posts } = await run(true)
    expect(result.success).toBe(true)
    expect(posts).toContain('deviceManagement/roleAssignments')
    expect(result.warnings).toEqual([typeForFolder('RoleDefinitions')!.assignmentWarning])
    expect(result.warnings![0]).toContain('revoked')
  })

  it('does not warn when assignments are left out', async () => {
    const { result, posts } = await run(false)
    expect(result.success).toBe(true)
    expect(posts).not.toContain('deviceManagement/roleAssignments')
    expect(result.warnings).toBeUndefined()
  })
})

describe('create with assignments to a deleted group', () => {
  it('refuses before creating the policy when an assignment group no longer exists', async () => {
    const snapshot = { id: 'policy', displayName: 'Assigned', omaSettings: [], assignments: [{ id: 'a1', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'gone-group' } }] }
    const graph = vi.fn<GraphCall>(async (method, path) => {
      if (method === 'POST') return { status: 201, body: { id: 'created' } } as Awaited<ReturnType<GraphCall>>
      if (path === 'groups/gone-group') return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found' } } } as Awaited<ReturnType<GraphCall>>
      return { status: 200, body: { value: [] } } as Awaited<ReturnType<GraphCall>>
    })
    const result = await new Restorer(graph, { mode: 'copy', assignments: true }).restore('backup/DeviceConfigurations/Assigned.json', snapshot)
    expect(result.success).toBe(false)
    expect(result.error).toContain('Unresolved dependencies')
    expect(graph.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })
})

describe('replace restore after an earlier recreation', () => {
  const snapshot = { id: 'gone', displayName: 'Deleted', omaSettings: [] }
  const seedJournal = (sourceId: string | null = 'gone', label: string | null = 'Deleted', copy?: boolean) => {
    const data = new Map<string, string>()
    setRestoreJournalStore({ get: k => data.get(k) ?? null, set: (k, v) => { data.set(k, v) }, delete: k => { data.delete(k) } })
    const type = typeForFolder('DeviceConfigurations')!
    saveWrite({ key: writeKey('tenant', 'POST', type.path, { displayName: 'Deleted' }), tenant: 'tenant', method: 'POST', path: type.path, at: new Date().toISOString(), state: 'complete', objectId: 'recreated-id', label: label ?? undefined, copy, ...(sourceId ? { sourceId } : {}) })
  }
  const graph = (recreatedLive: boolean) => vi.fn<GraphCall>(async (method, path) => {
    if (method === 'POST') return { status: 201, body: { id: 'duplicate' } } as Awaited<ReturnType<GraphCall>>
    if (path.includes('/assignments')) return { status: 200, body: { value: [] } } as Awaited<ReturnType<GraphCall>>
    if (path.includes('recreated-id')) return (recreatedLive ? { status: 200, body: { id: 'recreated-id', displayName: 'Deleted', omaSettings: [] } } : { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found' } } }) as Awaited<ReturnType<GraphCall>>
    return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found' } } } as Awaited<ReturnType<GraphCall>>
  })

  it('does not adopt an unlabelled legacy copy even after rollover and a live rename', async () => {
    seedJournal('gone', null)
    const calls = graph(true)
    const bound = bindRestoreConnection(calls, 'tenant')
    const type = typeForFolder('DeviceConfigurations')!
    expect(await resolveReplacement(bound, type, snapshot)).toBeUndefined()
    for (let i = 0; i < 1000; i++) saveWrite({ key: 'other' + i, tenant: 'tenant', method: 'PATCH', path: type.path, at: new Date().toISOString(), state: 'complete' })
    expect(await resolveReplacement(bound, type, snapshot)).toBeUndefined()
    expect(calls.mock.calls.some(([, path]) => path.includes('recreated-id'))).toBe(false)
  })

  it.each([undefined, true, false])('keeps label eligibility consistent through rollover for copy=%s', async copy => {
    seedJournal('gone', '[Restored] Deleted', copy)
    const calls = graph(true)
    const bound = bindRestoreConnection(calls, 'tenant')
    const type = typeForFolder('DeviceConfigurations')!
    const check = async () => {
      if (copy === false) await expect(resolveReplacement(bound, type, { ...snapshot, displayName: 'Renamed' })).rejects.toThrow('different name')
      else expect(await resolveReplacement(bound, type, snapshot)).toBeUndefined()
    }
    await check()
    for (let i = 0; i < 1000; i++) saveWrite({ key: 'other' + i, tenant: 'tenant', method: 'PATCH', path: type.path, at: new Date().toISOString(), state: 'complete' })
    await check()
    expect(calls.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })

  it('previews the replacement, survives journal rollover, and refuses a target change', async () => {
    seedJournal()
    const calls = graph(true)
    const bound = bindRestoreConnection(calls, 'tenant')
    const type = typeForFolder('DeviceConfigurations')!
    for (let i = 0; i < 1000; i++) saveWrite({ key: 'other' + i, tenant: 'tenant', method: 'PATCH', path: type.path, at: new Date().toISOString(), state: 'complete' })
    expect(await resolveReplacement(bound, type, snapshot)).toMatchObject({ id: 'recreated-id' })
    const restorer = new Restorer(bound, { mode: 'replace', assignments: false, verifyTarget: (_, id) => {
      if (id !== null) throw new Error('Review again')
    } })
    expect(await restorer.restore('backup/DeviceConfigurations/Deleted.json', snapshot)).toMatchObject({ success: false, error: 'Review again' })
    expect(calls.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })

  it('reuses the recreated object instead of creating a duplicate on a fresh replace run', async () => {
    seedJournal()
    const calls = graph(true)
    const result = await new Restorer(bindRestoreConnection(calls, 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'unchanged', policyId: 'recreated-id' })
    expect(calls.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })

  it('does not follow a recreation recorded for a different tenant', async () => {
    seedJournal()
    const calls = graph(true)
    bindRestoreConnection(calls, 'other-tenant')
    const result = await new Restorer(calls, { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created' })
    expect(calls.mock.calls.some(([, path]) => path.includes('recreated-id'))).toBe(false)
  })

  it('recreates anew when the earlier recreation was deleted since', async () => {
    seedJournal()
    const result = await new Restorer(bindRestoreConnection(graph(false), 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created', policyId: 'duplicate' })
  })

  it('does not reuse a legacy creation recorded without a source snapshot ID', async () => {
    seedJournal(null)
    const result = await new Restorer(bindRestoreConnection(graph(true), 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created', policyId: 'duplicate' })
  })

  it('does not reuse a creation recorded for another snapshot with the same name', async () => {
    seedJournal('another-original')
    const result = await new Restorer(bindRestoreConnection(graph(true), 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created', policyId: 'duplicate' })
  })

  it('stops without creating when the recreated object cannot be read back conclusively', async () => {
    seedJournal()
    const calls = vi.fn<GraphCall>(async (method, path) => {
      if (method === 'POST') return { status: 201, body: { id: 'duplicate' } } as Awaited<ReturnType<GraphCall>>
      if (path.includes('recreated-id')) return { status: 503, body: { error: { message: 'Unavailable' } } } as Awaited<ReturnType<GraphCall>>
      return { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found' } } } as Awaited<ReturnType<GraphCall>>
    })
    const result = await new Restorer(bindRestoreConnection(calls, 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result.success).toBe(false)
    expect(calls.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })

  it('records the source snapshot ID on the creation write', async () => {
    seedJournal()
    const calls = graph(false)
    await new Restorer(bindRestoreConnection(calls, 'tenant'), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    const post = calls.mock.calls.find(([method]) => method === 'POST')
    expect(post?.[3]).toMatchObject({ sourceId: 'gone' })
  })

  it('still creates another copy in copy mode', async () => {
    seedJournal()
    const result = await new Restorer(graph(true), { mode: 'copy', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created', policyId: 'duplicate' })
  })
})

describe('replace restore of a deleted object', () => {
  const snapshot = { id: 'gone', displayName: 'Deleted', omaSettings: [] }
  const graph = () => vi.fn<GraphCall>(async (method) => (method === 'GET'
    ? { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found' } } }
    : { status: 201, body: { id: 'new-object' } }) as Awaited<ReturnType<GraphCall>>)

  it('recreates it by default, reporting the new ID', async () => {
    const result = await new Restorer(graph(), { mode: 'replace', assignments: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: true, action: 'created', policyId: 'new-object' })
  })

  it('leaves it deleted and reports it as missing when recreateMissing is false', async () => {
    const calls = graph()
    const result = await new Restorer(calls, { mode: 'replace', assignments: false, recreateMissing: false }).restore('backup/DeviceConfigurations/Deleted.json', snapshot)
    expect(result).toMatchObject({ success: false, missing: true, action: 'skipped', policyId: 'gone' })
    expect(calls.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  })
})
