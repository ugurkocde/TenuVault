<#
.SYNOPSIS
    Creates the Azure storage account the TenuVault desktop app stores backups in.

.DESCRIPTION
    Run this script as an Azure administrator, for example when an Intune administrator
    asks for a storage account for TenuVault backups. The script:

      * creates or reuses a resource group and a StorageV2 storage account
      * requires TLS 1.2 and HTTPS, blocks public blob access and shared key authorization
        (TenuVault authenticates with Microsoft Entra tokens only)
      * turns on seven days of soft delete for blobs and containers
      * grants the "Reader" and "Storage Blob Data Contributor" roles on the storage
        account to one security group, so every admin in that group can pick the account
        in TenuVault and store backups in it
      * optionally restricts the storage firewall to named public IP addresses
      * optionally lets the read-only Backup Reader (New-TenuVaultBackupReader.ps1) write
        scheduled backups, without permission to delete or create containers
      * optionally sets a version-level immutability policy for new backup blobs

    Running the script again with the same parameters changes nothing that already
    matches. The script needs Az.Accounts, Az.Resources and Az.Storage and an account
    that can create storage accounts and assign roles in the subscription (for example
    Owner, or Contributor plus User Access Administrator on the resource group).
    Creating a new resource group additionally needs permission to create resource
    groups in the subscription (Microsoft.Resources/subscriptions/resourceGroups/write,
    which Contributor at subscription scope includes).

    Note on PIM: role assignments must be permanently active. An eligible assignment
    that nobody activated makes scheduled backups fail at night.

.PARAMETER AdminGroupId
    Object id of the security group whose members administer Intune with TenuVault.
    The roles are assigned to this group, not to individual accounts.

.PARAMETER SubscriptionId
    Subscription to create the resources in. Defaults to the current Az context.

.PARAMETER ResourceGroupName
    Resource group, created when missing. Default: "rg-tenuvault-backups".

.PARAMETER Location
    Azure region, required when the resource group is created. An existing resource
    group keeps its region. Choose the region your backup data must stay in.

.PARAMETER StorageAccountName
    Globally unique storage account name (3 to 24 lower case letters and digits). When
    omitted, a stable name is derived from the subscription and resource group.

.PARAMETER Sku
    Redundancy. Standard_LRS is the default; use Standard_GRS when these backups are
    the only copy and must survive the loss of a region.

.PARAMETER AllowIpAddresses
    Optional public IP addresses or CIDR ranges for the computers
    that run TenuVault. When set, the addresses are added to the firewall rules and
    the firewall is set to deny by default with trusted Azure services allowed.
    Addresses and virtual network rules that are already on the account are kept, so
    remove rules you no longer want in the portal. When omitted, the network rules
    are left unchanged: a new account then accepts all networks, with Entra sign-in
    plus the roles above as the only gate.

.PARAMETER BackupReaderAppId
    Application (client) ID of the TenuVault Backup Reader. When set, the script also:
      * creates the backup containers "intune-backups" and "intune-backups-large" (the reader cannot create them)
      * creates the custom role "TenuVault Backup Writer" (read and write blobs, no delete)
        and assigns it to the Backup Reader on that container only
      * turns on blob versioning, so a blob the reader overwrites keeps its previous version,
        and adds a lifecycle rule that removes previous versions after -VersionRetentionDays
    The reader never deletes backups. Retention runs on the next backup made with an admin's
    sign-in. This needs Owner, or Contributor plus User Access Administrator, on the resource
    group: User Access Administrator covers the custom role and its assignment, Contributor
    covers the container, versioning and lifecycle rule.

.PARAMETER VersionRetentionDays
    Days previous blob versions are kept before the lifecycle rule removes them. Only with
    -BackupReaderAppId. Default: 30. With -Immutable, this is raised to at least the
    immutable policy period, but Azure does not apply the rule to immutable containers.

.PARAMETER Immutable
    Enables blob versioning and creates a default time-based policy on intune-backups and
    intune-backups-large.
    Adds a lifecycle rule for previous blob versions based on the immutable policy period.
    Microsoft documents that lifecycle rules do not delete blobs in an immutable container,
    so expect to delete previous versions yourself once their protection has ended.
    Use new containers or ones that already support version-level immutability. The
    script creates the policy unlocked for testing. Lock it in Azure after verification.

.PARAMETER ImmutableDays
    Days to protect each new backup blob version. Default: 30. Choose at least the
    retention period you plan to set in TenuVault. Only with -Immutable.

.EXAMPLE
    ./New-TenuVaultStorage.ps1 -AdminGroupId 5f0c... -Location westeurope

.EXAMPLE
    ./New-TenuVaultStorage.ps1 -AdminGroupId 5f0c... -Location westeurope -Immutable -ImmutableDays 90

.EXAMPLE
    ./New-TenuVaultStorage.ps1 -AdminGroupId 5f0c... -BackupReaderAppId 4f1e...

.EXAMPLE
    ./New-TenuVaultStorage.ps1 -AdminGroupId 5f0c... -Location westeurope -Sku Standard_GRS -AllowIpAddresses 203.0.113.10
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$AdminGroupId,
    [string]$SubscriptionId,
    [string]$ResourceGroupName = "rg-tenuvault-backups",
    [string]$Location,
    [string]$StorageAccountName,
    [ValidateSet("Standard_LRS", "Standard_GRS", "Standard_RAGRS", "Standard_ZRS", "Standard_GZRS")]
    [string]$Sku = "Standard_LRS",
    [string[]]$AllowIpAddresses,
    [string]$BackupReaderAppId,
    [ValidateRange(1, 3650)][int]$VersionRetentionDays = 30,
    [switch]$Immutable,
    [ValidateRange(1, 146000)][int]$ImmutableDays = 30
)

# Keep this check aligned with backupArchiveRisk in src/shared/backup-storage-tier.ts.
# Both setup scripts are distributed as standalone downloads.
function Test-TenuVaultBackupArchiveRisk {
    param([string]$DefaultTier, [object[]]$Rules)
    if ($DefaultTier -eq "Archive") { return $true }
    $backupPrefixes = @("intune-backups/", "intune-backups-large/")
    foreach ($rule in $Rules) {
        if (-not $rule -or $rule.Enabled -eq $false) { continue }
        $actions = $rule.Definition.Actions
        if ($null -eq $actions.BaseBlob.TierToArchive -and $null -eq $actions.Version.TierToArchive -and $null -eq $actions.Snapshot.TierToArchive) { continue }
        $filters = $rule.Definition.Filters
        if ($filters.BlobTypes.Count -and $filters.BlobTypes -cnotcontains "blockBlob") { continue }
        if (-not $filters.PrefixMatch.Count) { return $true }
        foreach ($prefix in $filters.PrefixMatch) {
            if ($prefix -isnot [string]) { continue }
            foreach ($backup in $backupPrefixes) {
                if ($backup.StartsWith($prefix, [StringComparison]::Ordinal) -or $prefix.StartsWith($backup, [StringComparison]::Ordinal)) { return $true }
            }
        }
    }
    return $false
}

$ErrorActionPreference = "Stop"

# Validate every input before the first Azure write, so a typo cannot leave a
# half configured account behind (for example a deny-all firewall with no rules).
if ($AdminGroupId -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
    throw "'$AdminGroupId' is not a group object id. Pass the object (principal) id of the Intune admin security group."
}
if ($BackupReaderAppId -and $BackupReaderAppId -notmatch '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') {
    throw "'$BackupReaderAppId' is not an application (client) id. Pass the id New-TenuVaultBackupReader.ps1 printed."
}
if ($PSBoundParameters.ContainsKey("ImmutableDays") -and -not $Immutable) {
    throw "Pass -Immutable with -ImmutableDays to configure immutable storage."
}
# Storage firewall rules accept public IPv4 addresses only: no IPv6, no private
# (RFC 1918) ranges, and no /31 or /32 CIDR (use the individual address instead).
foreach ($entry in $AllowIpAddresses) {
    $parts = $entry.Split("/")
    $parsed = $null
    if ($parts.Count -gt 2 -or -not [Net.IPAddress]::TryParse($parts[0], [ref]$parsed) -or
        $parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
        throw "'$entry' is not an IPv4 address or CIDR range. Fix -AllowIpAddresses and run the script again."
    }
    $bytes = $parsed.GetAddressBytes()
    if ($bytes[0] -eq 10 -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
        ($bytes[0] -eq 192 -and $bytes[1] -eq 168)) {
        throw "'$entry' is a private address. Storage firewall rules only accept public internet addresses; use the public address of the network instead."
    }
    if ($parts.Count -eq 2) {
        $prefix = 0
        if (-not [int]::TryParse($parts[1], [ref]$prefix) -or $prefix -lt 0 -or $prefix -gt 30) {
            throw "'$entry' has an unsupported CIDR prefix. Use 0 to 30, or pass the individual address without a prefix."
        }
    }
}

foreach ($module in "Az.Accounts", "Az.Resources", "Az.Storage") {
    if (-not (Get-Module -ListAvailable -Name $module)) {
        Write-Host "Installing $module for the current user..."
        Install-Module $module -Scope CurrentUser -Force -AllowClobber
    }
}
if ($Immutable -and -not (Get-Command New-AzRmStorageContainer).Parameters.ContainsKey("EnableImmutableStorageWithVersioning")) {
    throw "Immutable storage requires Az.Storage 4.1.0 or later. Run Update-Module Az.Storage, open a new PowerShell window and run the script again."
}

if (-not (Get-AzContext)) { Connect-AzAccount | Out-Null }
if ($SubscriptionId) { Set-AzContext -Subscription $SubscriptionId | Out-Null }
$context = Get-AzContext
Write-Host "Subscription: $($context.Subscription.Name) ($($context.Subscription.Id))"

$resourceGroup = Get-AzResourceGroup -Name $ResourceGroupName -ErrorAction SilentlyContinue
if (-not $resourceGroup) {
    if (-not $Location) { throw "Resource group '$ResourceGroupName' does not exist. Pass -Location to create it, for example -Location westeurope." }
    Write-Host "Creating resource group '$ResourceGroupName' in $Location..."
    if ($PSCmdlet.ShouldProcess($ResourceGroupName, "Create resource group")) {
        $resourceGroup = New-AzResourceGroup -Name $ResourceGroupName -Location $Location
    }
}
if (-not $resourceGroup) {
    Write-Host "What if: nothing was created. Run again without -WhatIf to create the resource group, storage account and role assignments."
    return
}
if (-not $Location) { $Location = $resourceGroup.Location }

if (-not $StorageAccountName) {
    $seed = "$($context.Subscription.Id)/$ResourceGroupName"
    # ComputeHash and BitConverter exist in .NET Framework 4.8 too, so the generated
    # name is identical in Windows PowerShell 5.1 and PowerShell 7.
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hashBytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($seed)) } finally { $sha.Dispose() }
    $hash = [BitConverter]::ToString($hashBytes).Replace("-", "").ToLower()
    $StorageAccountName = "tvbkp" + $hash.Substring(0, 12)
}
if ($StorageAccountName -notmatch '^[a-z0-9]{3,24}$') {
    throw "Storage account name '$StorageAccountName' is invalid: use 3 to 24 lower case letters and digits."
}

$secureSettings = @{
    MinimumTlsVersion     = "TLS1_2"
    AllowBlobPublicAccess = $false
    AllowSharedKeyAccess  = $false
    EnableHttpsTrafficOnly = $true
}

# The default policy of the account, if it protects new backups long enough. A container policy takes precedence over
# it and starts unlocked, so the script stops instead of replacing a shorter one that is locked.
function Get-TenuVaultInheritedPolicy {
    param($Account)
    $default = $Account.ImmutableStorageWithVersioning.ImmutabilityPolicy
    if (-not $Account.ImmutableStorageWithVersioning.Enabled -or -not $default -or $default.State -eq "Disabled") { return }
    if ($default.ImmutabilityPeriodSinceCreationInDays -ge $ImmutableDays) { return $default }
    if ($default.State -eq "Locked") {
        throw "The storage account has a locked default policy of $($default.ImmutabilityPeriodSinceCreationInDays) days. Extend it to $ImmutableDays days in Azure, or pass -ImmutableDays $($default.ImmutabilityPeriodSinceCreationInDays) to use it as it is."
    }
}

$backupContainers = @("intune-backups", "intune-backups-large")
$existingContainers = @{}
$account = Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName -ErrorAction SilentlyContinue
if (-not $account) {
    $availability = Get-AzStorageAccountNameAvailability -Name $StorageAccountName
    if (-not $availability.NameAvailable) {
        throw "Storage account name '$StorageAccountName' is not available ($($availability.Reason): $($availability.Message)). Pass another -StorageAccountName."
    }
    Write-Host "Creating storage account '$StorageAccountName' ($Sku, $Location)..."
    if ($PSCmdlet.ShouldProcess($StorageAccountName, "Create storage account")) {
        $account = New-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName `
            -Location $Location -SkuName $Sku -Kind StorageV2 -AccessTier Hot @secureSettings
    }
} else {
    Write-Host "Storage account '$StorageAccountName' already exists; checking its settings..."
    if ($account.Kind -ne "StorageV2") {
        throw "Storage account '$StorageAccountName' is of kind '$($account.Kind)', but TenuVault expects StorageV2. Pass another -StorageAccountName, or upgrade the account and run this script again."
    }
    if ($account.Sku.Name -ne $Sku) {
        Write-Warning "Existing redundancy is $($account.Sku.Name); the requested $Sku is not applied to an existing account and was left unchanged."
    }
    if ($Immutable) {
        if ($account.Kind -ne "StorageV2" -or $account.EnableHierarchicalNamespace -or $account.EnableNfsV3 -or $account.EnableSftp) {
            throw "Immutable backups need a StorageV2 account without hierarchical namespace, NFS or SFTP."
        }
        # Checked before the first change, so an account or container that does not fit is left as it is.
        # The list tells a missing container from one that could not be read.
        $containerNames = @(Get-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName | ForEach-Object { $_.Name })
        foreach ($container in $backupContainers) {
            if ($containerNames -notcontains $container) { continue }
            $backupContainer = Get-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $container
            $versioning = $backupContainer.ImmutableStorageWithVersioning
            if ($versioning -and $versioning.MigrationState -eq "InProgress") {
                throw "A version-level immutability migration for '$container' is in progress. Wait for Azure to complete it, then run this script again."
            }
            if (-not $versioning -or -not $versioning.Enabled) {
                throw "The existing '$container' container needs a version-level immutability migration. Follow Microsoft's migration steps in Azure or choose a new storage account. The script does not migrate containers."
            }
            if ($backupContainer.HasImmutabilityPolicy) {
                $existingPolicy = Get-AzRmStorageContainerImmutabilityPolicy -Container $backupContainer
                if ($existingPolicy.ImmutabilityPeriodSinceCreationInDays -lt $ImmutableDays) {
                    throw "The existing Azure policy for '$container' is shorter than $ImmutableDays days. Review and extend it in Azure before rerunning this script."
                }
            }
            $existingContainers[$container] = $backupContainer
        }
        if (@($backupContainers | Where-Object { -not $existingContainers[$_].HasImmutabilityPolicy }).Count) { Get-TenuVaultInheritedPolicy $account | Out-Null }
    }
    $needsSecureSettings = $account.MinimumTlsVersion -ne "TLS1_2" -or $account.AllowBlobPublicAccess -ne $false -or `
        $account.AllowSharedKeyAccess -ne $false -or $account.EnableHttpsTrafficOnly -ne $true
    if ($needsSecureSettings -and $PSCmdlet.ShouldProcess($StorageAccountName, "Apply required storage settings")) {
        Set-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName @secureSettings | Out-Null
        $account = Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName
    }
}

if (-not $account) {
    Write-Host "What if: nothing was changed. Run again without -WhatIf to create the storage account, soft delete settings and role assignments."
    return
}

# Azure replaces all lifecycle rules at once, so rules that could not be read must not count as none.
function Get-TenuVaultLifecyclePolicy {
    try {
        return Get-AzStorageAccountManagementPolicy -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -ErrorAction Stop
    } catch {
        # Without these options the script never writes lifecycle rules, and only the Archive warning needs them.
        if (($Immutable -or $BackupReaderAppId) -and "$($_.Exception.Response.StatusCode)" -ne "NotFound") { throw "The lifecycle rules of '$StorageAccountName' could not be read: $($_.Exception.Message) Run this script again." }
    }
}
# Every write sends all rules back through the installed Az.Storage. An older one drops actions it does not know.
function Set-TenuVaultLifecycleRules {
    param($Rules, $Existing)
    $actionType = "Microsoft.Azure.Commands.Management.Storage.Models.PSManagementPolicyBaseBlob" -as [type]
    if ($actionType -and -not $actionType.GetProperty("TierToCold") -and @($Existing | Where-Object { $_ }).Count) {
        throw "The storage account has lifecycle rules, and the installed Az.Storage module could drop parts of them. Run Update-Module Az.Storage, open a new PowerShell window and run this script again."
    }
    Set-AzStorageAccountManagementPolicy -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Rule $Rules | Out-Null
}
$policy = Get-TenuVaultLifecyclePolicy
if (Test-TenuVaultBackupArchiveRisk -DefaultTier $account.AccessTier -Rules $policy.Rules) {
    Write-Warning "Archived backups cannot be read until rehydrated, which can take hours. Restore, drift and change reports that need those backups will fail. Use Hot, Cool or Cold and keep backup blobs out of Archive."
}

$blobService = Get-AzStorageBlobServiceProperty -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName
# A longer window an administrator chose is kept.
$blobSoftDeleteMatches = $blobService.DeleteRetentionPolicy.Enabled -and $blobService.DeleteRetentionPolicy.Days -ge 7
$containerSoftDeleteMatches = $blobService.ContainerDeleteRetentionPolicy.Enabled -and $blobService.ContainerDeleteRetentionPolicy.Days -ge 7
if (-not $blobSoftDeleteMatches -and $PSCmdlet.ShouldProcess($StorageAccountName, "Enable blob soft delete for 7 days")) {
    Enable-AzStorageBlobDeleteRetentionPolicy -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -RetentionDays 7 | Out-Null
}
if (-not $containerSoftDeleteMatches -and $PSCmdlet.ShouldProcess($StorageAccountName, "Enable container soft delete for 7 days")) {
    Enable-AzStorageContainerDeleteRetentionPolicy -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -RetentionDays 7 | Out-Null
}

$inheritedPolicy = $null
$immutablePolicies = [ordered]@{}
if ($Immutable) {
    if (-not $blobService.IsVersioningEnabled -and $PSCmdlet.ShouldProcess($StorageAccountName, "Enable blob versioning")) {
        Write-Host "Turning on blob versioning..."
        Update-AzStorageBlobServiceProperty -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -IsVersioningEnabled $true | Out-Null
    }
    foreach ($container in $backupContainers) {
        $backupContainer = $existingContainers[$container]
        if (-not $backupContainer -and $PSCmdlet.ShouldProcess($StorageAccountName, "Create '$container' with version-level immutability support")) {
            $backupContainer = New-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName `
                -Name $container -EnableImmutableStorageWithVersioning
        }
        if (-not $backupContainer) { continue }
        # Azure overwrites an unlocked policy without asking, so look at both levels again, the container last.
        $accountNow = Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName
        $backupContainer = Get-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $container
        if ($backupContainer.HasImmutabilityPolicy) {
            $immutablePolicies[$container] = Get-AzRmStorageContainerImmutabilityPolicy -Container $backupContainer
            if ($immutablePolicies[$container].ImmutabilityPeriodSinceCreationInDays -lt $ImmutableDays) {
                throw "The existing Azure policy for '$container' is shorter than $ImmutableDays days. Review and extend it in Azure before rerunning this script."
            }
            continue
        }
        $accountPolicy = Get-TenuVaultInheritedPolicy $accountNow
        if ($accountPolicy) {
            $inheritedPolicy = $accountPolicy
            Write-Host "'$container' inherits the $($inheritedPolicy.ImmutabilityPeriodSinceCreationInDays)-day policy of the storage account."
        } elseif ($PSCmdlet.ShouldProcess($StorageAccountName, "Set an unlocked $ImmutableDays-day policy on '$container'")) {
            $immutablePolicies[$container] = Set-AzRmStorageContainerImmutabilityPolicy -Container $backupContainer -ImmutabilityPeriod $ImmutableDays
        }
    }
}

$networkRules = Get-AzStorageAccountNetworkRuleSet -ResourceGroupName $ResourceGroupName -Name $StorageAccountName
if ($AllowIpAddresses) {
    Write-Host "Allowing the named addresses and setting the storage firewall to deny by default (existing allowed addresses are kept)..."
    if ($PSCmdlet.ShouldProcess($StorageAccountName, "Set storage firewall to deny by default with the named addresses allowed")) {
        # Add the addresses first and switch the default action last, so a rule Azure
        # rejects can never leave the account deny-all with nobody allowed in.
        $allowedNow = @($networkRules.IpRules | ForEach-Object { $_.IPAddressOrRange })
        foreach ($ip in $AllowIpAddresses) {
            if ($allowedNow -notcontains $ip) {
                Add-AzStorageAccountNetworkRule -ResourceGroupName $ResourceGroupName -Name $StorageAccountName -IPAddressOrRange $ip | Out-Null
            }
        }
        if ($networkRules.DefaultAction -ne "Deny" -or "$($networkRules.Bypass)" -notmatch "AzureServices") {
            Update-AzStorageAccountNetworkRuleSet -ResourceGroupName $ResourceGroupName -Name $StorageAccountName `
                -DefaultAction Deny -Bypass AzureServices | Out-Null
        }
    }
}

$scope = $account.Id
foreach ($role in "Reader", "Storage Blob Data Contributor") {
    # Only an assignment at the storage account scope counts; inherited assignments are
    # reported as their own scope by Get-AzRoleAssignment when -Scope is given.
    $existing = Get-AzRoleAssignment -ObjectId $AdminGroupId -RoleDefinitionName $role -Scope $scope |
        Where-Object { $_.Scope -eq $scope }
    if ($existing) {
        Write-Host "Group already has '$role' on the storage account."
    } elseif ($PSCmdlet.ShouldProcess($scope, "Assign '$role' to group $AdminGroupId")) {
        Write-Host "Assigning '$role' to the admin group..."
        New-AzRoleAssignment -ObjectId $AdminGroupId -RoleDefinitionName $role -Scope $scope | Out-Null
    }
}

# Match the ARM guid() function so scripts and templates reuse the same Azure role.
function Get-TenuVaultAuditGuid {
    param([string]$Name)
    $namespace = [byte[]]@(0x11, 0xfb, 0x06, 0xfb, 0x71, 0x2d, 0x4d, 0xdd, 0x98, 0xc7, 0xe7, 0x1b, 0xbd, 0x58, 0x88, 0x30)
    $inputBytes = [byte[]]($namespace + [Text.Encoding]::UTF8.GetBytes($Name))
    $hash = [Security.Cryptography.SHA1]::Create()
    try { $digest = $hash.ComputeHash($inputBytes)[0..15] }
    finally { $hash.Dispose() }
    $digest[6] = ($digest[6] -band 15) -bor 80
    $digest[8] = ($digest[8] -band 63) -bor 128
    return [guid]::ParseExact(($digest.ForEach({ $_.ToString("x2") }) -join ""), "N").ToString()
}

# Both standalone setup scripts provision the same create-only audit role.
function Get-TenuVaultAuditRole {
    param([string]$GroupScope)
    $definitionId = Get-TenuVaultAuditGuid "$($GroupScope.ToLowerInvariant())-TenuVault Audit Writer"
    $name = "TenuVault Audit Writer $definitionId"
    $actions = @(
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"
    )
    $role = Get-AzRoleDefinition -Name $name -ErrorAction SilentlyContinue
    if ($role) {
        $management = @()
        $data = @()
        if ($role.PSObject.Properties.Name -contains "Permissions" -and $role.Permissions) {
            foreach ($permission in $role.Permissions) {
                $management += @($permission.Actions)
                $data += @($permission.DataActions)
            }
        } else {
            $management = @($role.Actions)
            $data = @($role.DataActions)
        }
        if (@($management | Where-Object { $_ }).Count -or @(Compare-Object $actions $data).Count -or $role.AssignableScopes -notcontains $GroupScope) {
            throw "The existing audit writer role differs from the create-only role for this resource group. Review its definition before retrying."
        }
        return $role
    }
    if (-not $PSCmdlet.ShouldProcess($GroupScope, "Create audit writer role")) { return }
    $payload = @{ properties = @{
        roleName = $name
        description = "TenuVault audit writer: reads and creates blobs. Assigned only on the audit container."
        type = "CustomRole"
        permissions = @(@{ actions = @(); notActions = @(); dataActions = $actions; notDataActions = @() })
        assignableScopes = @($GroupScope)
    } } | ConvertTo-Json -Depth 8 -Compress
    $response = Invoke-AzRestMethod -Method Put -Path "$GroupScope/providers/Microsoft.Authorization/roleDefinitions/$definitionId`?api-version=2022-04-01" -Payload $payload
    if ([int]$response.StatusCode -notin @(200, 201)) { throw "The audit writer role could not be created (Azure status $($response.StatusCode))." }
    return [pscustomobject]@{ Id = $definitionId; Name = $name }
}

$readerText = $null
if ($BackupReaderAppId) {
    $reader = Get-AzADServicePrincipal -ApplicationId $BackupReaderAppId
    if (-not $reader) { throw "No service principal for application $BackupReaderAppId exists in this tenant. Run New-TenuVaultBackupReader.ps1 first." }
    foreach ($container in @("intune-backups", "intune-backups-large")) {
        if (-not (Get-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $container -ErrorAction SilentlyContinue)) {
            Write-Host "Creating the backup container '$container'..."
            if ($PSCmdlet.ShouldProcess($StorageAccountName, "Create container $container")) {
                New-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $container | Out-Null
            }
        }
    }
    # Write without delete: a stolen Backup Reader certificate cannot remove backups, and versioning
    # keeps what it overwrites. Custom roles are assignable at resource group scope at the narrowest.
    $roleName = "TenuVault Backup Writer"
    $groupScope = $resourceGroup.ResourceId
    $dataActions = @(
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"
    )
    $role = Get-AzRoleDefinition -Name $roleName -ErrorAction SilentlyContinue
    if (-not $role) {
        Write-Host "Creating the custom role '$roleName' (read and write blobs, no delete)..."
        if ($PSCmdlet.ShouldProcess($groupScope, "Create custom role $roleName")) {
            $definition = [Microsoft.Azure.Commands.Resources.Models.Authorization.PSRoleDefinition]::new()
            $definition.Name = $roleName
            $definition.Description = "TenuVault Backup Reader: writes scheduled backups. Cannot delete blobs, blob versions or containers."
            $definition.IsCustom = $true
            # Az.Resources 10 replaced the flattened Actions/DataActions properties with Permissions.
            if ($definition.PSObject.Properties.Name -contains 'Permissions') {
                $permission = [Microsoft.Azure.Commands.Resources.Models.Authorization.PSPermission]::new()
                $permission.Actions = [System.Collections.Generic.List[string]]::new()
                $permission.NotActions = [System.Collections.Generic.List[string]]::new()
                $permission.DataActions = [System.Collections.Generic.List[string]]::new()
                foreach ($action in $dataActions) { $permission.DataActions.Add($action) }
                $permission.NotDataActions = [System.Collections.Generic.List[string]]::new()
                $definition.Permissions = [System.Collections.Generic.List[Microsoft.Azure.Commands.Resources.Models.Authorization.PSPermission]]::new()
                $definition.Permissions.Add($permission)
            } else {
                $definition.Actions = @()
                $definition.DataActions = $dataActions
            }
            $definition.AssignableScopes = [System.Collections.Generic.List[string]]::new()
            $definition.AssignableScopes.Add($groupScope)
            $role = New-AzRoleDefinition -Role $definition
        }
    } else {
        $existingActions = @()
        $existingDataActions = @()
        if ($role.PSObject.Properties.Name -contains 'Permissions' -and $role.Permissions) {
            foreach ($permission in $role.Permissions) {
                $existingActions += @($permission.Actions)
                $existingDataActions += @($permission.DataActions)
            }
        } else {
            $existingActions = @($role.Actions)
            $existingDataActions = @($role.DataActions)
        }
        $extra = @($existingDataActions | Where-Object { $dataActions -notcontains $_ }) + @($existingActions)
        if ($extra) { throw "The existing role '$roleName' allows more than writing backups ($($extra -join ', ')). Remove those permissions or delete the role, then run the script again." }
        if ($role.AssignableScopes -notcontains $groupScope -and $PSCmdlet.ShouldProcess($roleName, "Allow assignments in $ResourceGroupName")) {
            $role.AssignableScopes.Add($groupScope)
            $role = Set-AzRoleDefinition -Role $role
        }
    }

    foreach ($container in @("intune-backups", "intune-backups-large")) {
        $containerScope = "$($account.Id)/blobServices/default/containers/$container"
        if ($role) {
            $existing = Get-AzRoleAssignment -ObjectId $reader.Id -RoleDefinitionName $roleName -Scope $containerScope -ErrorAction SilentlyContinue | Where-Object { $_.Scope -eq $containerScope }
            if (-not $existing -and $PSCmdlet.ShouldProcess($containerScope, "Assign '$roleName' to the Backup Reader")) {
                Write-Host "Assigning '$roleName' to the Backup Reader on the container..."
                New-AzRoleAssignment -ObjectId $reader.Id -RoleDefinitionId $role.Id -Scope $containerScope | Out-Null
            }
        }
    }
    # Broader roles would let a stolen certificate delete backups; they are reported, not removed.
    $broader = Get-AzRoleAssignment -ObjectId $reader.Id -Scope $account.Id -ErrorAction SilentlyContinue | Where-Object { $_.RoleDefinitionName -ne $roleName }
    foreach ($assignment in $broader) {
        Write-Warning "The Backup Reader also has '$($assignment.RoleDefinitionName)' at $($assignment.Scope). Remove it so the reader cannot delete backups."
    }

    if (-not $Immutable) {
        $blobService = Get-AzStorageBlobServiceProperty -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName
        if (-not $blobService.IsVersioningEnabled -and $PSCmdlet.ShouldProcess($StorageAccountName, "Enable blob versioning")) {
            Write-Host "Turning on blob versioning..."
            Update-AzStorageBlobServiceProperty -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -IsVersioningEnabled $true | Out-Null
        }
    }
    $readerText = "can write to both backup containers but not delete"
}

if ($Immutable -or $BackupReaderAppId) {
    $previousVersionDays = $VersionRetentionDays
    if ($Immutable) {
        $policyDays = $ImmutableDays
        foreach ($immutablePolicy in @($immutablePolicies.Values) + @($inheritedPolicy | Where-Object { $_ })) {
            $policyDays = [Math]::Max($policyDays, $immutablePolicy.ImmutabilityPeriodSinceCreationInDays)
        }
        $previousVersionDays = $policyDays
        if ($BackupReaderAppId) {
            $previousVersionDays = [Math]::Max($VersionRetentionDays, $policyDays)
            if ($previousVersionDays -gt $VersionRetentionDays) {
                Write-Host "Previous-version retention raised from $VersionRetentionDays to $previousVersionDays days to match the immutable policy."
            }
        }
    }
    # Only previous versions age out; current backups are never deleted by the lifecycle rule.
    $ruleName = "tenuvault-previous-versions"
    # Read again right before writing, so a rule added while this script ran is kept.
    $policy = Get-TenuVaultLifecyclePolicy
    $rules = @($policy.Rules | Where-Object { $_ })
    $current = $rules | Where-Object { $_.Name -ceq $ruleName } # Azure distinguishes case in rule names and prefixes.
    if (-not $current) {
        $versionRuleText = "lifecycle rule for previous backup versions older than $previousVersionDays days"
        if ($PSCmdlet.ShouldProcess($StorageAccountName, "Make previous blob versions eligible for cleanup after $previousVersionDays days")) {
            $action = Add-AzStorageAccountManagementPolicyAction -BlobVersionAction Delete -DaysAfterCreationGreaterThan $previousVersionDays
            $filter = New-AzStorageAccountManagementPolicyFilter -PrefixMatch @("intune-backups/", "intune-backups-large/") -BlobType blockBlob
            $rules += New-AzStorageAccountManagementPolicyRule -Name $ruleName -Action $action -Filter $filter
            Set-TenuVaultLifecycleRules $rules $policy.Rules
        }
    } else {
        # Only a rule exactly as this script writes it is adjusted. Azure applies every action to every prefix, so a
        # change to a customized rule could delete current backups or reach other containers.
        $actions = $current.Definition.Actions
        $filters = $current.Definition.Filters
        $delete = $actions.Version.Delete
        $otherActions = @($actions.BaseBlob, $actions.Snapshot, $actions.Version.TierToCool, $actions.Version.TierToCold, $actions.Version.TierToArchive, $actions.Version.TierToHot | Where-Object { $_ }).Count
        $prefixes = @($filters.PrefixMatch | Where-Object { $_ })
        $coversFirst = $prefixes -ccontains "intune-backups/"
        $coversLarge = $prefixes -ccontains "intune-backups-large/"
        # Earlier versions of this script covered only the first container.
        $ownFilters = $coversFirst -and $prefixes.Count -eq $(if ($coversLarge) { 2 } else { 1 }) -and
            ($filters.BlobTypes -join ",") -eq "blockBlob" -and -not @($filters.BlobIndexMatch | Where-Object { $_ }).Count
        if (-not $current.Enabled) {
            $versionRuleText = "the lifecycle rule for previous backup versions is disabled, so they stay until someone deletes them"
            Write-Warning "The lifecycle rule '$ruleName' is disabled and was left that way. Previous versions stay until someone deletes them."
        } elseif (-not $delete -or $otherActions -or -not $ownFilters) {
            $versionRuleText = "the lifecycle rule for previous backup versions was customized and left as it is"
            Write-Warning "The lifecycle rule '$ruleName' was customized and was left as it is. Check in Azure that it covers previous versions in intune-backups and intune-backups-large."
        } else {
            # Someone can have chosen a longer period before. Only an explicit -VersionRetentionDays without -Immutable shortens it.
            if ($Immutable -or -not $PSBoundParameters.ContainsKey("VersionRetentionDays")) { $previousVersionDays = [Math]::Max($previousVersionDays, [int]$delete.DaysAfterCreationGreaterThan) }
            $versionRuleText = "lifecycle rule for previous backup versions older than $previousVersionDays days"
            $needsLarge = -not $coversLarge
            if (($delete.DaysAfterCreationGreaterThan -ne $previousVersionDays -or $needsLarge) -and
                $PSCmdlet.ShouldProcess($StorageAccountName, "Make previous blob versions eligible for cleanup after $previousVersionDays days")) {
                $delete.DaysAfterCreationGreaterThan = $previousVersionDays
                if ($needsLarge) { $filters.PrefixMatch = @("intune-backups/", "intune-backups-large/") }
                Set-TenuVaultLifecycleRules $rules $policy.Rules
            }
        }
    }
}

# Read the final firewall state so a rerun without -AllowIpAddresses still reports a
# restriction an earlier run put in place.
$networkRules = Get-AzStorageAccountNetworkRuleSet -ResourceGroupName $ResourceGroupName -Name $StorageAccountName
$account = Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName
$firewallText = if ($account.PublicNetworkAccess -eq "Disabled") {
    "public network access is disabled, so no public address can reach the account (this takes precedence over the firewall rules). TenuVault on an admin computer cannot use it until public access or a private endpoint route exists."
} elseif ($networkRules.DefaultAction -eq "Deny") {
    $ips = @($networkRules.IpRules | ForEach-Object { $_.IPAddressOrRange })
    $bypassText = if ("$($networkRules.Bypass)" -match "AzureServices") { ", plus trusted Azure services" } else { "" }
    "denies by default; allowed addresses: " + $(if ($ips) { $ips -join ", " } else { "none" }) + $bypassText
} else {
    "open to all networks. Entra sign-in and the roles above are the only gate. Confirm this is intended, or run the script again with -AllowIpAddresses."
}

Write-Host ""
if ($WhatIfPreference) {
    Write-Host "What if: no changes were made. Current state of the storage account:" -ForegroundColor Yellow
} else {
    Write-Host "Done. In TenuVault, choose this storage account during tenant setup or in Settings > Sign-in > Change storage:" -ForegroundColor Green
}
Write-Host "  Storage account:  $StorageAccountName"
Write-Host "  Resource group:   $ResourceGroupName"
Write-Host "  Region:           $($account.Location)"
Write-Host "  Firewall:         $firewallText"
if ($readerText) { Write-Host "  Backup Reader:    $readerText" }
if (($Immutable -or $BackupReaderAppId) -and -not $WhatIfPreference) {
    Write-Host "  Blob versioning:   enabled; $versionRuleText"
    if ($Immutable) { Write-Host "                     Azure may not apply it to immutable containers. Review the stored versions after their protection has ended." }
}
foreach ($container in $immutablePolicies.Keys) {
    $immutablePolicy = $immutablePolicies[$container]
    Write-Host "  Immutable storage: $container, $($immutablePolicy.ImmutabilityPeriodSinceCreationInDays) days ($($immutablePolicy.State)) for new backup blob versions"
}
if ($inheritedPolicy) {
    Write-Host "  Immutable storage: containers without their own policy use the storage account's $($inheritedPolicy.ImmutabilityPeriodSinceCreationInDays) days ($($inheritedPolicy.State))"
    if ($inheritedPolicy.State -eq "Unlocked") {
        Write-Host "  After testing, lock that policy on the storage account under Data protection in Azure."
    }
}
if ($immutablePolicies.Count) {
    Write-Host "  Once locked, nobody can delete a protected blob version before it expires."
    $unlocked = @($immutablePolicies.Keys | Where-Object { $immutablePolicies[$_].State -eq "Unlocked" })
    if ($unlocked) {
        Write-Host "  After testing, open $($unlocked -join ' and ') > Access policy in Azure and select 'Lock policy'."
    }
}
Write-Host ""
Write-Host "New role assignments can take a few minutes to apply. The assignments must stay permanently"
Write-Host "active: a PIM eligible assignment that nobody activated makes scheduled backups fail."
Write-Host "Members of the group then select 'Check access' in TenuVault to confirm. If the storage"
Write-Host "firewall is restricted, the check must run from an allowed network. Azure encrypts the"
Write-Host "backups at rest, and these role assignments decide who can read them: every admin in the"
Write-Host "group sees and restores the same backups. Grant blob data roles on this account only to"
Write-Host "the Intune admin group."

# Audit provisioning runs after storage setup so a denied audit grant cannot interrupt it.
$auditContainer = "audit-logs"
try {
    if (-not (Get-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $auditContainer -ErrorAction SilentlyContinue)) {
        if (-not $PSCmdlet.ShouldProcess($StorageAccountName, "Create private audit storage container")) { return }
        New-AzRmStorageContainer -ResourceGroupName $ResourceGroupName -StorageAccountName $StorageAccountName -Name $auditContainer -PublicAccess None | Out-Null
    }
    if ($BackupReaderAppId) {
        $auditScope = "$($account.Id)/blobServices/default/containers/$auditContainer"
        $auditRole = Get-TenuVaultAuditRole $groupScope
        if ($auditRole) {
            $assignments = @(Get-AzRoleAssignment -ObjectId $reader.Id -Scope $auditScope -ErrorAction Stop |
                Where-Object { $_.Scope -eq $auditScope })
            if (-not ($assignments | Where-Object { $_.RoleDefinitionName -eq $auditRole.Name }) -and
                $PSCmdlet.ShouldProcess($auditScope, "Assign the create-only audit role to the Backup Reader")) {
                New-AzRoleAssignment -ObjectId $reader.Id -RoleDefinitionId $auditRole.Id -Scope $auditScope | Out-Null
            }
            foreach ($assignment in ($assignments | Where-Object { $_.RoleDefinitionName -ne $auditRole.Name })) {
                Write-Warning -WarningAction Continue "The Backup Reader also has '$($assignment.RoleDefinitionName)' at $auditScope. Check its effective audit access."
            }
        }
    }
} catch {
    Write-Warning -WarningAction Continue "Could not provision audit access: $($_.Exception.Message)"
    Write-Warning -WarningAction Continue "Ask an Azure administrator to create or verify the private '$auditContainer' container in '$StorageAccountName'."
    if ($BackupReaderAppId) {
        Write-Warning -WarningAction Continue "Create or verify the TenuVault Audit Writer custom role with only the blobs/read and blobs/add/action data actions and assignable scope '$groupScope'. Assign it to the Backup Reader service principal '$($reader.Id)' at the '$auditContainer' container scope."
    }
}
