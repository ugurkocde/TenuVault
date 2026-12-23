<#
.SYNOPSIS
    Sets up scheduled TenuVault Intune backups that run in Azure, not on an admin's computer.

.DESCRIPTION
    Creates everything the Invoke-TenuVaultBackup runbook needs, in the customer's own tenant and
    subscription. Nothing is created in a TenuVault tenant and no backup leaves the customer's
    storage accounts.

      * creates or reuses a resource group and an Azure Automation account with a system assigned
        managed identity, imports the sibling runbook runbooks/Invoke-TenuVaultBackup.ps1 and
        publishes it (running the script again upgrades the published runbook)
      * writes the tenant's configuration as Automation variables with a per tenant suffix. One
        Automation account serves the one Entra tenant its managed identity belongs to
      * creates the intune-backups container when missing and gives the identity the custom role
        "TenuVault Backup Writer" on that container only: read and write blobs, no delete. The
        runbook therefore cannot remove backups; retention runs on the next desktop backup made
        with an admin's sign-in (an age-based lifecycle rule is no substitute: it lacks the
        desktop protections, see the cloud backup guide)
      * creates the container tenuvault-backup-results when missing and gives the identity the
        same write-only role there, so each run can leave its result (status, folder name,
        counts, failed type names, time; never policy content) for the notification watcher to
        alert on. A container of its own: the identity never gets write access to the
        watcher's state
      * optionally prepares a second storage account for verified copies of successful backups
      * tries to create the private audit-logs container and grants the managed identity read and
        create access there. If Azure refuses, setup continues and prints the manual steps
      * links the runbook to a daily or weekly schedule in the timezone you choose
      * with -AlertEmail, creates an Azure Monitor action group and a metric alert on failed
        Automation jobs, before the schedule is linked. Without it, -NoFailureAlert is the
        explicit opt out. Setup refuses to guess: a backup that fails silently is worse than none.

    Backups are written as plain JSON. TenuVault does not encrypt backups in your storage account:
    Azure encrypts it at rest and your Azure role assignments decide who can read it, so setup needs
    no Key Vault and no recovery key. Setups made before runbook 1.2.0 created a Key Vault
    (kv-tenuvault-<suffix>) for the recovery key. Running this script again is the upgrade: it
    republishes the runbook and rewrites the variables in place. Once the published runbook reads
    back as 1.2.0 or later, it removes the tenant's old TenuVaultKeyVault variable and names the
    old vault. Delete it once no TenuVault setup in this or any other Automation account still has
    a TenuVaultKeyVault variable; the script checks this account and names the tenants that still
    have one. Backups made before the upgrade stay sealed and open in TenuVault with the recovery key.

    Microsoft Graph application roles are the one part Azure RBAC cannot grant. With
    -GrantGraphRoles (Global Administrator) the script assigns the read-only DeviceManagement
    roles to the managed identity, the same set as the desktop Backup Reader, and prints a consent
    receipt. Without it, the script prints the exact list for a Global Administrator and the
    schedule stays unlinked until you run it again with -GrantGraphRoles or -GraphRolesGranted
    after granting them by hand.

    DeviceCategories and DeviceCleanupRules need DeviceManagementManagedDevices.Read.All, which
    also exposes the device inventory. It is off by default: cloud backups then leave those two
    types out (recorded as AppOnlyExcludedTypes), exactly like the Backup Reader. Pass
    -IncludeDeviceCategories after that decision has been made for the tenant.

    With -Remove, the script deletes this tenant's schedule link, schedule and Automation
    variables, and lists what stays behind on purpose (Automation account, roles, backups) and
    what to revoke by hand. When the tenant's schedule link, schedule and variables read back as
    gone, and no tenant in this Automation account still has a TenuVaultKeyVault variable, it
    names the Key Vault of an earlier setup for deletion under the same rule; otherwise it says
    what is left, what could not be checked or which tenants still have the variable, and to
    keep the vault.

    Needs Az.Accounts, Az.Resources, Az.Automation and Az.Storage, plus an account
    that can create Automation accounts and role assignments (Owner, or Contributor
    plus User Access Administrator, on the Automation resource group and, when it differs, on
    the storage account's resource group). The storage resource group access must include
    Microsoft.Authorization/roleAssignments/write and, when the writer role is created or its
    assignable scopes are updated, Microsoft.Authorization/roleDefinitions/write. The account
    must also hold a blob data role such as Storage Blob Data Contributor on the storage account,
    because the container check and creation below use the signed-in account (management roles
    alone include no data access).

.PARAMETER TenantId
    Entra tenant id (GUID) to back up. The storage account and Automation account do not have to
    live in this tenant for an MSP setup, but the managed identity's Graph roles must be granted
    in the tenant that holds the identity; the script refuses a mismatched Az context tenant.

.PARAMETER StorageAccountName
    Storage account that holds (or will hold) the intune-backups container. Create it first, for
    example with New-TenuVaultStorage.ps1. It must be the account the tenant uses in TenuVault.

.PARAMETER SecondaryStorageAccountId
    ARM resource ID of a separate storage account in the same Entra tenant, optionally in another
    subscription. Omit to keep the saved target or pass an empty string to turn future copies off.

.PARAMETER SecondaryContainerName
    Private container for the second copy. Defaults to intune-backups when setting a target.

.PARAMETER AllowSecondaryDeleteRole
    Allow Storage Blob Data Contributor on the secondary container if Azure refuses to create
    the TenuVault Copy Writer role. This weaker option lets the backup identity overwrite and
    delete secondary blobs.

.PARAMETER Frequency
    Hourly, Daily, Weekly or Monthly. Default Daily.

.PARAMETER IntervalHours
    Hours between starts for Hourly: 1, 2, 3, 4, 6, 8 or 12.

.PARAMETER Times
    Up to four local times for Daily, Weekly or Monthly, such as 02:00,14:00.

.PARAMETER Time
    Local time of day the backup runs, "HH:mm". Default 02:00.

.PARAMETER WeekDay
    Day of the week for a weekly schedule. Default Sunday.

.PARAMETER WeekDays
    One or more day names for a weekly schedule.

.PARAMETER MonthDay
    Day 1 through 28 or -1 for the last day of the month. Default 1.

.PARAMETER TimeZone
    IANA timezone for the schedule, for example Europe/Berlin. Default UTC. Daylight saving
    follows the timezone, not a fixed offset.

.PARAMETER Scope
    everything, or policies (everything except apps, the desktop default). Default policies.

.PARAMETER IncludeCloudPki
    Include Cloud PKI authority records and add DeviceManagementCloudCA.Read.All to the managed identity
    role setup. Pass -IncludeCloudPki:$false to stop these reads. Omit the switch to keep the current
    choice. New setups leave Cloud PKI off.

.PARAMETER IncludeWindows365
    Opt into Windows 365 configuration backups and include CloudPC.Read.All in the managed identity
    role setup. Pass -IncludeWindows365:$false to switch off Windows 365 reads. Omit the switch to
    keep the tenant's current choice. New setups leave the area off by default.

.PARAMETER ExcludedFolders
    Comma separated type folders to leave out. Wins over -Scope.

.PARAMETER TenantName
    The tenant's name as change reports show it, in titles, the email subject and the file
    name, at most 200 characters. A rerun without it keeps the name an earlier setup saved;
    pass -TenantName '' to name the tenant by its id again. Without any, reports use the id.

.PARAMETER ArchiveIntuneAudit
    Enables Intune audit archiving. Omit to keep the previous choice (off if unset).
    Pass -ArchiveIntuneAudit:$false to turn it off.

.PARAMETER ChangeReport
    Off (default), Names or Full. With Names or Full, every complete backup is compared with the
    previous complete plain backup of the tenant, and a change report (what changed, setting by
    setting, and who changed it from the Intune audit log) is left in the 'tenuvault-backup-results'
    container for the notification watcher to send by email. Names lists which settings changed
    without their values; Full includes the values. Secret values are never included. Like the
    backups, the report is plain JSON; it is deleted once sent, or unsent after 7 days. Backups
    sealed before runbook 1.2.0 cannot be opened in Azure and are never compared. A rerun
    without -ChangeReport keeps the level an earlier setup chose (off when none did).

.PARAMETER ChangeReportWithoutActors
    Leave out who made each change (user principal names are personal data). Pass
    -ChangeReportWithoutActors:$false to name them again. A rerun without it keeps the earlier choice.

.PARAMETER GrantGraphRoles
    Assign the Graph application roles to the managed identity now. Needs Global Administrator.

.PARAMETER GraphRolesGranted
    Say that a Global Administrator already assigned the roles listed by an earlier run, so the
    schedule can be linked.

.PARAMETER AuditRoleOnly
    Provision audit storage and its scoped role, then stop before publishing a runbook.

.PARAMETER Remove
    Remove this tenant's schedule link, schedule and variables, then list the rest.

.PARAMETER Profile
    Lowercase profile name, up to 24 characters. Pairs with ProfileFolders.

.PARAMETER ProfileFolders
    Registry folders included in the backup profile. Tenant-level exclusions still apply.

.PARAMETER RemoveProfile
    Removes the named profile's schedules, links, variables and status blob.

.PARAMETER HybridWorkerGroup
    Existing Windows Hybrid Runbook Worker group in this Automation account.
    When recreating a profile schedule, pass an empty string to run it in the Azure sandbox.

.PARAMETER GrantToPrincipalId
    Object ID of a second managed identity receiving the storage and optional Graph grants
    alongside the Automation account identity.

.EXAMPLE
    ./New-TenuVaultCloudBackup.ps1 -TenantId 11111111-1111-1111-1111-111111111111 -ResourceGroupName rg-tenuvault-backups -StorageAccountName tvbkp1234567890ab -Location westeurope -TimeZone Europe/Berlin -Time 02:00 -AlertEmail ops@contoso.com -GrantGraphRoles
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$TenantId,
    [Parameter(Mandatory)][string]$StorageAccountName,
    [string]$SubscriptionId,
    [string]$ResourceGroupName = "rg-tenuvault-backups",
    [string]$Location,
    [string]$AutomationAccountName = "aa-tenuvault",
    [ValidateSet("Hourly", "Daily", "Weekly", "Monthly")][string]$Frequency = "Daily",
    [ValidateSet(1, 2, 3, 4, 6, 8, 12)][int]$IntervalHours = 1,
    [ValidateCount(1, 4)][string[]]$Times,
    [string]$Time = "02:00",
    [DayOfWeek]$WeekDay = [DayOfWeek]::Sunday,
    [ValidateCount(1, 7)][DayOfWeek[]]$WeekDays,
    [ValidateScript({ $_ -eq -1 -or ($_ -ge 1 -and $_ -le 28) })][int]$MonthDay = 1,
    [string]$TimeZone = "UTC",
    [ValidateSet("everything", "policies")][string]$Scope = "policies",
    [string]$ExcludedFolders,
    [string]$TenantName,
    [ValidateSet("Off", "Names", "Full")][string]$ChangeReport = "Off",
    [switch]$ChangeReportWithoutActors,
    [switch]$ArchiveIntuneAudit,
    [string]$AlertEmail,
    [switch]$NoFailureAlert,
    [switch]$IncludeDeviceCategories,
    [switch]$IncludeWindows365,
    [switch]$IncludeCloudPki,
    [switch]$GrantGraphRoles,
    [switch]$GraphRolesGranted,
    [switch]$AuditRoleOnly,
    [Alias("Profile")][string]$BackupProfile,
    [string[]]$ProfileFolders,
    [string]$RemoveProfile,
    [string]$HybridWorkerGroup,
    [guid]$GrantToPrincipalId,
    [switch]$Remove,
    # Last, so commands that pass values by position keep working.
    [AllowEmptyString()][string]$SecondaryStorageAccountId,
    [string]$SecondaryContainerName,
    [switch]$AllowSecondaryDeleteRole
)

$ErrorActionPreference = "Stop"

$runbookName = "Invoke-TenuVaultBackup"
$backupContainer = "intune-backups"
# Each run leaves its result note here for the notification watcher. Not the watcher's state
# container: write access there would let this identity rewrite the watcher's state.
$outcomeContainer = "tenuvault-backup-results"
$auditContainer = "audit-logs"
$auditRunbookVersion = "1.5.0"
$secondaryRunbookVersion = "1.12.0"
$archiveRunbookVersion = "1.14.0"
$runbookPath = Join-Path $PSScriptRoot "runbooks/Invoke-TenuVaultBackup.ps1"
$tenantKey = $TenantId.Substring(0, [Math]::Min(8, $TenantId.Length)).ToLowerInvariant()
$profileName = if ($RemoveProfile) { $RemoveProfile } else { $BackupProfile }
$scheduleName = "TenuVaultBackup-$tenantKey"
if ($profileName) { $scheduleName += "-$profileName" }
$scheduleNames = @($scheduleName, "$scheduleName-2", "$scheduleName-3", "$scheduleName-4")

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

function Get-TenuVaultProfileMaxGapHours {
    param(
        [string]$ScheduleFrequency,
        [int]$Hours,
        [string[]]$ClockTimes,
        [DayOfWeek[]]$Days
    )
    if ($ScheduleFrequency -eq "Hourly") { return $Hours }
    if ($ScheduleFrequency -eq "Monthly") { return 744 }

    $cycleDays = @(0)
    $cycleMinutes = 1440
    if ($ScheduleFrequency -eq "Weekly") {
        $cycleDays = $Days
        $cycleMinutes *= 7
    }
    $occurrences = @(foreach ($day in $cycleDays) {
        foreach ($clockTime in $ClockTimes) {
            $hour, $minute = $clockTime -split ":"
            [int]$day * 1440 + [int]$hour * 60 + [int]$minute
        }
    })
    $occurrences = @($occurrences | Sort-Object)
    $previous = $occurrences[-1] - $cycleMinutes
    $largestGap = 0
    foreach ($occurrence in $occurrences) {
        $largestGap = [Math]::Max($largestGap, $occurrence - $previous)
        $previous = $occurrence
    }
    return [int][Math]::Ceiling($largestGap / 60)
}
$writerRoleName = "TenuVault Backup Writer"
$secondaryDeleteRoleId = "ba92f5b4-2d11-453d-a403-e96b0029c9fe"
$secondaryVariable = "TenuVaultSecondaryStorage-$tenantKey"
$secondaryPassed = $PSBoundParameters.ContainsKey("SecondaryStorageAccountId")
$secondaryContainerPassed = $PSBoundParameters.ContainsKey("SecondaryContainerName")

$graphRoleNames = @(
    "DeviceManagementConfiguration.Read.All",
    "DeviceManagementApps.Read.All",
    "DeviceManagementServiceConfig.Read.All",
    "DeviceManagementScripts.Read.All",
    "DeviceManagementRBAC.Read.All"
)
if ($IncludeDeviceCategories) { $graphRoleNames += "DeviceManagementManagedDevices.Read.All" }
if ($IncludeCloudPki) { $graphRoleNames += "DeviceManagementCloudCA.Read.All" }
if ($IncludeWindows365) { $graphRoleNames += "CloudPC.Read.All" }
$appOnlyExcluded = if ($IncludeDeviceCategories) { "" } else { "DeviceCategories,DeviceCleanupRules" }

$variableNames = @(
    "TenuVaultTenantId-$tenantKey", "TenuVaultStorageAccount-$tenantKey",
    "TenuVaultIncludeWindows365-$tenantKey",
    "TenuVaultIncludeCloudPki-$tenantKey",
    "TenuVaultScope-$tenantKey", "TenuVaultExcludedFolders-$tenantKey", "TenuVaultAppOnlyExcluded-$tenantKey",
    "TenuVaultChangeReport-$tenantKey", "TenuVaultChangeReportActors-$tenantKey", "TenuVaultTenantName-$tenantKey", "TenuVaultArchiveIntuneAudit-$tenantKey",
    $secondaryVariable
)
# Setups before runbook 1.2.0 also wrote the Key Vault that held the recovery key. The runbook
# no longer reads it; a rerun or -Remove deletes that variable.
$legacyKeyVaultVariable = "TenuVaultKeyVault-$tenantKey"
# The first runbook that writes plain backups and reads no Key Vault.
$plainRunbookVersion = "1.2.0"
# The first runbook with the TRIGGER parameter that records a run started by hand as Manual.
$triggerRunbookVersion = "1.4.0"
# A rerun without -ChangeReport or -ChangeReportWithoutActors keeps what an earlier setup chose,
# so an upgrade with an older command never turns a report off or its actors back on.
$changeReportPassed = $PSBoundParameters.ContainsKey("ChangeReport")
$changeReportActorsPassed = $PSBoundParameters.ContainsKey("ChangeReportWithoutActors")
# Like the report choice: omitted keeps the saved name, an empty -TenantName clears it.
$tenantNamePassed = $PSBoundParameters.ContainsKey("TenantName")

$removing = $Remove -or $RemoveProfile
# Validate every input before the first Azure write.
if ($profileName -and $profileName -cnotmatch '^[a-z0-9][a-z0-9-]{0,23}\z') {
    throw "Profile names must be 1 to 24 lowercase letters, digits or hyphens and start with a letter or digit."
}
# Numbered schedule slots are shared with the existing default naming scheme.
if ($profileName -match '(^|-)[2-4]$') {
    throw "Profile names cannot be 2, 3 or 4 or end in -2, -3 or -4. These suffixes are used for additional schedule times."
}
if (($RemoveProfile -and ($Remove -or $BackupProfile -or $AuditRoleOnly)) -or ($BackupProfile -and ($Remove -or $AuditRoleOnly))) {
    throw "Use -RemoveProfile by itself to remove a profile. Use -Profile for a scheduled setup."
}
$ProfileFolders = @($ProfileFolders | ForEach-Object { if ("$_".Trim()) { "$_".Trim() } })
if (($BackupProfile -and -not $ProfileFolders.Count) -or (-not $BackupProfile -and $ProfileFolders.Count)) {
    throw "Pass -Profile and a non-empty -ProfileFolders list together."
}

if ($TenantId -notmatch '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$') {
    throw "'$TenantId' is not a tenant id. Pass the tenant (directory) id GUID."
}
if ($StorageAccountName -notmatch '^[a-z0-9]{3,24}$') {
    throw "Storage account name '$StorageAccountName' is invalid: use 3 to 24 lower case letters and digits."
}
if ($secondaryContainerPassed -and -not $SecondaryStorageAccountId) {
    throw "Pass -SecondaryStorageAccountId when choosing -SecondaryContainerName."
}
if ($secondaryPassed -and ($removing -or $AuditRoleOnly -or $BackupProfile)) {
    throw "Set the secondary target in a normal setup run, without -Profile. It applies to every backup of the tenant."
}
if (-not $secondaryContainerPassed) { $SecondaryContainerName = $backupContainer }
$storageIdPattern = '^(/subscriptions/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})/resourceGroups/([\w.()-]+))/providers/Microsoft\.Storage/storageAccounts/([a-z0-9]{3,24})'
$containerPattern = '[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]'
$secondaryTarget = $null
$savedTarget = $null
if ($SecondaryStorageAccountId) {
    if ($SecondaryStorageAccountId -notmatch "$storageIdPattern\z") {
        throw "Pass -SecondaryStorageAccountId as the full ARM resource ID of the storage account."
    }
    $secondaryTarget = @{ GroupScope = $Matches[1]; Subscription = $Matches[2]; Group = $Matches[3]; Account = $Matches[4].ToLowerInvariant() }
    if ($secondaryTarget.Account -eq $StorageAccountName) { throw "Choose a different storage account for the second copy." }
    if ($SecondaryContainerName -cnotmatch "^$containerPattern\z") { throw "Pass a valid Azure blob container name for -SecondaryContainerName." }
    $secondaryTarget.Container = $SecondaryContainerName
    $secondaryTarget.Scope = "$SecondaryStorageAccountId/blobServices/default/containers/$SecondaryContainerName"
}
$selectedTimes = if ($PSBoundParameters.ContainsKey("Times")) { $Times } else { $Time }
$selectedTimes = @($selectedTimes | Sort-Object -Unique)
foreach ($selectedTime in $selectedTimes) {
    if ($selectedTime -notmatch '^([01]\d|2[0-3]):[0-5]\d$') {
        throw "Time '$selectedTime' is invalid: use HH:mm, for example 02:00."
    }
}
if ($Frequency -eq "Hourly" -and $selectedTimes.Count -ne 1) {
    throw "Choose one starting time for an hourly schedule."
}
$Time = $selectedTimes[0]
$selectedDays = if ($PSBoundParameters.ContainsKey("WeekDays")) { $WeekDays } else { $WeekDay }
$selectedDays = @($selectedDays | Sort-Object { [int]$_ } -Unique)
$WeekDay = $selectedDays[0]
try { $tz = [TimeZoneInfo]::FindSystemTimeZoneById($TimeZone) }
catch { throw "Choose a recognized time zone, such as Europe/Berlin." }
if ($AlertEmail -and $AlertEmail -notmatch "^[^@\s]+@[^@\s]+$") {
    throw "-AlertEmail '$AlertEmail' is not an email address."
}
if ($AlertEmail -and $NoFailureAlert) {
    throw "-AlertEmail and -NoFailureAlert contradict each other. Pass only one of them."
}
if (-not $removing -and -not $AuditRoleOnly -and -not $AlertEmail -and -not $NoFailureAlert) {
    throw "Decide how failed cloud backups will be noticed before anything is created: pass -AlertEmail <address> to create an Azure Monitor failure alert, or -NoFailureAlert to explicitly accept that failed runs are only visible in the Automation job list and in TenuVault. Nothing was written."
}
if ($GrantGraphRoles -and $GraphRolesGranted) {
    throw "-GrantGraphRoles and -GraphRolesGranted contradict each other. Pass only one of them."
}
if ((-not $removing) -and -not (Test-Path $runbookPath)) {
    throw "Runbook file not found: $runbookPath. Keep this script next to the runbooks folder from the TenuVault release."
}

if ($BackupProfile) {
    $knownFolders = & {
        . $runbookPath -LibraryOnly
        (Get-TvTypes).Folder
    }
    $unknownFolders = @($ProfileFolders | Where-Object { $knownFolders -cnotcontains $_ } | Select-Object -Unique)
    if ($unknownFolders.Count) {
        throw "Unknown -ProfileFolders value(s): $($unknownFolders -join ', '). Valid folders: $($knownFolders -join ', ')."
    }
    $ProfileFolders = @($ProfileFolders | Select-Object -Unique)
}

foreach ($module in "Az.Accounts", "Az.Resources", "Az.Automation", "Az.Storage") {
    if (-not (Get-Module -ListAvailable -Name $module)) {
        Write-Host "Installing $module for the current user..."
        Install-Module $module -Scope CurrentUser -Force -AllowClobber
    }
}

if (-not (Get-AzContext)) { Connect-AzAccount | Out-Null }
if ($SubscriptionId) { Set-AzContext -Subscription $SubscriptionId | Out-Null }
$context = Get-AzContext
Write-Host "Subscription: $($context.Subscription.Name) ($($context.Subscription.Id))"

$contextTenantId = [string]$context.Tenant.Id
if ($contextTenantId.ToLowerInvariant() -ne $TenantId.ToLowerInvariant()) {
    throw "The current Az context tenant is '$(if ($contextTenantId) { $contextTenantId } else { '<empty>' })', but -TenantId is $TenantId. Run Connect-AzAccount -Tenant $TenantId (and select the right subscription), then run this script again. Nothing was written."
}

function Set-TenuVaultAutomationVariable {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$Name,
        [AllowEmptyString()][string]$Value,
        [bool]$Encrypted = $false
    )
    $existing = Get-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $Name -ErrorAction SilentlyContinue
    if ($existing) {
        if ($PSCmdlet.ShouldProcess($Name, "Update Automation variable")) {
            Set-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -Name $Name `
                -Encrypted:$Encrypted -Value $Value | Out-Null
        }
    } elseif ($PSCmdlet.ShouldProcess($Name, "Create Automation variable")) {
        New-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $Name `
            -Encrypted:$Encrypted -Value $Value | Out-Null
    }
}

function Get-TenuVaultAutomationPrincipalId {
    param([System.Management.Automation.ActionPreference]$LookupErrorAction = "SilentlyContinue")
    $resource = Get-AzResource -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
        -ResourceType "Microsoft.Automation/automationAccounts" -ErrorAction $LookupErrorAction
    if ($resource -and $resource.Identity -and $resource.Identity.PrincipalId) {
        return [string]$resource.Identity.PrincipalId
    }
    return $null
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

function Add-TenuVaultRoleAssignment {
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [Parameter(Mandatory)][string]$ObjectId,
        [Parameter(Mandatory)][string]$RoleName,
        [string]$RoleDefinitionId,
        [Parameter(Mandatory)][string]$Scope,
        [Parameter(Mandatory)][string]$Target
    )
    $existing = Get-AzRoleAssignment -ObjectId $ObjectId -RoleDefinitionName $RoleName -Scope $Scope |
        Where-Object { $_.Scope -eq $Scope }
    if ($existing) {
        Write-Host "$Target already has '$RoleName'."
    } elseif ($PSCmdlet.ShouldProcess($Scope, "Assign '$RoleName' to $Target")) {
        Write-Host "Assigning '$RoleName' to $Target..."
        # Custom role names do not reliably resolve in New-AzRoleAssignment; use a known id
        # directly so a just-created role does not depend on a second name lookup.
        if ($RoleDefinitionId) {
            New-AzRoleAssignment -ObjectId $ObjectId -RoleDefinitionId $RoleDefinitionId -Scope $Scope | Out-Null
        } else {
            $definition = Get-AzRoleDefinition -Name $RoleName -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($definition) {
                New-AzRoleAssignment -ObjectId $ObjectId -RoleDefinitionId $definition.Id -Scope $Scope | Out-Null
            } else {
                New-AzRoleAssignment -ObjectId $ObjectId -RoleDefinitionName $RoleName -Scope $Scope | Out-Null
            }
        }
    }
}

# Every variable of the Automation account, name to value, from one complete list (the cmdlet
# follows every page). Error is set when the list failed, and then no variable may be called
# absent. A lookup by name cannot decide that: Az.Automation reports any failed read of one
# variable (403, 500, not only 404) as ResourceNotFoundException.
function Get-TenuVaultAutomationVariables {
    try {
        $all = @(Get-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -ErrorAction Stop)
    } catch {
        return @{ Variables = @{}; Error = $_.Exception.Message }
    }
    $variables = @{}
    foreach ($variable in $all) { if ($variable -and $variable.Name) { $variables[[string]$variable.Name] = $variable.Value } }
    return @{ Variables = $variables; Error = $null }
}

# The Key Vault of a setup before runbook 1.2.0: the one this tenant's old variable names, and
# any kv-tenuvault-* vault in the Automation resource group, where those setups created it.
function Get-TenuVaultLegacyKeyVaults {
    $names = [System.Collections.Generic.List[string]]::new()
    $listed = Get-TenuVaultAutomationVariables
    $value = "$($listed.Variables[$legacyKeyVaultVariable])".Trim('"')
    if ($value) { $names.Add($value) }
    $vaults = Get-AzResource -ResourceGroupName $ResourceGroupName -ResourceType "Microsoft.KeyVault/vaults" -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "kv-tenuvault-*" }
    foreach ($vault in @($vaults)) { if ($vault -and -not $names.Contains($vault.Name)) { $names.Add($vault.Name) } }
    return @($names)
}

# Whether a failed Az lookup means the resource does not exist. Only that counts as absent; an
# auth, transport or service error leaves the state unknown. Az.Automation keeps the status for
# schedules and job schedules, but not for variables, so variables are never decided by this.
function Test-TenuVaultNotFound {
    param([Parameter(Mandatory)][System.Management.Automation.ErrorRecord]$ErrorRecord)
    for ($exception = $ErrorRecord.Exception; $exception; $exception = $exception.InnerException) {
        if ($exception.GetType().Name -eq "ResourceNotFoundException") { return $true }
        if ($exception.StatusCode -eq 404 -or $exception.Status -eq 404 -or $exception.HttpStatus -eq 404 -or
            $exception.RequestInformation.HttpStatusCode -eq 404) { return $true }
        $response = $exception.PSObject.Properties["Response"]
        if ($response -and $response.Value -and [int]$response.Value.StatusCode -eq 404) { return $true }
    }
    return $false
}

function Get-TenuVaultSetupResource {
    param([string]$Description, [scriptblock]$Lookup, [switch]$AllowNotFound)
    try {
        & $Lookup
    } catch {
        if ($AllowNotFound -and (Test-TenuVaultNotFound $_)) { return }
        throw "Could not read ${Description}. Run Connect-AzAccount -Tenant $TenantId, select the intended subscription, and retry. Nothing was written. Azure error: $($_.Exception.Message)"
    }
}

# The tenant keys whose TenuVaultKeyVault variable is still in this Automation account, or
# Error when the variables could not be listed.
function Get-TenuVaultKeyVaultUsers {
    $listed = Get-TenuVaultAutomationVariables
    if ($listed.Error) { return @{ Keys = @(); Error = $listed.Error } }
    $keys = @($listed.Variables.Keys | Where-Object { $_ -like "TenuVaultKeyVault-*" } | ForEach-Object { $_.Substring("TenuVaultKeyVault-".Length) } | Sort-Object -Unique)
    return @{ Keys = $keys; Error = $null }
}

# $KeptBecause names why the vault may still be read (the runbook was not verified as plain, or
# this tenant's setup was not verified as removed). Without it, deletion advice is given only
# when no tenant in this Automation account still has a TenuVaultKeyVault variable.
function Write-TenuVaultLegacyKeyVaultNote {
    param([string[]]$Names, [string]$KeptBecause)
    if (-not $Names) { return }
    if (-not $KeptBecause) {
        $users = Get-TenuVaultKeyVaultUsers
        if ($users.Error) {
            $KeptBecause = "the variables of Automation account '$AutomationAccountName' could not be read to check which setups still use it ($($users.Error))"
        } elseif ($users.Keys.Count) {
            $KeptBecause = "tenant key(s) $($users.Keys -join ', ') in Automation account '$AutomationAccountName' still have a TenuVaultKeyVault variable; run this script for those tenants too"
        }
    }
    Write-Host ""
    if ($KeptBecause) {
        Write-Host "Keep Key Vault $($Names -join ', '): $KeptBecause, so a setup may still read it." -ForegroundColor Yellow
        Write-Host "Run this script again to finish; it reports when this setup no longer needs the vault." -ForegroundColor Yellow
        return
    }
    Write-Host "This setup no longer needs Key Vault $($Names -join ', ') from an earlier setup, and no tenant in"
    Write-Host "Automation account '$AutomationAccountName' still has a TenuVaultKeyVault variable. Delete the vault once no"
    Write-Host "TenuVault setup in this or any other Automation account still has a TenuVaultKeyVault variable, in the"
    Write-Host "portal or with Remove-AzKeyVault. Deleting it also removes its role assignments. Keep the recovery"
    Write-Host "key saved: backups made before the upgrade stay sealed with it and open in TenuVault with it."
}

# The version the published runbook carries, read back from Azure, or $null when it cannot be read.
function Get-TenuVaultPublishedRunbookVersion {
    $folder = Join-Path ([IO.Path]::GetTempPath()) "tenuvault-runbook-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    try {
        Export-AzAutomationRunbook -ResourceGroupName $ResourceGroupName -AutomationAccountName $AutomationAccountName `
            -Name $runbookName -Slot Published -OutputFolder $folder -Force -Confirm:$false -ErrorAction Stop | Out-Null
        $file = Get-ChildItem -Path $folder -Filter "*.ps1" -File | Select-Object -First 1
        if (-not $file) { return $null }
        $match = [regex]::Match((Get-Content -Raw -Path $file.FullName), '\$script:RunbookVersion = "(\d+\.\d+\.\d+)"')
        if ($match.Success) { return $match.Groups[1].Value }
        return $null
    } catch {
        Write-Host "Could not read back the published runbook: $($_.Exception.Message)"
        return $null
    } finally {
        Remove-Item -Path $folder -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# How to test the linked schedule now. TRIGGER exists from runbook $triggerRunbookVersion on: an older
# published runbook (a declined or failed publish) has no such field in the portal's Start pane.
function Write-TenuVaultTestRunHint {
    param([Parameter(Mandatory)][object]$Runbook)
    Write-Host ""
    Write-Host "Test it now instead of waiting for the first night: in the Azure portal open the"
    if ($Runbook.Version -and [version]$Runbook.Version -ge [version]$triggerRunbookVersion) {
        Write-Host "Automation account, Runbooks > $runbookName > Start, set TENANTKEY to $tenantKey and"
        Write-Host "TRIGGER to Manual, and watch the job output. The backup then appears in TenuVault under"
        Write-Host "Backup History, marked Manual; without TRIGGER it is marked Scheduled like nightly runs."
    } else {
        $why = if ($Runbook.Version) { "the published runbook is version $($Runbook.Version), older than $triggerRunbookVersion" } else { "the published runbook could not be read back as $triggerRunbookVersion or later" }
        Write-Host "Automation account, Runbooks > $runbookName > Start, set TENANTKEY to $tenantKey, and"
        Write-Host "watch the job output. The backup then appears in TenuVault under Backup History, marked"
        Write-Host "Scheduled: $why, so it has no TRIGGER to record a run started by hand."
        Write-Host "Run this script again and let it publish the runbook; then a run started with TRIGGER set"
        Write-Host "to Manual is recorded as Manual."
    }
}

# Imports and publishes the sibling runbook, then reads the published runbook back. Plain is true
# only when Azure now runs a runbook of $plainRunbookVersion or later, whatever was confirmed.
function Publish-TenuVaultRunbook {
    [CmdletBinding(SupportsShouldProcess)]
    param()
    if (-not $PSCmdlet.ShouldProcess($runbookName, "Import and publish runbook")) {
        return @{ Plain = $false; Version = $null; Reason = "the runbook import and publish was not approved" }
    }
    Write-Host "Importing runbook '$runbookName'..."
    # Approved once above: the import's own confirmation must not decide differently.
    Import-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $runbookName `
        -Path $runbookPath -Type PowerShell72 -Description "TenuVault scheduled Intune backup in Azure" -Force -Confirm:$false | Out-Null
    Publish-AzAutomationRunbook -ResourceGroupName $ResourceGroupName `
        -AutomationAccountName $AutomationAccountName -Name $runbookName | Out-Null
    $version = Get-TenuVaultPublishedRunbookVersion
    if (-not $version) { return @{ Plain = $false; Version = $null; Reason = "the published runbook could not be read back or carries no TenuVault version" } }
    if ([version]$version -lt [version]$plainRunbookVersion) {
        return @{ Plain = $false; Version = $version; Reason = "the published runbook is still version $version, older than $plainRunbookVersion" }
    }
    return @{ Plain = $true; Version = $version; Reason = $null }
}

# Drops the Key Vault variable of a setup before runbook 1.2.0, but only once the published runbook
# was read back as one that no longer reads it: an older published runbook still needs the variable.
function Remove-TenuVaultLegacyKeyVaultVariable {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory)][hashtable]$Runbook)
    $listed = Get-TenuVaultAutomationVariables
    if ($listed.Error) {
        Write-Host "Kept '$legacyKeyVaultVariable' if it exists: the Automation account's variables could not be listed ($($listed.Error)). Run this script again to finish the upgrade."
        return
    }
    if (-not $listed.Variables.ContainsKey($legacyKeyVaultVariable)) { return }
    if (-not $Runbook.Plain) {
        Write-Host "Kept '$legacyKeyVaultVariable': $($Runbook.Reason). Run this script again to finish the upgrade."
        return
    }
    if ($PSCmdlet.ShouldProcess($legacyKeyVaultVariable, "Remove Automation variable (no longer read)")) {
        Remove-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $legacyKeyVaultVariable -Confirm:$false | Out-Null
    }
}

function Get-TenuVaultRemovalVariables {
    param($Listed)
    if ($RemoveProfile) {
        return @("TenuVaultProfileFolders-$tenantKey-$RemoveProfile", "TenuVaultProfileMaxGapHours-$tenantKey-$RemoveProfile")
    }
    $profileVariables = @($Listed.Variables.Keys | Where-Object {
        $_ -like "TenuVaultProfileFolders-$tenantKey-*" -or $_ -like "TenuVaultProfileMaxGapHours-$tenantKey-*"
    })
    return @($variableNames) + $legacyKeyVaultVariable + "TenuVaultHybridWorkerGroup-$tenantKey" + $profileVariables
}

# What of this tenant's setup is still in Azure: the schedule link, the schedule and the variables.
# Left lists what exists; Unknown lists what could not be checked (any lookup error but not found).
function Get-TenuVaultTenantSetupLeft {
    param([string[]]$Names, [string]$ScheduleListError)
    $left = [System.Collections.Generic.List[string]]::new()
    $unknown = [System.Collections.Generic.List[string]]::new()
    $probe = {
        param([string]$Label, [scriptblock]$Read)
        try {
            if (& $Read) { $left.Add($Label) }
        } catch {
            if (-not (Test-TenuVaultNotFound $_)) { $unknown.Add("$Label ($($_.Exception.Message))") }
        }
    }
    if ($ScheduleListError) { $unknown.Add("profile schedules ($ScheduleListError)") }
    foreach ($name in $Names) {
        & $probe "the link of '$runbookName' to '$name'" {
            Get-AzAutomationScheduledRunbook -ResourceGroupName $ResourceGroupName -AutomationAccountName $AutomationAccountName `
                -RunbookName $runbookName -ScheduleName $name -ErrorAction Stop
        }
        & $probe "schedule '$name'" {
            Get-AzAutomationSchedule -ResourceGroupName $ResourceGroupName -AutomationAccountName $AutomationAccountName -Name $name -ErrorAction Stop
        }
    }
    # A variable is gone only when one complete list succeeded without it.
    $listed = Get-TenuVaultAutomationVariables
    foreach ($name in (Get-TenuVaultRemovalVariables $listed)) {
        if ($listed.Error) { $unknown.Add("variable '$name' ($($listed.Error))") }
        elseif ($listed.Variables.ContainsKey($name)) { $left.Add("variable '$name'") }
    }
    return @{ Left = @($left); Unknown = @($unknown) }
}

function Remove-TenuVaultSchedule {
    [CmdletBinding(SupportsShouldProcess)]
    param([string]$Name)
    try {
        $schedule = Get-AzAutomationSchedule -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $Name -ErrorAction Stop
    } catch {
        if (Test-TenuVaultNotFound $_) { return }
        throw
    }
    if ($schedule -and $PSCmdlet.ShouldProcess($Name, "Remove schedule and link")) {
        try {
            Unregister-AzAutomationScheduledRunbook -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
                -ScheduleName $Name -Force -Confirm:$false -ErrorAction Stop | Out-Null
        } catch {
            if (-not (Test-TenuVaultNotFound $_)) { throw }
        }
        Remove-AzAutomationSchedule -ResourceGroupName $ResourceGroupName `
            -AutomationAccountName $AutomationAccountName -Name $Name -Force -Confirm:$false -ErrorAction Stop | Out-Null
    }
}

function Remove-TenuVaultProfileStatus {
    [CmdletBinding(SupportsShouldProcess)]
    param()
    $blob = "cloud-backup-status-$tenantKey-$RemoveProfile.json"
    if ($PSCmdlet.ShouldProcess("$StorageAccountName/$backupContainer/$blob", "Remove backup profile status blob")) {
        try {
            $storageContext = New-AzStorageContext -StorageAccountName $StorageAccountName -UseConnectedAccount -ErrorAction Stop
            Remove-AzStorageBlob -Container $backupContainer -Blob $blob -Context $storageContext -Confirm:$false -ErrorAction Stop | Out-Null
        } catch {
            if (-not (Test-TenuVaultNotFound $_)) {
                Write-Warning "Could not remove '$blob'. Delete this blob from '$backupContainer' in storage account '$StorageAccountName' to stop late alerts for the retired profile. $($_.Exception.Message)"
            }
        }
    }
}

# -Remove: this tenant's schedule link, schedule and variables go away, then what is left is read back.
function Remove-TenuVaultCloudBackupSetup {
    [CmdletBinding(SupportsShouldProcess)]
    param()
    $account = Get-TenuVaultSetupResource "Automation account '$AutomationAccountName'" -AllowNotFound -Lookup {
        Get-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName -ErrorAction Stop
    }
    if (-not $account) {
        Write-Host "Automation account '$AutomationAccountName' was not found in '$ResourceGroupName'."
        if ($RemoveProfile) { Remove-TenuVaultProfileStatus }
        return
    }
    $removalScheduleNames = $scheduleNames
    $scheduleListError = $null
    if (-not $RemoveProfile) {
        try {
            $profileSchedules = @(Get-AzAutomationSchedule -ResourceGroupName $ResourceGroupName `
                -AutomationAccountName $AutomationAccountName -ErrorAction Stop |
                Where-Object Name -Like "$scheduleName-*" | ForEach-Object Name)
            $removalScheduleNames = @($scheduleNames + $profileSchedules | Select-Object -Unique)
        } catch {
            $scheduleListError = $_.Exception.Message
        }
        $principalId = Get-TenuVaultAutomationPrincipalId
        $legacyKeyVaults = Get-TenuVaultLegacyKeyVaults
    }
    foreach ($name in $removalScheduleNames) {
        try { Remove-TenuVaultSchedule -Name $name }
        catch { Write-Warning $_.Exception.Message }
    }
    # Which variables exist comes from the list; when it fails, every one is attempted.
    $listed = Get-TenuVaultAutomationVariables
    foreach ($name in (Get-TenuVaultRemovalVariables $listed)) {
        if (-not $listed.Error -and -not $listed.Variables.ContainsKey($name)) { continue }
        if ($PSCmdlet.ShouldProcess($name, "Remove Automation variable")) {
            try {
                Remove-AzAutomationVariable -ResourceGroupName $ResourceGroupName `
                    -AutomationAccountName $AutomationAccountName -Name $name -Confirm:$false -ErrorAction Stop | Out-Null
            } catch {
                Write-Host "Could not remove variable '$name': $($_.Exception.Message)"
            }
        }
    }
    # Read back instead of trusting the prompts: a declined or failed step leaves the setup running.
    $state = Get-TenuVaultTenantSetupLeft -Names $removalScheduleNames -ScheduleListError $scheduleListError
    if ($RemoveProfile) {
        if ($state.Left.Count -or $state.Unknown.Count) {
            Write-Warning "Removal of backup profile '$RemoveProfile' is incomplete or could not be verified: $((@($state.Left) + @($state.Unknown)) -join ', ')."
        } else {
            Write-Host "Removed the schedules, links and variables for backup profile '$RemoveProfile'."
            Remove-TenuVaultProfileStatus
        }
        return
    }
    Write-Host ""
    if ($state.Left.Count) {
        Write-Host "Cloud backups for tenant $TenantId were not fully removed. Still in place: $($state.Left -join ', ')." -ForegroundColor Yellow
        Write-Host "Run this script with -Remove again to finish."
    }
    if ($state.Unknown.Count) {
        Write-Host "The removal could not be verified. Could not check: $($state.Unknown -join '; ')." -ForegroundColor Yellow
        Write-Host "Run this script with -Remove again once Azure answers."
    }
    if (-not $state.Left.Count -and -not $state.Unknown.Count) {
        Write-Host "Cloud backup schedule and variables for tenant $TenantId removed." -ForegroundColor Green
        Write-Host "All backup profile schedules, links and variables for this tenant were also removed."
    }
    Write-Host "Left in place on purpose: Automation account '$AutomationAccountName' and runbook '$runbookName'"
    Write-Host "(other tenants may use them), storage account '$StorageAccountName' with every backup,"
    Write-Host "and the role assignments."
    Write-Host "When the Automation account is no longer used by any tenant, revoke these Graph roles"
    Write-Host "from its managed identity (Entra ID > Enterprise applications > Permissions):"
    foreach ($role in $graphRoleNames) { Write-Host "  * $role" }
    if ($principalId) { Write-Host "Managed identity object (principal) id: $principalId" }
    $keptBecause = if ($state.Left.Count) { "this tenant's cloud backup setup was not fully removed" } elseif ($state.Unknown.Count) { "the removal of this tenant's cloud backup setup could not be verified" } else { $null }
    Write-TenuVaultLegacyKeyVaultNote $legacyKeyVaults -KeptBecause $keptBecause
}

function Assert-TenuVaultAuthorizationActions {
    param(
        [Parameter(Mandatory)][string]$Scope,
        [Parameter(Mandatory)][string[]]$RequiredActions,
        [string]$RoleName = "TenuVault Backup Writer"
    )
    if (-not (Get-Command Invoke-AzRestMethod -ErrorAction SilentlyContinue)) {
        throw "Invoke-AzRestMethod is not available, so setup cannot verify role-management access in the storage resource group. Install or update Az.Accounts. Nothing was written."
    }
    $response = Invoke-AzRestMethod -Method Get -Path "$Scope/providers/Microsoft.Authorization/permissions?api-version=2015-07-01"
    $permissions = @(($response.Content | ConvertFrom-Json).value)
    $missing = @()
    foreach ($requiredAction in $RequiredActions) {
        $allowed = $false
        foreach ($permission in $permissions) {
            $granted = @($permission.actions | Where-Object { $requiredAction -like $_ }).Count -gt 0
            $denied = @($permission.notActions | Where-Object { $requiredAction -like $_ }).Count -gt 0
            if ($granted -and -not $denied) { $allowed = $true; break }
        }
        if (-not $allowed) { $missing += $requiredAction }
    }
    if ($missing) {
        throw "The signed-in account cannot manage the $RoleName role in the storage resource group ($Scope). Missing: $($missing -join ', '). Use Owner, or Contributor plus User Access Administrator, on that resource group as well as on the Automation resource group. Nothing was written."
    }
}

function Invoke-TenuVaultSecondaryContext {
    param([hashtable]$Target, [scriptblock]$Operation)
    if ($Target.Subscription -eq $context.Subscription.Id) { return & $Operation }
    try {
        Set-AzContext -Subscription $Target.Subscription -Tenant $contextTenantId -Scope Process -WhatIf:$false -Confirm:$false | Out-Null
        & $Operation
    } finally {
        Set-AzContext -Context $context -Scope Process -WhatIf:$false -Confirm:$false | Out-Null
    }
}

function Write-TenuVaultSecondaryDeleteRoleWarning {
    param([object[]]$Assignments, [string]$Scope, [string]$PrincipalId)
    # The same identity can hold this role here when the account was a primary target before.
    foreach ($assignment in @($Assignments | Where-Object { $_.RoleDefinitionName -eq $writerRoleName })) {
        Write-Warning "$writerRoleName still lets the cloud backup identity overwrite blobs in the secondary container. If nothing backs up directly to this container any more, remove it in the secondary subscription with:"
        Write-Host "Remove-AzRoleAssignment -ObjectId '$PrincipalId' -RoleDefinitionId '$($assignment.RoleDefinitionId)' -Scope '$Scope'"
    }
    if ($AllowSecondaryDeleteRole -or -not ($Assignments | Where-Object {
        $_.RoleDefinitionId -eq $secondaryDeleteRoleId -or $_.RoleDefinitionName -eq "Storage Blob Data Contributor"
    })) { return }
    Write-Warning "Storage Blob Data Contributor still lets the cloud backup identity delete blobs in the secondary container. Once the TenuVault Copy Writer role is assigned there, remove the broader grant in the secondary subscription with:"
    Write-Host "Remove-AzRoleAssignment -ObjectId '$PrincipalId' -RoleDefinitionId '$secondaryDeleteRoleId' -Scope '$Scope'"
}

function Get-TenuVaultCopyRoleName {
    param([string]$GroupScope)
    return "TenuVault Copy Writer $(Get-TenuVaultAuditGuid "$($GroupScope.ToLowerInvariant())-TenuVault Copy Writer")"
}

# The second copy survives a compromised backup identity only if that identity cannot change it, so
# this role reads and creates blobs. It can neither overwrite nor delete one.
function Get-TenuVaultCopyRole {
    param([string]$GroupScope)
    $name = Get-TenuVaultCopyRoleName $GroupScope
    $dataActions = @(
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"
    )
    $role = Get-AzRoleDefinition -Name $name -ErrorAction SilentlyContinue
    if ($role) {
        $source = if ($role.PSObject.Properties.Name -contains "Permissions" -and $role.Permissions) { @($role.Permissions) } else { @($role) }
        $management = @($source | ForEach-Object { $_.Actions } | Where-Object { $_ })
        $data = @($source | ForEach-Object { $_.DataActions } | Where-Object { $_ })
        if ($management.Count -or @(Compare-Object $dataActions $data).Count) {
            throw "The existing role '$name' allows more or less than reading and creating blobs. Review its definition before retrying."
        }
        return ([string]$role.Id).Split("/")[-1]
    }
    $definitionId = $name.Split(" ")[-1]
    $payload = @{ properties = @{
        roleName = $name
        description = "TenuVault second backup copy: reads and creates blobs. Assigned only on the secondary container."
        type = "CustomRole"
        permissions = @(@{ actions = @(); notActions = @(); dataActions = $dataActions; notDataActions = @() })
        assignableScopes = @($GroupScope)
    } } | ConvertTo-Json -Depth 8 -Compress
    $response = Invoke-AzRestMethod -Method Put -Path "$GroupScope/providers/Microsoft.Authorization/roleDefinitions/$definitionId`?api-version=2022-04-01" -Payload $payload
    if ([int]$response.StatusCode -in @(400, 403)) { return $null }
    if ([int]$response.StatusCode -notin @(200, 201)) { throw "The TenuVault Copy Writer role could not be created (Azure status $($response.StatusCode))." }
    return $definitionId
}

# The enum value of full anonymous access is 0, so compare the name.
function Test-TenuVaultPublicContainer {
    param([object]$Container)
    return [bool]($Container -and "$($Container.PublicAccess)" -notin @("", "None"))
}

# On a rerun without the secondary parameters, an identity that got no access yet, such as a new hybrid worker's.
function Add-TenuVaultSavedSecondaryAccess {
    param([hashtable]$Target, [string]$PrincipalId)
    try {
        $known = @((Get-TenuVaultCopyRoleName $Target.GroupScope).Split(" ")[-1], $secondaryDeleteRoleId)
        $assigned = Invoke-TenuVaultSecondaryContext $Target {
            @(Get-AzRoleAssignment -ObjectId $PrincipalId -Scope $Target.Scope -ErrorAction Stop |
                Where-Object { $_.Scope -eq $Target.Scope -and (([string]$_.RoleDefinitionId).Split("/")[-1] -in $known -or $_.RoleDefinitionName -eq $writerRoleName) })
        }
        if (-not $assigned) { [void](Initialize-TenuVaultSecondaryAccess $Target $PrincipalId) }
    } catch {
        Write-Warning "The backup identity '$PrincipalId' may have no access to the saved second copy, so its copies can fail: $($_.Exception.Message) Run setup again with -SecondaryStorageAccountId as someone with access to the other storage account."
    }
}

function Initialize-TenuVaultSecondaryAccess {
    [CmdletBinding(SupportsShouldProcess)]
    param([hashtable]$Target, [string]$PrincipalId)
    if (-not $PrincipalId) { return }
    if (-not $PSCmdlet.ShouldProcess($Target.Scope, "Grant the cloud backup identity access to the secondary container")) { return }
    Invoke-TenuVaultSecondaryContext $Target {
        $containerArgs = @{ ResourceGroupName = $Target.Group; StorageAccountName = $Target.Account; Name = $Target.Container }
        $container = try { Get-AzRmStorageContainer @containerArgs -ErrorAction Stop } catch {
            if (-not (Test-TenuVaultNotFound $_)) { throw }
        }
        if (Test-TenuVaultPublicContainer $container) {
            throw "The container '$($Target.Container)' in '$($Target.Account)' allows anonymous access, so anyone could read the copies. Turn that off or choose another container, then rerun setup. The secondary target was not saved."
        }
        if (-not $container) {
            New-AzRmStorageContainer @containerArgs -PublicAccess None -ErrorAction Stop | Out-Null
        }
        $roleId = Get-TenuVaultCopyRole $Target.GroupScope
        if (-not $roleId) {
            if (-not $AllowSecondaryDeleteRole) {
                throw "Azure refused to create the TenuVault Copy Writer role in '$($Target.GroupScope)'. Ask an Azure administrator to allow the role there, then rerun setup. If you accept granting overwrite and delete access on the secondary container, rerun with -AllowSecondaryDeleteRole."
            }
            $roleId = $secondaryDeleteRoleId
            Write-Warning "Azure refused to create the TenuVault Copy Writer role. -AllowSecondaryDeleteRole allows Storage Blob Data Contributor on the secondary container. This role can overwrite and delete blobs."
        }
        $effective = @(Get-AzRoleAssignment -ObjectId $PrincipalId -Scope $Target.Scope -ErrorAction Stop)
        $assignments = @($effective | Where-Object { $_.Scope -eq $Target.Scope })
        Write-TenuVaultSecondaryDeleteRoleWarning $assignments $Target.Scope $PrincipalId
        # Azure adds up inherited roles, so one above the container can undo the protection of the copies.
        foreach ($inherited in $effective | Where-Object { $_.Scope -ne $Target.Scope }) {
            Write-Warning "The cloud backup identity also has '$($inherited.RoleDefinitionName)' at $($inherited.Scope), which applies to the secondary container too. If that role can write or delete blobs, a compromised backup identity can change the copies."
        }
        if (-not ($assignments | Where-Object { ([string]$_.RoleDefinitionId).Split("/")[-1] -eq $roleId })) {
            foreach ($delay in @(2, 4, 8, 16, 0)) {
                try {
                    New-AzRoleAssignment -ObjectId $PrincipalId -ObjectType ServicePrincipal -RoleDefinitionId $roleId -Scope $Target.Scope -ErrorAction Stop | Out-Null
                    break
                } catch {
                    if (-not $delay -or $_.ToString() -notmatch 'PrincipalNotFound|RoleDefinitionDoesNotExist|RoleDefinitionNotFound|RoleDefinitionNotAssignable') { throw }
                    Start-Sleep -Seconds $delay
                }
            }
        }
    }
    return $true
}

# Check storage role-management access before the first Azure resource write. The role
# definition write is only needed when the shared writer role does not yet allow this scope.
$storageAccount = $null
if (-not $removing) {
    $storageAccount = Get-TenuVaultSetupResource "storage account '$StorageAccountName'" -AllowNotFound -Lookup {
        Get-AzStorageAccount -ResourceGroupName $ResourceGroupName -Name $StorageAccountName -ErrorAction Stop
    }
    if (-not $storageAccount) {
        $storageAccount = Get-TenuVaultSetupResource "storage accounts in the subscription" -Lookup {
            Get-AzStorageAccount -ErrorAction Stop |
                Where-Object { $_.StorageAccountName -eq $StorageAccountName } | Select-Object -First 1
        }
    }
    if (-not $storageAccount) {
        throw "Storage account '$StorageAccountName' was not found in this subscription. Create it first, for example with New-TenuVaultStorage.ps1. Nothing was written."
    }
    if ($storageAccount.PublicNetworkAccess -eq "Disabled" -or $storageAccount.NetworkRuleSet.DefaultAction -eq "Deny") {
        if ($HybridWorkerGroup) { Write-Host "Storage is firewalled. The Hybrid Runbook Worker must reach its Blob private endpoint." }
        else { Write-Warning "Azure Automation cloud jobs cannot reach firewalled storage. Set -HybridWorkerGroup to run on a worker with access." }
    }
    $policy = Get-TenuVaultSetupResource "the management policy for storage account '$StorageAccountName'" -AllowNotFound -Lookup {
        try {
            Get-AzStorageAccountManagementPolicy -ResourceGroupName $storageAccount.ResourceGroupName -StorageAccountName $StorageAccountName -ErrorAction Stop
        } catch {
            if ($_.Exception.Body.Code -ne "ManagementPolicyNotFound" -and
                $_.Exception.ErrorCode -ne "ManagementPolicyNotFound" -and
                $_.Exception.Message -notmatch '\bManagementPolicyNotFound\b') { throw }
        }
    }
    if (Test-TenuVaultBackupArchiveRisk -DefaultTier $storageAccount.AccessTier -Rules $policy.Rules) {
        Write-Warning "Archived backups cannot be read until rehydrated, which can take hours. Restore, drift and change reports that need those backups will fail. Use Hot, Cool or Cold and keep backup blobs out of Archive."
    }
    $storageGroupScope = ($storageAccount.Id -split '/providers/')[0]
    $requiredStorageActions = @("Microsoft.Authorization/roleAssignments/write")
    $existingWriterRole = Get-TenuVaultSetupResource "role definition '$writerRoleName'" -AllowNotFound -Lookup {
        Get-AzRoleDefinition -Name $writerRoleName -ErrorAction Stop
    }
    if (-not $existingWriterRole -or $existingWriterRole.AssignableScopes -notcontains $storageGroupScope) {
        $requiredStorageActions += "Microsoft.Authorization/roleDefinitions/write"
    }
    Assert-TenuVaultAuthorizationActions -Scope $storageGroupScope -RequiredActions $requiredStorageActions
}

if ($secondaryTarget) {
    $subscription = Get-AzSubscription -SubscriptionId $secondaryTarget.Subscription -TenantId $contextTenantId -ErrorAction Stop
    if (-not $subscription -or $subscription.TenantId -ne $contextTenantId) {
        throw "The secondary subscription must be accessible in the Automation account's Entra tenant. Nothing was written."
    }
    Invoke-TenuVaultSecondaryContext $secondaryTarget {
        $account = Get-AzStorageAccount -ResourceGroupName $secondaryTarget.Group -Name $secondaryTarget.Account -ErrorAction Stop
        if ($account.Id -ne $SecondaryStorageAccountId) { throw "The secondary storage account does not match its ARM resource ID." }
        if ($account.EnableHierarchicalNamespace) { throw "The secondary storage account has a hierarchical namespace (Data Lake Storage), which the second copy does not support. Choose a standard storage account. Nothing was written." }
        $requiredSecondaryActions = @("Microsoft.Authorization/roleAssignments/write")
        if (-not $AllowSecondaryDeleteRole -and -not (Get-AzRoleDefinition -Name (Get-TenuVaultCopyRoleName $secondaryTarget.GroupScope) -ErrorAction SilentlyContinue)) {
            $requiredSecondaryActions += "Microsoft.Authorization/roleDefinitions/write"
        }
        Assert-TenuVaultAuthorizationActions -Scope $secondaryTarget.GroupScope -RequiredActions $requiredSecondaryActions -RoleName "TenuVault Copy Writer"
    }
} elseif (-not $secondaryPassed -and -not $removing -and -not $AuditRoleOnly) {
    # The former secondary account can become the primary one after a loss. It cannot be its own second copy.
    # When the variables cannot be listed now, the check at the end of setup finds it.
    $listed = Get-TenuVaultAutomationVariables
    $savedSecondary = $listed.Variables[$secondaryVariable]
    if ($savedSecondary -match "$storageIdPattern/blobServices/default/containers/($containerPattern)\z") {
        $savedTarget = @{ GroupScope = $Matches[1]; Subscription = $Matches[2]; Group = $Matches[3]; Account = $Matches[4].ToLowerInvariant(); Container = $Matches[5]; Scope = $savedSecondary }
        if ($savedTarget.Account -eq $StorageAccountName) {
            throw "The saved second copy goes to '$StorageAccountName', which would now be the primary storage account. Pass -SecondaryStorageAccountId with another account, or -SecondaryStorageAccountId '' to turn the second copy off. Nothing was written."
        }
        # The person who runs setup again may have no access to the other subscription. That is no reason to stop.
        # Each read stands alone, so one that is refused does not hide what the other one finds.
        $savedContainer = try {
            Invoke-TenuVaultSecondaryContext $savedTarget { Get-AzRmStorageContainer -ResourceGroupName $savedTarget.Group -StorageAccountName $savedTarget.Account -Name $savedTarget.Container -ErrorAction Stop }
        } catch { Write-Warning "The container of the saved second copy could not be checked: $($_.Exception.Message)" }
        $savedAccount = try {
            Invoke-TenuVaultSecondaryContext $savedTarget { Get-AzStorageAccount -ResourceGroupName $savedTarget.Group -Name $savedTarget.Account -ErrorAction Stop }
        } catch { Write-Warning "The storage account of the saved second copy could not be checked: $($_.Exception.Message)" }
        if (Test-TenuVaultPublicContainer $savedContainer) {
            throw "The container '$($savedTarget.Container)' of the second copy in '$($savedTarget.Account)' allows anonymous access, so anyone could read the copies. Turn that off, or pass -SecondaryStorageAccountId with another account or '' to turn the second copy off. Nothing was written."
        }
        if ($savedAccount.EnableHierarchicalNamespace) { throw "The storage account of the second copy has a hierarchical namespace (Data Lake Storage), which the second copy does not support. Pass -SecondaryStorageAccountId with a standard account, or '' to turn the second copy off. Nothing was written." }
    }
}
if (($secondaryTarget -or $savedTarget) -and $storageAccount.EnableHierarchicalNamespace) {
    throw "The primary storage account has a hierarchical namespace (Data Lake Storage), which the second copy does not support. Use a standard account, or pass -SecondaryStorageAccountId '' to turn the second copy off. Nothing was written."
}

# ---------------------------------------------------------------------------
# Remove mode: this tenant's schedule link, schedule and variables go away. The
# account, roles and backups stay, because another tenant may use them.
# ---------------------------------------------------------------------------

if ($removing) {
    Remove-TenuVaultCloudBackupSetup
    return
}

# ---------------------------------------------------------------------------
# Resource group and Automation account
# ---------------------------------------------------------------------------

# The named lookup can replace Azure failures with a generic missing-group error.
$resourceGroup = Get-TenuVaultSetupResource "resource group '$ResourceGroupName'" -Lookup {
    Get-AzResourceGroup -ErrorAction Stop | Where-Object ResourceGroupName -eq $ResourceGroupName
}
$automationAccount = if ($resourceGroup) {
    Get-TenuVaultSetupResource "Automation account '$AutomationAccountName'" -AllowNotFound -Lookup {
        Get-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName -ErrorAction Stop
    }
}
$existingPrincipalId = if ($automationAccount) {
    Get-TenuVaultSetupResource "the managed identity for Automation account '$AutomationAccountName'" -AllowNotFound -Lookup {
        Get-TenuVaultAutomationPrincipalId -LookupErrorAction Stop
    }
}
if (-not $resourceGroup) {
    if (-not $Location) { throw "Resource group '$ResourceGroupName' does not exist. Pass -Location to create it, for example -Location westeurope." }
    Write-Host "Creating resource group '$ResourceGroupName' in $Location..."
    if ($PSCmdlet.ShouldProcess($ResourceGroupName, "Create resource group")) {
        $resourceGroup = New-AzResourceGroup -Name $ResourceGroupName -Location $Location
    }
}
if (-not $resourceGroup) {
    Write-Host "What if: nothing was created. Run again without -WhatIf."
    return
}
if (-not $Location) { $Location = $resourceGroup.Location }

if (-not $automationAccount) {
    Write-Host "Creating Automation account '$AutomationAccountName' in $Location with a system assigned identity..."
    if ($PSCmdlet.ShouldProcess($AutomationAccountName, "Create Automation account with system assigned identity")) {
        try {
            $automationAccount = New-AzAutomationAccount -ResourceGroupName $ResourceGroupName `
                -Name $AutomationAccountName -Location $Location -AssignSystemIdentity
        } catch {
            if ($_.Exception.Message -match "Conflict") {
                throw "Azure refused to create Automation account '$AutomationAccountName' in $Location with a Conflict. The usual cause is the regional Automation account quota (as low as 2 accounts per region on many subscription types) or the name already being taken in that region. Run the script again with another -Location or another -AutomationAccountName. Original error: $($_.Exception.Message)"
            }
            throw
        }
    }
} else {
    Write-Host "Automation account '$AutomationAccountName' already exists; checking its identity..."
    if (-not $existingPrincipalId) {
        if ($PSCmdlet.ShouldProcess($AutomationAccountName, "Assign system assigned identity")) {
            Set-AzAutomationAccount -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
                -AssignSystemIdentity | Out-Null
        }
    }
}
if (-not $automationAccount) {
    Write-Host "What if: nothing was changed. Run again without -WhatIf."
    return
}

$principalId = Get-TenuVaultAutomationPrincipalId
$deadline = [DateTime]::UtcNow.AddMinutes(5)
while (-not $principalId -and [DateTime]::UtcNow -lt $deadline -and -not $WhatIfPreference) {
    Start-Sleep -Seconds 10
    $principalId = Get-TenuVaultAutomationPrincipalId
}
if (-not $principalId -and -not $WhatIfPreference) {
    throw "The system assigned identity of '$AutomationAccountName' did not appear within five minutes. Run the script again."
}
$backupPrincipalIds = @(@($principalId, [string]$GrantToPrincipalId) | Where-Object { $_ } | Select-Object -Unique)
if ($GrantToPrincipalId -and [string]$GrantToPrincipalId -ne $principalId) {
    Write-Host "Also granting backup access to managed identity $GrantToPrincipalId."
}
if ($principalId) { Write-Host "Managed identity object (principal) id: $principalId" }

# ---------------------------------------------------------------------------
# Storage: container and the container scoped writer role (no delete)
# ---------------------------------------------------------------------------

$storageContext = New-AzStorageContext -StorageAccountName $StorageAccountName -UseConnectedAccount
$container = Get-AzStorageContainer -Name $backupContainer -Context $storageContext -ErrorAction SilentlyContinue
if (-not $container) {
    Write-Host "Creating container '$backupContainer'..."
    if ($PSCmdlet.ShouldProcess($backupContainer, "Create storage container")) {
        New-AzStorageContainer -Name $backupContainer -Context $storageContext -Permission Off | Out-Null
    }
}
$stateContainer = Get-AzStorageContainer -Name $outcomeContainer -Context $storageContext -ErrorAction SilentlyContinue
if (-not $stateContainer) {
    Write-Host "Creating container '$outcomeContainer' for backup results the notification watcher alerts on..."
    if ($PSCmdlet.ShouldProcess($outcomeContainer, "Create storage container")) {
        New-AzStorageContainer -Name $outcomeContainer -Context $storageContext -Permission Off | Out-Null
    }
}

function Initialize-TenuVaultAuditAccess {
    param([string]$TargetPrincipalId = $principalId)
    try {
        if (-not (Get-AzStorageContainer -Name $auditContainer -Context $storageContext -ErrorAction SilentlyContinue)) {
            if ($PSCmdlet.ShouldProcess($auditContainer, "Create private audit storage container")) {
                New-AzStorageContainer -Name $auditContainer -Context $storageContext -Permission Off | Out-Null
            }
        }
        if ($TargetPrincipalId) {
            $auditRole = Get-TenuVaultAuditRole $storageGroupScope
            if ($auditRole) {
                $auditAssignmentScope = "$($storageAccount.Id)/blobServices/default/containers/$auditContainer"
                $roleId = ([string]$auditRole.Id).Split("/")[-1]
                $existing = Get-AzRoleAssignment -ObjectId $TargetPrincipalId -RoleDefinitionId $roleId -Scope $auditAssignmentScope |
                    Where-Object { $_.Scope -eq $auditAssignmentScope }
                if (-not $existing -and $PSCmdlet.ShouldProcess($auditAssignmentScope, "Assign the create-only audit role to the managed identity")) {
                    # ARM deploys both accounts in the same group and uses the relative container scope.
                    # Keep the principal-specific key for shared storage in another resource group.
                    $assignmentKey = if ($TargetPrincipalId -eq $principalId -and ($storageGroupScope -split '/')[-1] -eq $ResourceGroupName) {
                        $relativeScope = $auditAssignmentScope.Substring($storageGroupScope.Length + "/providers/".Length).ToLowerInvariant()
                        "$relativeScope-$($AutomationAccountName.ToLowerInvariant())-$($auditRole.Name)"
                    } else { "$auditAssignmentScope-$TargetPrincipalId-$roleId".ToLowerInvariant() }
                    $assignmentId = Get-TenuVaultAuditGuid $assignmentKey
                    $payload = @{ properties = @{
                        principalId = $TargetPrincipalId; principalType = "ServicePrincipal"
                        roleDefinitionId = "$storageGroupScope/providers/Microsoft.Authorization/roleDefinitions/$roleId"
                    } } | ConvertTo-Json -Depth 5 -Compress
                    $response = Invoke-AzRestMethod -Method Put -Path "$auditAssignmentScope/providers/Microsoft.Authorization/roleAssignments/$assignmentId`?api-version=2022-04-01" -Payload $payload
                    if ([int]$response.StatusCode -notin @(200, 201)) { throw "The audit role could not be assigned (Azure status $($response.StatusCode))." }
                }
            }
            # Azure RBAC is additive, including inherited grants. Report grants above or alongside
            # the assignments setup manages so the operator can check their effective permissions.
            $backupScope = "$($storageAccount.Id)/blobServices/default/containers/$backupContainer"
            $auditScope = "$($storageAccount.Id)/blobServices/default/containers/$auditContainer"
            foreach ($assignment in @(Get-AzRoleAssignment -ObjectId $TargetPrincipalId -Scope $auditScope -ErrorAction SilentlyContinue) +
                @(Get-AzRoleAssignment -ObjectId $TargetPrincipalId -Scope $backupScope -ErrorAction SilentlyContinue)) {
                if (($assignment.Scope -eq $auditScope -and $assignment.RoleDefinitionName -eq $auditRole.Name) -or
                    ($assignment.Scope -eq $backupScope -and $assignment.RoleDefinitionName -eq $writerRoleName)) { continue }
                Write-Warning -WarningAction Continue "The managed identity also has '$($assignment.RoleDefinitionName)' at $($assignment.Scope). Check its effective backup and audit access."
            }
        }
    } catch {
        Write-Warning -WarningAction Continue "Could not provision cloud backup audit access: $($_.Exception.Message)"
        Write-Warning -WarningAction Continue "Ask an Azure administrator to create the private '$auditContainer' container in '$StorageAccountName', create the TenuVault Audit Writer custom role with only the blobs/read and blobs/add/action data actions and assignable scope '$storageGroupScope', and assign it to the Automation account '$AutomationAccountName' managed identity at the audit container scope. See https://docs.tenuvault.com/backups/cloud/#audit-events-and-replay for the audit-only deployment option."
    }
}

if ($AuditRoleOnly) {
    foreach ($targetPrincipal in $backupPrincipalIds) { Initialize-TenuVaultAuditAccess $targetPrincipal }
    return
}

# Read and write without delete on the backup and result containers of the primary account.
function Grant-TenuVaultPrimaryAccess {
    if (-not $principalId) { return }
    # The container assignment lives under the storage account, which may be in another
    # resource group than the Automation account. The role must be assignable there.
    $groupScope = $storageGroupScope
    $dataActions = @(
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
        "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"
    )
    $role = Get-AzRoleDefinition -Name $writerRoleName -ErrorAction SilentlyContinue
    if (-not $role) {
        Write-Host "Creating the custom role '$writerRoleName' (read and write blobs, no delete)..."
        if ($PSCmdlet.ShouldProcess($groupScope, "Create custom role $writerRoleName")) {
            $definition = [Microsoft.Azure.Commands.Resources.Models.Authorization.PSRoleDefinition]::new()
            $definition.Name = $writerRoleName
            $definition.Description = "TenuVault Backup Writer: writes backups. Cannot delete blobs, blob versions or containers."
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
        if ($extra) { throw "The existing role '$writerRoleName' allows more than writing backups ($($extra -join ', ')). Remove those permissions or delete the role, then run the script again." }
        if ($role.AssignableScopes -notcontains $groupScope -and $PSCmdlet.ShouldProcess($writerRoleName, "Allow assignments in $groupScope")) {
            $role.AssignableScopes.Add($groupScope)
            $role = Set-AzRoleDefinition -Role $role
        }
    }
    if ($role) {
        foreach ($targetPrincipal in $backupPrincipalIds) {
            Add-TenuVaultRoleAssignment -ObjectId $targetPrincipal -RoleName $writerRoleName `
                -RoleDefinitionId ([string]$role.Id) `
                -Scope "$($storageAccount.Id)/blobServices/default/containers/$backupContainer" -Target "the cloud backup identity"
            # Write only there too: the runbook can add result notes but not delete or read others away.
            Add-TenuVaultRoleAssignment -ObjectId $targetPrincipal -RoleName $writerRoleName `
                -RoleDefinitionId ([string]$role.Id) `
                -Scope "$($storageAccount.Id)/blobServices/default/containers/$outcomeContainer" -Target "the cloud backup identity (result notes)"
        }
    }
}
# With a new second copy this waits until its target is saved: the former secondary account can become the
# primary one, and a refused target must not leave copies there that the backup identity can overwrite.
if (-not $secondaryPassed) { Grant-TenuVaultPrimaryAccess }

# ---------------------------------------------------------------------------
# Runbook import and publish. A rerun is the upgrade path.
# ---------------------------------------------------------------------------

$runbook = Publish-TenuVaultRunbook

Write-Host "Writing Automation variables for this tenant (suffix -$tenantKey)..."
Set-TenuVaultAutomationVariable -Name "TenuVaultTenantId-$tenantKey" -Value $TenantId
# The copy runs as whichever identity supplies the token, so each one gets access.
$secondaryReady = $false
if ($secondaryTarget) {
    $granted = @($backupPrincipalIds | Where-Object { $_ } | ForEach-Object { [bool](Initialize-TenuVaultSecondaryAccess $secondaryTarget $_) })
    $secondaryReady = $granted.Count -gt 0 -and $granted -notcontains $false
    if (-not $secondaryReady -and -not $WhatIfPreference) {
        Write-Warning "The second copy was not saved, because not every backup identity got access to its container. Run setup again to finish it."
    }
}
if ($savedTarget) { foreach ($targetPrincipal in @($backupPrincipalIds | Where-Object { $_ })) { Add-TenuVaultSavedSecondaryAccess $savedTarget $targetPrincipal } }
if ($secondaryPassed -and (-not $secondaryTarget -or $secondaryReady)) {
    if ($secondaryTarget -and (-not $runbook.Version -or [version]$runbook.Version -lt [version]$secondaryRunbookVersion)) {
        throw "The published runbook could not be verified as version $secondaryRunbookVersion or later. The secondary target was not saved."
    }
    Set-TenuVaultAutomationVariable -Name $secondaryVariable -Value $(if ($secondaryTarget) { $secondaryTarget.Scope } else { "off" })
}
# After the second copy, which can stop setup: a former secondary account must not become the primary one
# while it is still the saved target of the second copy.
if ($secondaryPassed) {
    if (-not $WhatIfPreference) {
        # Read back, because a grant or the change of the variable can also be declined.
        $settled = Get-TenuVaultAutomationVariables
        if ($settled.Error) { throw "The saved second copy could not be read back, so the primary storage account was not changed. Run setup again to finish it." }
        if ($settled.Variables[$secondaryVariable] -match "/storageAccounts/$StorageAccountName/") {
            throw "The saved second copy still goes to '$StorageAccountName', which would now be the primary storage account, so the primary storage account was not changed. Run setup again and accept the change of the second copy."
        }
    }
    Grant-TenuVaultPrimaryAccess
}
Set-TenuVaultAutomationVariable -Name "TenuVaultStorageAccount-$tenantKey" -Value $StorageAccountName
if (-not $BackupProfile -or $PSBoundParameters.ContainsKey("Scope")) { Set-TenuVaultAutomationVariable -Name "TenuVaultScope-$tenantKey" -Value $Scope }
if (-not $BackupProfile -or $PSBoundParameters.ContainsKey("ExcludedFolders")) { Set-TenuVaultAutomationVariable -Name "TenuVaultExcludedFolders-$tenantKey" -Value $ExcludedFolders }
if (-not $BackupProfile -or $IncludeDeviceCategories -or -not (Get-AzAutomationVariable -ResourceGroupName $ResourceGroupName -AutomationAccountName $AutomationAccountName -Name "TenuVaultAppOnlyExcluded-$tenantKey" -ErrorAction SilentlyContinue)) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultAppOnlyExcluded-$tenantKey" -Value $appOnlyExcluded
}
if ($BackupProfile) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultProfileFolders-$tenantKey-$BackupProfile" -Value ($ProfileFolders -join ",")
    Set-TenuVaultAutomationVariable -Name "TenuVaultProfileMaxGapHours-$tenantKey-$BackupProfile" -Value ([string](Get-TenuVaultProfileMaxGapHours -ScheduleFrequency $Frequency -Hours $IntervalHours -ClockTimes $selectedTimes -Days $selectedDays))
}
if ($HybridWorkerGroup) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultHybridWorkerGroup-$tenantKey" -Value $HybridWorkerGroup
    Write-Host "The backup worker needs PowerShell 7.2 and network access to the Blob private endpoint, login.microsoftonline.com and graph.microsoft.com."
    Write-Host "The runbook uses IDENTITY_ENDPOINT when provided, otherwise the worker's managed identity endpoint (IMDS). Grant the Graph roles and storage roles to the identity that supplies the token. Use -GrantToPrincipalId for the worker identity when it supplies the token."
}
if ($PSBoundParameters.ContainsKey("IncludeCloudPki")) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultIncludeCloudPki-$tenantKey" -Value $(if ($IncludeCloudPki) { "true" } else { "false" })
}
if ($PSBoundParameters.ContainsKey("IncludeWindows365")) {
    Set-TenuVaultAutomationVariable -Name "TenuVaultIncludeWindows365-$tenantKey" -Value $(if ($IncludeWindows365) { "true" } else { "false" })
}
if ($PSBoundParameters.ContainsKey("ArchiveIntuneAudit")) {
    if (-not $ArchiveIntuneAudit) { Set-TenuVaultAutomationVariable -Name "TenuVaultArchiveIntuneAudit-$tenantKey" -Value "false" }
    elseif ($runbook.Version -and [version]$runbook.Version -ge [version]$archiveRunbookVersion) { Set-TenuVaultAutomationVariable -Name "TenuVaultArchiveIntuneAudit-$tenantKey" -Value "true" }
    # An older runbook ignores the setting, so nobody would notice that nothing is archived.
    elseif (-not $WhatIfPreference) { Write-Warning "The published runbook could not be verified as version $archiveRunbookVersion or later, so the setting for archiving the Intune audit log was left as it was. Publish the runbook, then run setup again with -ArchiveIntuneAudit." }
}
if ($changeReportPassed) { Set-TenuVaultAutomationVariable -Name "TenuVaultChangeReport-$tenantKey" -Value $ChangeReport.ToLowerInvariant() }
if ($tenantNamePassed) {
    # Cleared to the tenant id, never to an empty value, which the runbook would skip for an
    # unscoped TenuVaultTenantName variable. At most 200 characters, like the app passes it.
    $savedName = if ("$TenantName".Trim()) { "$TenantName".Trim() } else { $TenantId }
    if ($savedName.Length -gt 200) {
        # Never cut between the two halves of a surrogate pair.
        $cut = if ([char]::IsHighSurrogate($savedName[199])) { 199 } else { 200 }
        $savedName = $savedName.Substring(0, $cut).TrimEnd()
    }
    Set-TenuVaultAutomationVariable -Name "TenuVaultTenantName-$tenantKey" -Value $savedName
}
if ($changeReportActorsPassed) { Set-TenuVaultAutomationVariable -Name "TenuVaultChangeReportActors-$tenantKey" -Value $(if ($ChangeReportWithoutActors) { "false" } else { "true" }) }

# Upgrade from a setup before runbook 1.2.0: name the old Key Vault, then drop its variable once
# the published runbook was read back as one that no longer reads it.
$legacyKeyVaults = Get-TenuVaultLegacyKeyVaults
Remove-TenuVaultLegacyKeyVaultVariable -Runbook $runbook

# ---------------------------------------------------------------------------
# Failure alert, before the schedule is linked (same rule as the watcher).
# ---------------------------------------------------------------------------

$alertStatus = $null
if ($NoFailureAlert) { $alertStatus = "disabled by -NoFailureAlert (no Azure Monitor alert will fire)" }
if ($AlertEmail) {
    $actionGroupName = "ag-tenuvault-cloudbackup"
    $metricAlertName = "TenuVault cloud backup failed jobs"
    if (-not (Get-Command Invoke-AzRestMethod -ErrorAction SilentlyContinue)) {
        throw "Invoke-AzRestMethod is not available, so the failure alert for $AlertEmail cannot be created. Install or update Az.Accounts, or pass -NoFailureAlert. The schedule was not linked."
    }
    if ($WhatIfPreference) {
        $alertStatus = "would be created for $AlertEmail (WhatIf: no changes were made)"
    } elseif ($PSCmdlet.ShouldProcess($metricAlertName, "Create failure alert for $AlertEmail")) {
        try {
            $aaResource = Get-AzResource -ResourceGroupName $ResourceGroupName -Name $AutomationAccountName `
                -ResourceType "Microsoft.Automation/automationAccounts" -ErrorAction Stop
            $actionGroupId = "/subscriptions/$($context.Subscription.Id)/resourceGroups/$ResourceGroupName/providers/microsoft.insights/actionGroups/$actionGroupName"
            $actionGroupPayload = @{
                location = "Global"
                properties = @{
                    groupShortName = "tenuvault"
                    enabled = $true
                    emailReceivers = @(@{ name = "TenuVaultAdmins"; emailAddress = $AlertEmail; useCommonAlertSchema = $true })
                }
            } | ConvertTo-Json -Depth 10
            $response = Invoke-AzRestMethod -Method Put -Path "$actionGroupId`?api-version=2023-01-01" -Payload $actionGroupPayload
            if ([int]$response.StatusCode -notin @(200, 201)) { throw "The action group could not be created (Azure status $($response.StatusCode))." }
            $metricAlertPayload = @{
                location = "global"
                properties = @{
                    description = "TenuVault cloud backup Automation jobs are failing."
                    severity = 3
                    enabled = $true
                    scopes = @($aaResource.ResourceId)
                    evaluationFrequency = "PT15M"
                    windowSize = "PT1H"
                    targetResourceType = "Microsoft.Automation/automationAccounts"
                    targetResourceRegion = $Location
                    criteria = @{
                        "odata.type" = "Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria"
                        allOf = @(@{
                            name = "FailedJobs"; metricName = "TotalJob"
                            metricNamespace = "Microsoft.Automation/automationAccounts"
                            operator = "GreaterThan"; threshold = 0; timeAggregation = "Total"
                            dimensions = @(@{ name = "Status"; operator = "Include"; values = @("Failed") })
                            criterionType = "StaticThresholdCriterion"
                        })
                    }
                    actions = @(@{ actionGroupId = $actionGroupId })
                }
            } | ConvertTo-Json -Depth 12
            $metricAlertId = "/subscriptions/$($context.Subscription.Id)/resourceGroups/$ResourceGroupName/providers/microsoft.insights/metricAlerts/$([uri]::EscapeDataString($metricAlertName))"
            $response = Invoke-AzRestMethod -Method Put -Path "$metricAlertId`?api-version=2018-03-01" -Payload $metricAlertPayload
            if ([int]$response.StatusCode -notin @(200, 201)) { throw "The metric alert could not be created (Azure status $($response.StatusCode))." }
            $alertStatus = "action group '$actionGroupName' and metric alert '$metricAlertName' in place for $AlertEmail"
        } catch {
            throw "Creating the failure alert for $AlertEmail failed, so the schedule was not linked. Fix the cause and run this script again, or pass -NoFailureAlert. Cause: $($_.Exception.Message)"
        }
    }
}

# ---------------------------------------------------------------------------
# Graph application roles, the part Azure RBAC cannot grant. Without them the
# schedule stays unlinked, because every run would fail the same way.
# ---------------------------------------------------------------------------

$consentReceipts = @()
if ($GrantGraphRoles) {
    if (-not $principalId) { throw "Cannot grant Graph roles: the managed identity principal id is unknown." }
    if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
        Write-Host "Installing Microsoft.Graph.Authentication for the current user..."
        Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber
    }
    Import-Module Microsoft.Graph.Authentication
    Connect-MgGraph -Scopes "AppRoleAssignment.ReadWrite.All", "Application.Read.All" -TenantId $TenantId -NoWelcome
    $mgContext = Get-MgContext
    $graphSpUri = "https://graph.microsoft.com/v1.0/servicePrincipals?%24filter=$([uri]::EscapeDataString("appId eq '00000003-0000-0000-c000-000000000000'"))"
    $graphSp = @((Invoke-MgGraphRequest -Method Get -Uri $graphSpUri).value) | Select-Object -First 1
    if (-not $graphSp) { throw "The Microsoft Graph service principal was not found in tenant $TenantId." }
    $consentReceipts = foreach ($targetPrincipal in $backupPrincipalIds) {
        $assignmentsUri = "https://graph.microsoft.com/v1.0/servicePrincipals/$targetPrincipal/appRoleAssignments"
        $existingAssignments = @((Invoke-MgGraphRequest -Method Get -Uri $assignmentsUri).value)
        foreach ($roleName in $graphRoleNames) {
            $role = @($graphSp.appRoles) | Where-Object { $_.value -eq $roleName -and @($_.allowedMemberTypes) -contains "Application" } | Select-Object -First 1
            if (-not $role) { throw "Graph application role '$roleName' was not found on the Microsoft Graph service principal." }
            $already = @($existingAssignments | Where-Object { $_.appRoleId -eq $role.id -and $_.resourceId -eq $graphSp.id }).Count -gt 0
            if ($already) {
                Write-Host "Graph role '$roleName' is already assigned."
            } elseif ($PSCmdlet.ShouldProcess($targetPrincipal, "Assign Graph role '$roleName'")) {
                $body = @{ principalId = $targetPrincipal; resourceId = $graphSp.id; appRoleId = $role.id } | ConvertTo-Json -Compress
                Invoke-MgGraphRequest -Method Post -Uri $assignmentsUri -Body $body -ContentType "application/json" | Out-Null
                Write-Host "Graph role '$roleName' assigned."
            }
        }
        [pscustomobject][ordered]@{
            Actor = $mgContext.Account; TenantId = $TenantId; PrincipalId = $targetPrincipal
            Roles = $graphRoleNames
            Timestamp = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
        }
    }
}

# ---------------------------------------------------------------------------
# Schedule and link. Automation schedules cannot be edited in place, so a
# changed time or frequency replaces the schedule and its link.
# ---------------------------------------------------------------------------

function Get-TenuVaultScheduleStart {
    param([string]$ClockTime)
    $earliest = [DateTimeOffset]::UtcNow.AddMinutes(10)
    $localDate = [TimeZoneInfo]::ConvertTime($earliest, $tz).Date
    $hour, $minute = $ClockTime -split ":"
    $startMinute = [int]$hour * 60 + [int]$minute
    $step = 1440
    if ($Frequency -eq "Hourly") {
        $step = $IntervalHours * 60
        $startMinute %= $step
    }
    for ($day = 0; $day -le 35; $day++) {
        $date = $localDate.AddDays($day)
        if ($Frequency -eq "Weekly" -and $date.DayOfWeek -notin $selectedDays) { continue }
        if ($Frequency -eq "Monthly") {
            $target = if ($MonthDay -eq -1) { [DateTime]::DaysInMonth($date.Year, $date.Month) } else { $MonthDay }
            if ($date.Day -ne $target) { continue }
        }
        for ($offset = $startMinute; $offset -lt 1440; $offset += $step) {
            $next = $date.AddMinutes($offset)
            for ($shift = 0; $tz.IsInvalidTime($next) -and $shift -lt 1440; $shift++) { $next = $next.AddMinutes(1) }
            $utcOffset = if ($tz.IsAmbiguousTime($next)) {
                $tz.GetAmbiguousTimeOffsets($next) | Sort-Object -Descending | Select-Object -First 1
            } else { $tz.GetUtcOffset($next) }
            $candidate = [DateTimeOffset]::new($next, $utcOffset)
            if ($candidate -gt $earliest) { return $candidate }
        }
    }
    throw "Could not calculate the first schedule start."
}

$linked = $false
if ($GrantGraphRoles -or $GraphRolesGranted) {
    if ($BackupProfile -and -not $WhatIfPreference -and (-not $runbook.Version -or [version]$runbook.Version -lt [version]"1.9.0")) {
        throw "Publish runbook 1.9.0 or later before linking a profile."
    }
    $linkParameters = @{ TenantKey = $tenantKey }
    if ($BackupProfile) { $linkParameters.BackupProfile = $BackupProfile }
    $workerParameters = @{}
    if ($HybridWorkerGroup) { $workerParameters.RunOn = $HybridWorkerGroup }
    $linkedCount = 0
    for ($i = 0; $i -lt $scheduleNames.Count; $i++) {
        $name = $scheduleNames[$i]
        $startTime = if ($i -lt $selectedTimes.Count) { Get-TenuVaultScheduleStart $selectedTimes[$i] }
        Remove-TenuVaultSchedule -Name $name
        if ($i -ge $selectedTimes.Count) { continue }
        if ($PSCmdlet.ShouldProcess($name, "Create schedule")) {
            $scheduleParams = @{
                ResourceGroupName = $ResourceGroupName; AutomationAccountName = $AutomationAccountName
                Name = $name; StartTime = $startTime; TimeZone = $TimeZone
            }
            switch ($Frequency) {
                "Hourly" { $scheduleParams.HourInterval = $IntervalHours }
                "Daily" { $scheduleParams.DayInterval = 1 }
                "Weekly" { $scheduleParams.WeekInterval = 1; $scheduleParams.DaysOfWeek = $selectedDays }
                "Monthly" {
                    $scheduleParams.MonthInterval = 1
                    # Az.Automation DaysOfMonth defines LastDay = -1.
                    # https://github.com/Azure/azure-powershell/blob/main/src/Automation/Automation/Cmdlet/NewAzureAutomationSchedule.cs
                    $scheduleParams.DaysOfMonth = @(if ($MonthDay -eq -1) { "LastDay" } else { $MonthDay })
                }
            }
            [void](New-AzAutomationSchedule @scheduleParams)
            if ($PSCmdlet.ShouldProcess($runbookName, "Link runbook to schedule '$name'")) {
                Register-AzAutomationScheduledRunbook @workerParameters -ResourceGroupName $ResourceGroupName `
                    -AutomationAccountName $AutomationAccountName -RunbookName $runbookName `
                    -ScheduleName $name -Parameters $linkParameters | Out-Null
                $linkedCount++
            }
        }
    }
    $linked = $linkedCount -eq $selectedTimes.Count
}

# Give required backup setup first use of shared Azure RBAC quota.
foreach ($targetPrincipal in $backupPrincipalIds) { Initialize-TenuVaultAuditAccess $targetPrincipal }

# ---------------------------------------------------------------------------
# Summary and next steps. The block between the markers is read by the desktop
# app when an admin pastes this output back into the cloud setup step.
# ---------------------------------------------------------------------------

Write-Host ""
if ($WhatIfPreference) {
    Write-Host "What if: no changes were made by guarded operations." -ForegroundColor Yellow
} else {
    Write-Host "Done. TenuVault cloud backups for this tenant:" -ForegroundColor Green
}
Write-Host "  Automation account:  $AutomationAccountName (resource group $ResourceGroupName, $Location)"
Write-Host "  Runbook:             $runbookName ($(if ($runbook.Plain) { "published, version $($runbook.Version)" } else { $runbook.Reason }))"
Write-Host "  Storage account:     $StorageAccountName (container '$backupContainer', writer role has no delete)"
Write-Host "  Audit history:       '$auditContainer' (check Schedule or the Automation job output for delivery status)"
Write-Host "  Backup results:      '$outcomeContainer' (result notes for the notification watcher, same writer role)"
Write-Host "  Encryption:          Azure encryption at rest; backups are plain JSON, readable by whoever your role assignments allow"
$changeReportSummary = if (-not $changeReportPassed) { "unchanged (as an earlier setup chose; off when none did)" } else { switch ($ChangeReport) { 'Off' { 'off' } 'Names' { 'names only, sent by the notification watcher' } default { 'with setting values, sent by the notification watcher' } } }
if ($changeReportActorsPassed) { $changeReportSummary += $(if ($ChangeReportWithoutActors) { ', without who made each change' } else { ', naming who made each change' }) }
Write-Host "  Change reports:      $changeReportSummary"
if ($principalId) { Write-Host "  Managed identity:    $principalId" }
if ($alertStatus) { Write-Host "  Failure alert:       $alertStatus" }
$scheduleSummary = if ($linked) {
    $scheduleTiming = switch ($Frequency) {
        "Hourly" {
            if ($IntervalHours -eq 1) { "Every hour from" } else { "Every $IntervalHours hours from" }
        }
        "Daily" { "Daily at" }
        "Weekly" { "Weekly on $($selectedDays -join ', ') at" }
        "Monthly" {
            if ($MonthDay -eq -1) { "Monthly on the last day at" } else { "Monthly on day $MonthDay at" }
        }
    }
    "$scheduleTiming $($selectedTimes -join ', ') $TimeZone ('$scheduleName')"
} else { 'not linked yet' }
Write-Host "  Schedule:            $scheduleSummary"
Write-Host "  Scope:               $(if ($ExcludedFolders) { "custom, leaving out $ExcludedFolders" } else { $Scope })$(if ($appOnlyExcluded) { "; cloud backups leave out $appOnlyExcluded (no device inventory permission)" })"

foreach ($consentReceipt in $consentReceipts) {
    Write-Host ""
    Write-Host "Consent receipt (keep with your change record):"
    Write-Host "  Actor:      $($consentReceipt.Actor)"
    Write-Host "  Tenant:     $($consentReceipt.TenantId)"
    Write-Host "  Principal:  $($consentReceipt.PrincipalId)"
    Write-Host "  Roles:      $($consentReceipt.Roles -join ', ')"
    Write-Host "  Timestamp:  $($consentReceipt.Timestamp)"
}

if (-not $linked) {
    Write-Host ""
    Write-Host "Graph roles were not granted by this run, so the schedule is not linked yet." -ForegroundColor Yellow
    Write-Host "A Global Administrator must assign these Microsoft Graph application roles to the" -ForegroundColor Yellow
    Write-Host "Automation account's managed identity, then run this script again with -GraphRolesGranted," -ForegroundColor Yellow
    Write-Host "or run it with -GrantGraphRoles as a Global Administrator:" -ForegroundColor Yellow
    foreach ($role in $graphRoleNames) { Write-Host "  * $role" -ForegroundColor Yellow }
} else {
    Write-TenuVaultTestRunHint -Runbook $runbook
    if ($BackupProfile) { Write-Host "Set BACKUPPROFILE to '$BackupProfile' for a manual run of this profile." }
    if ($HybridWorkerGroup) { Write-Host "Select Hybrid Worker and choose '$HybridWorkerGroup' when starting a manual test." }
}

Write-TenuVaultLegacyKeyVaultNote $legacyKeyVaults -KeptBecause $runbook.Reason

$secondaryVariables = Get-TenuVaultAutomationVariables
if ($secondaryVariables.Error) { Write-Warning "Setup could not check whether a second copy is configured. If you use one, check the Automation account variables before updating the app." }
$secondarySetup = $secondaryVariables.Variables[$secondaryVariable]
$hasSecondarySetup = $secondarySetup -match "$storageIdPattern/blobServices/default/containers/($containerPattern)\z"
if ($hasSecondarySetup) {
    $savedSecondaryAccount = $Matches[4].ToLowerInvariant()
    $savedSecondaryContainer = $Matches[5]
    if ($savedSecondaryAccount -eq $StorageAccountName) {
        Write-Warning "The saved second copy goes to '$StorageAccountName', which is now the primary storage account, so every second copy will fail. Run setup again with -SecondaryStorageAccountId and another account, or with -SecondaryStorageAccountId '' to turn it off."
    }
    if (-not $secondaryPassed -and -not $AllowSecondaryDeleteRole -and $principalId) {
        try {
            Invoke-TenuVaultSecondaryContext @{ Subscription = $Matches[2] } {
                $assignments = @(Get-AzRoleAssignment -ObjectId $principalId -Scope $secondarySetup -ErrorAction Stop |
                    Where-Object { $_.Scope -eq $secondarySetup })
                Write-TenuVaultSecondaryDeleteRoleWarning $assignments $secondarySetup $principalId
            }
        } catch {
            Write-Warning "Could not check the saved secondary container for Storage Blob Data Contributor. Review the cloud backup identity's assignments on '$secondarySetup'."
        }
    }
    Write-Host "Wait a few minutes for secondary storage permissions to propagate before starting a test backup."
}
Write-Host ""
if ($BackupProfile) {
    Write-Host "Backup profile '$BackupProfile' runs in Azure; nothing to paste into TenuVault."
    return
}
Write-Host "--- TenuVault cloud backup setup (paste into TenuVault) ---"
Write-Host "tenantId=$TenantId"
Write-Host "subscriptionId=$($context.Subscription.Id)"
Write-Host "resourceGroup=$ResourceGroupName"
Write-Host "automationAccount=$AutomationAccountName"
Write-Host "storageAccount=$StorageAccountName"
if ($hasSecondarySetup) {
    Write-Host "secondaryStorageAccount=$savedSecondaryAccount"
    Write-Host "secondaryContainer=$savedSecondaryContainer"
}
Write-Host "scheduleName=$scheduleName"
Write-Host "frequency=$($Frequency.ToLowerInvariant())"
Write-Host "time=$Time"
Write-Host "weekDay=$WeekDay"
if ($Frequency -ne "Hourly") { Write-Host "times=$($selectedTimes -join ',')" }
if ($Frequency -eq "Weekly") { Write-Host "weekdays=$($selectedDays -join ',')" }
if ($Frequency -eq "Hourly") { Write-Host "intervalHours=$IntervalHours" }
if ($Frequency -eq "Monthly") { Write-Host "monthDay=$MonthDay" }
Write-Host "timeZone=$TimeZone"
Write-Host "tenantKey=$tenantKey"
Write-Host "linked=$($linked.ToString().ToLowerInvariant())"
Write-Host "runbookVersion=$($runbook.Version)"
Write-Host "auditCapability=$(([bool]($runbook.Version -and [version]$runbook.Version -ge [version]$auditRunbookVersion)).ToString().ToLowerInvariant())"
Write-Host "--- End of TenuVault cloud backup setup ---"
