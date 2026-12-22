import { ADMIN_GROUP, RUN_TAG, SetupError, assertResourceGroupAbsent, confirmResourceGroup } from "./azure-env.mjs"
import { pause, smoothClick, smoothFill, smoothScrollTo } from "./overlay.mjs"
import { retry } from "./retry.mjs"

const role = (type, name) => frame => frame.getByRole(type, { name, exact: typeof name === "string" })
const named = name => frame => frame.getByLabel(name, { exact: typeof name === "string" })
const words = name => frame => frame.getByText(name, { exact: typeof name === "string" })
const placeholder = name => frame => frame.getByPlaceholder(name, { exact: typeof name === "string" })
const button = name => role("button", name)
const link = name => role("link", name)
const tab = name => role("tab", name)
const textbox = name => role("textbox", name)
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const reviewAndCreate = /^review\s*(?:\+|and)\s*create$/i
const subscription = /^subscriptions?$/i
const demoSubscription = /^Contoso Subscription(?:$|\s*\()/i

// Blades can live in the shell or nested frames. Use semantic selectors in the
// deepest active frames first and ignore detached, hidden and inert controls.
async function locate(page, candidates, { timeout = 30_000, enabled = false } = {}) {
  const end = Date.now() + timeout
  do {
    if (page.isClosed()) throw new SetupError("The Azure Portal recording window closed.")
    const frames = [...page.frames()].reverse()
    for (const selector of candidates) {
      for (const frame of frames) {
        const matches = await selector(frame).all().catch(() => [])
        for (const match of matches.reverse()) {
          if (!await match.isVisible().catch(() => false)) continue
          // isVisible on a child frame can be true even if its owner is hidden.
          if (!await match.boundingBox().catch(() => null)) continue
          if (!enabled || await match.isEnabled().catch(() => false)) return match
        }
      }
    }
    await pause(200)
  } while (Date.now() < end)
  return null
}

// `onArrive` sees every cursor click (see smoothClick). `captions: false` leaves the
// burned-in overlay captions off so an editor can add its own.
export function portalControls(page, { onArrive, captions = true } = {}) {
  async function find(label, options, ...candidates) {
    const locator = await locate(page, candidates, options)
    if (!locator) throw new SetupError(`Azure Portal could not find ${label}.`)
    return locator
  }
  const tap = (locator, options = {}) => smoothClick(page, locator, { ...options, onArrive })
  return {
    page,
    find,
    tap,
    onArrive,
    caption: async (step, title, detail) => {
      if (captions) await page.evaluate(data => window.__tvOverlay.setCaption(data), { step: `Step ${step} of 10`, title, detail, position: "bottom-right" })
    },
    // Portal lists re-render while results load, which detaches a matched element. Find it
    // again and retry before giving up.
    click: async (label, ...candidates) => {
      let tapping = false
      const retryable = error => tapping && !(error instanceof SetupError)
      try {
        await retry(async () => {
          tapping = false
          const locator = await find(label, { enabled: true }, ...candidates)
          tapping = true
          await tap(locator)
        }, { attempts: 3, delayMs: 800, retryable })
      } catch (error) {
        if (!retryable(error)) throw error
        await pause(800)
        throw new SetupError(`Azure Portal could not click ${label} (${error?.name ?? "error"}).`)
      }
    },
    fill: async (label, value, ...candidates) => {
      const locator = await find(label, { enabled: true }, ...candidates)
      try {
        await smoothFill(page, locator, value, { onArrive })
      } catch (error) {
        if (error instanceof SetupError) throw error
        throw new SetupError(`Azure Portal could not fill ${label} (${error?.name ?? "error"}).`)
      }
    },
    show: (label, ...candidates) => find(label, {}, ...candidates),
  }
}

async function openService(portal, name) {
  const exact = new RegExp(`^${escaped(name)}$`, "i")
  const serviceRoute = name === "Resource groups"
    ? /(?:\/resourcegroups(?:[/?]|$)|BrowseResourceGroups(?:[/?]|$)|resourceType\/[^/]*resourcegroups(?:[/?]|$))/i
    : /(?:StorageCenterBlade|StorageAccountsBrowse|(?:%2f|\/)StorageAccounts(?:[/?]|$))/i
  const direct = await locate(portal.page, [
    frame => frame.locator(`a[aria-label="${name}"]`),
    link(exact),
  ], { timeout: 1500, enabled: true })
  if (direct) {
    await portal.tap(direct)
  } else {
    const search = /search (resources|services)|search the portal/i
    await portal.fill("the global search field", name, role("combobox", search), role("searchbox", search), textbox(search), placeholder(search))
    const startsWith = new RegExp(`^\\s*${escaped(name)}(?:\\s|$)`, "i")
    const dropdownItem = frame => frame.locator('[role="listbox"] [role="option"], [role="listbox"] a, [role="menu"] [role="menuitem"], .fxs-menu-item, .azc-grid-cellContent a, [class*="search"] a').filter({ hasText: startsWith }).first()
    await portal.click(`the ${name} search result`, dropdownItem, role("option", startsWith), role("menuitem", startsWith))
  }
  await portal.page.waitForURL(url => serviceRoute.test(url.hash), { timeout: 20_000 }).catch(() => {
    throw new SetupError(`Azure Portal did not open the ${name} service route.`)
  })
}

async function createAction(portal) {
  await portal.click("Create", button(/^create(?: new)?$/i), link(/^create(?: new)?$/i))
}

async function waitForResourceGroupAccess(page, portal) {
  const create = [button(/^create(?: new)?$/i), link(/^create(?: new)?$/i)]
  const refresh = button("Refresh")
  const subscriptionNotice = words(/^refresh the portal to see your subscription\.?$/i)
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (page.isClosed()) throw new SetupError("The Azure Portal recording window closed.")
    if (new URL(page.url()).hash === "#home") await openService(portal, "Resource groups")
    if (await locate(page, create, { timeout: 3500, enabled: true })) return
    if (await locate(page, [subscriptionNotice], { timeout: 1000 })) {
      await portal.click("Refresh to load the demo subscription", refresh)
      await pause(2500)
    }
  }
  throw new SetupError("Azure Portal did not load the demo subscription for the recorder identity.")
}

async function wizardTab(portal, title) {
  await portal.click(`the ${title} tab`, tab(title), button(title), link(title))
}

async function choose(page, portal, label, valuePattern) {
  const control = await portal.find(`the ${label} dropdown`, { enabled: true }, role("combobox", label), named(label), button(label))
  const { tagName, displayValue } = await control.evaluate(element => ({
    tagName: element.tagName,
    displayValue: element instanceof HTMLInputElement
      ? element.value
      : element instanceof HTMLSelectElement
        ? element.selectedOptions[0]?.textContent
        : element.textContent,
  }))
  const currentValue = displayValue?.replace(/\uE70D/g, "").replace(/\s+/g, " ").trim()
  if (currentValue && valuePattern.test(currentValue)) {
    await smoothScrollTo(page, control)
    await pause(350)
    return
  }
  if (tagName === "SELECT") {
    await smoothScrollTo(page, control)
    const option = control.locator("option").filter({ hasText: valuePattern }).first()
    await option.waitFor({ state: "attached" })
    await control.selectOption(await option.evaluate(element => element.value))
    await pause(350)
  } else {
    await portal.tap(control)
    await portal.click(`the ${label} option`, role("option", valuePattern), role("menuitem", valuePattern), button(valuePattern), words(valuePattern))
  }
}

async function setChecked(page, portal, label, value, type = "checkbox") {
  const visibleLabel = frame => frame.locator("label").filter({ hasText: label })
  const candidates = [role(type, label), named(label), visibleLabel]
  if (type === "checkbox") candidates.push(role("switch", label))
  const control = await portal.find(`the ${label} control`, { enabled: true }, ...candidates)
  const checked = () => control.evaluate(element => {
    const input = element instanceof HTMLLabelElement ? element.control : element
    if (input instanceof HTMLInputElement && (input.type === "checkbox" || input.type === "radio")) return input.checked
    const state = element.getAttribute("aria-checked") ?? element.getAttribute("aria-pressed")
    return state === null ? null : state === "true"
  })
  const before = await checked()
  if (before === null) throw new SetupError(`Azure Portal did not expose the state of ${label}.`)
  if (before === value) {
    await smoothScrollTo(page, control)
  } else {
    await portal.tap(control)
    if (await checked() !== value) throw new SetupError(`Azure Portal did not apply the requested state for ${label}.`)
  }
}

async function selectStorageRadio(page, portal, value) {
  const label = await portal.show(`the ${value} setting`, words(value))
  const selected = () => label.evaluate((text, option) => {
    const input = text.closest("label")?.control
      ?? text.ownerDocument.querySelector(`input[type="radio"][value="${option}"]`)
    return input instanceof HTMLInputElement && input.checked
  }, value)
  if (await selected()) await smoothScrollTo(page, label)
  else await portal.tap(label)
  if (!await selected()) throw new SetupError(`Azure Portal did not select ${value}.`)
}

async function openResourceGroupCreate(page, portal) {
  await openService(portal, "Resource groups")
  await waitForResourceGroupAccess(page, portal)
  await createAction(portal)
  await portal.show("the resource group creation blade", role("heading", /create a? resource group/i), words(/^create (a )?resource group$/i))
}

async function submitResourceGroup(page, portal, ctx, region) {
  await choose(page, portal, subscription, demoSubscription)
  await portal.fill("the resource group name field", ctx.resourceGroupName, textbox(/^resource group( name)?$/i), named(/^resource group( name)?$/i))
  await choose(page, portal, /^region$/i, region)
  await wizardTab(portal, "Tags")
  // The portal appends a blank row as soon as the first tag name is entered.
  const firstTagField = label => frame => frame.getByRole("combobox", { name: label })
    .or(frame.getByRole("textbox", { name: label }))
    .or(frame.getByLabel(label))
    .or(frame.getByPlaceholder(label))
    .and(frame.locator("input:visible"))
    .first()
  await portal.fill("the resource group tag name", RUN_TAG, firstTagField(/^name$/i))
  await portal.fill("the resource group tag value", ctx.runId, firstTagField(/^value$/i))
  await portal.click("Review + create for the resource group", button(reviewAndCreate), tab(reviewAndCreate))
  await portal.show("the resource group ownership tag in the review", words(ctx.runId))
  await assertResourceGroupAbsent(ctx)
  ctx.resourceGroupCreateAttempted = true
  await createAction(portal)
}

async function awaitResourceGroup(ctx) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (await confirmResourceGroup(ctx).then(() => true, () => false)) return
    await pause(1000)
  }
  throw new SetupError("Azure did not confirm the tagged recording resource group.")
}

async function openStorageCreate(page, portal) {
  await portal.click("the Azure Portal Home breadcrumb", link("Home"), button("Home"))
  await page.waitForURL(url => url.hash === "#home", { timeout: 15_000 }).catch(() => {
    throw new SetupError("Azure Portal did not return to Home.")
  })
  await openService(portal, "Storage accounts")
  await createAction(portal)
}

async function fillStorageBasics(page, portal, ctx, accountName, region) {
  await portal.show("the storage account name", textbox(/storage account name/i), named(/storage account name/i))
  await choose(page, portal, subscription, demoSubscription)
  await choose(page, portal, /^resource group$/i, new RegExp(`^${escaped(ctx.resourceGroupName)}$`, "i"))
  await portal.fill("the storage account name field", accountName, textbox(/storage account name/i), named(/storage account name/i))
  await choose(page, portal, /^region$/i, region)
  await choose(page, portal, /^primary service\s*\*?$/i, /Azure Blob Storage/i)
  await pause(500)
  await selectStorageRadio(page, portal, "Standard")
  await choose(page, portal, /^redundancy\s*\*?$/i, /Locally[- ]redundant storage.*LRS/i)
  await pause(500)
}

async function fillStorageAdvanced(page, portal) {
  await wizardTab(portal, "Advanced")
  await setChecked(page, portal, /(?:enable |use )?hierarchical namespace/i, false)
  await selectStorageRadio(page, portal, "Hot")
  await pause(550)
}

async function showStorageNetworking(portal) {
  await wizardTab(portal, "Networking")
  const networkOptions = /^enable from (?:all networks|selected virtual networks and IP addresses)\b/i
  await portal.show("the Networking options", role("radio", networkOptions), words(networkOptions))
}

async function fillStorageDataProtection(page, portal) {
  await wizardTab(portal, "Data protection")
  await setChecked(page, portal, /enable soft delete for blobs|soft delete for blobs/i, true)
  await setChecked(page, portal, /enable soft delete for containers|soft delete for containers/i, true)
  for (const field of [/days to retain deleted blobs|blob retention|days to retain.*blob/i, /days to retain deleted containers|container retention|days to retain.*container/i]) {
    const input = frame => named(field)(frame).and(frame.locator("input"))
    await portal.fill("the seven-day retention field", "7", role("spinbutton", field), textbox(field), input)
  }
  await setChecked(page, portal, /(?:enable )?version.level immutability support/i, false)
  await pause(550)
}

async function fillStorageSecurity(page, portal) {
  await wizardTab(portal, "Security")
  await setChecked(page, portal, /require secure transfer/i, true)
  await setChecked(page, portal, /allow (enabling )?(blob )?anonymous access|allow blob public access/i, false)
  await setChecked(page, portal, /(?:enable|allow) storage account key access/i, false)
  await choose(page, portal, /minimum tls version|min tls version/i, /^(?:version\s+|tls\s*)?1\.2$/i)
  await pause(550)
}

// Returns the enabled Create button once Azure has validated the storage account.
async function reviewStorage(portal, ctx, accountName) {
  await portal.click("Review + create for the storage account", button(reviewAndCreate), tab(reviewAndCreate))
  const create = await portal.find("the validated storage account Create button", { timeout: 90_000, enabled: true }, button("Create"))
  await portal.show("the new storage account name in the review", words(accountName))
  await portal.show("the recording resource group in the review", words(ctx.resourceGroupName))
  await confirmResourceGroup(ctx)
  return create
}

function awaitStorageDeployment(portal) {
  return portal.find("Go to resource after deployment", { timeout: 480_000, enabled: true }, button("Go to resource"), link("Go to resource"))
}

async function openStorageResource(page, portal, ctx, accountName, resource) {
  await portal.tap(resource)
  await portal.show("the newly created storage account overview", role("heading", new RegExp(`^${accountName}(?:\\s|$)`, "i")), words(accountName))
  const expectedScope = `/subscriptions/${ctx.subscriptionId}/resourceGroups/${ctx.resourceGroupName}/providers/Microsoft.Storage/storageAccounts/${accountName}`
  await page.waitForFunction(scope => {
    const path = decodeURIComponent(location.hash).toLowerCase().split(/[|?]/, 1)[0]
    const resource = scope.toLowerCase()
    return path.endsWith(resource) || path.includes(resource + "/")
  }, expectedScope, { timeout: 20_000 }).catch(() => {
    throw new SetupError("The Azure Portal did not open the storage account in the recording resource group.")
  })
  await confirmResourceGroup(ctx)
}

async function createStorage(page, portal, ctx, accountName, region, mark, progress) {
  progress("01 · Open Storage accounts and create the dedicated resource group")
  await portal.caption(1, "Create a storage account", "Start with a dedicated resource group in the backup subscription.")
  await openResourceGroupCreate(page, portal)
  await submitResourceGroup(page, portal, ctx, region)
  await awaitResourceGroup(ctx)
  await openStorageCreate(page, portal)

  progress("02 · Fill the storage account Basics")
  await portal.caption(2, "Choose the account basics", "Choose Azure Blob Storage, Standard performance, and locally redundant storage.")
  await fillStorageBasics(page, portal, ctx, accountName, region)
  await mark("basics")

  progress("03 · Confirm the Advanced settings")
  await portal.caption(3, "Confirm Hot tier and hierarchy", "Keep Hot access tier enabled and hierarchical namespace off.")
  await fillStorageAdvanced(page, portal)
  await mark("advanced")

  progress("04 · Review Networking")
  await portal.caption(4, "Review networking", "If you restrict access by IP, allow the computers that run TenuVault.")
  await showStorageNetworking(portal)
  await pause(1700)
  await mark("networking")

  progress("05 · Configure seven-day soft delete")
  await portal.caption(5, "Enable soft delete", "Keep deleted blobs and containers recoverable for seven days.")
  await fillStorageDataProtection(page, portal)
  await mark("data-protection")

  progress("06 · Apply the Security settings")
  await portal.caption(6, "Secure the storage account", "Require HTTPS and TLS 1.2. Turn off anonymous access and shared keys.")
  await fillStorageSecurity(page, portal)
  await mark("security")

  progress("07 · Review, create, and wait for deployment")
  await portal.caption(7, "Review and deploy", "Review the settings, then create the storage account.")
  const create = await reviewStorage(portal, ctx, accountName)
  await mark("review-and-create")
  await portal.tap(create)
  const resource = await awaitStorageDeployment(portal)
  await pause(750)
  await mark("deployment-complete")
  await openStorageResource(page, portal, ctx, accountName, resource)
}

async function assignRole(page, portal, roleName) {
  await portal.click("the IAM Add menu", button("Add"), role("menuitem", "Add"))
  await portal.click("Add role assignment", role("menuitem", "Add role assignment"), button("Add role assignment"), link("Add role assignment"), words("Add role assignment"))
  const jobRoles = "Job function roles"
  const roleTab = await locate(page, [tab(jobRoles), button(jobRoles), link(jobRoles), words(jobRoles)], { timeout: 3500, enabled: true })
  if (roleTab && await roleTab.getAttribute("aria-selected") !== "true") await portal.tap(roleTab)
  const roleSearch = /^search(?:$| by role name\b| by name or description\b)/i
  await portal.fill("the role search field", roleName, textbox(roleSearch), placeholder(roleSearch), role("searchbox", roleSearch), role("combobox", roleSearch))
  const roleRow = frame => frame.getByRole("row").filter({ has: words(roleName)(frame) })
  await portal.click("the requested built-in role", roleRow, role("radio", roleName), words(roleName))
  await portal.click("Next to Members", button(/^next(?:\s*:\s*members)?$/i), tab("Members"))
  await portal.click("Select members", button(/^(?:\+\s*)?select members$/i), link(/^(?:\+\s*)?select members$/i), words(/^(?:\+\s*)?select members$/i))
  const memberSearch = /search by name|search for (a |an )?member|search members|^select members$|^search$/i
  await portal.fill("the Select members search input", ADMIN_GROUP, role("searchbox", memberSearch), textbox(memberSearch), placeholder(memberSearch))
  // The member picker searches as you type and redraws its results a moment later.
  await pause(1500)
  await portal.click("the TenuVault Intune Admins result", role("option", new RegExp(`^${ADMIN_GROUP}(?:\\s|$)`, "i")), words(ADMIN_GROUP))
  await portal.click("Select the Intune admin group", button("Select"))
  await portal.show("the selected Intune admin group", words(ADMIN_GROUP))
  const review = /^review\s*\+\s*assign$/i
  await portal.click("Review + assign", button(review), tab(review))
  // Where PIM is offered, the assignment must be active and permanent.
  const assignmentType = await locate(page, [role("radio", /^active$/i)], { timeout: 1500 })
  if (assignmentType) {
    await portal.tap(assignmentType)
    const permanent = await locate(page, [role("checkbox", /permanently assigned|permanent assignment/i)], { timeout: 1500 })
    if (permanent && !await permanent.isChecked()) await portal.tap(permanent)
    await portal.click("review the permanent role assignment", button(review), tab(review))
  }
  await portal.click("confirm the role assignment", button(review))
  await portal.show("the IAM Add toolbar after assignment", button("Add"), role("menuitem", "Add"))
}

function maskAssignmentRows(groupName) {
  const rows = 'tr, [role="row"]'
  const enabled = "data-tv-demo-assignment"
  const style = document.createElement("style")
  style.textContent = `:is(${rows}):not([${enabled}]):not(:has(th, [role="columnheader"])) { visibility: hidden !important; }`
  const update = () => {
    if (!document.documentElement) return
    if (!style.isConnected) document.documentElement.append(style)
    for (const row of document.querySelectorAll(rows)) {
      row.toggleAttribute(enabled, row.textContent.includes(groupName))
    }
  }
  const observer = new MutationObserver(update)
  observer.observe(document, { childList: true, subtree: true, characterData: true })
  update()
}

async function openIam(portal) {
  const iam = /^access control\s*\(iam\)$/i
  await portal.click("Access Control (IAM)", link(iam), button(iam), role("treeitem", iam), words(iam))
}

async function assignStorageRoles(page, portal) {
  await assignRole(page, portal, "Storage Blob Data Contributor")
  await assignRole(page, portal, "Reader")
  // The unfiltered table can briefly display inherited users and service principals.
  await page.addInitScript(maskAssignmentRows, ADMIN_GROUP)
  await Promise.all(page.frames().map(frame => frame.evaluate(maskAssignmentRows, ADMIN_GROUP)))
  await portal.click("the Role assignments list", tab("Role assignments"), button("Role assignments"), link("Role assignments"))
  const assignmentsSearch = /search by (name|principal)|search role assignments/i
  const filter = await locate(page, [textbox(assignmentsSearch), role("searchbox", assignmentsSearch), placeholder(assignmentsSearch)], { timeout: 2500, enabled: true })
  if (filter) await smoothFill(page, filter, ADMIN_GROUP, { onArrive: portal.onArrive })
  const assignment = name => frame => frame.getByRole("row").filter({ hasText: ADMIN_GROUP }).filter({ has: frame.getByText(name, { exact: true }) })
  await portal.show("the Storage Blob Data Contributor assignment for the Intune group", assignment("Storage Blob Data Contributor"))
  await portal.show("the Reader assignment for the Intune group", assignment("Reader"))
  await pause(650)
}

export async function recordPortalStorage(page, { ctx, accountName, region, mark, progress }) {
  const portal = portalControls(page)
  await createStorage(page, portal, ctx, accountName, region, mark, progress)

  progress("08 · Assign Storage Blob Data Contributor and Reader")
  await portal.caption(8, "Grant access to the admin group", "Assign Storage Blob Data Contributor and Reader on this storage account.")
  await openIam(portal)
  await assignStorageRoles(page, portal)
  await mark("role-assignments")

  progress("09 · Open the Containers blade")
  await portal.caption(9, "Find the backup containers", "TenuVault creates intune-backups and audit-logs on first use.")
  const containers = [link("Containers"), button("Containers"), role("treeitem", "Containers"), words("Containers")]
  if (!await locate(page, containers, { timeout: 1500, enabled: true })) {
    const dataStorage = "Data storage"
    await portal.click("the Data storage navigation group", button(dataStorage), role("treeitem", dataStorage), link(dataStorage), words(dataStorage))
  }
  await portal.click("Containers under Data storage", ...containers)
  await portal.show("the Containers blade", role("heading", /containers/i), button(/^\+?\s*(container|add container)$/i), words(/no containers to display/i))
  await pause(1800)
  await mark("containers")
}

/**
 * The FV-01 engine capture splits the same Portal workflow into scenario steps. Each
 * `prepare` holds navigation and Azure waits that the edit cuts, and each `perform`
 * holds the on-screen work. Captions come from the editor, not the overlay.
 */
export function portalStoragePhases(page, { ctx, accountName, region, onArrive }) {
  const portal = portalControls(page, { onArrive, captions: false })
  let create
  return {
    resourceGroup: {
      prepare: () => openResourceGroupCreate(page, portal),
      perform: () => submitResourceGroup(page, portal, ctx, region),
    },
    basics: {
      prepare: async () => {
        await awaitResourceGroup(ctx)
        await openStorageCreate(page, portal)
        await portal.show("the storage account name", textbox(/storage account name/i), named(/storage account name/i))
      },
      perform: () => fillStorageBasics(page, portal, ctx, accountName, region),
    },
    security: {
      perform: async () => {
        await fillStorageAdvanced(page, portal)
        await fillStorageDataProtection(page, portal)
        await fillStorageSecurity(page, portal)
      },
    },
    review: {
      prepare: async () => { create = await reviewStorage(portal, ctx, accountName) },
      perform: async () => {
        if (!create) throw new SetupError("The storage account review did not finish.")
        await pause(2500)
        await portal.tap(create)
        await pause(1500)
      },
    },
    roles: {
      prepare: async () => {
        const resource = await awaitStorageDeployment(portal)
        await openStorageResource(page, portal, ctx, accountName, resource)
        await openIam(portal)
        await portal.show("the IAM Role assignments tab", tab("Role assignments"), button("Role assignments"), link("Role assignments"), words("Role assignments"))
      },
      perform: () => assignStorageRoles(page, portal),
    },
  }
}
