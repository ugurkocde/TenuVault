<#
.SYNOPSIS
    Creates or updates the read-only Backup Reader for TenuVault: an app registration with a certificate, or a managed identity.

.DESCRIPTION
    Optional. TenuVault normally works as the signed-in admin only. When Conditional Access
    session controls (for example sign-in frequency for admin roles) end that session at night,
    scheduled backups stop until an admin signs in again. The Backup Reader is a separate,
    read-only identity that scheduled backups use, and with app sign-in turned on in TenuVault
    everything else that only reads; every restore and other change still uses the admin's own
    sign-in, MFA and Conditional Access.

    The script:
      * creates a single-tenant app registration "TenuVault Backup Reader", or updates the one
        given with -AppId or found by name
      * sets its Microsoft Graph application permissions to exactly the read permissions below
        and removes any other permission granted to it, so it can never change Intune or Entra
      * uploads the certificate exported from TenuVault (Settings > Background backups > Backup Reader); the private
        key never leaves the computer that runs TenuVault
      * grants admin consent for those permissions

    With -ManagedIdentityObjectId it creates no app registration. It assigns the same read
    permissions to the managed identity of the Azure VM or Azure Arc server that runs TenuVault,
    and changes nothing else about it. An identity that already holds another Microsoft Graph
    permission is refused, because TenuVault only uses one that cannot change anything.

    Permissions (application, read-only), for Intune, which is the default:
      DeviceManagementApps.Read.All, DeviceManagementConfiguration.Read.All,
      DeviceManagementRBAC.Read.All, DeviceManagementScripts.Read.All,
      DeviceManagementServiceConfig.Read.All
    With -IncludeDeviceCategories also DeviceManagementManagedDevices.Read.All.
    With -IncludeConditionalAccess also Policy.Read.All.
    With -Services, the read permissions of the services you name instead. The permission table
    in this script lists them per service and area, and the Backup Reader page of the docs too.
    With -Permissions, exactly the read permissions you name, for a reader that holds only part
    of a service.

    What it can and cannot do: it reads all Intune configuration tenant-wide, including script
    contents and encrypted OMA-URI values in plain text (Microsoft documents
    DeviceManagementConfiguration.Read.All as enough for those), without Intune role scope tags
    limiting it. If Microsoft refuses such a read, scheduled backups store the value masked, and a
    manual backup captures it when Microsoft returns the value to the admin's sign-in. Treat the
    certificate on the TenuVault
    computer like an admin credential: remove it from the app registration when the computer is
    retired.

    Requires the Microsoft.Graph.Applications module and a Global Administrator, Privileged Role
    Administrator or Cloud Application Administrator account. Granting application permissions
    needs Global Administrator or Privileged Role Administrator.

.PARAMETER CertificatePath
    The certificate file exported from TenuVault (.cer or .pem). Required.

.PARAMETER ManagedIdentityObjectId
    Object (principal) ID of the managed identity TenuVault shows, in place of -CertificatePath.
    Azure can take up to a day to add new permissions to a managed identity's tokens.

.PARAMETER TenantId
    Tenant of the app registration. Defaults to the tenant of the account you sign in with.

.PARAMETER AppId
    Application (client) ID of an existing Backup Reader, to add a renewal certificate or a
    second computer's certificate. When omitted, an app registration named -DisplayName is reused.

.PARAMETER DisplayName
    Name of the app registration. Default: "TenuVault Backup Reader".

.PARAMETER Services
    The services scheduled backups read with the Backup Reader: Intune, ConditionalAccess and
    Entra. Default: Intune, which is what the script has always granted. Name the services the
    tenant backs up in TenuVault; the reader gets the read permissions of each and no others. An
    empty list is refused; leave the parameter out to get the default.

.PARAMETER Areas
    Areas included only on request: Windows365 and CloudPki for Intune, and Groups and UsersAndDevices for Entra.
    Groups and UsersAndDevices hold personal data and need Entra in -Services. An empty list is
    refused; leave the parameter out to read none of these areas.

.PARAMETER Permissions
    The reader's permissions named one by one, in place of -Services and -Areas, for example
    -Permissions Policy.Read.All,Domain.Read.All. For an existing reader whose permissions are
    not exactly those of whole services and areas: TenuVault shows this parameter in its renewal
    command, so a renewal or another computer's certificate keeps the permissions the reader has.
    Only the read permissions in this script's permission table and
    DeviceManagementManagedDevices.Read.All are accepted; anything else is refused before sign-in.
    Pass None for a reader that holds no permission.

.PARAMETER IncludeDeviceCategories
    Also grants DeviceManagementManagedDevices.Read.All, which device categories and device
    cleanup rules need. It also exposes the managed device inventory (device names, serial
    numbers, primary users), so it is off by default; without it scheduled backups leave those
    two types out and manual backups include them.

.PARAMETER IncludeConditionalAccess
    Also grants Policy.Read.All, so scheduled backups include Entra Conditional Access policies,
    named locations and authentication strengths (when the Conditional Access service is turned on
    for the tenant in TenuVault). It is read-only but covers every policy of the organization, so it
    is off by default; without it scheduled backups leave those types out and manual backups include
    them. The reader never gets permission to change Conditional Access.

.EXAMPLE
    ./New-TenuVaultBackupReader.ps1 -CertificatePath ./TenuVault-Backup-Reader.cer -TenantId contoso.onmicrosoft.com

.EXAMPLE
    ./New-TenuVaultBackupReader.ps1 -CertificatePath ./renewal.cer -AppId 4f1e...

.EXAMPLE
    ./New-TenuVaultBackupReader.ps1 -CertificatePath ./TenuVault-Backup-Reader.cer -Services Intune,Entra

.EXAMPLE
    ./New-TenuVaultBackupReader.ps1 -ManagedIdentityObjectId 7c2a...
#>
[CmdletBinding(SupportsShouldProcess, DefaultParameterSetName = 'Certificate')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Certificate')][string]$CertificatePath,
    [Parameter(Mandatory, ParameterSetName = 'ManagedIdentity')][string]$ManagedIdentityObjectId,
    [string]$TenantId,
    [Parameter(ParameterSetName = 'Certificate')][string]$AppId,
    [Parameter(ParameterSetName = 'Certificate')][string]$DisplayName = "TenuVault Backup Reader",
    [ValidateSet('Intune', 'ConditionalAccess', 'Entra')][string[]]$Services,
    [ValidateSet('Windows365', 'CloudPki', 'Groups', 'UsersAndDevices')][string[]]$Areas,
    [string[]]$Permissions,
    [switch]$IncludeDeviceCategories,
    [switch]$IncludeConditionalAccess
)

$ErrorActionPreference = "Stop"

if ($ManagedIdentityObjectId) {
    if ($ManagedIdentityObjectId -notmatch '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw "-ManagedIdentityObjectId must be the object (principal) ID that TenuVault shows. Nothing was changed." }
} else {
    # Validate the certificate before the first Graph call, so a wrong file changes nothing.
    if (-not (Test-Path -LiteralPath $CertificatePath)) { throw "Certificate file '$CertificatePath' was not found. Export it in TenuVault > Settings > Background backups > Backup Reader." }
    try {
        $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $CertificatePath).Path)
    } catch {
        throw "'$CertificatePath' is not a certificate file. Export it in TenuVault > Settings > Background backups > Backup Reader. $($_.Exception.Message)"
    }
    if ($certificate.HasPrivateKey) { throw "'$CertificatePath' contains a private key. Upload only the certificate TenuVault exports; the private key must stay on the TenuVault computer." }
    if ($certificate.NotAfter -le (Get-Date)) { throw "The certificate expired on $($certificate.NotAfter). Create a new one in TenuVault > Settings > Background backups > Backup Reader." }
    if ($AppId -and $AppId -notmatch '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw "-AppId must be an application (client) ID." }
    $thumbprint = $certificate.Thumbprint
}

# What the reader needs to read each service and area, as Microsoft Graph application permissions.
# All of them are read-only. TenuVault's own tests keep this table equal to the one the app uses.
# BEGIN PERMISSION TABLE
$defaultServices = @('Intune')
$permissionTable = @(
    @{ Service = 'ConditionalAccess'; Area = 'NamedLocations'; OptIn = $false; Roles = @('Policy.Read.All') }
    @{ Service = 'ConditionalAccess'; Area = 'AuthenticationStrengths'; OptIn = $false; Roles = @('Policy.Read.All') }
    @{ Service = 'ConditionalAccess'; Area = 'Policies'; OptIn = $false; Roles = @('Policy.Read.All') }
    @{ Service = 'Intune'; Area = 'Configuration'; OptIn = $false; Roles = @('DeviceManagementConfiguration.Read.All') }
    @{ Service = 'Intune'; Area = 'Apps'; OptIn = $false; Roles = @('DeviceManagementApps.Read.All', 'DeviceManagementConfiguration.Read.All') }
    @{ Service = 'Intune'; Area = 'Enrollment'; OptIn = $false; Roles = @('DeviceManagementServiceConfig.Read.All') }
    @{ Service = 'Intune'; Area = 'Scripts'; OptIn = $false; Roles = @('DeviceManagementScripts.Read.All') }
    @{ Service = 'Intune'; Area = 'Connectors'; OptIn = $false; Roles = @('DeviceManagementServiceConfig.Read.All', 'DeviceManagementConfiguration.Read.All') }
    @{ Service = 'Intune'; Area = 'Windows365'; OptIn = $true; Roles = @('CloudPC.Read.All') }
    @{ Service = 'Intune'; Area = 'CloudPki'; OptIn = $true; Roles = @('DeviceManagementCloudCA.Read.All') }
    @{ Service = 'Intune'; Area = 'Roles'; OptIn = $false; Roles = @('DeviceManagementRBAC.Read.All') }
    @{ Service = 'Entra'; Area = 'TenantSettings'; OptIn = $false; Roles = @('Policy.Read.DeviceConfiguration') }
    @{ Service = 'Entra'; Area = 'Authentication'; OptIn = $false; Roles = @('Policy.Read.All', 'AuthenticationContext.Read.All') }
    @{ Service = 'Entra'; Area = 'Governance'; OptIn = $false; Roles = @('Agreement.Read.All') }
    @{ Service = 'Entra'; Area = 'Groups'; OptIn = $true; Roles = @('Group.Read.All', 'Directory.Read.All') }
    @{ Service = 'Entra'; Area = 'UsersAndDevices'; OptIn = $true; Roles = @('Device.Read.All') }
)
# END PERMISSION TABLE
# A list that was passed empty is refused: taking it for a parameter that was left out would
# request the default permissions without saying so.
foreach ($name in 'Services', 'Areas', 'Permissions') {
    if ($PSBoundParameters.ContainsKey($name) -and -not $PSBoundParameters[$name]) { throw "-$name was given without a value. Name at least one, or leave -$name out. Nothing was changed." }
}
$chosenServices = $Services
if (-not $chosenServices) { $chosenServices = $defaultServices }
foreach ($name in $Areas) {
    if (-not ($permissionTable | Where-Object { $_.OptIn -and $_.Area -eq $name -and $chosenServices -contains $_.Service })) { throw "-Areas names $name, which belongs to a service that is not in -Services. Nothing was changed." }
}
# Every read permission a Backup Reader may hold: the table's, and the device inventory one that has its own switch.
$allowedPermissions = @($permissionTable | ForEach-Object { $_.Roles }) + "DeviceManagementManagedDevices.Read.All"
$roles = @()
if ($PSBoundParameters.ContainsKey('Permissions')) {
    # The permissions named one by one. Only a read permission of the table, or the device inventory
    # one that has its own switch, is accepted, so the reader stays read-only whatever is typed.
    if ($PSBoundParameters.ContainsKey('Services') -or $PSBoundParameters.ContainsKey('Areas')) { throw "-Permissions names the reader's permissions one by one and cannot be combined with -Services or -Areas. Nothing was changed." }
    if ($Permissions -contains 'None' -and @($Permissions).Count -gt 1) { throw "-Permissions None cannot be combined with a permission. Nothing was changed." }
    foreach ($name in $Permissions) {
        if ($name -eq 'None') { continue }
        if ($allowedPermissions -notcontains $name) { throw "-Permissions names $name, which is not a read permission a Backup Reader may hold. Nothing was changed." }
        if ($roles -notcontains $name) { $roles += $name }
    }
} else {
    foreach ($row in $permissionTable) {
        if ($chosenServices -notcontains $row.Service) { continue }
        if ($row.OptIn -and $Areas -notcontains $row.Area) { continue }
        foreach ($name in $row.Roles) { if ($roles -notcontains $name) { $roles += $name } }
    }
}
# Sorted by name, as the script has always listed them.
[string[]]$roles = $roles
[Array]::Sort($roles, [StringComparer]::Ordinal)
if ($IncludeDeviceCategories -and $roles -notcontains "DeviceManagementManagedDevices.Read.All") { $roles += "DeviceManagementManagedDevices.Read.All" }
if ($IncludeConditionalAccess -and $roles -notcontains "Policy.Read.All") { $roles += "Policy.Read.All" }

# The Graph modules only load together at one version (see New-TenuVaultDesktopApp.ps1).
$graphModules = "Microsoft.Graph.Applications"
$loaded = Get-Module -Name Microsoft.Graph.Authentication
if ($loaded) {
    $graphVersion = $loaded.Version
} else {
    $graphVersion = (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication | Sort-Object Version -Descending | Select-Object -First 1).Version
    if (-not $graphVersion) {
        Write-Host "Installing Microsoft.Graph.Authentication for the current user..."
        try {
            Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber
        } catch {
            throw "Could not install Microsoft.Graph.Authentication. Check that the PowerShell Gallery is reachable, then run the script again. $($_.Exception.Message)"
        }
        $graphVersion = (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication | Sort-Object Version -Descending | Select-Object -First 1).Version
    }
}
$other = Get-Module -Name "Microsoft.Graph.*" | Where-Object Version -ne $graphVersion | Select-Object -First 1
if ($other) {
    throw "$($other.Name) $($other.Version) is already loaded in this PowerShell session, but the script needs version $graphVersion. Open a new PowerShell window and run the script again."
}
foreach ($module in $graphModules) {
    if (-not (Get-Module -ListAvailable -Name $module | Where-Object Version -eq $graphVersion)) {
        Write-Host "Installing $module $graphVersion for the current user..."
        try {
            Install-Module $module -RequiredVersion $graphVersion -Scope CurrentUser -Force -AllowClobber
        } catch {
            throw "Could not install $module $graphVersion, the version that matches Microsoft.Graph.Authentication $graphVersion. Update the installed Microsoft Graph modules to one version with 'Get-InstalledModule Microsoft.Graph* | Update-Module', then run the script again. $($_.Exception.Message)"
        }
    }
}
if (-not $loaded) { Import-Module Microsoft.Graph.Authentication -RequiredVersion $graphVersion }
foreach ($module in $graphModules) { Import-Module $module -RequiredVersion $graphVersion }

$connectParams = @{
    Scopes    = "Application.ReadWrite.All", "AppRoleAssignment.ReadWrite.All"
    NoWelcome = $true
}
if ($TenantId) { $connectParams.TenantId = $TenantId }
Connect-MgGraph @connectParams
$context = Get-MgContext

$graphAppId = "00000003-0000-0000-c000-000000000000"
$graph = Get-MgServicePrincipal -Filter "appId eq '$graphAppId'"
$wanted = @(foreach ($role in $roles) {
    $appRole = $graph.AppRoles | Where-Object { $_.Value -eq $role -and $_.AllowedMemberTypes -contains "Application" }
    if (-not $appRole) { throw "Application permission $role was not found on Microsoft Graph." }
    $appRole
})

if ($ManagedIdentityObjectId) {
    $sp = Get-MgServicePrincipal -ServicePrincipalId $ManagedIdentityObjectId
    if (-not $sp) { throw "No managed identity with object ID $ManagedIdentityObjectId exists in tenant $($context.TenantId). Nothing was changed." }
    if ($sp.ServicePrincipalType -ne "ManagedIdentity") { throw "'$($sp.DisplayName)' is not a managed identity. Pass the object ID that TenuVault shows. Nothing was changed." }
    # The computer may use its identity for something else, so nothing it holds is ever removed.
    $assigned = @(Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -All)
    $others = @($assigned | Where-Object { $_.ResourceId -eq $graph.Id -and $wanted.Id -notcontains $_.AppRoleId } | ForEach-Object {
        $id = $_.AppRoleId
        $name = ($graph.AppRoles | Where-Object Id -eq $id).Value
        if ($name) { $name } else { $id }
    })
    if ($others) { throw "'$($sp.DisplayName)' holds other Microsoft Graph permissions: $($others -join ', '). TenuVault only uses an identity limited to its read permissions. Assign a dedicated user-assigned identity to the computer, or name the read permissions to keep with -Permissions. Nothing was changed." }
    Write-Host "Assigning the read-only permissions to managed identity '$($sp.DisplayName)'..."
    foreach ($role in $wanted) {
        $present = $assigned | Where-Object { $_.ResourceId -eq $graph.Id -and $_.AppRoleId -eq $role.Id }
        if (-not $present -and $PSCmdlet.ShouldProcess($sp.DisplayName, "Grant $($role.Value)")) {
            New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -PrincipalId $sp.Id -ResourceId $graph.Id -AppRoleId $role.Id | Out-Null
        }
    }
    Write-Host ""
    if ($WhatIfPreference) {
        Write-Host "What if: no changes were made." -ForegroundColor Yellow
        return
    }
    Write-Host "Done. In TenuVault > Settings > Background backups > Backup Reader, select Verify." -ForegroundColor Green
    Write-Host "  Tenant id:                $($context.TenantId)"
    Write-Host "  Application (client) id:  $($sp.AppId)"
    Write-Host ""
    Write-Host "Azure can take up to a day to add new permissions to a managed identity's tokens."
    Write-Host "Backups in an Azure storage account: an Azure administrator also runs"
    Write-Host "  ./New-TenuVaultStorage.ps1 -AdminGroupId <group> -SubscriptionId <subscription> -ResourceGroupName <resource group> -StorageAccountName <backup storage account> -BackupReaderAppId $($sp.AppId)"
    Write-Host "which lets the Backup Reader write backups but not delete them."
    return
}
# A reader that holds no permission (-Permissions None) declares none.
$requiredResourceAccess = @()
if ($wanted) { $requiredResourceAccess = @(@{ ResourceAppId = $graphAppId; ResourceAccess = @($wanted | ForEach-Object { @{ Id = $_.Id; Type = "Role" } }) }) }

if ($AppId) {
    $app = Get-MgApplication -Filter "appId eq '$AppId'"
    if (-not $app) { throw "No app registration with application ID $AppId exists in tenant $($context.TenantId)." }
} else {
    $found = @(Get-MgApplication -Filter "displayName eq '$($DisplayName.Replace("'", "''"))'")
    if ($found.Count -gt 1) { throw "$($found.Count) app registrations are named '$DisplayName'. Pass the Backup Reader's -AppId." }
    $app = $found | Select-Object -First 1
}
$notes = "TenuVault Backup Reader: read-only, app-only identity for TenuVault scheduled backups. Certificates only; each certificate belongs to one TenuVault computer."

if (-not $app) {
    Write-Host "Creating app registration '$DisplayName'..."
    if (-not $PSCmdlet.ShouldProcess($DisplayName, "Create app registration")) { return }
    $app = New-MgApplication -DisplayName $DisplayName -SignInAudience "AzureADMyOrg" -RequiredResourceAccess $requiredResourceAccess -Notes $notes
} else {
    Write-Host "Updating app registration '$($app.DisplayName)' ($($app.AppId))..."
    if ($app.PasswordCredentials.Count -gt 0) {
        Write-Warning "This app registration has $($app.PasswordCredentials.Count) client secret(s). TenuVault never uses secrets; remove them in Entra ID > App registrations > '$($app.DisplayName)' > Certificates & secrets."
    }
    if ($PSCmdlet.ShouldProcess($app.AppId, "Set the read-only permissions")) {
        Update-MgApplication -ApplicationId $app.Id -RequiredResourceAccess $requiredResourceAccess -Notes $notes
    }
}

# Add the certificate next to the existing ones (a renewal or another computer). The update
# replaces the whole list, and Microsoft Graph refuses any change to an existing certificate
# (KeyNotUpdatable), so existing certificates are sent back exactly as Graph returns them. Only
# a read that selects keyCredentials includes their key bytes.
$keys = @((Get-MgApplication -ApplicationId $app.Id -Property "keyCredentials").KeyCredentials | Where-Object { $_ })
$raw = [Convert]::ToBase64String($certificate.RawData)
if ($keys | Where-Object { $_.Key -and [Convert]::ToBase64String($_.Key) -eq $raw }) {
    Write-Host "The certificate $thumbprint is already on the app registration."
} elseif ($PSCmdlet.ShouldProcess($app.AppId, "Add certificate $thumbprint")) {
    if ($keys | Where-Object { -not $_.Key }) {
        throw "Microsoft Graph did not return the existing certificates of '$($app.DisplayName)', so adding one could remove them. Add '$CertificatePath' in Entra ID > App registrations > '$($app.DisplayName)' > Certificates & secrets instead."
    }
    Write-Host "Adding certificate $thumbprint ($($certificate.Subject), valid until $($certificate.NotAfter.ToString('yyyy-MM-dd')))..."
    # @(...) keeps this an empty list (never a single empty entry) on first setup, when there are
    # no existing certificates yet.
    $existing = @($keys | ForEach-Object {
        @{
            CustomKeyIdentifier = $_.CustomKeyIdentifier
            DisplayName         = $_.DisplayName
            EndDateTime         = $_.EndDateTime
            Key                 = $_.Key
            KeyId               = $_.KeyId
            StartDateTime       = $_.StartDateTime
            Type                = $_.Type
            Usage               = $_.Usage
        }
    })
    $new = @{
        Type        = "AsymmetricX509Cert"
        Usage       = "Verify"
        Key         = $certificate.RawData
        DisplayName = $certificate.Subject
    }
    Update-MgApplication -ApplicationId $app.Id -KeyCredentials @(@($existing) + $new)
}

$sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'"
if (-not $sp) {
    if (-not $PSCmdlet.ShouldProcess($app.AppId, "Create service principal")) { return }
    $sp = New-MgServicePrincipal -AppId $app.AppId -Tags "HideApp"
}

# Exactly the wanted permissions: remove any other application permission granted to the reader,
# then grant the missing ones. TenuVault refuses a reader with any permission beyond this list.
$assigned = @(Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -All)
foreach ($assignment in $assigned) {
    $keep = $assignment.ResourceId -eq $graph.Id -and ($wanted.Id -contains $assignment.AppRoleId)
    if (-not $keep -and $PSCmdlet.ShouldProcess($app.AppId, "Remove permission $($assignment.AppRoleId) on $($assignment.ResourceDisplayName)")) {
        $name = ($graph.AppRoles | Where-Object Id -eq $assignment.AppRoleId).Value
        # How to keep a permission is only said for one a Backup Reader may hold. A write permission, or
        # one TenuVault does not know, is removed with the plain line below: no parameter would keep it.
        $holdable = $name -and $allowedPermissions -contains $name
        if (-not $holdable) { }
        elseif ($PSBoundParameters.ContainsKey('Permissions')) {
            Write-Warning "Removing $name because -Permissions does not name it. Every computer using this reader must verify it again in TenuVault. Run the script again with $name in -Permissions to keep it."
        }
        elseif ($name -eq "DeviceManagementManagedDevices.Read.All") {
            Write-Warning "Removing DeviceManagementManagedDevices.Read.All because -IncludeDeviceCategories was not given. Every computer using this reader must verify it again in TenuVault. Run the script again with -IncludeDeviceCategories to keep it."
        }
        elseif ($name -eq "Policy.Read.All" -and $PSBoundParameters.ContainsKey('Services')) {
            # With -Services the permission comes from a service that reads Entra policies, or from the switch.
            $readBy = ($permissionTable | Where-Object { $_.Roles -contains $name } | ForEach-Object { $_.Service } | Select-Object -Unique) -join ' or '
            Write-Warning "Removing Policy.Read.All because no service in -Services needs it and -IncludeConditionalAccess was not given. Every computer using this reader must verify it again in TenuVault. Run the script again with $readBy in -Services, or with -IncludeConditionalAccess, to keep it."
        }
        elseif ($name -eq "Policy.Read.All") {
            Write-Warning "Removing Policy.Read.All because -IncludeConditionalAccess was not given. Every computer using this reader must verify it again in TenuVault. Run the script again with -IncludeConditionalAccess to keep it."
        }
        else {
            Write-Warning "Removing $name because the services and areas of this run do not need it. Every computer using this reader must verify it again in TenuVault. Run the script again with the -Services and -Areas the reader had to keep it."
        }
        Write-Host "Removing permission $(if ($name) { $name } else { $assignment.AppRoleId }) on $($assignment.ResourceDisplayName): the Backup Reader stays read-only."
        Remove-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -AppRoleAssignmentId $assignment.Id
    }
}
Write-Host "Granting admin consent..."
foreach ($role in $wanted) {
    $present = $assigned | Where-Object { $_.ResourceId -eq $graph.Id -and $_.AppRoleId -eq $role.Id }
    if (-not $present -and $PSCmdlet.ShouldProcess($app.AppId, "Grant $($role.Value)")) {
        New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $sp.Id -PrincipalId $sp.Id -ResourceId $graph.Id -AppRoleId $role.Id | Out-Null
    }
}

Write-Host ""
if ($WhatIfPreference) {
    Write-Host "What if: no changes were made." -ForegroundColor Yellow
    return
}
Write-Host "Done. In TenuVault > Settings > Background backups > Backup Reader, enter this application ID and select Verify:" -ForegroundColor Green
Write-Host "  Tenant id:                $($context.TenantId)"
Write-Host "  Application (client) id:  $($app.AppId)"
Write-Host "  Certificate thumbprint:   $thumbprint"
Write-Host ""
Write-Host "New permissions and certificates can take a few minutes to apply."
Write-Host "Backups in an Azure storage account: an Azure administrator also runs"
Write-Host "  ./New-TenuVaultStorage.ps1 -AdminGroupId <group> -SubscriptionId <subscription> -ResourceGroupName <resource group> -StorageAccountName <backup storage account> -BackupReaderAppId $($app.AppId)"
Write-Host "which lets the Backup Reader write backups but not delete them."
Write-Host ""
Write-Host "Recommended: watch the Backup Reader in Entra ID > Sign-in logs > Service principal sign-ins." -ForegroundColor Yellow
Write-Host "With Microsoft Entra Workload ID Premium, a Conditional Access policy for workload identities" -ForegroundColor Yellow
Write-Host "can also limit it to the network your TenuVault computers use." -ForegroundColor Yellow
