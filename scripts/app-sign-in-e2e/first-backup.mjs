import { assert } from "../nightly-verification/app.mjs"
import { enabledButton } from "../nightly-verification/connect.mjs"

/** Drive the signed-in administrator's setup before testing the Backup Reader. */
export async function firstBackup(app) {
  // A complete permission check advances automatically, even between the poll and click.
  const onward = `[...document.querySelectorAll('section[aria-labelledby="setup-step-4"] button:enabled')].find(button => button.textContent.trim().startsWith("Continue"))`
  assert(await app.waitFor(`Boolean(document.getElementById("setup-step-2") || ${onward})`, 120_000), "The access check did not reach Continue or Storage.")
  await app.evaluate(`${onward}?.click()`)

  const local = `[...document.querySelectorAll("button[aria-pressed]:enabled")].find(button => button.textContent.trim().startsWith("This device, encrypted"))`
  assert(await app.waitFor(`Boolean(${local})`, 60_000), "Storage did not offer encrypted backups on this device.")
  await app.evaluate(`${local}.click()`)
  assert(await app.waitFor(`${local}?.getAttribute("aria-pressed") === "true" && Boolean(${enabledButton("Start first backup")})`, 60_000), "Local storage did not become ready for the first backup.")
  await app.click("Start first backup")

  // Keep tenant details and raw service errors out of the log. A completed backup with
  // warnings offers the dashboard too, even if a separate item can be retried.
  const outcome = `(() => {
    if (document.getElementById("setup-step-1")) return "signin"
    if (document.getElementById("setup-step-2") && ${enabledButton("Start first backup")} && document.querySelector('[role="alert"]')) return "storage"
    if (!document.getElementById("setup-step-3")) return null
    if (${enabledButton("Go to dashboard")}) return "done"
    if (${enabledButton("Try again")}) return "failed"
    if (${enabledButton("Run first backup")} && document.querySelector('[role="alert"]')) return "start"
    return null
  })()`
  assert(await app.waitFor(outcome, 600_000), "The first backup did not reach a result.")
  const result = await app.evaluate(outcome)
  if (result === "signin") throw new Error("Setup returned to sign-in before the first backup. Check tenant licensing and sign-in.")
  if (result === "storage") throw new Error("Setup reported an error while saving the tenant on the Storage step.")
  if (result === "start") throw new Error("The tenant connected, but the first backup could not start.")
  assert(result === "done", "The first backup ended without success. Setup did not offer the dashboard.")
}
