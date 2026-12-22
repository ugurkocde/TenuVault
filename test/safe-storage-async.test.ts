import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"

// Electron 46 removes these. Code that still called them could no longer open saved sign-ins, the
// license or the backup key after that update.
const REMOVED = /\b(?:isEncryptionAvailable|encryptString|decryptString)\b/

it("uses only the safeStorage methods that Electron 46 keeps", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((name) => /\.(?:ts|tsx|cjs|mjs|js)$/.test(name))
  expect(files.length).toBeGreaterThan(100)
  expect(files.filter((name) => REMOVED.test(readFileSync(join("src", name), "utf8")))).toEqual([])
})
