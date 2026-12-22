$ErrorActionPreference = "Stop"
. "$PSScriptRoot/../../../resources/runbooks/Invoke-TenuVaultBackup.ps1" -LibraryOnly -TenantKey "11111111"

function Read-TestTenant {
    try { return Get-TvRequiredVariable "TenuVaultTenantId" }
    catch { return $_.Exception.Message }
}

[Environment]::SetEnvironmentVariable("TenuVaultTenantId", $null)
[Environment]::SetEnvironmentVariable("TenuVaultTenantId-11111111", $null)
Set-Variable IsLinux -Value $true -Force
$missingCommand = Read-TestTenant

function Get-AutomationVariable {
    [CmdletBinding()]
    param([string]$Name)
    if ($script:assets.ContainsKey($Name)) { return $script:assets[$Name] }
    if ($script:lookupFailure) { throw $script:lookupFailure }
}
$script:assets = @{}
$script:lookupFailure = "Automation asset service is unavailable."
$failedLookup = Read-TestTenant
[Environment]::SetEnvironmentVariable("TenuVaultTenantId", "local-tenant")
$local = Read-TestTenant
[Environment]::SetEnvironmentVariable("TenuVaultTenantId", $null)

Set-Variable IsLinux -Value $false -Force
$windowsMissing = Read-TestTenant
$script:assets["TenuVaultTenantId-11111111"] = "worker-tenant"
$windows = Read-TestTenant
$script:assets = @{ TenuVaultTenantId = "sandbox-tenant" }
$sandbox = Read-TestTenant

@{ missingCommand = $missingCommand; failedLookup = $failedLookup; local = $local
    windowsMissing = $windowsMissing; windows = $windows; sandbox = $sandbox } | ConvertTo-Json -Compress
