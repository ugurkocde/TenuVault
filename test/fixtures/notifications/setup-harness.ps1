# Runs New-TenuVaultNotificationWatcher.ps1 against in-memory stand-ins for the Az cmdlets it
# calls, several times in a row, and prints the resulting schedules, links, variables and
# alerts.json after each run as one JSON line. The watcher tests read those lines to check
# schedule changes, removal and the alerts file without an Azure subscription.
param([Parameter(Mandatory)][string]$Scenario, [string]$UrlsJson)

$ErrorActionPreference = "Stop"
$setup = Join-Path $PSScriptRoot "../../../resources/New-TenuVaultNotificationWatcher.ps1"
$tenant = "11111111-1111-1111-1111-111111111111"

$global:TvSchedules = [ordered]@{}
$global:TvLinks = [System.Collections.Generic.List[string]]::new()
$global:TvVariables = @{}
$global:TvBlobs = @{}
$global:TvBlobTypes = @{}
$global:TvNow = [DateTime]::UtcNow
$global:TvStateKey = "tenuvault-notification-state/state.json"
$global:TvStorageActions = [System.Collections.Generic.List[string]]::new()
$global:TvOwner = ""

# Only the alert scenarios use the BlobContainerClient supplied by Az.Storage.
if ($Scenario -in @("alerts", "forbidden", "lease")) {
    Add-Type -TypeDefinition @'
namespace Azure.Storage.Blobs {
    namespace Models {
        public class BlobHttpHeaders { public string ContentType { get; set; } }
        public class BlobUploadOptions { public BlobHttpHeaders HttpHeaders { get; set; } }
    }
    namespace Specialized {
        public static class SpecializedBlobExtensions {
            public static object GetBlobLeaseClient(object blob, string id) { return blob; }
        }
    }
}
'@
}

class TvSetupConflict : System.Exception {
    [string]$ErrorCode
    TvSetupConflict([string]$code) : base($code) { $this.ErrorCode = $code }
}

function Assert-SetupLease {
    param([string]$Action)
    if ($global:TvOwner -ne "setup") { throw "No setup lease for $Action" }
    $global:TvStorageActions.Add($Action)
}

class TvSetupBlob {
    [string]$Key
    TvSetupBlob([string]$key) { $this.Key = $key }
    [object] Exists() {
        if ($global:TvBlobForbidden -and $this.Key -ne $global:TvStateKey) { throw "Forbidden" }
        return @{ Value = $global:TvBlobs.ContainsKey($this.Key) }
    }
    [void] Upload([IO.Stream]$stream, [object]$options, [Threading.CancellationToken]$token) {
        if ($this.Key -eq $global:TvStateKey) {
            if ($options -isnot [bool] -or $options) { throw "State must be created conditionally" }
            $global:TvStorageActions.Add("create")
            if ($global:TvCreateRace) { $global:TvBlobs[$this.Key] = '{"sentEventIds":["winner"]}' }
            if ($global:TvBlobs.ContainsKey($this.Key)) { throw [TvSetupConflict]::new("BlobAlreadyExists") }
        } else {
            Assert-SetupLease "write"
            $global:TvBlobTypes[$this.Key] = $options.HttpHeaders.ContentType
        }
        $global:TvBlobs[$this.Key] = [Text.Encoding]::UTF8.GetString($stream.ToArray())
    }
    [void] Acquire([TimeSpan]$duration, $conditions, [Threading.CancellationToken]$token) {
        if ($this.Key -ne $global:TvStateKey -or $duration.TotalSeconds -ne 60 -or -not $this.Exists().Value) { throw "Invalid lease" }
        $global:TvStorageActions.Add("acquire")
        if ($global:TvOwner) { throw [TvSetupConflict]::new("LeaseAlreadyPresent") }
        $global:TvOwner = "setup"
    }
    [void] Renew() {
        if ($global:TvLoseLease) { $global:TvOwner = "watcher" }
        Assert-SetupLease "renew"
    }
    [void] Release() {
        Assert-SetupLease "release"
        $global:TvOwner = ""
    }
    [void] DeleteIfExists($snapshots, $conditions, [Threading.CancellationToken]$token) {
        Assert-SetupLease "delete $($this.Key.Split('/')[-1])"
        if ($global:TvDeleteFails) { throw "Delete refused" }
        $global:TvBlobs.Remove($this.Key)
    }
}

function global:Get-Module { param([switch]$ListAvailable, [string]$Name) [pscustomobject]@{ Name = $Name } }
function global:Get-AzContext { [pscustomobject]@{ Subscription = [pscustomobject]@{ Name = "Lab"; Id = "sub" }; Tenant = [pscustomobject]@{ Id = $tenant }; Account = "admin" } }
function global:Set-AzContext { }
function global:Get-AzResourceGroup { [pscustomobject]@{ Location = "westeurope" } }
function global:Get-AzAutomationAccount { [pscustomobject]@{ AutomationAccountName = "aa" } }
function global:Get-AzResource { [pscustomobject]@{ Identity = [pscustomobject]@{ PrincipalId = "principal" }; ResourceId = "/aa" } }
function global:Get-AzStorageAccount { [pscustomobject]@{ StorageAccountName = "tvlab"; Id = "/sa" } }
function global:New-AzStorageContext { [pscustomobject]@{ Name = "context" } }
function global:Get-AzStorageContainer {
    param($Name, $Context)
    $client = [pscustomobject]@{ Name = $Name }
    $client | Add-Member -MemberType ScriptMethod -Name GetBlobClient -Value { param($blob) [TvSetupBlob]::new("$($this.Name)/$blob") }
    [pscustomobject]@{ Name = $Name; BlobContainerClient = $client }
}
function global:Get-AzRoleAssignment { param($ObjectId, $RoleDefinitionName, $Scope) [pscustomobject]@{ Scope = $Scope } }
function global:Import-AzAutomationRunbook { }
function global:Publish-AzAutomationRunbook { }
function global:Remove-AzAutomationRunbook { }
function global:Get-AzAutomationRunbook { [pscustomobject]@{ Name = "runbook" } }

function global:Get-AzAutomationVariable { param($ResourceGroupName, $AutomationAccountName, $Name) if ($global:TvVariables.ContainsKey($Name)) { [pscustomobject]@{ Name = $Name } } }
function global:Set-AzAutomationVariable {
    param($ResourceGroupName, $AutomationAccountName, $Name, [switch]$Encrypted, $Value)
    if ($Name -eq "TenuVaultAlertRules") { Assert-SetupLease "variable" }
    if ($global:TvFailVariable -eq $Name) { throw "Azure refused $Name" }
    if ($Name -like "TenuVaultWebhook*") { $global:TvStorageActions.Add("write $Name encrypted=$Encrypted") }
    $global:TvVariables[$Name] = [string]$Value
}
function global:New-AzAutomationVariable { param($ResourceGroupName, $AutomationAccountName, $Name, [switch]$Encrypted, $Value) Set-AzAutomationVariable @PSBoundParameters }
function global:Remove-AzAutomationVariable { param($ResourceGroupName, $AutomationAccountName, $Name) $global:TvStorageActions.Add("remove $Name"); $global:TvVariables.Remove($Name) }

function global:Get-AzAutomationSchedule {
    param($ResourceGroupName, $AutomationAccountName, $Name)
    if ($Name) { if ($global:TvSchedules.Contains($Name)) { return $global:TvSchedules[$Name] } else { Write-Error "Schedule $Name not found." } }
    else { return @($global:TvSchedules.Values) }
}
function global:New-AzAutomationSchedule {
    param($ResourceGroupName, $AutomationAccountName, $Name, [DateTime]$StartTime, [int]$HourInterval, $TimeZone)
    if ($StartTime -lt $global:TvNow.AddMinutes(5)) { throw "The start time of the schedule must be at least 5 minutes after the time you create the schedule." }
    if ($global:TvSchedules.Contains($Name)) { throw "A schedule named $Name already exists." }
    $schedule = [pscustomobject]@{ Name = $Name; Frequency = "Hour"; Interval = $HourInterval; StartTime = [DateTimeOffset]::new([DateTime]::SpecifyKind($StartTime, [DateTimeKind]::Utc)) }
    $global:TvSchedules[$Name] = $schedule
    return $schedule
}
function global:Remove-AzAutomationSchedule {
    param($ResourceGroupName, $AutomationAccountName, $Name, [switch]$Force)
    if ($global:TvLinks.Contains($Name)) { throw "Schedule $Name is still linked." }
    $global:TvSchedules.Remove($Name)
}
function global:Get-AzAutomationScheduledRunbook {
    param($ResourceGroupName, $AutomationAccountName, $RunbookName, $ScheduleName)
    if ($global:TvLinks.Contains($ScheduleName)) { return [pscustomobject]@{ ScheduleName = $ScheduleName } }
    throw "No link to $ScheduleName."
}
function global:Register-AzAutomationScheduledRunbook {
    param($ResourceGroupName, $AutomationAccountName, $RunbookName, $ScheduleName)
    if (-not $global:TvSchedules.Contains($ScheduleName)) { throw "Schedule $ScheduleName does not exist." }
    $global:TvLinks.Add($ScheduleName)
}
function global:Unregister-AzAutomationScheduledRunbook {
    param($ResourceGroupName, $AutomationAccountName, $RunbookName, $ScheduleName, [switch]$Force)
    if (-not $global:TvLinks.Remove($ScheduleName)) { throw "No link to $ScheduleName." }
}

function Invoke-Setup {
    param([hashtable]$Extra = @{})
    $global:TvStorageActions.Clear()
    $params = @{ TenantId = $tenant; StorageAccountName = "tvlab"; NoFailureAlert = $true } + $Extra
    & $setup @params 6>$null | Out-Null
    $schedules = @($global:TvSchedules.Values | ForEach-Object {
        [ordered]@{ name = $_.Name; interval = $_.Interval; minute = $_.StartTime.UtcDateTime.Minute; linked = $global:TvLinks.Contains($_.Name); startsInMinutes = [Math]::Round(($_.StartTime.UtcDateTime - [DateTime]::UtcNow).TotalMinutes, 1) }
    })
    $state = [ordered]@{
        schedules = $schedules
        links = @($global:TvLinks)
        alertRulesVariable = $global:TvVariables["TenuVaultAlertRules"]
        webhook = $global:TvVariables["TenuVaultWebhook"]
            webhookNames = @($global:TvVariables.Keys | Where-Object { $_ -like "TenuVaultWebhook*" } | Sort-Object)
        alertsBlob = $global:TvBlobs["tenuvault-notification-state/alerts.json"]
        lastGoodBlob = $global:TvBlobs["tenuvault-notification-state/alerts-last-good.json"]
        alertsBlobType = $global:TvBlobTypes["tenuvault-notification-state/alerts.json"]
        stateBlob = $global:TvBlobs[$global:TvStateKey]
        actions = $global:TvStorageActions.ToArray()
        owner = $global:TvOwner
    }
    Write-Output (ConvertTo-Json $state -Depth 6 -Compress)
}

function Invoke-Failing {
    param([hashtable]$Extra)
    try { Invoke-Setup $Extra | Out-Null; Write-Output '{"error":null}' }
    catch {
        Write-Output (ConvertTo-Json @{
            error = $_.Exception.Message
            owner = $global:TvOwner
            actions = $global:TvStorageActions.ToArray()
            live = $global:TvBlobs["tenuvault-notification-state/alerts.json"]
            cache = $global:TvBlobs["tenuvault-notification-state/alerts-last-good.json"]
            variable = $global:TvVariables["TenuVaultAlertRules"]
            webhook = $global:TvVariables["TenuVaultWebhook"]
            webhookNames = @($global:TvVariables.Keys | Where-Object { $_ -like "TenuVaultWebhook*" } | Sort-Object)
        } -Compress)
    }
}

$alertsPath = Join-Path ([IO.Path]::GetTempPath()) ("tv-alerts-" + [Guid]::NewGuid().ToString("N") + ".json")
$alertsText = '{"schema":"tenuvault.watcher-alerts/v1","alerts":[{"id":"a1","title":"Compliance","eventTypes":["intune.change"],"minSeverity":"info","destinations":["teams"],"delivery":"each","conditions":{"changeTypes":[],"categories":[],"policyNames":["Windows 11 - Compliance"],"policyNameMatch":"exact","settingNames":[],"excludeActors":[]}}]}'
[IO.File]::WriteAllText($alertsPath, $alertsText, [Text.UTF8Encoding]::new($false))

try {
    switch ($Scenario) {
        "webhook-urls" {
            foreach ($url in ($UrlsJson | ConvertFrom-Json)) {
                foreach ($name in @("WebhookUrl", "TeamsWebhookUrl")) {
                    $extra = @{ $name = $url }
                    if ($name -eq "WebhookUrl") { $extra.WebhookSecret = "" }
                    Invoke-Failing $extra
                }
            }
        }
        "webhook" {
            # A watcher of an earlier setup or the deployment template.
            foreach ($name in "Url", "Secret", "Format", "Preset", "HeaderName") { $global:TvVariables["TenuVaultWebhook$name"] = "old" }
            Invoke-Setup
            Invoke-Setup @{ WebhookUrl = "https://a.example.test/?x=1&y='2'"; WebhookSecret = "one"; WebhookPreset = "Datadog"; WebhookFormat = "Flat-JSON" }
            Invoke-Setup
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/" }
            Invoke-Failing @{ WebhookSecret = "two" }
            Invoke-Failing @{ WebhookSecret = "" }
            Invoke-Failing @{ WebhookPreset = "generic" }
            Invoke-Failing @{ WebhookFormat = "cef" }
            Invoke-Failing @{ WebhookHeaderName = "Authorization" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookPreset = "datadog"; WebhookSecret = "" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookPreset = "sumo"; WebhookSecret = "x" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookHeaderName = "X-Key"; WebhookSecret = "" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookPreset = "elastic-agent"; WebhookSecret = "to$([char]0x212a)en" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookHeaderName = "X-Key"; WebhookSecret = "line`nbreak" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookPreset = "datadog"; WebhookSecret = "  " }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookHeaderName = "X-$([char]0x212a)ey"; WebhookSecret = "two" }
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookHeaderName = "Range"; WebhookSecret = "two" }
            $global:TvFailVariable = "TenuVaultWebhook"
            Invoke-Failing @{ WebhookUrl = "https://b.example.test/"; WebhookSecret = "two" }
            $global:TvFailVariable = $null
            Invoke-Setup @{ WebhookUrl = "https://b.example.test/"; WebhookSecret = "signing-k$([char]0xe9)y" }
            Invoke-Setup @{ WebhookUrl = "https://c.example.test/"; WebhookPreset = "sumo" }
            Invoke-Setup @{ Remove = $true }
        }
        "schedules" {
            # A schedule of someone else with a similar name is never touched.
            $global:TvSchedules["TenuVaultNotificationCheck-7"] = [pscustomobject]@{ Name = "TenuVaultNotificationCheck-7"; Frequency = "Hour"; Interval = 1; StartTime = [DateTimeOffset]::UtcNow.AddHours(1) }
            Invoke-Setup
            Invoke-Setup @{ ScheduleIntervalMinutes = 15 }
            Invoke-Setup @{ ScheduleIntervalMinutes = 15 }
            Invoke-Setup @{ ScheduleIntervalMinutes = 30 }
            Invoke-Setup
            Invoke-Setup @{ ScheduleIntervalHours = 4 }
            Invoke-Setup @{ ScheduleIntervalMinutes = 20 }
            Invoke-Setup @{ Remove = $true }
        }
        "conflict" {
            Invoke-Failing @{ ScheduleIntervalMinutes = 15; ScheduleIntervalHours = 2 }
        }
        "alerts" {
            $global:TvVariables["TenuVaultAlertRules"] = '{"schema":"tenuvault.watcher-alerts/v1","alerts":[]}'
            Invoke-Setup
            Invoke-Setup @{ AlertRulesPath = $alertsPath }
            $global:TvBlobs["tenuvault-notification-state/alerts-last-good.json"] = $global:TvBlobs["tenuvault-notification-state/alerts.json"]
            Invoke-Setup
            Invoke-Setup @{ AlertRulesPath = "" }
        }
        "lease" {
            $global:TvVariables["TenuVaultAlertRules"] = "legacy"
            $global:TvBlobs["tenuvault-notification-state/alerts.json"] = "live"
            $global:TvBlobs["tenuvault-notification-state/alerts-last-good.json"] = "cache"
            Invoke-Setup @{ AlertRulesPath = ""; WhatIf = $true }
            $global:TvCreateRace = $true
            $global:TvOwner = "watcher"
            Invoke-Failing @{ AlertRulesPath = "" }
            Invoke-Failing @{ AlertRulesPath = $alertsPath }
            $global:TvOwner = ""
            $global:TvLoseLease = $true
            Invoke-Failing @{ AlertRulesPath = "" }
            $global:TvLoseLease = $false
            $global:TvOwner = ""
            $global:TvDeleteFails = $true
            Invoke-Failing @{ AlertRulesPath = "" }
            $global:TvDeleteFails = $false
            Invoke-Setup @{ AlertRulesPath = "" }
            Invoke-Setup @{ AlertRulesPath = "" }
        }
        "disabled" {
            Invoke-Setup | Out-Null
            $global:TvSchedules["TenuVaultNotificationCheck"] | Add-Member -NotePropertyName IsEnabled -NotePropertyValue $false -Force
            Invoke-Setup 3>&1 | ForEach-Object { [string]$_ }
            Write-Output (ConvertTo-Json @{ enabled = $global:TvSchedules["TenuVaultNotificationCheck"].IsEnabled } -Compress)
        }
        "forbidden" {
            Invoke-Setup @{ AlertRulesPath = $alertsPath } | Out-Null
            $global:TvBlobForbidden = $true
            Invoke-Failing @{ AlertRulesPath = "" }
            Write-Output (ConvertTo-Json @{ kept = $global:TvBlobs.ContainsKey("tenuvault-notification-state/alerts.json") } -Compress)
        }
        default { throw "Unknown scenario $Scenario" }
    }
} finally {
    Remove-Item -LiteralPath $alertsPath -Force -ErrorAction SilentlyContinue
}
