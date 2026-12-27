import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { listAll } from "../src/main/features/change-sets/graph"
import { isGuid } from "../src/shared/security"
import { typeForFolder } from "../src/shared/intune/registry"

const catalog = typeForFolder("ConfigurationPolicies")!.path
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export function labResources(prefix: string, graph: GraphCall, log: (line: string) => void, pause = wait) {
  if (!/^tv-check-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-$/.test(prefix)) throw new Error("Invalid lab run prefix")
  const policies = new Set<string>(), groups = new Set<string>()
  const owns = (name: unknown, collection = catalog) => typeof name === "string" &&
    (name.startsWith(prefix) || (collection === catalog && name.startsWith("[Baseline] " + prefix)))
  function ids(collection: string) {
    if (collection === catalog) return policies
    if (collection === "groups") return groups
    throw new Error("Unexpected lab collection")
  }
  function record(collection: string, id: string) {
    if (!isGuid(id)) throw new Error("Invalid lab ID")
    ids(collection).add(id)
    log(collection + "/" + id)
  }
  async function readOwned(collection: string, id: string) {
    if (!ids(collection).has(id) || !isGuid(id)) throw new Error("Outside lab run")
    const result = await graph("GET", collection + "/" + id)
    if (result.status === 404) return null
    if (result.status !== 200) throw new Error("Ownership read failed " + result.status)
    const inner = result.body.value
    const row = collection === catalog && inner && typeof inner === "object" && !Array.isArray(inner) ? inner : result.body
    if (row.id !== id || !owns(collection === catalog ? row.name : row.displayName, collection)) throw new Error("Ownership check failed")
    return row
  }
  async function emptyGroup(id: string) {
    if (!await readOwned("groups", id)) throw new Error("Group missing")
    const members = await graph("GET", "groups/" + id + "/members?$top=1&$select=id")
    if (members.status !== 200 || !Array.isArray(members.body.value) || members.body.value.length || members.body["@odata.nextLink"]) throw new Error("Group is not verifiably empty")
  }
  async function waitForGroup(id: string) {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await readOwned("groups", id)) {
        const members = await graph("GET", "groups/" + id + "/members?$top=1&$select=id")
        if (members.status !== 404) return emptyGroup(id)
      }
      await pause(2000)
    }
    throw new Error("Group did not become readable")
  }
  async function list() {
    const found: [string, string][] = []
    for (const collection of [catalog, "groups"]) {
      const field = collection === catalog ? "name" : "displayName"
      // Match locally so a server filter cannot hide an owned object. listAll
      // follows the continuation even when the current page is empty.
      for (const row of await listAll(graph, collection + "?$select=id," + field)) {
        if (!owns(row[field], collection)) continue
        if (!isGuid(row.id)) throw new Error("Unreadable lab ID")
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
    if (result.status >= 300 && result.status !== 404) throw new Error("Cleanup refused " + result.status)
    let missing = 0
    for (let i = 0; i < 12; i++) {
      await pause(1500)
      missing = await readOwned(collection, id) ? 0 : missing + 1
      if (missing === 3) {
        ids(collection).delete(id)
        return
      }
    }
    throw new Error("Deletion was not confirmed")
  }
  async function cleanup() {
    let discoveryFailed = false
    try {
      for (const [collection, id] of await list()) if (!ids(collection).has(id)) record(collection, id)
    } catch { discoveryFailed = true }
    const left = new Set<string>()
    for (const collection of [catalog, "groups"]) {
      for (const id of ids(collection)) {
        try { await remove(collection, id) } catch { left.add(collection + "/" + id) }
      }
    }
    try {
      for (const [collection, id] of await list()) left.add(collection + "/" + id)
    } finally {
      for (const path of left) log("Cleanup unconfirmed " + path)
    }
    if (left.size || discoveryFailed) throw new Error("Lab cleanup incomplete or discovery failed")
    log("Cleanup verified " + prefix)
  }
  return { policies, groups, owns, record, readOwned, waitForGroup, emptyGroup, list, remove, cleanup }
}
