/** @import { Page } from "playwright" */

const unexpectedState = /\b(?:sign in to (?:back up|restore|continue|use|enable)|(?:sign[- ]in|authentication) required|open sign-in settings|start (?:a |your )?(?:\d+[- ]day )?(?:(?:free|pro) )?trial|try pro free|upgrade to (?:pro|msp)|(?:need|requires?) an active license|the license check did not respond)\b/i

/** Whether a phrase is one the capture guard refuses, so a scenario may only list such phrases as expected. @param {string} phrase */
export function isGuardedPrompt(phrase) {
  return unexpectedState.test(phrase)
}

/**
 * Removes the exact prompt phrases a scenario expects, such as the trial offer of the
 * licensing walkthrough. Every other occurrence of a guarded prompt still fails.
 * @param {string} text @param {readonly string[]} expectedPrompts
 */
function withoutExpectedPrompts(text, expectedPrompts) {
  return expectedPrompts.reduce((rest, phrase) => rest.split(phrase).join(" "), text)
}

/** @param {string} text @param {readonly string[]} [expectedPrompts] */
export function assertExpectedCaptureText(text, expectedPrompts = []) {
  const match = unexpectedState.exec(withoutExpectedPrompts(text, expectedPrompts))
  if (match) throw new Error("Unexpected capture UI: sign-in, trial, or license prompt (\"" + match[0] + "\").")
}

/**
 * Latch unexpected rendered states between Playwright actions. The check runs before
 * each paint so a prompt that disappears before the next observation still fails.
 * @param {Page} page @param {string[]} expectedDialogs @param {readonly string[]} [expectedPrompts]
 */
export async function watchCaptureState(page, expectedDialogs, expectedPrompts = []) {
  let nativeDialog = false
  page.on("dialog", dialog => {
    nativeDialog = true
    void dialog.dismiss().catch(() => {})
  })
  await page.evaluate(({ pattern, flags, expectedDialogs, expectedPrompts }) => {
    const forbidden = new RegExp(pattern, flags)
    const clean = (/** @type {string} */ text) => text.replace(/\s+/g, " ").trim()
    const allowed = new Set(expectedDialogs.map(clean))
    const prompts = expectedPrompts.map(clean)
    const visibleText = () => prompts.reduce((rest, phrase) => rest.split(phrase).join(" "), clean(document.body.innerText))
    let failure = ""
    const check = () => {
      if (failure) return failure
      const match = forbidden.exec(visibleText())
      if (match) return failure = "sign-in, trial, or license prompt (\"" + match[0] + "\")"
      for (const modal of document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')) {
        if (!modal.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || !modal.getClientRects().length) continue
        const label = modal.getAttribute("aria-label") ?? (modal.getAttribute("aria-labelledby") ?? "")
          .split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").join(" ")
        if (!allowed.has(clean(label))) return failure = "unlisted modal"
      }
      return failure
    }
    Reflect.set(window, "__tvCheckCaptureState", check)
    const frame = () => { if (!check()) requestAnimationFrame(frame) }
    frame()
  }, { pattern: unexpectedState.source, flags: unexpectedState.flags, expectedDialogs, expectedPrompts: [...expectedPrompts] })
  return async () => {
    if (nativeDialog) throw new Error("Unexpected capture UI: browser dialog.")
    const failure = await page.evaluate(() => {
      const check = Reflect.get(window, "__tvCheckCaptureState")
      return typeof check === "function" ? check() : "capture guard lost its page"
    })
    if (failure) throw new Error("Unexpected capture UI: " + failure + ".")
  }
}
