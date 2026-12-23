<#
.SYNOPSIS
    Runs Invoke-TvBackup from the cloud backup runbook against mocked tokens, Graph and storage,
    and writes one JSON line per scenario with every HTTP call the run made.
#>
[CmdletBinding()]
param([string]$RunbookPath, [switch]$ZeroSaved, [switch]$SecondaryCopyTests)

$ErrorActionPreference = "Stop"
if (-not $RunbookPath) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
    $RunbookPath = Join-Path $repoRoot "resources/runbooks/Invoke-TenuVaultBackup.ps1"
}
. $RunbookPath -LibraryOnly
$invokeRunbookHttp = ${function:Invoke-TvHttp}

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
$script:remoteHelpRefused = $false
$script:windows365DeniedPaths = @()
$script:graphRoles = $null
$expansions = Get-Content (Join-Path $PSScriptRoot "expanded-assignments.json") -Raw | ConvertFrom-Json -AsHashtable
$script:baselineAssignments = ConvertTo-Json -InputObject $expansions.assignments -Compress -Depth 5
$script:comparisonBlobs = $null
$script:policyNumbers = @(1)
$script:policyRevision = "before"
$script:previousFolder = "backup-2025-01-01-000000"

function Get-FixturePolicyName([int]$Number) {
    if ($null -eq $script:comparisonBlobs) { return "Baseline Wi-Fi" }
    # Three-byte characters make the full set of samples exceed the 4 KiB outcome limit.
    return "Profile $Number " + ([string][char]0x653f * 100)
}
$script:failIntuneAudit = $false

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
    param([string]$Uri, [string]$Token, [string]$Method = "Get", [hashtable]$Headers, [byte[]]$BodyBytes, [string]$ContentType, [long]$MaxBytes = 0, [int]$BudgetMs = 0, [switch]$RetryWithinBudget)
    if ($script:failReportList -and $Uri -like "*/intune-backups?*comp=list*") { throw [InvalidOperationException]::new("storage listing is unavailable") }
    if ($script:failCompliance -and $Uri -like "https://graph.microsoft.com/beta/deviceManagement/deviceCompliancePolicies*") { throw [TvHttpError]::new(500, "HTTP 500") }
    $body = if ($null -ne $BodyBytes) { [Text.Encoding]::UTF8.GetString($BodyBytes) } else { $null }
    $script:calls.Add([pscustomobject]@{ uri = $Uri; method = $Method; contentType = $ContentType; ifNoneMatch = $Headers["If-None-Match"]; body = $body })
    if ($ZeroSaved -and $Method -eq "Put") {
        if ($Uri -like "*/intune-backups/backup-*/*/*.json") { throw [TvHttpError]::new(500, "Policy upload failed") }
        if ($Uri -like "*/metadata.json" -and $Headers["If-None-Match"] -eq "*") { throw [TvHttpError]::new(409, "Metadata already exists") }
    }
    if ($SecondaryCopyTests -and $Uri -like "*.blob.core.windows.net/*") {
        $targetUri = [uri]$Uri
        if ($Method -eq "Put" -and $targetUri.AbsolutePath -match "/backup-") {
            if ($Headers["x-ms-copy-source"]) {
                if ($Token -ne "token" -or $Headers["x-ms-copy-source-authorization"] -ne "Bearer token" -or
                    $Headers["x-ms-source-if-match"] -ne '"0x8D9126CC8255C5D"' -or $Headers["If-None-Match"] -ne "*" -or $BodyBytes.Length -ne 0) {
                    throw "Unexpected copy authentication or conditions."
                }
                if ($script:copyScenario -eq "denied" -and $targetUri.AbsolutePath -like "*/Baseline*") {
                    throw [TvHttpError]::new(403, "HTTP 403 AuthorizationPermissionMismatch")
                }
                if ($script:copyScenario -eq "manifest-denied" -and $targetUri.AbsolutePath -like "*/metadata.json") {
                    throw [TvHttpError]::new(403, "HTTP 403 AuthorizationPermissionMismatch")
                }
                $length = $script:backupBlobs[$Headers["x-ms-copy-source"]]
                if ($script:copyScenario -eq "wrong-size" -and $targetUri.AbsolutePath -like "*/Baseline*") { $length++ }
                $script:backupBlobs[$Uri] = $length
                if (($script:copyScenario -in @("data-retry", "slow-retry") -and $targetUri.AbsolutePath -like "*/Baseline*") -or
                    ($script:copyScenario -eq "manifest-retry" -and $targetUri.AbsolutePath -like "*/metadata.json") -or
                    ($script:copyScenario -eq "owner-retry" -and $targetUri.AbsolutePath -like "*/.tenuvault-owner.json")) {
                    # The service committed the blob before reporting a retryable error. Run the
                    # real HTTP retry code, with Azure rejecting the retried create-only request.
                    return & $invokeRunbookHttp @PSBoundParameters
                }
                return @{ Status = 201 }
            }
            if ($script:copyScenario -eq "audit-manifest-lost" -and $targetUri.AbsolutePath -like "*/metadata.json" -and -not $Headers["If-None-Match"]) { throw [TvHttpError]::new(503, "HTTP 503") }
            $script:backupBlobs[$Uri] = $BodyBytes.Length
            if ($targetUri.AbsolutePath -like "*/auditEvents.json") {
                $script:auditBody = $BodyBytes
                # The file arrived and its answer was lost.
                if ($script:leftover) { throw [TvHttpError]::new(500, "HTTP 500") }
            }
        } elseif ($Method -eq "Get" -and $targetUri.AbsolutePath -like "*/auditEvents.json") {
            # Storage is busy once, so a request with a single attempt fails here.
            if ($BudgetMs -and -not $RetryWithinBudget) { throw [TvHttpError]::new(503, "HTTP 503 ServerBusy") }
            # Another file of the same length, which names and sizes cannot tell apart.
            $bytes = [byte[]]$script:auditBody.Clone()
            if ($script:copyScenario -eq "audit-changed") { $bytes[$bytes.Length - 1] = 32 }
            return @{ Status = 200; Bytes = $bytes }
        } elseif ($targetUri.Query -like "*comp=list&prefix=*") {
            $container = $targetUri.GetLeftPart([UriPartial]::Path) + "/"
            $prefix = [uri]::UnescapeDataString(($targetUri.Query -split "prefix=")[1].Split("&")[0])
            $matching = @($script:backupBlobs.Keys | Where-Object { $_.StartsWith($container + $prefix) } | Sort-Object)
            # A policy that disappeared from the primary backup before its copy.
            if ($script:copyScenario -eq "audit-policy-lost" -and $container -notlike "*stcontosorecovery*") { $matching = @($matching | Where-Object { $_ -notlike "*/Baseline*" }) }
            $next = ""
            if ($targetUri.Query -like "*&marker=page%2B2*") {
                $matching = @($matching | Select-Object -Skip 1)
            } elseif ($matching.Count -gt 1) {
                $matching = @($matching[0])
                $next = "page+2"
            }
            $blobs = foreach ($key in $matching) {
                $name = [Security.SecurityElement]::Escape([uri]::UnescapeDataString($key.Substring($container.Length)))
                "<Blob><Name>$name</Name><Properties><Content-Length>$($script:backupBlobs[$key])</Content-Length><Etag>0x8D9126CC8255C5D</Etag></Properties></Blob>"
            }
            return @{ Status = 200; Text = "$([char]0xFEFF)<?xml version=`"1.0`" encoding=`"utf-8`"?><EnumerationResults><Blobs>$blobs</Blobs><NextMarker>$next</NextMarker></EnumerationResults>" }
        }
    }
    if ($script:failAuditReceipt -and $Uri -like "*/tenuvault-backup-results/audit-receipts/*") { throw [TvHttpError]::new(403, "Audit receipt denied") }
    if ($script:failIntuneAudit -and $Uri -like "*/deviceManagement/auditEvents?*") { throw [TvHttpError]::new(403, "HTTP 403 private Graph message") }
    $text = '{"value":[]}'
    $graphPrefix = "https://graph.microsoft.com"
    if ($Uri.StartsWith($graphPrefix)) {
        $endpoint = $Uri.Substring($graphPrefix.Length)
        if ($script:remoteHelpRefused -and $endpoint -eq "/beta/deviceManagement/remoteAssistanceSettings") {
            $errorResponse = [TvHttpError]::new(403, "HTTP 403 RemoteAssistService")
            $errorResponse.GraphCode = "Forbidden"
            throw $errorResponse
        }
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
    if ($null -ne $script:comparisonBlobs -and $Uri -like "*/intune-backups/backup-*") {
        if ($Method -eq "Put") { $script:comparisonBlobs[$Uri] = $body }
        elseif ($script:comparisonBlobs.ContainsKey($Uri)) { $text = $script:comparisonBlobs[$Uri] }
        else { throw [TvHttpError]::new(404, "HTTP 404") }
        return @{ Status = 200; Bytes = [Text.Encoding]::UTF8.GetBytes($text); Text = $text }
    }
    if ($Uri -like "*/tenuvault-backup-results?*comp=list*") {
        $text = "$([char]0xFEFF)<EnumerationResults><Blobs /><NextMarker /></EnumerationResults>"
    } elseif ($Uri -like "*/intune-backups?*comp=list*" -and $null -ne $script:comparisonBlobs) {
        $text = "$([char]0xFEFF)<EnumerationResults><Blobs><BlobPrefix><Name>$script:previousFolder/</Name></BlobPrefix></Blobs><NextMarker /></EnumerationResults>"
    } elseif (($Uri -like "*/tenuvault-backup-results/audit-*/*" -or $Uri -like "*/intune-backups/cloud-backup-status-*") -and $Method -eq "Get") {
        throw [TvHttpError]::new(404, "HTTP 404")
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/applePushNotificationCertificate") {
        # No push certificate was ever uploaded: recorded as not configured, not as a failure.
        throw [TvHttpError]::new(404, "HTTP 404")
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/androidManagedStoreAccountEnterpriseSettings") {
        $text = '{"id":"androidManagedStoreAccountEnterpriseSettings","bindStatus":"notBound"}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/remoteAssistanceSettings") {
        $text = '{"remoteAssistanceState":"disabled","allowSessionsToUnenrolledDevices":false,"blockChat":false}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/dataProcessorServiceForWindowsFeaturesOnboarding") {
        $text = '{"hasValidWindowsLicense":false,"areDataProcessorServiceForWindowsFeaturesEnabled":false}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/settings") {
        $text = '{"deviceComplianceCheckinThresholdDays":0,"isScheduledActionEnabled":true,"secureByDefault":false,"enhancedJailBreak":false}'
    } elseif ($Uri -eq "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations") {
        $text = '{"value":[{"id":"cfg-1","displayName":"Baseline Wi-Fi"}]}'
        if ($null -ne $script:comparisonBlobs) {
            $text = @{ value = @($script:policyNumbers | ForEach-Object { @{ id = "cfg-$_"; displayName = Get-FixturePolicyName $_ } }) } | ConvertTo-Json -Compress
        }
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
    } elseif ($null -ne $script:comparisonBlobs -and $Uri -match '^https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations/cfg-(\d+)') {
        $number = [int]$Matches[1]
        $text = @{ id = "cfg-$number"; displayName = Get-FixturePolicyName $number; passwordRequired = $script:policyRevision -eq "after"; assignments = @() } | ConvertTo-Json -Compress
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

if ($SecondaryCopyTests) {
    $secondaryId = "/subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-copy/providers/Microsoft.Storage/storageAccounts/stcontosorecovery/blobServices/default/containers/backup-copies"
    $script:CopyHttpClient = [pscustomobject]@{ Attempts = 0 }
    $script:CopyHttpClient | Add-Member -MemberType ScriptMethod -Name SendAsync -Value {
        $this.Attempts++
        # Azure answers 409 or 412 for a blob that exists, and 403 to an identity that may only create.
        $exists = switch ($script:copyScenario) { "manifest-retry" { 409, "BlobAlreadyExists" } "owner-retry" { 403, "UnauthorizedBlobOverwrite" } default { 412, "ConditionNotMet" } }
        $status = if ($this.Attempts -eq 1) { 503 } else { $exists[0] }
        $response = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]$status)
        if ($script:copyScenario -eq "slow-retry") { $response.Headers.RetryAfter = [System.Net.Http.Headers.RetryConditionHeaderValue]::new([TimeSpan]::FromSeconds(60)) }
        if ($status -ne 503) {
            $response.Content = [System.Net.Http.StringContent]::new("<Error><Code>$($exists[1])</Code></Error>")
        }
        $task = [System.Threading.Tasks.TaskCompletionSource[System.Net.Http.HttpResponseMessage]]::new()
        $task.SetResult($response)
        return $task.Task
    }
    [Environment]::SetEnvironmentVariable("TenuVaultProfileFolders-daily", "DeviceConfigurations")
    foreach ($scenario in "verified", "denied", "wrong-size", "primary-warnings", "data-retry", "manifest-retry", "owner-retry", "manifest-denied", "malformed", "no-time", "slow-retry", "profile", "audit", "audit-changed", "audit-leftover", "audit-late", "audit-ca-only", "audit-manifest-lost", "audit-policy-lost", "audit-clock-ahead", "off") {
        $script:ArchiveLimitMinutes = if ($scenario -eq "audit-late") { -1 } else { 170 }
        $script:leftover = $scenario -eq "audit-leftover"
        # Three hours ahead, as the answers of Microsoft would show it.
        $script:MicrosoftZero = if ($scenario -eq "audit-clock-ahead") { [DateTime]::UtcNow.AddHours(-3).AddMilliseconds(-$script:RunClock.ElapsedMilliseconds) } else { $null }
        [Environment]::SetEnvironmentVariable("TenuVaultIncludeConditionalAccess", $(if ($scenario -eq "audit-ca-only") { "true" } else { $null }))
        [Environment]::SetEnvironmentVariable("TenuVaultProfileFolders-caonly", "ConditionalAccessPolicies")
        [Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", $(if ($scenario -like "audit*") { "true" } else { $null }))
        # The answer of the slow retry asks for 60 seconds, more than the copy has left.
        $script:CopyLimitMinutes = if ($scenario -eq "no-time") { -1 } elseif ($scenario -eq "slow-retry") { 0.75 } else { 150 }
        $BackupProfile = if ($scenario -eq "profile") { "daily" } elseif ($scenario -eq "audit-ca-only") { "caonly" } else { "" }
        $target = switch ($scenario) {
            "malformed" { $secondaryId.Replace("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", ("-" * 36)) }
            "off" { "off" }
            default { $secondaryId }
        }
        [Environment]::SetEnvironmentVariable("TenuVaultSecondaryStorage", $target)
        $script:copyScenario = $scenario
        $script:CopyHttpClient.Attempts = 0
        $script:backupBlobs = @{}
        $script:calls.Clear()
        $script:OutcomeSent = $false
        $script:failCompliance = $scenario -eq "primary-warnings"
        $errorText = $null
        $output = @()
        try { $output = @(Invoke-TvBackup 3>&1) } catch { $errorText = $_.Exception.Message }
        @{ scenario = $scenario; calls = @($script:calls.ToArray()); error = $errorText; copyAttempts = $script:CopyHttpClient.Attempts
           output = @($output | ForEach-Object { [string]$_ }) } | ConvertTo-Json -Compress -Depth 5
    }
    return
}

# 1. A successful run.
# 1. A successful run with archiving enabled.
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", "true")
$output = @(Invoke-TvBackup)
$baselineCalls = $script:calls.ToArray()
$baselineManifestWrite = $baselineCalls | Where-Object { $_.method -eq "Put" -and $_.uri -like "*/metadata.json" }
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", $null)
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

# 5. Change reports and archiving on: warnings skip the report but still save the archive.
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", "true")
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failReportList = $false
$script:failCompliance = $true
$errorText = $null
$output = @()
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", $null)
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", $null)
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

$script:calls.Clear()
$script:OutcomeSent = $false
$script:remoteHelpRefused = $true
$script:listResponses = @{
    "/beta/deviceManagement/microsoftTunnelConfigurations" = @{ value = @(@{ id = "cfg"; displayName = "VPN" }) }
    "/beta/deviceManagement/microsoftTunnelConfigurations/cfg" = @{ id = "cfg"; displayName = "VPN"; ipv6Network = $null; routeIncludes = @("route"); routesInclude = @("route"); lastUpdateDateTime = "today" }
    "/beta/deviceManagement/microsoftTunnelSites" = @{ value = @(@{ id = "site"; displayName = "Office" }) }
    '/beta/deviceManagement/microsoftTunnelSites/site?$expand=microsoftTunnelConfiguration' = @{ id = "site"; displayName = "Office"; upgradeAvailable = $true; microsoftTunnelConfiguration = @{ id = "cfg"; displayName = "VPN"; network = "hidden" } }
}
$output = @(Invoke-TvBackup)
Write-Output (@{ scenario = "tunnel"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)
$script:remoteHelpRefused = $false

[Environment]::SetEnvironmentVariable("TenuVaultIncludeCloudPki", "true")
$script:listResponses = @{
    "/beta/deviceManagement/cloudCertificationAuthority" = @{ value = @(@{ id = "ca"; displayName = "Root" }) }
    "/beta/deviceManagement/cloudCertificationAuthority/ca" = @{ id = "ca"; displayName = "Root"; certificationAuthorityStatus = "active"; validityEndDateTime = "2027-01-01T00:00:00Z"; certificateSigningRequest = "omit"; versions = @("omit"); leafCertificates = @("omit") }
}
foreach ($permission in @("DeviceManagementConfiguration.Read.All", "DeviceManagementCloudCA.Read.All")) {
    $script:calls.Clear()
    $script:OutcomeSent = $false
    $script:graphRoles = @($permission)
    $output = @(Invoke-TvBackup)
    Write-Output (@{ scenario = "pki-$permission"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)
}
[Environment]::SetEnvironmentVariable("TenuVaultIncludeCloudPki", $null)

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

# A profile of Windows 365 alone without consent read nothing, so it must not pass for a backup.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:graphRoles = @("DeviceManagementConfiguration.Read.All")
[Environment]::SetEnvironmentVariable("TenuVaultProfileFolders-cloudpc", "CloudPcProvisioningPolicies,CloudPcUserSettings")
$BackupProfile = "cloudpc"
$errorText = $null
$output = @()
try { $output = @(Invoke-TvBackup) } catch { $errorText = $_.Exception.Message }
$BackupProfile = ""
Write-Output (@{ scenario = "windows365-only-no-consent"; calls = @($script:calls.ToArray()); output = $output; error = $errorText } | ConvertTo-Json -Compress -Depth 5)

$script:windows365DeniedPaths = @()
$script:graphRoles = $null
[Environment]::SetEnvironmentVariable("TenuVaultIncludeWindows365", $null)

# Graph denies the Intune audit read, while the policy backup succeeds.
$script:listResponses = @{}
$script:timeoutDetail = $false
$script:secondListPage = $null
$script:privateDetail = $false
$script:relationshipStatus = $null
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failAuditReceipt = $false
$script:failIntuneAudit = $true
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", "true")
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", $null)
$output = @(Invoke-TvBackup 3>&1 | ForEach-Object { [string]$_ })
Write-Output (@{ scenario = "archive-denied"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# Restored permissions let the next run archive normally.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failIntuneAudit = $false
$output = @(Invoke-TvBackup 3>&1 | ForEach-Object { [string]$_ })
Write-Output (@{ scenario = "archive-restored"; calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)
[Environment]::SetEnvironmentVariable("TenuVaultArchiveIntuneAudit", $null)

# Last: compare two complete cloud backups with five deletions, updates and creations each.
$script:listResponses = @{}
$script:timeoutDetail = $false
$script:secondListPage = $null
$script:privateDetail = $false
$script:relationshipStatus = $null
$script:calls.Clear()
$script:OutcomeSent = $false
$script:failAuditReceipt = $false
$script:comparisonBlobs = @{}
$script:policyNumbers = 1..10
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", $null)
$null = @(Invoke-TvBackup)
foreach ($uri in @($script:comparisonBlobs.Keys)) {
    $previousUri = $uri -replace '/backup-\d{4}-\d{2}-\d{2}-\d{6}/', "/$script:previousFolder/"
    $script:comparisonBlobs[$previousUri] = $script:comparisonBlobs[$uri]
    $script:comparisonBlobs.Remove($uri)
}
$script:calls.Clear()
$script:OutcomeSent = $false
$script:policyNumbers = 6..15
$script:policyRevision = "after"
[Environment]::SetEnvironmentVariable("TenuVaultChangeReport", "names")
$output = @(Invoke-TvBackup)
Write-Output (@{ calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# After a long run the result goes out before the report, so a slow report cannot cost it.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:ReportFirstMinutes = 0
$script:policyRevision = "before"
$output = @(Invoke-TvBackup)
Write-Output (@{ calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)

# A report that runs out of time ends without costing the result, and never compares half of the files.
$script:calls.Clear()
$script:OutcomeSent = $false
$script:ReportFirstMinutes = 120
$script:ReportLimitMinutes = -1
$output = @(Invoke-TvBackup)
Write-Output (@{ calls = @($script:calls.ToArray()); output = $output } | ConvertTo-Json -Compress -Depth 5)
