/**
 * Completes Microsoft's login page in a Playwright page for the nightly sign-in verification
 * (sign-in.mjs). Kept apart so its retry rules can be tested without a browser.
 *
 * Microsoft's page is a single-page app that reuses one Next/Sign in button for every step and can
 * re-render a field it just showed. Fill and submit on separate passes so a cleared field is
 * filled again and the password form's login is checked again before Enter. Each step
 * counts as sent as soon as the browser posts it to Microsoft, however late. A step with no post
 * for a while after its last attempt is typed again if the page wiped it and submitted again, a
 * few times at most. A sent step is never submitted again, however slow the answer: retrying
 * credentials Microsoft may already have refused could lock the test account. Any refusal ends
 * the run at once.
 */

const defaultSleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

/** Errors Microsoft's page shows itself, without a request, when a step is submitted empty. */
const EMPTY_FIELD_ERROR = /Enter a valid email address|Please enter your password|Enter your password/i
/**
 * The fields of the step on screen. Every screen also carries off-screen copies for password
 * managers (`moveOffScreen`, aria-hidden): the username screen has an off-screen password field
 * that Playwright counts as visible. Typing into it and pressing Enter submits an empty username.
 */
const USERNAME_FIELD = 'input[name="loginfmt"]:not(.moveOffScreen):not([aria-hidden="true"])'
const PASSWORD_FIELD = 'input[name="passwd"]:not(.moveOffScreen):not([aria-hidden="true"])'
// The password form posts this hidden value to Microsoft. An empty login gives AADSTS90100
// even when the visible username field (loginfmt) was filled correctly.
const FORM_LOGIN = 'input[name="login"]'
/** Screens that need a person: consent, MFA registration or an MFA challenge. */
// "Approval required" is the screen of the admin consent workflow (request approval from an admin).
const CONSENT = /Permissions requested|Need admin approval|Approval required|Request approval/i
const MFA = /More information required|Let's keep your account secure|Action Required|Approve sign in request|Verify your identity|Enter code|Open your Authenticator app/i

/** Microsoft stopped the test account's sign-in: a refusal, consent or MFA. Other browsers must not send the credentials again. */
export class LoginStopped extends Error {
  constructor(message) {
    super(message)
    this.stopped = true
  }
}

/** The text of the first visible error on Microsoft's login page, if any. */
export async function loginError(page, timeout = 200) {
  for (const selector of ["#usernameError", "#passwordError", "#service_exception_message", "#idTD_Error", "div[role='alert']"]) {
    const element = page.locator(selector).first()
    // A hidden error is left over from an earlier step.
    if (!(await element.isVisible().catch(() => false))) continue
    const text = await element.innerText({ timeout }).catch(() => "")
    if (text.trim()) return text.trim().slice(0, 300)
  }
  return ""
}

/** A credential submit: the username lookup or the form post of a step. Not page telemetry. */
function isCredentialPost(request) {
  if (request.method() !== "POST") return false
  let url
  try {
    url = new URL(request.url())
  } catch {
    return false
  }
  return /(^|\.)login\.microsoftonline\.com$/i.test(url.hostname) && (request.isNavigationRequest() || /GetCredentialType/i.test(url.pathname))
}

/**
 * Completes Microsoft's login page until it redirects to the app's loopback address.
 * `options` exist for tests: the clock, the wait between checks and the limits.
 */
export async function completeLogin(page, username, password, options = {}) {
  const { now = Date.now, sleep = defaultSleep, timeoutMs = 120_000, sentWithinMs = 15_000, maxSubmits = 3 } = options
  const deadline = now() + timeoutMs
  const left = () => Math.max(1, deadline - now())
  // Every browser action is bounded, so a field the page replaces mid-action cannot outlast the deadline.
  const actionTimeout = () => Math.min(10_000, left())
  const stoppedAt = () => `stopped at ${page.url().split(/[?#]/)[0]}`
  const atApp = () => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(page.url())
  // One listener for the whole login: a post that arrives late, after a slow Enter, still counts.
  let posts = 0
  const onRequest = (request) => {
    if (isCredentialPost(request)) posts++
  }
  const fieldStep = (selector, value) => ({ field: page.locator(selector), value, fills: 0, submits: 0, postsBefore: null, triedAt: 0 })
  const steps = { username: fieldStep(USERNAME_FIELD, username), password: fieldStep(PASSWORD_FIELD, password) }
  const posted = (step) => step.postsBefore !== null && posts > step.postsBefore
  const usernameDeadline = now() + 60_000
  let waitingForLogin = false

  async function currentStep() {
    waitingForLogin = false
    const usernameVisible = await steps.username.field.isVisible().catch(() => false)
    const passwordVisible = await steps.password.field.isVisible().catch(() => false)
    // Both fields can match during a transition. Wait for just the active one.
    if (usernameVisible && !passwordVisible) return "username"
    if (steps.username.postsBefore === null) {
      if (now() >= usernameDeadline) throw new Error(`Microsoft's login page did not ask for the username (${stoppedAt()}).`)
      return null
    }
    if (usernameVisible || !passwordVisible || posted(steps.password)) return null
    const login = await page.locator(FORM_LOGIN).inputValue({ timeout: Math.min(200, left()) }).catch(() => "")
    if (!login.trim()) {
      waitingForLogin = true
      return null
    }
    if (login.trim().toLowerCase() !== username.trim().toLowerCase()) {
      throw new LoginStopped(`Microsoft's password form is for a different account (${stoppedAt()}).`)
    }
    return "password"
  }

  async function enterField(name, error) {
    const step = steps[name]
    if (posted(step) || (step.submits > 0 && now() - step.triedAt < sentWithinMs)) return
    const value = await step.field.inputValue({ timeout: actionTimeout() }).catch(() => null)
    // A replacement field may disappear, or a late post may arrive while reading it.
    if (value === null || posted(step) || now() >= deadline) return
    const needsFill = value !== step.value
    if (step.submits >= maxSubmits || (needsFill && step.fills >= maxSubmits)) {
      throw new Error(`Microsoft's login page did not take the ${name} after ${maxSubmits} attempts${error ? `: ${error}` : ""} (${stoppedAt()}).`)
    }
    // Start watching before filling. A post at any point rules out another submit, even
    // if the field is still visible and Microsoft has not yet answered.
    step.postsBefore ??= posts
    if (needsFill) {
      step.fills++
      await step.field.fill(step.value, { timeout: actionTimeout() }).catch(() => {})
      return
    }
    step.submits++
    await step.field.press("Enter", { timeout: actionTimeout() }).catch(() => {})
    step.triedAt = now()
  }

  try {
    page.on("request", onRequest)
    while (now() < deadline) {
      if (atApp()) return
      const body = await page.locator("body").innerText({ timeout: Math.min(1000, left()) }).catch(() => "")
      // Full-page Microsoft errors have no inline alert. Keep the code, never the surrounding
      // account or troubleshooting details, in the public workflow log.
      const code = body.match(/\bAADSTS\d+\b/i)?.[0].toUpperCase()
      if (code) {
        const detail = code === "AADSTS90100" ? ": login parameter is empty or not valid" : ""
        throw new LoginStopped(`Microsoft refused the sign-in: ${code}${detail} (${stoppedAt()}).`)
      }
      if (/Stay signed in\?/i.test(body) && (await page.locator("#idBtn_Back").isVisible().catch(() => false))) {
        // "No": the test browser keeps nothing, and the answer does not change the sign-in.
        await page.locator("#idBtn_Back").click({ timeout: actionTimeout() }).catch(() => {})
      } else if (CONSENT.test(body)) {
        throw new LoginStopped(`Microsoft asks for consent. Grant tenant-wide admin consent to the E2E app registration (RELEASING.md) (${stoppedAt()}).`)
      } else if (MFA.test(body)) {
        throw new LoginStopped(`Microsoft asks the test user for MFA or more information. The test user must have no MFA method and be outside Conditional Access (${stoppedAt()}).`)
      } else {
        const error = await loginError(page, Math.min(200, left()))
        if (error && !EMPTY_FIELD_ERROR.test(error)) throw new LoginStopped(`Microsoft refused the sign-in: ${error} (${stoppedAt()})`)
        const name = await currentStep()
        if (name) await enterField(name, error)
      }
      await sleep(Math.min(500, left()))
    }
    if (atApp()) return
    if (waitingForLogin) throw new Error(`Microsoft's password form did not supply a login (${stoppedAt()}).`)
    throw new Error(`Microsoft's login did not return to the app within ${Math.round(timeoutMs / 1000)} seconds (${stoppedAt()}).`)
  } finally {
    page.off("request", onRequest)
  }
}

/**
 * Runs the sign-in check once per browser. After Microsoft stopped the test account's sign-in
 * (a refusal, consent, MFA), the remaining browsers do not send the credentials again: repeated
 * refusals could lock the account.
 */
export async function signInEach(browsers, check, signIn) {
  let stoppedIn = ""
  for (const name of browsers) {
    await check(`the installed app signs in to the test tenant through ${name}`, async () => {
      if (stoppedIn) throw new Error(`Not tried: Microsoft stopped the test account's sign-in in ${stoppedIn}, so the credentials are not sent again.`)
      try {
        return await signIn(name)
      } catch (error) {
        if (error?.stopped === true) stoppedIn = name
        throw error
      }
    })
  }
}
