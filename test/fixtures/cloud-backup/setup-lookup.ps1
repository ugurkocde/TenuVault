param(
    [ValidateSet("StorageAuth", "StorageListDenied", "Missing", "OtherGroup", "RoleAuth", "AutomationAuth",
        "GroupMissing", "GroupAuth", "PolicyMissing", "PolicyCodeOnly", "PolicyAuth", "IdentityMissing", "IdentityAuth")]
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

class ErrorResponseException : System.Exception {
    [object]$Response
    [object]$Body

    ErrorResponseException([System.Net.HttpStatusCode]$status, [string]$code) : base("Operation returned an invalid status code '$status'") {
        $this.Response = @{ StatusCode = $status }
        $this.Body = @{ Code = $code }
    }
}

class ErrorResponseMessageException : System.Exception {
    [System.Net.HttpStatusCode]$HttpStatus

    ErrorResponseMessageException([System.Net.HttpStatusCode]$status, [string]$message) : base($message) {
        $this.HttpStatus = $status
    }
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
            Write-Error -Exception ([ErrorResponseException]::new("NotFound", "StorageAccountNotFound"))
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
function Get-AzStorageAccountManagementPolicy {
    [CmdletBinding()] param($ResourceGroupName, $StorageAccountName)
    if ($Scenario -eq "PolicyMissing") {
        Write-Error -Exception ([ErrorResponseException]::new("NotFound", "ManagementPolicyNotFound"))
    }
    if ($Scenario -eq "PolicyCodeOnly") { Write-Error "ManagementPolicyNotFound: The management policy was not found." }
    if ($Scenario -eq "PolicyAuth") {
        Write-Error -Exception ([ErrorResponseException]::new("Forbidden", "AuthorizationFailed"))
    }
}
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
function Get-AzResourceGroup {
    [CmdletBinding()] param($Name)
    if ($Name) {
        Write-Error -Exception ([System.ArgumentException]::new("Provided resource group does not exist."))
        return
    }
    if ($Scenario -eq "GroupAuth") { Write-Error "AuthorizationFailed" }
    @{ ResourceGroupName = "rg-storage"; Location = "westeurope" }
    if ($Scenario -in @("AutomationAuth", "IdentityMissing", "IdentityAuth", "OtherGroup")) {
        @{ ResourceGroupName = "rg-tenuvault-backups"; Location = "westeurope" }
    }
}
function Get-AzAutomationAccount {
    [CmdletBinding()] param($ResourceGroupName, $Name)
    if ($Scenario -eq "AutomationAuth") { Write-Error "SharedTokenCacheCredential authentication unavailable" }
    if ($Scenario -in @("IdentityMissing", "IdentityAuth")) { return @{ AutomationAccountName = $Name } }
    Write-Error -Exception ([ResourceNotFoundException]::new("Automation account not found"))
}
function Get-AzResource {
    [CmdletBinding()] param($ResourceGroupName, $Name, $ResourceType)
    if ($Scenario -eq "IdentityAuth") {
        Write-Error -Exception ([ErrorResponseMessageException]::new("Forbidden", "AuthorizationFailed"))
    }
    if ($Scenario -eq "IdentityMissing") {
        Write-Error -Exception ([ErrorResponseMessageException]::new("NotFound", "ResourceNotFound"))
    }
}
function Set-AzAutomationAccount {
    param($ResourceGroupName, $Name, [switch]$AssignSystemIdentity)
    if ($AssignSystemIdentity) { $writes.Add("assign system identity") }
    throw "Stopped after identity assignment was requested"
}
function New-AzResourceGroup {
    param($Name, $Location)
    $writes.Add("create resource group")
    @{ ResourceGroupName = $Name; Location = $Location }
}
function New-AzAutomationAccount {
    param($ResourceGroupName, $Name, $Location, [switch]$AssignSystemIdentity)
    $writes.Add("create Automation account")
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
$warnings = @()
try {
    $warnings = @(& $setup @arguments 3>&1 6>$null |
        Where-Object { $_ -is [System.Management.Automation.WarningRecord] } | ForEach-Object Message)
} catch { $errorText = $_.Exception.Message }
@{ error = $errorText; lookups = $lookups.ToArray(); writes = $writes.ToArray(); warnings = $warnings } | ConvertTo-Json -Compress
