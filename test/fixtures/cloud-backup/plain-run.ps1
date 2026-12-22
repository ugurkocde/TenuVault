<#
.SYNOPSIS
    Runs Invoke-TvBackup from the cloud backup runbook against mocked tokens, Graph and storage,
    and writes one JSON line per scenario with every HTTP call the run made.
#>
[CmdletBinding()]
param([string]$RunbookPath, [switch]$ZeroSaved)

$ErrorActionPreference = "Stop"
if (-not $RunbookPath) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
    $RunbookPath = Join-Path $repoRoot "resources/runbooks/Invoke-TenuVaultBackup.ps1"
}
. $RunbookPath -LibraryOnly

[Environment]::SetEnvironmentVariable("TenuVaultTenantId", "11111111-2222-3333-4444-555555555555")
[Environment]::SetEnvironmentVariable("TenuVaultStorageAccount", "stcontoso")
# A setup from before 1.2.0 still has this variable; the runbook must not read the vault it names.
[Environment]::SetEnvironmentVariable("TenuVaultKeyVault", "kv-tenuvault-abc123")

$script:calls = [System.Collections.Generic.List[object]]::new()
$script:failGraphToken = $false
$script:failDetail = $false
$script:timeoutDetail = $false
$script:secondListPage = $null
$script:listResponses = @{}
$script:privateDetail = $false
$script:relationshipStatus = $null
$script:failReportList = $false
$script:failCompliance = $false
$script:maskOma = $false
$script:failAuditReceipt = $false
$script:windows365DeniedPaths = @()
$script:graphRoles = $null
$expansions = Get-Content (Join-Path $PSScriptRoot "expanded-assignments.json") -Raw | ConvertFrom-Json -AsHashtable
$script:baselineAssignments = ConvertTo-Json -InputObject $expansions.assignments -Compress -Depth 5

function Get-TvManagedIdentityToken {
    param([string]$Resource)
    $script:calls.Add([pscustomobject]@{ uri = "token:$Resource"; method = "Token"; contentType = $null; ifNoneMatch = $null; body = $null })
    if ($script:failGraphToken -and $Resource -like "https://graph.microsoft.com*") { throw "Could not get a managed identity token for $Resource." }
    if ($null -ne $script:graphRoles -and $Resource -eq "https://graph.microsoft.com/") {
        $claims = @{ roles = @($script:graphRoles) } | ConvertTo-Json -Compress
        $payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($claims)).TrimEnd("=").Replace("+", "-").Replace("/", "_")
        return "e30.$payload.sig"
    }
    return "token"
}

function Invoke-TvHttp {
    param([string]$Uri, [string]$Token, [string]$Method = "Get", [hashtable]$Headers, [byte[]]$BodyBytes, [string]$ContentType, [long]$MaxBytes = 0)
    if ($script:failReportList -and $Uri -like "*/intune-backups?*comp=list*") { throw [InvalidOperationException]::new("storage listing is unavailable") }
    if ($script:failCompliance -and $Uri -like "https://graph.microsoft.com/beta/deviceManagement/deviceCompliancePolicies*") { throw [TvHttpError]::new(500, "HTTP 500") }
    $body = if ($null -ne $BodyBytes) { [Text.Encoding]::UTF8.GetString($BodyBytes) } else { $null }
    $script:calls.Add([pscustomobject]@{ uri = $Uri; method = $Method; contentType = $ContentType; ifNoneMatch = $Headers["If-None-Match"]; body = $body })
    if ($ZeroSaved -and $Method -eq "Put") {
        if ($Uri -like "*/intune-backups/backup-*/*/*.json") { throw [TvHttpError]::new(500, "Policy upload failed") }
        if ($Uri -like "*/metadata.json" -and $Headers["If-None-Match"] -eq "*") { throw [TvHttpError]::new(409, "Metadata already exists") }
    }
    if ($script:failAuditReceipt -and $Uri -like "*/tenuvault-backup-results/audit-receipts/*") { throw [TvHttpError]::new(403, "Audit receipt denied") }
    $text = '{"value":[]}'
    $graphPrefix = "https://graph.microsoft.com"
    if ($Uri.StartsWith($graphPrefix)) {
        $endpoint = $Uri.Substring($graphPrefix.Length)
        if ($script:windows365DeniedPaths -contains $endpoint) {
            $errorResponse = [TvHttpError]::new(403, "HTTP 403 Access is denied to the requested resource.")
            $errorResponse.GraphCode = "accessDenied"
            throw $errorResponse
        }
        if ($script:relationshipStatus -and $endpoint -eq "/beta/deviceManagement/deviceConfigurations/cfg-1/assignments") {
            throw [TvHttpError]::new($script:relationshipStatus, "Relationship read refused")
        }
        if ($script:listResponses.Contains($endpoint)) {
            $text = ConvertTo-Json -InputObject $script:listResponses[$endpoint] -Compress -Depth 16
            return @{ Status = 200; Bytes = [Text.Encoding]::UTF8.GetBytes($text); Text = $text }
        }
    }
    if ($Uri -like "*/tenuvault-backup-results?*comp=list*") {
        $text = "<EnumerationResults><Blobs /><NextMarker /></EnumerationResults>"
    } elseif (($Uri -like "*/tenuvault-backup-results/audit-*/*" -or $Uri -like "*/intune-backups/cloud-backup-status-*") -and $Method -eq "Get") {
        throw [TvHttpError]::new(404, "HTTP 404")
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/applePushNotificationCertificate") {
        # No push certificate was ever uploaded: recorded as not configured, not as a failure.
        throw [TvHttpError]::new(404, "HTTP 404")
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/androidManagedStoreAccountEnterpriseSettings") {
        $text = '{"id":"androidManagedStoreAccountEnterpriseSettings","bindStatus":"notBound"}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/settings") {
        $text = '{"deviceComplianceCheckinThresholdDays":0,"isScheduledActionEnabled":true,"secureByDefault":false,"enhancedJailBreak":false}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations") {
        $text = '{"value":[{"id":"cfg-1","displayName":"Baseline Wi-Fi"}]}'
        if ($script:privateDetail) { $text = '{"value":[{"id":"cfg-1","displayName":"Private Ada admin+lab@example.test"}]}' }
        if ($null -ne $script:secondListPage) {
            $text = '{"value":[],"@odata.nextLink":"https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations?page=2"}'
        }
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations?page=2") {
        $text = $script:secondListPage
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/windowsAutopilotDeviceIdentities") {
        # A list-only type: the entry is the snapshot, with status fields and secrets left out.
        $text = '{"value":[{"id":"ap-1","serialNumber":"SN-0001","manufacturer":"Contoso","model":"Laptop 7","groupTag":"Sales","displayName":null,"userPrincipalName":"","lastContactedDateTime":"2026-11-01T10:00:00Z","enrollmentState":"enrolled","deviceAccountPassword":"secret","productKey":"PK-1","managedDeviceId":"md-1"}]}'
    } elseif ($Uri -like "*getOmaSettingPlainTextValue*") {
        throw [TvHttpError]::new(403, "No access to plaintext")
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/cfg-1/assignments") {
        $text = '{"value":[]}'
    } elseif ($Uri -like "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/cfg-2*") {
        $text = '{"id":"cfg-2","displayName":"Second policy","assignments":[]}'
    } elseif ($Uri -like "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/cfg-1*") {
        if ($script:privateDetail) { throw [TvHttpError]::new(400, "HTTP 400 for Private Ada guest_example.test#EXT#@tenant.onmicrosoft.com") }
        if ($script:timeoutDetail) { throw [TimeoutException]::new("Detail call timed out for admin+lab@example.test") }
        if ($script:failDetail) { throw [TvHttpError]::new(401, "HTTP 401") }
        $text = '{"@odata.context":"x","id":"cfg-1","displayName":"Baseline Wi-Fi","lastModifiedDateTime":"2026-11-01T10:00:00Z","assignments":' + $script:baselineAssignments + '}'
        if ($script:maskOma -and $Uri -match "/cfg-1(?:\?|$)") {
            $text = '{"id":"cfg-1","displayName":"Baseline Wi-Fi","omaSettings":[{"@odata.type":"#microsoft.graph.omaSettingString","isEncrypted":true,"value":"****","secretReferenceValueId":"sample"}],"assignments":[]}'
        }
    }
    return @{ Status = 200; Bytes = [Text.Encoding]::UTF8.GetBytes($text); Text = $text }
}

if ($ZeroSaved) {
    $output = [System.Collections.Generic.List[string]]::new()
    try { Invoke-TvBackup | ForEach-Object { $output.Add([string]$_) } } catch { $errorText = $_.Exception.Message }
    Write-Output (@{ calls = $script:calls.ToArray(); output = $output.ToArray(); error = $errorText } | ConvertTo-Json -Compress -Depth 5)
    return
}

# 1. A successful run.
$output = @(Invoke-TvBackup)
$baselineCalls = $script:calls.ToArray()
$baselineManifestWrite = $baselineCalls | Where-Object { $_.method -eq "Put" -and $_.uri -like "*/metadata.json" }
Write-Output (@{ calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# 2. The Graph token fails: the run still records its status and leaves a note.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failGraphToken = $true
$errorText = $null
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
Write-Output (@{ calls = @($script:calls.ToArray()); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 3. The run claims its folder, then Graph refuses: it records a failed manifest.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failGraphToken = $false
$script:failDetail = $true
$errorText = $null
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
Write-Output (@{ calls = @($script:calls.ToArray()); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 4. Change reports on, and the report step meets an unexpected storage error: the backup still
#    succeeds and the job output says why there is no report.
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", "names")
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failDetail = $false
$script:failReportList = $true
$errorText = $null
$output = @()
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
Write-Output (@{ calls = @($script:calls.ToArray()); output = @($output | ForEach-Object { [string]$_ }); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 5. Change reports on and a backup with warnings: no report, and the job output says so.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failReportList = $false
$script:failCompliance = $true
$errorText = $null
$output = @()
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", $null)
Write-Output (@{ calls = @($script:calls.ToArray()); output = @($output | ForEach-Object { [string]$_ }); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 6. and 7. Started by hand with TRIGGER Manual, and with a value that is neither Manual nor
#    Scheduled: the backup records manual, or scheduled with a warning line in the job output.
foreach ($value in @("Manual", "Nightly")) {
    $script:calls.Clear()
    $script:OutcomeSent = $false
    $script:failCompliance = $false
    $Trigger = $value
    $errorText = $null
    $output = @()
    try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
    Write-Output (@{ calls = @($script:calls.ToArray()); output = @($output | ForEach-Object { [string]$_ }); error = $errorText } | ConvertTo-Json -Compress -Depth 5)
}

# 8. A readable profile with a secret whose plaintext is refused.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:maskOma = $true
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", "names")
$Trigger = "Manual"
$errorText = $null
$output = @()
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
Write-Output (@{ calls = @($script:calls.ToArray()); output = @($output | ForEach-Object { [string]$_ }); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 9. A successful backup still checks for an earlier backup for its report when the audit receipt is denied.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:maskOma = $false
$script:failAuditReceipt = $true
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", "names")
$errorText = $null
$output = [System.Collections.Generic.List[string]]::new()
try { Invoke-TvBackup 2>&1 | ForEach-Object { $output.Add([string]$_) } } catch { $errorText = $_.Exception.Message }
Write-Output (@{ calls = @($script:calls.ToArray()); output = $output.ToArray(); error = $errorText } | ConvertTo-Json -Compress -Depth 5)

# 10. A detail read times out. 11 through 15. Lists with malformed or empty final pages.
# Compare the actual manifests from each capture.
$script:failAuditReceipt = $false
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", $null)
$before = ConvertFrom-TvJson $baselineManifestWrite.body
$older = @{ Name = "older"; Metadata = $before }
$scenarios = @(foreach ($page in @($null, '{}', '{"value":null}', '{"value":{"id":"cfg-2"}}', '{"value":[],"@odata.nextLink":false}', '{"value":[]}')) {
    @{ Page = $page; Timeout = $null -eq $page; Responses = @{} }
})
$parity = Get-Content (Join-Path $PSScriptRoot "list-pages.json") -Raw | ConvertFrom-Json -AsHashtable
$scenarios += @($parity | ForEach-Object { @{ Responses = $_.responses } })
$scenarios += @{ PrivateDetail = $true; Responses = @{} }
$scenarios += @(foreach ($case in $expansions.cases) {
    $responses = @{}
    if ($case.Contains("list")) {
        $responses["/beta/deviceManagement/deviceConfigurations"] = @{ value = $case.list }
    }
    if ($case.Contains("detail")) {
        $responses['/beta/deviceManagement/deviceConfigurations/cfg-1?$expand=assignments'] = $case.detail
    } elseif ($case.Contains("assignments") -or $case.relationshipPages -or $case.relationshipStatus) {
        $detail = @{ id = "cfg-1"; displayName = "Baseline Wi-Fi" }
        if ($case.Contains("assignments")) { $detail.assignments = $case.assignments }
        $responses['/beta/deviceManagement/deviceConfigurations/cfg-1?$expand=assignments'] = $detail
    }
    $relationship = "/beta/deviceManagement/deviceConfigurations/cfg-1/assignments"
    for ($index = 0; $index -lt $case.relationshipPages.Count; $index++) {
        $page = @{ value = @(foreach ($assignment in $case.relationshipPages[$index]) {
            if ($null -eq $assignment) { $null } else { $expansions.assignments[$assignment] }
        }) }
        if ($index + 1 -lt $case.relationshipPages.Count) { $page["@odata.nextLink"] = "https://graph.microsoft.com${relationship}?page=$($index + 2)" }
        $key = if ($index -eq 0) { $relationship } else { "${relationship}?page=$($index + 1)" }
        $responses[$key] = $page
    }
    @{ Responses = $responses; RelationshipStatus = $case.relationshipStatus }
})
$roleDetails = Get-Content (Join-Path $PSScriptRoot "role-details.json") -Raw | ConvertFrom-Json -AsHashtable
$scenarios += @{ Name = "role-details"; Responses = $roleDetails }
foreach ($scenario in $scenarios) {
    $script:calls.Clear()
    $script:OutcomeSent = $false
    $script:timeoutDetail = $scenario.Timeout
    $script:secondListPage = $scenario.Page
    $script:listResponses = $scenario.Responses
    $script:privateDetail = $scenario.PrivateDetail
    $script:relationshipStatus = $scenario.RelationshipStatus
    $output = [System.Collections.Generic.List[string]]::new()
    $errorText = $null
    try { Invoke-TvBackup 2>&1 | ForEach-Object { $output.Add([string]$_) } } catch { $errorText = $_.Exception.Message }
    $newerWrite = $script:calls | Where-Object { $_.method -eq "Put" -and $_.uri -like "*/metadata.json" }
    $newer = @{ Name = "newer"; Metadata = ConvertFrom-TvJson $newerWrite.body }
    $compared = Get-TvBackupDrifts -Older $older -Newer $newer -Types (Get-TvTypes) -ReadItem {
        param($backup, $file)
        $root = if ($backup -eq "older") { $baselineManifestWrite.uri } else { $newerWrite.uri }
        $escapedFile = ($file.Split('/') | ForEach-Object { [uri]::EscapeDataString($_) }) -join '/'
        $uri = $root -replace 'metadata.json$', $escapedFile
        $reads = if ($backup -eq "older") { $baselineCalls } else { $script:calls }
        $write = $reads | Where-Object { $_.method -eq "Put" -and $_.uri -eq $uri }
        if ($write) { return ConvertFrom-TvJson $write.body }
        return $null
    }
    Write-Output (@{ scenario = $scenario.Name; calls = @($script:calls.ToArray()); output = $output.ToArray(); error = $errorText; compared = $compared } | ConvertTo-Json -Compress -Depth 10)
}

# An opted-in tenant without Windows 365 leaves one availability notice and keeps its other coverage.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:listResponses = @{}
$script:windows365DeniedPaths = @("provisioningPolicies", "userSettings", "onPremisesConnections", "alertRules") | ForEach-Object {
    if ($_ -eq "alertRules") { "/beta/deviceManagement/monitoring/alertRules" }
    else { "/beta/deviceManagement/virtualEndpoint/$_" }
}
$script:graphRoles = @("CloudPC.Read.All")
[Environment]::SetEnvironmentVariable("TenuVaultIncludeWindows365", "true")
$output = @(Invoke-TvBackup)
Write-Output (@{ scenario = "windows365-unavailable"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# An opted-in tenant missing consent leaves the three application-readable types out before requesting them.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:graphRoles = @("DeviceManagementConfiguration.Read.All")
$output = @(Invoke-TvBackup)
Write-Output (@{ scenario = "windows365-no-consent"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# A successful empty collection alongside a refusal leaves coverage incomplete.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:graphRoles = @("CloudPC.Read.All")
$script:windows365DeniedPaths = @("/beta/deviceManagement/virtualEndpoint/provisioningPolicies")
$output = @(Invoke-TvBackup)
Write-Output (@{ scenario = "windows365-partial"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)
