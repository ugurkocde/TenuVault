import { createHmac } from "node:crypto"
import { SetupError } from "./azure-env.mjs"
import { pause } from "./overlay.mjs"
import { retry } from "./retry.mjs"
import { redactSignInText } from "./signin-redaction.mjs"

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

export function generateTotp(base32Secret, timestamp = Date.now()) {
  const clean = base32Secret.toUpperCase().replace(/\s/g, "").replace(/=+$/, "")
  if (!/^[A-Z2-7]+$/.test(clean)) throw new SetupError("The authenticator secret is not valid Base32.")
  const bytes = []
  let accumulator = 0
  let bits = 0
  for (const char of clean) {
    accumulator = (accumulator << 5) | ALPHABET.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((accumulator >>> bits) & 255)
    }
  }
  if (!bytes.length || (accumulator & ((1 << bits) - 1))) throw new SetupError("The authenticator secret has invalid Base32 padding.")
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30_000)))
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counter).digest()
  const offset = digest[digest.length - 1] & 15
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0")
}

async function firstVisible(locators) {
  for (const locator of locators) {
    for (const candidate of await locator.all()) {
      if (await candidate.isVisible().catch(() => false)) return candidate
    }
  }
  return null
}

async function waitForControl(locators, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  do {
    const control = await firstVisible(locators)
    if (control) return control
    await pause(250)
  } while (Date.now() < deadline)
  throw new SetupError(`Azure sign-in could not find ${label}.`)
}

const UNKNOWN_ACCOUNT = /couldn.t find an account|this username may be incorrect|account doesn.t exist|we couldn.t find/i
const USE_PASSWORD = /use your password|sign in with (a |your )?password|use a password instead|other ways to sign in/i

/**
 * Submits the username until the password field appears. A user created seconds earlier can be
 * unknown to the sign-in service for a while, and a passwordless prompt can hide the password field.
 * @param {import("playwright").Page} page
 * @param {{ loginfmt: import("playwright").Locator, passwd: import("playwright").Locator, ahead: () => import("playwright").Locator[], username: string, tenantId: string, redactNames: string[] }} controls
 */
async function enterUsername(page, { loginfmt, passwd, ahead, username, tenantId, redactNames }) {
  const deadline = Date.now() + 180_000
  const names = [username, ...redactNames]
  let lastProblem = "the password field"
  let missingPassword
  const restart = async ms => {
    missingPassword = undefined
    // Start over from the tenant portal so the next attempt asks for the username again.
    await pause(ms)
    await page.goto(`https://portal.azure.com/${tenantId}`, { waitUntil: "domcontentloaded" })
  }
  try {
    await retry(async attempt => {
      // After a reload the Portal takes a moment to redirect to the sign-in page.
      const field = await waitForControl([loginfmt], "the username field")
      await field.fill(username)
      await (await waitForControl(ahead(), "the username Next button")).click()
      const settle = Date.now() + 20_000
      while (Date.now() < settle) {
        if (await firstVisible([passwd])) return
        const usePassword = await firstVisible([page.getByRole("link", { name: USE_PASSWORD }), page.getByRole("button", { name: USE_PASSWORD })])
        if (usePassword) {
          await usePassword.click()
          await pause(700)
          continue
        }
        if (await page.getByText(UNKNOWN_ACCOUNT).first().isVisible().catch(() => false)) {
          lastProblem = "the new account (the sign-in service did not know it yet)"
          break
        }
        await pause(250)
      }
      if (await firstVisible([passwd])) return
      console.log(`Sign-in attempt ${attempt} saw no password field. ${await describeSignInPage(page, names)}`)
      missingPassword = new SetupError(`Azure sign-in could not find ${lastProblem} after ${attempt} attempts.`)
      throw missingPassword
    }, { deadline, delayMs: 15_000, retryable: error => missingPassword !== undefined && error === missingPassword, pause: restart })
  } catch (error) {
    if (missingPassword && error === missingPassword) await restart(15_000)
    throw error
  }
}

/**
 * Summarises what the sign-in page shows, for the CI log, without account details: the host and
 * path, the title, headings and the labels of buttons and links, each redacted.
 * @param {import("playwright").Page} page @param {string[]} names
 */
async function describeSignInPage(page, names) {
  try {
    const url = new URL(page.url())
    const summary = await page.evaluate(() => {
      const visible = (/** @type {Element} */ element) => {
        const box = element.getBoundingClientRect()
        return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility !== "hidden"
      }
      const texts = (/** @type {string} */ selector) => [...document.querySelectorAll(selector)].filter(visible)
        .map(element => (element.getAttribute("aria-label") || element.textContent || (element instanceof HTMLInputElement ? element.value : "") || "").trim())
        .filter(Boolean).slice(0, 12)
      return {
        title: document.title,
        headings: texts("h1, h2, h3, [role='heading'], .title, #loginHeader"),
        controls: texts("button, a, input[type='submit'], input[type='button'], [role='button'], [role='link']"),
        inputs: [...document.querySelectorAll("input")].filter(visible).map(input => `${input.type}:${input.name || input.id || "?"}`).slice(0, 12),
      }
    })
    const frames = page.frames().filter(frame => frame !== page.mainFrame()).map(frame => {
      try { return new URL(frame.url()).host || "about:blank" } catch { return "unknown" }
    })
    const list = (/** @type {string[]} */ items) => items.map(item => redactSignInText(item, names)).filter(Boolean).join(" | ") || "none"
    return `Page ${url.host}${url.pathname.replace(/[0-9a-f-]{36}/gi, "<guid>")}, title "${redactSignInText(summary.title, names)}", headings: ${list(summary.headings)}, controls: ${list(summary.controls)}, inputs: ${summary.inputs.join(" ") || "none"}, frames: ${frames.map(host => redactSignInText(host, names)).join(" ") || "none"}.`
  } catch {
    return "The sign-in page could not be described."
  }
}

export async function signInToAzurePortal(page, { tenantId, username, password, totpSecret, redactNames = [] }) {
  const loginfmt = page.locator('input[name="loginfmt"]:not(.moveOffScreen):not([aria-hidden="true"])')
  const passwd = page.locator('input[name="passwd"]:not(.moveOffScreen):not([aria-hidden="true"]), input[type="password"]:not(.moveOffScreen):not([aria-hidden="true"])')
  const ahead = () => [page.getByRole("button", { name: /^(next|continue|verify|sign in)$/i }), page.locator("#idSIButton9")]
  const click = async (locators, label) => (await waitForControl(locators, label)).click()
  const codeFields = [
    page.locator('input[name="otc"], input[name="VerificationCode"], input[autocomplete="one-time-code"]'),
    page.getByRole("textbox", { name: /enter (the )?(verification )?code|verification code|one-time (passcode|code)/i }),
    page.getByPlaceholder(/enter code/i),
  ]
  let stage = "opening the tenant portal"
  try {
    await page.goto(`https://portal.azure.com/${tenantId}`, { waitUntil: "domcontentloaded" })
    stage = "entering the username"
    await enterUsername(page, { loginfmt, passwd, ahead, username, tenantId, redactNames })
    stage = "entering the password"
    await (await waitForControl([passwd], "the password field")).fill(password)
    await click(ahead(), "the password Sign in button")

    const deadline = Date.now() + 180_000
    let enrolled = false
    let portalSince
    while (Date.now() < deadline) {
      const current = new URL(page.url())
      if (current.origin === "https://portal.azure.com") {
        const shellReady = await firstVisible([
          page.locator(".fxs-topbar input, input[aria-label*='Search resources' i], input[placeholder*='Search resources' i]"),
          page.locator(".fxs-avatarmenu-header, .fxs-avatarmenu-username"),
        ])
        if (shellReady) {
          portalSince ??= Date.now()
          if (Date.now() - portalSince > 2500) return
        } else {
          portalSince = undefined
        }
      } else {
        portalSince = undefined
      }
      const stay = await firstVisible([page.locator("#idBtn_Back"), page.getByRole("button", { name: /^no$/i })])
      if (stay && await page.getByText(/stay signed in\?/i).first().isVisible().catch(() => false)) {
        stage = "declining Stay signed in"
        await stay.click()
        await pause(500)
        continue
      }
      if (!enrolled && current.hostname === "mysignins.microsoft.com" && current.pathname.startsWith("/register")) {
        if (totpSecret) throw new SetupError("The supplied account must already have an enrolled authenticator.")
        stage = "enrolling the authenticator app"
        const differentApp = /set up a different authentication app/i
        const cantScan = /can.t scan (the )?(qr code|image)/i
        await click([page.getByRole("link", { name: differentApp }), page.getByRole("button", { name: differentApp }), page.getByText(differentApp)], "the different authenticator app option")
        await click(ahead(), "the authenticator setup Next button")
        await click([page.getByRole("link", { name: cantScan }), page.getByRole("button", { name: cantScan }), page.getByText(cantScan)], "the manual secret option")
        await waitForControl([page.getByText(/^secret key:?$/i), page.getByText(/^secret key\s*[:\n]/i)], "the secret key label")
        const match = (await page.locator("body").innerText()).match(/^\s*Secret key[ \t]*:?[ \t]*\r?\n[ \t]*([A-Z2-7]{16})[ \t]*\r?$/im)
        if (!match) throw new SetupError("Azure did not show a 16-character manual authenticator key on its own line.")
        totpSecret = match[1]
        await click(ahead(), "the enrollment code Next button")
        await waitForControl([page.getByText(/enter the code|6-digit code/i)], "the enrollment code prompt")
        const field = await waitForControl([
          ...codeFields,
          page.locator('input[type="text"], input[type="tel"], input[type="number"], input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])'),
        ], "the enrollment code field")
        await enterCode(field, totpSecret)
        await click(ahead(), "the enrollment confirmation button")
        await waitForControl([page.getByText(/authenticator app added/i)], "the authenticator enrollment confirmation")
        await click([page.getByRole("button", { name: /^done$/i })], "the enrollment Done button")
        enrolled = true
        await pause(700)
        continue
      }
      const enrollment = await firstVisible([page.getByText(/let.s keep your account secure|more information required/i)])
      if (enrollment) {
        if (totpSecret && !enrolled) throw new SetupError("The supplied account must already have an enrolled authenticator.")
        stage = "opening Microsoft MFA enrollment"
        await click(ahead(), "the MFA enrollment Next button")
        await pause(700)
        continue
      }
      const field = await firstVisible(codeFields)
      if (field) {
        stage = "answering the authenticator code challenge"
        if (!totpSecret) throw new SetupError("Azure requested a code before an authenticator secret was enrolled.")
        await enterCode(field, totpSecret)
        await click(ahead(), "the MFA Verify button")
        await pause(1800)
        if (await field.isVisible().catch(() => false)) throw new SetupError("Azure kept the MFA code prompt open after verification.")
        continue
      }
      const useCode = await firstVisible([
        page.getByRole("button", { name: /use a verification code|i can.t use my microsoft authenticator app/i }),
        page.getByRole("link", { name: /use a verification code|i can.t use my microsoft authenticator app|sign in another way/i }),
      ])
      if (useCode && totpSecret) {
        await useCode.click()
        await pause(500)
      } else {
        await pause(250)
      }
    }
    throw new SetupError("Azure sign-in did not reach the portal before its deadline. Check the dev tenant's supported MFA methods.")
  } catch (error) {
    if (error instanceof SetupError) throw error
    throw new SetupError(`Azure sign-in stopped while ${stage}.`)
  }
}

async function enterCode(field, secret) {
  const remaining = 30_000 - (Date.now() % 30_000)
  if (remaining < 5000) await pause(remaining + 200)
  await field.fill(generateTotp(secret))
}
