param([string]$Scenario = "missing-scope")
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../../../resources/runbooks/Invoke-TenuVaultBackup.ps1") -LibraryOnly -TenantKey "11111111" -BackupProfile "daily"
[Environment]::SetEnvironmentVariable("TenuVaultTenantId-11111111", "11111111-2222-3333-4444-555555555555")
[Environment]::SetEnvironmentVariable("TenuVaultStorageAccount-11111111", "teststorage")
[Environment]::SetEnvironmentVariable("TenuVaultProfileMaxGapHours-11111111-daily", "24")
if ($Scenario -eq "excluded-overlap") {
    [Environment]::SetEnvironmentVariable("TenuVaultExcludedFolders-11111111", "Apps")
    [Environment]::SetEnvironmentVariable("TenuVaultProfileFolders-11111111-daily", "Apps")
}
$graphTokenResource = $null
function Get-TvManagedIdentityToken {
    param($Resource)
    if ($Resource -notlike "*storage*") {
        $script:graphTokenResource = $Resource
        throw "Unexpected Graph request."
    }
    return "fixture"
}
function Write-TvAuditStart {}
function Complete-TvAuditRun {}
function Send-TvBackupOutcome {}
$blobs = @{}
function Set-TvBlob { param($Account, $Name, $Body, $Token) $blobs[$Name] = ConvertFrom-Json $Body }
try { Invoke-TvBackup | Out-Null } catch { $reason = $_.Exception.Message }
@{ reason = $reason; blobs = $blobs; graphTokenResource = $graphTokenResource } | ConvertTo-Json -Compress -Depth 10
