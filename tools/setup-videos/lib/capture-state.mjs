/** @import { Page } from "playwright" */

const unexpectedState = /\b(?:sign in to (?:back up|restore|continue|use|enable)|(?:sign[- ]in|authentication) required|open sign-in settings|start (?:a |your )?(?:\d+[- ]day )?(?:(?:free|pro) )?trial|try pro free|upgrade to (?:pro|msp)|(?:need|requires?) an active license|the license check did not respond)\b/i

/** @param {string} text */
export function assertExpectedCaptureText(text) {
  if (unexpectedState.test(text)) throw new Error("Unexpected capture UI: sign-in, trial, or license prompt.")
}

/**
 * Latch unexpected rendered states between Playwright actions. The check runs before
 * each paint so a prompt that disappears before the next observation still fails.
 * @param {Page} page @param {string[]} expectedDialogs
 */
export async function watchCaptureState(page, expectedDialogs) {
  let nativeDialog = false
  page.on("dialog", dialog => {
    nativeDialog = true
    void dialog.dismiss().catch(() => {})
  })
  await page.evaluate(({ pattern, flags, expectedDialogs }) => {
    const forbidden = new RegExp(pattern, flags)
    const clean = (/** @type {string} */ text) => text.replace(/\s+/g, " ").trim()
    const allowed = new Set(expectedDialogs.map(clean))
    let failure = ""
    const check = () => {
      if (failure) return failure
      if (forbidden.test(clean(document.body.innerText))) return failure = "sign-in, trial, or license prompt"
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
  }, { pattern: unexpectedState.source, flags: unexpectedState.flags, expectedDialogs })
  return async () => {
    if (nativeDialog) throw new Error("Unexpected capture UI: browser dialog.")
    const failure = await page.evaluate(() => {
      const check = Reflect.get(window, "__tvCheckCaptureState")
      return typeof check === "function" ? check() : "capture guard lost its page"
    })
    if (failure) throw new Error("Unexpected capture UI: " + failure + ".")
  }
}
