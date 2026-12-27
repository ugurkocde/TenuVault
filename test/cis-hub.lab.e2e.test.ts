import { Console } from "node:console"
import { randomUUID } from "node:crypto"
import { appendFileSync, writeFileSync } from "node:fs"
import { afterAll, describe, it } from "vitest"
import { check, cisScenario } from "./cis-hub-scenario"

const cleanupOnly = process.env.TENUVAULT_CIS_LAB === "cleanup"
const enabled = !process.env.CI && !process.env.GITHUB_ACTIONS && (cleanupOnly || process.env.TENUVAULT_CIS_LAB === "isolated-write")
const lab = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
function labToken() {
  const tenant = process.env.TENUVAULT_E2E_TENANT_ID?.toLowerCase()
  const token = process.env.LAB_GRAPH_TOKEN
  check(enabled && tenant === lab && token, "Missing lab-only opt-in, lab tenant or token")
  let claims: { tid?: string; exp?: number; aud?: string }
  try { claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) }
  catch { throw new Error("Cannot verify the lab token tenant") }
  check(claims.tid?.toLowerCase() === tenant && Number(claims.exp) >= Date.now() / 1000 + 1800 &&
    ["00000003-0000-0000-c000-000000000000", "https://graph.microsoft.com", "https://graph.microsoft.com/"].includes(claims.aud ?? ""), "Wrong lab token or less than 30 minutes remaining")
  return token
}

// The default project excludes *.e2e.test.ts. Even the e2e project requires
// the independent write switch. The app's record store and backup inventory
// are restricted to this run. No tokens or policy contents are printed.
describe.skipIf(!enabled)("CIS hub isolated lab", () => {
  let cleanup: (() => Promise<void>) | undefined
  afterAll(async () => {
    await cleanup?.()
  }, 600_000)

  it(cleanupOnly ? "removes a single lab run" : "reviews, applies, verifies and undoes disposable policies", async () => {
    const token = labToken()
    const prefix = cleanupOnly ? process.env.TENUVAULT_CIS_LAB_PREFIX ?? "" : "tv-check-" + randomUUID() + "-"
    const logPath = process.env.TENUVAULT_CIS_LAB_LOG
    check(logPath, "Provide a new private TENUVAULT_CIS_LAB_LOG file path")
    const output = new Console(process.stdout, process.stderr)
    const log = (line: string) => {
      output.log(line)
      appendFileSync(logPath, line + "\n", { flush: true })
    }
    const deadline = AbortSignal.timeout(16 * 60_000)
    const transport = (signal: AbortSignal): typeof fetch => (input, init) => {
      signal.throwIfAborted()
      const url = new URL(input instanceof Request ? input.url : input)
      check(url.origin === "https://graph.microsoft.com" && url.pathname.startsWith("/beta/"), "Outside lab Graph beta")
      return fetch(input, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]) })
    }
    const scenario = cisScenario({ steps: cleanupOnly ? undefined : process.env.TENUVAULT_CIS_LAB_STEPS, tenant: lab, token, prefix, transport: transport(deadline), deadline, log, report: rows => output.table(rows) })
    writeFileSync(logPath, "", { flag: "wx", mode: 0o600 })
    log(prefix)
    cleanup = () => scenario.cleanup(transport(AbortSignal.timeout(570_000)))
    if (!cleanupOnly) await scenario.run()
  }, 1_080_000)
})
