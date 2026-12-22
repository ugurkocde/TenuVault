/**
 * App sign-in, end to end, with a published nightly against the test tenant:
 *
 *   node scripts/app-sign-in-e2e/run.mjs <config.json> <tag> <installer folder> [target ...]
 *
 * On each computer of the configuration, with a fresh profile: an administrator connects the
 * tenant, the Backup Reader proves itself with each credential the computer has, app sign-in is
 * turned on, and the app backs up the tenant with nobody signed in. Then a change without an
 * administrator must be refused before it reaches Intune, and with one it must restore the test
 * policy. The change and the result are checked in Intune, not in the app. After a restart no
 * administrator is left and the app still backs up. README.md has the setup.
 *
 * APP_SIGN_IN_E2E_KEEP=1 keeps the profile. APP_SIGN_IN_E2E_RECOVER=<profile> only releases the
 * license a kept profile still holds.
 */
import { mkdirSync, readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { assert, checker, launch, sleep } from "../nightly-verification/app.mjs"
import { enabledButton, startSignIn } from "../nightly-verification/connect.mjs"
import { completeLogin } from "../nightly-verification/login.mjs"
import { Lab } from "./lab.mjs"
import { Target } from "./target.mjs"

const recover = process.env.APP_SIGN_IN_E2E_RECOVER
const [configPath, tag, installers, ...only] = process.argv.slice(2)
if (!configPath || !tag || !installers) throw new Error("Usage: run.mjs <config.json> <tag> <installer folder> [target ...]")
const home = dirname(resolve(configPath))
const config = JSON.parse(readFileSync(configPath, "utf8"))
for (const name of ["runnerCertificate", "runnerKey", "passwordFile"]) config[name] = resolve(home, config[name])
const password = readFileSync(config.passwordFile, "utf8").trim()
const tenant = config.tenantId.toLowerCase()
const version = tag.replace(/^v/, "")
const shots = process.env.APP_SIGN_IN_E2E_SHOTS ?? join(home, "shots", version)
const hidden = [config.username, password, tenant, config.clientId, config.readerClientId]
const hide = (text) => hidden.reduce((out, secret) => out.replaceAll(secret, "[hidden]"), String(text))
const ADMINISTRATOR_NEEDED = "This needs an administrator."
const lab = new Lab(config)
const { check: run, failures } = checker()
mkdirSync(shots, { recursive: true })
process.env.NIGHTLY_VERIFY_VERSION = version

let browser = null
const chromium = async () => (browser ??= await createRequire(new URL("../nightly-verification/", import.meta.url))("playwright").chromium.launch())

/** Everything done with one computer. */
class Session {
  constructor(target, executable) {
    this.target = target
    this.executable = executable
    this.profile = target.path(`profile-${Date.now()}`)
    this.app = null
    /** Certificates the test created in the Windows store. */
    this.certificates = []
  }

  check = async (name, step) => {
    const passed = await run(`${this.target.config.name}: ${name}`, async () => {
      try { return await step() } catch (error) { throw new Error(hide(error?.message ?? error)) }
    })
    if (!passed) await this.app?.screenshot(`fail-${this.target.config.name}-${name.replace(/\W+/g, "-")}`, hidden).catch(() => {})
    return passed
  }

  /** A step the following ones need. */
  need = async (name, step) => {
    if (!(await this.check(name, step))) throw new Stop()
  }

  async open() {
    this.app = await launch(this.executable, this.profile, shots, { start: this.target.start, updatesManaged: false })
    assert(await this.app.waitFor("Boolean(window.tenuvault?.auth)", 60_000), "The app has no window.")
    // The page answers /api requests only once its own script ran, which is just before it draws anything.
    // An earlier request goes to the browser's fetch and fails at once with "Failed to fetch".
    assert(await this.app.waitFor(`Boolean(document.getElementById("root")?.childElementCount)`, 60_000), "The app did not start its page.")
    // The nightly under test stays the one that runs: launch() refuses another version.
    await this.bridge("preferences.set", { autoUpdate: false })
  }

  async bridge(path, ...args) {
    const result = await this.app.evaluate(`window.tenuvault.${path}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`)
    // A refusal because of the plan crosses the bridge as data.
    if (result?.planError) throw new Error(result.planError.message)
    return result
  }

  /** A request as the app's pages send it. It may take longer than one DevTools call, so its answer is polled. */
  async api(path, body, timeout = 300_000) {
    const slot = `e2e${Math.random().toString(36).slice(2)}`
    await this.app.evaluate(`(() => {
      fetch(${JSON.stringify(path)}, { method: "POST", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} })
        .then(async (response) => ({ status: response.status, data: await response.json().catch(() => null) }), (error) => ({ status: 0, data: { error: String(error) } }))
        .then((answer) => { window[${JSON.stringify(slot)}] = answer })
    })()`)
    assert(await this.app.waitFor(`Boolean(window[${JSON.stringify(slot)}])`, timeout), `${path} did not answer.`)
    return this.app.evaluate(`window[${JSON.stringify(slot)}]`)
  }

  /** The request fields of the connected tenant, as the app's own pages send them. */
  credentials() {
    return { tenantId: tenant, appId: config.clientId, clientSecret: "tenuvault-desktop-delegated-auth", storageAccountName: `tvlocal-${tenant}`, subscriptionId: "local", resourceGroupName: "local" }
  }

  /** Completes Microsoft's login page for the sign-in the app waits for. */
  async login() {
    let link = "", copied = false
    for (let attempt = 0; attempt < 60 && !link; attempt++) {
      // The app copies the link on its own computer; what was on that clipboard is put back.
      if (await this.bridge("auth.copySignInLink", "signin")) { copied = true; link = await this.clipboard() }
      if (!link.startsWith("https://login.microsoftonline.com/")) { link = ""; await sleep(500) }
    }
    assert(link, copied ? `The copied sign-in link could not be read: ${this.clipboardProblem ?? "the clipboard holds something else"}` : "The app offered no Microsoft sign-in link to copy.")
    const port = Number(new URL(new URL(link).searchParams.get("redirect_uri")).port)
    this.target.forward(port)
    const context = await (await chromium()).newContext({ locale: "en-US" })
    try {
      const page = await context.newPage()
      await page.goto(link, { timeout: 60_000 })
      await completeLogin(page, config.username, password)
    } finally {
      await sleep(1000)
      await context.close()
      this.target.unforward(port)
    }
  }

  async clipboard() {
    if (!this.target.windows) return this.target.ssh("pbpaste")
    // The system browser opens in front, and a page without focus may not read the clipboard.
    await this.app.send("Emulation.setFocusEmulationEnabled", { enabled: true })
    await this.app.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite"] })
    return this.app.evaluate("navigator.clipboard.readText()").catch((error) => { this.clipboardProblem = error.message; return "" })
  }

  async administrator() {
    return (await this.bridge("auth.appSignIn", tenant)).administrator
  }

  /** Whether a person is signed in. The app's own identity is listed too, marked as such. */
  async signedIn() {
    return (await this.bridge("auth.accounts")).some((account) => account.tenantId.toLowerCase() === tenant && !account.app)
  }

  async connect() {
    await startSignIn(this.app, tenant, config.clientId)
    await this.login()
    const step = (label) => enabledButton(label)
    const onward = `([...document.querySelectorAll('section[aria-labelledby="setup-step-4"] button:enabled')].find((button) => /^Continue/.test(button.textContent.trim())))`
    assert(await this.app.waitFor(`Boolean(${onward})`, 120_000), "The access check did not finish.")
    await this.app.evaluate(`${onward}.click()`)
    const local = `[...document.querySelectorAll("button, label, [role=radio]")].find((item) => /^(On this computer|This computer)/.test(item.textContent.trim()))`
    assert(await this.app.waitFor(`Boolean(${local} || ${step("Start first backup")})`, 60_000), "The storage step did not open.")
    await this.app.evaluate(`${local}?.click()`)
    assert(await this.app.waitFor(`Boolean(${step("Start first backup")})`, 60_000), "The storage on this computer could not be chosen.")
    await this.app.click("Start first backup")
    assert(await this.app.waitFor(`Boolean(${step("Go to dashboard")} || ${step("Try again")})`, 600_000), "The first backup did not end.")
    const license = (await this.bridge("license.status")).tenants.find((entry) => entry.tenantId === tenant)
    assert(license?.plan === "pro" || license?.plan === "msp", `App sign-in needs Pro, and the test tenant has ${license?.plan ?? "no plan"}: ${license?.message ?? "no message"}`)
    return `plan ${license.plan}`
  }

  /** Sets the Backup Reader up with one kind of credential, as its card and the setup script do. */
  async setUpReader(kind) {
    let choice = { kind: "generated" }
    if (kind === "managedIdentity") choice = { kind }
    if (kind === "tpm") {
      const thumbprint = this.target.script(`(New-SelfSignedCertificate -Subject "CN=TenuVault app sign-in test" -CertStoreLocation Cert:\\CurrentUser\\My -Provider "Microsoft Platform Crypto Provider" -KeyAlgorithm RSA -KeyLength 2048 -KeyExportPolicy NonExportable -NotAfter (Get-Date).AddDays(2)).Thumbprint`).split("\n").at(-1).trim()
      this.certificates.push(thumbprint)
      const listed = (await this.bridge("backupReader.windowsCertificates")).find((certificate) => certificate.thumbprint === thumbprint)
      assert(listed, "The app does not list the certificate of the TPM.")
      assert(listed.hardware === true, `The app does not see that the key is in the TPM (${listed.provider}).`)
      choice = { kind: "windowsStore", store: listed.store, thumbprintSha256: listed.thumbprintSha256 }
    }
    const { reader } = await this.bridge("backupReader.prepare", tenant, choice)
    let clientId = config.readerClientId
    if (kind === "managedIdentity") {
      assert(reader.principalId === this.target.config.managedIdentity, `The app found the identity ${reader.principalId}, not the one of this computer.`)
      clientId = reader.clientId
    } else await lab.setReaderCertificate(reader.certificatePem)
    // Microsoft takes a moment, rarely a few minutes, to accept a new certificate everywhere.
    let refusal = ""
    for (const end = Date.now() + 360_000; Date.now() < end; await sleep(8000)) {
      try {
        const state = await this.bridge("backupReader.verify", tenant, clientId)
        assert(state.reader.state === "verified" && !state.warning, `The Backup Reader is ${state.reader.state}. ${state.warning ?? ""}`)
        return `${state.reader.verifiedRoles.length} read permissions`
      } catch (error) { refusal = error.message }
    }
    throw new Error(`The Backup Reader could not be verified: ${refusal}`)
  }

  async openSignInSettings() {
    // Opened from another page, so it shows what changed since.
    await this.app.evaluate(`location.hash = "#/portal/dashboard"`)
    await this.app.waitFor(`!document.querySelector('section[aria-label="App sign-in"]')`, 10_000)
    await this.app.evaluate(`location.hash = "#/portal/settings?section=signin"`)
    assert(await this.app.waitFor(`Boolean(document.querySelector('section[aria-label="App sign-in"]'))`), "Settings does not show App sign-in.")
  }

  async turnOn() {
    await this.openSignInSettings()
    const card = `document.querySelector('section[aria-label="App sign-in"]')`
    assert(await this.app.waitFor(`Boolean([...${card}.querySelectorAll("button:enabled")].find((button) => button.textContent.trim() === "Use app sign-in"))`), "App sign-in cannot be turned on.")
    await this.app.evaluate(`[...${card}.querySelectorAll("button")].find((button) => button.textContent.trim() === "Use app sign-in").click()`)
    const confirm = `[...document.querySelectorAll('[role="dialog"] button:enabled, [role="alertdialog"] button:enabled')].find((button) => button.textContent.trim() === "Use app sign-in")`
    assert(await this.app.waitFor(`Boolean(${confirm})`), "The app did not ask before turning on app sign-in.")
    await this.app.evaluate(`${confirm}.click()`)
    assert(await this.app.waitFor(`${card}?.innerText.includes("This tenant is read with its Backup Reader.")`, 60_000), `App sign-in did not turn on: ${await this.app.evaluate(`${card}?.querySelector('[role="alert"]')?.innerText ?? "no message"`)}`)
    // The card shows the new state while the sign-out still runs.
    for (let attempt = 0; attempt < 20 && (await this.signedIn()); attempt++) await sleep(500)
    await this.nobodySignedIn()
  }

  async nobodySignedIn() {
    const state = await this.bridge("auth.appSignIn", tenant)
    assert(state.enabled && state.active, `App sign-in is not in use: ${JSON.stringify({ enabled: state.enabled, active: state.active, ready: state.ready })}`)
    assert(state.administrator === null && !(await this.signedIn()), "An administrator is still signed in.")
  }

  /** Backs up with nobody signed in, so only the app's identity can have read the tenant. */
  async backUp() {
    await this.nobodySignedIn()
    const started = await this.api("/api/backup/start", this.credentials())
    assert(started.data?.jobId, `The backup did not start: ${started.data?.error ?? started.status}`)
    let job = null
    for (const end = Date.now() + 900_000; Date.now() < end && !job?.isComplete; await sleep(2000)) job = (await this.api("/api/backup/status", { jobId: started.data.jobId })).data
    assert(job?.isComplete, "The backup did not end within 15 minutes.")
    assert(job.isSuccessful, `The backup ended as ${job.status}: ${job.exception ?? job.progressMessage}`)
    await this.nobodySignedIn()
    const contents = await this.api("/api/list-backup-contents", { ...this.credentials(), backupId: job.backupFolder })
    const policies = (contents.data?.content?.groups ?? []).flatMap((group) => group.policies)
    this.policy = policies.find((policy) => policy.path.includes("TenuVault E2E restore target"))?.path
    this.backup = job.backupFolder
    assert(this.policy, `The backup of ${policies.length} policies does not hold the test policy.`)
    return `${policies.length} policies`
  }

  restore() {
    return this.api("/api/restore-backup", { ...this.credentials(), backupId: this.backup, restoreType: "selective", selectedPolicies: [{ path: this.policy }], mode: "replace", assignments: false })
  }

  async refuseWithoutAdministrator(description) {
    await lab.setPolicyDescription(description)
    const answer = await this.restore()
    assert(answer.status === 401 && String(answer.data?.error).startsWith(ADMINISTRATOR_NEEDED), `The restore was answered with ${answer.status}: ${answer.data?.error ?? answer.data?.message}`)
    assert(await this.app.waitForText(ADMINISTRATOR_NEEDED, 15_000), "The app does not ask for an administrator.")
    assert((await lab.policyDescription()) === description, "The policy changed in Intune although nobody was signed in.")
  }

  /** Signs an administrator in. The app copies the sign-in link only for this way in, not for the prompt's button. */
  async signIn() {
    await this.app.evaluate(`void window.tenuvault.auth.signIn(${JSON.stringify(tenant)}, ${JSON.stringify(config.clientId)}).catch(() => undefined)`)
    await this.login()
    for (let attempt = 0; attempt < 60 && !(await this.signedIn()); attempt++) await sleep(1000)
    assert(await this.signedIn(), "The app did not take the sign-in.")
  }

  async signInForChange() {
    const button = `[...document.querySelectorAll("div")].filter((box) => box.innerText?.includes(${JSON.stringify(ADMINISTRATOR_NEEDED)}) && box.querySelector("button")).at(-1)?.querySelector("button:enabled")`
    assert((await this.app.evaluate(`${button}?.innerText.trim()`)) === "Sign in", "The app's prompt does not offer the sign-in.")
    await this.signIn()
    assert(await this.app.waitFor(`!document.body.innerText.includes(${JSON.stringify(ADMINISTRATOR_NEEDED)})`, 15_000), "The app still asks for an administrator after the sign-in.")
    const administrator = await this.administrator()
    assert(administrator?.username.toLowerCase() === config.username.toLowerCase(), "The administrator is not shown as signed in.")
    const minutes = (Date.parse(administrator.until) - Date.now()) / 60_000
    assert(minutes > 10 && minutes <= 16, `The sign-in would last ${Math.round(minutes)} minutes.`)
    await this.openSignInSettings()
    assert(await this.app.waitForText("is signed in for changes until", 20_000), "Settings does not show the administrator.")
  }

  async restoreAsAdministrator(baseline) {
    // The change disclaimer, which a person accepts once per tenant.
    await this.bridge("disclaimer.accept", [tenant])
    const answer = await this.restore()
    const result = answer.data?.details?.results?.[0]
    assert(answer.status === 200 && answer.data?.success === true, `The restore was answered with ${answer.status}: ${result?.error ?? answer.data?.error ?? answer.data?.message}`)
    assert(answer.data.details.restoredCount === 1, `The restore changed ${answer.data.details.restoredCount} policies: ${answer.data.message}`)
    for (let attempt = 0; attempt < 15 && (await lab.policyDescription()) !== baseline; attempt++) await sleep(2000)
    assert((await lab.policyDescription()) === baseline, "Intune does not have the restored policy.")
  }

  async restart() {
    assert(await this.signedIn(), "The administrator was signed out before the restart.")
    await this.app.close()
    await this.open()
    for (let attempt = 0; attempt < 40 && (await this.signedIn()); attempt++) await sleep(500)
    await this.nobodySignedIn()
  }

  /**
   * Frees the installation of the organization's license, which needs a signed-in administrator.
   * The license covers five, so one that stays behind blocks a real computer for 30 days.
   */
  async release() {
    const license = async () => (await this.bridge("license.status")).tenants.find((entry) => entry.tenantId === tenant)
    if (!this.app) return "nothing to release"
    if (!(await license())?.activated && !recover) return "nothing to release"
    // Turned off first, so a sign-in it is about to end is not taken for one that stays.
    if ((await this.bridge("auth.appSignIn", tenant)).enabled) await this.bridge("auth.setAppSignIn", tenant, false)
    await sleep(3000)
    if (!(await this.signedIn())) await this.signIn()
    // An installation the app forgot is activated again under its own ID, and can then be released.
    if (!(await license())?.activated) await this.bridge("license.retry", tenant)
    assert((await license())?.activated, "The installation could not be activated again to release it.")
    await this.bridge("license.releaseTenant", tenant)
    assert(!(await license())?.activated, "The installation is still licensed.")
    const refusal = this.app.log().split("\n").find((line) => line.includes("not released"))
    assert(!refusal, `The licensing service did not release the installation: ${refusal?.split("not released").at(-1)}`)
  }
}

const CREDENTIALS = { generated: "a certificate of TenuVault", tpm: "a certificate in the TPM", managedIdentity: "the managed identity" }

/** Ends a computer's checks after a step the others need failed. */
class Stop extends Error {}

async function testTarget(target) {
  const name = target.config.name
  let session = null
  try {
    await run(`${name}: the published app is signed and installs`, async () => {
      const file = readdirSync(installers).find((entry) => entry.endsWith(target.windows ? "-win-x64.exe" : "-mac-arm64.zip"))
      assert(file, "The installer was not downloaded.")
      session = new Session(target, target.install(join(installers, file), version, target.windows ? config.windowsPublisher : config.macTeamId))
    })
    if (!session) return
    if (recover) {
      session.profile = recover
      await session.open()
      return
    }
    target.removeBackups()
    await session.need("an administrator connects the tenant and makes the first backup", async () => {
      await session.open()
      return session.connect()
    })
    const baseline = "baseline"
    await lab.setPolicyDescription(baseline)
    for (const [index, kind] of target.config.credentials.entries()) {
      if (index > 0) await session.need(`the Backup Reader is removed before the next credential`, async () => {
        await session.bridge("backupReader.remove", tenant)
        assert((await session.bridge("auth.appSignIn", tenant)).enabled === false, "App sign-in stays on without a Backup Reader.")
      })
      const used = await session.check(`the Backup Reader is verified with ${CREDENTIALS[kind]}`, () => session.setUpReader(kind)) &&
        await session.check(`app sign-in turns on and signs the administrator out (${CREDENTIALS[kind]})`, () => session.turnOn()) &&
        await session.check(`the app backs up the tenant with nobody signed in (${CREDENTIALS[kind]})`, () => session.backUp())
      if (!used && index === target.config.credentials.length - 1) throw new Stop()
    }
    await session.need("a restore without an administrator is refused and changes nothing", () => session.refuseWithoutAdministrator(`changed ${Date.now()}`))
    await session.need("the app asks for an administrator, who signs in", () => session.signInForChange())
    await session.need("the administrator restores the policy", () => session.restoreAsAdministrator(baseline))
    await session.need("a restart ends the administrator's sign-in and keeps app sign-in", () => session.restart())
    await session.check("the app still backs up the tenant after the restart", () => session.backUp())
  } catch (error) {
    if (!(error instanceof Stop)) throw error
  } finally {
    if (session) {
      const released = await session.check("the license is released", () => session.release())
      await session.app?.close().catch(() => {})
      for (const thumbprint of session.certificates) try { target.script(`Remove-Item -LiteralPath "Cert:\\CurrentUser\\My\\${thumbprint}" -DeleteKey`) } catch (error) { console.warn(error.message) }
      if (released && !process.env.APP_SIGN_IN_E2E_KEEP) target.removeProfile(session.profile)
      else console.log(`The profile ${session.profile} is kept. APP_SIGN_IN_E2E_RECOVER=<profile> releases its license.`)
    }
    target.close()
  }
}

try {
  for (const entry of config.targets) if (!only.length || only.includes(entry.name)) await testTarget(new Target(entry))
} catch (error) {
  failures.push(hide(error?.stack ?? error))
} finally {
  await browser?.close().catch(() => {})
  // No credential of a test run stays valid, and the policy is as it was.
  await lab.setReaderCertificate(null).catch((error) => failures.push(error.message))
  await lab.setPolicyDescription("baseline").catch((error) => failures.push(error.message))
}
if (failures.length) {
  console.log(`\nFAILED (${failures.length})\n${failures.map((failure) => `- ${hide(failure).split("\n")[0]}`).join("\n")}`)
  process.exit(1)
}
console.log("\nApp sign-in works end to end.")
process.exit(0)
