// Bundle with the same storage implementation used by the installed worker.
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { BackupKeys } from "../src/main/backup/keys.ts"
import { LocalBlobStore } from "../src/main/storage/local-blob-store.ts"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants.ts"

const [, , root, tenant] = process.argv
const state = new Map()
const keys = new BackupKeys({ get: key => state.get(key) ?? null, set: (key, value) => state.set(key, value) })
keys.importRecoveryKey(readFileSync(0, "utf8"))
const store = new LocalBlobStore(root, keys.existingKeyring())
const account = localStorageAccountName(tenant)
const folder = "backup-2026-12-16-010000"
const put = (path, body) => store.put(account, BACKUP_CONTAINER, folder + "/" + path, Buffer.from(body), "application/json")
const body = JSON.stringify({ displayName: "Contoso Wi-Fi", password: randomUUID(), encodedSettingXml: "x".repeat(120000), installCommandLine: randomUUID(),
  settings: [{ appConfigKeyValue: randomUUID() }] })
const sha256 = createHash("sha256").update(body).digest("hex")
await store.createContainer(account, BACKUP_CONTAINER)
await put("DeviceConfigurations/one.json", body)
await put("ConditionalAccessPolicies/other.json", body)
await put("metadata.json", JSON.stringify({ TenantId: tenant, BackupFolder: folder, Items: {
  "DeviceConfigurations/one": { file: "one.json", displayName: "Contoso Wi-Fi password=contoso-test-only", sha256 },
  "ConditionalAccessPolicies/other": { file: "other.json", sha256 },
} }))
// Only the digest returns to the test. The generated value and key never go to logs.
process.stdout.write(sha256)
