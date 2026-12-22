param([ValidateSet("unknown", "duplicates", "remove", "whatif", "missing", "denied", "hourly-times", "month-day", "reserved-name")][string]$Scenario)

$ErrorActionPreference = "Stop"
$setup = Join-Path $PSScriptRoot "../../../resources/New-TenuVaultCloudBackup.ps1"
$tenant = "11111111-2222-3333-4444-555555555555"
$fixture = @{ ContextReads = 0; Deletes = @() }

function Get-Module { param($Name, [switch]$ListAvailable) $true }
function Get-AzContext {
    $fixture.ContextReads++
    if ($Scenario -in @("unknown", "duplicates")) {
        $profileFolders = (Get-Variable -Name ProfileFolders -Scope 1).Value
        throw "Reached Azure context with folders: $($profileFolders -join ',')"
    }
    @{ Tenant = @{ Id = $tenant }; Subscription = @{ Id = "test"; Name = "test" } }
}
function Get-AzAutomationAccount { [CmdletBinding()] param($ResourceGroupName, $Name) @{ Name = $Name } }
function Get-AzAutomationScheduledRunbook { [CmdletBinding()] param($ResourceGroupName, $AutomationAccountName, $RunbookName, $ScheduleName) }
function Unregister-AzAutomationScheduledRunbook {
    [CmdletBinding(SupportsShouldProcess)]
    param($ResourceGroupName, $AutomationAccountName, $RunbookName, $ScheduleName, [switch]$Force)
}
function Get-AzAutomationSchedule { [CmdletBinding()] param($ResourceGroupName, $AutomationAccountName, $Name) }
function Get-AzAutomationVariable { [CmdletBinding()] param($ResourceGroupName, $AutomationAccountName) }
function New-AzStorageContext {
    [CmdletBinding()]
    param($StorageAccountName, [switch]$UseConnectedAccount)
    if (-not $UseConnectedAccount) { throw "Expected connected-account authentication" }
    $StorageAccountName
}
function Remove-AzStorageBlob {
    [CmdletBinding(SupportsShouldProcess)]
    param($Container, $Blob, $Context)
    $fixture.Deletes += "$Context/$Container/$Blob"
    if ($Scenario -eq "missing") { throw [System.Net.Http.HttpRequestException]::new("Missing", $null, [System.Net.HttpStatusCode]::NotFound) }
    if ($Scenario -eq "denied") { throw "Access denied" }
}

$params = @{ TenantId = $tenant; StorageAccountName = "teststorage"; NoFailureAlert = $true }
$errorMessage = $null
$output = @()
try {
    if ($Scenario -in @("unknown", "duplicates")) {
        $folders = if ($Scenario -eq "unknown") { @("compliancepolicies", "UnknownFolder") } else { @("CompliancePolicies", " CompliancePolicies ", "DeviceConfigurations") }
        & $setup @params -Profile daily -ProfileFolders $folders
    } elseif ($Scenario -eq "hourly-times") {
        & $setup @params -Profile frequent -ProfileFolders CompliancePolicies -Frequency Hourly -Times @("02:00", "04:00")
    } elseif ($Scenario -eq "month-day") {
        & $setup @params -Profile monthly -ProfileFolders CompliancePolicies -Frequency Monthly -MonthDay 31
    } elseif ($Scenario -eq "reserved-name") {
        & $setup @params -Profile weekly-2 -ProfileFolders CompliancePolicies
    } else {
        $output = @(& $setup @params -RemoveProfile daily -WhatIf:($Scenario -eq "whatif") 3>&1 6>&1)
    }
} catch {
    $errorMessage = $_.Exception.Message
}

@{
    error = $errorMessage
    contextReads = $fixture.ContextReads
    deletes = $fixture.Deletes
    warnings = @($output | Where-Object { $_ -is [System.Management.Automation.WarningRecord] } | ForEach-Object Message)
} | ConvertTo-Json -Compress
