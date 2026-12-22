import { execFileSync, spawnSync } from "node:child_process"
import { createHmac } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { intuneChangeDigest, mapAuditEvent, type AuditEventRaw } from "../src/shared/notifications/audit"
import { canonicalJson, sha256Hex, type NotificationEnvelope } from "../src/shared/notifications/envelope"
import { flatJsonBody, toCef, webhookBody } from "../src/shared/notifications/formats"
import { WEBHOOK_PRESET_INFO } from "../src/shared/notifications/webhook-presets"
import formatsFixture from "./fixtures/notifications/formats.json"
import { TEAMS_MESSAGE_BUDGET_BYTES, teamsPayloadBytes, teamsWorkflowsPayload } from "../src/shared/notifications/render"
import { DEFAULT_CARD_LAYOUT, parseCardStyle } from "../src/shared/notifications/layout"
import { backupEvent, buildEnvelope, testEvent } from "../src/shared/notifications/envelope"
import layoutFixture from "./fixtures/notifications/card-layouts.json"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import fixture from "./fixtures/notifications/audit-digest.json"
import liveFixture from "./fixtures/notifications/audit-live.json"
import outcomeFixture from "./fixtures/notifications/cloud-outcomes.json"
import { cloudOutcomeEvent, parseCloudOutcome } from "../src/shared/notifications/cloud-outcome"
import entraFixture from "./fixtures/notifications/entra-audit.json"
import { entraChangeDigest } from "../src/shared/notifications/audit"
import { mapEntraAuditEvent, type EntraAuditRaw } from "../src/shared/notifications/entra"
import { WATCHER_ALERTS_SCHEMA, watcherAlertsHash, type WatcherAlerts } from "../src/shared/notifications/alerts"

const runbookFile = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1", import.meta.url))
const runbook = readFileSync(runbookFile, "utf8")
const setup = readFileSync(new URL("../resources/New-TenuVaultNotificationWatcher.ps1", import.meta.url), "utf8")
const desktopApp = readFileSync(new URL("../resources/New-TenuVaultDesktopApp.ps1", import.meta.url), "utf8")

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", ...(process.env.HOME ? [`${process.env.HOME}/.local/bin/pwsh`] : [])].find((candidate) => existsSync(candidate))

const watcherDocument: WatcherAlerts = {
  schema: WATCHER_ALERTS_SCHEMA,
  state: "active",
  destinations: { "webhook-id": { kind: "webhook", includeActor: false }, "teams-id": { kind: "teams", includeActor: true } },
  teamsCardLayout: { ...DEFAULT_CARD_LAYOUT, base: { ...DEFAULT_CARD_LAYOUT.base, titlePrefix: "Contoso layout" } },
  watch: { categories: ["compliance"], ownAppIds: ["44444444-0000-0000-0000-000000000004"], ignoreOwnChanges: true, conditionalAccessEnabled: false },
  alerts: [{ id: "changes", title: "Changes", eventTypes: ["intune.change"], minSeverity: "info", destinations: ["webhook-id", "teams-id"], delivery: "each", conditions: null }],
}

const legacyWatcherDocument = {
  schema: "tenuvault.watcher-alerts/v1",
  alerts: [{ id: "teams", title: "Teams", eventTypes: ["intune.change"], minSeverity: "info", destinations: ["teams"], delivery: "digest", conditions: null }],
}

function runWatcher(blob: string | null, variable = "", readFails = false, lastGood?: string, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "tv-run-"))
  try {
    const blobPath = join(dir, "blob.json")
    const variablePath = join(dir, "variable.json")
    const cachePath = join(dir, "cache.json")
    if (blob !== null) writeFileSync(blobPath, blob)
    writeFileSync(variablePath, variable)
    if (lastGood !== undefined) writeFileSync(cachePath, lastGood)
    const script = fileURLToPath(new URL("./fixtures/notifications/run-watcher.ps1", import.meta.url))
    const process = spawnSync(pwsh!, [
      "-NoProfile", "-File", script, "-AlertsBlobPath", blobPath, "-AlertsVariablePath", variablePath,
      ...(readFails ? ["-AlertsReadFails"] : []), ...(lastGood !== undefined ? ["-LastGoodPath", cachePath] : []), ...args,
    ], { encoding: "utf8" })
    if (process.error) throw process.error
    expect(process.stdout.trim(), process.stderr).not.toBe("")
    const result = JSON.parse(process.stdout.trim()) as {
      posts: Array<{ host: string; title: string; body: string }>
      heartbeat: Record<string, unknown>
      heartbeats: Array<{ alertsSource: string; lastError: string | null }>
      leaseActions: string[]
      output: string[]
      lastGood: string
      runError: string | null
      state: {
        recentAuditIds: Array<{ id: string }>
        entraRecentAuditIds: Array<{ id: string }>
        entraWatermark: string
        mailVerified: boolean
        deliveredReports: string[]
      }
      mails: unknown[]
      auditReads: number
      reportRecorded: boolean
      reportDeleted: boolean
      stateWrites: number
    }
    return { ...result, exitCode: process.status }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("Azure notification watcher scripts", () => {
  it("never reads audit request bodies, and touches property values only to name changed settings", () => {
    expect(runbook).not.toContain("requestBody")
    expect(runbook).toContain("id,displayName,componentName,actor,activity,activityDateTime,activityType,activityOperationType,activityResult,category,resources")
    // Old and new values are read in the changed settings library only, which returns names.
    const start = runbook.indexOf("# Library: changed setting names")
    const end = runbook.indexOf("# Library: audit event mapping")
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    for (const marker of ["modifiedProperties", "oldValue", "newValue"]) {
      let at = runbook.indexOf(marker)
      expect(at).toBeGreaterThan(0)
      while (at >= 0) {
        expect(at > start && at < end).toBe(true)
        at = runbook.indexOf(marker, at + 1)
      }
    }
  })

  it("claims the state lease before any delivery function runs", () => {
    const leaseAt = runbook.indexOf('"x-ms-lease-action" = "acquire"')
    expect(runbook).toContain("tenuvault-notification-state")
    expect(leaseAt).toBeGreaterThan(0)
    expect(runbook.toLowerCase()).toContain("lease")
    const deliveryAt = runbook.indexOf("Send-TvWebhook", leaseAt)
    expect(deliveryAt).toBeGreaterThan(leaseAt)
  })

  it("keeps the backup recovery key and backup manifests out of the watcher", () => {
    expect(runbook).not.toContain("TVAZ1")
    expect(runbook).not.toContain("metadata.json")
    expect(runbook).toContain("intune-backups")
    expect(runbook).toContain("restype=container")
    expect(runbook).not.toContain("resttype=")
  })

  it("setup scopes storage roles to containers and gates Graph roles behind a switch", () => {
    expect(setup).toContain("Storage Blob Data Reader")
    expect(setup).toContain("Storage Blob Data Contributor")
    expect(setup).toContain("tenuvault-notification-state")
    expect(setup).toContain("-GrantGraphRoles")
    expect(setup).toContain("DeviceManagementApps.Read.All")
    expect(setup).toContain("-AssignSystemIdentity")
    expect(setup).not.toMatch(/New-AzADAppCredential|client.?secret/i)
  })

  it("keeps a persistent outbox, a renewed finite lease, Automation identity and a config gate", () => {
    for (const marker of [
      "pendingEnvelopes",
      "deadEnvelopes",
      '"x-ms-lease-duration" = "60"',
      '"x-ms-lease-action" = "renew"',
      "deliveredChannels",
      "attemptsByChannel",
      "mailVerifiedSender",
      "newlyExhausted",
      "IDENTITY_ENDPOINT",
      "X-IDENTITY-HEADER",
      "$listXml.EnumerationResults.Blobs",
      "$blobsNode.BlobPrefix",
      "Unsupported TenuVaultConfigVersion",
      "configHash",
      "[switch]$VerifyMailOnly",
      "mailVerified",
    ]) {
      expect(runbook).toContain(marker)
    }
    // Intents are persisted before delivery is attempted.
    expect(runbook.indexOf("Save-TvState")).toBeGreaterThan(0)
    expect(setup).toContain("[string]$AlertEmail")
    // metricAlerts only exists as 2018-03-01 in ARM; actionGroups is 2023-01-01.
    expect(setup).toContain("metricAlerts")
    expect(setup).not.toMatch(/metricAlert[^\n]*api-version=2023-01-01/)
    expect(setup).toContain("api-version=2018-03-01")
    expect(setup).toContain("Mail.Send")
    // Conditional Access watching is opt-in on both sides.
    expect(setup).toContain("[switch]$IncludeConditionalAccess")
    expect(setup).toContain("AuditLog.Read.All")
    expect(runbook).toContain("TenuVaultWatchConditionalAccess")
    expect(runbook).toContain("entraWatermark")
    // The Teams card layout reaches the watcher as an Automation variable.
    expect(setup).toContain("[string]$TeamsCardLayoutPath")
    expect(setup).toContain('"TenuVaultTeamsCardLayout"')
    expect(runbook).toContain("Get-TvCardStyleFor $Layout")
    // The layout file is read as UTF-8, checked before any Azure write, and only written when passed.
    expect(setup).toContain("Get-Content -LiteralPath $TeamsCardLayoutPath -Raw -Encoding UTF8")
    expect(setup.indexOf("Teams card layout file not found")).toBeLessThan(setup.indexOf("Writing Automation variables"))
    expect(setup).toContain('if ($PSBoundParameters.ContainsKey("TeamsCardLayoutPath"))')
  })

  it("takes the alerts from TenuVault as a file in the state container, checked before any Azure write", () => {
    expect(setup).toContain("[string]$AlertRulesPath")
    expect(setup).toContain('"TenuVaultAlertRules"')
    expect(setup).toContain('$alertsBlobName = "alerts.json"')
    expect(runbook).toContain('$alertsBlobUri = "$stateContainerUri/alerts.json"')
    expect(runbook.match(/alertsSource = \$alertsSource/g)).toHaveLength(4)
    expect(setup).toContain("Get-Content -LiteralPath $AlertRulesPath -Raw -Encoding UTF8")
    expect(setup.indexOf("The alerts file has no alert")).toBeLessThan(setup.indexOf("Writing Automation variables"))
    expect(setup).toContain('if ($PSBoundParameters.ContainsKey("AlertRulesPath"))')
    expect(runbook).toContain('Get-TvAutomationVariable "TenuVaultAlertRules"')
    expect(runbook).toContain("Using the last validated watcher configuration.")
    expect(runbook).toContain("Watcher sends are suspended")
    // The heartbeat says which alerts the watcher runs, also when a run fails.
    expect(runbook.match(/alertsHash = \$alertsHash/g)).toHaveLength(4)
    expect(runbook.match(/identityPrincipalId = \$heartbeatIdentity/g)).toHaveLength(4)
    expect(runbook.match(/jobId\s+= \$heartbeatJobId/g)).toHaveLength(4)
    expect(runbook).toContain("Get-Variable -Name PSPrivateMetadata")
    expect(setup).toContain("No alert in the file takes these watcher events")
    expect(runbook).toContain("alertRules=")
  })

  it.runIf(Boolean(pwsh))("setup spreads runs faster than hourly over extra hourly schedules and cleans them up", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/setup-harness.ps1", import.meta.url))
    type Schedule = { name: string; interval: number; minute: number; linked: boolean }
    // The harness adds an unrelated TenuVaultNotificationCheck-7 first; it must survive every run, -Remove included.
    const runs = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "schedules"], { encoding: "utf8" }).trim().split(/\r?\n/).map((line) => JSON.parse(line)).map((run) => {
      expect(run.schedules.some((schedule: Schedule) => schedule.name === "TenuVaultNotificationCheck-7")).toBe(true)
      return { ...run, schedules: run.schedules.filter((schedule: Schedule) => schedule.name !== "TenuVaultNotificationCheck-7") }
    })
    const names = (run: { schedules: Schedule[] }) => run.schedules.map((schedule) => schedule.name)
    // The countdown to the first run moves with the clock; everything else must be identical.
    const stable = (run: { schedules: Array<Schedule & { startsInMinutes?: number }>; links: string[] }) => ({ links: run.links, schedules: run.schedules.map(({ startsInMinutes: _countdown, ...rest }) => rest) })
    const [hourly, quarter, again, half, back, fourHours, twenty, removed] = runs
    expect(names(hourly)).toEqual(["TenuVaultNotificationCheck"])
    const base = hourly.schedules[0].minute
    // A new schedule first runs about 10 minutes from now, not an hour later.
    expect(hourly.schedules[0].startsInMinutes).toBeGreaterThan(5)
    expect(hourly.schedules[0].startsInMinutes).toBeLessThan(11)
    // Every 15 minutes: four hourly schedules, linked, 15 minutes apart from the base schedule's minute.
    expect(names(quarter)).toEqual(["TenuVaultNotificationCheck", "TenuVaultNotificationCheck-2", "TenuVaultNotificationCheck-3", "TenuVaultNotificationCheck-4"])
    expect(quarter.schedules.map((schedule: Schedule) => schedule.minute)).toEqual([0, 15, 30, 45].map((offset) => (base + offset) % 60))
    expect(quarter.schedules.every((schedule: Schedule) => schedule.interval === 1 && schedule.linked)).toBe(true)
    // A rerun with the same interval changes nothing.
    expect(stable(again)).toEqual(stable(quarter))
    expect(half.schedules.map((schedule: Schedule) => [schedule.name, schedule.minute])).toEqual([["TenuVaultNotificationCheck", base], ["TenuVaultNotificationCheck-2", (base + 30) % 60]])
    expect(stable(back)).toEqual(stable(hourly))
    expect(fourHours.schedules).toMatchObject([{ name: "TenuVaultNotificationCheck", interval: 4, linked: true }])
    expect(twenty.schedules.map((schedule: Schedule) => schedule.interval)).toEqual([1, 1, 1])
    const twentyBase = twenty.schedules[0].minute
    expect(twenty.schedules.map((schedule: Schedule) => schedule.minute)).toEqual([0, 20, 40].map((offset) => (twentyBase + offset) % 60))
    expect(twenty.links).toEqual(names(twenty))
    expect(removed.schedules).toEqual([])
    expect(removed.links).toEqual([])
    // A schedule turned off by an administrator is reported, never turned back on.
    const disabled = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "disabled"], { encoding: "utf8" })
    expect(disabled).toContain("Schedule 'TenuVaultNotificationCheck' is turned off or expired")
    expect(JSON.parse(disabled.trim().split(/\r?\n/).at(-1)!)).toEqual({ enabled: false })
    const conflict = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "conflict"], { encoding: "utf8" }).trim())
    expect(conflict.error).toContain("contradict each other")
  }, 120_000)

  it("keeps the positions of the setup parameters that existed before the webhook presets", () => {
    const text = readFileSync(new URL("../resources/New-TenuVaultNotificationWatcher.ps1", import.meta.url), "utf8")
    const block = text.slice(text.indexOf("param("), text.indexOf('$ErrorActionPreference = "Stop"'))
    const names = [...block.matchAll(/\$([A-Z]\w+)(?: = [^,\n]*)?,?$/gm)].map((match) => match[1])
    expect(names.slice(8, 14)).toEqual(["ScheduleIntervalHours", "ScheduleIntervalMinutes", "WebhookUrl", "WebhookSecret", "TeamsWebhookUrl", "MailSender"])
    expect(names.slice(-3)).toEqual(["WebhookFormat", "WebhookPreset", "WebhookHeaderName"])
  })

  it.runIf(Boolean(pwsh))("setup stores the webhook as one encrypted variable and never keeps a secret for another address", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/setup-harness.ps1", import.meta.url))
    const [untouched, first, rerun, ...rest] = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "webhook"], { encoding: "utf8" }).trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    const legacy = ["TenuVaultWebhookFormat", "TenuVaultWebhookHeaderName", "TenuVaultWebhookPreset", "TenuVaultWebhookSecret", "TenuVaultWebhookUrl"]
    // An upgrade without webhook parameters keeps the variables of the earlier setup.
    expect(untouched).toMatchObject({ webhook: null, webhookNames: legacy, actions: [] })
    const settings = { url: "https://a.example.test/?x=1&y='2'", secret: "one", format: "flat-json", preset: "datadog", headerName: "" }
    expect(JSON.parse(first.webhook)).toEqual(settings)
    // One write switches the webhook, then the old address becomes a mark and the rest goes.
    expect(first.actions).toEqual(["write TenuVaultWebhook encrypted=True", "write TenuVaultWebhookUrl encrypted=True", "remove TenuVaultWebhookSecret", "remove TenuVaultWebhookFormat", "remove TenuVaultWebhookPreset", "remove TenuVaultWebhookHeaderName"])
    expect(first.webhookNames).toEqual(["TenuVaultWebhook", "TenuVaultWebhookUrl"])
    expect(rerun).toMatchObject({ webhook: first.webhook, actions: [] })
    const refused = rest.slice(0, 15)
    expect(refused.map((run) => run.error)).toEqual([
      expect.stringContaining("-WebhookUrl needs -WebhookSecret"),
      ...Array.from({ length: 5 }, () => expect.stringContaining("belong to the address in -WebhookUrl")),
      expect.stringContaining("datadog needs -WebhookSecret"),
      expect.stringContaining("sumo takes no -WebhookSecret"),
      expect.stringContaining("-WebhookHeaderName needs -WebhookSecret"),
      expect.stringContaining("-WebhookSecret is sent in a header"),
      expect.stringContaining("-WebhookSecret is sent in a header"),
      expect.stringContaining("no space at the start or the end"),
      expect.stringContaining("is not an allowed header name"),
      expect.stringContaining("is not an allowed header name"),
      expect.stringContaining("Azure refused"),
    ])
    for (const run of refused) expect(run).toMatchObject({ webhook: first.webhook, actions: [] })
    const [signed, sumo, removed] = rest.slice(15)
    // Nothing of the previous preset is left, so a signing key is not sent in its header.
    expect(JSON.parse(signed.webhook)).toEqual({ url: "https://b.example.test/", secret: "signing-k\u00e9y", format: "", preset: "", headerName: "" })
    expect(JSON.parse(sumo.webhook)).toEqual({ url: "https://c.example.test/", secret: "", format: "", preset: "sumo", headerName: "" })
    expect(removed.webhookNames).toEqual([])
  }, 120_000)

  it.runIf(Boolean(pwsh))("the runbook reads the one variable first and the separate ones of earlier setups otherwise", () => {
    const read = (variables: Record<string, string>) => JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-Command", `. '${runbookFile}' -LibraryOnly; try { Get-TvWebhookSettings | ConvertTo-Json -Compress } catch { @{ error = $_.Exception.Message } | ConvertTo-Json -Compress }`], { encoding: "utf8", env: { ...process.env, ...variables } }).trim())
    const separate = { TenuVaultWebhookUrl: "https://old.example.test/", TenuVaultWebhookSecret: "old", TenuVaultWebhookPreset: "datadog", TenuVaultWebhookHeaderName: "X-Old" }
    expect(read(separate)).toEqual({ url: "https://old.example.test/", secret: "old", format: null, preset: "datadog", headerName: "X-Old" })
    // Nothing of an old destination is mixed in.
    expect(read({ ...separate, TenuVaultWebhook: JSON.stringify({ url: "https://new.example.test/", secret: "", format: "cef" }) })).toEqual({ url: "https://new.example.test/", secret: "", format: "cef", preset: "", headerName: "" })
    // The new variable exists but could not be read: nothing older is used instead.
    expect(read({ ...separate, TenuVaultWebhookUrl: "moved-to-TenuVaultWebhook" }).error).toContain("could not be read")
    // The setup script moves the webhook while the runbook reads the old variables: never a mix of both.
    const race = `. '${runbookFile}' -LibraryOnly; $global:v = @{ TenuVaultWebhookUrl = 'https://old.example.test/'; TenuVaultWebhookSecret = 'old'; TenuVaultWebhookPreset = 'datadog' }; $global:left = __N__; function Get-TvAutomationVariable { param($Name) if ($global:left-- -eq 0) { $global:v = @{ TenuVaultWebhook = '{"url":"https://new.example.test/","secret":"new"}'; TenuVaultWebhookUrl = 'moved-to-TenuVaultWebhook' } }; $global:v[$Name] }; $r = Get-TvWebhookSettings; "$($r.url) $($r.secret)"`
    const outcomes = execFileSync(pwsh!, ["-NoProfile", "-Command", [0, 1, 2, 3, 4, 5, 6].map((n) => `& { ${race.replace("__N__", String(n))} }`).join("; ")], { encoding: "utf8" }).trim().split(/\r?\n/)
    expect(outcomes).toHaveLength(7)
    for (const outcome of outcomes) expect(["https://old.example.test/ old", "https://new.example.test/ new"]).toContain(outcome)
    for (const secret of ["2026-01-02T03:04:05Z", "/Date(1700000000000)/", "00123", "true", "a\"b\\c\u00fc"]) expect(read({ TenuVaultWebhook: JSON.stringify({ url: "https://new.example.test/", secret }) }).secret).toBe(secret)
    expect(read({ ...separate, TenuVaultWebhook: "{" }).error).toContain("TenuVaultWebhook is not readable")
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps the secret out of the error text and the status and Retry-After of an answer", () => {
    const command = `. '${runbookFile}' -LibraryOnly
      $envelope = [pscustomobject]@{ eventId = 'e1'; type = 'backup.failed'; severity = 'info'; title = 't'; summary = 's'; occurredAt = '2026-10-17T01:00:00Z'; source = 'azure-watcher'; tenant = [pscustomobject]@{ id = 't'; name = 'n' }; details = @(); items = @(); moreCount = 0 }
      foreach ($case in @(@(401, 'top-secret', 'denied for top-secret'), @(429, '429', 'HTTP 429'), @(0, 'top-secret', 'The format of value top-secret is invalid.'), @(500, 'top-secret', 'HTTP 500'), @(404, '', 'Not found: /receiver/v1/http/sumo-credential'), @(0, '', 'No route to /receiver/v1/http/sumo-credential'), @(200, "line\`nbreak", ''))) {
        function Invoke-WebRequest { $e = [InvalidOperationException]::new($case[2]); if ($case[0]) { $e | Add-Member Response ([pscustomobject]@{ StatusCode = $case[0]; Headers = @{ 'Retry-After' = '7' } }) }; throw $e }
        try { Send-TvWebhook -Envelope $envelope -Url 'https://hooks.example.test/' -Secret $case[1] -Preset '' -HeaderName $(if ($case[1]) { 'X-Key' }) -DeviceVersion '1' } catch { "$(Get-TvHttpStatus $_.Exception)|$(Get-TvRetryAfterSeconds $_.Exception 30)|$($_.Exception.Message)" }
      }
      # A signing key is not in a header, so a network error that repeats it is retried like any other.
      function Invoke-WebRequest { throw [InvalidOperationException]::new('No such host: siem.contoso.invalid') }
      try { Send-TvWebhook -Envelope $envelope -Url 'https://siem.contoso.invalid/' -Secret 'contoso' -Preset '' -DeviceVersion '1' } catch { "$(Get-TvHttpStatus $_.Exception)|$(Get-TvRetryAfterSeconds $_.Exception 30)|$($_.Exception.Message)" }`
    expect(execFileSync(pwsh!, ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim().split(/\r?\n/)).toEqual([
      "401|7|Webhook delivery failed with HTTP 401.",
      "429|7|Webhook delivery failed with HTTP 429.",
      expect.stringMatching(/^400\|\d+\|The webhook secret does not fit/),
      "500|7|Webhook delivery failed with HTTP 500.",
      // Sumo Logic's address is the credential, so no text of an answer or an exception is kept.
      "404|7|Webhook delivery failed with HTTP 404.",
      "0|30|Webhook delivery failed without a usable answer (InvalidOperationException).",
      expect.stringMatching(/^400\|\d+\|The webhook secret does not fit/),
      "0|30|Webhook delivery failed without a usable answer (InvalidOperationException).",
    ])
  }, 60_000)

  it.runIf(Boolean(pwsh))("setup reports a missing runbook when an alerts file is supplied", () => {
    const dir = mkdtempSync(join(tmpdir(), "tv-setup-"))
    try {
      const script = join(dir, "New-TenuVaultNotificationWatcher.ps1")
      const alertsPath = join(dir, "alerts.json")
      writeFileSync(script, setup)
      writeFileSync(alertsPath, JSON.stringify(watcherDocument))
      const result = spawnSync(pwsh!, [
        "-NoProfile", "-File", script, "-TenantId", "11111111-1111-1111-1111-111111111111",
        "-StorageAccountName", "tvlab", "-NoFailureAlert", "-AlertRulesPath", alertsPath,
      ], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("Runbook file not found:")
      expect(result.stderr).toContain("Keep this script next to")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it.runIf(Boolean(pwsh))("setup writes the alerts to alerts.json, keeps them on a rerun and deletes them with an empty path", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/setup-harness.ps1", import.meta.url))
    const [before, written, kept, cleared] = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "alerts"], { encoding: "utf8" }).trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    expect(before.alertsBlob).toBeNull()
    expect(before.stateBlob).toBeNull()
    expect(before.actions).toEqual([])
    expect(JSON.parse(written.stateBlob)).toMatchObject({
      tenantId: "11111111-1111-1111-1111-111111111111", configVersion: "1",
      watermark: expect.stringMatching(/Z$/), sentEventIds: [], pendingEnvelopes: [], mailVerified: false,
    })
    expect(written.actions).toEqual(["create", "acquire", "renew", "write", "renew", "variable", "release"])
    expect(JSON.parse(written.alertsBlob).alerts[0].conditions.policyNameMatch).toBe("exact")
    expect(written.alertsBlobType).toBe("application/json; charset=utf-8")
    // The older variable is emptied, so only one copy of the alerts exists.
    expect(written.alertRulesVariable).toBe("")
    expect(kept.alertsBlob).toBe(written.alertsBlob)
    expect(kept.lastGoodBlob).toBe(written.alertsBlob)
    expect(kept.actions).toEqual([])
    expect(cleared.stateBlob).toBe(written.stateBlob)
    expect(cleared.alertsBlob).toBeNull()
    expect(cleared.lastGoodBlob).toBeNull()
    // A file that cannot be checked is never reported as removed.
    const [failed, after] = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "forbidden"], { encoding: "utf8" }).trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    expect(failed.error).toContain("Could not check 'alerts.json'")
    expect(failed.actions).toEqual(["acquire", "release"])
    expect(after.kept).toBe(true)
  }, 120_000)

  it.runIf(Boolean(pwsh))("serializes setup with the watcher, preserves a concurrent first run and permits a retry", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/setup-harness.ps1", import.meta.url))
    const [preview, clear, write, lost, refused, retried, again] = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "lease"], { encoding: "utf8" }).trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line))
    expect(preview).toMatchObject({ actions: [], stateBlob: null, alertsBlob: "live", lastGoodBlob: "cache", alertRulesVariable: "legacy" })
    for (const attempt of [clear, write, lost]) {
      expect(attempt).toMatchObject({ owner: "watcher", live: "live", cache: "cache", variable: "legacy" })
      expect(attempt.actions).not.toContain("release")
    }
    for (const busy of [clear, write]) expect(busy.error).toMatch(/state lease.*retry/i)
    expect(clear.actions).toEqual(["create", "acquire"])
    expect(write.actions).toEqual(["acquire"])
    expect(lost.error).toContain("renew")
    expect(refused).toMatchObject({ error: expect.stringContaining("Delete refused"), owner: "", live: "live", cache: "cache", variable: "legacy" })
    expect(refused.actions.at(-1)).toBe("release")
    expect(retried.actions).toEqual(["acquire", "renew", "delete alerts-last-good.json", "renew", "variable", "renew", "delete alerts.json", "release"])
    for (const done of [retried, again]) {
      expect(done).toMatchObject({ owner: "", alertsBlob: null, lastGoodBlob: null, alertRulesVariable: "" })
      expect(JSON.parse(done.stateBlob)).toEqual({ sentEventIds: ["winner"] })
    }
  }, 120_000)

  it.runIf(Boolean(pwsh))("routes v2 with the configured layout, actor visibility and watch filters", () => {
    const result = runWatcher(JSON.stringify(watcherDocument))
    expect(result.heartbeat).toMatchObject({ alertsSource: "storage", alertsState: "active", alertsHash: watcherAlertsHash(watcherDocument), runbookVersion: "1.10.0", watcherAlertsSchema: WATCHER_ALERTS_SCHEMA, lastError: null, identityPrincipalId: "33333333-3333-4333-8333-333333333333", jobId: "55555555-5555-4555-8555-555555555555" })
    expect(JSON.parse(result.lastGood)).toEqual(watcherDocument)
    expect(result.posts.map((post) => post.host)).toEqual(["hooks.example.test", "contoso.webhook.office.com"])
    const webhook = JSON.parse(result.posts[0]!.body)
    expect(webhook.title).toBe("Intune change: TV-ALERTS-TEST compliance updated")
    expect(webhook.details).not.toContainEqual(expect.objectContaining({ label: "By" }))
    expect(webhook.items[0]).not.toHaveProperty("actor")
    expect(webhook.summary).not.toContain(" by ")
    expect(result.posts[1]!.body).toContain("Contoso layout")
    expect(result.posts[1]!.body).toContain("Lab automation")
  }, 60_000)

  it.runIf(Boolean(pwsh))("records filtered Intune and Conditional Access audit IDs without delivering them", () => {
    const document: WatcherAlerts = {
      ...watcherDocument,
      watch: { ...watcherDocument.watch, conditionalAccessEnabled: true },
      alerts: [{ ...watcherDocument.alerts[0]!, eventTypes: ["intune.change", "entra.change"], destinations: ["webhook-id"] }],
    }
    const result = runWatcher(JSON.stringify(document), "", false, undefined, ["-Scenario", "filtered-audit"])
    expect(result.exitCode).toBe(0)
    expect(result.state.recentAuditIds.map(({ id }) => id)).toEqual(expect.arrayContaining(["live-intune-create", "live-catalog-patch"]))
    expect(result.state.entraRecentAuditIds.map(({ id }) => id)).toContain("IPCGraph_live-ca-create")
    expect(result.posts.map(({ title }) => title).sort()).toEqual([
      "Conditional Access change: TV-ALERTS-TEST CA updated",
      "Intune change: TV-ALERTS-TEST compliance updated",
    ])
  }, 60_000)

  it.runIf(Boolean(pwsh))("accepts v1 in storage and uses setup variables on a 404", () => {
    const legacy = JSON.stringify(legacyWatcherDocument)
    for (const [blob, source] of [[legacy, "storage"], [null, "setup"]] as const) {
      const result = runWatcher(blob, legacy)
      expect(result.exitCode).toBe(0)
      expect(result.heartbeat).toMatchObject({ alertsSource: source, alertsHash: sha256Hex(canonicalJson(legacyWatcherDocument)) })
      expect(result.posts.map(({ host }) => host)).toEqual(["contoso.webhook.office.com"])
    }
    const withoutRules = runWatcher(null)
    expect(withoutRules.exitCode).toBe(0)
    expect(withoutRules.heartbeat).toMatchObject({ alertsSource: "none", alertsHash: "none" })
    expect(new Set(withoutRules.posts.map(({ host }) => host))).toEqual(new Set(["hooks.example.test", "contoso.webhook.office.com"]))
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([["invalid", "invalid json", false], ["empty", "", false], ["read error", "{}", true]] as const)(
    "reuses validated configuration after a %s and fails without it",
    (_failure, blob, readFails) => {
      const legacy = JSON.stringify(legacyWatcherDocument)
      const restored = runWatcher(blob, legacy, readFails, JSON.stringify(watcherDocument))
      expect(restored.exitCode).toBe(0)
      expect(restored.heartbeat).toMatchObject({ alertsSource: "last-good", alertsHash: watcherAlertsHash(watcherDocument), lastError: expect.stringContaining("alerts.json") })
      expect(restored.output.join("\n")).toContain("Using the last validated watcher configuration.")
      expect(restored.posts.map(({ host }) => host)).toEqual(["hooks.example.test", "contoso.webhook.office.com"])
      const withoutCache = runWatcher(blob, legacy, readFails)
      expect(withoutCache.exitCode).toBe(1)
      expect(withoutCache.runError).toContain("alerts.json")
      expect(withoutCache.heartbeat).toMatchObject({ alertsSource: "storage", alertsHash: "unreadable", eventsSent: 0, lastError: expect.stringContaining("alerts.json") })
      expect(withoutCache.posts).toEqual([])
    },
    60_000,
  )

  const paused: WatcherAlerts = { ...watcherDocument, state: "paused", destinations: {}, alerts: [] }

  it.runIf(Boolean(pwsh))("does not restore cleared rules or send from them after losing the state lease during caching", () => {
    const result = runWatcher(JSON.stringify(watcherDocument), "", false, undefined, ["-Scenario", "cleared-during-cache"])
    expect(result.exitCode).toBe(1)
    expect(result.runError).toContain("renew the state lease")
    expect(result.lastGood).toBeNull()
    expect(result.auditReads).toBe(0)
    expect(result.posts).toEqual([])
    expect(result.leaseActions).toContain("renew")
  }, 60_000)

  it.runIf(Boolean(pwsh))("leaves names out of a waiting alert once they are turned off", () => {
    const result = runWatcher(null, "", false, undefined, ["-Scenario", "names-turned-off"])
    expect(result.posts.filter((post) => post.body.includes("2 policies deleted")).map((post) => post.host)).toEqual(["hooks.example.test", "contoso.webhook.office.com"])
    expect(JSON.stringify(result.posts)).not.toContain("megan@contoso.example")
  })

  it.runIf(Boolean(pwsh)).each([true, false])("preserves fallback and delivery errors on every heartbeat (one destination %s)", (one) => {
    const cached = one ? { ...watcherDocument, alerts: [{ ...watcherDocument.alerts[0]!, destinations: ["webhook-id"] }] } : watcherDocument
    const result = runWatcher(one ? null : "invalid", "", false, JSON.stringify(cached), ["-WebhookStatus", "410"])
    expect(result.exitCode).toBe(1)
    expect(result.runError).toContain("exhausted its retries")
    expect(result.heartbeats).toHaveLength(2)
    for (const beat of result.heartbeats) {
      expect(beat.alertsSource).toBe("last-good")
      expect(beat.lastError).toContain(one ? "alerts.json was not found." : "alerts.json is empty or invalid.")
      expect(beat.lastError?.match(/alerts\.json/g)).toHaveLength(1)
      expect(beat.lastError).toContain("410")
    }
    expect(result.heartbeats[0]?.lastError).toContain(one ? "deadEnvelopes" : "dead destination")
    expect(result.heartbeat.lastError).toContain("exhausted its retries")
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps a fallback warning when mail verification throws before delivery", () => {
    const result = runWatcher(null, "", false, JSON.stringify(watcherDocument), ["-Scenario", "verify-no-sender"])
    expect(result.exitCode).toBe(1)
    expect(result.heartbeats).toHaveLength(1)
    expect(result.heartbeat.alertsSource).toBe("last-good")
    expect(result.heartbeat.lastError).toContain("alerts.json was not found.")
    expect(result.heartbeat.lastError).toContain("TenuVaultMailSender is not set")
    expect(result.posts).toHaveLength(0)
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps a second failure visible in the desktop heartbeat without exposing URLs", () => {
    const result = runWatcher(null, "", false, JSON.stringify(watcherDocument), ["-Scenario", "long-config-error", "-WebhookStatus", "410"])
    expect(result.exitCode).toBe(1)
    const message = String(result.heartbeat.lastError)
    expect(message.length).toBeLessThanOrEqual(300)
    expect(message).toContain("alerts.json could not be read")
    expect(message).toContain("410")
    expect(message).not.toMatch(/https:|sig=hidden/)
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([watcherDocument, paused])("uses a cached $state configuration when alerts.json is missing", (cached) => {
    const recovered = runWatcher(null, JSON.stringify(legacyWatcherDocument), false, JSON.stringify(cached), ["-Scenario", "unverified-mail"])
    expect(recovered.exitCode).toBe(0)
    expect(recovered.heartbeat).toMatchObject({
      alertsSource: "last-good", alertsState: cached.state, alertsHash: watcherAlertsHash(cached),
      lastError: "alerts.json was not found.", eventsSent: cached.state === "active" ? 1 : 0,
    })
    expect(recovered.output.join("\n")).toContain("alerts.json was not found.")
    expect(recovered.output.join("\n")).toContain("Mail delivery is skipped until mail verification passes.")
    expect(recovered.posts.map(({ host }) => host)).toEqual(cached.state === "active" ? ["hooks.example.test", "contoso.webhook.office.com"] : [])
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([["corrupt", []], ["unreadable", ["-LastGoodReadFails"]]] as const)(
    "fails closed when alerts.json is missing and the cache is %s",
    (_failure, args) => {
      const result = runWatcher(null, JSON.stringify(legacyWatcherDocument), false, "damaged", [...args])
      expect(result.exitCode).toBe(1)
      expect(result.runError).toContain("alerts.json")
      expect(result.heartbeat).toMatchObject({ alertsSource: "storage", alertsHash: "unreadable", eventsSent: 0, lastError: expect.stringContaining("alerts.json") })
      expect(result.posts).toEqual([])
    },
    60_000,
  )

  it.runIf(Boolean(pwsh))("keeps a paused watcher silent without rewriting idle state", () => {
    const result = runWatcher(JSON.stringify(paused), JSON.stringify(legacyWatcherDocument), false, undefined, ["-Scenario", "idle-paused"])
    expect(result.exitCode).toBe(0)
    expect(result.heartbeat).toMatchObject({ alertsState: "paused", lastError: null, alertsHash: watcherAlertsHash(paused), eventsSent: 0 })
    expect(result.posts).toEqual([])
    expect(result.auditReads).toBe(0)
    expect(result.stateWrites).toBe(0)
    expect(result.output).toContain("Watcher alerts are paused.")
    expect(new Date(result.state.entraWatermark).toISOString()).toBe("2026-10-17T12:00:00.000Z")
    expect(JSON.parse(result.lastGood)).toEqual(paused)
  }, 60_000)

  it.runIf(Boolean(pwsh))("verifies mail while paused and preserves the cached configuration warning", () => {
    const result = runWatcher(null, "", false, JSON.stringify(paused), ["-Scenario", "verify-mail"])
    expect(result.exitCode).toBe(0)
    expect(result.state.mailVerified).toBe(true)
    expect(result.heartbeat).toMatchObject({ alertsState: "paused", alertsSource: "last-good", eventsSent: 0, lastError: "alerts.json was not found." })
    expect(result.posts).toEqual([])
    expect(result.auditReads).toBe(0)
    expect(result.mails).toMatchObject([{ from: "watcher@example.test", body: { message: { subject: "TenuVault mail verification" } } }])
  }, 60_000)

  it.runIf(Boolean(pwsh))("sends and records a cloud change report while alerts are paused", () => {
    const result = runWatcher(JSON.stringify(paused), "", false, undefined, ["-Scenario", "change-report"])
    expect(result.exitCode).toBe(0)
    expect(result.mails).toMatchObject([{
      from: "watcher@example.test",
      body: { message: { subject: "TenuVault: Cloud change report", toRecipients: [{ emailAddress: { address: "security@example.test" } }] } },
    }])
    expect(result.reportRecorded).toBe(true)
    expect(result.reportDeleted).toBe(true)
    expect(result.state.deliveredReports).toEqual([])
    expect(result.posts).toEqual([])
    expect(result.auditReads).toBe(0)
    expect(result.heartbeat).toMatchObject({ alertsState: "paused", eventsSent: 0, lastError: null })
  }, 60_000)

  function runDeliveryHarness(args: string[], expectedExitCode = 0) {
    const directory = mkdtempSync(join(tmpdir(), "tv-watcher-delivery-"))
    try {
      const blank = join(directory, "blank.txt")
      const alerts = join(directory, "alerts.json")
      writeFileSync(blank, "")
      const document: WatcherAlerts = {
        ...watcherDocument,
        teamsCardLayout: DEFAULT_CARD_LAYOUT,
        watch: { categories: [], ownAppIds: [], ignoreOwnChanges: false, conditionalAccessEnabled: false },
      }
      writeFileSync(alerts, JSON.stringify(document))
      const script = fileURLToPath(new URL("./fixtures/notifications/run-watcher.ps1", import.meta.url))
      const result = spawnSync(pwsh!, ["-NoProfile", "-File", script, "-AlertsBlobPath", alerts, "-AlertsVariablePath", blank, ...args], { encoding: "utf8" })
      if (result.error) throw result.error
      expect(result.status, result.stderr).toBe(expectedExitCode)
      return result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  it.runIf(Boolean(pwsh))("setup and watcher allow public HTTPS and reject unsafe literal destinations", () => {
    const urls = [
      "https://hooks.example.test/alerts",
      "https://localhost/", "https://test.localhost./", "https://127.0.0.1/",
      "https://10.2.3.4/", "https://172.16.0.2/", "https://192.168.1.2/",
      "https://100.64.0.1/", "https://169.254.1.2/", "https://[::1]/",
      "https://[fc00::1]/", "https://[fd00::1]/", "https://[fe80::1]/",
      "https://[::ffff:10.1.2.3]/", "https://account@hooks.example.test/",
      "http://hooks.example.test/",
    ]
    const urlsJson = JSON.stringify(urls)
    const setupHarness = fileURLToPath(new URL("./fixtures/notifications/setup-harness.ps1", import.meta.url))
    const setupResults = execFileSync(pwsh!, ["-NoProfile", "-File", setupHarness, "-Scenario", "webhook-urls", "-UrlsJson", urlsJson], { encoding: "utf8" }).trim().split(/\r?\n/).map((line) => JSON.parse(line))
    const watcherResults = runDeliveryHarness(["-UrlsJson", urlsJson])
    expect(watcherResults).toHaveLength(urls.length * 2)
    expect(setupResults).toHaveLength(urls.length * 2)
    urls.forEach((url, index) => {
      for (const [offset, destination, setupParameter] of [[0, "webhook", "WebhookUrl"], [1, "teams", "TeamsWebhookUrl"]] as const) {
        const setup = setupResults[index * 2 + offset]
        const watcher = watcherResults[index * 2 + offset]
        if (index === 0) {
          expect(setup.error).toBeNull()
          expect(watcher.runError).toBeNull()
          expect(watcher.posts, destination).toContain("hooks.example.test")
          continue
        }
        expect(setup.error, url).toContain(`-${setupParameter}: Enter a full public https webhook URL`)
        expect(watcher.output.join("\n"), url).toContain(`The ${destination} notification destination was rejected`)
        expect(watcher.runError, url).toEqual(expect.stringContaining(`A notification destination exhausted its retries and its events need attention: ${destination}:`))
        const validHost = destination === "teams" ? "hooks.example.test" : "contoso.webhook.office.com"
        expect(watcher.posts, url).toEqual(expect.arrayContaining([validHost]))
        expect(watcher.posts.every((host: string) => host === validHost), url).toBe(true)
      }
    })
  }, 120_000)

  it.runIf(Boolean(pwsh))("keeps a throttled watcher destination queued across runs and delivers to Teams", () => {
    const [run] = runDeliveryHarness(["-Scenario", "cooldown-rerun", "-WebhookStatus", "429", "-RetryAfter", "3600"])
    expect(run.posts.filter(({ host }: { host: string }) => host === "hooks.example.test")).toHaveLength(1)
    expect(run.posts.filter(({ host }: { host: string }) => host === "contoso.webhook.office.com").length).toBeGreaterThan(1)
    expect(run.state.pendingEnvelopes.length).toBeGreaterThan(1)
    expect(run.state.pendingEnvelopes.every((entry: { attempts: number }) => entry.attempts === 0)).toBe(true)
    expect(run.state.destinationCooldowns.webhook).toBeTruthy()
    expect(run.state.deadEnvelopes).toEqual([])
  }, 60_000)

  it.runIf(Boolean(pwsh))("sends the desktop app's content type with every newer webhook setting and keeps its own without any", () => {
    const pairs = [
      ...Object.entries(WEBHOOK_PRESET_INFO).flatMap(([preset, info]) => info.formats.map((format) => ({ preset, format, headerName: "" }))),
      // A channel set up for an Elastic Agent before there were presets.
      { preset: "", format: "" as const, headerName: "X-Elastic-Secret" },
      { preset: "", format: "" as const, headerName: "" },
    ]
    const envelope = formatsFixture.cases[0]!.envelope as unknown as NotificationEnvelope
    const command = `. '${runbookFile}' -LibraryOnly
      $envelope = '${JSON.stringify(envelope).replace(/'/g, "''")}' | ConvertFrom-Json
      foreach ($pair in ('${JSON.stringify(pairs)}' | ConvertFrom-Json)) { (Get-TvWebhookBody -Envelope $envelope -Format $pair.format -Preset $pair.preset -DeviceVersion '1' -HeaderName $pair.headerName).contentType }`
    const sent = execFileSync(pwsh!, ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim().split(/\r?\n/)
    // Elastic Agent refuses anything but the exact value.
    expect(sent.slice(0, -1)).toEqual(pairs.slice(0, -1).map(({ preset, format }) => webhookBody(envelope, { format: format || "envelope-v1", deviceVersion: "1", datadog: preset === "datadog" }).contentType))
    expect(sent.at(-1)).toBe("application/json; charset=utf-8")
    expect(sent[pairs.findIndex(({ preset }) => preset === "elastic-agent")]).toBe("application/json")
  }, 60_000)

  it.runIf(Boolean(pwsh))("reports a missing webhook secret on a run without alerts", () => {
    const [run] = runDeliveryHarness(["-Scenario", "quiet", "-WebhookPreset", "datadog"])
    expect(run.posts).toEqual([])
    expect(run.heartbeat.lastError).toContain("The webhook preset datadog needs a secret")
    // A header without the secret it should carry. Leaving out both stays allowed.
    for (const preset of ["generic", "elastic-agent"]) {
      const [header] = runDeliveryHarness(["-Scenario", "quiet", "-WebhookPreset", preset, "-WebhookHeaderName", "X-Key"])
      expect(header.heartbeat.lastError).toContain("no webhook secret to send in that header")
    }
    expect(runDeliveryHarness(["-Scenario", "quiet", "-WebhookPreset", "elastic-agent"])[0].heartbeat.lastError).toBeNull()
    expect(runDeliveryHarness(["-Scenario", "quiet"])[0].heartbeat.lastError).toBeNull()
    expect(runDeliveryHarness(["-Scenario", "quiet", "-WebhookUrl", `https://hooks.example.test/${"a".repeat(2_000)}`])[0].heartbeat.lastError).toMatch(/^webhook: /)
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([400, 404])("fails the watcher job and ends delivery retries immediately after HTTP %s", (status) => {
    const [run] = runDeliveryHarness(["-Scenario", "only-webhook", "-WebhookStatus", String(status)], 1)
    expect(run.state.pendingEnvelopes).toEqual([])
    expect(run.state.deadEnvelopes.length).toBeGreaterThan(1)
    for (const entry of run.state.deadEnvelopes) {
      expect(entry).toMatchObject({
        attempts: 1, attemptsByChannel: { webhook: 1 }, deadChannels: ["webhook"],
        lastError: expect.stringContaining(String(status)),
      })
    }
    expect(run.runError).toContain("A notification destination exhausted its retries and its events need attention: webhook:")
    expect(run.heartbeat.lastError).toBe(run.runError)
    expect(run.posts).toHaveLength(run.state.deadEnvelopes.length)
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps state created concurrently on a conditional first-write conflict", () => {
    const [run] = runDeliveryHarness(["-Scenario", "race"])
    expect(run.createHeaders).toEqual(["*"])
    expect(run.state.sentEventIds).toContain("race-winner")
    expect(run.posts.length).toBeGreaterThan(0)
  }, 60_000)

  it.runIf(Boolean(pwsh))("preserves corrupt state and excludes old audit events even on the next run", () => {
    const [run] = runDeliveryHarness(["-Scenario", "corrupt"])
    expect(run.corruptCopy).toBe("{damaged")
    expect(run.output.join("\n")).toContain("state.json is unreadable")
    expect(run.state.recoveryFloor).toBe(run.state.watermark)
    expect(run.state.recoveryFloor).toBeTruthy()
    expect(run.firstPosts).toBe(0)
    expect(run.posts.map(({ host }: { host: string }) => host).sort()).toEqual(["contoso.webhook.office.com", "hooks.example.test"])
  }, 60_000)

  it("desktop setup adds Mail.Send and User.Read.All only with the notification switch", () => {
    expect(desktopApp).toContain("[switch]$IncludeNotifications")
    const at = desktopApp.indexOf("if ($IncludeNotifications)")
    expect(at).toBeGreaterThan(0)
    expect(desktopApp.indexOf('"Mail.Send"')).toBeGreaterThan(at)
    expect(desktopApp.indexOf('"GroupMember.Read.All"')).toBeLessThan(at)
    expect(desktopApp.indexOf('"User.Read.All"')).toBeGreaterThan(at)
  })

  it("runbook avoids type accelerators the Automation sandbox cannot resolve", () => {
    expect(runbook).not.toMatch(/\[(short|ushort|uint|ulong)\]/)
    expect(runbook).toContain("[System.Int16]")
    expect(runbook).toContain('$listText.IndexOf("<")')
    expect(setup).toContain("regional Automation account quota")
    expect(runbook).toContain("Mail send as $From failed with HTTP $statusCode")
    expect([...runbook].every((char) => char.codePointAt(0)! <= 0x7f)).toBe(true)
  })

  it("watcher and desktop queries exclude read operations server side", () => {
    expect(runbook).toContain("activityOperationType ne 'Get'")
    expect(runbook).toContain("activityOperationType ne 'Search'")
    const service = readFileSync(new URL("../src/main/features/notifications/service.ts", import.meta.url), "utf8")
    expect(service).toContain("activityOperationType ne 'Get'")
    expect(service).toContain("activityOperationType ne 'Search'")
  })

  it.runIf(Boolean(pwsh))("PowerShell renders the identical canonical digest as TypeScript", () => {
    const changes = fixture.events.map((event) => mapAuditEvent(event as AuditEventRaw)!)
    const expected = canonicalJson(intuneChangeDigest({ tenantId: fixture.tenantId, tenantName: fixture.tenantName, changes, includeActor: fixture.includeActor, source: "azure-watcher" }))
    const script = fileURLToPath(new URL("./fixtures/notifications/render-digest.ps1", import.meta.url))
    const output = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }).trim()
    expect(output).toBe(expected)
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell renders designed HTML mail with escaped tenant text", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/render-mail.ps1", import.meta.url))
    const html = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" })
    expect(html).toContain("TENUVAULT")
    expect(html).toContain(">Deleted</span>")
    expect(html).toContain("2026-10-17 10:00 UTC")
    expect(html).not.toContain("2026-10-17T10:00:00")
    expect(html).toContain("https://intune.microsoft.com")
    expect(html).not.toContain("<script>alert(1)</script>")
    expect(html).toContain("&lt;script&gt;")
    expect(runbook).toContain('BodyContentType "HTML"')
    expect(runbook).not.toContain("function Get-TvEmailText")
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell builds the identical flat JSON, Datadog and CEF bodies as TypeScript", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/render-formats.ps1", import.meta.url))
    const lines = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }).trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, string>)
    expect(lines.map((line) => line.name)).toEqual(formatsFixture.cases.map((entry) => entry.name))
    const decode = (value: string) => Buffer.from(value, "base64").toString("utf8")
    for (const line of lines) {
      const entry = formatsFixture.cases.find((candidate) => candidate.name === line.name)!
      const envelope = entry.envelope as unknown as NotificationEnvelope
      expect(decode(line.flat!)).toBe(entry.expected.flat)
      expect(decode(line.flat!)).toBe(flatJsonBody(envelope))
      expect(decode(line.datadog!)).toBe(entry.expected.datadog)
      expect(decode(line.cef!)).toBe(entry.expected.cef)
      expect(decode(line.cef!)).toBe(toCef(envelope, { deviceVersion: formatsFixture.deviceVersion, maxBytes: (entry as { maxBytes?: number }).maxBytes }))
      // Without format variables the watcher sends the canonical envelope as before.
      expect(decode(line.standard!)).toBe(canonicalJson(envelope))
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("the watcher sends a copied secret header, keeps signing for older setups and sends Sumo no secret", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/render-formats.ps1", import.meta.url))
    const results = Object.fromEntries(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Headers"], { encoding: "utf8" }).trim().split(/\r?\n/).map((line) => JSON.parse(line) as { name: string; headers?: Record<string, string>; error?: string }).map((entry) => [entry.name, entry.headers ?? { error: entry.error }]))
    const eventId = formatsFixture.cases[0]!.envelope.eventId
    const signature = (secret: string) => createHmac("sha256", secret).update("1792198800.BODY").digest("hex")
    expect(results.legacy).toEqual({ "X-TenuVault-Event-Id": eventId, "X-TenuVault-Timestamp": "1792198800", "X-TenuVault-Signature": signature("s3cret") })
    expect(results.splunk).toEqual({ "X-TenuVault-Event-Id": eventId, "X-Splunk-Request-Channel": formatsFixture.cases[0]!.envelope.tenant.id, Authorization: "Splunk hec-token" })
    expect(results.datadog).toEqual({ "X-TenuVault-Event-Id": eventId, "DD-API-KEY": "dd-key" })
    // A log platform preset without its header never falls back to signing.
    expect(results.elastic).toEqual({ "X-TenuVault-Event-Id": eventId, "X-Elastic-Secret": "shared" })
    expect(results.elasticNamed).toEqual({ "X-TenuVault-Event-Id": eventId, "X-Own": "shared" })
    expect(results.datadogEmpty?.error).toContain("needs a secret")
    expect(results.datadogBlank?.error).toContain("does not fit the header")
    // A signing key can be any text.
    expect(results.blankKey).toHaveProperty("X-TenuVault-Signature")
    expect(results.headerEmpty?.error).toContain("no webhook secret to send in that header")
    expect(results.elasticHeaderEmpty?.error).toContain("no webhook secret to send in that header")
    expect(results.elasticNone).toEqual({ "X-TenuVault-Event-Id": eventId })
    expect(results.sumo).toEqual({ "X-TenuVault-Event-Id": eventId })
    expect(results.none).toEqual({ "X-TenuVault-Event-Id": eventId })
    expect(results.forbidden?.error).toContain("not an allowed header name")
    expect(results.own?.error).toContain("not an allowed header name")
    expect(results.ownOther?.error).toContain("not an allowed header name")
    expect(results.restricted?.error).toContain("not an allowed header name")
    expect(results.spaces?.error).toContain("not an allowed header name")
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell builds the identical Teams card as TypeScript for every severity", () => {
    const changes = fixture.events.map((event) => mapAuditEvent(event as AuditEventRaw)!)
    const digest = intuneChangeDigest({ tenantId: fixture.tenantId, tenantName: fixture.tenantName, changes, includeActor: fixture.includeActor, source: "azure-watcher" })
    const script = fileURLToPath(new URL("./fixtures/notifications/render-teams.ps1", import.meta.url))
    for (const severity of ["info", "warning", "critical"] as const) {
      const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Severity", severity], { encoding: "utf8" }).trim()
      expect(output).toBe(canonicalJson(teamsWorkflowsPayload({ ...digest, severity })))
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell builds the identical Conditional Access digest and card as TypeScript", () => {
    const changes = entraFixture.events.map((event) => mapEntraAuditEvent(event as EntraAuditRaw)).filter((change) => change !== null)
    const digest = entraChangeDigest({ tenantId: entraFixture.tenantId, tenantName: entraFixture.tenantName, changes, includeActor: entraFixture.includeActor, source: "azure-watcher" })
    const script = fileURLToPath(new URL("./fixtures/notifications/render-entra.ps1", import.meta.url))
    const [digestJson, cardJson] = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }).trim().split(/\r?\n/)
    expect(digestJson).toBe(canonicalJson(digest))
    expect(cardJson).toBe(canonicalJson(teamsWorkflowsPayload(digest)))
    expect(digestJson).not.toContain("SECRET_MARKER")
    expect(digestJson).not.toContain("198.51.100.23")
  }, 60_000)

  it.runIf(Boolean(pwsh))("watcher ingestion pages, dedupes, restarts an expired continuation and keeps state on failure", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/ingest.ps1", import.meta.url))
    const [paged, restarted, failed, foreignSaved, foreignNext, pruning, capped, recovered, throttled, deferred] = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }).trim().split(/\r?\n/).map((line) => JSON.parse(line))
    // The known id, the failed strength create and the Core Directory event are left out.
    expect(paged.ids).toEqual([
      "Authentication Methods_bbbbbbbb-0000-0000-0000-000000000003_Y_3",
      "Authentication Methods_bbbbbbbb-0000-0000-0000-000000000004_Y_4",
      "IPCGraph_dddddddd-0000-0000-0000-000000000006_X_6",
      "IPCGraph_eeeeeeee-0000-0000-0000-000000000007_X_7",
    ])
    expect(paged.newest).toBe("2026-11-04T08:10:00.000Z")
    expect(paged.continuation).toBeNull()
    expect(paged.calls).toEqual(["https://graph.microsoft.com/v1.0/fresh", "https://graph.microsoft.com/v1.0/next?page=2"])
    expect(restarted.calls[0]).toBe("https://graph.microsoft.com/v1.0/expired")
    expect(restarted.calls[1]).toBe("https://graph.microsoft.com/v1.0/fresh")
    expect(restarted.error).toBeNull()
    expect(failed.ids).toEqual([])
    expect(failed.newest).toBe("2026-11-03T22:00:00.000Z")
    expect(failed.continuation).toBe("https://graph.microsoft.com/v1.0/saved")
    expect(failed.error).toContain("Conditional Access audit ingestion failed")
    // The Graph token only ever goes to Microsoft Graph.
    expect(foreignSaved.calls[0]).toBe("https://graph.microsoft.com/v1.0/fresh")
    expect(foreignSaved.calls.every((url: string) => url.startsWith("https://graph.microsoft.com/"))).toBe(true)
    expect(foreignNext.calls.every((url: string) => url.startsWith("https://graph.microsoft.com/"))).toBe(true)
    expect(foreignNext.error).toContain("not a Microsoft Graph address")
    expect(foreignNext.ids).toEqual([])
    // A run that stopped inside a page keeps every dedupe id until that page is read again.
    expect(pruning.ids).toEqual(["new"])
    expect([...pruning.kept].sort()).toEqual(["new", "old"])
    // A run stopped by the cap keeps its continuation and does not move the watermark past unread pages.
    expect(capped.ids).toHaveLength(500)
    expect(capped.continuation).toBe("https://graph.microsoft.com/v1.0/fresh")
    expect(capped.newest).toBe("2026-11-03T22:00:00.000Z")
    // After the continuation expires, the restart brings the events the capped run did not reach, and none twice.
    expect(recovered.calls).toEqual(["https://graph.microsoft.com/v1.0/expired", "https://graph.microsoft.com/v1.0/fresh"])
    expect(recovered.ids).toHaveLength(21)
    expect(recovered.ids.filter((id: string) => capped.ids.includes(id))).toEqual([])
    expect(recovered.continuation).toBeNull()
    expect(recovered.newest).toBe("2026-11-04T09:00:00.000Z")
    expect(throttled.calls).toEqual([...paged.calls, paged.calls[1]])
    expect(throttled.sleeps).toEqual([3])
    expect(throttled.ids).toEqual(paged.ids)
    expect(throttled.error).toBeNull()
    expect(deferred.calls).toEqual(paged.calls)
    expect(deferred.sleeps).toEqual([])
    expect(deferred.ids).toEqual(paged.ids.slice(0, 2))
    expect(deferred.continuation).toBe(paged.calls[1])
    expect(deferred.newest).toBe("2026-11-03T22:00:00.000Z")
    expect(deferred.error).toContain("Too many requests")
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell builds the identical card for every layout in the matrix", () => {
    const changes = fixture.events.map((event) => mapAuditEvent(event as AuditEventRaw)!)
    const envelopes = [
      intuneChangeDigest({ tenantId: fixture.tenantId, tenantName: fixture.tenantName, changes, includeActor: true, source: "azure-watcher" }),
      entraChangeDigest({ tenantId: entraFixture.tenantId, tenantName: entraFixture.tenantName, changes: entraFixture.events.map((event) => mapEntraAuditEvent(event as EntraAuditRaw)).filter((change) => change !== null), includeActor: false, source: "azure-watcher" }),
      backupEvent({ tenantId: fixture.tenantId, tenantName: null, status: "Failed", backupFolder: "backup-2026-10-17-020000", occurredAt: "2026-10-17T02:05:00.000Z", totalPolicies: 0, failures: 3, failedTypes: ["Apps"], trigger: "scheduled", source: "azure-watcher" }),
      testEvent({ tenantId: fixture.tenantId, tenantName: "Contoso", occurredAt: "2026-10-17T10:00:00.000Z", channelTitle: "IT [Ops]", source: "azure-watcher" }),
    ]
    const dir = mkdtempSync(join(tmpdir(), "tv-layouts-"))
    const envelopesPath = join(dir, "envelopes.json")
    writeFileSync(envelopesPath, JSON.stringify(envelopes))
    const script = fileURLToPath(new URL("./fixtures/notifications/render-layouts.ps1", import.meta.url))
    const lines = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-EnvelopesPath", envelopesPath], { encoding: "utf8" }).trim().split(/\r?\n/)
    const expected = Object.values(layoutFixture.styles).flatMap((raw) => envelopes.map((envelope) => canonicalJson(teamsWorkflowsPayload(envelope, parseCardStyle(raw)))))
    expect(lines).toHaveLength(expected.length)
    lines.forEach((line, index) => expect(line, `style/envelope pair ${index}`).toBe(expected[index]))
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell shortens oversized cards exactly like TypeScript, under the Teams limit", () => {
    const huge = (character: string) => character.repeat(2000)
    const envelopes = ["a", ".", "\u00fc"].map((character) => buildEnvelope({
      type: "intune.change", severity: "critical", tenantId: fixture.tenantId, tenantName: huge(character), occurredAt: "2026-11-05T08:42:00.000Z", naturalKey: `huge-${character}`,
      title: huge(character), summary: huge(character),
      details: Array.from({ length: 20 }, () => ({ label: huge(character), value: huge(character) })),
      items: Array.from({ length: 20 }, () => ({ title: huge(character), detail: huge(character), actor: huge(character), at: "2026-11-05T08:42:00.000Z" })),
      moreCount: 5, source: "azure-watcher",
    }))
    const dir = mkdtempSync(join(tmpdir(), "tv-oversized-"))
    const envelopesPath = join(dir, "envelopes.json")
    writeFileSync(envelopesPath, JSON.stringify(envelopes))
    const script = fileURLToPath(new URL("./fixtures/notifications/render-oversized.ps1", import.meta.url))
    const lines = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-EnvelopesPath", envelopesPath], { encoding: "utf8" }).trim().split(/\r?\n/)
    envelopes.forEach((envelope, index) => {
      const payload = teamsWorkflowsPayload(envelope)
      expect(teamsPayloadBytes(payload)).toBeLessThanOrEqual(TEAMS_MESSAGE_BUDGET_BYTES)
      expect(lines[index]).toBe(canonicalJson(payload))
    })
  }, 120_000)

  it.runIf(Boolean(pwsh))("PowerShell drops an oversized note exactly like TypeScript", () => {
    const envelope = buildEnvelope({ type: "test", severity: "info", tenantId: fixture.tenantId, occurredAt: "2026-11-05T08:42:00.000Z", naturalKey: "note", title: ".".repeat(200), summary: "Test.", source: "azure-watcher" })
    const raw = { hidden: [], noteText: "{title}".repeat(42), noteMinSeverity: "info" }
    const dir = mkdtempSync(join(tmpdir(), "tv-note-"))
    writeFileSync(join(dir, "envelopes.json"), JSON.stringify([envelope]))
    writeFileSync(join(dir, "style.json"), JSON.stringify(raw))
    const script = fileURLToPath(new URL("./fixtures/notifications/render-oversized.ps1", import.meta.url))
    const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-EnvelopesPath", join(dir, "envelopes.json"), "-StylePath", join(dir, "style.json")], { encoding: "utf8" }).trim()
    const payload = teamsWorkflowsPayload(envelope, parseCardStyle(raw))
    expect(teamsPayloadBytes(payload)).toBeLessThanOrEqual(TEAMS_MESSAGE_BUDGET_BYTES)
    expect(output).toBe(canonicalJson(payload))
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell turns cloud backup notes into the same backup events as TypeScript", () => {
    const script = fileURLToPath(new URL("./fixtures/notifications/render-outcomes.ps1", import.meta.url))
    // System.Text.Json on PowerShell 7, ConvertFrom-Json on the watcher's 5.1 runtime: both must agree.
    // The fallback keeps times as text only on 5.1 and, with -DateKind String, on 7.5 and later;
    // 7.2 to 7.4 always have System.Text.Json, so only a host with -DateKind can stand in for 5.1.
    const run = (parser: string) => execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Parser", parser], { encoding: "utf8" }).trim().split(/\r?\n/)
    const lines = run("SystemTextJson")
    const hasDateKind = execFileSync(pwsh!, ["-NoProfile", "-Command", "(Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')"], { encoding: "utf8" }).trim() === "True"
    if (hasDateKind) expect(run("ConvertFromJson")).toEqual(lines)
    const expected = outcomeFixture.notes.map((note) => {
      const outcome = parseCloudOutcome(note, outcomeFixture.tenantId)
      return outcome ? canonicalJson(cloudOutcomeEvent(outcome, outcomeFixture.tenantId, outcomeFixture.tenantName)) : "null"
    })
    expect(lines).toEqual(expected)
    // Rejected: other tenant, newer schema, path-like folder, bad status, a field wrapped in a list,
    // a trailing newline, non-ASCII digits, a missing backupFolder key, a time without a zone, and impossible times
    // (Feb 30, T24:00, an offset past 14 hours, before year 1).
    expect(expected.filter((line) => line === "null")).toHaveLength(13)
  }, 60_000)

  it.runIf(Boolean(pwsh))("PowerShell matches TypeScript on live-shaped read and assignment events", () => {
    const changes = liveFixture.events.map((event) => mapAuditEvent(event as AuditEventRaw)).filter((change) => change !== null)
    expect(changes.map((change) => change.changeType)).toEqual(["assigned", "unassigned", "created"])
    const expected = canonicalJson(intuneChangeDigest({ tenantId: liveFixture.tenantId, tenantName: liveFixture.tenantName, changes, includeActor: liveFixture.includeActor, source: "azure-watcher" }))
    const script = fileURLToPath(new URL("./fixtures/notifications/render-digest.ps1", import.meta.url))
    const livePath = fileURLToPath(new URL("./fixtures/notifications/audit-live.json", import.meta.url))
    const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-FixturePath", livePath], { encoding: "utf8" }).trim()
    expect(output).toBe(expected)
  }, 60_000)
})

it.runIf(Boolean(pwsh))("checks each profile's cadence and dedupes a continuous failure", () => {
  const script = fileURLToPath(new URL("./fixtures/notifications/profile-freshness.ps1", import.meta.url))
  const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }))
  expect(result.initial).toEqual([])
  expect(result.late).toMatchObject([{
    type: "backup.missed",
    summary: "Backup profile 'daily' has not completed since 2026-11-01T00:00:00.000Z (expected every 24 hours).",
  }])
  expect(result.deduped).toEqual([])
  expect(result.recovered).toEqual([])
  expect(result.weeklyLate).toEqual(expect.arrayContaining([expect.objectContaining({
    type: "backup.missed",
    summary: "Backup profile 'weekly' has not completed since 2026-11-01T00:00:00.000Z (expected every 168 hours).",
  })]))
})
