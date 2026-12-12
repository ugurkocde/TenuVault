import { createRequire } from "node:module"
import { setTimeout as delay } from "node:timers/promises"

/** @import { Locator, Page } from "playwright" */
/** @import { MaskAnchor, ReadyAnchor } from "../types.ts" */

const { smoothScrollTo } = /** @type {{
  smoothScrollTo: (page: Page, locator: Locator) => Promise<void>,
}} */ (createRequire(import.meta.url)("../lib/overlay.mjs"))

/** @type {MaskAnchor} */
export const sidebarTenantMask = {
  id: "sidebar-tenant-identity",
  selector: 'aside button[aria-label^="Switch tenant. Current:"] > span:nth-of-type(2)',
  required: true,
  padding: 3,
  reason: "Cover the tenant identity in the fixed desktop switcher.",
}

// These seconds come from the captured interaction, in addition to the editor hold.
export const VIEW_SECONDS = 9

/** @param {string} selector @returns {ReadyAnchor} */
export function ready(selector) {
  return { selector, timeoutMs: 16_000, dismissHover: true }
}

/** @param {Page} page @param {string} selector */
export async function holdView(page, selector) {
  const target = page.locator(selector).first()
  await target.waitFor({ state: "visible", timeout: 12_000 })
  await smoothScrollTo(page, target)
  await delay(VIEW_SECONDS * 1000)
}
