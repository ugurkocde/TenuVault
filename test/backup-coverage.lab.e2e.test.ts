import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { BackupEngine } from "../src/main/backup/engine"
import { handleLocalBlobRequest, localAccountFromUrl } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { readerExcludedFolders } from "../src/shared/services/manifest"
import type { ServiceSelection } from "../src/shared/services/modules"

// Opt-in app sign-in. Both runs use the same verified roles. All writes stay local.
const token = process.env.LAB_GRAPH_TOKEN
it.skipIf(!token || process.env.TENUVAULT_COVERAGE_LAB !== "1")("preserves selected coverage and app assignments on manual and scheduled runs", async () => {
  const tenantId = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
  const claims = JSON.parse(Buffer.from(token!.split(".")[1]!, "base64url").toString("utf8"))
  expect(claims.tid).toBe(tenantId)
  const clientId = claims.appid ?? claims.azp
  const selection: ServiceSelection = { services: ["intune", "conditionalAccess"] }
  const folders = ["Apps", "ConditionalAccessPolicies"]
  const scope = { excluded: INTUNE_TYPES.map(type => type.folder).filter(folder => !folders.includes(folder)) }
  const excludedTypes = readerExcludedFolders(claims.roles, selection)
  expect(folders.filter(folder => excludedTypes.includes(folder))).toEqual([])
  const storageAccountName = localStorageAccountName(tenantId)
  const root = await mkdtemp(join(tmpdir(), "e2e-tenuvault-coverage-"))
  try {
    const store = new LocalBlobStore(root, [randomBytes(32)])
    const engine = new BackupEngine({
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        if (localAccountFromUrl(url) === storageAccountName) return handleLocalBlobRequest(store, request)
        if (url.origin !== "https://graph.microsoft.com" || request.method !== "GET") throw new Error("Unexpected request")
        return fetch(request, { redirect: "error" })
      },
      getToken: async () => { throw Error("Unexpected delegated sign-in") },
      services: () => selection, readsAsApp: () => true,
      unattendedTokens: () => ({ mode: "app-only", graph: async () => token!, storage: async () => { throw Error("Unexpected storage token request") }, excludedTypes: async () => excludedTypes }),
      retentionDays: () => 0,
    })
    for (const trigger of ["manual", "scheduled"] as const) {
      const job = await engine.waitForJob(engine.start({ tenantId, clientId, storageAccountName, trigger, scope }))
      expect(job.coverage).toBe("complete")
      const read = async (path: string) => JSON.parse((await store.get(storageAccountName, BACKUP_CONTAINER, job.backupFolder + "/" + path)).data.toString())
      const manifest = await read("metadata.json")
      expect(manifest.Trigger).toBe(trigger)
      expect(manifest.AuthMode).toBe("app-only")
      expect(manifest.Scope.Included.toSorted()).toEqual(folders)
      expect(manifest.SkippedTypes).toEqual([])
      const apps = Object.keys(manifest.Items).filter(path => path.startsWith("Apps/"))
      expect(apps.length).toBeGreaterThan(0)
      for (const key of apps) {
        const app = await read("Apps/" + manifest.Items[key].file)
        expect(Array.isArray(app.assignments)).toBe(true)
        expect(typeof app.displayName).toBe("string")
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
}, 300_000)
