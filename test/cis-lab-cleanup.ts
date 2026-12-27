import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { listAll, notFound } from "../src/main/features/change-sets/graph"
import { isGuid } from "../src/shared/security"
import { typeForFolder } from "../src/shared/intune/registry"

const catalog = typeForFolder("ConfigurationPolicies")!.path
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// Only literal lab checks and numeric HTTP statuses may bypass diagnostic redaction.
export class LabCheckError extends Error {}

export function labResources(prefix: string, graph: GraphCall, log: (line: string) => void, pause = wait, reason = (error: unknown) => error instanceof LabCheckError ? error.message : "Unexpected cleanup failure") {
  if (!/^tv-check-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-$/.test(prefix)) throw new LabCheckError("Invalid lab run prefix")
  const policies = new Set<string>(), groups = new Set<string>()
  const owns = (name: unknown, collection = catalog) => typeof name === "string" &&
    (name.startsWith(prefix) || (collection === catalog && name.startsWith("[Baseline] " + prefix)))
  function ids(collection: string) {
    if (collection === catalog) return policies
    if (collection === "groups") return groups
    throw new LabCheckError("Unexpected lab collection")
  }
  function record(collection: string, id: string) {
    if (!isGuid(id)) throw new LabCheckError("Invalid lab ID")
    ids(collection).add(id)
    log(collection + "/" + id)
  }
  async function readOwned(collection: string, id: string) {
    if (!ids(collection).has(id) || !isGuid(id)) throw new LabCheckError("Outside lab run")
    const result = await graph("GET", collection + "/" + id)
    if (notFound(result)) return null
    if (result.status !== 200) throw new LabCheckError("Ownership read failed " + result.status)
    const inner = result.body.value
    const row = collection === catalog && inner && typeof inner === "object" && !Array.isArray(inner) ? inner : result.body
    if (row.id !== id || !owns(collection === catalog ? row.name : row.displayName, collection)) throw new LabCheckError("Ownership check failed")
    return row
  }
  // Every attempt verifies ownership before reading membership. Only a
  // missing replica can be retried. Denials and ambiguous reads stop here.
  async function groupReady(id: string) {
    if (!await readOwned("groups", id)) return false
    const members = await graph("GET", "groups/" + id + "/members?$top=1&$select=id")
    if (notFound(members)) return false
    if (members.status !== 200) throw new LabCheckError("Group membership read failed " + members.status)
    if (!Array.isArray(members.body.value) || members.body.value.length || members.body["@odata.nextLink"]) throw new LabCheckError("Group is not verifiably empty")
    return true
  }
  async function emptyGroup(id: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await pause(1500)
      if (await groupReady(id)) return
    }
    throw new LabCheckError("Group or membership missing before write")
  }
  async function waitForGroup(id: string) {
    const until = performance.now() + 180_000
    let stable = 0
    for (let attempt = 0; attempt < 90; attempt++) {
      if (attempt) await pause(2000)
      if (performance.now() >= until) break
      stable = await groupReady(id) ? stable + 1 : 0
      if (stable === 3) return
    }
    throw new LabCheckError("Group and membership did not become consistently readable")
  }
  async function list(collections = [catalog, "groups"]) {
    const found: [string, string][] = []
    for (const collection of collections) {
      const field = collection === catalog ? "name" : "displayName"
      // Match locally so a server filter cannot hide an owned object. listAll
      // follows the continuation even when the current page is empty.
      for (const row of await listAll(graph, collection + "?$select=id," + field)) {
        if (!owns(row[field], collection)) continue
        if (!isGuid(row.id)) throw new LabCheckError("Unreadable lab ID")
        found.push([collection, row.id])
      }
    }
    return found
  }
  async function remove(collection: string, id: string) {
    // A just-created object can briefly return 404. Its ID was recorded from
    // the create response or an exact-prefix listing. Never skip DELETE on 404.
    if (await readOwned(collection, id) && collection === "groups") await emptyGroup(id)
    const result = await graph("DELETE", collection + "/" + id, undefined, { noRetry: true })
    if (result.status >= 300 && !notFound(result)) throw new LabCheckError("Cleanup refused " + result.status)
    let missing = 0
    const attempts = collection === "groups" ? 60 : 12
    for (let i = 0; i < attempts; i++) {
      await pause(1500)
      missing = await readOwned(collection, id) ? 0 : missing + 1
      if (missing === 3) {
        ids(collection).delete(id)
        return
      }
    }
    throw new LabCheckError("Deletion was not confirmed")
  }
  async function cleanup() {
    let discoveryFailed = false
    try {
      for (const [collection, id] of await list()) if (!ids(collection).has(id)) record(collection, id)
    } catch (error) {
      discoveryFailed = true
      log("Discovery failed: " + reason(error))
    }
    const left = new Set<string>()
    for (const collection of [catalog, "groups"]) {
      for (const id of ids(collection)) {
        try { await remove(collection, id) } catch (error) {
          left.add(collection + ": " + reason(error))
        }
      }
    }
    try {
      // Directory listings can lag the individual reads after DELETE. Only
      // repeat discovery here, never delete an object newly seen at this point.
      const remaining = await list()
      if (remaining.some(([collection]) => collection === catalog)) left.add("Policy still listed")
      let listed = remaining.some(([collection]) => collection === "groups")
      for (let attempt = 0; listed && attempt < 6; attempt++) {
        await pause(3000)
        listed = (await list(["groups"])).length > 0
      }
      if (listed) left.add("Group still listed")
    } catch (error) {
      left.add("Confirmation failed: " + reason(error))
    } finally {
      for (const failure of left) log("Cleanup unconfirmed " + failure)
    }
    if (left.size || discoveryFailed) throw new LabCheckError("Lab cleanup incomplete or discovery failed")
    log("Cleanup verified " + prefix)
  }
  return { policies, groups, owns, record, readOwned, waitForGroup, emptyGroup, list, remove, cleanup }
}
