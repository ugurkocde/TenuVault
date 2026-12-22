# Runs the whole storage setup script against stand-ins for the Az commands and prints every change it makes.
param([string]$ScriptPath, [string]$StatePath, [string]$ArgumentsPath)
$ErrorActionPreference = "Stop"
$global:state = Get-Content -Raw $StatePath | ConvertFrom-Json
$global:changes = [System.Collections.Generic.List[string]]::new()
function global:Get-Module { [pscustomobject]@{ Name = "Az"; Version = [version]"9.7.2" } }
function global:Get-AzContext { [pscustomobject]@{ Subscription = [pscustomobject]@{ Name = "Contoso"; Id = "sub" } } }
function global:Get-AzResourceGroup { [pscustomobject]@{ Location = "westeurope"; ResourceId = "/subscriptions/sub/resourceGroups/group" } }
function global:Get-AzStorageAccountNameAvailability { [pscustomobject]@{ NameAvailable = $true } }
function global:Get-AzStorageAccount { param($ResourceGroupName, $Name, $ErrorAction) $global:state.account }
function global:New-AzStorageAccount {
    $global:changes.Add("create account")
    $global:state.account = [pscustomobject]@{ Id = "/account"; Kind = "StorageV2"; Location = "westeurope"; Sku = [pscustomobject]@{ Name = "Standard_LRS" }; AccessTier = "Hot"; MinimumTlsVersion = "TLS1_2"; AllowBlobPublicAccess = $false; AllowSharedKeyAccess = $false; EnableHttpsTrafficOnly = $true; EnableHierarchicalNamespace = $false }
    $global:state.account
}
function global:Set-AzStorageAccount { $global:changes.Add("secure account") }
function global:Get-AzStorageAccountManagementPolicy { }
function global:Get-AzRmStorageContainer {
    [CmdletBinding()] param($ResourceGroupName, $StorageAccountName, $Name)
    if ($global:state.containersFail) { Write-Error "AuthorizationFailed" ; return }
    $global:state.containers | Where-Object { $_ -and (-not $Name -or $_.Name -eq $Name) }
}
function global:New-AzRmStorageContainer {
    param($ResourceGroupName, $StorageAccountName, $Name, [switch]$EnableImmutableStorageWithVersioning, $PublicAccess)
    $global:changes.Add("create $Name$(if ($EnableImmutableStorageWithVersioning) { ' immutable' })")
    [pscustomobject]@{ Name = $Name; HasImmutabilityPolicy = $false }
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
