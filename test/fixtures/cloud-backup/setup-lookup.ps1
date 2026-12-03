param(
    [ValidateSet("StorageAuth", "StorageListDenied", "Missing", "OtherGroup", "RoleAuth", "AutomationAuth")]
    [string]$Scenario
)

$ErrorActionPreference = "Stop"
$PSModuleAutoLoadingPreference = "None"
Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility
$tenantId = "11111111-2222-3333-4444-555555555555"
$storageGroup = "/subscriptions/demo/resourceGroups/rg-storage"
$lookups = [System.Collections.Generic.List[string]]::new()
$writes = [System.Collections.Generic.List[string]]::new()

class ResourceNotFoundException : System.Exception {
    ResourceNotFoundException([string]$message) : base($message) { }
}

function Get-Module { param([switch]$ListAvailable, $Name) $true }
function Get-AzContext { @{ Subscription = @{ Name = "Demo"; Id = "demo" }; Tenant = @{ Id = $tenantId } } }
function Get-AzStorageAccount {
    [CmdletBinding()] param($ResourceGroupName, $Name)
    if ($Name) {
        $lookups.Add("storage by name")
        if ($Scenario -eq "StorageAuth") {
            Write-Error "Your Azure credentials have not been set up or have expired"
        } else {
            Write-Error -Exception ([ResourceNotFoundException]::new("Storage account not found in this resource group"))
        }
        return
    }

    $lookups.Add("storage list")
    if ($Scenario -eq "StorageListDenied") { Write-Error "AuthorizationFailed" }
    if ($Scenario -eq "Missing") { return }
    @{
        StorageAccountName = "stbackupfixture"
        ResourceGroupName = "rg-storage"
        Id = "$storageGroup/providers/Microsoft.Storage/storageAccounts/stbackupfixture"
    }
}
function Get-AzStorageAccountManagementPolicy { [CmdletBinding()] param($ResourceGroupName, $StorageAccountName) }
function Get-AzRoleDefinition {
    [CmdletBinding()] param($Name)
    if ($Scenario -eq "RoleAuth") { Write-Error "SharedTokenCacheCredential authentication unavailable" }
}
function Invoke-AzRestMethod {
    param($Method, $Path)
    if ($Method -ne "Get") {
        $writes.Add("REST $Method")
        throw "Unexpected Azure write"
    }
    $lookups.Add($Path)
    @{ Content = '{"value":[{"actions":["*"],"notActions":[]}]}' }
}
function Get-AzResourceGroup { [CmdletBinding()] param($Name) }
function Get-AzAutomationAccount {
    [CmdletBinding()] param($ResourceGroupName, $Name)
    if ($Scenario -eq "AutomationAuth") { Write-Error "SharedTokenCacheCredential authentication unavailable" }
}
function New-AzResourceGroup {
    param($Name, $Location)
    $writes.Add("create resource group")
    throw "Unexpected Azure write"
}

$setup = Join-Path $PSScriptRoot "../../../resources/New-TenuVaultCloudBackup.ps1"
$arguments = @{
    TenantId = $tenantId
    StorageAccountName = "stbackupfixture"
    Location = "westeurope"
    NoFailureAlert = $true
    WhatIf = $Scenario -eq "OtherGroup"
}
$errorText = $null
try { $null = & $setup @arguments 6>&1 } catch { $errorText = $_.Exception.Message }
@{ error = $errorText; lookups = $lookups.ToArray(); writes = $writes.ToArray() } | ConvertTo-Json -Compress
