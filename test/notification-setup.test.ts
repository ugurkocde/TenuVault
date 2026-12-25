import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", ...(process.env.HOME ? [`${process.env.HOME}/.local/bin/pwsh`] : [])].find((candidate) => existsSync(candidate))
import { buildSetupAlerts, parseWatcherSetup, setupState, setupWatchNeeds, watcherSetupCommand, webhookTemplateValues } from "../src/shared/notifications/setup"

const TENANT = "11111111-1111-4111-8111-111111111111"

describe("the recommended setup alerts", () => {
  it("builds backup problems, risky changes and Conditional Access alerts from the default choices", () => {
    const alerts = buildSetupAlerts({ backups: true, riskyChanges: true, conditionalAccess: true })
    expect(alerts.map((alert) => alert.title)).toEqual([
      "Backup and restore problems",
      "Deletions and removed assignments",
      "Conditional Access changes",
      "Expiring credentials",
    ])
    expect(alerts[0]).toMatchObject({
      eventTypes: ["backup.failed", "backup.warning", "backup.missed", "restore.failed", "restore.partial"],
      minSeverity: "info",
      delivery: "digest",
      conditions: null,
    })
    // Successful backups are noise and stay out of the one-click setup.
    expect(alerts[0]!.eventTypes).not.toContain("backup.succeeded")
    expect(alerts[1]).toMatchObject({
      eventTypes: ["intune.change", "entra.change"],
      delivery: "each",
      conditions: { changeTypes: ["deleted", "unassigned"] },
    })
    expect(alerts[2]).toMatchObject({ eventTypes: ["entra.change"], delivery: "each", conditions: null })
  })

  it("always adds expiring credentials and adds a stale watcher alert for Azure deployment", () => {
    expect(buildSetupAlerts({ backups: true, riskyChanges: false, conditionalAccess: false }).map((alert) => alert.title)).toEqual(["Backup and restore problems", "Expiring credentials"])
    const noOptionalGroups = { backups: false, riskyChanges: false, conditionalAccess: false }
    expect(buildSetupAlerts(noOptionalGroups).flatMap((alert) => alert.eventTypes)).toEqual(["credential.expiring"])
    expect(buildSetupAlerts(noOptionalGroups, true).flatMap((alert) => alert.eventTypes)).toEqual(["credential.expiring", "watcher.stale"])
    expect(setupWatchNeeds({ backups: true, riskyChanges: false, conditionalAccess: false })).toEqual({ intune: false, conditionalAccess: false })
    expect(setupWatchNeeds({ backups: false, riskyChanges: true, conditionalAccess: false })).toEqual({ intune: true, conditionalAccess: true })
    expect(setupWatchNeeds({ backups: false, riskyChanges: false, conditionalAccess: true })).toEqual({ intune: false, conditionalAccess: true })
  })
})

describe("setup state", () => {
  const channel = { id: "c1", enabled: true }
  const rule = { enabled: true, channelIds: ["c1"], eventTypes: ["backup.failed"] }

  it("reports a fresh tenant as not set up, with the missing steps in order", () => {
    const state = setupState({ channels: [], rules: [], auditWatch: null })
    expect(state.complete).toBe(false)
    expect(state.hasDestination).toBe(false)
    expect(state.hasWorkingAlert).toBe(false)
    expect(state.missing).toEqual(["destination", "alert"])
  })

  it("needs an enabled alert that sends to an enabled channel, not just records", () => {
    expect(setupState({ channels: [{ ...channel, enabled: false }], rules: [rule], auditWatch: null }).hasWorkingAlert).toBe(false)
    expect(setupState({ channels: [channel], rules: [{ ...rule, enabled: false }], auditWatch: null }).hasWorkingAlert).toBe(false)
    expect(setupState({ channels: [channel], rules: [{ ...rule, channelIds: ["gone"] }], auditWatch: null }).hasWorkingAlert).toBe(false)
    const done = setupState({ channels: [channel], rules: [rule], auditWatch: null })
    expect(done.hasWorkingAlert).toBe(true)
    expect(done.complete).toBe(true)
    expect(done.missing).toEqual([])
  })

  it.each(["intune.change", "intune.massChange"])("reports Intune watching for a working %s alert", (eventType) => {
    const changeRule = { enabled: true, channelIds: ["c1"], eventTypes: [eventType] }
    const state = setupState({ channels: [channel], rules: [changeRule], auditWatch: { enabled: false, conditionalAccess: { enabled: true }, externalWatcher: false } })
    expect(state.watching).toEqual({ intune: false, conditionalAccess: null })
    expect(state.missing).toEqual(["intune-watching"])
    expect(state.complete).toBe(false)
    // An Azure watcher that owns the tenant counts as watching, whoever polls.
    const azure = setupState({ channels: [channel], rules: [changeRule], auditWatch: { enabled: false, conditionalAccess: { enabled: false }, externalWatcher: true } })
    expect(azure.watching.intune).toBe(true)
    expect(azure.azureWatcher).toBe(true)
    expect(azure.complete).toBe(true)
  })
})

describe("the Azure watcher setup command", () => {
  it("fills in everything the app already knows and asks for the failure alert", () => {
    const command = watcherSetupCommand({
      tenantId: TENANT,
      storageAccount: "tvbkp1234567890ab",
      resourceGroup: "rg-tenuvault-backups",
      location: "westeurope",
      subscriptionId: "22222222-2222-4222-8222-222222222222",
      alertEmail: "ops@contoso.com",
      includeConditionalAccess: true,
    })
    expect(command).toBe(
      `./New-TenuVaultNotificationWatcher.ps1 -TenantId ${TENANT} -StorageAccountName tvbkp1234567890ab -ResourceGroupName rg-tenuvault-backups -Location westeurope -SubscriptionId 22222222-2222-4222-8222-222222222222 -AlertEmail ops@contoso.com -GrantGraphRoles -IncludeConditionalAccess`,
    )
  })

  it("leaves a visible placeholder instead of guessing a failure-alert address, and never carries a secret", () => {
    const command = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false })
    expect(command).toContain("-AlertEmail '<failure-alert-email>'")
    expect(command).not.toContain("-IncludeConditionalAccess")
    expect(command).not.toContain("Webhook")
    expect(command).not.toContain("Teams")
  })

  it("quotes values that need it for PowerShell", () => {
    const command = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", resourceGroup: "rg o'brien", includeConditionalAccess: false })
    expect(command).toContain(`-ResourceGroupName 'rg o''brien'`)
  })

  it("cannot be broken out of by a curly quote, which PowerShell also treats as a delimiter", () => {
    const curly = "\u2019"
    const command = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", resourceGroup: `rg${curly};Write-Output(42);#`, includeConditionalAccess: false })
    expect(command).not.toContain(curly)
    expect(command).toContain(`-ResourceGroupName 'rg'';Write-Output(42);#'`)
    // A crafted address never reaches the command at all; the placeholder takes its place.
    const mail = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", alertEmail: `ops@example.com${curly};Write-Output(42);#`, includeConditionalAccess: false })
    expect(mail).toContain("-AlertEmail '<failure-alert-email>'")
    expect(mail).not.toContain("Write-Output")
  })

  it("carries the watcher's own destination as a quoted placeholder, never a secret", () => {
    expect(watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false, destination: "teams" })).toContain("-TeamsWebhookUrl '<teams-workflows-url>'")
    expect(watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false, destination: "webhook" })).toContain("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password)")
    // The watcher sends like the chosen channel, whose secret is never on the command.
    const webhook = (channel: Parameters<typeof watcherSetupCommand>[0]["webhook"]) => /-WebhookUrl.*(?= -GrantGraphRoles)/.exec(watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false, destination: "webhook", webhook: channel })!)![0]
    expect(webhook({ preset: "splunk-raw", format: "cef", headerName: "Authorization", hasSecret: true })).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password) -WebhookPreset splunk-raw -WebhookFormat cef")
    expect(webhook({ preset: "sumo", format: "flat-json", hasSecret: false })).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookPreset sumo -WebhookFormat flat-json")
    expect(webhook({ headerName: "X-Key", hasSecret: true })).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password) -WebhookHeaderName 'X-Key'")
    expect(webhook({ headerName: "X-Key", hasSecret: true, signRequests: true })).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password)")
    expect(webhook({ hasSecret: false })).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ''")
    // The portal gets every value spelled out, because an empty format means Flat JSON for a log platform.
    expect(webhookTemplateValues({ preset: "splunk-raw", format: "envelope-v1", headerName: "Authorization", hasSecret: true })).toBe("webhookPreset = splunk-raw, webhookFormat = envelope-v1")
    expect(webhookTemplateValues({ format: "cef", headerName: "X-Key", hasSecret: true, signRequests: true })).toBe("webhookPreset = generic, webhookFormat = cef")
    expect(webhookTemplateValues({ headerName: "X-Key", hasSecret: true })).toBe("webhookPreset = generic, webhookFormat = envelope-v1, webhookHeaderName = X-Key")
    // The failure-alert address and where watcher mail goes are different addresses.
    const mail = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", alertEmail: "azure-admin@contoso.com", mailRecipient: "ops@contoso.com", includeConditionalAccess: false, destination: "email" })
    expect(mail).toContain("-AlertEmail azure-admin@contoso.com")
    expect(mail).toContain("-IncludeMailSend -MailSender '<sender-mailbox>' -MailRecipients ops@contoso.com")
  })

  it.each(["X_Key", "X".repeat(65), "Host"])("refuses an invalid webhook header name in both setup paths (%s)", (headerName) => {
    const webhook = { hasSecret: true, headerName }
    expect(watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false, destination: "webhook", webhook })).toBeNull()
    expect(webhookTemplateValues(webhook)).toBeNull()
  })

  it.runIf(Boolean(pwsh))("parses as exactly one PowerShell statement, payloads and filled placeholders included", () => {
    const curly = "\u2019"
    const command = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", resourceGroup: `rg${curly};Write-Output(42);#`, includeConditionalAccess: true, destination: "teams" })!
      .replace("<teams-workflows-url>", "https://example.com/workflows/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=abc")
    const dir = mkdtempSync(join(tmpdir(), "tv-setup-parse-"))
    const file = join(dir, "command.ps1")
    writeFileSync(file, command)
    const out = execFileSync(pwsh!, ["-NoProfile", "-Command", `$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$t,[ref]$e);Write-Output "$($a.EndBlock.Statements.Count) $($e.Count)"`], { encoding: "utf8" }).trim()
    expect(out).toBe("1 0")
  }, 30_000)

  it.runIf(Boolean(pwsh))("passes a webhook address and secret with quotes to the setup script unchanged", () => {
    const command = watcherSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1234567890ab", includeConditionalAccess: false, destination: "webhook", webhook: { hasSecret: true, headerName: "-Verbose" } })!
    const args = command.slice(command.indexOf("-WebhookUrl"), command.indexOf(" -GrantGraphRoles"))
    const script = `function Read-Host { param($Prompt, [switch]$AsSecureString) if (-not $AsSecureString) { throw 'shown while typed' }; $s = [Security.SecureString]::new(); foreach ($c in $(if ($Prompt -eq 'Webhook URL') { "https://example.test/hooks/a''b" } else { "it''s \`$x" }).ToCharArray()) { $s.AppendChar($c) }; $s }
      function Setup { param($WebhookUrl, $WebhookSecret, $WebhookHeaderName) "$WebhookUrl|$WebhookSecret|$WebhookHeaderName" }
      Setup ${args}`
    expect(execFileSync(pwsh!, ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim()).toBe("https://example.test/hooks/a''b|it''s $x|-Verbose")
  }, 30_000)
})

describe("the watcher setup paste-back block", () => {
  const block = [
    "--- TenuVault notification watcher setup (paste into TenuVault) ---",
    `tenantId=${TENANT}`,
    "storageAccount=tvbkp1234567890ab",
    "automationAccount=aa-tenuvault-notifications",
    "resourceGroup=rg-tenuvault-backups",
    "subscriptionId=22222222-2222-4222-8222-222222222222",
    "graphRolesGranted=true",
  ].join("\n")

  it("parses the block the setup script prints", () => {
    expect(parseWatcherSetup(block)).toEqual({
      tenantId: TENANT,
      storageAccount: "tvbkp1234567890ab",
      automationAccount: "aa-tenuvault-notifications",
      resourceGroup: "rg-tenuvault-backups",
      subscriptionId: "22222222-2222-4222-8222-222222222222",
      graphRolesGranted: true,
    })
  })

  it("keeps an ungranted setup visible instead of calling it done", () => {
    expect(parseWatcherSetup(block.replace("graphRolesGranted=true", "graphRolesGranted=false"))?.graphRolesGranted).toBe(false)
  })

  it("matches the block the watcher setup script prints", () => {
    const script = readFileSync(new URL("../resources/New-TenuVaultNotificationWatcher.ps1", import.meta.url), "utf8")
    expect(script).toContain("--- TenuVault notification watcher setup (paste into TenuVault) ---")
    for (const field of ["tenantId=$TenantId", "subscriptionId=$($context.Subscription.Id)", "resourceGroup=$ResourceGroupName", "automationAccount=$AutomationAccountName", "storageAccount=$StorageAccountName", "graphRolesGranted=$(([bool]$consentReceipt)"]) {
      expect(script).toContain(field)
    }
    // Only a real run prints it: a WhatIf dry run must not hand over to a watcher it did not create.
    expect(script).toContain("if (-not $WhatIfPreference)")
  })

  it("rejects text that cannot be a watcher setup", () => {
    expect(parseWatcherSetup("hello")).toBeNull()
    expect(parseWatcherSetup(block.replace(TENANT, "not-a-guid"))).toBeNull()
    expect(parseWatcherSetup(block.replace("tvbkp1234567890ab", "Not A Storage Name"))).toBeNull()
    expect(parseWatcherSetup(block.replace("automationAccount=aa-tenuvault-notifications\n", ""))).toBeNull()
    // A block pasted short, or with the grant line damaged, must never read as granted.
    expect(parseWatcherSetup(block.replace("\ngraphRolesGranted=true", ""))).toBeNull()
    expect(parseWatcherSetup(block.replace("graphRolesGranted=true", "graphRolesGranted=yes"))).toBeNull()
    expect(parseWatcherSetup(block.replace("graphRolesGranted=true", "graphRolesGranted=tru"))).toBeNull()
  })
})
