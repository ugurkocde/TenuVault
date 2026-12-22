# Runs the whole watcher runbook once against in-memory stand-ins for Automation variables,
# the managed identity endpoint, blob storage, Microsoft Graph and the webhook and Teams
# endpoints, then prints one JSON line: what was posted where, the heartbeat, and the
# runbook output. The watcher tests use it to check where the alerts come from.
param(
    [Parameter(Mandatory)][string]$AlertsBlobPath,
    [Parameter(Mandatory)][string]$AlertsVariablePath,
    [string]$LastGoodPath,
    [switch]$AlertsReadFails,
    [switch]$LastGoodReadFails,
    [string]$Scenario,
    [string]$UrlsJson,
    [int]$WebhookStatus,
    [string]$WebhookPreset,
    [string]$WebhookHeaderName,
    [string]$WebhookUrl,
    [string]$RetryAfter,
    [string]$BackupOutcomePath
)

$ErrorActionPreference = "Stop"
$runbook = Join-Path $PSScriptRoot "../../../resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1"
$fixture = Get-Content (Join-Path $PSScriptRoot "alert-live.json") -Raw | ConvertFrom-Json

class TvHttpError : System.Exception {
    [object]$Response
    TvHttpError([int]$code) : base("The remote server returned an error: ($code).") { $this.Response = [pscustomobject]@{ StatusCode = $code } }
}

$global:TvRunVariables = @{
    TenuVaultTenantId = $fixture.tenantId
    TenuVaultTenantName = "Contoso"
    TenuVaultStorageAccount = "tvlab"
    TenuVaultWebhookUrl = "https://hooks.example.test/watcher"
    TenuVaultTeamsWebhookUrl = "https://contoso.webhook.office.com/workflows/watcher"
    TenuVaultMissedBackupHours = "8760"
    TenuVaultIncludeActor = "true"
}
if ($WebhookUrl) { $global:TvRunVariables["TenuVaultWebhookUrl"] = $WebhookUrl }
if ($WebhookPreset) { $global:TvRunVariables["TenuVaultWebhookPreset"] = $WebhookPreset }
if ($WebhookHeaderName) { $global:TvRunVariables["TenuVaultWebhookHeaderName"] = $WebhookHeaderName }
$variableText = Get-Content -LiteralPath $AlertsVariablePath -Raw
if ($variableText) { $global:TvRunVariables["TenuVaultAlertRules"] = $variableText.Trim() }
$global:TvRunBlobs = @{}
if (Test-Path -LiteralPath $AlertsBlobPath) {
    $global:TvRunBlobs["tenuvault-notification-state/alerts.json"] = [string](Get-Content -LiteralPath $AlertsBlobPath -Raw)
}
if ($LastGoodPath) {
    $global:TvRunBlobs["tenuvault-notification-state/alerts-last-good.json"] = Get-Content -LiteralPath $LastGoodPath -Raw
}
$global:TvRunAlertsReadFails = [bool]$AlertsReadFails
$global:PSPrivateMetadata = @{ JobId = [guid]"55555555-5555-4555-8555-555555555555" }
$global:TvLastGoodReadFails = [bool]$LastGoodReadFails
$global:TvMails = [System.Collections.Generic.List[object]]::new()
$global:TvAuditReads = 0
$global:TvReportRecorded = $false
$global:TvStateWrites = 0
$global:TvHeartbeats = [System.Collections.Generic.List[object]]::new()
$global:TvLeaseActions = [System.Collections.Generic.List[string]]::new()
$global:TvLeaseLost = $false
$global:TvRunPosts = [System.Collections.Generic.List[object]]::new()
$global:TvRunAudit = $fixture.intune
$global:TvRunAudit[0].actor.applicationId = "44444444-0000-0000-0000-000000000004"
$global:TvRunWebhookStatus = $WebhookStatus
$global:TvRunRetryAfter = $RetryAfter
$global:TvRunCreateHeaders = [System.Collections.Generic.List[string]]::new()
$global:TvRunRace = $Scenario -eq "race"
$stateKey = "tenuvault-notification-state/state.json"
if ($Scenario -eq "quiet") { $global:TvRunAudit = @() }
# An alert with a name waits for its next attempt while the configuration is cleared and names are turned off.
if ($Scenario -eq "names-turned-off") {
    $global:TvRunAudit = @()
    $global:TvRunVariables["TenuVaultIncludeActor"] = "false"
    $global:TvRunBlobs[$stateKey] = ConvertTo-Json -Depth 8 -Compress @{
        watermark = [DateTime]::UtcNow.ToString("o")
        pendingEnvelopes = @(@{
            attempts = 1; deliveredChannels = @(); deadChannels = @(); intendedChannels = @("webhook", "teams")
            envelope = [ordered]@{
                schema = "tenuvault.notification/v1"; eventId = "a" * 64; type = "intune.massChange"; severity = "critical"
                tenant = @{ id = $fixture.tenantId; name = "Contoso" }; occurredAt = [DateTime]::UtcNow.ToString("o"); title = "2 policies deleted"; summary = "2 policies deleted."
                details = @(); items = @(@{ name = "WiFi"; type = "Policy"; change = "deleted"; actor = "megan@contoso.example" }); moreCount = 1; source = "azure-watcher"
            }
        })
    }
}
if ($Scenario -eq "only-webhook") { $global:TvRunVariables.Remove("TenuVaultTeamsWebhookUrl") }
if ($Scenario -eq "corrupt") {
    $global:TvRunBlobs[$stateKey] = "{damaged"
    foreach ($event in $global:TvRunAudit) { $event.activityDateTime = [DateTime]::UtcNow.AddMinutes(-5).ToString("o") }
}

if ($Scenario -eq "filtered-audit") {
    $eventTime = [DateTime]::UtcNow.AddMinutes(-5).ToString("o")
    foreach ($event in @($global:TvRunAudit) + @($fixture.entra)) { $event.activityDateTime = $eventTime }
    $fixture.entra[0].initiatedBy.app.appId = "44444444-0000-0000-0000-000000000004"
    $global:TvEntraAudit = $fixture.entra
}
if ($Scenario -in @("verify-mail", "change-report", "unverified-mail")) {
    $global:TvRunVariables["TenuVaultMailSender"] = "watcher@example.test"
    $global:TvRunVariables["TenuVaultMailProbeMailbox"] = "probe@example.test"
}
$reportName = "cloud-change-reports/backup-2026-10-17-120000.json"
$reportKey = "tenuvault-backup-results/$reportName"
if ($Scenario -in @("idle-paused", "change-report")) {
    $now = [DateTime]::UtcNow.ToString("o")
    $global:TvRunBlobs[$stateKey] = ConvertTo-Json -Compress @{
        watermark = $now
        entraWatermark = "2026-10-17T12:00:00.000Z"
        mailVerified = $true
        mailVerifiedSender = "watcher@example.test"
        mailVerifiedAt = $now
    }
}
if ($Scenario -eq "change-report") {
    $global:TvRunVariables["TenuVaultReportRecipients"] = "security@example.test"
    $global:TvRunBlobs[$reportKey] = ConvertTo-Json -Depth 6 -Compress @{
        schema = "tenuvault.cloud-change-report/v1"
        tenantId = $fixture.tenantId
        backupFolder = "backup-2026-10-17-120000"
        createdAt = $now
        email = @{
            severity = "info"; title = "Cloud change report"; summary = "One change."
            naturalKey = "report-1"; occurredAt = $now; moreCount = 0
        }
        files = @()
    }
}
$global:TvRunOutcomeName = $null
if ($BackupOutcomePath) {
    $outcomeText = Get-Content -LiteralPath $BackupOutcomePath -Raw
    $outcome = ConvertFrom-Json $outcomeText
    $global:TvRunVariables.TenuVaultTenantId = $outcome.tenantId
    $global:TvRunOutcomeName = "cloud-backup-outcomes/$($outcome.backupFolder).json"
    $global:TvRunBlobs["tenuvault-backup-results/$global:TvRunOutcomeName"] = $outcomeText
    $global:TvRunAudit = @()
}

function global:Get-AutomationVariable { param([string]$Name) if ($global:TvRunVariables.ContainsKey($Name)) { return $global:TvRunVariables[$Name] } throw "Variable $Name not found." }
function global:Start-Sleep { }

function global:Invoke-RestMethod {
    param([string]$Uri, [hashtable]$Headers, [string]$Method = "Get", $Body, [string]$ContentType, [int]$TimeoutSec)
    if ($Uri -like "http://169.254.169.254/*") {
        $claims = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"oid":"33333333-3333-4333-8333-333333333333"}')).TrimEnd("=").Replace("+", "-").Replace("/", "_")
        return [pscustomobject]@{ access_token = "header.$claims.signature" }
    }
    if ($Uri -like "https://graph.microsoft.com/*deviceManagement/auditEvents*") {
        $global:TvAuditReads++
        return [pscustomobject]@{ value = @($global:TvRunAudit) }
    }
    if ($Uri -like "https://graph.microsoft.com/*/auditLogs/directoryAudits?*") {
        $global:TvAuditReads++
        return [pscustomobject]@{ value = @($global:TvEntraAudit) }
    }
    if ($Method -eq "Post" -and $Uri -like "https://graph.microsoft.com/*/users/*/sendMail") {
        $from = [uri]::UnescapeDataString(($Uri -split "/")[-2])
        if ($from -eq $global:TvRunVariables["TenuVaultMailProbeMailbox"]) { throw [TvHttpError]::new(403) }
        $global:TvMails.Add([pscustomobject]@{ from = $from; body = ([Text.Encoding]::UTF8.GetString([byte[]]$Body) | ConvertFrom-Json) })
        return
    }
    if ($Uri -like "https://graph.microsoft.com/*") { return [pscustomobject]@{ value = @() } }
    throw "Unexpected REST call to $Uri"
}

function global:Invoke-WebRequest {
    param([string]$Uri, [string]$Method = "Get", [hashtable]$Headers, $Body, [string]$ContentType, [switch]$UseBasicParsing, [int]$TimeoutSec, [int]$MaximumRedirection)
    $response = { param($code, $content) [pscustomobject]@{ StatusCode = $code; Content = $content; Headers = @{} } }
    if ($Uri -like "https://tvlab.blob.core.windows.net/*") {
        $path = ([uri]$Uri).AbsolutePath.TrimStart("/")
        $query = ([uri]$Uri).Query
        if ($query -like "*comp=lease*") {
            $action = $Headers["x-ms-lease-action"]
            $global:TvLeaseActions.Add($action)
            if ($action -eq "renew" -and $global:TvLeaseLost) { throw [TvHttpError]::new(412) }
            return (& $response 201 "")
        }
        if ($query -like "*comp=list*") {
            $blobs = if ($query -like "*prefix=cloud-change-reports*" -and $global:TvRunBlobs.ContainsKey($reportKey)) { "<Blob><Name>$reportName</Name></Blob>" }
            $note = $global:TvRunBlobs["tenuvault-backup-results/$global:TvRunOutcomeName"]
            if ($path -eq "tenuvault-backup-results" -and $query -like "*prefix=cloud-backup-outcomes*" -and $note) {
                $length = [Text.Encoding]::UTF8.GetByteCount($note)
                $blobs = "<Blob><Name>$global:TvRunOutcomeName</Name><Properties><Content-Length>$length</Content-Length></Properties></Blob>"
            }
            return (& $response 200 "<EnumerationResults><Blobs>$blobs</Blobs><NextMarker /></EnumerationResults>")
        }
        if ($Method -eq "Put") {
            if ($path -eq $stateKey) { $global:TvStateWrites++ }
            if ($path -eq "tenuvault-notification-state/state.json" -and -not $global:TvRunBlobs.ContainsKey($path)) {
                $global:TvRunCreateHeaders.Add([string]$Headers["If-None-Match"])
                if ($global:TvRunRace -and $Headers["If-None-Match"] -eq "*") {
                    $global:TvRunBlobs[$path] = '{"watermark":"2026-10-17T00:00:00.000Z","sentEventIds":["race-winner"]}'
                    throw [TvHttpError]::new(412)
                }
            }
            $global:TvRunBlobs[$path] = [Text.Encoding]::UTF8.GetString([byte[]]$Body)
            if ($path -eq "tenuvault-notification-state/heartbeat.json") {
                $global:TvHeartbeats.Add(($global:TvRunBlobs[$path] | ConvertFrom-Json))
            }
            return (& $response 201 "")
        }
        if ($Method -eq "Delete") {
            if ($path -eq $reportKey) {
                $global:TvReportRecorded = ($global:TvRunBlobs[$stateKey] | ConvertFrom-Json).deliveredReports -contains $reportName
            }
            $global:TvRunBlobs.Remove($path)
            return (& $response 202 "")
        }
        if ($path -eq $reportKey -and $global:TvRunBlobs.ContainsKey($path)) {
            return [pscustomobject]@{ RawContentStream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($global:TvRunBlobs[$path])) }
        }
        if ($path -eq "tenuvault-notification-state/alerts-last-good.json" -and $Scenario -eq "cleared-during-cache") {
            # Setup won the lease after a slow configuration read and cleared both files.
            $global:TvLeaseLost = $true
            $global:TvRunBlobs.Remove("tenuvault-notification-state/alerts.json")
            $global:TvRunBlobs.Remove($path)
            throw [TvHttpError]::new(404)
        }
        if ($global:TvLastGoodReadFails -and $path -eq "tenuvault-notification-state/alerts-last-good.json") { throw [TvHttpError]::new(403) }
        if ($Scenario -eq "long-config-error" -and $path -eq "tenuvault-notification-state/alerts.json") {
            throw ("Read failed at https://storage.example.test/secret?sig=hidden " + ("x" * 550))
        }
        if ($global:TvRunAlertsReadFails -and $path -eq "tenuvault-notification-state/alerts.json") { throw [TvHttpError]::new(403) }
        if ($global:TvRunBlobs.ContainsKey($path)) { return (& $response 200 $global:TvRunBlobs[$path]) }
        throw [TvHttpError]::new(404)
    }
    if ($Uri -eq $global:TvRunVariables["TenuVaultWebhookUrl"] -or $Uri -eq $global:TvRunVariables["TenuVaultTeamsWebhookUrl"]) {
        $text = if ($Body -is [byte[]]) { [Text.Encoding]::UTF8.GetString($Body) } else { [string]$Body }
        $global:TvRunPosts.Add([pscustomobject]@{ host = ([uri]$Uri).Host; body = $text })
        if ($global:TvRunWebhookStatus -and $Uri -eq $global:TvRunVariables["TenuVaultWebhookUrl"]) {
            $errorResponse = [TvHttpError]::new($global:TvRunWebhookStatus)
            $errorResponse.Response | Add-Member -NotePropertyName Headers -NotePropertyValue @{ "Retry-After" = $global:TvRunRetryAfter }
            throw $errorResponse
        }
        return (& $response 202 "")
    }
    throw "Unexpected web request to $Uri"
}

if ($UrlsJson) {
    $originalVariables = $global:TvRunVariables.Clone()
    $originalBlobs = $global:TvRunBlobs.Clone()
    foreach ($url in ($UrlsJson | ConvertFrom-Json)) {
        foreach ($variable in @("TenuVaultWebhookUrl", "TenuVaultTeamsWebhookUrl")) {
            $global:TvRunVariables = $originalVariables.Clone()
            $global:TvRunVariables[$variable] = $url
            $global:TvRunBlobs = $originalBlobs.Clone()
            $global:TvRunPosts.Clear()
            $messages = [System.Collections.Generic.List[string]]::new()
            $urlRunError = $null
            try {
                & $runbook *>&1 | ForEach-Object { $messages.Add([string]$_) }
            } catch {
                $urlRunError = $_.Exception.Message
            }
            $nextState = $global:TvRunBlobs[$stateKey] | ConvertFrom-Json
            Write-Output (ConvertTo-Json -Depth 6 -Compress @{
                posts = @($global:TvRunPosts | ForEach-Object { $_.host })
                dead = @($nextState.deadEnvelopes)
                output = $messages.ToArray()
                runError = $urlRunError
            })
        }
    }
    return
}

$output = [System.Collections.Generic.List[string]]::new()
$runError = $null
try {
    & $runbook -VerifyMailOnly:($Scenario -in @("verify-mail", "verify-no-sender")) *>&1 | ForEach-Object { $output.Add([string]$_) }
} catch {
    $runError = $_.Exception.Message
}
$stateAfter = $global:TvRunBlobs[$stateKey] | ConvertFrom-Json
$firstPosts = $global:TvRunPosts.Count
if ($Scenario -eq "corrupt") { $global:TvRunAudit[0].activityDateTime = [DateTime]::UtcNow.ToString("o") }
if ($Scenario -in @("corrupt", "cooldown-rerun")) {
    & $runbook *>&1 | ForEach-Object { $output.Add([string]$_) }
}
$corruptCopy = $global:TvRunBlobs.Keys | Where-Object { $_ -like "*/state.corrupt-*.json" } | Select-Object -First 1
$titles = foreach ($post in $global:TvRunPosts) {
    $parsed = $post.body | ConvertFrom-Json
    $title = if ($parsed.title) { $parsed.title } elseif ($parsed.attachments) { $parsed.attachments[0].content.body[0].text } else { "?" }
    [pscustomobject]@{ host = $post.host; title = [string]$title; envelopeTitle = [string]$parsed.title; body = $post.body }
}
$heartbeat = $global:TvRunBlobs["tenuvault-notification-state/heartbeat.json"] | ConvertFrom-Json
Write-Output (ConvertTo-Json -Depth 15 -Compress ([ordered]@{
    posts = @($titles)
    firstPosts = $firstPosts
    webhookEnvelopes = @($global:TvRunPosts | Where-Object { $_.host -eq "hooks.example.test" } | ForEach-Object { $_.body })
    outcomeConsumed = $global:TvRunOutcomeName -and -not $global:TvRunBlobs.ContainsKey("tenuvault-backup-results/$global:TvRunOutcomeName")
    heartbeat = $heartbeat
    heartbeats = $global:TvHeartbeats.ToArray()
    leaseActions = $global:TvLeaseActions.ToArray()
    state = $stateAfter
    createHeaders = @($global:TvRunCreateHeaders.ToArray())
    corruptCopy = if ($corruptCopy) { $global:TvRunBlobs[$corruptCopy] } else { $null }
    lastGood = $global:TvRunBlobs["tenuvault-notification-state/alerts-last-good.json"]
    output = $output.ToArray()
    runError = $runError
    mails = $global:TvMails.ToArray()
    auditReads = $global:TvAuditReads
    reportRecorded = $global:TvReportRecorded
    reportDeleted = $Scenario -eq "change-report" -and -not $global:TvRunBlobs.ContainsKey($reportKey)
    stateWrites = $global:TvStateWrites
}))
if ($runError) { exit 1 }
