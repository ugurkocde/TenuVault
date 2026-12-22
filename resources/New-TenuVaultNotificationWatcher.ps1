<#
.SYNOPSIS
    Creates the Azure Automation watcher that sends TenuVault notifications when the
    desktop app is closed.

.DESCRIPTION
    Run this script as an Azure administrator. The script:

      * creates or reuses a resource group and an Azure Automation account with a
        system assigned managed identity
      * imports the sibling runbook runbooks/Invoke-TenuVaultNotificationCheck.ps1
        and publishes it (running the script again upgrades the published runbook)
      * creates the tenuvault-notification-state container in the backup storage
        account for watcher state and heartbeat blobs, and the tenuvault-backup-results
        container where cloud backups leave their result notes
      * grants the managed identity "Storage Blob Data Reader" on the intune-backups
        container only, and "Storage Blob Data Contributor" on the
        tenuvault-notification-state and tenuvault-backup-results containers only
      * writes the TenuVault configuration values as Automation variables, with the
        webhook URL, webhook secret and Teams URL stored encrypted when provided
      * links the runbook to a recurring schedule (hourly by default, or every 15, 20
        or 30 minutes with -ScheduleIntervalMinutes)
      * with -GrantGraphRoles, also assigns the Microsoft Graph application roles
        the identity needs (DeviceManagementApps.Read.All, plus Mail.Send with
        -IncludeMailSend) and prints a consent receipt. No group read role is
        granted: the runbook never resolves groups, mail recipients are plain
        addresses

    Without -GrantGraphRoles a Global Administrator must assign those Graph roles to
    the managed identity before the watcher can read audit events. The script prints
    the exact roles either way.

    Running the script again with the same parameters changes nothing that already
    matches, except that the runbook draft is refreshed from the sibling file and
    published again, which is how watcher upgrades ship.

    With -Remove the script deletes the schedule link, the schedule, the runbook and
    the Automation variables, and lists the Graph application roles to revoke by
    hand. The Automation account, the storage account and the state container are
    left in place.

    The script needs Az.Accounts, Az.Resources, Az.Automation and Az.Storage, plus an
    account that can create Automation accounts and assign roles (for example Owner,
    or Contributor plus User Access Administrator on the resource group).
    -GrantGraphRoles additionally needs Microsoft.Graph.Authentication and a Global
    Administrator account.

.PARAMETER TenantId
    Entra tenant id (GUID) the watcher reports on. Stored in the Automation variable
    TenuVaultTenantId. The runbook refuses to run when its saved state belongs to
    another tenant.

.PARAMETER StorageAccountName
    The storage account that holds the intune-backups container (see
    New-TenuVaultStorage.ps1). The state container is created in the same account.

.PARAMETER SubscriptionId
    Subscription to create the resources in. Defaults to the current Az context.

.PARAMETER ResourceGroupName
    Resource group for the Automation account, created when missing.
    Default: "rg-tenuvault-backups".

.PARAMETER Location
    Azure region, required when the resource group or the Automation account is
    created. An existing resource group keeps its region.

.PARAMETER AutomationAccountName
    Name of the Automation account. Default: "aa-tenuvault-notifications".

.PARAMETER TenantName
    Optional friendly tenant name shown in notification titles.

.PARAMETER ScheduleIntervalHours
    How often the watcher runs, in hours. Default: 1.

.PARAMETER ScheduleIntervalMinutes
    Run the watcher more often than hourly: 15, 20 or 30 minutes (60 is the same as
    hourly). Azure Automation schedules run at most once an hour, so the script creates
    one hourly schedule per run in the hour, spread evenly: TenuVaultNotificationCheck
    and TenuVaultNotificationCheck-2 up to -4. A rerun without it goes back to the
    -ScheduleIntervalHours schedule and removes the extra ones. Every run is a job in
    the Automation account: 15 minutes means about 2,900 jobs a month, so check the job
    minutes against the free monthly allowance of Azure Automation. Overlapping runs
    are safe: a run that finds the state lease taken exits without sending.

.PARAMETER WebhookUrl
    Optional https URL that receives one POST per event. Stored as an encrypted
    Automation variable. It replaces the saved webhook as a whole: pass
    -WebhookSecret with it ("" for none) and the format, preset and header name you
    need. Without -WebhookUrl, the saved webhook stays as it is.

.PARAMETER WebhookSecret
    Optional secret of the webhook. A log platform preset sends it in its own header
    (a Splunk HEC token, a Datadog API key). A generic webhook sends it in
    -WebhookHeaderName, or, without that, never sends it: it is then the key of the
    HMAC SHA256 signature in X-TenuVault-Signature, with the signing time in
    X-TenuVault-Timestamp. Required for the presets splunk-raw and datadog, not used
    for sumo. Stored as an encrypted Automation variable.

.PARAMETER WebhookFormat
    Optional webhook body format: envelope-v1 (Standard JSON), flat-json (one flat
    object per event) or cef (one ArcSight CEF line). Without it, a generic webhook
    sends envelope-v1 and every other preset flat-json. Use the format of the
    TenuVault webhook channel. Needs -WebhookUrl.

.PARAMETER WebhookPreset
    Optional destination preset of the TenuVault webhook channel: generic,
    splunk-raw, datadog, sumo or elastic-agent. splunk-raw puts "Splunk " in front
    of the secret, datadog sends the Datadog log array, sumo sends no secret.
    Needs -WebhookUrl.

.PARAMETER WebhookHeaderName
    Optional header that carries -WebhookSecret on a generic webhook or an Elastic
    Agent (X-Elastic-Secret when empty). splunk-raw and datadog always use their own
    header. Needs -WebhookUrl. Without it, the secret of a generic webhook is the
    signing key.

.PARAMETER TeamsWebhookUrl
    Optional Teams Workflows webhook URL that receives an Adaptive Card per event.
    Stored as an encrypted Automation variable.

.PARAMETER MailSender
    Optional mailbox the watcher sends mail from, with Mail.Send granted through
    -IncludeMailSend. Restrict that role to this mailbox with an Exchange
    application access policy afterwards, then run the runbook once with
    -VerifyMailOnly to unlock mail delivery.

.PARAMETER MailRecipients
    Optional mail recipients for notification mail.

.PARAMETER ReportRecipients
    Optional recipients of the change reports cloud backups leave when the cloud backup setup
    ran with -ChangeReport Names or Full. Any address, inside or outside your organization.
    Without it, change reports go to -MailRecipients. Sent from -MailSender after verification.

.PARAMETER MailProbeMailbox
    Optional mailbox outside the Exchange application access policy scope. The
    -VerifyMailOnly run must fail to send as this mailbox, which proves Mail.Send
    is restricted to -MailSender.

.PARAMETER AlertEmail
    Email address for failure alerting. When set, an Azure Monitor action group
    with this receiver and a metric alert for failed Automation jobs are created
    or updated through ARM REST calls, before the schedule is linked. When alert
    creation fails the script stops: the watcher does not run on a schedule
    without its failure alert. One of -AlertEmail or -NoFailureAlert is
    required: without either the script stops before writing anything, because
    a watcher that fails silently is worse than no watcher.

.PARAMETER NoFailureAlert
    Explicitly accept having no Azure Monitor failure alert for the watcher.
    Failed scheduled runs will then only be visible in the Automation job list
    and in a stale heartbeat.json inside the state container.

.PARAMETER MissedBackupHours
    Emit a backup.missed event when the newest backup folder is older than this
    many hours. Default: 48.

.PARAMETER IncludeActor
    Include the actor UPN of Intune changes in digests. Off by default: actor names
    are personal data and most channels are read by a wider group than Intune
    admins.

.PARAMETER IncludeConditionalAccess
    Also watch Conditional Access policies, named locations and authentication
    strengths in the Entra audit log. With -GrantGraphRoles this also assigns the
    AuditLog.Read.All application role. Only ids, times, activity names, target
    names and the actor are used. For updates, the policy versions in the audit
    event are compared in memory to name the changed settings; policy content and
    values are never kept or sent.

.PARAMETER TeamsCardLayoutPath
    Path to a Teams card layout file saved with "Copy for Azure watcher" in TenuVault
    (Alerts > Channels > Teams card). The watcher then builds its Teams cards
    with that layout. A rerun without it keeps the saved layout; pass an empty string
    to go back to the standard card.

.PARAMETER AlertRulesPath
    Path to an alerts file saved with "Copy for Azure watcher" in TenuVault (Alerts >
    Alerts tab). The watcher then sends each event only where an alert sends
    it: by event type and severity, and for Intune and Conditional Access changes by the
    alert's conditions, as one summary or one alert per change. Each Azure destination
    uses its bound desktop channel. The file also holds change filters, actor visibility,
    Teams layout and whether sends are paused.
    The file is written to alerts.json in the state container, the same file the
    "Update watcher" button in TenuVault writes, so later alert changes need no rerun.
    A rerun without it keeps the saved alerts. An empty string clears the file,
    its last validated copy and the legacy setup rules. Every event then goes to
    every configured destination. If a watcher job holds the state lease, retry
    after the job finishes.

.PARAMETER GrantGraphRoles
    Assign the Graph application roles to the managed identity now (needs Global
    Administrator) and print a consent receipt.

.PARAMETER IncludeMailSend
    With -GrantGraphRoles, also assign Mail.Send so the watcher can send mail from
    -MailSender. Requires -MailSender and -MailRecipients or -ReportRecipients: the script
    stops before granting anything when the sender or both recipient lists are missing.

.PARAMETER Remove
    Remove the schedule link, schedule, runbook and Automation variables, then list
    the Graph application roles to revoke manually.

.PARAMETER HybridWorkerGroup
    Existing Windows Hybrid Runbook Worker group that can reach the backup storage endpoint.
    Link the watcher to it when the storage firewall blocks Azure Automation cloud jobs.

.EXAMPLE
    ./New-TenuVaultNotificationWatcher.ps1 -TenantId 11111111-1111-1111-1111-111111111111 -StorageAccountName tvbkp1234567890ab -Location westeurope -TeamsWebhookUrl "https://..." -AlertEmail ops@contoso.com

.EXAMPLE
    ./New-TenuVaultNotificationWatcher.ps1 -TenantId 11111111-1111-1111-1111-111111111111 -StorageAccountName tvbkp1234567890ab -GrantGraphRoles -IncludeMailSend -MailSender tenuvault@contoso.com -MailRecipients ops@contoso.com -AlertEmail ops@contoso.com
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$TenantId,
    [Parameter(Mandatory)][string]$StorageAccountName,
    [string]$SubscriptionId,
    [string]$ResourceGroupName = "rg-tenuvault-backups",
    [string]$Location,
    [string]$AutomationAccountName = "aa-tenuvault-notifications",
    [string]$HybridWorkerGroup,
    [string]$TenantName,
    [ValidateRange(1, 168)][int]$ScheduleIntervalHours = 1,
    [ValidateSet(15, 20, 30, 60)][int]$ScheduleIntervalMinutes = 60,
    [string]$WebhookUrl,
    [string]$WebhookSecret,
    [string]$TeamsWebhookUrl,
    [string]$MailSender,
    [string[]]$MailRecipients,
    [string[]]$ReportRecipients,
    [string]$MailProbeMailbox,
    [string]$AlertEmail,
    [switch]$NoFailureAlert,
    [ValidateRange(1, 8760)][int]$MissedBackupHours = 48,
    [switch]$IncludeActor,
    [switch]$IncludeConditionalAccess,
    [string]$TeamsCardLayoutPath,
    [string]$AlertRulesPath,
    [switch]$GrantGraphRoles,
    [switch]$IncludeMailSend,
    [switch]$Remove,
    # Last, so commands that pass values by position keep working.
    [ValidateSet("", "envelope-v1", "flat-json", "cef")][string]$WebhookFormat,
    [ValidateSet("", "generic", "splunk-raw", "datadog", "sumo", "elastic-agent")][string]$WebhookPreset,
    [string]$WebhookHeaderName
)

$ErrorActionPreference = "Stop"

$runbookName = "Invoke-TenuVaultNotificationCheck"
$scheduleName = "TenuVaultNotificationCheck"
# Runs more often than hourly use one hourly schedule per run in the hour: the base
# schedule plus TenuVaultNotificationCheck-2 up to -4, spread evenly over the hour.
$runsPerHour = [int](60 / $ScheduleIntervalMinutes)
$scheduleSlotNames = @($scheduleName) + @(if ($runsPerHour -gt 1) { 2..$runsPerHour | ForEach-Object { "$scheduleName-$_" } })
$scheduleDescription = if ($runsPerHour -gt 1) { "every $ScheduleIntervalMinutes minutes" } else { "every $ScheduleIntervalHours hour(s)" }
# The desktop app writes the alerts here (Alerts > Update watcher); the runbook reads them.
$alertsBlobName = "alerts.json"
$stateContainer = "tenuvault-notification-state"
# Cloud backups leave their result notes here; the watcher reads and deletes them.
$resultsContainer = "tenuvault-backup-results"
$backupContainer = "intune-backups"
$runbookPath = Join-Path $PSScriptRoot "runbooks/Invoke-TenuVaultNotificationCheck.ps1"

# Written by earlier setups and the deployment template, the address first.
$webhookLegacyNames = @("TenuVaultWebhookUrl", "TenuVaultWebhookSecret", "TenuVaultWebhookFormat", "TenuVaultWebhookPreset", "TenuVaultWebhookHeaderName")
$automationVariableNames = @(
    "TenuVaultTenantId", "TenuVaultTenantName", "TenuVaultStorageAccount",
    "TenuVaultWebhook", "TenuVaultTeamsWebhookUrl",
    "TenuVaultMailSender", "TenuVaultMailRecipients", "TenuVaultReportRecipients", "TenuVaultMailProbeMailbox",
    "TenuVaultMissedBackupHours", "TenuVaultIncludeActor", "TenuVaultConfigVersion",
    "TenuVaultWatchConditionalAccess", "TenuVaultTeamsCardLayout", "TenuVaultAlertRules"
) + $webhookLegacyNames

$graphRoleNames = @("DeviceManagementApps.Read.All")
if ($IncludeConditionalAccess) { $graphRoleNames += "AuditLog.Read.All" }
if ($IncludeMailSend) { $graphRoleNames += "Mail.Send" }

function Assert-TvPublicWebhookUrl {
    param([string]$Url)
    $message = "Enter a full public https webhook URL without embedded credentials."
    $uri = $null
    if ($Url.Length -gt 2000 -or -not [uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne "https" -or -not $uri.Host -or $uri.UserInfo) { throw $message }

    $hostName = $uri.IdnHost.TrimEnd('.')
    if ($hostName -eq "localhost" -or $hostName.EndsWith(".localhost", [StringComparison]::OrdinalIgnoreCase)) { throw $message }
    $address = $null
    if (-not [Net.IPAddress]::TryParse($hostName, [ref]$address)) { return }
    if ($address.IsIPv4MappedToIPv6) { $address = $address.MapToIPv4() }
    $bytes = $address.GetAddressBytes()
    if ($bytes.Length -eq 4) {
        $a = $bytes[0]
        $b = $bytes[1]
        if ($a -in @(0, 10, 127) -or ($a -eq 100 -and $b -ge 64 -and $b -le 127) -or
            ($a -eq 169 -and $b -eq 254) -or ($a -eq 172 -and $b -ge 16 -and $b -le 31) -or
            ($a -eq 192 -and $b -eq 168)) { throw $message }
    } elseif ($address.Equals([Net.IPAddress]::IPv6Any) -or [Net.IPAddress]::IsLoopback($address) -or
        ($bytes[0] -band 0xfe) -eq 0xfc -or $address.IsIPv6LinkLocal) { throw $message }
}

# Validate every input before the first Azure write, so a typo cannot leave a half
# configured watcher behind.
if ($TenantId -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
    throw "'$TenantId' is not a tenant id. Pass the tenant (directory) id GUID."
}
if ($StorageAccountName -notmatch '^[a-z0-9]{3,24}$') {
    throw "Storage account name '$StorageAccountName' is invalid: use 3 to 24 lower case letters and digits."
}
foreach ($pair in @(@("WebhookUrl", $WebhookUrl), @("TeamsWebhookUrl", $TeamsWebhookUrl))) {
    if ($pair[1]) {
        try { Assert-TvPublicWebhookUrl $pair[1] }
        catch { throw "-$($pair[0]): $($_.Exception.Message)" }
    }
}
if ($WebhookHeaderName -and ($WebhookHeaderName -cnotmatch '^[A-Za-z0-9-]{1,64}\z' -or
        @("host", "content-length", "content-type", "connection", "transfer-encoding", "cookie", "origin", "referer", "user-agent", "te", "upgrade", "expect", "accept", "date", "if-modified-since", "range", "proxy-connection", "x-splunk-request-channel") -contains $WebhookHeaderName.ToLowerInvariant() -or $WebhookHeaderName -like "x-tenuvault-*")) {
    throw "-WebhookHeaderName '$WebhookHeaderName' is not an allowed header name."
}
# The formats each preset accepts, as in the desktop app.
$presetFormats = @{ "splunk-raw" = @("flat-json", "cef", "envelope-v1"); "datadog" = @("flat-json"); "sumo" = @("flat-json", "cef", "envelope-v1"); "elastic-agent" = @("flat-json", "envelope-v1") }
if ($WebhookPreset -and $WebhookFormat -and $presetFormats.ContainsKey($WebhookPreset) -and $presetFormats[$WebhookPreset] -notcontains $WebhookFormat) {
    throw "-WebhookPreset $WebhookPreset takes -WebhookFormat $($presetFormats[$WebhookPreset] -join ', ')."
}
# The webhook is one setting: -WebhookUrl replaces all of it, and the secret has to be named. A
# stored secret can so never reach another address, and nothing has to be read back.
$webhookSettings = $null
if ($WebhookUrl) {
    if ($WebhookPreset -eq "sumo") {
        if ($WebhookSecret) { throw "-WebhookPreset sumo takes no -WebhookSecret: the address is the credential." }
    } elseif (-not $PSBoundParameters.ContainsKey("WebhookSecret")) {
        throw "-WebhookUrl needs -WebhookSecret: a stored secret is never kept. Pass it again, or -WebhookSecret '' to send without one. To keep the webhook as it is, leave out -WebhookUrl."
    } elseif ($WebhookPreset -in @("splunk-raw", "datadog") -and -not $WebhookSecret) {
        throw "-WebhookPreset $WebhookPreset needs -WebhookSecret."
    } elseif ($WebhookHeaderName -and -not $WebhookSecret) {
        throw "-WebhookHeaderName needs -WebhookSecret: the header carries the secret. Leave out -WebhookHeaderName to send without one."
    }
    if (($WebhookHeaderName -or $WebhookPreset -in @("splunk-raw", "datadog", "elastic-agent")) -and $WebhookSecret -cmatch '[^\x20-\x7e]|^ | \z') {
        throw "-WebhookSecret is sent in a header, which takes only letters without accents, digits and common symbols, and no space at the start or the end. Check that it was copied completely."
    }
    # ValidateSet ignores case, so the names are stored as the runbook compares them.
    $sentWith = if ($WebhookPreset -eq "sumo") { "no secret, because the address is the credential" }
        elseif (-not $WebhookSecret) { "NO secret and no signature" }
        elseif ($WebhookHeaderName -or $WebhookPreset -in @("splunk-raw", "datadog", "elastic-agent")) { "the secret in its header" }
        else { "a signature made with the secret" }
    # Only the host: the rest of an address can be the credential.
    Write-Host "The watcher will send webhook alerts to $(([uri]$WebhookUrl).Host) with $sentWith."
    $webhookSettings = [ordered]@{ url = $WebhookUrl; secret = "$WebhookSecret"; format = "$WebhookFormat".ToLowerInvariant(); preset = "$WebhookPreset".ToLowerInvariant(); headerName = "$WebhookHeaderName" }
} elseif (@("WebhookSecret", "WebhookFormat", "WebhookPreset", "WebhookHeaderName") | Where-Object { $PSBoundParameters.ContainsKey($_) }) {
    throw "-WebhookSecret, -WebhookFormat, -WebhookPreset and -WebhookHeaderName belong to the address in -WebhookUrl. Pass it with them."
}
if ($MailSender -and $MailSender -notmatch "^[^@\s]+@[^@\s]+$") {
    throw "-MailSender '$MailSender' is not an email address or user principal name."
}
foreach ($recipient in $MailRecipients) {
    if ($recipient -notmatch "^[^@\s]+@[^@\s]+$") {
        throw "-MailRecipients entry '$recipient' is not an email address."
    }
}
foreach ($recipient in $ReportRecipients) {
    if ($recipient -notmatch "^[^@\s]+@[^@\s]+$") {
        throw "-ReportRecipients entry '$recipient' is not an email address."
    }
}
if ($MailProbeMailbox -and $MailProbeMailbox -notmatch "^[^@\s]+@[^@\s]+$") {
    throw "-MailProbeMailbox '$MailProbeMailbox' is not an email address or user principal name."
}
if ($AlertEmail -and $AlertEmail -notmatch "^[^@\s]+@[^@\s]+$") {
    throw "-AlertEmail '$AlertEmail' is not an email address."
}
# The Teams card layout file is checked here too, before anything is written to Azure.
# It is read as UTF-8: Windows PowerShell 5.1 would otherwise decode a file without a
# byte order mark with the ANSI code page and garble non-ASCII titles and notes.
$teamsCardLayoutJson = ""
if (-not $Remove -and $TeamsCardLayoutPath) {
    if (-not (Test-Path -LiteralPath $TeamsCardLayoutPath)) { throw "Teams card layout file not found: $TeamsCardLayoutPath" }
    $layoutText = (Get-Content -LiteralPath $TeamsCardLayoutPath -Raw -Encoding UTF8).Trim()
    try { $parsedLayout = $layoutText | ConvertFrom-Json } catch { throw "The Teams card layout file is not valid JSON. Copy it again from TenuVault." }
    if ($parsedLayout.version -ne 1 -or -not $parsedLayout.base) { throw "The Teams card layout file is not a TenuVault layout (version 1 with a base layout)." }
    # Compact form keeps the variable small; it is not a secret.
    $teamsCardLayoutJson = $parsedLayout | ConvertTo-Json -Depth 10 -Compress
}
if ((-not $Remove) -and -not (Test-Path $runbookPath)) {
    throw "Runbook file not found: $runbookPath. Keep this script next to the runbooks folder from the TenuVault release."
}
# Validate the alerts file before making any changes in Azure.
$alertRulesJson = ""
if (-not $Remove -and $PSBoundParameters.ContainsKey("AlertRulesPath")) {
    . $runbookPath -LibraryOnly
}
if (-not $Remove -and $AlertRulesPath) {
    if (-not (Test-Path -LiteralPath $AlertRulesPath)) { throw "Alerts file not found: $AlertRulesPath" }
    $alertRulesText = (Get-Content -LiteralPath $AlertRulesPath -Raw -Encoding UTF8).Trim()
    if ($alertRulesText.Length -gt 500000) { throw "The alerts file is larger than 500 KB. Shorten the alert conditions." }
    $parsedAlerts = ConvertFrom-TvWatcherAlerts $alertRulesText
    if (-not $parsedAlerts) { throw "The alerts file has no alert the watcher can use, or its configuration is invalid. Copy it again from TenuVault." }
    $usable = $parsedAlerts.Alerts
    $alertRulesJson = $alertRulesText
    Write-Host "Alerts file read: $($usable.Count) alert(s) for the watcher."
    # Events the watcher produces that no alert takes are no longer sent anywhere: say so.
    $watcherTypes = @("intune.change", "entra.change", "backup.failed", "backup.warning", "backup.succeeded", "backup.missed")
    $covered = @($usable | ForEach-Object { @($_.eventTypes) })
    $uncovered = @($watcherTypes | Where-Object { $covered -cnotcontains $_ })
    if ($uncovered.Count -gt 0) { Write-Warning "No alert in the file takes these watcher events, so the watcher will not send them: $($uncovered -join ', '). Add them to an alert in TenuVault if you want them." }
}
if ($IncludeMailSend -and (-not $MailSender -or (-not $MailRecipients -and -not $ReportRecipients))) {
    throw "-IncludeMailSend requires -MailSender and -MailRecipients or -ReportRecipients. Refusing to grant Mail.Send without a named sender mailbox and recipients."
}
if ($runsPerHour -gt 1 -and $ScheduleIntervalHours -ne 1) {
    throw "-ScheduleIntervalMinutes $ScheduleIntervalMinutes and -ScheduleIntervalHours $ScheduleIntervalHours contradict each other. Pass only one of them."
}
if ($AlertEmail -and $NoFailureAlert) {
    throw "-AlertEmail and -NoFailureAlert contradict each other. Pass only one of them."
}
if (-not $Remove -and -not $AlertEmail -and -not $NoFailureAlert) {
    throw "Decide how failed watcher runs will be noticed before anything is created: pass -AlertEmail <address> to create an Azure Monitor failure alert, or -NoFailureAlert to explicitly accept that failed runs are only visible in the Automation job list and a stale heartbeat. Nothing was written."
}
if ($IncludeMailSend -and -not $GrantGraphRoles) {
    Write-Warning "-IncludeMailSend only applies with -GrantGraphRoles. Mail.Send must be assigned to the managed identity before mail delivery works."
}

foreach ($module in "Az.Accounts", "Az.Resources", "Az.Automation", "Az.Storage") {
    if (-not (Get-Module -ListAvailable -Name $module)) {
        Write-Host "Installing $module for the current user..."
        Install-Module $module -Scope CurrentUser -Force -AllowClobber
    }
}

if (-not (Get-AzContext)) { Connect-AzAccount | Out-Null }
if ($SubscriptionId) { Set-AzContext -Subscription $SubscriptionId | Out-Null }
$context = Get-AzContext
Write-Host "Subscription: $($context.Subscription.Name) ($($context.Subscription.Id))"

# The watcher identity, state and consent would land in the wrong directory if the
# signed in context is another tenant than the one being configured. Stop before
# any resource write in that case.
if ($TenantId -match '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
    $contextTenantId = [string]$context.Tenant.Id
    if ($contextTenantId.ToLowerInvariant() -ne $TenantId.ToLowerInvariant()) {
        throw "The current Az context tenant is '$(if ($contextTenantId) { $contextTenantId } else { '<empty>' })', but -TenantId is $TenantId. An empty context tenant counts as a mismatch. Run Connect-AzAccount -Tenant $TenantId (and select the right subscription), then run this script again. Nothing was written."
    }
}

function Set-TenuVaultAutomationVariable {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$Name,
        [AllowEmptyString()][string]$Value,
        [bool]$Encrypted = $false
    )
    $existing = Get-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $Name -ErrorAction SilentlyContinue
    if ($existing) {
        if ($PSCmdlet.ShouldProcess($Name, "Update Automation variable")) {
            Set-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -Name $Name `
                -Encrypted:$Encrypted -Value $Value | Out-Null
        }
    } elseif ($PSCmdlet.ShouldProcess($Name, "Create Automation variable")) {
        New-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $Name `
            -Encrypted:$Encrypted -Value $Value | Out-Null
    }
}

# Use the connected account's Az.Storage client. The runbook locks this same blob
# before reading alerts.json and updating its last validated copy.
function Enter-TvWatcherStateLease {
    param($Client)
    if (-not $Client) { throw "Update Az.Storage to a version that provides BlobContainerClient and retry setup." }
    $stateBlob = $Client.GetBlobClient("state.json")
    if (-not $stateBlob.Exists().Value) {
        # A first setup can race the first scheduled run. Never replace its history.
        $initial = New-TvInitialWatcherState -TenantId $TenantId -Now ([DateTime]::UtcNow)
        $stream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes((ConvertTo-TenuVaultCanonicalJson $initial)))
        try {
            $stateBlob.Upload($stream, $false, [Threading.CancellationToken]::None) | Out-Null
        } catch {
            if ($_.Exception.GetBaseException().ErrorCode -notin @("BlobAlreadyExists", "ConditionNotMet")) { throw }
        } finally { $stream.Dispose() }
    }
    $lease = [Azure.Storage.Blobs.Specialized.SpecializedBlobExtensions]::GetBlobLeaseClient($stateBlob, [Guid]::NewGuid().ToString())
    try {
        $lease.Acquire([TimeSpan]::FromSeconds(60), $null, [Threading.CancellationToken]::None) | Out-Null
    } catch {
        if ($_.Exception.GetBaseException().ErrorCode -eq "LeaseAlreadyPresent") {
            throw "Another watcher job or setup holds the state lease. Saved alerts were not changed. Retry after it finishes."
        }
        throw "Could not acquire the watcher state lease. Check Storage Blob Data Contributor access and retry. $(Get-TvSafeError $_.Exception.Message)"
    }
    return $lease
}

# Renew after any slow reads or Automation calls. Bound each blob change to
# half of the new lease so a stalled request cannot keep retrying past expiry.
function Invoke-TvLeasedAlertChange {
    param($Lease, [scriptblock]$Change)
    try { $Lease.Renew() | Out-Null }
    catch { throw "Could not renew the watcher state lease. Retry setup after the active job finishes. $(Get-TvSafeError $_.Exception.Message)" }
    $timeout = [Threading.CancellationTokenSource]::new(30000)
    try { & $Change $timeout.Token | Out-Null }
    finally { $timeout.Dispose() }
}

function Update-TvWatcherAlerts {
    param($Client, [string]$Json)
    $lease = Enter-TvWatcherStateLease -Client $Client
    try {
        $live = $Client.GetBlobClient($alertsBlobName)
        if ($Json) {
            $options = [Azure.Storage.Blobs.Models.BlobUploadOptions]::new()
            $options.HttpHeaders = [Azure.Storage.Blobs.Models.BlobHttpHeaders]::new()
            $options.HttpHeaders.ContentType = "application/json; charset=utf-8"
            $stream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($Json))
            try { Invoke-TvLeasedAlertChange $lease { param($token) $live.Upload($stream, $options, $token) } }
            finally { $stream.Dispose() }
        } else {
            # Check both before removing either. Clear the fallbacks first so a
            # partial failure leaves live rules in use.
            $cache = $Client.GetBlobClient("alerts-last-good.json")
            try { $hasLive = $live.Exists().Value }
            catch { throw "Could not check '$alertsBlobName' in '$stateContainer'. Check Storage Blob Data Contributor access. $(Get-TvSafeError $_.Exception.Message)" }
            try { $hasCache = $cache.Exists().Value }
            catch { throw "Could not check 'alerts-last-good.json' in '$stateContainer'. Check Storage Blob Data Contributor access. $(Get-TvSafeError $_.Exception.Message)" }
            if ($hasCache) {
                Invoke-TvLeasedAlertChange $lease { param($token) $cache.DeleteIfExists("None", $null, $token) }
            }
        }
        Invoke-TvLeasedAlertChange $lease {
            Set-TenuVaultAutomationVariable -Name "TenuVaultAlertRules" -Value "" -Confirm:$false
        }
        if (-not $Json -and $hasLive) {
            Invoke-TvLeasedAlertChange $lease { param($token) $live.DeleteIfExists("None", $null, $token) }
        }
    } finally {
        try { $lease.Release() | Out-Null }
        catch { Write-Warning "Could not release the watcher state lease. It expires on its own within 60 seconds." }
    }
}

# Address, secret, format, preset and header name are one encrypted variable, so a watcher run,
# an interrupted setup or two setups at once can never pair an address with another one's secret.
function Update-TvWatcherWebhook {
    param([System.Collections.IDictionary]$Settings)
    Set-TenuVaultAutomationVariable -Name "TenuVaultWebhook" -Value ($Settings | ConvertTo-Json -Compress) -Encrypted $true -Confirm:$false
    # The old address becomes a mark for the runbook, so the previous destination cannot come back.
    try { Set-TenuVaultAutomationVariable -Name $webhookLegacyNames[0] -Value "moved-to-TenuVaultWebhook" -Encrypted $true -Confirm:$false }
    catch { throw "The new webhook is saved, but the variable '$($webhookLegacyNames[0])' of the previous one could not be replaced. Run this setup again with the same webhook parameters. $($_.Exception.Message)" }
    foreach ($name in $webhookLegacyNames | Select-Object -Skip 1) {
        $common = @{ ResourceGroupName = $ResourceGroupName; AutomationAccountName = $AutomationAccountName; Name = $name }
        if (Get-AzAutomationVariable @common -ErrorAction SilentlyContinue) {
            try { Remove-AzAutomationVariable @common -ErrorAction Stop | Out-Null }
            catch { Write-Warning "The Automation variable '$name' is no longer used and could not be removed. Remove it in the portal: $($_.Exception.Message)" }
        }
    }
}

# The watcher schedules this script owns: the base schedule and the extra -2 to -4 ones. Other
# schedules, even with similar names, are never touched.
function Get-TenuVaultWatcherSchedules {
    $owned = @($scheduleName) + @(2..4 | ForEach-Object { "$scheduleName-$_" })
    @(Get-AzAutomationSchedule -ResourceGroupName $ResourceGroupName -AutomationAccountName $AutomationAccountName -ErrorAction SilentlyContinue |
        Where-Object { $owned -ccontains $_.Name })
}

# Unlinks the runbook from one schedule and deletes the schedule.
function Remove-TenuVaultWatcherSchedule {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][string]$Name)
    if (-not $PSCmdlet.ShouldProcess($Name, "Unlink and remove schedule")) { return }
    try {
        Unregister-AzAutomationScheduledRunbook -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
            -ScheduleName $Name -Force -ErrorAction Stop | Out-Null
    } catch { Write-Host "No link to schedule '$Name' to remove." }
    Remove-AzAutomationSchedule -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $Name -Force | Out-Null
}

# The first whole minute at least 6 minutes from now whose UTC minute is $Minute (Azure needs a
# start at least 5 minutes ahead). A new base schedule takes the minute 10 minutes from now, so it
# starts then, not an hour later.
function Get-TenuVaultNextStart {
    param([Parameter(Mandatory)][int]$Minute, [DateTime]$Now = [DateTime]::UtcNow)
    $earliest = $Now.AddMinutes(6)
    $start = [DateTime]::new($earliest.Year, $earliest.Month, $earliest.Day, $earliest.Hour, $Minute, 0, [DateTimeKind]::Utc)
    while ($start -lt $earliest) { $start = $start.AddHours(1) }
    return $start
}

# The UTC minutes of the hour each schedule starts at: the base schedule keeps its minute and
# the extra ones follow every $Interval minutes.
function Get-TenuVaultSlotMinutes {
    param([Parameter(Mandatory)][int]$BaseMinute, [Parameter(Mandatory)][int]$Interval, [Parameter(Mandatory)][int]$Runs)
    return ,@(0..($Runs - 1) | ForEach-Object { ($BaseMinute + $_ * $Interval) % 60 })
}

function Get-TenuVaultAutomationPrincipalId {
    $resource = Get-AzResource -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
        -ResourceType "Microsoft.Automation/automationAccounts" -ErrorAction SilentlyContinue
    if ($resource -and $resource.Identity -and $resource.Identity.PrincipalId) {
        return [string]$resource.Identity.PrincipalId
    }
    return $null
}

# ---------------------------------------------------------------------------
# Remove mode: schedule link, schedule, runbook and variables go away. The
# Automation account, storage and saved state stay, and Graph roles are listed for
# manual revocation because deleting consent is a deliberate admin action.
# ---------------------------------------------------------------------------

if ($Remove) {
    $account = Get-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName -ErrorAction SilentlyContinue
    if (-not $account) {
        Write-Host "Automation account '$AutomationAccountName' was not found in '$ResourceGroupName'. Nothing to remove."
        return
    }
    $principalId = Get-TenuVaultAutomationPrincipalId

    Write-Host "Removing the schedule links and schedules..."
    foreach ($existingSchedule in Get-TenuVaultWatcherSchedules) {
        Remove-TenuVaultWatcherSchedule -Name $existingSchedule.Name
    }

    Write-Host "Removing the runbook..."
    $existingRunbook = Get-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $runbookName -ErrorAction SilentlyContinue
    if ($existingRunbook -and $PSCmdlet.ShouldProcess($runbookName, "Remove runbook")) {
        Remove-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $runbookName -Force | Out-Null
    }

    Write-Host "Removing the Automation variables..."
    foreach ($name in $automationVariableNames) {
        $variable = Get-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $name -ErrorAction SilentlyContinue
        if ($variable -and $PSCmdlet.ShouldProcess($name, "Remove Automation variable")) {
            Remove-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -Name $name | Out-Null
        }
    }

    Write-Host ""
    Write-Host "Watcher schedules, runbook and variables removed." -ForegroundColor Green
    Write-Host "Left in place on purpose: Automation account '$AutomationAccountName', storage account"
    Write-Host "'$StorageAccountName' and the '$stateContainer' state container with state.json,"
    Write-Host "heartbeat.json and alerts.json. Delete them in the portal when the history is no longer needed."
    Write-Host ""
    Write-Host "Revoke these Microsoft Graph application roles from the managed identity manually"
    Write-Host "(Entra ID > Enterprise applications > the Automation account identity > Permissions):"
    foreach ($role in $graphRoleNames) { Write-Host "  * $role" }
    Write-Host "Also check for Mail.Send and AuditLog.Read.All when an earlier run granted them."
    if ($principalId) { Write-Host "Managed identity object (principal) id: $principalId" }
    Write-Host "The container scoped storage role assignments can be removed in the storage account"
    Write-Host "under Access control (IAM) when the watcher identity is no longer used."
    return
}

# ---------------------------------------------------------------------------
# Resource group and Automation account
# ---------------------------------------------------------------------------

$resourceGroup = Get-AzResourceGroup -Name $ResourceGroupName -ErrorAction SilentlyContinue
if (-not $resourceGroup) {
    if (-not $Location) { throw "Resource group '$ResourceGroupName' does not exist. Pass -Location to create it, for example -Location westeurope." }
    Write-Host "Creating resource group '$ResourceGroupName' in $Location..."
    if ($PSCmdlet.ShouldProcess($ResourceGroupName, "Create resource group")) {
        $resourceGroup = New-AzResourceGroup -Name $ResourceGroupName -Location $Location
    }
}
if (-not $resourceGroup) {
    Write-Host "What if: nothing was created. Run again without -WhatIf to create the resource group, Automation account and watcher."
    return
}
if (-not $Location) { $Location = $resourceGroup.Location }

$automationAccount = Get-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName -ErrorAction SilentlyContinue
if (-not $automationAccount) {
    Write-Host "Creating Automation account '$AutomationAccountName' in $Location with a system assigned identity..."
    if ($PSCmdlet.ShouldProcess($AutomationAccountName, "Create Automation account with system assigned identity")) {
        try {
            $automationAccount = New-AzAutomationAccount -ResourceGroupName $ResourceGroupName `
                -Name $AutomationAccountName -Location $Location -AssignSystemIdentity
        } catch {
            if ($_.Exception.Message -match "Conflict") {
                throw "Azure refused to create Automation account '$AutomationAccountName' in $Location with a Conflict. The usual cause is the regional Automation account quota (as low as 2 accounts per region on many subscription types) or the name already being taken in that region. Run the script again with another -Location (for example northeurope) or another -AutomationAccountName. Original error: $($_.Exception.Message)"
            }
            throw
        }
    }
} else {
    Write-Host "Automation account '$AutomationAccountName' already exists; checking its identity..."
    if (-not (Get-TenuVaultAutomationPrincipalId)) {
        Write-Host "Enabling the system assigned identity..."
        if ($PSCmdlet.ShouldProcess($AutomationAccountName, "Assign system assigned identity")) {
            Set-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
                -AssignSystemIdentity | Out-Null
        }
    }
}
if (-not $automationAccount) {
    Write-Host "What if: nothing was changed. Run again without -WhatIf to create the Automation account and watcher."
    return
}

# The identity can take a short while to appear in the resource view after creation.
$principalId = Get-TenuVaultAutomationPrincipalId
$deadline = [DateTime]::UtcNow.AddMinutes(5)
while (-not $principalId -and [DateTime]::UtcNow -lt $deadline -and -not $WhatIfPreference) {
    Start-Sleep -Seconds 10
    $principalId = Get-TenuVaultAutomationPrincipalId
}
if (-not $principalId -and -not $WhatIfPreference) {
    throw "The system assigned identity of '$AutomationAccountName' did not appear within five minutes. Run the script again."
}
if ($principalId) { Write-Host "Managed identity object (principal) id: $principalId" }

# ---------------------------------------------------------------------------
# Storage: state container and container scoped roles
# ---------------------------------------------------------------------------

$storageAccount = Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName -ErrorAction SilentlyContinue
if (-not $storageAccount) {
    $storageAccount = Get-AzStorageAccount -ErrorAction SilentlyContinue | Where-Object { $_.StorageAccountName -eq $StorageAccountName } | Select-Object -First 1
}
if (-not $storageAccount) {
    throw "Storage account '$StorageAccountName' was not found in this subscription. Create it first, for example with New-TenuVaultStorage.ps1."
}

$storageContext = New-AzStorageContext -StorageAccountName $StorageAccountName -UseConnectedAccount
$container = Get-AzStorageContainer -Name $stateContainer -Context $storageContext -ErrorAction SilentlyContinue
if (-not $container) {
    Write-Host "Creating state container '$stateContainer'..."
    if ($PSCmdlet.ShouldProcess($stateContainer, "Create storage container")) {
        $container = New-AzStorageContainer -Name $stateContainer -Context $storageContext -Permission Off
    }
} else {
    Write-Host "State container '$stateContainer' already exists."
}
if (-not (Get-AzStorageContainer -Name $resultsContainer -Context $storageContext -ErrorAction SilentlyContinue)) {
    Write-Host "Creating container '$resultsContainer' for cloud backup results..."
    if ($PSCmdlet.ShouldProcess($resultsContainer, "Create storage container")) {
        New-AzStorageContainer -Name $resultsContainer -Context $storageContext -Permission Off | Out-Null
    }
}
$backups = Get-AzStorageContainer -Name $backupContainer -Context $storageContext -ErrorAction SilentlyContinue
if (-not $backups) {
    Write-Warning "Container '$backupContainer' was not found yet. The watcher reads it for the missed backup check; TenuVault creates it with the first Azure backup."
}

if ($principalId) {
    $roleScopes = @(
        @{ Role = "Storage Blob Data Reader"; Scope = "$($storageAccount.Id)/blobServices/default/containers/$backupContainer" },
        @{ Role = "Storage Blob Data Contributor"; Scope = "$($storageAccount.Id)/blobServices/default/containers/$stateContainer" },
        @{ Role = "Storage Blob Data Contributor"; Scope = "$($storageAccount.Id)/blobServices/default/containers/$resultsContainer" }
    )
    foreach ($entry in $roleScopes) {
        $existingAssignment = Get-AzRoleAssignment -ObjectId $principalId -RoleDefinitionName $entry.Role -Scope $entry.Scope |
            Where-Object { $_.Scope -eq $entry.Scope }
        if ($existingAssignment) {
            Write-Host "Identity already has '$($entry.Role)' on the container scope."
        } elseif ($PSCmdlet.ShouldProcess($entry.Scope, "Assign '$($entry.Role)' to the watcher identity")) {
            Write-Host "Assigning '$($entry.Role)' scoped to one container..."
            New-AzRoleAssignment -ObjectId $principalId -RoleDefinitionName $entry.Role -Scope $entry.Scope | Out-Null
        }
    }
}

# ---------------------------------------------------------------------------
# Runbook import and publish. Reimporting with Force replaces the draft, and the
# publish step makes it live, so a rerun is the upgrade path.
# ---------------------------------------------------------------------------

if ($PSCmdlet.ShouldProcess($runbookName, "Import and publish runbook")) {
    Write-Host "Importing runbook '$runbookName' from the sibling runbooks folder..."
    Import-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $runbookName `
        -Path $runbookPath -Type PowerShell -Description "TenuVault notification watcher" -Force | Out-Null
    Write-Host "Publishing runbook '$runbookName'..."
    Publish-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $runbookName | Out-Null
}

# ---------------------------------------------------------------------------
# Automation variables. Plain values are always written. Optional channel values
# are only written when passed, so a rerun without them keeps the saved secrets.
# ---------------------------------------------------------------------------

Write-Host "Writing Automation variables..."
Set-TenuVaultAutomationVariable -Name "TenuVaultTenantId" -Value $TenantId
if ($TenantName) { Set-TenuVaultAutomationVariable -Name "TenuVaultTenantName" -Value $TenantName }
Set-TenuVaultAutomationVariable -Name "TenuVaultStorageAccount" -Value $StorageAccountName
if ($TeamsWebhookUrl) { Set-TenuVaultAutomationVariable -Name "TenuVaultTeamsWebhookUrl" -Value $TeamsWebhookUrl -Encrypted $true }
if ($webhookSettings -and $PSCmdlet.ShouldProcess("TenuVaultWebhook", "Write webhook settings")) { Update-TvWatcherWebhook $webhookSettings }
if ($MailSender) { Set-TenuVaultAutomationVariable -Name "TenuVaultMailSender" -Value $MailSender }
if ($MailRecipients) { Set-TenuVaultAutomationVariable -Name "TenuVaultMailRecipients" -Value ($MailRecipients -join ",") }
if ($ReportRecipients) { Set-TenuVaultAutomationVariable -Name "TenuVaultReportRecipients" -Value ($ReportRecipients -join ",") }
if ($MailProbeMailbox) { Set-TenuVaultAutomationVariable -Name "TenuVaultMailProbeMailbox" -Value $MailProbeMailbox }
Set-TenuVaultAutomationVariable -Name "TenuVaultMissedBackupHours" -Value ([string]$MissedBackupHours)
Set-TenuVaultAutomationVariable -Name "TenuVaultIncludeActor" -Value $(if ($IncludeActor) { "true" } else { "false" })
Set-TenuVaultAutomationVariable -Name "TenuVaultWatchConditionalAccess" -Value $(if ($IncludeConditionalAccess) { "true" } else { "false" })
# Like the other optional values, the layout is only written when the parameter is passed,
# so a rerun without it keeps the saved layout. -TeamsCardLayoutPath "" clears it.
if ($PSBoundParameters.ContainsKey("TeamsCardLayoutPath")) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultTeamsCardLayout" -Value $teamsCardLayoutJson
}
# The alerts follow the same rule: written only when passed, -AlertRulesPath "" clears them.
# They live in alerts.json in the state container, which the desktop app updates later
# without this script. The older TenuVaultAlertRules variable is emptied, so only one copy
# of the alerts exists.
if ($PSBoundParameters.ContainsKey("AlertRulesPath")) {
    $action = if ($alertRulesJson) { "Write watcher alerts and clear legacy rules" } else { "Clear watcher alerts, their cached copy and legacy rules" }
    if ($PSCmdlet.ShouldProcess("$stateContainer/$alertsBlobName", $action)) {
        Update-TvWatcherAlerts -Client $container.BlobContainerClient -Json $alertRulesJson
    }
}
Set-TenuVaultAutomationVariable -Name "TenuVaultConfigVersion" -Value "1"

# ---------------------------------------------------------------------------
# Failure alerting, deliberately before the schedule is linked: with -AlertEmail
# the alert must exist first, because a scheduled watcher without a failure
# alert fails silently. The Az.Monitor cmdlets for this were removed in Az 11,
# so the action group and metric alert are written with ARM REST PUT calls.
# PUT also updates resources an earlier run created, including re-scoping an
# existing alert to the Status = Failed criteria.
# ---------------------------------------------------------------------------

$alertStatus = $null
if ($NoFailureAlert) { $alertStatus = "disabled by -NoFailureAlert (no Azure Monitor alert will fire)" }
if ($AlertEmail) {
    $actionGroupName = "ag-tenuvault-watcher"
    $metricAlertName = "TenuVault watcher failed jobs"
    if (-not (Get-Command Invoke-AzRestMethod -ErrorAction SilentlyContinue)) {
        throw "Invoke-AzRestMethod is not available, so the failure alert for $AlertEmail cannot be created. Install or update the Az.Accounts module, or pass -NoFailureAlert to accept a watcher without a failure alert. The schedule was not linked."
    }
    if ($WhatIfPreference) {
        $alertStatus = "would be created for $AlertEmail (WhatIf: no changes were made)"
        Write-Host "What if: action group '$actionGroupName' and metric alert '$metricAlertName' would be created for $AlertEmail."
    } elseif ($PSCmdlet.ShouldProcess($metricAlertName, "Create failure alert for $AlertEmail")) {
        try {
            $aaResource = Get-AzResource -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
                -ResourceType "Microsoft.Automation/automationAccounts" -ErrorAction Stop
            $actionGroupId = "/subscriptions/$($context.Subscription.Id)/resourceGroups/$ResourceGroupName/providers/microsoft.insights/actionGroups/$actionGroupName"
            $actionGroupPayload = @{
                location = "Global"
                properties = @{
                    groupShortName = "tenuvault"
                    enabled = $true
                    emailReceivers = @(
                        @{ name = "TenuVaultAdmins"; emailAddress = $AlertEmail; useCommonAlertSchema = $true }
                    )
                }
            } | ConvertTo-Json -Depth 10
            $actionGroupResponse = Invoke-AzRestMethod -Method Put `
                -Path "$actionGroupId`?api-version=2023-01-01" -Payload $actionGroupPayload
            $actionGroupStatus = 0
            if ($actionGroupResponse -and $actionGroupResponse.PSObject.Properties["StatusCode"]) { $actionGroupStatus = [int]$actionGroupResponse.StatusCode }
            if ($actionGroupStatus -ge 300) { throw "the actionGroups request returned HTTP $actionGroupStatus" }
            Write-Host "Action group '$actionGroupName' in place for $AlertEmail."

            $metricAlertPayload = @{
                location = "global"
                properties = @{
                    description = "TenuVault notification watcher Automation jobs are failing."
                    severity = 3
                    enabled = $true
                    scopes = @($aaResource.ResourceId)
                    evaluationFrequency = "PT15M"
                    windowSize = "PT1H"
                    targetResourceType = "Microsoft.Automation/automationAccounts"
                    targetResourceRegion = $Location
                    criteria = @{
                        "odata.type" = "Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria"
                        allOf = @(
                            @{
                                name = "FailedJobs"
                                metricName = "TotalJob"
                                metricNamespace = "Microsoft.Automation/automationAccounts"
                                operator = "GreaterThan"
                                threshold = 0
                                timeAggregation = "Total"
                                dimensions = @(
                                    @{ name = "Status"; operator = "Include"; values = @("Failed") }
                                )
                                criterionType = "StaticThresholdCriterion"
                            }
                        )
                    }
                    actions = @( @{ actionGroupId = $actionGroupId } )
                }
            } | ConvertTo-Json -Depth 12
            $metricAlertId = "/subscriptions/$($context.Subscription.Id)/resourceGroups/$ResourceGroupName/providers/microsoft.insights/metricAlerts/$([uri]::EscapeDataString($metricAlertName))"
            $metricAlertResponse = Invoke-AzRestMethod -Method Put `
                -Path "$metricAlertId`?api-version=2018-03-01" -Payload $metricAlertPayload
            $metricAlertStatus = 0
            if ($metricAlertResponse -and $metricAlertResponse.PSObject.Properties["StatusCode"]) { $metricAlertStatus = [int]$metricAlertResponse.StatusCode }
            if ($metricAlertStatus -ge 300) { throw "the metricAlerts request returned HTTP $metricAlertStatus" }
            Write-Host "Metric alert '$metricAlertName' in place (TotalJob with Status = Failed)."
            $alertStatus = "action group '$actionGroupName' and metric alert '$metricAlertName' in place for $AlertEmail"
        } catch {
            throw "Creating the failure alert for $AlertEmail failed, so the schedule was not linked and the watcher will not run unattended without its alert. Fix the cause and run this script again, or pass -NoFailureAlert to accept a watcher without a failure alert. Cause: $($_.Exception.Message)"
        }
    }
}

# ---------------------------------------------------------------------------
# Schedules and links. Schedule intervals cannot be edited in place, so a schedule
# with a different interval or start minute is replaced together with its link.
# Azure Automation runs a schedule at most hourly, so a watcher that runs every 15,
# 20 or 30 minutes gets one hourly schedule per run, each starting later in the hour.
# ---------------------------------------------------------------------------

$existingSchedules = Get-TenuVaultWatcherSchedules
foreach ($stale in @($existingSchedules | Where-Object { $scheduleSlotNames -cnotcontains $_.Name })) {
    Write-Host "Removing schedule '$($stale.Name)', which the watcher no longer needs..."
    Remove-TenuVaultWatcherSchedule -Name $stale.Name
}
$baseSchedule = $existingSchedules | Where-Object { $_.Name -ceq $scheduleName } | Select-Object -First 1
$baseMinute = $null
if ($baseSchedule -and $baseSchedule.Frequency -eq "Hour" -and $baseSchedule.Interval -eq $ScheduleIntervalHours -and $baseSchedule.StartTime) {
    $baseMinute = ([DateTimeOffset]$baseSchedule.StartTime).UtcDateTime.Minute
}
if ($null -eq $baseMinute) { $baseMinute = [DateTime]::UtcNow.AddMinutes(10).Minute }
$slotMinutes = Get-TenuVaultSlotMinutes -BaseMinute $baseMinute -Interval $ScheduleIntervalMinutes -Runs $runsPerHour

for ($slot = 0; $slot -lt $scheduleSlotNames.Count; $slot++) {
    $slotName = $scheduleSlotNames[$slot]
    $slotMinute = $slotMinutes[$slot]
    $slotHours = if ($slot -eq 0) { $ScheduleIntervalHours } else { 1 }
    $schedule = $existingSchedules | Where-Object { $_.Name -ceq $slotName } | Select-Object -First 1
    # The base schedule defines the minute, so only its interval has to match.
    $scheduleMatches = $schedule -and $schedule.Frequency -eq "Hour" -and $schedule.Interval -eq $slotHours -and
        ($slot -eq 0 -or ($schedule.StartTime -and ([DateTimeOffset]$schedule.StartTime).UtcDateTime.Minute -eq $slotMinute))
    if ($schedule -and -not $scheduleMatches) {
        Write-Host "Replacing schedule '$slotName' so the watcher runs $scheduleDescription..."
        Remove-TenuVaultWatcherSchedule -Name $slotName
        $schedule = $null
    }
    # A schedule an administrator turned off, or one that expired, starts no runs. It is kept as
    # it is, because turning it off may have been deliberate, but the gap is reported.
    if ($schedule -and ($schedule.IsEnabled -eq $false -or ($schedule.ExpiryTime -and ([DateTimeOffset]$schedule.ExpiryTime) -lt [DateTimeOffset]::UtcNow))) {
        Write-Warning "Schedule '$slotName' is turned off or expired, so it starts no watcher runs. Turn it on in the Automation account (Schedules), or delete it and run this script again."
    }
    if (-not $schedule) {
        $startTime = Get-TenuVaultNextStart -Minute $slotMinute
        Write-Host "Creating schedule '$slotName' (every $slotHours hour(s) from $($startTime.ToString('HH:mm', [Globalization.CultureInfo]::InvariantCulture)) UTC)..."
        if ($PSCmdlet.ShouldProcess($slotName, "Create schedule")) {
            $schedule = New-AzAutomationSchedule -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -Name $slotName `
                -StartTime $startTime -HourInterval $slotHours -TimeZone "UTC"
        }
    }
    if ($PSCmdlet.ShouldProcess($runbookName, "Link runbook to schedule '$slotName'")) {
        $alreadyLinked = $false
        try {
            $link = Get-AzAutomationScheduledRunbook -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
                -ScheduleName $slotName -ErrorAction Stop
            $alreadyLinked = [bool]$link
        } catch { $alreadyLinked = $false }
        if ($alreadyLinked -and $HybridWorkerGroup -and $link.RunOn -ne $HybridWorkerGroup) {
            Unregister-AzAutomationScheduledRunbook -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
                -ScheduleName $slotName -Force | Out-Null
            $alreadyLinked = $false
        }
        if ($alreadyLinked) {
            Write-Host "Runbook is already linked to schedule '$slotName'."
        } else {
            $workerParameters = @{}
            if ($HybridWorkerGroup) { $workerParameters.RunOn = $HybridWorkerGroup }
            Register-AzAutomationScheduledRunbook @workerParameters -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
                -ScheduleName $slotName | Out-Null
            Write-Host "Runbook linked to schedule '$slotName'."
        }
    }
}

# ---------------------------------------------------------------------------
# Optional Graph application roles for the managed identity, through Microsoft
# Graph REST calls with Invoke-MgGraphRequest (same service principal lookup
# pattern as New-TenuVaultDesktopApp.ps1, which resolves roles on the Graph
# service principal before granting). Needs a Global Administrator.
# ---------------------------------------------------------------------------

$consentReceipt = $null
if ($GrantGraphRoles) {
    if (-not $principalId) { throw "Cannot grant Graph roles: the managed identity principal id is unknown." }

    if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
        Write-Host "Installing Microsoft.Graph.Authentication for the current user..."
        try {
            Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber
        } catch {
            throw "Could not install Microsoft.Graph.Authentication. Check that the PowerShell Gallery is reachable, then run the script again. $($_.Exception.Message)"
        }
    }
    Import-Module Microsoft.Graph.Authentication
    $connectParams = @{
        Scopes = "AppRoleAssignment.ReadWrite.All", "Application.Read.All"
        TenantId = $TenantId
        NoWelcome = $true
    }
    Connect-MgGraph @connectParams
    $mgContext = Get-MgContext

    $graphSpUri = "https://graph.microsoft.com/v1.0/servicePrincipals?%24filter=$([uri]::EscapeDataString("appId eq '00000003-0000-0000-c000-000000000000'"))"
    $graphSpResponse = Invoke-MgGraphRequest -Method Get -Uri $graphSpUri
    $graphSp = @($graphSpResponse.value) | Select-Object -First 1
    if (-not $graphSp) { throw "The Microsoft Graph service principal was not found in tenant $TenantId." }

    $assignmentsUri = "https://graph.microsoft.com/v1.0/servicePrincipals/$principalId/appRoleAssignments"
    $existingAssignments = @((Invoke-MgGraphRequest -Method Get -Uri $assignmentsUri).value)

    $grantedRoles = @()
    foreach ($roleName in $graphRoleNames) {
        $role = @($graphSp.appRoles) | Where-Object {
            $_.value -eq $roleName -and @($_.allowedMemberTypes) -contains "Application"
        } | Select-Object -First 1
        if (-not $role) { throw "Graph application role '$roleName' was not found on the Microsoft Graph service principal." }
        $alreadyAssigned = @($existingAssignments | Where-Object { $_.appRoleId -eq $role.id -and $_.resourceId -eq $graphSp.id }).Count -gt 0
        if ($alreadyAssigned) {
            Write-Host "Graph role '$roleName' is already assigned to the watcher identity."
        } elseif ($PSCmdlet.ShouldProcess($principalId, "Assign Graph role '$roleName'")) {
            $body = @{ principalId = $principalId; resourceId = $graphSp.id; appRoleId = $role.id } | ConvertTo-Json -Compress
            Invoke-MgGraphRequest -Method Post -Uri $assignmentsUri -Body $body -ContentType "application/json" | Out-Null
            Write-Host "Graph role '$roleName' assigned to the watcher identity."
        }
        $grantedRoles += $roleName
    }

    $consentReceipt = [pscustomobject][ordered]@{
        Actor = $mgContext.Account
        TenantId = $TenantId
        PrincipalId = $principalId
        Roles = $grantedRoles
        Timestamp = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
    }
}

# ---------------------------------------------------------------------------
# Summary and next steps
# ---------------------------------------------------------------------------

Write-Host ""
if ($WhatIfPreference) {
    Write-Host "What if: no changes were made by guarded operations." -ForegroundColor Yellow
} else {
    Write-Host "Done. The TenuVault notification watcher is in place:" -ForegroundColor Green
}
Write-Host "  Automation account:  $AutomationAccountName (resource group $ResourceGroupName)"
Write-Host "  Runbook:             $runbookName (published, runs $scheduleDescription on $($scheduleSlotNames.Count) schedule(s): $($scheduleSlotNames -join ', '))"
Write-Host "  Storage account:     $StorageAccountName (state container '$stateContainer')"
if ($principalId) { Write-Host "  Managed identity:    $principalId" }
if ($alertStatus) { Write-Host "  Failure alert:       $alertStatus" }

if ($consentReceipt) {
    Write-Host ""
    Write-Host "Consent receipt (keep with your change record):"
    Write-Host "  Actor:      $($consentReceipt.Actor)"
    Write-Host "  Tenant:     $($consentReceipt.TenantId)"
    Write-Host "  Principal:  $($consentReceipt.PrincipalId)"
    Write-Host "  Roles:      $($consentReceipt.Roles -join ', ')"
    Write-Host "  Timestamp:  $($consentReceipt.Timestamp)"
} else {
    Write-Host ""
    Write-Host "Graph roles were not granted by this run. A Global Administrator must assign these"
    Write-Host "Microsoft Graph application roles to the managed identity before the watcher works,"
    Write-Host "or run this script again with -GrantGraphRoles:"
    foreach ($role in $graphRoleNames) { Write-Host "  * $role" }
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Confirm the channel variables in the portal (Automation account > Variables)."
Write-Host "     Teams and mail values that were not passed here can be set there, or by running"
Write-Host "     this script again with the matching parameters. Change the webhook only with this"
Write-Host "     script and -WebhookUrl."
Write-Host "  2. Start the runbook once by hand (Automation account > Runbooks > $runbookName > Start)"
Write-Host "     and check heartbeat.json in the '$stateContainer' container afterwards."
Write-Host "  3. When Mail.Send is granted, limit it to the sender mailbox with an Exchange"
Write-Host "     application access policy (New-ApplicationAccessPolicy) so the identity can only"
Write-Host "     send as that one mailbox, set TenuVaultMailProbeMailbox to a mailbox outside"
Write-Host "     that policy, then start the runbook once with the VerifyMailOnly parameter set."
Write-Host "     Mail stays disabled until that verification records mailVerified in state.json."
Write-Host "  4. Keep storage role assignments permanently active. A PIM eligible assignment that"
Write-Host "     nobody activated makes scheduled watcher runs fail at night."
Write-Host "  5. To upgrade the watcher later, run this script again with the new runbooks folder:"
Write-Host "     the runbook draft is replaced and published in place."
if ($AlertEmail) {
    Write-Host "  6. Failure alerting for $AlertEmail`: $alertStatus."
    Write-Host "     Watch for the action group confirmation email and test the alert once."
}

# The block the TenuVault setup wizard reads back (Alerts > Set up alerts > Also from Azure).
# graphRolesGranted says whether this run assigned the Graph roles: without it the app keeps
# watching from the desktop instead of handing change alerts to a watcher that cannot read yet.
if (-not $WhatIfPreference) {
    Write-Host ""
    Write-Host "--- TenuVault notification watcher setup (paste into TenuVault) ---"
    Write-Host "tenantId=$TenantId"
    Write-Host "subscriptionId=$($context.Subscription.Id)"
    Write-Host "resourceGroup=$ResourceGroupName"
    Write-Host "automationAccount=$AutomationAccountName"
    Write-Host "storageAccount=$StorageAccountName"
    Write-Host "graphRolesGranted=$(([bool]$consentReceipt).ToString().ToLowerInvariant())"
    Write-Host "--- End of TenuVault notification watcher setup ---"
}


