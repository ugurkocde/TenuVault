# Runs the whole storage setup script against stand-ins for the Az commands and prints every change it makes.
param([string]$ScriptPath, [string]$StatePath, [string]$ArgumentsPath)
$ErrorActionPreference = "Stop"
$global:state = Get-Content -Raw $StatePath | ConvertFrom-Json
$global:changes = [System.Collections.Generic.List[string]]::new()
$global:looks = @{}
$global:created = @()
$global:lifecycleReads = 0
$global:accountReads = 0
function global:Get-Module { [pscustomobject]@{ Name = "Az"; Version = [version]"9.7.2" } }
function global:Get-AzContext { [pscustomobject]@{ Subscription = [pscustomobject]@{ Name = "Contoso"; Id = "sub" } } }
function global:Get-AzResourceGroup { [pscustomobject]@{ Location = "westeurope"; ResourceId = "/subscriptions/sub/resourceGroups/group" } }
function global:Get-AzStorageAccountNameAvailability { [pscustomobject]@{ NameAvailable = $true } }
function global:Get-AzStorageAccount {
    param($ResourceGroupName, $Name, $ErrorAction)
    $global:accountReads++
    # Another administrator sets a default policy after the script looked at the account.
    if ($global:state.accountPolicyAppears -and $global:accountReads -ge 2) {
        $global:state.account | Add-Member -NotePropertyName ImmutableStorageWithVersioning -NotePropertyValue ([pscustomobject]@{ Enabled = $true; ImmutabilityPolicy = $global:state.accountPolicyAppears }) -Force
    }
    $global:state.account
}
function global:New-AzStorageAccount {
    $global:changes.Add("create account")
    $global:state.account = [pscustomobject]@{ Id = "/account"; Kind = "StorageV2"; Location = "westeurope"; Sku = [pscustomobject]@{ Name = "Standard_LRS" }; AccessTier = "Hot"; MinimumTlsVersion = "TLS1_2"; AllowBlobPublicAccess = $false; AllowSharedKeyAccess = $false; EnableHttpsTrafficOnly = $true; EnableHierarchicalNamespace = $false }
    $global:state.account
}
function global:Set-AzStorageAccount { $global:changes.Add("secure account") }
function global:Get-AzStorageAccountManagementPolicy {
    $global:lifecycleReads++
    if ($global:state.lifecycleAppears -and $global:lifecycleReads -ge 2) { return [pscustomobject]@{ Rules = @($global:state.lifecycleAppears) } }
    if (-not $global:state.lifecycle) { return }
    if ($global:state.lifecycle -is [string]) {
        # What Az.Storage threw for an account without rules on 2026-12-22: an exception whose response has the status.
        $exception = [Exception]::new("Operation returned an invalid status code '$($global:state.lifecycle)'")
        $exception | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = [Net.HttpStatusCode]$global:state.lifecycle })
        throw $exception
    }
    [pscustomobject]@{ Rules = @($global:state.lifecycle) }
}
function global:Get-AzRmStorageContainer {
    [CmdletBinding()] param($ResourceGroupName, $StorageAccountName, $Name)
    if ($global:state.containersFail) { Write-Error "AuthorizationFailed" ; return }
    # Another administrator sets a policy between the first look at a container and the write.
    if ($Name -and $global:state.policyAppears) {
        $global:looks[$Name] = 1 + $global:looks[$Name]
        if ($global:looks[$Name] -ge 2 -or $global:created -contains $Name) {
            $global:state.containers | Where-Object { $_ -and $_.Name -eq $Name } | ForEach-Object {
                $_.HasImmutabilityPolicy = $true
                $_ | Add-Member -NotePropertyName Days -NotePropertyValue $global:state.policyAppears -Force
            }
        }
    }
    $global:state.containers | Where-Object { $_ -and (-not $Name -or $_.Name -eq $Name) }
}
function global:New-AzRmStorageContainer {
    param($ResourceGroupName, $StorageAccountName, $Name, [switch]$EnableImmutableStorageWithVersioning, $PublicAccess)
    $global:changes.Add("create $Name$(if ($EnableImmutableStorageWithVersioning) { ' immutable' })")
    $container = [pscustomobject]@{ Name = $Name; HasImmutabilityPolicy = $false }
    $global:created += $Name
    $global:state.containers = @($global:state.containers) + $container
    $container
}
function global:Get-AzRmStorageContainerImmutabilityPolicy { param($Container) [pscustomobject]@{ ImmutabilityPeriodSinceCreationInDays = $Container.Days; State = "Unlocked" } }
function global:Set-AzRmStorageContainerImmutabilityPolicy { param($Container, $ImmutabilityPeriod) $global:changes.Add("policy $($Container.Name) $ImmutabilityPeriod"); [pscustomobject]@{ ImmutabilityPeriodSinceCreationInDays = $ImmutabilityPeriod; State = "Unlocked" } }
function global:Get-AzStorageBlobServiceProperty { [pscustomobject]@{ IsVersioningEnabled = $false; DeleteRetentionPolicy = [pscustomobject]@{ Enabled = $true; Days = 7 }; ContainerDeleteRetentionPolicy = [pscustomobject]@{ Enabled = $true; Days = 7 } } }
function global:Update-AzStorageBlobServiceProperty { $global:changes.Add("versioning") }
function global:Get-AzStorageAccountNetworkRuleSet { [pscustomobject]@{ DefaultAction = "Allow"; IpRules = @(); Bypass = "AzureServices" } }
function global:Get-AzRoleAssignment { [pscustomobject]@{ Scope = "/account"; RoleDefinitionName = "existing" } }
function global:New-AzRoleAssignment { }
function global:Add-AzStorageAccountManagementPolicyAction { param($BlobVersionAction, $DaysAfterCreationGreaterThan) $DaysAfterCreationGreaterThan }
function global:New-AzStorageAccountManagementPolicyFilter { param($PrefixMatch, $BlobType) }
function global:New-AzStorageAccountManagementPolicyRule { param($Name, $Action, $Filter) [pscustomobject]@{ Name = $Name; Days = $Action } }
function global:Set-AzStorageAccountManagementPolicy { param($ResourceGroupName, $StorageAccountName, [ValidateNotNull()][object[]]$Rule) $global:changes.Add("lifecycle $($Rule.Days)") }
$arguments = @{ AdminGroupId = "00000000-0000-0000-0000-000000000001"; Location = "westeurope"; StorageAccountName = "contosobackup" }
(Get-Content -Raw $ArgumentsPath | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $arguments[$_.Name] = $_.Value }
$failure = $null
try { & $ScriptPath @arguments *> $null } catch { $failure = $_.Exception.Message }
[pscustomobject]@{ changes = @($global:changes); error = $failure } | ConvertTo-Json -Compress
