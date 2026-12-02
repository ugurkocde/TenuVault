import { expect, it, vi } from "vitest"
import { ConnectionCapabilities, restorePackForPath } from "../src/main/auth/connection-capabilities"
import { createRestoreAccessRefresh } from "../src/main/auth/restore-access-refresh"
import { executionMetadata } from "../src/main/api/execution-metadata"
import { INTUNE_TYPES, restoreCapability } from "../src/shared/intune/registry"
import { moduleForFolder, PACK_REQUIRED } from "../src/shared/services/modules"
import { servicePack } from "../src/shared/services/permission-packs"
import { TENUVAULT_CLIENT_ID, type TenantConnection } from "../src/shared/tenant-connection"

const SOURCE = "00000000-0000-4000-8000-000000000001"
const TARGET = "00000000-0000-4000-8000-000000000002"
const pack = servicePack("intune", "restore")
const backup = servicePack("intune", "backup")
const record = (): TenantConnection => ({
  version: 1, method: "tenuvaultApp", origin: "wizard", clientId: TENUVAULT_CLIENT_ID,
  createdAt: "", updatedAt: "", graphScopes: backup.scopes,
})

it.each(["restore", "promotion", "copy"])("discovers out-of-band consent before %s and admits the destination token", async mode => {
  const connections = new Map([[SOURCE, record()], [TARGET, record()]])
  let consented = false
  const verify = vi.fn(async (tenant: string) => {
    if (!consented) throw new Error("Permission approval required")
    connections.get(tenant)!.graphScopes = pack.scopes
  })
  const caps = new ConnectionCapabilities(tenant => connections.get(tenant) ?? null, () => [pack], async () => true, () => true, verify)
  const copy = mode === "copy"
  const path = mode === "promotion" ? "promotion" : "restore-backup"
  const request = () => new Request(`http://test/api/${path}`, {
    method: "POST",
    body: JSON.stringify(copy ? { tenantId: SOURCE, targetTenants: [{ tenantId: TARGET }] } : { tenantId: TARGET, action: "apply" }),
  })
  const refused = await caps.guard(request())
  expect(refused?.status).toBe(403)
  expect(await refused?.json()).toMatchObject({ error: PACK_REQUIRED })
  consented = true
  expect(await caps.guard(request())).toBeNull()
  expect(verify.mock.calls).toEqual([[TARGET], [TARGET]])
  expect(connections.get(SOURCE)?.graphScopes).toEqual(backup.scopes)

  const dispatch = async (tenant: string) => {
    const claims = { tid: tenant, azp: TENUVAULT_CLIENT_ID, scp: connections.get(tenant)!.graphScopes!.join(" ") }
    const token = `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`
    const url = new URL("https://graph.microsoft.com/beta/deviceManagement/configurationPolicies")
    const authorization = await caps.authorizeRequest(url, url, { method: "POST", headers: { Authorization: `Bearer ${token}` } }, copy ? SOURCE : TARGET)
    authorization?.beforeDispatch?.()
  }
  await executionMetadata.run(copy ? {
    copyTenants: { source: SOURCE, destinations: [TARGET] }, connections: caps.bindConnections([SOURCE, TARGET]),
  } : {}, async () => {
    await expect(dispatch(TARGET)).resolves.toBeUndefined()
    if (copy) await expect(dispatch(SOURCE)).rejects.toThrow("sign-in method changed")
  })
})

it("throttles failed checks per tenant and pack and shares simultaneous attempts", async () => {
  let now = 0
  const conditional = servicePack("conditionalAccess", "restore")
  const verify = vi.fn(async (_tenant: string, _pack: typeof pack): Promise<boolean> => { throw new Error("Permission approval required") })
  const refresh = createRestoreAccessRefresh(() => [pack, conditional], verify, () => now)
  await Promise.all([refresh(TARGET), refresh(TARGET)])
  expect(verify.mock.calls).toEqual([[TARGET, pack], [TARGET, conditional]])
  now += 59_999
  await refresh(TARGET)
  await refresh(SOURCE)
  expect(verify.mock.calls.slice(2)).toEqual([[SOURCE, pack], [SOURCE, conditional]])
  now++
  await refresh(TARGET)
  expect(verify.mock.calls.slice(4)).toEqual([[TARGET, pack], [TARGET, conditional]])
})

const restorable = INTUNE_TYPES.filter(type => {
  const entry = moduleForFolder(type.folder)
  return entry && ["intune", "conditionalAccess"].includes(entry.module.id) &&
    !["none", "metadata"].includes(restoreCapability(type)) &&
    !entry.part.restoreNotRequested && entry.part.restore.delegated !== "unsupported"
})
it.each(restorable)("admits the delegated restore requirements for $folder", type => {
  const { module, part, area } = moduleForFolder(type.folder)!
  const restore = servicePack(module.id, "restore", area.optIn ? [area.id] : [])
  expect(restorePackForPath(`/beta/${type.path}`)).toBe(restore.id)
  if (part.restore.delegated === "unsupported") throw new Error("Expected delegated restore requirements")
  for (const alternatives of part.restore.delegated) {
    expect(alternatives.some(scope => restore.scopes.includes(scope)), alternatives.join(" or ")).toBe(true)
  }
})
