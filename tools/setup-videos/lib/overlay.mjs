import { setTimeout as delay } from "node:timers/promises"

export const pause = delay

export function buildOverlayInitScript(config) {
  const id = "00000000-0000-0000-0000-000000000000"
  const replacements = [
    [config.tenantId, id], [config.subscriptionId, id], [config.tenantName, "Contoso"],
    [config.subscriptionName, "Contoso Subscription"], [config.userEmail, "admin@contoso.example"], [config.userDisplayName, "Contoso Admin"],
    ...(config.verifiedDomains ?? []).map(domain => [domain, "contoso.example"]),
    ...(config.domainPrefixes ?? []).map(prefix => [prefix, "contoso", true]),
  ].filter(([value]) => typeof value === "string" && value.trim()).sort((a, b) => b[0].length - a[0].length)
  return `(${installOverlay.toString()})(${JSON.stringify(replacements)}, ${config.maskGuids === true})`
}

function installOverlay(replacements, maskGuids = false) {
  if (window.__tvMaskInstalled) return
  window.__tvMaskInstalled = true

  const secretControls = [
    'input[type="password"]', 'input[autocomplete="one-time-code"]',
    'input[aria-label*="connection string" i]', 'textarea[aria-label*="connection string" i]',
    'input[aria-label="Key" i]', 'input:not([type="checkbox"])[aria-label*="account key" i]', 'input[aria-label*="access key" i]',
    'input[aria-label*="shared access signature" i]', 'textarea[aria-label*="shared access signature" i]',
    'input[title*="connection string" i]', 'textarea[title*="connection string" i]',
    'input[name*="connectionstring" i]', 'input[id*="connectionstring" i]',
    '[data-tv-secret]',
  ].join(",")
  const authPage = /(^|\.)(login\.microsoftonline\.com|login\.live\.com|login\.windows\.net|mysignins\.microsoft\.com)$/.test(location.hostname)
  const subscriptionAlias = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="145" height="22"><text y="15" fill="#202020" font-family="Segoe UI, sans-serif" font-size="14">Contoso Subscription</text></svg>')
  const style = document.createElement("style")
  style.textContent = `
    ${authPage ? "html { visibility: hidden !important; background: #101927 !important; }" : ""}
    .fxs-avatarmenu:not([data-tv-clean]) { filter: blur(12px) !important; }
    .fxs-avatarmenu-username:not([data-tv-clean]), .fxs-avatarmenu-tenant:not([data-tv-clean]),
    .fxs-avatarmenu [title]:not([data-tv-clean]) { visibility: hidden !important; }
    .fxs-avatarmenu [title]:not(.fxs-avatarmenu-username):not(.fxs-avatarmenu-tenant) { filter: blur(12px) !important; }
    .fxs-avatarmenu-tenant[data-tv-clean] { text-transform: uppercase; }
    ${secretControls} { color: transparent !important; text-shadow: none !important; filter: blur(12px) !important; }
    input[aria-label="Subscription" i], input[aria-label="Subscriptions" i], input[placeholder*="select a subscription" i] {
      -webkit-text-fill-color: transparent !important;
      caret-color: transparent !important;
      background-image: url("data:image/svg+xml,${subscriptionAlias}") !important;
      background-repeat: no-repeat !important;
      background-position: left 12px center !important;
    }
    html, html * { cursor: none !important; }
  `
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const aliases = new Map(replacements.map(([value, replacement]) => [value.toLowerCase(), replacement]))
  const safe = [...new Set(aliases.values())].sort((a, b) => b.length - a.length)
  const patterns = replacements.map(([value, , word]) => word ? `(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])` : escape(value))
  const pattern = new RegExp([...safe.map(escape), ...patterns].join("|"), "giu")
  const safeValues = new Set(safe.map(value => value.toLowerCase()))
  // Live captures show real object IDs; every GUID becomes the all-zero ID the leak scan allows.
  const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
  const scrubGuids = value => maskGuids ? value.replace(guid, "00000000-0000-0000-0000-000000000000") : value
  const scrub = value => scrubGuids(replacements.length
    ? value.replace(pattern, match => safeValues.has(match.toLowerCase()) ? match : aliases.get(match.toLowerCase()) ?? match)
    : value)
  const avatarRows = ".fxs-avatarmenu-username,.fxs-avatarmenu-tenant"
  const sensitiveLabel = /connection string|storage account key|access key|shared access signature|^\s*key(?:\s*[12])?\s*$/i

  function redactElement(element) {
    for (const attr of ["title", "aria-label"]) {
      const previous = element.getAttribute(attr)
      if (previous !== null && scrub(previous) !== previous) element.setAttribute(attr, scrub(previous))
    }
    if (element.matches(avatarRows)) {
      const identity = element.matches(".fxs-avatarmenu-username") ? "admin@contoso.example" : "CONTOSO"
      if (element.textContent !== identity) element.textContent = identity
      element.setAttribute("data-tv-clean", "")
    }
    if (!element.matches('input:not([type="checkbox"],[type="radio"]),textarea')) return
    const labels = [element.getAttribute("aria-label"), element.title, ...Array.from(element.labels ?? [], label => label.textContent)]
    if (labels.some(label => label && sensitiveLabel.test(label))) element.setAttribute("data-tv-secret", "")
    // A live recording's unrecorded preparation types real IDs into forms; it pauses input masking meanwhile.
    if (!window.__tvKeepInputs && !element.matches(secretControls) && scrub(element.value) !== element.value) {
      element.value = scrub(element.value)
    }
  }

  function visit(root) {
    if (root.nodeType === Node.TEXT_NODE) {
      if (root.parentElement?.closest("script,style,textarea") || !root.parentElement) return
      const value = scrub(root.data)
      if (value !== root.data) root.data = value
      return
    }
    if (root.nodeType !== Node.ELEMENT_NODE || root.closest("script,style")) return
    redactElement(root)
    let walker
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    } catch (error) {
      if (window !== window.top && window.origin === "null" && error instanceof DOMException && error.name === "SecurityError") return
      throw error
    }
    while (walker.nextNode()) {
      const node = walker.currentNode
      const element = node.nodeType === Node.ELEMENT_NODE
      if (element ? node.closest("script,style") : node.parentElement?.closest("script,style,textarea")) continue
      if (element) redactElement(node)
      else {
        const value = scrub(node.data)
        if (value !== node.data) node.data = value
      }
    }
  }

  const rootObserver = new MutationObserver(() => {
    if (document.documentElement && !style.isConnected) document.documentElement.append(style)
  })
  rootObserver.observe(document, { childList: true })
  if (document.documentElement) document.documentElement.append(style)
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") {
        for (const node of record.addedNodes) visit(node)
        const avatar = record.target.nodeType === Node.ELEMENT_NODE && record.target.closest(avatarRows)
        if (avatar) redactElement(avatar)
      } else if (record.type === "attributes") {
        redactElement(record.target)
      } else {
        visit(record.target)
        const avatar = record.target.parentElement?.closest(avatarRows)
        if (avatar) redactElement(avatar)
      }
    }
  })
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["value", "title", "aria-label"] })
  const sweep = () => {
    if (document.body) visit(document.body)
  }
  document.addEventListener("input", event => {
    if (event.target instanceof Element) redactElement(event.target)
  }, true)
  sweep()
  setInterval(sweep, 500)
  if (window !== window.top || authPage) return

  const visual = document.createElement("div")
  visual.setAttribute("aria-hidden", "true")
  visual.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647"
  const shadow = visual.attachShadow({ mode: "closed" })
  const presentation = document.createElement("style")
  presentation.textContent = `
    :host { font-family: system-ui, sans-serif; font-variant-numeric: tabular-nums; color: #fff; }
    .cursor { top:0;left:0;position:fixed;will-change:transform;filter:drop-shadow(0 1px 3px #0008); }
    .ring { position:absolute;width:40px;height:40px;border:3px solid #60a5fa;border-radius:50%;box-sizing:border-box; }
    .caption { position:absolute;bottom:32px;right:32px;max-width:380px;padding:17px 22px 19px;border:1px solid #ffffff36;border-radius:20px;
      background:#101927f2;box-shadow:0 12px 36px #0004;backdrop-filter:blur(16px); }
    .caption.center { right:50%;transform:translateX(50%); }
    .step { display:inline-block;color:#dbeafe;background:#244571;border-radius:999px;font-size:13px;font-weight:650;padding:4px 10px; }
    .title { margin-top:7px;font-size:22px;font-weight:700;line-height:1.2; }
    .detail { margin-top:5px;font-size:16px;line-height:1.35;color:#e0e9f8; }
    .card { position:absolute;inset:0;display:grid;place-items:center;text-align:center;
      background:radial-gradient(ellipse at 68% 32%,#18385e,#101927 62%,#09101e); }
    .card .title { font-size:64px;letter-spacing:-.04em;margin:19px 0 15px; }
    .card .detail { font-size:24px;max-width:720px;line-height:1.5;margin:0 auto; }
    .card .step { font-size:15px;letter-spacing:.09em;text-transform:uppercase; }
    [hidden] { display:none !important; }
  `
  shadow.append(presentation)
  const make = (cls, parent) => {
    const element = document.createElement("div")
    element.className = cls
    parent.append(element)
    return element
  }
  const caption = make("caption", shadow)
  const captionText = ["step", "title", "detail"].map(cls => make(cls, caption))
  const cursor = make("cursor", shadow)
  cursor.innerHTML = '<svg width="29" height="34" viewBox="0 0 29 34"><path d="M3 2 25 21l-10 .7 3.9 8.3-5.3 2.5L9.7 24 3 30Z" fill="#141e2e" stroke="white" stroke-width="2.4" stroke-linejoin="round"/></svg>'
  const card = make("card", shadow)
  const cardContent = make("card-content", card)
  const cardText = ["step", "title", "detail"].map(cls => make(cls, cardContent))
  caption.hidden = true
  card.hidden = true
  let x = window.innerWidth * 0.55
  let y = window.innerHeight * 0.27
  let motion
  const transform = (left, top) => `translate(${left - 3}px,${top - 2}px)`
  cursor.style.transform = transform(x, y)

  function setText(elements, values) {
    elements.forEach((element, index) => {
      element.textContent = scrub(values[index] ?? "")
      element.hidden = !values[index]
    })
  }
  window.__tvOverlay = {
    async moveTo(left, top, durationMs = 360) {
      const from = getComputedStyle(cursor).transform
      motion?.cancel()
      x = left
      y = top
      cursor.style.transform = transform(x, y)
      motion = cursor.animate([{ transform: from }, { transform: cursor.style.transform }], { duration: durationMs, easing: "cubic-bezier(.22,.75,.30,1)" })
      await motion.finished.catch(() => {})
    },
    clickEffect(left, top) {
      const ring = make("ring", shadow)
      ring.style.left = `${left - 20}px`
      ring.style.top = `${top - 20}px`
      const effect = ring.animate([{ transform: "scale(.35)", opacity: 1 }, { transform: "scale(1.65)", opacity: 0 }], { duration: 540, easing: "ease-out" })
      void effect.finished.then(() => ring.remove(), () => ring.remove())
    },
    setCaption({ step, title, detail, position }) {
      caption.hidden = !title
      caption.classList.toggle("center", position === "bottom-center")
      setText(captionText, [step, title, detail])
    },
    showCard({ eyebrow, title, subtitle }) {
      setText(cardText, [eyebrow, title, subtitle])
      card.hidden = false
    },
    hideCard() { card.hidden = true },
  }
  const mount = () => document.documentElement.append(visual)
  if (document.documentElement) mount()
  else document.addEventListener("DOMContentLoaded", mount, { once: true })
}

async function pointAt(page, locator, duration) {
  await locator.scrollIntoViewIfNeeded()
  const box = await locator.boundingBox()
  if (!box) throw new Error("The control has no visible bounding box.")
  // Playwright's boundingBox is already in top-frame viewport coordinates.
  const viewport = await page.evaluate(() => [innerWidth, innerHeight])
  const x = (Math.max(0, box.x) + Math.min(viewport[0], box.x + box.width)) / 2
  const y = (Math.max(0, box.y) + Math.min(viewport[1], box.y + box.height)) / 2
  await page.evaluate(({ x, y, duration }) => window.__tvOverlay.moveTo(x, y, duration), { x, y, duration })
  return { x, y, rect: { x: box.x, y: box.y, width: box.width, height: box.height } }
}

/**
 * `onArrive` runs once the cursor has reached the target, with the target's viewport rectangle
 * and the cursor point (both in page coordinates), just before the click lands.
 */
export async function smoothClick(page, locator, { duration = 340, before = 120, after = 380, timeout = 12_000, onArrive } = {}) {
  const { rect, ...point } = await pointAt(page, locator, duration)
  await pause(before)
  await onArrive?.({ rect, point })
  await page.evaluate(({ x, y }) => window.__tvOverlay.clickEffect(x, y), point)
  await locator.click({ timeout })
  await pause(after)
}

export async function smoothFill(page, locator, value, options = {}) {
  const { after = 450, ...clickOptions } = options
  await smoothClick(page, locator, { ...clickOptions, after: 100 })
  await locator.fill(value)
  await pause(after)
}

export async function smoothScrollTo(page, locator) {
  await locator.evaluate(element => element.scrollIntoView({ block: "center", behavior: "smooth" }))
  await pause(450)
  await pointAt(page, locator, 320)
}
