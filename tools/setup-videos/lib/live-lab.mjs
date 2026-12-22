/**
 * The lab tenant for live desktop recordings: its credentials, an app-only Graph client for scenario setup
 * and cleanup, and the Microsoft sign-in pages the app opens in the system browser.
 *
 * Everything comes from the environment, which local.mjs fills from the macOS keychain:
 *   AZURE_RECORDER_TENANT_ID, AZURE_RECORDER_CLIENT_ID, AZURE_RECORDER_CLIENT_SECRET   app-only setup and cleanup
 *   TV_VIDEO_ADMIN_UPN, TV_VIDEO_ADMIN_PASSWORD                                        the lab admin the app signs in as
 *   TV_VIDEO_CLIENT_ID (optional)       the lab app registration its organization license is shared through (Pro)
 *   TV_VIDEO_INSTALL_ID (optional)      one fixed installation ID, so every recording reuses one license activation
 *   TV_VIDEO_LICENSE_KEY (optional)     a Pro key, instead of the organization license
 * No value is ever printed or passed as a process argument.
 */
import { chromium } from "playwright"
import { retry } from "./retry.mjs"

/** A throttled or failed Graph response worth another attempt. */
class TransientGraphError extends Error {
  /** @param {Response} response */
  constructor(response) {
    super("Graph HTTP " + response.status)
    this.response = response
  }
}

/** @typedef {{ tenantId: string, clientId: string, clientSecret: string, upn: string, password: string, licenseKey?: string, appClientId?: string, installId?: string }} LabCredentials */
/** @typedef {{ tenantName: string, verifiedDomains: string[], domainPrefixes: string[], adminDisplayName: string, peopleNames: string[] }} LabIdentity */

export const LAB_ENV = ["AZURE_RECORDER_TENANT_ID", "AZURE_RECORDER_CLIENT_ID", "AZURE_RECORDER_CLIENT_SECRET", "TV_VIDEO_ADMIN_UPN", "TV_VIDEO_ADMIN_PASSWORD"]
export const LAB_OPTIONAL_ENV = ["TV_VIDEO_LICENSE_KEY", "TV_VIDEO_CLIENT_ID", "TV_VIDEO_INSTALL_ID"]
/** Lab objects that live scenarios create carry this prefix, so cleanup can find leftovers by name. */
export const LAB_PREFIX = "TV Video"

/** @param {NodeJS.ProcessEnv} [env] @returns {LabCredentials} */
export function labCredentials(env = process.env) {
  const missing = LAB_ENV.filter(name => !env[name])
  if (missing.length) throw new Error("Live lab recordings need " + missing.join(", ") + ". Store them in the keychain (local.mjs secrets).")
  return {
    tenantId: /** @type {string} */ (env.AZURE_RECORDER_TENANT_ID), clientId: /** @type {string} */ (env.AZURE_RECORDER_CLIENT_ID),
    clientSecret: /** @type {string} */ (env.AZURE_RECORDER_CLIENT_SECRET), upn: /** @type {string} */ (env.TV_VIDEO_ADMIN_UPN),
    password: /** @type {string} */ (env.TV_VIDEO_ADMIN_PASSWORD), ...(env.TV_VIDEO_LICENSE_KEY ? { licenseKey: env.TV_VIDEO_LICENSE_KEY } : {}),
    ...(env.TV_VIDEO_CLIENT_ID ? { appClientId: env.TV_VIDEO_CLIENT_ID } : {}), ...(env.TV_VIDEO_INSTALL_ID ? { installId: env.TV_VIDEO_INSTALL_ID } : {}),
  }
}

/** An app-only Microsoft Graph client as the recorder service principal. @param {LabCredentials} lab */
export function labGraph(lab) {
  /** @type {{ value: string, expires: number } | undefined} */
  let token
  const accessToken = async () => {
    if (token && token.expires > Date.now() + 60_000) return token.value
    const body = new URLSearchParams({ client_id: lab.clientId, client_secret: lab.clientSecret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" })
    const response = await fetch(`https://login.microsoftonline.com/${lab.tenantId}/oauth2/v2.0/token`, { method: "POST", body })
    const json = /** @type {{ access_token?: string, expires_in?: number }} */ (await response.json())
    if (!response.ok || !json.access_token) throw new Error("The recorder service principal could not get a Graph token (HTTP " + response.status + ").")
    token = { value: json.access_token, expires: Date.now() + (json.expires_in ?? 600) * 1000 }
    return token.value
  }
  /** @param {string} method @param {string} path @param {unknown} [body] @param {{ version?: string, allow404?: boolean }} [options] */
  const request = async (method, path, body, { version = "beta", allow404 = false } = {}) => {
    const response = await retry(async () => {
      const result = await fetch(`https://graph.microsoft.com/${version}${path}`, {
        method, headers: { authorization: "Bearer " + await accessToken(), "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (result.status === 429 || result.status >= 500) throw new TransientGraphError(result)
      return result
    }, { attempts: 5, delayMs: 4000, retryable: error => error instanceof TransientGraphError })
      .catch(error => { if (error instanceof TransientGraphError) return error.response; throw error })
    if (allow404 && response.status === 404) return undefined
    const text = await response.text()
    // Error bodies can echo IDs from the request path, never secrets; keep them short.
    if (!response.ok) throw new Error(`Graph ${method} ${path.split("?")[0]} failed: HTTP ${response.status} ${text.slice(0, 300)}`)
    return text ? JSON.parse(text) : undefined
  }
  /** @param {string} path */
  const list = async path => {
    const items = []
    for (let next = path; next;) {
      const page = await request("GET", next)
      items.push(...(page?.value ?? []))
      next = page?.["@odata.nextLink"]?.replace(/^https:\/\/graph\.microsoft\.com\/beta/, "")
    }
    return items
  }
  return { request, list }
}

/** The names a live recording must never show, so the overlay can swap them for Contoso. @param {LabCredentials} lab @returns {Promise<LabIdentity>} */
export async function labIdentity(lab) {
  const graph = labGraph(lab)
  const [organization] = (await graph.request("GET", "/organization?$select=displayName,verifiedDomains", undefined, { version: "v1.0" })).value
  const verifiedDomains = organization.verifiedDomains.map((/** @type {{ name: string }} */ domain) => domain.name)
  const prefixes = verifiedDomains.filter((/** @type {string} */ name) => name.endsWith(".onmicrosoft.com")).map((/** @type {string} */ name) => name.split(".")[0])
  const admin = await graph.request("GET", `/users/${encodeURIComponent(lab.upn)}?$select=displayName`, undefined, { version: "v1.0" })
  // Member users of the lab: their names can appear in group members, owners and "modified by" columns.
  const people = await graph.list("/users?$select=displayName,userType&$top=999")
  const peopleNames = [...new Set(people.filter(user => user.userType !== "Guest").map(user => String(user.displayName ?? "").trim()))]
    .filter(name => name.length >= 4 && name !== admin.displayName)
  return { tenantName: organization.displayName, verifiedDomains, domainPrefixes: prefixes, adminDisplayName: admin.displayName, peopleNames }
}

const MICROSOFT_LOGIN = /(^|\.)(login\.microsoftonline\.com|login\.live\.com|login\.windows\.net)$/

/** Whether the app opened a Microsoft sign-in or consent page. @param {string} url */
export function isMicrosoftSignIn(url) {
  try { return MICROSOFT_LOGIN.test(new URL(url).hostname) } catch { return false }
}

/**
 * Completes a Microsoft sign-in, consent or admin-consent page as the lab admin, in a separate headless browser
 * that is never on the recorded display. Resolves when Microsoft redirects away (to the app's loopback listener
 * or a registration's reply address).
 * @param {string} url @param {LabCredentials} lab @param {{ log?: (line: string) => void, timeoutMs?: number }} [options]
 */
export async function completeMicrosoftFlow(url, lab, { log = () => {}, timeoutMs = 120_000 } = {}) {
  if (!isMicrosoftSignIn(url)) throw new Error("Not a Microsoft sign-in address.")
  const browser = await chromium.launch()
  try {
    const page = await (await browser.newContext()).newPage()
    page.setDefaultTimeout(15_000)
    await page.goto(url, { waitUntil: "domcontentloaded" })
    const deadline = Date.now() + timeoutMs
    let lastState = ""
    while (Date.now() < deadline) {
      await page.waitForTimeout(1200)
      if (!isMicrosoftSignIn(page.url())) { log("Microsoft redirected back."); return }
      const text = await page.evaluate(() => document.body?.innerText.replace(/\s+/g, " ") ?? "").catch(() => "")
      const visible = async (/** @type {string} */ selector) => page.locator(selector).first().isVisible().catch(() => false)
      const error = /AADSTS\d+/.exec(text)?.[0]
      if (error) throw new Error("Microsoft sign-in failed with " + error + ".")
      let state = ""
      // Microsoft keeps both fields in the page and moves the unused one out of view, so go by the heading.
      if (/Enter password/i.test(text) && await visible('input[name="passwd"]')) {
        state = "password"
        await page.locator('input[name="passwd"]').fill(lab.password)
        await page.locator('input[type="submit"]:visible').first().click()
      } else if (/\bSign in\b/.test(text) && await visible('input[name="loginfmt"]')) {
        state = "email"
        await page.locator('input[name="loginfmt"]').fill(lab.upn)
        await page.locator('input[type="submit"]:visible').first().click()
      } else if (/Pick an account/i.test(text)) {
        state = "pick"
        await page.locator(`[data-test-id="${lab.upn}"], [data-test-id="${lab.upn.toLowerCase()}"]`).first().click()
      } else if (/Stay signed in\?/i.test(text)) {
        state = "kmsi"
        await page.locator("#idBtn_Back").click()
      } else if (/Permissions requested/i.test(text)) {
        state = "consent"
        await page.locator('input[type="submit"][value="Accept"], #idSIButton9').first().click()
      } else if (/More information required|Approve sign in request|Verify your identity|keep your account secure/i.test(text)) {
        throw new Error("Microsoft asked the lab video admin for MFA. The account needs its lab MFA exception.")
      } else if (/You can close this tab|signed in/i.test(text) && !/Sign in to your account/i.test(text)) {
        state = "done"
      }
      if (state === "done") return
      if (state && state !== lastState) log("Microsoft page: " + state)
      lastState = state || lastState
    }
    // Only for local debugging: the page shows the lab admin's sign-in name, so it never goes to a run folder.
    if (process.env.TV_LIVE_DEBUG_DIR) await page.screenshot({ path: process.env.TV_LIVE_DEBUG_DIR + "/microsoft-stalled.png" }).catch(() => {})
    throw new Error("The Microsoft sign-in did not finish in time (last page: " + (lastState || "unknown") + ").")
  } finally {
    await browser.close()
  }
}

/**
 * Deletes every object in a Graph collection whose display name is exactly one of `names`, so a scenario's
 * setup can start clean and its cleanup removes what it made, even after a failed run.
 * @param {ReturnType<typeof labGraph>} graph @param {string} collection like "/deviceManagement/deviceConfigurations"
 * @param {string[]} names @param {(line: string) => void} [log] @param {string} [version]
 */
export async function deleteByDisplayName(graph, collection, names, log = () => {}, version = "beta") {
  for (const name of names) {
    const filter = encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)
    const page = await graph.request("GET", `${collection}?$filter=${filter}&$select=id,displayName`, undefined, { version })
    for (const item of page?.value ?? []) {
      await graph.request("DELETE", `${collection}/${item.id}`, undefined, { version, allow404: true })
      log("Deleted " + item.displayName)
    }
  }
}
