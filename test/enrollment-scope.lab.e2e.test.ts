import { PublicClientApplication } from "@azure/msal-node"
import { unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { deviceCodeSignIn } from "../src/main/auth/device-code-sign-in"
import { GuardedRunJournal } from "../src/main/restore/guarded-run"
import { restoreSignIn } from "../src/main/restore/restore-actor"
import { safetyReader } from "../src/main/restore/safety-reader"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { IdentityRestoreService } from "../src/main/restore/service"
import { expandedEntraScope } from "../src/shared/intune/entra-scope"
import { readObject } from "../src/shared/intune/read"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { isGuid } from "../src/shared/security"
import { memoryStore } from "./helpers"
import { LAB_8B_TENANT as tenant } from "./helpers/entra-configuration-lab"

const approved = expandedEntraScope && process.env.TENUVAULT_LAB_WRITE_ENROLLMENT === "owner-approved-round-trip"
it.skipIf(!approved)("changes one lab enrollment scope and restores the original", async () => {
  const { TENUVAULT_E2E_CLIENT_ID: clientId, TENUVAULT_LAB_POLICY: id, TENUVAULT_LAB_GROUP: group, TENUVAULT_LAB_GROUP_2: second, TENUVAULT_LAB_FOLDER: folder } = process.env
  if (!isGuid(id) || !isGuid(group) || !isGuid(second) || group.toLowerCase() === second.toLowerCase() || !isGuid(clientId) || (folder !== "MdmEnrollmentPolicies" && folder !== "MamEnrollmentPolicies")) throw new Error("Specify a lab public client, policy, two test groups and enrollment folder.")
  const app = new PublicClientApplication({ auth: { clientId } })
  const result = await deviceCodeSignIn(tenant, request => app.acquireTokenByDeviceCode({ ...request, scopes: ["Policy.ReadWrite.MobilityManagement", "Directory.Read.All"] }),
    code => writeFileSync(process.platform === "win32" ? "CONOUT$" : "/dev/tty", `Open ${code.verificationUri} and enter ${code.userCode}\n`), AbortSignal.timeout(240_000))
  const connection = restoreSignIn(tenant, { clientId, homeAccountId: result.account!.homeAccountId }, { accessToken: result.accessToken, cachedAccount: result.account!, tenantId: result.tenantId, grantedScopes: result.scopes })
  const reader = safetyReader(connection.token, fetch, "beta")
  const read = async () => {
    const policy = await readObject(typeForFolder(folder)!, id, { ...reader, detailVersion: "beta" })
    return { id, appliesTo: policy.appliesTo!, includedGroups: policy.includedGroups! }
  }
  const original = await read()
  if (original.appliesTo !== "none") throw new Error("Choose a lab policy with automatic enrollment off.")
  const groups = [group.toLowerCase(), second.toLowerCase()].sort()
  for (const groupId of groups) {
    if ((await reader.list(`groups/${groupId}/members?$select=id`)).length) throw new Error("Use two empty lab groups.")
  }
  const apply = async (snapshot: Item) => {
    const store = memoryStore()
    const service = new IdentityRestoreService(new GuardedRunJournal(store), new RecoveryAccounts(store), async () => connection)
    const request = { path: `lab/${folder}/Policy.json`, snapshot, origin: "restore" as const }
    const run = await service.prepare(tenant, request, "update", id, true)
    const review = await service.review(tenant, run.id)
    await service.confirm(tenant, run.id, review.fingerprint)
    const outcome = await service.restore(tenant, { ...request, runId: run.id })
    if (!outcome.success) throw new Error(outcome.error ?? "Enrollment change incomplete.")
    await expect.poll(read, { timeout: 30_000, interval: 1000 }).toEqual(snapshot)
  }
  const file = join(homedir(), `.tenuvault-${folder}-original.json`)
  writeFileSync(file, JSON.stringify({ tenant, original }), { flag: "wx", mode: 0o600, flush: true })
  try {
    const one = { id, appliesTo: "selected", includedGroups: [groups[0]!] }
    await apply(one)
    await apply(original)
    await apply({ ...one, includedGroups: groups })
    await apply(one)
    await apply({ id, appliesTo: "all", includedGroups: [] })
  } finally {
    await apply(original)
    unlinkSync(file)
  }
}, 600_000)
