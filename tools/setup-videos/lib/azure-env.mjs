import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { scanTextForLeaks } from "./redaction.mjs"

export const ADMIN_GROUP = "TenuVault Intune Admins"
export const RUN_TAG = "tenuvault-recording-run"
const GRAPH = "https://graph.microsoft.com/beta"
const ARM = "https://management.azure.com"
const CONTRIBUTOR = "b24988ac-6180-42a0-ab88-20f7382dd24c"
const RBAC_ADMIN = "f58310d9-a9f6-439a-9e8d-f62e7b41a168"
const STORAGE_BLOB_DATA_CONTRIBUTOR = "ba92f5b4-2d11-453d-a403-e96b0029c9fe"
const READER = "acdd72a7-3385-48ef-bd42-f606fba81ae7"
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export class SetupError extends Error {}

export function findCaptureLeaks(text, maskTargets) {
  const findings = new Set()
  const lower = text.toLowerCase()
  const { tenantId, subscriptionId, tenantName, subscriptionName, userEmail, verifiedDomains = [], domainPrefixes = [] } = maskTargets
  for (const value of [tenantId, subscriptionId, tenantName, subscriptionName, userEmail, ...verifiedDomains]) {
    const target = value?.trim().toLowerCase()
    if (target?.length >= 4 && lower.includes(target)) findings.add("mask-target")
  }
  for (const value of domainPrefixes) {
    const prefix = value.trim().toLowerCase()
    if (prefix.length < 4) continue
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u").test(lower)) findings.add("domain-prefix")
  }
  for (const { kind } of scanTextForLeaks(text).findings) {
    if (["email", "secret", "metadata"].includes(kind)) findings.add(kind)
  }
  return [...findings]
}

export function recorderRoleAssignments(subscriptionId, principalId, groupId) {
  if (typeof groupId !== "string" || !UUID.test(groupId)) throw new SetupError("The Intune admin group ID is invalid.")
  const authorization = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization`
  const roleIds = `{${STORAGE_BLOB_DATA_CONTRIBUTOR}, ${READER}}`
  const condition = [["write", "Request"], ["delete", "Resource"]].map(([action, source]) =>
    `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/${action}'})) OR (`
    + `@${source}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals ${roleIds} AND `
    + `@${source}[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${groupId}}))`
  ).join(" AND ")
  return [CONTRIBUTOR, RBAC_ADMIN].map(role => ({
    id: `${authorization}/roleAssignments/${randomUUID()}`,
    body: { properties: {
      roleDefinitionId: `${authorization}/roleDefinitions/${role}`,
      principalId, principalType: "User",
      ...(role === RBAC_ADMIN ? { condition, conditionVersion: "2.0" } : {}),
    } },
  }))
}

export function childEnvironment(overrides = {}) {
  const env = { ...process.env, ...overrides }
  for (const key of Object.keys(env)) {
    if (/^(AZURE_PORTAL_|PWDEBUG$|DEBUG$|DEBUG_FILE$|NODE_DEBUG$|FFREPORT$|SSLKEYLOGFILE$|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key]
  }
  return env
}

function az(label, args, { body, missing = false, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    // Azure CLI expands @- from stdin. Keep request bodies out of the
    // process arguments, including the temporary user's password profile.
    const cliArgs = [...args, "--only-show-errors", "--output", "json", ...(body ? ["--body", "@-"] : [])]
    const command = spawn("az", cliArgs, {
      stdio: [body ? "pipe" : "ignore", "pipe", "pipe"],
      env: childEnvironment({ AZURE_LOGGING_ENABLE_LOG_FILE: "false", AZURE_CORE_COLLECT_TELEMETRY: "no" }),
      signal: AbortSignal.timeout(timeout),
      detached: true,
    })
    let stdout = ""
    let stderr = ""
    command.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk })
    command.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk })
    command.on("error", error => reject(new SetupError(`${label} failed (${error.code === "ENOENT" ? "az unavailable" : "process error or timeout"}).`)))
    command.on("close", code => {
      if (code !== 0) {
        if (missing && /\b(?:ResourceGroupNotFound|ResourceNotFound|Request_ResourceNotFound|RoleAssignmentNotFound|HTTP 404|404 Client Error)\b/i.test(stderr)) return resolve(null)
        const reason = /authorizationfailed|insufficient privileges|forbidden|\b403\b/i.test(stderr) ? "access denied"
          : /az login|unauthorized|\b401\b/i.test(stderr) ? "authentication required" : "Azure CLI returned an error"
        return reject(new SetupError(`${label} failed (${reason}).`))
      }
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : undefined)
      } catch {
        reject(new SetupError(`${label} returned invalid JSON.`))
      }
    })
    if (body) {
      command.stdin.on("error", () => {})
      command.stdin.end(JSON.stringify(body))
    }
  })
}

function graph(ctx, label, method, path, options) {
  const url = new URL(path.startsWith("https:") ? path : GRAPH + path)
  if (url.origin !== new URL(GRAPH).origin || !url.pathname.startsWith("/beta/")) throw new SetupError("Unexpected Microsoft Graph URL.")
  return az(label, ["rest", "--method", method, "--url", url.href, "--subscription", ctx.subscriptionId], options)
}

async function listGraph(ctx, label, path, query) {
  const values = []
  const seen = new Set()
  let next = `${path}?${new URLSearchParams(query)}`
  while (next) {
    if (seen.has(next)) throw new SetupError(`${label} repeated a page.`)
    seen.add(next)
    const page = await graph(ctx, label, "get", next)
    if (!Array.isArray(page?.value)) throw new SetupError(`${label} returned an unexpected response.`)
    values.push(...page.value)
    next = page["@odata.nextLink"]
  }
  return values
}

export async function inspectAzure(resourceGroupName) {
  const account = await az("Read active Azure account", ["account", "show"])
  if (!UUID.test(account?.id) || !UUID.test(account?.tenantId) || !account.name || account.state !== "Enabled") throw new SetupError("Select an enabled Azure subscription before running the recorder.")
  const tenantId = account.tenantId.toLowerCase()
  if (process.env.AZURE_FORBID_TENANT_ID?.trim().toLowerCase() === tenantId) throw new SetupError("The active tenant is forbidden.")
  const expected = process.env.AZURE_DEV_TENANT_ID?.trim().toLowerCase()
  if (!UUID.test(expected ?? "")) throw new SetupError("Set AZURE_DEV_TENANT_ID to the development tenant ID.")
  if (expected !== tenantId) throw new SetupError("The active tenant differs from AZURE_DEV_TENANT_ID.")

  const ctx = { tenantId, subscriptionId: account.id, resourceGroupName, runId: randomUUID(), credentials: {}, createdResourceGroup: false }
  const organizations = await listGraph(ctx, "Read tenant organization", "/organization", { $select: "id,displayName,verifiedDomains" })
  const organization = organizations.find(item => item.id?.toLowerCase() === tenantId)
  const domains = organization?.verifiedDomains
  if (!organization?.displayName || !Array.isArray(domains) || !domains.every(item => typeof item.name === "string")) {
    throw new SetupError("Microsoft Graph did not return the active tenant and its verified domains.")
  }
  ctx.initialDomain = domains.find(domain => domain.isInitial && domain.name.toLowerCase().endsWith(".onmicrosoft.com"))?.name
  ctx.maskTargets = {
    tenantId, tenantName: organization.displayName, subscriptionId: account.id, subscriptionName: account.name,
    verifiedDomains: domains.map(domain => domain.name),
    domainPrefixes: domains.flatMap(domain => domain.name.toLowerCase().endsWith(".onmicrosoft.com") ? [domain.name.split(".")[0]] : []),
  }
  return ctx
}

export async function resolveAzureRegion(ctx, location) {
  const response = await az("List available Azure regions", [
    "rest", "--method", "get", "--url", `${ARM}/subscriptions/${ctx.subscriptionId}/locations?api-version=2022-12-01`,
    "--subscription", ctx.subscriptionId,
  ])
  const regions = Array.isArray(response?.value) ? response.value : []
  const region = regions.find(item => item.name === location)
  if (!region?.displayName) throw new SetupError("The requested Azure region is unavailable in the active subscription.")
  return region
}

export async function assertResourceGroupAbsent(ctx) {
  const exists = await az("Check resource group availability", ["group", "exists", "--name", ctx.resourceGroupName, "--subscription", ctx.subscriptionId])
  if (exists !== false) throw new SetupError("The requested resource group already exists or could not be verified as available.")
}

export async function provisionDemoContext(ctx) {
  const [username, password, totpSecret] = ["AZURE_PORTAL_USERNAME", "AZURE_PORTAL_PASSWORD", "AZURE_PORTAL_TOTP_SECRET"].map(key => process.env[key])
  if ([username, password, totpSecret].some(Boolean) && ![username, password, totpSecret].every(Boolean)) throw new SetupError("Supply all three AZURE_PORTAL credentials together.")
  if (!username && !ctx.initialDomain) throw new SetupError("The dev tenant has no initial onmicrosoft.com domain.")

  let user
  if (username) {
    user = await graph(ctx, "Check supplied recorder identity", "get", `/users/${encodeURIComponent(username)}?$select=id,displayName,userPrincipalName`)
    if (!UUID.test(user?.id) || user.userPrincipalName?.toLowerCase() !== username.toLowerCase() || !user.displayName) throw new SetupError("The supplied recorder identity could not be matched to the dev tenant.")
    ctx.credentials = { username, password, totpSecret }
  }
  const candidates = await listGraph(ctx, "Find the Intune admin group", "/groups", {
    $filter: `displayName eq '${ADMIN_GROUP}'`, $select: "id,displayName,securityEnabled,mailEnabled",
  })
  if (candidates.length > 1 || (candidates.length && (!candidates[0].securityEnabled || candidates[0].mailEnabled))) {
    throw new SetupError("The Intune admin group name is ambiguous or already belongs to a different group type.")
  }
  let group = candidates[0]
  if (!group) {
    group = await graph(ctx, "Create the Intune admin group", "post", "/groups", { body: {
      displayName: ADMIN_GROUP, mailEnabled: false, securityEnabled: true, mailNickname: `tv-video-${randomBytes(6).toString("hex")}`,
    } })
    ctx.createdGroup = true
  }
  if (!UUID.test(group?.id)) throw new SetupError("The Intune admin group ID was missing.")
  ctx.groupId = group.id

  if (!username) {
    const userPrincipalName = `tv-video-demo-${randomBytes(8).toString("hex")}@${ctx.initialDomain}`
    const displayName = "TenuVault Demo Admin"
    const generatedPassword = `Aa1!${randomBytes(36).toString("base64url")}`
    user = await graph(ctx, "Create the temporary recorder user", "post", "/users", { body: {
      accountEnabled: true, userPrincipalName, displayName, mailNickname: userPrincipalName.split("@")[0],
      passwordProfile: { password: generatedPassword, forceChangePasswordNextSignIn: false },
    } })
    if (!UUID.test(user?.id)) throw new SetupError("The created recorder user ID was missing.")
    ctx.createdUserId = user.id
    ctx.credentials = { username: userPrincipalName, password: generatedPassword }
    await graph(ctx, "Add the temporary user to the Intune admin group", "post", `/groups/${ctx.groupId}/members/$ref`, { body: {
      "@odata.id": `${GRAPH}/directoryObjects/${ctx.createdUserId}`,
    } })
    ctx.roleAssignmentIds = []
    for (const { id, body } of recorderRoleAssignments(ctx.subscriptionId, ctx.createdUserId, ctx.groupId)) {
      ctx.roleAssignmentIds.push(id)
      await az("Assign temporary subscription roles", [
        "rest", "--method", "put", "--url", roleAssignmentUrl(id), "--subscription", ctx.subscriptionId,
      ], { body })
    }
    await delay(10_000)
    user = { displayName }
  }
  ctx.maskTargets.userEmail = ctx.credentials.username
  ctx.maskTargets.userDisplayName = user.displayName
  return ctx
}

function roleAssignmentUrl(id) {
  return `${ARM}${id}?api-version=2022-04-01`
}

async function findResourceGroup(ctx) {
  return az("Inspect the recording resource group", ["group", "show", "--name", ctx.resourceGroupName, "--subscription", ctx.subscriptionId], { missing: true })
}

function ownsResourceGroup(ctx, group) {
  const expected = `/subscriptions/${ctx.subscriptionId}/resourceGroups/${ctx.resourceGroupName}`
  return group?.id?.toLowerCase() === expected.toLowerCase() && group.tags?.[RUN_TAG] === ctx.runId
}

export async function confirmResourceGroup(ctx) {
  if (!ownsResourceGroup(ctx, await findResourceGroup(ctx))) throw new SetupError("The recording resource group's ownership tag could not be verified.")
  ctx.createdResourceGroup = true
}

export async function verifyStorageAccount(rgName, storageAccountName, groupId, subscriptionId) {
  const flags = ["--resource-group", rgName, "--subscription", subscriptionId]
  const [account, blob] = await Promise.all([
    az("Read storage account configuration", ["storage", "account", "show", "--name", storageAccountName, ...flags]),
    az("Read blob service retention", ["storage", "account", "blob-service-properties", "show", "--account-name", storageAccountName, ...flags]),
  ])
  const roles = await az("Read storage role assignments", ["role", "assignment", "list", "--scope", account.id, "--subscription", subscriptionId, "--fill-principal-name", "false"])
  const hasRole = name => roles.some(role => role.principalId?.toLowerCase() === groupId.toLowerCase() &&
    role.scope?.toLowerCase() === account.id.toLowerCase() && role.roleDefinitionName === name)
  const checks = {
    StorageV2: account.kind === "StorageV2",
    "Hot tier": account.accessTier === "Hot",
    Standard_LRS: account.sku?.name === "Standard_LRS",
    "HTTPS only": account.enableHttpsTrafficOnly === true,
    "TLS 1.2": account.minimumTlsVersion === "TLS1_2",
    "Anonymous blob access off": account.allowBlobPublicAccess === false,
    "Shared key access off": account.allowSharedKeyAccess === false,
    "Hierarchical namespace off": account.isHnsEnabled !== true,
    "Blob soft delete for seven days": blob.deleteRetentionPolicy?.enabled === true && blob.deleteRetentionPolicy.days === 7,
    "Container soft delete for seven days": blob.containerDeleteRetentionPolicy?.enabled === true && blob.containerDeleteRetentionPolicy.days === 7,
    "Version-level immutability off": account.immutableStorageWithVersioning?.enabled !== true,
    "Storage Blob Data Contributor": hasRole("Storage Blob Data Contributor"),
    Reader: hasRole("Reader"),
  }
  const failures = Object.keys(checks).filter(key => !checks[key])
  if (failures.length) throw new SetupError(`Azure verification failed for ${failures.join(", ")}.`)
  return checks
}

export function tryCreateContainer(ctx, storageAccountName) {
  return az("Try the Azure container check", ["storage", "container", "create", "--name", "intune-backups", "--account-name", storageAccountName,
    "--auth-mode", "login", "--subscription", ctx.subscriptionId], { timeout: 15_000 }).then(() => true, () => false)
}

export async function cleanupDemoContext(ctx) {
  const errors = []
  const attempt = async (label, action) => {
    try { await action() } catch { errors.push(label) }
  }
  if (ctx.resourceGroupCreateAttempted && !ctx.createdResourceGroup) {
    await attempt("verify a partially completed resource group creation", async () => {
      for (let poll = 0; poll < 6; poll++) {
        const group = await findResourceGroup(ctx)
        if (ownsResourceGroup(ctx, group)) {
          ctx.createdResourceGroup = true
          return
        }
        if (group) throw new SetupError("Resource group ownership did not match.")
        if (poll < 5) await delay(2000)
      }
    })
  }
  if (ctx.createdResourceGroup && !ctx.keepResourceGroup) {
    await attempt("delete the recording resource group", async () => {
      const group = await findResourceGroup(ctx)
      if (!group) return
      if (!ownsResourceGroup(ctx, group)) throw new SetupError("Resource group ownership changed.")
      await az("Delete the recording resource group", ["group", "delete", "--name", ctx.resourceGroupName, "--subscription", ctx.subscriptionId, "--yes"],
        { missing: true, timeout: 900_000 })
    })
  }
  for (const id of ctx.roleAssignmentIds ?? []) {
    await attempt("remove a temporary subscription role", () => az("Remove a temporary subscription role", [
      "rest", "--method", "delete", "--url", roleAssignmentUrl(id), "--subscription", ctx.subscriptionId,
    ], { missing: true }))
  }
  if (ctx.createdUserId) {
    await attempt("delete the temporary recorder user", () => graph(ctx, "Delete the temporary recorder user", "delete", `/users/${ctx.createdUserId}`, { missing: true }))
  }
  if (errors.length) throw new SetupError(`Cleanup could not ${errors.join(", ")}. Check the dev tenant before rerunning.`)
}
