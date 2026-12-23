<#
.SYNOPSIS
    Azure Automation runbook that backs up Microsoft Intune on a schedule, with no admin signed in.

.DESCRIPTION
    Runs in an Azure Automation account in the customer tenant with a system assigned managed
    identity. Each run reads the Intune configuration through Microsoft Graph (beta) with read-only
    application permissions and writes one backup folder to the intune-backups container of the
    customer's own storage account, in exactly the format the TenuVault desktop app writes:
    one JSON file per object under a folder per type, a .tenuvault-owner.json claim written first,
    and a metadata.json summary with per item fingerprints, so Backup History, compare, drift
    detection and restore treat cloud backups like desktop backups.

    Every blob is written as plain JSON (application/json), like the desktop app writes to Azure.
    TenuVault does not encrypt backups in the customer's storage account: Azure encrypts it at rest,
    and Azure role assignments decide who can read it. Anyone who can write to intune-backups is
    trusted like an Intune admin. Runbooks before 1.2.0 sealed every blob with the TVAZ1 envelope
    and the recovery key from Key Vault; the desktop app still opens those backups with the
    recovery key. This runbook has no key and needs no Key Vault: it never changes an existing
    blob, and the only ones it reads are earlier plain backups of the tenant, for the opt-in change
    report. Sealed backups are recognised by their first bytes and skipped, never opened.

    The type table below mirrors src/shared/intune/registry.ts in the desktop app (paths, expands,
    selects, extras, the singleton and the built-in skips). test/cloud-backup-runbook.test.ts
    fails when the two drift apart. Encrypted OMA-URI values are handled like the desktop Backup
    Reader: Microsoft documents DeviceManagementConfiguration.Read.All as enough to read them in
    plain text, and a refused read keeps the masked value (****), records MaskedSecretItems, and the profile is not restorable from this
    backup until a backup with an admin's sign-in captures it.

    The runbook deletes nothing. Retention is applied by the next desktop backup made with an
    admin's sign-in. An age-based lifecycle rule on the container is no substitute: it keeps none
    of the desktop protections (newest backup kept, failed runs never counted). A per tenant
    cloud-backup-status-<tenant>.json blob in the container records the last run so the desktop
    app can show cloud status without opening the Automation account. With archiving enabled,
    each backup saves Intune audit events in AuditEvents/auditEvents.json.

    Configuration comes from Automation variables (environment variables of the same name are
    accepted outside Azure Automation so the flow can be exercised locally):
      TenuVaultTenantId          Entra tenant id (GUID) to back up. Required.
      TenuVaultStorageAccount    Storage account holding the intune-backups container. Required.
      TenuVaultScope             "everything" (default when unset) or "policies" (leave out Apps).
      TenuVaultExcludedFolders   Comma separated type folders to leave out; wins over the scope.
      TenuVaultAppOnlyExcluded   Comma separated folders the managed identity has no permission
                                 for by design (setup sets DeviceCategories,DeviceCleanupRules
                                 unless the device inventory permission was granted).
      TenuVaultArchiveIntuneAudit "true" enables Intune audit archiving (off when unset).
      TenuVaultChangeReport      "off" (default when unset), "names" or "full": after a complete
                                 backup, leave a change report for the notification watcher.
      TenuVaultChangeReportActors "false" leaves out who made each change.
      TenuVaultTenantName        The tenant's name in change reports; the tenant id without it.
      TenuVaultProfileFolders-<TenantKey>-<profile>
                                 Required for BackupProfile. Comma separated folders to include.
      TenuVaultProfileMaxGapHours-<TenantKey>-<profile>
                                 Optional positive integer used by the notification watcher.
    Omit the tenant key segment from the profile variables when TenantKey is empty.
    BackupProfile uses lowercase letters, digits and hyphens, up to 24 characters.
    It has its own cloud-backup-status-<tenant>-<profile>.json blob.
    TenuVaultKeyVault, set by setups before 1.2.0, is no longer read.

    Dot source the file with -LibraryOnly to load the library functions without running a backup.
#>
[CmdletBinding()]
param(
    [switch]$LibraryOnly,
    # Which tenant's Automation variables to read: variables are read with this suffix first
    # (TenuVaultTenantId-<key>), then plain. One account serves the Entra tenant its managed
    # identity belongs to; the suffix keeps that tenant's variable set distinctly named.
    [string]$TenantKey = "",
    [string]$BackupProfile = "",
    # How the run started, recorded as the backup's Trigger and in its change report. The
    # schedule link does not pass it, so a run without it counts as scheduled. A run started by
    # hand passes "Manual" (TRIGGER in the portal's Start pane) to be recorded as manual.
    [string]$Trigger = "",
    [switch]$ReplayOlderAudit
)

$script:RunbookVersion = "1.20.0"
# Managed identity tokens by value, so one that expires during a long run is replaced once.
$script:TvMintedTokens = @{}
$script:TvReplacedTokens = @{}
# Microsoft's time at the start of this clock, which a corrected system clock does not change.
$script:RunClock = [System.Diagnostics.Stopwatch]::StartNew()
$script:MicrosoftZero = $null
$script:AuditArchiveFile = "AuditEvents/auditEvents.json"
$script:AuditArchiveMaxBytes = 16MB
$script:AuditArchiveSearchSeconds = 45
# A slice longer than a day that needs more pages is read in shorter ones, before Graph refuses and all of it is lost.
$script:AuditArchiveLongSlicePages = 4
$script:AuditArchiveWarning = "Intune audit log not archived. The next backup will retry from the last saved archive."
$script:GraphBeta = "https://graph.microsoft.com/beta"
$script:Container = "intune-backups"
# One status blob per tenant, so status blobs never collide when tenants share tooling.
$script:StatusBlobPrefix = "cloud-backup-status-"
# The last second copy of any run, regular or profile. Not under the status prefix, where the watcher reads profiles.
$script:CopyStatusBlobPrefix = "cloud-backup-copy-status-"
$script:OriginalFolders = @("DeviceConfigurations", "CompliancePolicies", "ConfigurationPolicies", "GroupPolicyConfigurations")
# The Entra Conditional Access service is opt-in, like in the desktop app: set the Automation variable
# TenuVaultIncludeConditionalAccess to "true" and grant the managed identity Policy.Read.All.
$script:ConditionalAccessFolders = @("NamedLocations", "AuthenticationStrengths", "ConditionalAccessPolicies")

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

function Get-TvProp {
    param([object]$InputObject, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $InputObject) { return $null }
    if ($InputObject -is [System.Collections.IDictionary]) {
        if ($InputObject.Contains($Name)) { return $InputObject[$Name] }
        return $null
    }
    $prop = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Set-TvProp {
    param([Parameter(Mandatory)][object]$InputObject, [Parameter(Mandatory)][string]$Name, [object]$Value)
    if ($InputObject -is [System.Collections.IDictionary]) { $InputObject[$Name] = $Value; return }
    $prop = $InputObject.PSObject.Properties[$Name]
    if ($prop) { $prop.Value = $Value } else { $InputObject | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Remove-TvProp {
    param([Parameter(Mandatory)][object]$InputObject, [Parameter(Mandatory)][string]$Name)
    if ($InputObject -is [System.Collections.IDictionary]) { [void]$InputObject.Remove($Name); return }
    $InputObject.PSObject.Properties.Remove($Name)
}

function Get-TvSafeError {
    param([object]$Value)
    $text = [string]$Value -replace "https?://\S+", "[url]"
    # Use the desktop account identifier mask for email addresses and UPNs.
    $text = $text -creplace '(?<![\p{L}\p{N}._%+!#$&*=^`{|}~-])(?<![\p{L}\p{N}]'')[\p{L}\p{N}_%+!#$&*=^`{|}~-]+(?:[.''][\p{L}\p{N}_%+!#$&*=^`{|}~-]+)*@[\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+)*', "[redacted]"
    $text = $text -replace "[\x00-\x1F\x7F]+", " "
    $text = ($text -replace "\s+", " ").Trim()
    if ($text.Length -gt 500) { $text = $text.Substring(0, 500) }
    return $text
}

function ConvertTo-TvFolderTimestamp {
    param([Parameter(Mandatory)][DateTime]$Utc)
    return $Utc.ToString("yyyy-MM-dd-HHmmss", [Globalization.CultureInfo]::InvariantCulture)
}

function ConvertTo-TvDisplayTime {
    param([Parameter(Mandatory)][DateTime]$Utc)
    return $Utc.ToString("yyyy-MM-dd HH:mm:ss", [Globalization.CultureInfo]::InvariantCulture)
}

# Same rules as safeFileName in the desktop backup engine.
function Get-TvSafeFileName {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Name)
    $safe = $Name -replace '[<>:"/\\|?*\x00-\x1f]', "_"
    $safe = ($safe -replace "\s+", " ").Trim()
    if ($safe.Length -gt 200) { $safe = $safe.Substring(0, 200) }
    if (-not $safe) { $safe = "unnamed" }
    return $safe
}

# Same rules as uniqueName in the desktop backup engine.
function Get-TvUniqueName {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Id, [Parameter(Mandatory)][AllowEmptyCollection()][System.Collections.Generic.HashSet[string]]$Used)
    if (-not $Used.Contains($Name.ToLowerInvariant())) { [void]$Used.Add($Name.ToLowerInvariant()); return $Name }
    $short = if ($Id.Length -ge 8) { $Id.Substring(0, 8) } else { $Id }
    foreach ($candidate in @("$Name ($short)", "$Name ($(Get-TvSafeFileName $Id))")) {
        if (-not $Used.Contains($candidate.ToLowerInvariant())) { [void]$Used.Add($candidate.ToLowerInvariant()); return $candidate }
    }
    for ($n = 2; ; $n++) {
        $candidate = "$Name ($n)"
        if (-not $Used.Contains($candidate.ToLowerInvariant())) { [void]$Used.Add($candidate.ToLowerInvariant()); return $candidate }
    }
}

# ---------------------------------------------------------------------------
# Canonical JSON and fingerprints (mirror comparableSnapshot and snapshotHash)
# ---------------------------------------------------------------------------

$script:VolatileKeys = [System.Collections.Generic.HashSet[string]]::new(
    [string[]]@("lastModifiedDateTime", "createdDateTime", "modifiedDateTime", "version", "secretReferenceValueId"))

function Test-TvVolatileKey {
    param([Parameter(Mandatory)][string]$Key)
    return $script:VolatileKeys.Contains($Key) -or $Key -eq "@odata.context" -or
        $Key.EndsWith("@odata.context") -or $Key.EndsWith("@odata.nextLink") -or $Key -eq "__proto__"
}

function ConvertTo-TvJsonString {
    param([AllowNull()][string]$Value)
    if ($null -eq $Value) { return '""' }
    $sb = [Text.StringBuilder]::new()
    [void]$sb.Append('"')
    foreach ($char in $Value.ToCharArray()) {
        switch ($char) {
            '"' { [void]$sb.Append('\"'); continue }
            '\' { [void]$sb.Append('\\'); continue }
            "`b" { [void]$sb.Append('\b'); continue }
            "`f" { [void]$sb.Append('\f'); continue }
            "`n" { [void]$sb.Append('\n'); continue }
            "`r" { [void]$sb.Append('\r'); continue }
            "`t" { [void]$sb.Append('\t'); continue }
            default {
                if ([int]$char -lt 0x20) { [void]$sb.Append(("\u{0:x4}" -f [int]$char)) } else { [void]$sb.Append($char) }
            }
        }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function ConvertTo-TvCanonicalJson {
    param([object]$Value, [switch]$Comparable)
    if ($null -eq $Value) { return "null" }
    if ($Value -is [bool]) { return $Value.ToString().ToLowerInvariant() }
    if ($Value -is [string]) { return ConvertTo-TvJsonString $Value }
    if ($Value -is [System.Collections.IEnumerable] -and $Value -isnot [System.Collections.IDictionary]) {
        $parts = @($Value | ForEach-Object { ConvertTo-TvCanonicalJson $_ -Comparable:$Comparable })
        return "[" + ($parts -join ",") + "]"
    }
    if ($Value -is [ValueType]) {
        # Numbers: integers stay integers, anything else uses the shortest round trip form,
        # which is what JSON.stringify produces for the values Intune returns.
        if ($Value -is [double] -or $Value -is [float] -or $Value -is [decimal]) {
            return ([double]$Value).ToString("R", [Globalization.CultureInfo]::InvariantCulture)
        }
        return ([Int64]$Value).ToString([Globalization.CultureInfo]::InvariantCulture)
    }
    $entries = @()
    if ($Value -is [System.Collections.IDictionary]) {
        $entries = @($Value.GetEnumerator() | ForEach-Object { @{ Key = [string]$_.Key; Value = $_.Value } })
    } else {
        $entries = @($Value.PSObject.Properties | ForEach-Object { @{ Key = $_.Name; Value = $_.Value } })
    }
    if ($Comparable) { $entries = @($entries | Where-Object { -not (Test-TvVolatileKey $_.Key) }) }
    # Keys sort by code unit, like the desktop app's Object.keys().sort(). PowerShell's
    # Sort-Object compares culture aware, which reorders keys such as enableRestrictEditing
    # and enabledSkipKeys and would give the same object a different fingerprint.
    $keys = [string[]]@($entries | ForEach-Object { $_.Key })
    [Array]::Sort($keys, [StringComparer]::Ordinal)
    $byKey = @{}
    foreach ($entry in $entries) { $byKey[$entry.Key] = $entry.Value }
    $entries = @($keys | ForEach-Object { @{ Key = $_; Value = $byKey[$_] } })
    $parts = @($entries | ForEach-Object { (ConvertTo-TvJsonString $_.Key) + ":" + (ConvertTo-TvCanonicalJson $_.Value -Comparable:$Comparable) })
    return "{" + ($parts -join ",") + "}"
}

# SHA256 of the comparable snapshot, base64, first 22 characters, like snapshotHash.
function Get-TvSnapshotHash {
    param([Parameter(Mandatory)][object]$Snapshot)
    $json = ConvertTo-TvCanonicalJson $Snapshot -Comparable
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($json)) } finally { $sha.Dispose() }
    return [Convert]::ToBase64String($hash).Substring(0, 22)
}

function Copy-TvDeep {
    param([Parameter(Mandatory)][object]$Value)
    return ConvertFrom-TvJson ($Value | ConvertTo-Json -Depth 100)
}

# Match the desktop comparison view while leaving the stored snapshot and its verification hash alone.
function Get-TvEnrollmentComparison {
    param([AllowNull()][object]$Snapshot)
    if ($Snapshot -isnot [System.Collections.IDictionary] -or -not (Test-TvJsArray $Snapshot["enrollmentProfiles"])) { return , $Snapshot }
    $copy = Copy-TvDeep $Snapshot
    foreach ($key in @("lastSuccessfulSyncDateTime", "lastSyncTriggeredDateTime", "lastSyncErrorCode", "syncedDeviceCount")) { Remove-TvProp $copy $key }
    $profiles = $copy["enrollmentProfiles"]
    foreach ($entry in $profiles) {
        Remove-TvProp $entry "adminAccountPassword"
        foreach ($key in @("enabledSkipKeys", "enrollmentTimeAzureAdGroupIds")) {
            if (-not (Test-TvJsArray $entry[$key])) { continue }
            [string[]]$values = [System.Collections.Generic.HashSet[string]]::new([string[]]$entry[$key], [StringComparer]::Ordinal)
            [Array]::Sort($values, [StringComparer]::Ordinal)
            $entry[$key] = $values
        }
    }
    [Array]::Sort($profiles, [Comparison[object]]{ param($a, $b) [StringComparer]::Ordinal.Compare($a.id, $b.id) })
    return , $copy
}

# Match the 0.5 cloud runbook's null and singleton strings to today's assignment arrays.
function Get-TvRoleAssignmentSnapshot {
    param([AllowNull()][object]$Snapshot, [switch]$Legacy)
    if ($Snapshot -isnot [System.Collections.IDictionary] -or -not (Test-TvJsArray $Snapshot["roleAssignments"])) { return , $Snapshot }
    $copy = $Snapshot
    for ($i = 0; $i -lt $Snapshot["roleAssignments"].Count; $i++) {
        $assignment = $Snapshot["roleAssignments"][$i]
        if ($assignment -isnot [System.Collections.IDictionary]) { continue }
        foreach ($key in @("members", "resourceScopes", "scopeMembers", "roleScopeTagIds")) {
            if (-not $assignment.Contains($key)) { continue }
            $value = $assignment[$key]
            if ($Legacy) {
                if (-not (Test-TvJsArray $value)) { continue }
                if ($value.Count -eq 0) { $next = $null }
                elseif ($value.Count -eq 1 -and $value[0] -is [string]) { $next = $value[0] }
                else { continue }
            } elseif ($null -eq $value) { $next = @() }
            elseif ($value -is [string]) { $next = @($value) }
            else { continue }
            if ([object]::ReferenceEquals($copy, $Snapshot)) { $copy = Copy-TvDeep $Snapshot }
            $copy["roleAssignments"][$i][$key] = $next
        }
    }
    return , $copy
}

# ---------------------------------------------------------------------------
# JSON parsing without PowerShell's date conversion. ConvertFrom-Json in the
# Automation 7.2 runtime turns ISO strings into [DateTime] values, which both
# breaks hashing and rewrites dates in a culture format when written back.
# System.Text.Json keeps every string exactly as Microsoft Graph sent it.
# Objects become ordered dictionaries, which Get-TvProp and friends understand.
# ---------------------------------------------------------------------------

function ConvertFrom-TvJsonElement {
    param([Parameter(Mandatory)][System.Text.Json.JsonElement]$Element)
    switch ($Element.ValueKind) {
        ([System.Text.Json.JsonValueKind]::Object) {
            $object = [ordered]@{}
            foreach ($property in $Element.EnumerateObject()) {
                $object[$property.Name] = ConvertFrom-TvJsonElement $property.Value
            }
            return $object
        }
        ([System.Text.Json.JsonValueKind]::Array) {
            $items = [System.Collections.Generic.List[object]]::new()
            foreach ($item in $Element.EnumerateArray()) { $items.Add((ConvertFrom-TvJsonElement $item)) }
            return , $items.ToArray()
        }
        ([System.Text.Json.JsonValueKind]::String) { return $Element.GetString() }
        ([System.Text.Json.JsonValueKind]::Number) {
            $long = [Int64]0
            if ($Element.TryGetInt64([ref]$long)) { return $long }
            return $Element.GetDouble()
        }
        ([System.Text.Json.JsonValueKind]::True) { return $true }
        ([System.Text.Json.JsonValueKind]::False) { return $false }
        default { return $null }
    }
}

function ConvertFrom-TvJson {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Text)
    $document = [System.Text.Json.JsonDocument]::Parse($Text)
    try { return ,(ConvertFrom-TvJsonElement $document.RootElement) } finally { $document.Dispose() }
}

# The property names of a parsed object, in document order.
function Get-TvKeys {
    param([Parameter(Mandatory)][object]$InputObject)
    if ($InputObject -is [System.Collections.IDictionary]) { return @($InputObject.Keys) }
    return @($InputObject.PSObject.Properties.Name)
}

# ---------------------------------------------------------------------------
# Tokens and configuration
# ---------------------------------------------------------------------------

function Get-TvManagedIdentityToken {
    param(
        [Parameter(Mandatory)][string]$Resource,
        # The time the caller has left, retries included; 0 is no limit. Out of time: TvAuditBudgetError.
        [int]$BudgetMs = 0
    )
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $identityEndpoint = [Environment]::GetEnvironmentVariable("IDENTITY_ENDPOINT")
    $headers = @{ Metadata = "true" }
    if ($identityEndpoint) {
        $separator = if ($identityEndpoint.Contains("?")) { "&" } else { "?" }
        $uri = "$identityEndpoint$($separator)api-version=2019-08-01&resource=$([uri]::EscapeDataString($Resource))"
        $identityHeader = [Environment]::GetEnvironmentVariable("IDENTITY_HEADER")
        if ($identityHeader) { $headers["X-IDENTITY-HEADER"] = $identityHeader }
    } else {
        $uri = "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=$([uri]::EscapeDataString($Resource))"
    }
    $lastError = $null
    foreach ($attempt in 1..3) {
        $seconds = 30
        if ($BudgetMs) {
            # The timeout counts whole seconds, so the last part of one is not enough for a request.
            $seconds = [int][Math]::Min(30.0, [Math]::Floor(($BudgetMs - $clock.ElapsedMilliseconds) / 1000))
            if ($seconds -lt 1) { throw [TvAuditBudgetError]::new(401) }
        }
        try {
            $response = Invoke-RestMethod -Uri $uri -Headers $headers -Method Get -TimeoutSec $seconds
            if (-not $response.access_token) { throw "The identity endpoint returned no access token." }
            $token = [string]$response.access_token
            $script:TvMintedTokens[$token] = @{ Resource = $Resource; At = [DateTime]::UtcNow }
            return $token
        } catch {
            $lastError = $_
            if ($BudgetMs -and $clock.ElapsedMilliseconds + 2000 * $attempt -ge $BudgetMs) { break }
            if ($attempt -lt 3) { Start-Sleep -Seconds (2 * $attempt) }
        }
    }
    throw "Could not get a managed identity token for $Resource. $(Get-TvSafeError $lastError.Exception.Message)"
}

function Get-TvAutomationVariable {
    param([Parameter(Mandatory)][string]$Name, [switch]$ExactName, [ref]$LookupError)
    $names = if ($TenantKey -and -not $ExactName) { @("$Name-$TenantKey", $Name) } else { @($Name) }
    foreach ($candidate in $names) {
        if (Get-Command Get-AutomationVariable -ErrorAction SilentlyContinue) {
            try {
                $value = Get-AutomationVariable -Name $candidate -ErrorAction Stop
                if ($null -ne $value -and "$value" -ne "") { return [string]$value }
            } catch {
                if ($LookupError -and -not $LookupError.Value) { $LookupError.Value = $_.Exception.Message }
            }
        }
        $envValue = [Environment]::GetEnvironmentVariable($candidate)
        if ($envValue) { return $envValue }
    }
    return $null
}

function Get-TvProfileVariableName {
    param([string]$Name)
    if ($TenantKey) { return "$Name-$TenantKey-$BackupProfile" }
    return "$Name-$BackupProfile"
}

# How this run started: @{ Trigger = "scheduled" | "manual"; Warning = a job output line or $null }.
# Omitted or empty is scheduled: schedule links pass only TENANTKEY, so every link keeps working
# unchanged. "Manual" in any case is manual, "Scheduled" scheduled. Any other value is scheduled
# with a warning in the job output; it never fails the backup.
function Get-TvRunTrigger {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    $text = ([string]$Value).Trim()
    if (-not $text) { return @{ Trigger = "scheduled"; Warning = $null } }
    if ($text -ieq "manual") { return @{ Trigger = "manual"; Warning = $null } }
    if ($text -ieq "scheduled") { return @{ Trigger = "scheduled"; Warning = $null } }
    $shown = if ($text.Length -gt 40) { $text.Substring(0, 40) + "..." } else { $text }
    return @{ Trigger = "scheduled"; Warning = "Warning: TRIGGER '$shown' is neither Manual nor Scheduled, so this run is recorded as scheduled. Set TRIGGER to Manual for a run started by hand, or leave it empty." }
}

function Get-TvRequiredVariable {
    param([Parameter(Mandatory)][string]$Name)
    $lookupError = $null
    $value = Get-TvAutomationVariable $Name -LookupError ([ref]$lookupError)
    if (-not $value) {
        # The Azure Automation sandbox for this runbook runs on Windows. The Linux worker
        # can expose the variable cmdlet without being able to read its assets.
        if ($IsLinux -and $Name -eq "TenuVaultTenantId") {
            $message = "This runbook could not read its Automation variables on this Linux Hybrid Runbook Worker. Use a Windows Hybrid Runbook Worker for TenuVault cloud backups."
            if ($lookupError) { $message += " Automation variable lookup failed: $(Get-TvSafeError $lookupError)" }
            throw $message
        }
        throw "Automation variable $Name is not set. Run New-TenuVaultCloudBackup.ps1 again."
    }
    return $value
}

function Get-TvFolderList {
    param([AllowNull()][string]$Value)
    if (-not $Value) { return @() }
    return @($Value -split "," | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

# ---------------------------------------------------------------------------
# HTTP with the retries the desktop engine applies: 3 attempts, Retry-After honored
# ---------------------------------------------------------------------------

$script:HttpClient = [System.Net.Http.HttpClient]::new()
$script:HttpClient.Timeout = [TimeSpan]::FromSeconds(90)
$script:CopyHttpClient = $null

class TvHttpError : System.Exception {
    [int]$Status
    [string]$StorageCode
    [string]$GraphCode
    [bool]$ContinuationPage
    TvHttpError([int]$status, [string]$message) : base($message) { $this.Status = $status }
}

# A response body larger than the cap the caller set; it is never buffered past the cap.
class TvOversizedError : System.Exception {
    TvOversizedError([string]$message) : base($message) { }
}

# A response body that did not arrive in time. HttpClient.Timeout ends once the headers are read
# (ResponseHeadersRead), so the body has a deadline of its own.
class TvReadTimeoutError : System.Exception {
    TvReadTimeoutError([string]$message) : base($message) { }
}

# How long one capped response body may take to arrive, in seconds.
$script:BodyReadSeconds = 90
# The most of an error response body read with a capped request: only its error text is used.
$script:ErrorBodyMaxBytes = 65536

# Reads a successful response body up to $MaxBytes, by its declared length first and then by the
# bytes actually read, so a large or endless body cannot exhaust the sandbox's memory, and within
# $script:BodyReadSeconds, so a stalled body cannot hang the run. Each read is a Stream.ReadAsync
# with a CancellationToken, waited for with Task.Wait(timeout); on the deadline the token is
# cancelled and the response disposed, which ends the pending read. All of these exist in .NET
# Framework 4.7.2 and in .NET for PowerShell 7.
function Read-TvCappedBody {
    param([Parameter(Mandatory)][System.Net.Http.HttpResponseMessage]$Response, [Parameter(Mandatory)][long]$MaxBytes, [int]$TimeoutMs = $script:BodyReadSeconds * 1000)
    $declared = $Response.Content.Headers.ContentLength
    if ($null -ne $declared -and $declared -gt $MaxBytes) { throw [TvOversizedError]::new("The response is larger than $MaxBytes bytes.") }
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $deadline = [TimeSpan]::FromMilliseconds($TimeoutMs)
    $cancel = [System.Threading.CancellationTokenSource]::new()
    $stream = $Response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $buffer = [byte[]]::new(81920)
    $memory = [System.IO.MemoryStream]::new()
    try {
        while ($true) {
            $left = $deadline - $clock.Elapsed
            $read = $null
            if ($left -gt [TimeSpan]::Zero) {
                $read = $stream.ReadAsync($buffer, 0, $buffer.Length, $cancel.Token)
                if (-not $read.Wait($left)) { $read = $null }
            }
            if ($null -eq $read) {
                $cancel.Cancel()
                $Response.Dispose()
                throw [TvReadTimeoutError]::new("The response did not arrive within $($script:BodyReadSeconds) seconds.")
            }
            $count = $read.Result
            if ($count -le 0) { break }
            if ($memory.Length + $count -gt $MaxBytes) { throw [TvOversizedError]::new("The response is larger than $MaxBytes bytes.") }
            $memory.Write($buffer, 0, $count)
        }
        return , $memory.ToArray()
    } finally {
        $stream.Dispose()
        $memory.Dispose()
        $cancel.Dispose()
    }
}

function Invoke-TvHttp {
    param(
        [Parameter(Mandatory)][string]$Uri,
        [Parameter(Mandatory)][string]$Token,
        [string]$Method = "Get",
        [hashtable]$Headers,
        [byte[]]$BodyBytes,
        [string]$ContentType,
        # A cap on the response body in bytes; 0 reads it whole. Over the cap: TvOversizedError.
        [long]$MaxBytes = 0,
        [int]$BudgetMs = 0,
        [switch]$BytesOnly,
        [switch]$RetryWithinBudget
    )
    while ($script:TvReplacedTokens.ContainsKey($Token)) { $Token = $script:TvReplacedTokens[$Token] }
    $client = $script:HttpClient
    if ($Headers -and $Headers.ContainsKey("x-ms-copy-source-authorization")) {
        if (-not $script:CopyHttpClient) {
            # HttpClient strips Authorization on redirect but preserves the source bearer header.
            $handler = [System.Net.Http.HttpClientHandler]::new()
            $handler.AllowAutoRedirect = $false
            $script:CopyHttpClient = [System.Net.Http.HttpClient]::new($handler)
            $script:CopyHttpClient.Timeout = [TimeSpan]::FromMinutes(5)
        }
        $client = $script:CopyHttpClient
    }
    $clock = if ($BudgetMs) { [System.Diagnostics.Stopwatch]::StartNew() }
    $attempts = if ($BudgetMs -and -not $RetryWithinBudget) { 1 } else { 3 }
    $lastError = $null
    foreach ($attempt in 1..$attempts) {
        $copyMs = Get-TvCopyTimeLeft
        if ($BudgetMs -and $clock.ElapsedMilliseconds -ge $BudgetMs) { throw [TvAuditBudgetError]::new() }
        $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($Method), $Uri)
        $request.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new("Bearer", $Token)
        # The copy source takes the same token, which can have been replaced during a long run.
        if ($client -eq $script:CopyHttpClient -and $script:CopyHttpClient) { $Headers["x-ms-copy-source-authorization"] = "Bearer $Token" }
        if ($Headers) { foreach ($name in $Headers.Keys) { [void]$request.Headers.TryAddWithoutValidation($name, [string]$Headers[$name]) } }
        if ($null -ne $BodyBytes) {
            $content = [System.Net.Http.ByteArrayContent]::new($BodyBytes)
            if ($ContentType) { $content.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse($ContentType) }
            $request.Content = $content
        }
        $response = $null
        $sentMs = $script:RunClock.ElapsedMilliseconds
        $completion = if ($MaxBytes -gt 0) { [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead } else { [System.Net.Http.HttpCompletionOption]::ResponseContentRead }
        $cancel = if ($BudgetMs) { [System.Threading.CancellationTokenSource]::new([Math]::Max(1, $BudgetMs - [int]$clock.ElapsedMilliseconds)) } elseif ($copyMs) { [System.Threading.CancellationTokenSource]::new($copyMs) }
        try {
            $response = if ($cancel) { $client.SendAsync($request, $completion, $cancel.Token).GetAwaiter().GetResult() }
                else { $client.SendAsync($request, $completion).GetAwaiter().GetResult() }
        }
        catch {
            $lastError = $_
            if ($BudgetMs -and $cancel.IsCancellationRequested) { throw [TvAuditBudgetError]::new() }
            if ($attempt -lt $attempts) {
                if ($BudgetMs -and $clock.ElapsedMilliseconds + $attempt * 1000 -ge $BudgetMs) { throw [TvAuditBudgetError]::new() }
                Start-TvRetryDelay $attempt
                continue
            }
            throw [TvHttpError]::new(0, (Get-TvSafeError $_.Exception.Message))
        } finally {
            if ($cancel) {
                $cancel.Dispose()
                $request.Dispose()
            }
        }
        $status = [int]$response.StatusCode
        # For the end of the audit archive. Counted from when the request was sent, so a slow answer never looks like a wrong clock.
        if ($response.Headers.Date) { $script:MicrosoftZero = $response.Headers.Date.UtcDateTime.AddMilliseconds(-$sentMs) }
        $storageForbidden = $status -eq 403 -and ([uri]$Uri).Host.EndsWith(".blob.core.windows.net")
        $storageCode = $null
        if ($storageForbidden) {
            $codes = $null
            if ($response.Headers.TryGetValues("x-ms-error-code", [ref]$codes)) { $storageCode = @($codes)[0] }
        }
        $retryAfter = if ($response.Headers.RetryAfter -and $response.Headers.RetryAfter.Delta) { $response.Headers.RetryAfter.Delta } else { $null }
        if ($RetryWithinBudget -and $response.Headers.RetryAfter -and $response.Headers.RetryAfter.Date) { $retryAfter = $response.Headers.RetryAfter.Date - [DateTimeOffset]::UtcNow }
        $bodyMs = if ($BudgetMs) { [Math]::Max(1, $BudgetMs - [int]$clock.ElapsedMilliseconds) } else { $script:BodyReadSeconds * 1000 }
        if ($copyMs) { $bodyMs = [int][Math]::Max(1, [Math]::Min($bodyMs, ($script:CopyDeadline - [DateTime]::UtcNow).TotalMilliseconds)) }
        try {
            if ($MaxBytes -gt 0) {
                if ($status -ge 200 -and $status -lt 300) {
                    $bytes = Read-TvCappedBody $response $MaxBytes $bodyMs
                    $result = @{ Status = $status; Bytes = $bytes; ETag = [string]$response.Headers.ETag }
                    if (-not $BytesOnly) { $result.Text = [Text.Encoding]::UTF8.GetString($bytes) }
                    return $result
                }
                # Only the error text is needed: the same reader with a small cap and the same
                # deadline, so a stalled or large error body can neither hang nor exhaust the run.
                try { $bytes = Read-TvCappedBody $response $script:ErrorBodyMaxBytes $bodyMs }
                catch [TvOversizedError] { $bytes = [byte[]]@() }
                catch [TvReadTimeoutError] { $bytes = [byte[]]@() }
            } else {
                $bytes = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                if ($status -ge 200 -and $status -lt 300) {
                    return @{ Status = $status; Bytes = $bytes; Text = [Text.Encoding]::UTF8.GetString($bytes) }
                }
            }
        } catch [TvReadTimeoutError] {
            if ($BudgetMs) { throw [TvAuditBudgetError]::new() }
            throw
        } catch [TvOversizedError] {
            throw
        } catch {
            # The connection ended in the middle of the answer: as good as no answer.
            if (-not $RetryWithinBudget) { throw }
            if ($attempt -ge $attempts) { throw [TvHttpError]::new(0, (Get-TvSafeError $_.Exception.Message)) }
            if ($clock.ElapsedMilliseconds + $attempt * 1000 -ge $BudgetMs) { throw [TvAuditBudgetError]::new() }
            Start-TvRetryDelay $attempt
            continue
        } finally {
            $response.Dispose()
        }
        # A managed identity token that expired during a long run: take a new one and send again.
        $minted = $script:TvMintedTokens[$Token]
        if ($status -eq 401 -and $minted -and ([DateTime]::UtcNow - $minted.At).TotalMinutes -ge 5) {
            # The identity endpoint caches tokens, so a 401 for another reason can return the same one.
            # Only a token never seen before is retried, which also keeps the replacement chain acyclic.
            # Only requests of the audit archive keep the renewal within their time. The short ones of the operation history need a token more than they need to be on time.
            if ($RetryWithinBudget) {
                try { $fresh = Get-TvManagedIdentityToken $minted.Resource -BudgetMs ([Math]::Max(1, $BudgetMs - [int]$clock.ElapsedMilliseconds)) }
                catch [TvAuditBudgetError] { throw }
                catch { throw [TvHttpError]::new(401, (Get-TvSafeError $_.Exception.Message)) }
            } else { $fresh = Get-TvManagedIdentityToken $minted.Resource }
            if ($fresh -cne $Token -and -not $script:TvReplacedTokens.ContainsKey($fresh)) {
                $script:TvReplacedTokens[$Token] = $fresh
                $PSBoundParameters["Token"] = $fresh
                if ($RetryWithinBudget) {
                    # The renewal used some of the time this request has.
                    $left = $BudgetMs - [int]$clock.ElapsedMilliseconds
                    if ($left -le 0) { throw [TvAuditBudgetError]::new(401) }
                    $PSBoundParameters["BudgetMs"] = $left
                }
                return Invoke-TvHttp @PSBoundParameters
            }
        }
        $retryable = $status -in @(429, 500, 502, 503, 504)
        $message = "HTTP $status"
        $graphCode = $null
        $bodyText = [Text.Encoding]::UTF8.GetString($bytes)
        try {
            $parsed = $bodyText | ConvertFrom-Json -ErrorAction Stop
            $graphError = Get-TvProp $parsed "error"
            $graphCode = Get-TvProp $graphError "code"
            $detail = Get-TvProp $graphError "message"
            if ($detail) { $message = "HTTP $status $($detail)" }
        } catch {
            # Azure Storage answers errors as XML, not JSON.
            $code = [regex]::Match($bodyText, '<Code>([A-Za-z][A-Za-z0-9_]{0,63})</Code>').Groups[1].Value
            if ($code) {
                $message = "HTTP $status $code"
                if ($storageForbidden -and -not $storageCode) { $storageCode = $code }
            }
        }
        switch -CaseSensitive ($storageCode) {
            "AuthorizationFailure" {
                $message = "The storage account refused this job's network location. If the account uses a firewall or private endpoint, run the backup on a Windows Hybrid Runbook Worker with access (New-TenuVaultCloudBackup.ps1 -HybridWorkerGroup), or allow the network. (HTTP 403, AuthorizationFailure)"
            }
            "AuthorizationPermissionMismatch" {
                $message = "The cloud backup identity lacks permission for this storage operation. Run the cloud backup setup again to grant it. (HTTP 403, AuthorizationPermissionMismatch)"
            }
            default { $storageCode = $null }
        }
        $lastError = [TvHttpError]::new($status, (Get-TvSafeError $message))
        $lastError.StorageCode = $storageCode
        $lastError.GraphCode = $graphCode
        if ($retryable -and $attempt -lt $attempts) {
            $delay = $attempt
            if ($retryAfter) { $delay = [Math]::Ceiling($retryAfter.TotalSeconds) }
            $delay = [Math]::Max(1, $delay)
            if ($BudgetMs -and $clock.ElapsedMilliseconds + $delay * 1000 -ge $BudgetMs) { throw [TvAuditBudgetError]::new($status) }
            if ($delay -gt 300) { throw $lastError }
            Start-TvRetryDelay $delay
            continue
        }
        throw $lastError
    }
    throw $lastError
}

# Waits before a retry, but never past the end of the time a second copy has.
function Start-TvRetryDelay {
    param([int]$Seconds)
    $left = Get-TvCopyTimeLeft
    if ($left -and $Seconds * 1000 -gt $left) { throw (Get-TvCopyTimeError) }
    Start-Sleep -Seconds $Seconds
}

# ---------------------------------------------------------------------------
# Storage writes, plain JSON. Blobs are only created or replaced; the change report reads earlier
# plain backups with Read-TvPlainJson.
# ---------------------------------------------------------------------------

function Get-TvBlobTarget {
    param([Parameter(Mandatory)][string]$Account, [Parameter(Mandatory)][string]$BlobName, [string]$Container = $script:Container)
    $encoded = ($BlobName -split "/" | ForEach-Object { [uri]::EscapeDataString($_) }) -join "/"
    return @{ Uri = "https://$Account.blob.core.windows.net/$Container/$encoded" }
}

function Set-TvBlob {
    param(
        [Parameter(Mandatory)][string]$Account,
        [Parameter(Mandatory)][string]$BlobName,
        [string]$Body,
        [Parameter(Mandatory)][string]$Token,
        [switch]$CreateOnly,
        [int]$BudgetMs = 0,
        # The body as bytes, for a file too large to hold twice.
        [byte[]]$BodyBytes
    )
    $target = Get-TvBlobTarget $Account $BlobName
    $headers = @{
        "x-ms-blob-type" = "BlockBlob"
        "x-ms-version"   = "2021-12-02"
        "x-ms-date"      = [DateTime]::UtcNow.ToString("R", [Globalization.CultureInfo]::InvariantCulture)
    }
    if ($CreateOnly) { $headers["If-None-Match"] = "*" }
    if (-not $BodyBytes) { $BodyBytes = [Text.Encoding]::UTF8.GetBytes($Body) }
    [void](Invoke-TvHttp -Uri $target.Uri -Token $Token -Method "Put" -Headers $headers -BodyBytes $BodyBytes -ContentType "application/json" -BudgetMs $BudgetMs -RetryWithinBudget:($BudgetMs -gt 0))
}

function Get-TvSecondaryTarget {
    param([string]$PrimaryAccount)
    $value = Get-TvAutomationVariable "TenuVaultSecondaryStorage"
    if (-not $value -or $value -eq "off") { return }
    if ($value -notmatch '^/subscriptions/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/resourceGroups/[\w.()-]+/providers/Microsoft\.Storage/storageAccounts/([a-z0-9]{3,24})/blobServices/default/containers/((?-i:[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]))\z' -or $Matches[1] -eq $PrimaryAccount) {
        throw "TenuVaultSecondaryStorage must name a container in a separate storage account."
    }
    return @{ Account = $Matches[1].ToLowerInvariant(); Container = $Matches[2].ToLowerInvariant() }
}

# Azure Storage starts a listing with a byte order mark, which the XML cast does not accept.
function ConvertFrom-TvBlobListing {
    param([string]$Text)
    return [xml]$Text.TrimStart([char]0xFEFF)
}

# Azure Automation stops a cloud job after three hours without running its error handling. The copy ends
# before that, so the primary backup's result is always reported.
$script:CopyLimitMinutes = 150
$script:CopyDeadline = $null
$script:ReportFirstMinutes = 120
# The audit archive comes before the manifest, so it leaves time to write that and the result.
$script:ArchiveLimitMinutes = 170
# The change report has a limit of its own, which leaves time to report the backup's result.
$script:ReportLimitMinutes = 165
$script:LimitedStep = "copy"
function Get-TvCopyTimeError {
    if ($script:LimitedStep -eq "report") { return "The run took more than $script:ReportLimitMinutes minutes, so the change report was stopped." }
    return "The run took more than $script:CopyLimitMinutes minutes, so the second copy was stopped."
}
function Get-TvCopyTimeLeft {
    if (-not $script:CopyDeadline) { return $null }
    $left = ($script:CopyDeadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($left -le 0) { throw (Get-TvCopyTimeError) }
    return [int][Math]::Min(300000, [Math]::Max(1, $left))
}

function Get-TvCopyFolderBlobs {
    param([string]$Account, [string]$Container, [string]$Prefix, [string]$Token)
    $base = "https://$Account.blob.core.windows.net/$Container`?restype=container&comp=list&prefix=$([uri]::EscapeDataString($Prefix))"
    $headers = @{ "x-ms-version" = "2021-12-02"; "x-ms-date" = [DateTime]::UtcNow.ToString("R") }
    $blobs = [System.Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
    $markers = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $next = ""
    do {
        [void](Get-TvCopyTimeLeft)
        $uri = if ($next) { "$base&marker=$([uri]::EscapeDataString($next))" } else { $base }
        $page = ConvertFrom-TvBlobListing (Invoke-TvHttp -Uri $uri -Token $Token -Headers $headers -MaxBytes (16MB)).Text
        foreach ($blob in $page.EnumerationResults.Blobs.Blob) {
            if (-not $blob) { continue }
            $name = [string]$blob.Name
            $length = [long]0
            if (-not $name.StartsWith($Prefix, [StringComparison]::Ordinal) -or
                -not [long]::TryParse([string]$blob.Properties.'Content-Length', [ref]$length) -or $length -lt 0) {
                throw "Azure returned an invalid backup blob listing."
            }
            $blobs.Add($name, @{ Length = $length; ETag = [string]$blob.Properties.Etag })
        }
        $next = [string]$page.EnumerationResults.NextMarker
        if ($next -and -not $markers.Add($next)) { throw "Azure repeated a backup blob listing page." }
    } while ($next)
    return ,$blobs
}

function Copy-TvBackupBlob {
    param([hashtable]$Context, [hashtable]$Target, [string]$Name, [string]$ETag, [switch]$VerifyExisting)
    if (-not $ETag) { throw "Azure did not return a source blob ETag." }
    [void](Get-TvCopyTimeLeft)
    $source = Get-TvBlobTarget $Context.StorageAccount $Name
    $destination = Get-TvBlobTarget $Target.Account $Name $Target.Container
    # Put Blob From URL accepts the storage bearer token separately for source and destination.
    $headers = @{
        "x-ms-version" = "2021-12-02"
        "x-ms-date" = [DateTime]::UtcNow.ToString("R")
        "x-ms-blob-type" = "BlockBlob"
        "x-ms-copy-source" = $source.Uri
        "x-ms-copy-source-authorization" = "Bearer $($Context.StorageToken)"
        "x-ms-source-if-match" = '"' + $ETag.Trim('"') + '"'
        "If-None-Match" = "*"
    }
    try {
        $response = Invoke-TvHttp -Uri $destination.Uri -Token $Context.StorageToken -Method Put -Headers $headers -BodyBytes ([byte[]]@())
    } catch [TvHttpError] {
        # A prior HTTP attempt can commit a data blob before its response is lost. The
        # destination listing checks that the create-only write left a blob of the right size. An
        # identity that may only create blobs gets 403 for one that is already there.
        if ($VerifyExisting -and $_.Exception.Message -cin @("HTTP 409 BlobAlreadyExists", "HTTP 412 ConditionNotMet", "HTTP 403 UnauthorizedBlobOverwrite")) { return $true }
        throw
    }
    if ($response.Status -ne 201) { throw "Azure did not confirm the synchronous blob copy." }
}

function Copy-TvBackupToSecondary {
    param([hashtable]$Context, [hashtable]$Target, [string]$Folder, [int]$Saved, [AllowNull()][object]$AuditArchive)
    $audit = "$Folder/$script:AuditArchiveFile"
    $prefix = "$Folder/"
    $manifest = "$Folder/metadata.json"
    $owner = "$Folder/.tenuvault-owner.json"
    $source = Get-TvCopyFolderBlobs $Context.StorageAccount $script:Container $prefix $Context.StorageToken
    # Left over from an upload the backup never confirmed: nothing names it, so nothing could check it.
    if (-not $AuditArchive) { [void]$source.Remove($audit) }
    # Every policy, the claim, the manifest and the archive when there is one: a missing policy is never made up for by another file.
    if ($source.Count -lt ($Saved + 2 + [int][bool]$AuditArchive) -or -not $source.ContainsKey($manifest) -or -not $source.ContainsKey($owner) -or
        ($AuditArchive -and -not $source.ContainsKey($audit))) {
        throw "The primary backup listing does not match the completed backup."
    }
    # Claim the destination folder first. Publish the manifest only after all its data verifies.
    if (Copy-TvBackupBlob $Context $Target $owner $source[$owner].ETag -VerifyExisting) {
        $markers = foreach ($blob in (Get-TvBlobTarget $Context.StorageAccount $owner), (Get-TvBlobTarget $Target.Account $owner $Target.Container)) {
            (Invoke-TvHttp -Uri $blob.Uri -Token $Context.StorageToken -Headers @{ "x-ms-version" = "2021-12-02" } -MaxBytes 65536).Text
        }
        if ($markers[0] -cne $markers[1]) { throw "The secondary container already holds another backup named $Folder." }
    }
    foreach ($name in $source.Keys) {
        if ($name -cne $owner -and $name -cne $manifest) { [void](Copy-TvBackupBlob $Context $Target $name $source[$name].ETag -VerifyExisting) }
    }
    $copied = Get-TvCopyFolderBlobs $Target.Account $Target.Container $prefix $Context.StorageToken
    if ($copied.Count -ne ($source.Count - 1)) { throw "Secondary copy verification failed: blob counts differ." }
    foreach ($name in $copied.Keys) {
        if ($name -ceq $manifest -or -not $source.ContainsKey($name) -or $copied[$name].Length -ne $source[$name].Length) {
            throw "Secondary copy verification failed: blob names or sizes differ."
        }
    }
    if ($AuditArchive) {
        # The manifest names this file with its hash, so the copy is checked against it.
        $blob = Get-TvBlobTarget $Target.Account $audit $Target.Container
        $copiedAudit = Invoke-TvHttp -Uri $blob.Uri -Token $Context.StorageToken -Headers @{ "x-ms-version" = "2021-12-02" } -MaxBytes $script:MaxBlobBytes -BytesOnly
        if ((Get-TvSha256Hex $copiedAudit.Bytes) -cne [string]$AuditArchive.sha256) { throw "Secondary copy verification failed: the Intune audit archive differs." }
    }
    # The final, conditional synchronous copy guarantees the full source manifest was written.
    if (Copy-TvBackupBlob $Context $Target $manifest $source[$manifest].ETag -VerifyExisting) {
        # The answer of the first attempt was lost. Its size shows that it arrived.
        $written = (Get-TvCopyFolderBlobs $Target.Account $Target.Container $manifest $Context.StorageToken)[$manifest]
        if (-not $written -or $written.Length -ne $source[$manifest].Length) { throw "Secondary copy verification failed: the manifest differs." }
    }
}

# ---------------------------------------------------------------------------
# The result note for the notification watcher (mirror src/shared/notifications/cloud-outcome.ts)
# ---------------------------------------------------------------------------
# The notification watcher never opens backups or the status blob: backups from runbooks
# before 1.2.0 are sealed with the recovery key, which it never has, and policy content stays
# out of its reach. So it alerts on this note. The note goes to a container of its
# own, never to intune-backups and never to the watcher's state container (where this
# identity could otherwise rewrite the watcher's state), and carries a fixed set of fields: status, folder
# name, counts, failed type names, run id and time. When change reports are enabled,
# the note can also carry policy counts and a small sample of names for mass change alerts.
# It is best effort: a missing container (no watcher set up) or a missing role never
# changes the backup's own result.

$script:OutcomeContainer = "tenuvault-backup-results"
$script:OutcomeSent = $false

function Send-TvBackupOutcome {
    param(
        [Parameter(Mandatory)][string]$Account,
        [Parameter(Mandatory)][string]$Token,
        [Parameter(Mandatory)][string]$TenantId,
        [Parameter(Mandatory)][string]$RunId,
        [Parameter(Mandatory)][ValidateSet("Success", "CompletedWithWarnings", "Failed")][string]$Status,
        [AllowNull()][string]$BackupFolder,
        [AllowNull()][object]$TotalPolicies,
        [int]$Failures = 0,
        [string[]]$FailedTypes = @(),
        # How the run started (Get-TvRunTrigger), so the watcher's alert names a run started by hand.
        [ValidateSet("scheduled", "manual")][string]$Trigger = "scheduled",
        [ValidateSet("Verified", "Failed", "Skipped")][string]$SecondaryCopy,
        [switch]$AuditArchiveOnlyWarning,
        [AllowNull()][object]$Comparison,
        [DateTime]$FinishedAt = [DateTime]::UtcNow
    )
    # One note per run: the failure path can follow a Failed result that was already noted.
    if ($script:OutcomeSent) { return }
    $script:OutcomeSent = $true
    $note = [ordered]@{
        schema        = "tenuvault.cloud-backup-outcome/v1"
        tenantId      = $TenantId.ToLowerInvariant()
        runId         = $RunId
        status        = $Status
        backupFolder  = if ($BackupFolder) { $BackupFolder } else { $null }
        finishedAt    = $FinishedAt.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
        totalPolicies = if ($null -ne $TotalPolicies) { [int]$TotalPolicies } else { $null }
        failures      = [int]$Failures
        failedTypes   = @($FailedTypes | Where-Object { $_ } | Select-Object -First 10 | ForEach-Object { [string]$_ })
        trigger       = $Trigger
    }
    if ($BackupProfile) { $note.profile = $BackupProfile }
    if ($SecondaryCopy) { $note.secondaryCopy = $SecondaryCopy }
    if ($AuditArchiveOnlyWarning) { $note.auditArchiveOnlyWarning = $true }
    $name = if ($BackupFolder) { $BackupFolder } else { "run-$RunId" }
    $uri = "https://$Account.blob.core.windows.net/$script:OutcomeContainer/cloud-backup-outcomes/$([uri]::EscapeDataString($name)).json"
    $headers = @{
        "x-ms-blob-type" = "BlockBlob"
        "x-ms-version"   = "2021-12-02"
        "x-ms-date"      = [DateTime]::UtcNow.ToString("R", [Globalization.CultureInfo]::InvariantCulture)
        "If-None-Match"  = "*"
    }
    try {
        # Made only for a complete primary backup, also when its second copy failed.
        if ($Comparison) { $note.comparison = $Comparison }
        $body = [Text.Encoding]::UTF8.GetBytes(($note | ConvertTo-Json -Compress -Depth 8))
        if ($body.Length -gt 4096 -and $Comparison) {
            foreach ($group in $Comparison.Values) { $group.items = @($group.items | Select-Object -First 1) }
            $body = [Text.Encoding]::UTF8.GetBytes(($note | ConvertTo-Json -Compress -Depth 8))
        }
        [void](Invoke-TvHttp -Uri $uri -Token $Token -Method "Put" -Headers $headers -BodyBytes $body -ContentType "application/json")
        Write-Output "Left the result ($Status) for the notification watcher."
    } catch [TvHttpError] {
        $code = $_.Exception.Status
        if ($code -eq 404) { Write-Output "No $script:OutcomeContainer container in this storage account, so no backup alert is sent. Run the cloud backup setup again to create it." }
        elseif ($_.Exception.StorageCode -eq "AuthorizationFailure") { Write-Output "No backup alert is sent. $($_.Exception.Message)" }
        elseif ($_.Exception.StorageCode -eq "AuthorizationPermissionMismatch") { Write-Output "The cloud backup identity cannot write to $script:OutcomeContainer, so no backup alert is sent. Run the cloud backup setup again to grant it. (HTTP 403, AuthorizationPermissionMismatch)" }
        elseif ($code -in @(409, 412)) { Write-Output "The result for this backup was already left for the notification watcher." }
        else { Write-Output "Could not leave the result for the notification watcher: $(Get-TvSafeError $_.Exception.Message)" }
    } catch {
        Write-Output "Could not leave the result for the notification watcher: $(Get-TvSafeError $_.Exception.Message)"
    }
}

function Get-TvTokenClaims {
    param([string]$Token)
    try {
        $part = $Token.Split(".")[1].Replace("-", "+").Replace("_", "/")
        $part = $part.PadRight($part.Length + (4 - $part.Length % 4) % 4, "=")
        return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($part)) | ConvertFrom-Json
    } catch { }
}

# Audit receipts live alongside result notes under their own prefix. The notification watcher
# only consumes cloud-backup-outcomes. Receipt replay never repeats a Graph backup.
function Get-TvAuditPrincipal {
    param([string]$Token, [string]$TenantId)
    try {
        $claims = Get-TvTokenClaims $Token
        if ($claims.tid -eq $TenantId -and $claims.oid -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { return [string]$claims.oid }
    } catch { }
    return "unknown"
}

function New-TvAuditFile {
    param([hashtable]$Context, [string]$RunId, [string]$Status, [string]$BackupFolder, [int]$TotalPolicies, [int]$Failures, [string]$Trigger, [string]$Reason, [string]$Timestamp)
    $tenant = $Context.TenantId.ToLowerInvariant()
    if ($Timestamp -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$') {
        $timestamp = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
    }
    $eventId = "$tenant-$RunId"
    $statusName = switch ($Status) { "Success" { "completed" } "CompletedWithWarnings" { "warnings" } "Uncertain" { "uncertain" } default { "failed" } }
    $principalId = Get-TvAuditPrincipal $Context.StorageToken $tenant
    $entry = [ordered]@{
        id = $eventId; timestamp = $timestamp
        eventType = if ($statusName -in @("failed", "uncertain")) { "BACKUP_FAILED" } else { "BACKUP_COMPLETED" }
        severity = switch ($statusName) { "completed" { "INFO" } "warnings" { "WARNING" } "uncertain" { "WARNING" } default { "ERROR" } }
        user = [ordered]@{ id = $principalId; email = ""; name = "Cloud backup managed identity"; tenantId = $tenant }
        action = "Complete backup"
        resource = [ordered]@{ type = "backup"; id = if ($BackupFolder) { $BackupFolder } else { $RunId }; name = "Complete backup" }
        result = switch ($statusName) { "completed" { "SUCCESS" } "warnings" { "PARTIAL" } "uncertain" { "PARTIAL" } default { "FAILURE" } }
        context = [ordered]@{ ipAddress = "unknown"; userAgent = "TenuVault Cloud Backup"; correlationId = $RunId }
        job = [ordered]@{
            operationId = $RunId; runId = $RunId; stage = "terminal"; producer = "cloud-runbook"; status = $statusName
            registrationId = if ($principalId -ne "unknown") { $principalId } else { $null }
            trigger = $Trigger; producerVersion = $script:RunbookVersion; reason = $Reason
            counts = [ordered]@{ saved = $TotalPolicies; failures = $Failures }
        }
    }
    return [ordered]@{
        date = $timestamp.Substring(0, 10); entries = @($entry); version = "2.0"
        metadata = [ordered]@{ createdAt = $timestamp; lastModified = $timestamp; entryCount = 1 }
    }
}

class TvAuditBudgetError : System.Exception {
    [int]$Status
    TvAuditBudgetError() : base("Cloud backup audit reached its request or time budget.") { }
    TvAuditBudgetError([int]$status) : base("Cloud backup audit reached its request or time budget.") { $this.Status = $status }
}

function Get-TvAuditRequestBudget {
    param([hashtable]$Context)
    # Each audit request has one attempt, with a shorter limit if the phase is nearly out of time.
    $timeoutMs = 2000
    if ($Context.AuditBudget) {
        $budget = $Context.AuditBudget
        $left = [int]($budget.Seconds * 1000 - $budget.Clock.ElapsedMilliseconds)
        if ($budget.Requests -le 0 -or $left -le 0) { throw [TvAuditBudgetError]::new() }
        $budget.Requests--
        $timeoutMs = [Math]::Min($timeoutMs, $left)
    }
    return @{ BudgetMs = $timeoutMs }
}

function Invoke-TvAuditStorage {
    param([hashtable]$Context, [string]$Container, [string]$Path, [string]$Method = "Get", [string]$Body, [hashtable]$Options = @{})
    $uri = "https://$($Context.StorageAccount).blob.core.windows.net/$Container$Path"
    $headers = @{ "x-ms-version" = "2021-12-02"; "x-ms-date" = [DateTime]::UtcNow.ToString("R") }
    foreach ($key in $Options.Keys) { $headers[$key] = $Options[$key] }
    $requestBudget = Get-TvAuditRequestBudget $Context
    if ($Method -eq "Put") {
        $headers["x-ms-blob-type"] = "BlockBlob"
        return Invoke-TvHttp -Uri $uri -Token $Context.StorageToken -Method $Method -Headers $headers -BodyBytes ([Text.Encoding]::UTF8.GetBytes($Body)) -ContentType "application/json" -MaxBytes 32768 @requestBudget
    }
    return Invoke-TvHttp -Uri $uri -Token $Context.StorageToken -Method $Method -Headers $headers -MaxBytes 32768 @requestBudget
}

function Set-TvAuditImmutable {
    param([hashtable]$Context, [string]$Container, [string]$Path, [string]$Body, [hashtable]$Options = @{})
    $Options["If-None-Match"] = "*"
    try {
        [void](Invoke-TvAuditStorage $Context $Container $Path "Put" $Body $Options)
    }
    catch [TvHttpError] {
        if ($_.Exception.Status -notin @(0, 403, 409, 412, 500, 502, 503, 504)) { throw }
        $existing = Invoke-TvAuditStorage $Context $Container $Path
        if ($existing.Text -cne $Body) { throw "The audit event could not be confirmed." }
    }
}

function ConvertTo-TvSafeAuditFile {
    param([hashtable]$Context, [string]$ReceiptPath, [object]$Receipt)
    # Receipts from earlier runs may sit in shared storage. Rebuild the safe file from the
    # explicit receipt schema rather than relaying stored request bodies or arbitrary text.
    $file = $Receipt.file
    $entry = @($file.entries)[0]
    $job = $entry.job
    $tenant = $Context.TenantId.ToLowerInvariant()
    $guid = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    if ($Receipt.delivered -isnot [bool] -or $entry.user.tenantId -cne $tenant -or $job.runId -notmatch $guid -or $entry.id -cne "$tenant-$($job.runId)" -or
        $entry.timestamp -notmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' -or
        $ReceiptPath -cne "/audit-receipts/$tenant/$($entry.timestamp.Substring(0, 10))-$($job.runId).json") { throw "Invalid cloud audit receipt." }
    [void][DateTime]::ParseExact($entry.timestamp, "yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
    $status = switch ($job.status) { "completed" { "Success" } "warnings" { "CompletedWithWarnings" } "failed" { "Failed" } "uncertain" { "Uncertain" } default { throw "Invalid cloud audit status." } }
    $folder = if ($entry.resource.id -match '^backup-\d{4}-\d{2}-\d{2}-\d{6}$') { $entry.resource.id }
    $reason = if ($job.reason -in @("BACKUP_FAILED", "BACKUP_WARNINGS", "FOLDER_CLAIM_FAILED", "GRAPH_START_FAILED", "GRAPH_LIST_FAILED", "WRITE_UNCONFIRMED")) { $job.reason }
    $trigger = if ($job.trigger -eq "manual") { "manual" } else { "scheduled" }
    $safe = New-TvAuditFile $Context $job.runId $status $folder ([int]$job.counts.saved) ([int]$job.counts.failures) $trigger $reason
    $safeEntry = $safe.entries[0]
    $safeEntry.user.id = if ($entry.user.id -match $guid) { $entry.user.id } else { "unknown" }
    $safeEntry.job.registrationId = if ($entry.user.id -match $guid) { $entry.user.id } else { $null }
    $safeEntry.job.producerVersion = if ($job.producerVersion -match '^\d{1,4}\.\d{1,4}\.\d{1,4}$') { $job.producerVersion } else { $script:RunbookVersion }
    # Keep the type of an event already written by 1.5.0 if its receipt acknowledgement was lost.
    if ($status -eq "Uncertain" -and $entry.eventType -eq "BACKUP_COMPLETED") { $safeEntry.eventType = "BACKUP_COMPLETED" }
    $safeEntry.timestamp = $entry.timestamp; $safe.date = $entry.timestamp.Substring(0, 10)
    $safe.metadata.createdAt = $entry.timestamp; $safe.metadata.lastModified = $entry.timestamp
    return $safe
}

function Publish-TvAuditReceipt {
    param([hashtable]$Context, [string]$ReceiptPath, [object]$Receipt, [switch]$WithoutReceipt)
    $safe = ConvertTo-TvSafeAuditFile $Context $ReceiptPath $Receipt
    $safeEntry = $safe.entries[0]
    $path = Get-TvAuditEventPath $Context.TenantId.ToLowerInvariant() $safe.date $safeEntry.job.runId
    Set-TvAuditImmutable $Context "audit-logs" $path ($safe | ConvertTo-Json -Depth 10 -Compress) @{
        "x-ms-meta-audit_timestamp" = $safeEntry.timestamp; "x-ms-meta-audit_entries" = "1"
    }
    if ($WithoutReceipt) { return }
    $ack = @{ delivered = $true; file = $safe } | ConvertTo-Json -Depth 12 -Compress
    [void](Invoke-TvAuditStorage $Context $script:OutcomeContainer $ReceiptPath "Put" $ack)
}

function Read-TvAuditRecord {
    param([hashtable]$Context, [string]$Path, [string]$Container = $script:OutcomeContainer)
    try {
        $record = ConvertFrom-TvJson (Invoke-TvAuditStorage $Context $Container $Path).Text
        if ($record -isnot [System.Collections.IDictionary]) { throw "Invalid cloud audit record." }
        return $record
    }
    catch [TvHttpError] { if ($_.Exception.Status -ne 404) { throw } }
}

function Read-TvAuditPage {
    param([hashtable]$Context, [string]$Prefix, [string]$Marker, [string]$BeforeDate = "")
    $query = "?restype=container&comp=list&maxresults=5&prefix=$([uri]::EscapeDataString($Prefix))&marker=$([uri]::EscapeDataString($Marker))"
    $listing = ConvertFrom-TvBlobListing (Invoke-TvAuditStorage $Context $script:OutcomeContainer $query).Text
    if (-not $listing.EnumerationResults) { throw "Invalid cloud audit receipt listing." }
    $remaining = 0
    $reachedRecent = $false
    foreach ($blob in @($listing.EnumerationResults.Blobs.Blob)) {
        $name = [string]$blob.Name
        if ($name -notmatch "^audit-receipts/$($Context.TenantId.ToLowerInvariant())/(\d{4}-\d{2}-\d{2})-[a-f0-9-]{36}\.json$" -or
            -not $name.StartsWith($Prefix, [StringComparison]::Ordinal)) { continue }
        if ($BeforeDate -and [string]::CompareOrdinal($Matches[1], $BeforeDate) -ge 0) {
            $reachedRecent = $true
            break
        }
        try {
            $receipt = Read-TvAuditRecord $Context "/$name"
            if ($null -eq $receipt) { continue }
            [void](ConvertTo-TvSafeAuditFile $Context "/$name" $receipt)
        } catch [TvAuditBudgetError] { throw }
        catch {
            $remaining++
            $Context.AuditReplayIncomplete = $true
            Write-Error -ErrorAction Continue "A cloud backup audit receipt could not be checked."
            continue
        }
        if (-not $receipt.delivered) {
            try { Publish-TvAuditReceipt $Context "/$name" $receipt }
            catch [TvAuditBudgetError] { throw }
            catch { $remaining++; Write-Error -ErrorAction Continue "A cloud backup audit receipt is waiting for delivery." }
        }
    }
    $next = if (-not $reachedRecent) { [string]$listing.EnumerationResults.NextMarker } else { "" }
    if ($next -and $next -ceq $Marker) { throw "Storage returned a repeated audit receipt cursor." }
    return @{ Count = $remaining; Next = $next }
}

function Get-TvAuditReceiptPath {
    param([string]$Tenant, [string]$Date, [string]$RunId)
    return "/audit-receipts/$Tenant/$Date-$RunId.json"
}

function Get-TvAuditEventPath {
    param([string]$Tenant, [string]$Date, [string]$RunId)
    return "/$($Date.Replace('-', '/'))/audit-log-$($Date.Replace('-', ''))-event-$Tenant-$RunId.json"
}

function Get-TvInterruptedAuditReceipt {
    param([hashtable]$Context, [object]$Checkpoint, [datetime]$Started)
    $tenant = $Context.TenantId.ToLowerInvariant()
    $id = $Checkpoint.runId
    $terminal = Read-TvAuditRecord $Context "/audit-runs/$tenant/$id/terminal.json"
    if ($null -ne $terminal) {
        [void](ConvertTo-TvSafeAuditFile $Context (Get-TvAuditReceiptPath $tenant $terminal.file.date $id) $terminal)
        return
    }
    # An attempt can cross midnight. Check the two possible terminal dates when the
    # checkpoint is absent, since a receipt or an event may have been saved independently.
    foreach ($day in @($Started, $Started.AddDays(1))) {
        $date = $day.ToString("yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture)
        $path = Get-TvAuditReceiptPath $tenant $date $id
        $receipt = Read-TvAuditRecord $Context $path
        if ($null -ne $receipt) {
            [void](ConvertTo-TvSafeAuditFile $Context $path $receipt)
            return
        }
        $file = Read-TvAuditRecord $Context (Get-TvAuditEventPath $tenant $date $id) "audit-logs"
        if ($null -ne $file) {
            [void](ConvertTo-TvSafeAuditFile $Context $path @{ file = $file; delivered = $true })
            return
        }
    }
    $timestamp = $Started.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
    $file = New-TvAuditFile $Context $id "Uncertain" $Checkpoint.folder 0 0 $Checkpoint.trigger "WRITE_UNCONFIRMED" $timestamp
    $principal = if ($Checkpoint.principalId -match '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { $Checkpoint.principalId }
    $file.entries[0].user.id = if ($principal) { $principal } else { "unknown" }
    $file.entries[0].job.registrationId = $principal
    return @{ delivered = $false; file = $file }
}

function Restore-TvAuditReceipts {
    param([hashtable]$Context, [string]$Marker, [string]$Cutoff)
    $tenant = $Context.TenantId.ToLowerInvariant()
    $prefix = "audit-runs/$tenant/"
    $query = "?restype=container&comp=list&maxresults=5&prefix=$([uri]::EscapeDataString($prefix))&marker=$([uri]::EscapeDataString($Marker))"
    $listing = ConvertFrom-TvBlobListing (Invoke-TvAuditStorage $Context $script:OutcomeContainer $query).Text
    if (-not $listing.EnumerationResults) { throw "Invalid cloud audit checkpoint listing." }
    foreach ($blob in @($listing.EnumerationResults.Blobs.Blob)) {
        $name = [string]$blob.Name
        if ($name -cnotmatch "^audit-runs/$tenant/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/(start|terminal)\.json$") { continue }
        $id = $Matches[1]
        $kind = $Matches[2]
        try {
            $checkpoint = Read-TvAuditRecord $Context "/$name"
            if ($null -eq $checkpoint) { continue }
            if ($kind -eq "start") {
                # Another job may be active. Wait past the sandbox's three-hour
                # execution limit before labeling a checkpoint from another job.
                $start = Get-TvStartCheckpointTime $checkpoint $id
                if ($start -gt [DateTime]::UtcNow.AddHours(-4)) { continue }
                $checkpoint = Get-TvInterruptedAuditReceipt $Context $checkpoint $start
                if (-not $checkpoint) { continue }
            }
            $date = [string]$checkpoint.file.date
            $path = Get-TvAuditReceiptPath $tenant $date $id
            $file = ConvertTo-TvSafeAuditFile $Context $path $checkpoint
            $existing = Read-TvAuditRecord $Context $path
            if ($null -ne $existing) {
                [void](ConvertTo-TvSafeAuditFile $Context $path $existing)
                continue
            }
            $receipt = @{ delivered = $false; file = $file }
            Set-TvAuditImmutable $Context $script:OutcomeContainer $path ($receipt | ConvertTo-Json -Depth 12 -Compress)
            if ([string]::CompareOrdinal($date, $Cutoff) -lt 0) { $Context.RecoveredOlderReceipts++ }
        } catch [TvAuditBudgetError] { throw }
        catch {
            $Context.AuditReplayIncomplete = $true
            Write-Error -ErrorAction Continue "A cloud backup audit checkpoint could not be checked."
        }
    }
    $next = [string]$listing.EnumerationResults.NextMarker
    if ($next -and $next -ceq $Marker) { throw "Storage returned a repeated audit checkpoint cursor." }
    return $next
}

function Read-TvAuditCursor {
    param([hashtable]$Context, [string]$Path)
    try {
        $response = Invoke-TvAuditStorage $Context $script:OutcomeContainer $Path
        $state = ConvertFrom-TvJson $response.Text
        if ($state -isnot [System.Collections.IDictionary] -or $state.days -isnot [System.Collections.IDictionary]) { throw "Invalid cloud audit cursor." }
        $counts = @($state.olderCount, $state.historyCount, $state.nextDay)
        foreach ($date in $state.days.Keys) {
            $day = $state.days[$date]
            if ($day -isnot [System.Collections.IDictionary] -or $date -notmatch '^\d{4}-\d{2}-\d{2}$' -or
                ($null -ne $day.marker -and $day.marker -isnot [string])) { throw "Invalid cloud audit day cursor." }
            $counts += @($day.count, $day.passCount)
        }
        foreach ($count in $counts) {
            if ($null -ne $count -and ($count -isnot [long] -or $count -lt 0 -or $count -gt [int]::MaxValue)) { throw "Invalid cloud audit cursor count." }
        }
        foreach ($marker in @($state.checkpointMarker, $state.historyMarker, $state.historyCutoff, $state.checkedThrough)) {
            if ($null -ne $marker -and $marker -isnot [string]) { throw "Invalid cloud audit cursor marker." }
        }
        return @{ State = $state; ETag = $response.ETag; StateLoaded = $true }
    } catch [TvHttpError] {
        if ($_.Exception.Status -ne 404) { throw }
        return @{ State = @{ days = @{}; olderCount = 0 } }
    }
}

function Save-TvAuditCursor {
    param([hashtable]$Context, [string]$Path, [hashtable]$Cursor)
    $options = if ($Cursor.ETag) { @{ "If-Match" = $Cursor.ETag } }
        elseif (-not $Cursor.StateLoaded) { @{ "If-None-Match" = "*" } }
        else { @{} }
    [void](Invoke-TvAuditStorage $Context $script:OutcomeContainer $Path "Put" ($Cursor.State | ConvertTo-Json -Depth 8 -Compress) $options)
}

function Invoke-TvAuditReplay {
    param([hashtable]$Context, [switch]$IncludeOlder, [datetime]$Today = [DateTime]::UtcNow.Date, [double]$Seconds = 25)
    $tenant = $Context.TenantId.ToLowerInvariant()
    $prefix = "audit-receipts/$tenant/"
    $path = "/audit-cursors/$tenant.json"
    $cutoff = $Today.AddDays(-13).ToString("yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture)
    $budget = @{ Clock = [System.Diagnostics.Stopwatch]::StartNew(); Seconds = $Seconds * 0.88; Requests = 127 }
    $Context.AuditBudget = $budget
    $Context.AuditReplayIncomplete = $false
    $incomplete = $false
    $state = $null
    try {
        if ($Context.PriorAuditRunId) {
            try {
                $priorId = $Context.PriorAuditRunId
                $checkpoint = Read-TvAuditRecord $Context "/audit-runs/$tenant/$priorId/start.json"
                $start = Get-TvStartCheckpointTime $checkpoint $priorId $Context.AuditJobId
                $receipt = Get-TvInterruptedAuditReceipt $Context $checkpoint $start
                if ($receipt) { Write-TvTerminalReceipt $Context $receipt }
            } catch {
                $incomplete = $true
                Write-Error -ErrorAction Continue "Cloud backup audit could not check the interrupted attempt."
            }
        }
        $cursor = Read-TvAuditCursor $Context $path
        $state = $cursor.State
        foreach ($date in @($state.days.Keys)) {
            if ([string]::CompareOrdinal($date, $cutoff) -ge 0) { continue }
            $state.olderCount += [int]$state.days[$date].count
            $state.days.Remove($date)
        }
        if ($IncludeOlder) {
            # Keep the last known count until a full pass can replace it. The cutoff is fixed
            # during that pass, even if the operator resumes it on a later UTC day.
            if (-not $state.historyCutoff) { $state.historyCutoff = $cutoff }
            $page = Read-TvAuditPage $Context $prefix ([string]$state.historyMarker) $state.historyCutoff
            $state.historyCount = [int]$state.historyCount + $page.Count
            $state.historyMarker = $page.Next
            if (-not $page.Next) {
                if ($state.historyCutoff -ceq $cutoff) { $state.olderCount = $state.historyCount }
                $state.checkedThrough = $state.historyCutoff
                $state.historyCutoff = $null
                $state.historyCount = 0
            }
        } else {
            # Check one terminal checkpoint page per run, sharing the receipt replay budget.
            $Context.RecoveredOlderReceipts = 0
            try {
                $state.checkpointMarker = Restore-TvAuditReceipts $Context ([string]$state.checkpointMarker) $cutoff
            } catch {
                $incomplete = $true
                Write-Error -ErrorAction Continue "Cloud backup audit checkpoints could not be fully checked."
            }
            if ($Context.RecoveredOlderReceipts -gt 0) {
                $state.olderCount += $Context.RecoveredOlderReceipts
                $state.checkedThrough = $null
            }
            $dates = @(0..13 | ForEach-Object { $Today.AddDays(-$_).ToString("yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture) })
            # One page per day per pass. A busy date can never consume every run's budget.
            $offset = [int]$state.nextDay % $dates.Count
            $dates = @(0..13 | ForEach-Object { $dates[($_ + $offset) % $dates.Count] })
            while ($dates.Count) {
                $moreDates = @()
                foreach ($date in $dates) {
                    if ($budget.Requests -lt 22 -or $budget.Clock.Elapsed.TotalSeconds -ge $budget.Seconds) { throw [TvAuditBudgetError]::new() }
                    $day = $state.days[$date]
                    if (-not $day) { $day = @{ count = 0 }; $state.days[$date] = $day }
                    $page = Read-TvAuditPage $Context "$prefix$date-" ([string]$day.marker)
                    $day.passCount = [int]$day.passCount + $page.Count
                    $day.marker = $page.Next
                    if ($page.Next) {
                        $day.count = [Math]::Max([int]$day.count, $day.passCount)
                        $moreDates += $date
                    } else {
                        $day.count = $day.passCount
                        $day.passCount = 0
                    }
                    $state.nextDay = ($Today - [datetime]::ParseExact($date, "yyyy-MM-dd", [Globalization.CultureInfo]::InvariantCulture)).Days + 1
                }
                $dates = $moreDates
            }
        }
    } catch [TvAuditBudgetError] { $incomplete = $true }
    catch {
        $incomplete = $true
        Write-Error -ErrorAction Continue "Cloud backup audit receipt history could not be fully checked."
    }
    if ($state) {
        try {
            # Reserve one final request and time to checkpoint the scan.
            $budget.Requests = 1
            $budget.Seconds = $Seconds
            Save-TvAuditCursor $Context $path $cursor
        } catch {
            $incomplete = $true
            Write-Error -ErrorAction Continue "Cloud backup could not save its audit receipt cursor. The next run will retry."
        }
    }
    $Context.Remove("AuditBudget")
    $older = [Math]::Max([long]$state.olderCount, [long]$state.historyCount)
    $remaining = $older
    foreach ($day in $state.days.Values) { $remaining += $day.count }
    return @{ Count = $remaining; Older = $older; More = $incomplete -or $Context.AuditReplayIncomplete -or [bool]@($state.days.Values | Where-Object { $_.marker }).Count; OlderUnchecked = $state.checkedThrough -cne $cutoff }
}

function Save-TvAuditReceipt {
    param([hashtable]$Context, [object]$Receipt)
    $file = $Receipt.file
    $runId = $file.entries[0].job.runId
    $path = Get-TvAuditReceiptPath $Context.TenantId.ToLowerInvariant() $file.date $runId
    $created = $false
    try {
        $existing = Read-TvAuditRecord $Context $path
        if ($null -ne $existing) {
            [void](ConvertTo-TvSafeAuditFile $Context $path $existing)
            if ($existing.delivered) { return }
            $Receipt = $existing
        } else {
            Set-TvAuditImmutable $Context $script:OutcomeContainer $path ($Receipt | ConvertTo-Json -Depth 12 -Compress)
            $created = $true
        }
    } catch {
        $Context.AuditReceiptFailed = $true
        $Context.AuditScanIncomplete = $true
        Write-Error "Cloud backup audit receipt could not be saved. Check access to the backup results container." -ErrorId "TenuVaultAuditReceiptFailed" -ErrorAction Continue
        try { Publish-TvAuditReceipt $Context $path $Receipt -WithoutReceipt }
        catch { $Context.AuditPending++ }
        return
    }
    try { Publish-TvAuditReceipt $Context $path $Receipt }
    catch {
        $Context.AuditPending++
        if ($created) { Register-TvPendingReceipt $Context $file.date }
        Write-Error -ErrorAction Continue "Cloud backup audit delivery is pending. The backup result is recorded separately."
    }
}

function Register-TvPendingReceipt {
    param([hashtable]$Context, [string]$Date)
    $path = "/audit-cursors/$($Context.TenantId.ToLowerInvariant()).json"
    try {
        $cursor = Read-TvAuditCursor $Context $path
        $day = $cursor.State.days[$Date]
        if (-not $day) { $day = @{ count = 0 }; $cursor.State.days[$Date] = $day }
        $day.count++
        Save-TvAuditCursor $Context $path $cursor
    } catch {
        $Context.AuditScanIncomplete = $true
        Write-Error -ErrorAction Continue "A pending audit receipt was saved but could not be added to the receipt count."
    }
}

function Write-TvTerminalAudit {
    param([hashtable]$Context, [string]$RunId, [string]$Status, [string]$BackupFolder, [int]$Saved, [int]$Failures, [string]$Trigger, [string]$Reason)
    $file = New-TvAuditFile $Context $RunId $Status $BackupFolder $Saved $Failures $Trigger $Reason
    Write-TvTerminalReceipt $Context @{ delivered = $false; file = $file }
}

function Write-TvTerminalReceipt {
    param([hashtable]$Context, [object]$Receipt)
    $tenant = $Context.TenantId.ToLowerInvariant()
    $id = $Receipt.file.entries[0].job.runId
    try {
        Set-TvAuditImmutable $Context $script:OutcomeContainer "/audit-runs/$tenant/$id/terminal.json" ($Receipt | ConvertTo-Json -Depth 12 -Compress)
    } catch {
        $Context.AuditScanIncomplete = $true
        Write-Error -ErrorAction Continue "Cloud backup audit could not checkpoint its terminal result."
    }
    Save-TvAuditReceipt $Context $Receipt
}

function Get-TvAutomationJobId {
    $job = $PSPrivateMetadata.JobId
    $id = [guid]::Empty
    if (([guid]::TryParse([string]$job.Guid, [ref]$id) -or [guid]::TryParse([string]$job, [ref]$id)) -and $id -ne [guid]::Empty) {
        return $id.ToString()
    }
}

function Get-TvStartCheckpointTime {
    param([object]$Checkpoint, [string]$RunId, [string]$JobId)
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $start = [DateTime]::ParseExact([string]$Checkpoint.startedAt, "o", $culture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    if ($Checkpoint.runId -cne $RunId -or ($JobId -and $Checkpoint.jobId -cne $JobId) -or
        $Checkpoint.folder -cne "backup-$(ConvertTo-TvFolderTimestamp $start)" -or $Checkpoint.trigger -cnotin @("manual", "scheduled")) {
        throw "Invalid cloud backup audit start checkpoint."
    }
    return $start
}

function Write-TvAuditStart {
    param([hashtable]$Context, [datetime]$Started, [string]$Trigger)
    $Context.AuditBudget = @{ Clock = [System.Diagnostics.Stopwatch]::StartNew(); Seconds = 2; Requests = 16 }
    try {
        $tenant = $Context.TenantId.ToLowerInvariant()
        $run = $Context.RunId
        $job = Get-TvAutomationJobId
        $start = [ordered]@{ jobId = $job; runId = $run; folder = "backup-$(ConvertTo-TvFolderTimestamp $Started)"
            startedAt = $Started.ToString("o", [Globalization.CultureInfo]::InvariantCulture); trigger = $Trigger
            principalId = Get-TvAuditPrincipal $Context.StorageToken $tenant }
        Set-TvAuditImmutable $Context $script:OutcomeContainer "/audit-runs/$tenant/$run/start.json" ($start | ConvertTo-Json -Compress)
        if ($job) {
            # The job index is only a hint for audit recovery. Each attempt gets its own
            # immutable start and terminal records, including attempts without a job ID.
            $path = "/audit-jobs/$tenant/$job.json"
            try {
                $previous = Read-TvAuditRecord $Context $path
                if ($null -ne $previous) {
                    if ($previous.runId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw "Invalid cloud audit job index." }
                    $Context.PriorAuditRunId = $previous.runId
                    $Context.AuditJobId = $job
                }
            } catch {
                $Context.AuditScanIncomplete = $true
                Write-Error -ErrorAction Continue "Cloud backup audit could not check the previous attempt for this job."
            }
            [void](Invoke-TvAuditStorage $Context $script:OutcomeContainer $path "Put" (@{ runId = $run } | ConvertTo-Json -Compress))
        }
    } catch {
        $Context.AuditScanIncomplete = $true
        Write-Error -ErrorAction Continue "Cloud backup audit could not save its start checkpoint or job index."
    } finally { $Context.Remove("AuditBudget") }
}

function Complete-TvAuditRun {
    param([hashtable]$Context, [string]$Status, [string]$BackupFolder, [int]$Saved, [int]$Failures, [string]$Trigger, [string]$Reason)
    $Context.AuditBudget = @{ Clock = [System.Diagnostics.Stopwatch]::StartNew(); Seconds = 3; Requests = 10 }
    try {
        Write-TvTerminalAudit $Context $Context.RunId $Status $BackupFolder $Saved $Failures $Trigger $Reason
    } catch {
        $Context.AuditScanIncomplete = $true
        Write-Error -ErrorAction Continue "Cloud backup audit could not record its terminal result."
    } finally { $Context.Remove("AuditBudget") }

    try {
        $replay = Invoke-TvAuditReplay $Context -Seconds 2
        $Context.AuditPending = [Math]::Max([long]$Context.AuditPending, [long]$replay.Count)
        $Context.AuditScanIncomplete = $Context.AuditScanIncomplete -or $replay.More
        $Context.AuditOlderPending = $replay.Older
        $Context.AuditOlderUnchecked = $replay.OlderUnchecked
    } catch {
        $Context.AuditScanIncomplete = $true
        $Context.AuditOlderUnchecked = $true
        Write-Error -ErrorAction Continue "Cloud backup audit receipt history could not be fully checked."
    }

    # Schedule already published. A separate record for this run cannot replace a concurrent run's result.
    try {
        $tenant = $Context.TenantId.ToLowerInvariant()
        $body = [ordered]@{
            TenantId = $tenant
            RunId = $Context.RunId
            AuditPending = $Context.AuditPending
            AuditScanIncomplete = [bool]$Context.AuditScanIncomplete
            AuditOlderPending = $Context.AuditOlderPending
            AuditOlderUnchecked = [bool]$Context.AuditOlderUnchecked
            AuditReceiptFailed = [bool]$Context.AuditReceiptFailed
            AuditDeliveryPending = ($Context.AuditPending -gt 0)
        } | ConvertTo-Json -Compress
        [void](Invoke-TvAuditStorage $Context $script:OutcomeContainer "/audit-status/$tenant/$($Context.RunId).json" "Put" $body)
    } catch {
        Write-Error -ErrorAction Continue "Cloud backup audit status could not be published. Check the Automation job output."
    }
}

# ---------------------------------------------------------------------------
# Microsoft Graph reads (mirror src/shared/intune/read.ts)
# ---------------------------------------------------------------------------

function Get-TvGraphUrl {
    param([Parameter(Mandatory)][string]$Path)
    if ($Path.StartsWith("https://", [StringComparison]::OrdinalIgnoreCase)) {
        if (-not ([uri]$Path).Host.Equals("graph.microsoft.com")) { throw "Invalid Graph continuation link" }
        return $Path
    }
    return "$script:GraphBeta/$Path"
}

function Invoke-TvGraphGet {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Token)
    $headers = @{ Accept = "application/json" }
    # Without it Graph returns newer Windows 365 values, such as the license types of Frontline and Reserve, as a placeholder.
    if ($Path.Contains("/virtualEndpoint/")) { $headers.Prefer = "include-unknown-enum-members" }
    $result = Invoke-TvHttp -Uri (Get-TvGraphUrl $Path) -Token $Token -Method "Get" -Headers $headers
    # Preserve a root array so the collection validator can reject it as an invalid envelope.
    return ,(ConvertFrom-TvJson $result.Text)
}

function Invoke-TvGraphDetail {
    param([string]$Path, [string]$Token, [string]$Id, [switch]$ValueObject)
    $detail = Invoke-TvGraphGet $Path $Token
    if ($detail -isnot [System.Collections.IDictionary] -or $detail.psbase.Keys -ccontains "@odata.nextLink") {
        throw "Microsoft Graph did not return a single policy object"
    }
    $matchesId = $Id -and $detail.psbase.Keys -ccontains "id" -and $detail["id"] -is [string] -and $detail["id"] -ceq $Id
    $value = $detail["value"]
    if ($ValueObject -and $value -is [System.Collections.IDictionary] -and (-not $matchesId -or $value.psbase.Keys -ccontains "id")) {
        $detail = $value
        $matchesId = $Id -and $detail.psbase.Keys -ccontains "id" -and $detail["id"] -is [string] -and $detail["id"] -ceq $Id
    }
    if ($detail.psbase.Keys -ccontains "@odata.nextLink" -or
        ($detail["value"] -is [array] -and (-not $matchesId -or $detail.psbase.Keys -ccontains "@odata.count"))) {
        throw "Microsoft Graph did not return a single policy object"
    }
    if ($Id -and -not $matchesId) {
        throw "Microsoft Graph returned a policy without the requested id"
    }
    return $detail
}

function Get-TvGraphReadError {
    param([Exception]$Exception)
    if ($Exception -is [TvHttpError] -and $Exception.Status) { return "HTTP $($Exception.Status)" }
    return Get-TvSafeError $Exception.Message
}

function Test-TvGraphListPage {
    param([object]$Page, [uri]$Start, [System.Collections.Generic.HashSet[string]]$Seen)
    if ($Page -isnot [System.Collections.IDictionary] -or $Page.psbase.Keys -cnotcontains "value" -or $Page["value"] -isnot [array]) {
        throw "Graph returned an invalid policy collection"
    }
    foreach ($item in $Page["value"]) {
        if ($item -isnot [System.Collections.IDictionary] -or $item.psbase.Keys -cnotcontains "id" -or
            $item["id"] -isnot [string] -or [string]::IsNullOrWhiteSpace($item["id"])) {
            throw "Microsoft Graph returned a collection entry without id"
        }
    }
    if ($Page.psbase.Keys -cnotcontains "@odata.nextLink") { return }
    $next = $Page["@odata.nextLink"]
    $parsed = $null
    if ($next -isnot [string] -or $next -notmatch '^https://[^/]' -or $next -cne $next.Trim() -or
        ($next -split '\?', 2)[0] -match '[\s\\#]' -or $next -match '[\t\r\n\\#]' -or
        -not [uri]::TryCreate($next, [UriKind]::Absolute, [ref]$parsed) -or
        $parsed.Scheme -ne "https" -or $parsed.Authority -ne $Start.Authority -or $parsed.UserInfo -or
        -not $parsed.AbsolutePath.Equals($Start.AbsolutePath, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Graph returned an invalid continuation link"
    }
    if (-not $Seen.Add($parsed.AbsoluteUri)) { throw "Graph returned a repeated continuation link" }
    return $next
}

function Invoke-TvGraphList {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Token, [object]$ExpandedPage)
    $items = [System.Collections.Generic.List[object]]::new()
    $next = Get-TvGraphUrl $Path
    $start = [uri]$next
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    [void]$seen.Add($start.AbsoluteUri)
    $pages = 0
    while ($next) {
        if (++$pages -gt 1000) { throw "Graph listing did not finish after 1000 pages" }
        try {
            $page = if ($pages -eq 1 -and $PSBoundParameters.ContainsKey("ExpandedPage")) { $ExpandedPage }
                else { ,(Invoke-TvGraphGet $next $Token) }
        } catch [TvHttpError] {
            $_.Exception.ContinuationPage = $pages -gt 1
            throw
        }
        $next = Test-TvGraphListPage $page $start $seen
        $items.AddRange($page["value"])
    }
    return $items
}

function Complete-TvGraphExpansion {
    param([object]$Value, [string]$Path, [string]$Token, [string[]]$Collections, [string[]]$NoExpansionFallback, [string]$Prefix = "")
    if ($Value -is [array]) {
        foreach ($entry in $Value) {
            $id = Get-TvProp $entry "id"
            $entryPath = if ($Path -and $id -is [string] -and $id) { "$Path/$([uri]::EscapeDataString($id))" } else { "" }
            Complete-TvGraphExpansion $entry $entryPath $Token $Collections $NoExpansionFallback $Prefix
        }
        return
    }
    if ($Value -isnot [System.Collections.IDictionary]) { return }
    $suffix = "@odata.nextLink"
    $keys = @(Get-TvKeys $Value)
    $expanded = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($property in $Collections) {
        if (-not $property.Contains(".")) { [void]$expanded.Add($property) }
    }
    foreach ($key in $keys) {
        if ($key.EndsWith($suffix, [StringComparison]::Ordinal)) { [void]$expanded.Add($key.Substring(0, $key.Length - $suffix.Length)) }
    }
    # Every collection requested through Expand in the registry returns entities keyed by id.
    foreach ($property in $expanded) {
        if (-not $Path) { throw "Graph returned an invalid expanded collection" }
        $key = "$property$suffix"
        if ($Collections -ccontains $property -and $keys -cnotcontains $property) {
            if ($NoExpansionFallback -ccontains "$Prefix$property") { throw "Microsoft Graph did not return the expanded collection $Prefix$property" }
            $Value[$property] = @(Invoke-TvGraphList "$Path/$property" $Token)
        } else {
            $page = [ordered]@{ value = $Value[$property] }
            if ($keys -ccontains $key) { $page[$suffix] = $Value[$key] }
            $Value[$property] = @(Invoke-TvGraphList "$Path/$property" $Token -ExpandedPage $page)
        }
        $Value.Remove($key)
    }
    foreach ($key in @(Get-TvKeys $Value)) {
        $childPath = if ($Path) { "$Path/$key" } else { "" }
        $prefixKey = "$key."
        $nested = @(foreach ($property in $Collections) {
            if ($property.StartsWith($prefixKey, [StringComparison]::Ordinal)) { $property.Substring($prefixKey.Length) }
        })
        Complete-TvGraphExpansion $Value[$key] $childPath $Token $nested $NoExpansionFallback "$Prefix$prefixKey"
    }
}

function Get-TvDetailPath {
    param([Parameter(Mandatory)][hashtable]$Type, [Parameter(Mandatory)][string]$Id)
    if ($Type.Singleton) { return [string]$Type.Path }
    $query = @()
    if ($Type.Expand) { $query += "`$expand=$($Type.Expand)" }
    if ($Type.Select) { $query += "`$select=$($Type.Select)" }
    $path = "$($Type.Path)/$([uri]::EscapeDataString($Id))"
    if ($query.Count) { $path += "?" + ($query -join "&") }
    return $path
}

# The encrypted OMA-URI settings of a device configuration profile, like the registry secrets.
function Get-TvEncryptedOmaSettings {
    param([Parameter(Mandatory)][object]$Detail)
    $settings = Get-TvProp $Detail "omaSettings"
    if ($null -eq $settings) { return @() }
    return @($settings | Where-Object {
        (Get-TvProp $_ "isEncrypted") -eq $true -and (Get-TvProp $_ "secretReferenceValueId") -is [string]
    })
}

# Only the ID and the properties the type keeps, with a value Graph leaves out or returns as null stored
# as "", like keptSnapshot in shared/intune/read.
function Get-TvKeptSnapshot {
    param([Parameter(Mandatory)][hashtable]$Type, [Parameter(Mandatory)][object]$Detail)
    $snapshot = [ordered]@{ id = Get-TvProp $Detail "id" }
    foreach ($key in $Type.Keep) {
        # "parent.child" keeps one value of a nested object and nothing else of it.
        $parent, $child = $key.Split(".")
        $source = $Detail
        $name = $parent
        if ($child) {
            $source = Get-TvProp $Detail $parent
            $name = $child
        }
        # Assigned directly: a function or an if expression would turn a list of one into its value and an empty one into nothing.
        $value = $null
        if ($source -is [System.Collections.IDictionary]) { $value = $source[$name] }
        elseif ($null -ne $source -and $source.PSObject.Properties[$name]) { $value = $source.PSObject.Properties[$name].Value }
        if ($Type.KeepAsRead) {
            if ($null -eq $source -or (Get-TvKeys $source) -cnotcontains $name) { continue }
        } elseif ($null -eq $value) { $value = "" }
        if ($child) {
            if (-not $snapshot.Contains($parent)) { $snapshot[$parent] = [ordered]@{} }
            $snapshot[$parent][$child] = $value
        } else { $snapshot[$parent] = $value }
    }
    return $snapshot
}

# The snapshot of a list-only type's list entry, like listSnapshot in shared/intune/read.
function Get-TvListSnapshot {
    param([Parameter(Mandatory)][hashtable]$Type, [Parameter(Mandatory)][object]$Item)
    if ($Type.Keep) { return Get-TvKeptSnapshot $Type $Item }
    $copy = Copy-TvDeep $Item
    Remove-TvProp $copy "@odata.context"
    return $copy
}

function Read-TvObject {
    param(
        [Parameter(Mandatory)][hashtable]$Type,
        [Parameter(Mandatory)][string]$Id,
        [Parameter(Mandatory)][string]$Token,
        [Parameter(Mandatory)][hashtable]$Outcome
    )
    $path = Get-TvDetailPath $Type $Id
    $detail = if ($Type.Singleton) { Invoke-TvGraphDetail $path $Token -ValueObject:($Type.DetailValueObject -eq $true) }
        else { Invoke-TvGraphDetail $path $Token $Id -ValueObject:($Type.DetailValueObject -eq $true) }
    if ($Type.Keep -and -not $Type.Extras.Count) { return Get-TvKeptSnapshot $Type $detail }
    if ($Type.Singleton) {
        $snapshot = [ordered]@{ id = $Type.Singleton.Id }
        foreach ($key in $Type.Singleton.Properties) {
            if (($detail -is [System.Collections.IDictionary] -and $detail.Contains($key)) -or $detail.PSObject.Properties[$key]) {
                $snapshot[$key] = Get-TvProp $detail $key
            }
        }
        return $snapshot
    }
    $collections = if ($Type.ExpandedCollections) { $Type.ExpandedCollections } elseif ($Type.Expand) { $Type.Expand -split ',' }
    Complete-TvGraphExpansion $detail ($path -split '\?', 2)[0] $Token $collections $Type.NoExpansionFallback
    # A type that keeps only some properties keeps them of the object itself; what its extras read is stored next to them.
    if ($Type.Keep) { $detail = Get-TvKeptSnapshot $Type $detail }
    $encodedId = [uri]::EscapeDataString($Id)
    foreach ($extra in $Type.Extras) {
        $extraPath = ([string]$extra.Template).Replace("{id}", $encodedId)
        if ($extra.Single) {
            $one = Invoke-TvGraphDetail $extraPath $Token $Id -ValueObject:($Type.DetailValueObject -eq $true)
            Set-TvProp $detail $extra.Property (Get-TvProp $one $extra.Property)
            continue
        }
        $entries = @(Invoke-TvGraphList $extraPath $Token)
        Complete-TvGraphExpansion $entries ($extraPath -split '\?', 2)[0] $Token $extra.ExpandedCollections $extra.NoExpansionFallback
        if ($extra.Each) {
            foreach ($entry in $entries) {
                $entryId = [string](Get-TvProp $entry "id")
                $entryPath = ([string]$extra.Each.Template).Replace("{id}", $encodedId).Replace("{entryId}", [uri]::EscapeDataString($entryId))
                if ($extra.Each.Property) {
                    $nested = @(Invoke-TvGraphList $entryPath $Token)
                    Complete-TvGraphExpansion $nested ($entryPath -split '\?', 2)[0] $Token
                    Set-TvProp $entry $extra.Each.Property $nested
                } else {
                    $full = Invoke-TvGraphDetail $entryPath $Token $entryId -ValueObject:($Type.DetailValueObject -eq $true)
                    Complete-TvGraphExpansion $full ($entryPath -split '\?', 2)[0] $Token
                    foreach ($k in $full.psbase.Keys) { if ($k -cne "@odata.context") { Set-TvProp $entry $k $full[$k] } }
                }
            }
        }
        if ($extra.Property -ceq "enrollmentProfiles") {
            foreach ($profile in $entries) { Remove-TvProp $profile "adminAccountPassword" }
        }
        Set-TvProp $detail $extra.Property @($entries)
    }
    if ($Type.HasSecrets) {
        foreach ($setting in Get-TvEncryptedOmaSettings $detail) {
            $reference = ([string](Get-TvProp $setting "secretReferenceValueId")).Replace("'", "''")
            $secretPath = "deviceManagement/deviceConfigurations/$encodedId/getOmaSettingPlainTextValue(secretReferenceValueId='$([uri]::EscapeDataString($reference))')"
            try {
                $plain = Invoke-TvGraphDetail $secretPath $Token
                $value = Get-TvProp $plain "value"
                if ($value -isnot [string]) { throw "Microsoft Graph did not return an encrypted setting's value" }
                Set-TvProp $setting "value" $value
            } catch [TvHttpError] {
                if ($_.Exception.Status -ne 403) { throw }
                # Microsoft refused the plain-text read: keep the masked value, like the Backup Reader.
                Set-TvProp $setting "value" "****"
                $Outcome.Masked = $true
            }
        }
    }
    Remove-TvProp $detail "@odata.context"
    return $detail
}

# The snapshot as a read that could not decrypt masked values stores it, or $null, like withMaskedSecrets.
function Get-TvMaskedView {
    param([Parameter(Mandatory)][object]$Detail)
    if (-not (Get-TvEncryptedOmaSettings $Detail).Count) { return $null }
    $copy = Copy-TvDeep $Detail
    foreach ($setting in Get-TvEncryptedOmaSettings $copy) { Set-TvProp $setting "value" "****" }
    return $copy
}

# Partner entries Intune lists for every tenant whether or not anyone set them up, like unusedPartner in the registry.
function Test-TvUnusedPartner {
    param([Parameter(Mandatory)][object]$Item)
    $state = Get-TvProp $Item "partnerState"
    if (-not ($null -eq $state -or $state -in @("unknown", "unavailable"))) { return $false }
    if ((Get-TvProp $Item "isConfigured") -eq $true) { return $false }
    foreach ($key in @("macOsOnboarded", "linuxOnboarded", "androidOnboarded", "iosOnboarded")) { if ((Get-TvProp $Item $key) -eq $true) { return $false } }
    return $true
}

# Built-in objects Intune recreates itself, like the registry skip functions.
function Test-TvSkipped {
    param([Parameter(Mandatory)][hashtable]$Type, [Parameter(Mandatory)][object]$Item)
    switch ([string]$Type.Folder) {
        "Remediations" { return (Get-TvProp $Item "isGlobalScript") -eq $true }
        "AppCategories" { return ([string](Get-TvProp $Item "lastModifiedDateTime")).StartsWith("0001-01-01") }
        "ScopeTags" { return (Get-TvProp $Item "isBuiltIn") -eq $true }
        "RoleDefinitions" { return (Get-TvProp $Item "isBuiltIn") -eq $true }
        "BuiltInRoleAssignments" { return (Get-TvProp $Item "isBuiltIn") -ne $true }
        "AuthenticationStrengths" { return (Get-TvProp $Item "policyType") -eq "builtIn" }
        { $_ -in @("DeviceManagementPartners", "ComplianceManagementPartners") } { return Test-TvUnusedPartner $Item }
        "RemoteAssistancePartners" { return (Get-TvProp $Item "onboardingStatus") -eq "notOnboarded" }
        "ManagedGooglePlay" { return (Get-TvProp $Item "bindStatus") -eq "notBound" }
        default { return $false }
    }
}

function Get-TvItemName {
    param([Parameter(Mandatory)][hashtable]$Type, [Parameter(Mandatory)][object]$Item)
    if ($Type.Singleton) { return [string]$Type.Singleton.Name }
    # Like the displayName functions in the registry.
    $named = switch ([string]$Type.Folder) {
        "VppTokens" { @((Get-TvProp $Item "displayName"), (Get-TvProp $Item "organizationName")) }
        "CertificateConnectors" { @((Get-TvProp $Item "displayName"), (Get-TvProp $Item "machineName")) }
        "MobileThreatDefenseConnectors" { @((Get-TvProp $Item "partnerDisplayName"), $(if (([string](Get-TvProp $Item "id")).ToLowerInvariant() -eq "fc780465-2017-40d4-a0c5-307022471b92") { "Microsoft Defender for Endpoint" })) }
        default { @() }
    }
    foreach ($value in $named) { if ($value) { return [string]$value } }
    foreach ($key in @([string]$Type.NameKey, "displayName", "name", "id")) {
        $value = Get-TvProp $Item $key
        if ($value) { return [string]$value }
    }
    return "unnamed"
}

# ---------------------------------------------------------------------------
# The type table, generated from src/shared/intune/registry.ts. A test keeps it in step.
# ---------------------------------------------------------------------------

function Get-TvTypes {
    return @(
    @{ Folder = 'DeviceConfigurations'; DetailValueObject = $true; Label = 'device configuration profiles'; Path = 'deviceManagement/deviceConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $true; Singleton = $null; Extras = @() }
    @{ Folder = 'ConfigurationPolicies'; DetailValueObject = $true; Label = 'settings catalog and endpoint security policies'; Path = 'deviceManagement/configurationPolicies'; NameKey = 'name'; Expand = 'settings'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $true; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'assignments'; Single = $false; Template = 'deviceManagement/configurationPolicies/{id}/assignments'; Each = $null }) }
    @{ Folder = 'GroupPolicyConfigurations'; DetailValueObject = $true; Label = 'administrative templates'; Path = 'deviceManagement/groupPolicyConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'definitionValues'; Single = $false; Template = 'deviceManagement/groupPolicyConfigurations/{id}/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)'; Each = @{ Property = 'presentationValues'; Template = 'deviceManagement/groupPolicyConfigurations/{id}/definitionValues/{entryId}/presentationValues?$expand=presentation($select=id,label)' } }) }
    @{ Folder = 'ImportedAdmxFiles'; Label = 'imported ADMX files'; Path = 'deviceManagement/groupPolicyUploadedDefinitionFiles'; NameKey = 'fileName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); ListOnly = $true; Keep = @('fileName','targetNamespace','targetPrefix','revision','defaultLanguageCode','languageCodes','status') }
    @{ Folder = 'ReusablePolicySettings'; DetailValueObject = $true; Label = 'reusable settings'; Path = 'deviceManagement/reusablePolicySettings'; NameKey = 'displayName'; Expand = $null; Select = 'id,displayName,description,settingDefinitionId,settingInstance,createdDateTime,lastModifiedDateTime,version,referencingConfigurationPolicyCount'; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'HardwareConfigurations'; DetailValueObject = $true; Label = 'BIOS configurations'; Path = 'deviceManagement/hardwareConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'CompliancePolicies'; DetailValueObject = $true; Label = 'compliance policies'; Path = 'deviceManagement/deviceCompliancePolicies'; NameKey = 'displayName'; Expand = 'scheduledActionsForRule($expand=scheduledActionConfigurations),assignments'; ExpandedCollections = @('scheduledActionsForRule','scheduledActionsForRule.scheduledActionConfigurations','assignments'); NoExpansionFallback = @('scheduledActionsForRule','scheduledActionsForRule.scheduledActionConfigurations'); Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ComplianceSettingsPolicies'; DetailValueObject = $true; Label = 'settings catalog compliance policies'; Path = 'deviceManagement/compliancePolicies'; NameKey = 'name'; Expand = 'settings'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $true; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'scheduledActionsForRule'; Single = $false; Template = 'deviceManagement/compliancePolicies/{id}/scheduledActionsForRule?$expand=scheduledActionConfigurations'; ExpandedCollections = @('scheduledActionConfigurations'); NoExpansionFallback = @('scheduledActionConfigurations'); Each = $null }; @{ Property = 'assignments'; Single = $false; Template = 'deviceManagement/compliancePolicies/{id}/assignments'; Each = $null }) }
    @{ Folder = 'ComplianceScripts'; DetailValueObject = $true; Label = 'compliance scripts'; Path = 'deviceManagement/deviceComplianceScripts'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'CompliancePolicySettings'; Label = 'compliance policy settings'; Path = 'deviceManagement/settings'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = @{ Id = 'CompliancePolicySettings'; Name = 'Compliance policy settings'; Properties = @('secureByDefault','deviceComplianceCheckinThresholdDays','isScheduledActionEnabled','enhancedJailBreak') }; Extras = @() }
    @{ Folder = 'EndpointSecurityIntents'; DetailValueObject = $true; Label = 'security baselines and template profiles'; Path = 'deviceManagement/intents'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'settings'; Single = $false; Template = 'deviceManagement/intents/{id}/settings'; Each = $null }; @{ Property = 'assignments'; Single = $false; Template = 'deviceManagement/intents/{id}/assignments'; Each = $null }) }
    @{ Folder = 'PowerShellScripts'; DetailValueObject = $true; Label = 'Windows PowerShell scripts'; Path = 'deviceManagement/deviceManagementScripts'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ShellScripts'; DetailValueObject = $true; Label = 'macOS shell scripts'; Path = 'deviceManagement/deviceShellScripts'; NameKey = 'displayName'; Expand = 'assignments'; NoExpansionFallback = @('assignments'); Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'CustomAttributeScripts'; DetailValueObject = $true; Label = 'macOS custom attributes'; Path = 'deviceManagement/deviceCustomAttributeShellScripts'; NameKey = 'displayName'; Expand = 'assignments'; NoExpansionFallback = @('assignments'); Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'Remediations'; DetailValueObject = $true; Label = 'remediations'; Path = 'deviceManagement/deviceHealthScripts'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'FeatureUpdateProfiles'; DetailValueObject = $true; Label = 'feature update profiles'; Path = 'deviceManagement/windowsFeatureUpdateProfiles'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'QualityUpdateProfiles'; DetailValueObject = $true; Label = 'expedited quality update profiles'; Path = 'deviceManagement/windowsQualityUpdateProfiles'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'QualityUpdatePolicies'; DetailValueObject = $true; Label = 'hotpatch quality update policies'; Path = 'deviceManagement/windowsQualityUpdatePolicies'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'DriverUpdateProfiles'; DetailValueObject = $true; Label = 'driver update profiles'; Path = 'deviceManagement/windowsDriverUpdateProfiles'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppCategories'; DetailValueObject = $true; Label = 'app categories'; Path = 'deviceAppManagement/mobileAppCategories'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'Apps'; DetailValueObject = $true; Label = 'apps'; Path = 'deviceAppManagement/mobileApps'; NameKey = 'displayName'; Expand = 'assignments,categories'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'relationships'; Single = $false; Template = 'deviceAppManagement/mobileApps/{id}/relationships'; Each = $null }) }
    @{ Folder = 'IosProvisioningProfiles'; DetailValueObject = $true; Label = 'iOS app provisioning profiles'; Path = 'deviceAppManagement/iosLobAppProvisioningConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppConfigurationPolicies'; DetailValueObject = $true; Label = 'app configuration policies for managed devices'; Path = 'deviceAppManagement/mobileAppConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ManagedAppConfigurations'; DetailValueObject = $true; Label = 'app configuration policies for managed apps'; Path = 'deviceAppManagement/targetedManagedAppConfigurations'; NameKey = 'displayName'; Expand = 'apps,assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppProtectionIOS'; DetailValueObject = $true; Label = 'iOS app protection policies'; Path = 'deviceAppManagement/iosManagedAppProtections'; NameKey = 'displayName'; Expand = 'apps,assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppProtectionAndroid'; DetailValueObject = $true; Label = 'Android app protection policies'; Path = 'deviceAppManagement/androidManagedAppProtections'; NameKey = 'displayName'; Expand = 'apps,assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppProtectionWindows'; DetailValueObject = $true; Label = 'Windows app protection policies'; Path = 'deviceAppManagement/windowsManagedAppProtections'; NameKey = 'displayName'; Expand = 'apps,assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'WindowsInformationProtectionMdm'; DetailValueObject = $true; Label = 'Windows Information Protection policies for enrolled devices'; Path = 'deviceAppManagement/mdmWindowsInformationProtectionPolicies'; NameKey = 'displayName'; Expand = 'assignments,protectedAppLockerFiles,exemptAppLockerFiles'; ExpandedCollections = @('assignments'); Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'PolicySets'; DetailValueObject = $true; Label = 'policy sets'; Path = 'deviceAppManagement/policySets'; NameKey = 'displayName'; Expand = 'items,assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'SModeSupplementalPolicies'; DetailValueObject = $true; Label = 'Windows S mode supplemental policies'; Path = 'deviceAppManagement/wdacSupplementalPolicies'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); NotConfigured = @(@{ Status = 401; Message = '"ErrorCode":"Forbidden"' }) }
    @{ Windows365 = $true; Folder = 'CloudPcProvisioningPolicies'; DetailValueObject = $true; Label = 'Windows 365 provisioning policies'; Path = 'deviceManagement/virtualEndpoint/provisioningPolicies'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Windows365 = $true; Folder = 'CloudPcUserSettings'; DetailValueObject = $true; Label = 'Windows 365 user settings'; Path = 'deviceManagement/virtualEndpoint/userSettings'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Windows365 = $true; SignedInOnly = $true; Folder = 'CloudPcAlertRules'; DetailValueObject = $true; Label = 'Windows 365 alert rules'; Path = 'deviceManagement/monitoring/alertRules'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Windows365 = $true; Folder = 'CloudPcNetworkConnections'; DetailValueObject = $true; Label = 'Windows 365 Azure network connections'; Path = 'deviceManagement/virtualEndpoint/onPremisesConnections'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Inventory = $true; Keep = @('displayName','type','connectionType','managedBy','subscriptionId','subscriptionName','resourceGroupId','virtualNetworkId','virtualNetworkLocation','subnetId','adDomainName','adDomainUsername','domainJoinCredential.domainUserPrincipalName','organizationalUnit','scopeIds') }
    @{ CloudPki = $true; Folder = 'CloudPkiAuthorities'; DetailValueObject = $true; Label = 'Cloud PKI certification authorities'; Path = 'deviceManagement/cloudCertificationAuthority'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Inventory = $true; Keep = @('displayName','description','cloudCertificationAuthorityType','certificationAuthorityStatus','commonName','organizationName','organizationUnit','countryName','stateName','localityName','subjectName','issuerCommonName','rootCertificateCommonName','certificationAuthorityIssuerId','serialNumber','thumbprint','validityStartDateTime','validityEndDateTime','validityPeriodInYears','certificateKeySize','cloudCertificationAuthorityHashingAlgorithm','keyPlatform','extendedKeyUsages','certificateRevocationListUrl','ocspResponderUri','certificateDownloadUrl','scepServerUrl','roleScopeTagIds') }
    @{ Folder = 'EnrollmentConfigurations'; DetailValueObject = $true; Label = 'enrollment configurations'; Path = 'deviceManagement/deviceEnrollmentConfigurations'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AutopilotProfiles'; DetailValueObject = $true; Label = 'Windows Autopilot deployment profiles'; Path = 'deviceManagement/windowsAutopilotDeploymentProfiles'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AutopilotDevices'; Label = 'Windows Autopilot devices'; Path = 'deviceManagement/windowsAutopilotDeviceIdentities'; NameKey = 'serialNumber'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); ListOnly = $true; Inventory = $true; Keep = @('serialNumber','manufacturer','model','systemFamily','skuNumber','groupTag','purchaseOrderIdentifier','userPrincipalName','addressableUserName','displayName','resourceName','deviceAccountUpn','deviceFriendlyName') }
    @{ Folder = 'CorporateDeviceIdentifiers'; Label = 'corporate device identifiers'; Path = 'deviceManagement/importedDeviceIdentities'; NameKey = 'importedDeviceIdentifier'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); ListOnly = $true; Inventory = $true; Keep = @('importedDeviceIdentifier','importedDeviceIdentityType','description'); DecodeListIds = $true }
    @{ Folder = 'AppleEnrollmentProfiles'; DetailValueObject = $true; Label = 'Apple user enrollment profiles'; Path = 'deviceManagement/appleUserInitiatedEnrollmentProfiles'; NameKey = 'displayName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AppleAutomatedEnrollment'; DetailValueObject = $true; Label = 'Apple automated device enrollment tokens and profiles'; Path = 'deviceManagement/depOnboardingSettings'; NameKey = 'tokenName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'enrollmentProfiles'; Single = $false; Template = 'deviceManagement/depOnboardingSettings/{id}/enrollmentProfiles'; Each = $null }) }
    @{ Folder = 'AndroidEnrollmentProfiles'; DetailValueObject = $true; Label = 'Android Enterprise enrollment profiles'; Path = 'deviceManagement/androidDeviceOwnerEnrollmentProfiles'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'DeviceCategories'; DetailValueObject = $true; Label = 'device categories'; Path = 'deviceManagement/deviceCategories'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'TermsAndConditions'; DetailValueObject = $true; Label = 'terms and conditions'; Path = 'deviceManagement/termsAndConditions'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'assignments'; Single = $false; Template = 'deviceManagement/termsAndConditions/{id}/assignments'; Each = $null }) }
    @{ Folder = 'MicrosoftTunnelConfigurations'; DetailValueObject = $true; Label = 'Microsoft Tunnel configurations'; Path = 'deviceManagement/microsoftTunnelConfigurations'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); KeepAsRead = $true; Keep = @('displayName','description','network','ipv6Network','dnsServers','defaultDomainSuffix','routeIncludes','routeExcludes','splitDNS','listenPort','advancedSettings','roleScopeTagIds','disableUdpConnections') }
    @{ Folder = 'MicrosoftTunnelSites'; DetailValueObject = $true; Label = 'Microsoft Tunnel sites'; Path = 'deviceManagement/microsoftTunnelSites'; NameKey = 'displayName'; Expand = 'microsoftTunnelConfiguration'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); KeepAsRead = $true; Keep = @('displayName','description','publicAddress','upgradeWindowUtcOffsetInMinutes','upgradeWindowStartTime','upgradeWindowEndTime','upgradeAutomatically','internalNetworkProbeUrl','roleScopeTagIds','microsoftTunnelConfiguration.id','microsoftTunnelConfiguration.displayName') }
    @{ Folder = 'RemoteHelpSettings'; Label = 'Remote Help settings'; Path = 'deviceManagement/remoteAssistanceSettings'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = @{ Id = 'remoteAssistanceSettings'; Name = 'Remote Help settings'; Properties = @('remoteAssistanceState','allowSessionsToUnenrolledDevices','blockChat') }; Extras = @() }
    @{ Folder = 'WindowsDataProcessorSettings'; Label = 'Windows data processor settings'; Path = 'deviceManagement/dataProcessorServiceForWindowsFeaturesOnboarding'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = @{ Id = 'dataProcessorServiceForWindowsFeaturesOnboarding'; Name = 'Windows data processor settings'; Properties = @('hasValidWindowsLicense','areDataProcessorServiceForWindowsFeaturesEnabled') }; Extras = @() }
    @{ Folder = 'AssignmentFilters'; DetailValueObject = $true; Label = 'assignment filters'; Path = 'deviceManagement/assignmentFilters'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ScopeTags'; DetailValueObject = $true; Label = 'scope tags'; Path = 'deviceManagement/roleScopeTags'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'assignments'; Single = $false; Template = 'deviceManagement/roleScopeTags/{id}/assignments'; Each = $null }) }
    @{ Folder = 'RoleDefinitions'; DetailValueObject = $true; Label = 'Intune roles'; Path = 'deviceManagement/roleDefinitions'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'roleAssignments'; Single = $false; Template = 'deviceManagement/roleDefinitions/{id}/roleAssignments'; Each = @{ Property = $null; Template = 'deviceManagement/roleAssignments/{entryId}' } }) }
    @{ Folder = 'BuiltInRoleAssignments'; DetailValueObject = $true; Label = 'built-in Intune roles'; Path = 'deviceManagement/roleDefinitions'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = '$filter=isBuiltIn%20eq%20true'; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'roleAssignments'; Single = $false; Template = 'deviceManagement/roleDefinitions/{id}/roleAssignments'; Each = @{ Property = $null; Template = 'deviceManagement/roleAssignments/{entryId}' } }); Keep = @('displayName') }
    @{ Folder = 'NotificationTemplates'; DetailValueObject = $true; Label = 'compliance notification templates'; Path = 'deviceManagement/notificationMessageTemplates'; NameKey = 'displayName'; Expand = 'localizedNotificationMessages'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'Branding'; DetailValueObject = $true; Label = 'Company Portal branding'; Path = 'deviceManagement/intuneBrandingProfiles'; NameKey = 'profileName'; Expand = 'assignments'; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(@{ Property = 'themeColorLogo'; Single = $true; Template = 'deviceManagement/intuneBrandingProfiles/{id}?$select=id,themeColorLogo'; Each = $null }; @{ Property = 'lightBackgroundLogo'; Single = $true; Template = 'deviceManagement/intuneBrandingProfiles/{id}?$select=id,lightBackgroundLogo'; Each = $null }; @{ Property = 'landingPageCustomizedImage'; Single = $true; Template = 'deviceManagement/intuneBrandingProfiles/{id}?$select=id,landingPageCustomizedImage'; Each = $null }) }
    @{ Folder = 'DeviceCleanupRules'; DetailValueObject = $true; Label = 'device clean-up rules'; Path = 'deviceManagement/managedDeviceCleanupRules'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'MultiAdminApprovalPolicies'; DetailValueObject = $true; Label = 'multi admin approval policies'; Path = 'deviceManagement/operationApprovalPolicies'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'DerivedCredentials'; DetailValueObject = $true; Label = 'derived credential settings'; Path = 'deviceManagement/derivedCredentials'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ApplePushCertificate'; Label = 'Apple MDM push certificate'; Path = 'deviceManagement/applePushNotificationCertificate'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = @{ Id = 'ApplePushCertificate'; Name = 'Apple MDM push certificate'; Properties = @('appleIdentifier','topicIdentifier','certificateSerialNumber','expirationDateTime','lastModifiedDateTime') }; Extras = @(); NotConfigured = @(404); Inventory = $true }
    @{ Folder = 'VppTokens'; DetailValueObject = $true; Label = 'Apple VPP tokens'; Path = 'deviceAppManagement/vppTokens'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('displayName','organizationName','appleId','vppTokenAccountType','expirationDateTime','automaticallyUpdateApps','countryOrRegion','locationName','dataSharingConsentGranted','roleScopeTagIds'); Inventory = $true }
    @{ Folder = 'CertificateConnectors'; DetailValueObject = $true; Label = 'certificate connectors'; Path = 'deviceManagement/ndesConnectors'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('displayName','machineName','enrolledDateTime','roleScopeTagIds'); Inventory = $true }
    @{ Folder = 'MobileThreatDefenseConnectors'; DetailValueObject = $true; Label = 'Mobile Threat Defense connectors'; Path = 'deviceManagement/mobileThreatDefenseConnectors'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('partnerDisplayName','androidEnabled','iosEnabled','windowsEnabled','macEnabled','androidMobileApplicationManagementEnabled','iosMobileApplicationManagementEnabled','windowsMobileApplicationManagementEnabled','androidDeviceBlockedOnMissingPartnerData','iosDeviceBlockedOnMissingPartnerData','windowsDeviceBlockedOnMissingPartnerData','macDeviceBlockedOnMissingPartnerData','partnerUnsupportedOsVersionBlocked','partnerUnresponsivenessThresholdInDays','allowPartnerToCollectIOSApplicationMetadata','allowPartnerToCollectIOSPersonalApplicationMetadata','allowPartnerToCollectIosCertificateMetadata','allowPartnerToCollectIosPersonalCertificateMetadata','microsoftDefenderForEndpointAttachEnabled','grantMobileThreatDefensePartnerRole','launchMobileThreatDefensePartnerOnSetupEnabled'); Inventory = $true }
    @{ Folder = 'DeviceManagementPartners'; DetailValueObject = $true; Label = 'device management partners'; Path = 'deviceManagement/deviceManagementPartners'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('displayName','partnerAppType','singleTenantAppId','isConfigured','groupsRequiringPartnerEnrollment'); Inventory = $true }
    @{ Folder = 'ComplianceManagementPartners'; DetailValueObject = $true; Label = 'compliance partners'; Path = 'deviceManagement/complianceManagementPartners'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('displayName','macOsOnboarded','linuxOnboarded','androidOnboarded','iosOnboarded','macOsEnrollmentAssignments','linuxEnrollmentAssignments','androidEnrollmentAssignments','iosEnrollmentAssignments'); Inventory = $true }
    @{ Folder = 'RemoteAssistancePartners'; DetailValueObject = $true; Label = 'remote assistance partners'; Path = 'deviceManagement/remoteAssistancePartners'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @(); Keep = @('displayName','onboardingUrl','onboardingStatus'); Inventory = $true }
    @{ Folder = 'ManagedGooglePlay'; Label = 'Managed Google Play'; Path = 'deviceManagement/androidManagedStoreAccountEnterpriseSettings'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = @{ Id = 'ManagedGooglePlay'; Name = 'Managed Google Play'; Properties = @('bindStatus','managedGooglePlayEnterpriseType','ownerUserPrincipalName','ownerOrganizationName','enrollmentTarget','targetGroupIds','deviceOwnerManagementEnabled','androidDeviceOwnerFullyManagedEnrollmentEnabled','managedGooglePlayInitialScopeTagIds') }; Extras = @(); Inventory = $true }
    @{ Folder = 'NamedLocations'; Label = 'named locations'; Path = 'identity/conditionalAccess/namedLocations'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'AuthenticationStrengths'; Label = 'authentication strengths'; Path = 'identity/conditionalAccess/authenticationStrength/policies'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    @{ Folder = 'ConditionalAccessPolicies'; Label = 'Conditional Access policies'; Path = 'identity/conditionalAccess/policies'; NameKey = 'displayName'; Expand = $null; Select = $null; ListQuery = $null; AssignmentsFormerlyExpanded = $false; HasSecrets = $false; Singleton = $null; Extras = @() }
    )
}

# ---------------------------------------------------------------------------
# Change reports (mirror src/shared/reports/change-report.ts and change-report-html.ts,
# src/shared/intune/drift-format.ts, and the documentItems path of /api/detect-drifts)
# ---------------------------------------------------------------------------
# After a successful backup, when TenuVaultChangeReport is "names" or "full", the run compares
# this backup with the previous complete backup of the tenant, setting by setting, names who
# made each change from the Intune audit log, and leaves the report for the notification
# watcher to send by email. test/cloud-change-report.test.ts runs these functions and the
# desktop code on the same backups and expects the same report, Markdown, HTML and email.
#
# The previous backup must be plain JSON and positively owned by this tenant (metadata.json or the
# ownership marker names it, like resolveBackupOwnership). Backups sealed before plain Azure
# backups cannot be opened without a key, so they are skipped: the report compares with the
# newest earlier complete plain backup, and when there is none, no report is made and the job
# output says why.
#
# The report is opt-in: it holds policy and setting names (and, with "full", their values) so the
# watcher can send it without opening any backup. Secret values are redacted before anything is
# compared. It goes to the results container next to the result notes and the watcher deletes it
# once sent, or after 7 days.

class TvUndefinedValue { }
# JavaScript's undefined: a property that is missing, as opposed to one that is null.
$script:TvUndefined = [TvUndefinedValue]::new()
$script:TvRedacted = "[redacted]"
$script:ReportPrefix = "cloud-change-reports/"
$script:MaxReportSettings = 300
$script:MaxOtherActivity = 100
$script:MaxValueLength = 600
$script:MaxDefinitions = 500
$script:GenericGroupName = "Top Level Setting Group Collection"

function Test-TvUndef { param([AllowNull()][object]$Value) return $Value -is [TvUndefinedValue] }
function Test-TvJsArray { param([AllowNull()][object]$Value) return ($Value -is [System.Collections.IList]) -and ($Value -isnot [System.Collections.IDictionary]) -and ($Value -isnot [string]) }
function Test-TvJsObject { param([AllowNull()][object]$Value) return ($Value -is [System.Collections.IDictionary]) -or (Test-TvJsArray $Value) }
function Test-TvTruthy { param([AllowNull()][object]$Value) return -not ((Test-TvUndef $Value) -or $null -eq $Value -or ($Value -is [bool] -and -not $Value) -or ($Value -is [string] -and $Value -eq "") -or ((Test-TvJsNumber $Value) -and ([double]$Value -eq 0 -or [double]::IsNaN([double]$Value)))) }
function Test-TvJsNumber { param([AllowNull()][object]$Value) return ($Value -is [int]) -or ($Value -is [long]) -or ($Value -is [double]) -or ($Value -is [decimal]) -or ($Value -is [float]) }

# A property of a parsed object, or undefined when it has none.
function Get-TvMember {
    param([AllowNull()][object]$InputObject, [Parameter(Mandatory)][string]$Name)
    if ($InputObject -is [System.Collections.IDictionary]) {
        if ($InputObject.Contains($Name)) { return , $InputObject[$Name] }
        return $script:TvUndefined
    }
    if (Test-TvJsArray $InputObject) {
        $index = 0
        if ([int]::TryParse($Name, [ref]$index) -and $index -ge 0 -and $index -lt $InputObject.Count) { return , $InputObject[$index] }
    }
    return $script:TvUndefined
}

# Object.keys: the keys of an object in document order, the indexes of an array.
function Get-TvJsKeys {
    param([AllowNull()][object]$InputObject)
    if ($InputObject -is [System.Collections.IDictionary]) { return , [string[]]@($InputObject.Keys) }
    if ((Test-TvJsArray $InputObject) -and $InputObject.Count -gt 0) { return , [string[]]@(0..($InputObject.Count - 1) | ForEach-Object { [string]$_ }) }
    return , [string[]]@()
}

# String(value) for a number, like JavaScript.
function ConvertTo-TvJsNumber {
    param([Parameter(Mandatory)][object]$Value)
    if ($Value -is [double] -or $Value -is [float] -or $Value -is [decimal]) {
        $double = [double]$Value
        if ([Math]::Floor($double) -eq $double -and [Math]::Abs($double) -lt 1e15) { return ([Int64]$double).ToString([Globalization.CultureInfo]::InvariantCulture) }
        return $double.ToString("R", [Globalization.CultureInfo]::InvariantCulture)
    }
    return ([Int64]$Value).ToString([Globalization.CultureInfo]::InvariantCulture)
}

# JSON.stringify without indentation, keys in document order. $null for undefined.
function ConvertTo-TvJsJson {
    param([AllowNull()][object]$Value)
    if (Test-TvUndef $Value) { return $null }
    if ($null -eq $Value) { return "null" }
    if ($Value -is [bool]) { return $Value.ToString().ToLowerInvariant() }
    if ($Value -is [string]) { return ConvertTo-TvJsonString $Value }
    if (Test-TvJsNumber $Value) { return ConvertTo-TvJsNumber $Value }
    if (Test-TvJsArray $Value) {
        $parts = foreach ($entry in $Value) { $json = ConvertTo-TvJsJson $entry; if ($null -eq $json) { "null" } else { $json } }
        return "[" + (@($parts) -join ",") + "]"
    }
    if ($Value -is [System.Collections.IDictionary]) {
        $parts = foreach ($key in $Value.Keys) {
            $json = ConvertTo-TvJsJson $Value[$key]
            if ($null -ne $json) { (ConvertTo-TvJsonString ([string]$key)) + ":" + $json }
        }
        return "{" + (@($parts) -join ",") + "}"
    }
    return ConvertTo-TvJsonString ([string]$Value)
}

# String(value) of a scalar, like JavaScript.
function ConvertTo-TvJsString {
    param([AllowNull()][object]$Value)
    if (Test-TvUndef $Value) { return "undefined" }
    if ($null -eq $Value) { return "null" }
    if ($Value -is [bool]) { return $Value.ToString().ToLowerInvariant() }
    if (Test-TvJsNumber $Value) { return ConvertTo-TvJsNumber $Value }
    return [string]$Value
}

# ---------------------------------------------------------------------------
# Secrets (mirror redactSecrets and redactText in src/shared/compliance/export.ts)
# ---------------------------------------------------------------------------

$script:KeyStems = @("apikey", "privatekey", "presharedkey", "sharedkey", "recoverykey", "encryptionkey", "accesskey", "masterkey", "signingkey", "secretkey", "connectionstring")
$script:PasswordModifiers = @("minimum", "maximum", "required", "expiration", "history", "previous", "block", "minutes", "lockout", "agedays", "complexity", "length", "enabled", "encryptionenabled", "encryptionprincipal", "reset", "warning", "quality", "signin", "inactivity")
$script:TokenModifiers = @("lifetime", "expiration", "creation", "expiry", "usagecount", "name", "type")
$script:SecretText = [regex]::new('(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,})|(?:\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})', [Text.RegularExpressions.RegexOptions]::ECMAScript)

function Test-TvSecretKey {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Key)
    $name = $Key.ToLowerInvariant() -creplace '[^a-z0-9]', ''
    if ($name.Contains("secret") -or $name.Contains("credential")) { return $true }
    foreach ($stem in $script:KeyStems) { if ($name.Contains($stem)) { return $true } }
    if ($name -eq "psk" -or $name.EndsWith("psk") -or $name.StartsWith("psk")) { return $true }
    $passwordAt = [Math]::Max($name.IndexOf("password"), $name.IndexOf("passphrase"))
    if ($passwordAt -ge 0) {
        $word = if ($name.Substring($passwordAt).StartsWith("passphrase")) { "passphrase" } else { "password" }
        $after = $name.Substring($passwordAt + $word.Length)
        $modified = $false
        foreach ($modifier in $script:PasswordModifiers) { if ($after.StartsWith($modifier)) { $modified = $true; break } }
        if (-not $modified) { return $true }
    }
    $tokenAt = $name.IndexOf("token")
    if ($tokenAt -ge 0) {
        $after = $name.Substring($tokenAt + 5)
        $modified = $false
        foreach ($modifier in $script:TokenModifiers) { if ($after.StartsWith($modifier)) { $modified = $true; break } }
        if (-not $modified) { return $true }
    }
    return $false
}

function Get-TvRedactedText {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if ($null -eq $Value) { return "" }
    return $script:SecretText.Replace($Value, $script:TvRedacted)
}

# A deep copy with secrets replaced, like redactSecrets, and the value of every encrypted
# OMA-URI setting too, like reportRedact in the drift route.
function Get-TvReportRedacted {
    param([AllowNull()][object]$Value, [switch]$SecretsOnly)
    if ($Value -is [string]) { if ($SecretsOnly) { return Get-TvRedactedText $Value } else { return $Value } }
    if (Test-TvJsArray $Value) {
        $list = [System.Collections.Generic.List[object]]::new()
        foreach ($entry in $Value) { $list.Add((Get-TvReportRedacted $entry -SecretsOnly:$SecretsOnly)) }
        return , $list.ToArray()
    }
    if ($Value -isnot [System.Collections.IDictionary]) { return , $Value }
    $copy = [ordered]@{}
    if ($SecretsOnly) {
        $type = $Value["@odata.type"]
        $secretValue = ($type -is [string]) -and ($type -match 'SecretSettingValue$')
        foreach ($key in $Value.Keys) {
            $child = $Value[$key]
            if (($secretValue -and $key -ceq "value") -or ((Test-TvSecretKey ([string]$key)) -and $null -ne $child -and $child -isnot [bool])) { $copy[$key] = $script:TvRedacted }
            else { $copy[$key] = Get-TvReportRedacted $child -SecretsOnly }
        }
        return $copy
    }
    $encrypted = $Value.Contains("isEncrypted") -and $Value["isEncrypted"] -eq $true -and $Value["isEncrypted"] -is [bool]
    foreach ($key in $Value.Keys) {
        $child = $Value[$key]
        if ($encrypted -and $key -ceq "value" -and $null -ne $child) { $copy[$key] = $script:TvRedacted }
        else { $copy[$key] = Get-TvReportRedacted $child }
    }
    return $copy
}

function Get-TvReportSafe {
    param([AllowNull()][object]$Value)
    return Get-TvReportRedacted (Get-TvReportRedacted $Value) -SecretsOnly
}

# ---------------------------------------------------------------------------
# Comparison (mirror compareObjects, documentItem and redactedChanges in /api/detect-drifts)
# ---------------------------------------------------------------------------

$script:CompareSkipped = [System.Collections.Generic.HashSet[string]]::new([string[]]@('@odata.context', 'lastModifiedDateTime', 'createdDateTime', 'modifiedDateTime', 'id', 'version', 'description', 'settings@odata.context', 'secretReferenceValueId', 'lastSuccessfulSyncDateTime', 'lastSyncTriggeredDateTime', 'lastSyncErrorCode', 'syncedDeviceCount', 'adminAccountPassword'))

# skippedKey: fields the comparison leaves out, annotations included.
function Test-TvSkippedKey {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Key)
    return $script:CompareSkipped.Contains($Key) -or $Key.EndsWith("@odata.context", [StringComparison]::Ordinal) -or $Key.EndsWith("@odata.nextLink", [StringComparison]::Ordinal)
}

# canonical: key order independent text of one value without the skipped fields, for spotting
# unchanged items in unkeyed arrays.
function ConvertTo-TvCanonicalText {
    param([AllowNull()][object]$Value)
    if (Test-TvUndef $Value) { return "undefined" }
    if ($null -eq $Value -or -not (Test-TvJsObject $Value)) { return ConvertTo-TvJsJson $Value }
    $parts = [System.Collections.Generic.List[string]]::new()
    if (Test-TvJsArray $Value) {
        foreach ($entry in $Value) { $parts.Add((ConvertTo-TvCanonicalText $entry)) }
        return "[" + ($parts -join ",") + "]"
    }
    $keys = [System.Collections.Generic.List[string]]::new()
    foreach ($key in (Get-TvJsKeys $Value)) { if (-not (Test-TvSkippedKey $key)) { $keys.Add($key) } }
    $keys.Sort([StringComparer]::Ordinal)
    foreach ($key in $keys) { $parts.Add((ConvertTo-TvJsJson $key) + ":" + (ConvertTo-TvCanonicalText $Value[$key])) }
    return "{" + ($parts -join ",") + "}"
}

function New-TvChangeRow {
    param([string]$Field, [AllowNull()][object]$Old, [AllowNull()][object]$New)
    return [ordered]@{ field = $Field; oldValue = $Old; newValue = $New }
}

function Get-TvArrayItemKeys {
    param([Parameter(Mandatory)][AllowEmptyCollection()][object]$Items, [AllowEmptyString()][string]$Path)
    $keys = [System.Collections.Generic.List[string]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($item in $Items) {
        $key = $null
        if ($null -eq $item -or -not (Test-TvJsObject $item)) { $key = ConvertTo-TvJsJson $item }
        elseif ($Path.EndsWith("omaSettings")) {
            # item.displayName || item.omaUri
            $display = Get-TvMember $item "displayName"
            $key = if (Test-TvTruthy $display) { $display } else { Get-TvMember $item "omaUri" }
        } else {
            # App protection and app list entries are identified by their package or bundle ID;
            # without it, one added app would shift every later index.
            $identifier = Get-TvMember $item "mobileAppIdentifier"
            if ((Test-TvUndef $identifier) -or $null -eq $identifier) { $identifier = $item }
            $packageId = Get-TvMember $identifier "packageId"
            $bundleId = Get-TvMember $identifier "bundleId"
            if ($packageId -is [string] -and $packageId) { $key = $packageId }
            elseif ($bundleId -is [string] -and $bundleId) { $key = $bundleId }
            else {
                $instance = Get-TvMember $item "settingInstance"
                $key = if ((Test-TvUndef $instance) -or $null -eq $instance) { $script:TvUndefined } else { Get-TvMember $instance "settingDefinitionId" }
                if ((Test-TvUndef $key) -or $null -eq $key) { $key = Get-TvMember $item "settingDefinitionId" }
            }
        }
        if ($key -isnot [string]) { return $null }
        if (-not $seen.Add($key)) { return $null }
        $keys.Add($key)
    }
    return , $keys.ToArray()
}

# Adds the changes between two values to $Rows, like compareObjects. $EqualityOnly is
# context.equalityOnly: set inside the probes of the unkeyed array matching, which it disables.
function Compare-TvObjects {
    param([AllowNull()][object]$Old, [AllowNull()][object]$New, [AllowEmptyString()][string]$Path = "", [AllowNull()][object]$Parent = $null, [Parameter(Mandatory)][AllowEmptyCollection()][System.Collections.Generic.List[object]]$Rows, [bool]$EqualityOnly = $false)
    if ($null -eq $Old -or $null -eq $New -or -not (Test-TvJsObject $Old) -or -not (Test-TvJsObject $New)) {
        if ((ConvertTo-TvJsJson $Old) -cne (ConvertTo-TvJsJson $New)) { $Rows.Add((New-TvChangeRow $Path $Old $New)) }
        return
    }
    if ((Test-TvJsArray $Old) -and (Test-TvJsArray $New)) {
        $oldKeys = Get-TvArrayItemKeys $Old $Path
        $newKeys = Get-TvArrayItemKeys $New $Path
        if ($null -ne $oldKeys -and $null -ne $newKeys) {
            $oldSet = [System.Collections.Generic.HashSet[string]]::new([string[]]$oldKeys, [StringComparer]::Ordinal)
            $newMapOrdinal = [System.Collections.Generic.Dictionary[string, int]]::new([StringComparer]::Ordinal)
            for ($i = 0; $i -lt $newKeys.Count; $i++) { $newMapOrdinal[$newKeys[$i]] = $i }
            for ($i = 0; $i -lt $oldKeys.Count; $i++) {
                $itemPath = "$Path[$($oldKeys[$i])]"
                if ($newMapOrdinal.ContainsKey($oldKeys[$i])) { Compare-TvObjects $Old[$i] $New[$newMapOrdinal[$oldKeys[$i]]] $itemPath $Old[$i] $Rows -EqualityOnly $EqualityOnly }
                else { $Rows.Add((New-TvChangeRow $itemPath $Old[$i] $script:TvUndefined)) }
            }
            for ($i = 0; $i -lt $newKeys.Count; $i++) {
                if (-not $oldSet.Contains($newKeys[$i])) { $Rows.Add((New-TvChangeRow "$Path[$($newKeys[$i])]" $script:TvUndefined $New[$i])) }
            }
        } else {
            # No stable key: match items that are unchanged anywhere in the list first, so an
            # inserted or removed item is reported as itself. What is left is paired in order only
            # when both sides have the same number left; otherwise it is whole added and removed items.
            $newByValue = [System.Collections.Generic.Dictionary[string, System.Collections.Generic.List[int]]]::new([StringComparer]::Ordinal)
            for ($i = 0; $i -lt $New.Count; $i++) {
                $text = ConvertTo-TvCanonicalText $New[$i]
                if (-not $newByValue.ContainsKey($text)) { $newByValue[$text] = [System.Collections.Generic.List[int]]::new() }
                $newByValue[$text].Add($i)
            }
            $matchedNew = [System.Collections.Generic.HashSet[int]]::new()
            $leftoverOld = [System.Collections.Generic.List[int]]::new()
            for ($i = 0; $i -lt $Old.Count; $i++) {
                $text = ConvertTo-TvCanonicalText $Old[$i]
                $match = -1
                if ($newByValue.ContainsKey($text)) { foreach ($index in $newByValue[$text]) { if (-not $matchedNew.Contains($index)) { $match = $index; break } } }
                if ($match -lt 0) { $leftoverOld.Add($i) } else { [void]$matchedNew.Add($match) }
            }
            $leftoverNew = [System.Collections.Generic.List[int]]::new()
            for ($i = 0; $i -lt $New.Count; $i++) { if (-not $matchedNew.Contains($i)) { $leftoverNew.Add($i) } }
            # Items that differ only inside a nested keyed list are unchanged by the comparison's
            # own rules. The probes are capped and run with EqualityOnly, which disables this pass
            # inside them, so nested unkeyed lists cannot stall the comparison.
            if (-not $EqualityOnly -and $leftoverOld.Count * $leftoverNew.Count -le 2500) {
                foreach ($oldIndex in @($leftoverOld.ToArray())) {
                    $equalAt = -1
                    for ($position = 0; $position -lt $leftoverNew.Count; $position++) {
                        $probe = [System.Collections.Generic.List[object]]::new()
                        Compare-TvObjects $Old[$oldIndex] $New[$leftoverNew[$position]] "$Path[$oldIndex]" $Old[$oldIndex] $probe -EqualityOnly $true
                        if ($probe.Count -eq 0) { $equalAt = $position; break }
                    }
                    if ($equalAt -ge 0) {
                        $leftoverNew.RemoveAt($equalAt)
                        [void]$leftoverOld.Remove($oldIndex)
                    }
                }
            }
            if ($leftoverOld.Count -eq $leftoverNew.Count) {
                for ($position = 0; $position -lt $leftoverOld.Count; $position++) {
                    $oldIndex = $leftoverOld[$position]
                    Compare-TvObjects $Old[$oldIndex] $New[$leftoverNew[$position]] "$Path[$oldIndex]" $Old[$oldIndex] $Rows -EqualityOnly $EqualityOnly
                }
            } else {
                foreach ($i in $leftoverOld) { $Rows.Add((New-TvChangeRow "$Path[$i]" $Old[$i] $script:TvUndefined)) }
                foreach ($i in $leftoverNew) { $Rows.Add((New-TvChangeRow "$Path[$i]" $script:TvUndefined $New[$i])) }
            }
        }
        return
    }
    $keys = [System.Collections.Generic.List[string]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($key in (Get-TvJsKeys $Old) + (Get-TvJsKeys $New)) { if ($seen.Add($key)) { $keys.Add($key) } }
    foreach ($key in $keys) {
        if (Test-TvSkippedKey $key) { continue }
        $oldValue = Get-TvMember $Old $key
        $newValue = Get-TvMember $New $key
        $currentPath = if ($Path) { "$Path.$key" } else { $key }
        if ((Test-TvJsObject $oldValue) -and (Test-TvJsObject $newValue)) {
            Compare-TvObjects $oldValue $newValue $currentPath $Old $Rows -EqualityOnly $EqualityOnly
        } elseif ((ConvertTo-TvJsJson $oldValue) -cne (ConvertTo-TvJsJson $newValue)) {
            $row = New-TvChangeRow $currentPath $oldValue $newValue
            if ($currentPath.Contains("omaSettings") -and $key -ceq "value" -and $null -ne $Parent) {
                $display = Get-TvMember $Parent "displayName"
                if (Test-TvTruthy $display) { $row.displayName = $display }
            }
            $Rows.Add($row)
        }
    }
}

function Get-TvEmptyLike {
    param([AllowNull()][object]$Value)
    if (Test-TvJsArray $Value) { return , @() }
    if ($Value -isnot [System.Collections.IDictionary]) { return $script:TvUndefined }
    $copy = [ordered]@{}
    foreach ($key in $Value.Keys) { $copy[$key] = Get-TvEmptyLike $Value[$key] }
    return $copy
}

# Every setting of an added or deleted item, as changes from or to "not set".
function Get-TvDocumentedRows {
    param([AllowNull()][object]$Content, [ValidateSet("added", "deleted")][string]$Change)
    $redacted = Get-TvReportSafe (Get-TvRoleAssignmentSnapshot $Content)
    $empty = Get-TvRoleAssignmentSnapshot (Get-TvEmptyLike $redacted)
    $rows = [System.Collections.Generic.List[object]]::new()
    if ($Change -eq "added") { Compare-TvObjects $empty $redacted "" $null $rows } else { Compare-TvObjects $redacted $empty "" $null $rows }
    return , $rows
}

# The changes of a modified item with secrets redacted, plus one Secret values row when a secret changed.
function Get-TvRedactedChangeRows {
    param([AllowNull()][object]$Older, [AllowNull()][object]$Newer)
    $Older = Get-TvEnrollmentComparison (Get-TvRoleAssignmentSnapshot $Older)
    $Newer = Get-TvEnrollmentComparison (Get-TvRoleAssignmentSnapshot $Newer)
    $rows = [System.Collections.Generic.List[object]]::new()
    Compare-TvObjects (Get-TvReportSafe $Older) (Get-TvReportSafe $Newer) "" $null $rows
    $shown = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($row in $rows) { [void]$shown.Add($row.field) }
    $raw = [System.Collections.Generic.List[object]]::new()
    Compare-TvObjects $Older $Newer "" $null $raw
    foreach ($row in $raw) {
        if (-not $shown.Contains($row.field)) {
            $secret = New-TvChangeRow "secretValues" $script:TvRedacted $script:TvRedacted
            $secret.displayName = "Secret values"
            $rows.Add($secret)
            break
        }
    }
    return , $rows
}

# ---------------------------------------------------------------------------
# Readable names and values (mirror src/shared/intune/drift-format.ts)
# ---------------------------------------------------------------------------

$script:Acronyms = @{
    os = "OS"; id = "ID"; ids = "IDs"; url = "URL"; urls = "URLs"; uri = "URI"; vpn = "VPN"; pin = "PIN"; ip = "IP"; dns = "DNS"; mdm = "MDM"; oma = "OMA"
    tpm = "TPM"; usb = "USB"; smb = "SMB"; tls = "TLS"; ssl = "SSL"; sso = "SSO"; uac = "UAC"; wifi = "Wi-Fi"; ios = "iOS"; macos = "macOS"; pua = "PUA"
    asr = "ASR"; lsa = "LSA"; ui = "UI"; api = "API"; ssid = "SSID"; eap = "EAP"; ntlm = "NTLM"; rdp = "RDP"; bitlocker = "BitLocker"; onedrive = "OneDrive"
}
$script:Words = [System.Collections.Generic.HashSet[string]]::new([string[]]@(@'
access account accounts action actions active add additional address admin administrator advanced age alert alerts all allow allowed always
and android antivirus app apple application applications apps archive attack audit authentication auto automatic available background
backup banner battery behavior biometric block blocked bluetooth boot browser browsing cache camera certificate change check child
classic clear client cloud code collection command compliance computer config configuration configure connect connection consent
control controlled copy credential credentials critical custom data date day days default defender delete delivery deny detection
device devices diagnostic disable disabled disk display domain download drive drives edge email emails enable enabled encrypt encryption
endpoint enforce enhanced enrollment exclusion exclusions execution experience explorer extension extensions failed feature features
file files filter firewall folder folders for from full game guard guest hello history home host hours identity idle inactive
inbound install installation interval key keyboard kiosk language length level limit list local location lock logon low maximum
microsoft minimum minutes mode monitor monitoring network new notification notifications number of office on outbound password
passwords path personal phone policy power prevent preview print printer privacy private profile prompt protection proxy public
quick real recovery reduction remote removable remove report reporting require required requirement restart restrict restricted
retention rule rules run safe sample samples save scan scans schedule scheduled screen script scripts search secure security sending
sensitive service services session setting settings share sharing shell sign signature size smart software source standard start
startup state storage store submit surface sync system tamper telemetry time timeout to type update updates upload usage user users
value version web window windows wipe with work workplace
'@.Trim() -split '\s+'), [StringComparer]::Ordinal)

function Get-TvAcronym {
    param([AllowEmptyString()][string]$Word)
    if ($script:Acronyms.ContainsKey($Word) -and [StringComparer]::Ordinal.Equals($Word, $Word.ToLowerInvariant())) { return $script:Acronyms[$Word] }
    return $null
}

function Get-TvSplitWords {
    param([Parameter(Mandatory)][string]$Text)
    if ($Text.Length -gt 80) { return $Text }
    $best = [object[]]::new($Text.Length + 1)
    $best[0] = [string[]]@()
    for ($i = 1; $i -le $Text.Length; $i++) {
        for ($j = [Math]::Max(0, $i - 20); $j -lt $i; $j++) {
            $previous = $best[$j]
            $piece = $Text.Substring($j, $i - $j)
            if ($null -ne $previous -and ($script:Words.Contains($piece) -or $null -ne (Get-TvAcronym $piece)) -and ($null -eq $best[$i] -or $previous.Count + 1 -lt $best[$i].Count)) {
                $best[$i] = [string[]]@($previous + $piece)
            }
        }
    }
    if ($null -eq $best[$Text.Length]) { return $Text }
    return ($best[$Text.Length] -join " ")
}

function Get-TvHumanized {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Name)
    $text = $Name -creplace '^@odata\.', ''
    $text = $text -creplace '[_\-.]+', ' '
    $text = $text -creplace '([a-z0-9])([A-Z])', '$1 $2'
    $text = $text -creplace '([A-Z]+)([A-Z][a-z])', '$1 $2'
    $raw = @($text.Trim() -split '\s+' | Where-Object { $_ })
    $joined = [System.Collections.Generic.List[string]]::new()
    foreach ($word in $raw) {
        $combined = if ($joined.Count) { ($joined[$joined.Count - 1] + $word).ToLowerInvariant() } else { $word.ToLowerInvariant() }
        $acronym = if ($joined.Count) { Get-TvAcronym $combined } else { $null }
        if ($joined.Count -and $null -ne $acronym) { $joined[$joined.Count - 1] = $acronym } else { $joined.Add($word) }
    }
    $words = [System.Collections.Generic.List[string]]::new()
    foreach ($word in $joined) {
        if ($word -ceq $word.ToLowerInvariant() -and $word.Length -gt 8 -and $null -eq (Get-TvAcronym $word)) { foreach ($part in ((Get-TvSplitWords $word) -split " ")) { $words.Add($part) } }
        else { $words.Add($word) }
    }
    $out = for ($index = 0; $index -lt $words.Count; $index++) {
        $word = $words[$index]
        $acronym = Get-TvAcronym $word.ToLowerInvariant()
        if ($null -ne $acronym) { $acronym; continue }
        if ($word.Length -gt 1 -and $word -ceq $word.ToUpperInvariant() -and $word -cmatch '[A-Z]') { $word; continue }
        $lower = $word.ToLowerInvariant()
        if ($index -eq 0) { $lower.Substring(0, 1).ToUpperInvariant() + $lower.Substring(1) } else { $lower }
    }
    $result = @($out) -join " "
    if ($result) { return $result }
    return $Name
}

function Get-TvNameLookup {
    param([AllowNull()][object]$Map, [AllowNull()][string]$Key)
    if ($null -eq $Map -or $null -eq $Key) { return $null }
    if ($Map.ContainsKey($Key)) { return [string]$Map[$Key] }
    return $null
}

function Get-TvSettingNameOf {
    param([string]$DefinitionId, [AllowNull()][object]$Names)
    $name = if ($Names) { Get-TvNameLookup $Names.settings $DefinitionId } else { $null }
    if ($name -and $name -cne $script:GenericGroupName) { return $name }
    return $null
}

function Get-TvPayloadSettingId {
    param([Parameter(Mandatory)][string]$DefinitionId)
    $half = ($DefinitionId.Length - 1) / 2
    if ($half -gt 0 -and [Math]::Floor($half) -eq $half -and $DefinitionId[[int]$half] -eq "_" -and $DefinitionId.Substring(0, [int]$half) -ceq $DefinitionId.Substring([int]$half + 1)) { return $DefinitionId.Substring(0, [int]$half) }
    return $DefinitionId
}

$script:VendorPrefix = [regex]::new('^(?:device|user)_vendor_msft_(?:policy_(?:config|result)_)?|^vendor_msft_|^com\.apple\.', [Text.RegularExpressions.RegexOptions]::IgnoreCase)

function Get-TvDefinitionLabel {
    param([Parameter(Mandatory)][string]$DefinitionId, [AllowNull()][object]$Names)
    $named = Get-TvSettingNameOf $DefinitionId $Names
    if ($named) { return $named }
    $stripped = $script:VendorPrefix.Replace((Get-TvPayloadSettingId $DefinitionId), "", 1)
    $parts = @($stripped -split '[_.]' | Where-Object { $_ })
    if ($parts.Count -eq 0) { return $DefinitionId }
    $setting = Get-TvHumanized $parts[$parts.Count - 1]
    if ($parts.Count -eq 1) { return $setting }
    return "$(Get-TvHumanized $parts[$parts.Count - 2]): $setting"
}

$script:ValuePath = [regex]::new('^(?:\.settingInstance)?(?:\.(?:choiceSettingValue|simpleSettingValue|groupSettingCollectionValue|simpleSettingCollectionValue|choiceSettingCollectionValue))?(?:\.value)?$')

function Get-TvSegmentLabel {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Segment)
    $match = [regex]::Match($Segment, '^([^\[]*)(?:\[(.+)\])?$')
    $name = if ($match.Success) { $match.Groups[1].Value } else { $Segment }
    $hasKey = $match.Success -and $match.Groups[2].Success
    $base = if ($name) { Get-TvHumanized $name } else { "Item" }
    if (-not $hasKey) { return $base }
    $key = $match.Groups[2].Value
    if ($key -match '^\d+$') { return "$base (item $([Int64]$key + 1))" }
    return "${base}: $($key -creplace '^"(.*)"$', '$1')"
}

# Mirror COMPLIANCE_SETTINGS in src/shared/intune/compliance-settings.ts.
$script:ComplianceLabels = [ordered]@{
    secureByDefault                       = "Mark devices with no compliance policy assigned as"
    deviceComplianceCheckinThresholdDays  = "Compliance status validity period (days)"
    isScheduledActionEnabled              = "Scheduled actions for noncompliance"
    enhancedJailBreak                     = "Enhanced jailbreak detection"
}

function Get-TvComplianceValue {
    param([string]$Key, [AllowNull()][object]$Value)
    switch -CaseSensitive ($Key) {
        "secureByDefault" { if ($Value -is [bool]) { if ($Value) { return "Not compliant" } else { return "Compliant" } }; return "Not set" }
        "deviceComplianceCheckinThresholdDays" { if ((Test-TvJsNumber $Value) -and $Value -gt 0) { return ConvertTo-TvJsNumber $Value }; return "Not set (Intune uses 30)" }
        { $_ -in @("isScheduledActionEnabled", "enhancedJailBreak") } { if ($Value -is [bool]) { if ($Value) { return "Enabled" } else { return "Disabled" } }; return "Not set" }
    }
    return $null
}

# settingLabel: returns @{ Label; DefinitionId; Property }.
function Get-TvSettingLabel {
    param([Parameter(Mandatory)][object]$Row, [AllowNull()][object]$Names)
    $path = [string]$Row.field
    $displayName = if ($Row.Contains("displayName")) { $Row.displayName } else { $null }
    if (-not $path) { return @{ Label = "Whole item" } }
    $oma = [regex]::Match($path, 'omaSettings\[([^\]]+)\](?:\.(.+))?$')
    if ($oma.Success) {
        $name = if ($null -ne $displayName) { [string]$displayName } else { $oma.Groups[1].Value }
        $property = if ($oma.Groups[2].Success) { $oma.Groups[2].Value } else { $null }
        if ($property -and $property -cne "value") { return @{ Label = "${name}: $(Get-TvHumanized ($property -split '\.')[-1])" } }
        return @{ Label = $name }
    }
    if ($null -ne $displayName) { return @{ Label = [string]$displayName } }
    if ($script:ComplianceLabels.Contains($path)) { return @{ Label = $script:ComplianceLabels[$path]; Property = $path } }
    $definitions = [regex]::Matches($path, '\[([^\]"]*[_.][^\]"]*)\]')
    if ($path.StartsWith("settings[") -and $definitions.Count -gt 0) {
        $last = $definitions[$definitions.Count - 1]
        $definitionId = $last.Groups[1].Value
        $rest = $path.Substring($last.Index + $last.Length)
        $label = Get-TvDefinitionLabel $definitionId $Names
        if ($script:ValuePath.IsMatch($rest)) { return @{ Label = $label; DefinitionId = $definitionId } }
        $property = @($rest -split '\.' | Where-Object { $_ })
        if ($property.Count) { $label = "$label ($((Get-TvSegmentLabel $property[-1]).ToLowerInvariant()))" }
        return @{ Label = $label; DefinitionId = $definitionId }
    }
    $segments = [regex]::Split($path, '\.(?![^\[]*\])')
    $lastSegment = $segments[$segments.Count - 1]
    $parent = if ($segments.Count -ge 2) { $segments[$segments.Count - 2] } else { $null }
    if ($parent -and $lastSegment -match '^(?:value|values)$') { return @{ Label = "$(Get-TvSegmentLabel $parent): $($lastSegment.ToLowerInvariant())" } }
    return @{ Label = Get-TvSegmentLabel $lastSegment }
}

function Get-TvChoiceText {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Value, [AllowNull()][string]$DefinitionId)
    if ($DefinitionId -and $Value.ToLowerInvariant().StartsWith("$($DefinitionId.ToLowerInvariant())_")) { return Get-TvHumanized $Value.Substring($DefinitionId.Length + 1) }
    return $Value
}

$script:ChoiceValue = [regex]::new('^(?:device|user)_vendor_msft_[a-z0-9_.]+_([a-z0-9]+)$|^com\.apple\.[a-z0-9_.]+_([a-z0-9]+)$', [Text.RegularExpressions.RegexOptions]::IgnoreCase)

function Get-TvSettingSummary {
    param([AllowNull()][object]$Value, [AllowNull()][object]$Names)
    if ($Value -isnot [System.Collections.IDictionary]) { return $null }
    $instance = Get-TvMember $Value "settingInstance"
    if ((Test-TvUndef $instance) -or $null -eq $instance) {
        $id = Get-TvMember $Value "settingDefinitionId"
        $instance = if (Test-TvTruthy $id) { $Value } else { $null }
    }
    if ($instance -isnot [System.Collections.IDictionary]) { return $null }
    $definitionId = Get-TvMember $instance "settingDefinitionId"
    if ($definitionId -isnot [string]) { return $null }
    $label = Get-TvDefinitionLabel $definitionId $Names
    $choice = Get-TvMember (Get-TvMember $instance "choiceSettingValue") "value"
    $simple = Get-TvMember (Get-TvMember $instance "simpleSettingValue") "value"
    if ($choice -is [string]) {
        $option = if ($Names) { Get-TvNameLookup $Names.options $choice } else { $null }
        if ($null -eq $option) { $option = Get-TvChoiceText $choice $definitionId }
        return "$label = $option"
    }
    if (-not (Test-TvUndef $simple) -and ($null -eq $simple -or -not (Test-TvJsObject $simple))) { return "$label = $(ConvertTo-TvJsString $simple)" }
    return $label
}

# formatValue, as the text and whether it was JSON with an optional summary.
function Format-TvValue {
    param([AllowNull()][object]$Value, [AllowNull()][string]$DefinitionId, [AllowNull()][object]$Names, [AllowNull()][string]$Property)
    if ($Property -and ((Test-TvUndef $Value) -or $null -eq $Value -or -not (Test-TvJsObject $Value))) {
        $compliance = Get-TvComplianceValue $Property $(if (Test-TvUndef $Value) { $null } else { $Value })
        if ($null -ne $compliance) { return @{ Kind = "text"; Text = $compliance } }
    }
    if ((Test-TvUndef $Value) -or $null -eq $Value -or ($Value -is [string] -and $Value -eq "")) { return @{ Kind = "empty"; Text = "Not set" } }
    if ($Value -is [bool] -or (Test-TvJsNumber $Value)) { return @{ Kind = "text"; Text = ConvertTo-TvJsString $Value } }
    if ($Value -is [string]) {
        $option = if ($Names) { Get-TvNameLookup $Names.options $Value } else { $null }
        if ($null -ne $option) { return @{ Kind = "text"; Text = $option } }
        $shortened = Get-TvChoiceText $Value $DefinitionId
        if ($shortened -cne $Value) { return @{ Kind = "text"; Text = $shortened } }
        $choice = $script:ChoiceValue.Match($Value)
        if ($choice.Success) { return @{ Kind = "text"; Text = Get-TvHumanized $(if ($choice.Groups[1].Success) { $choice.Groups[1].Value } else { $choice.Groups[2].Value }) } }
        return @{ Kind = "text"; Text = $Value }
    }
    return @{ Kind = "json"; Summary = Get-TvSettingSummary $Value $Names }
}

# ---------------------------------------------------------------------------
# Report values (mirror describeValue and describeAssignment in change-report.ts)
# ---------------------------------------------------------------------------

$script:AssignmentTargets = [System.Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
$script:AssignmentTargets["#microsoft.graph.groupAssignmentTarget"] = "Included group"
$script:AssignmentTargets["#microsoft.graph.cloudPcManagementGroupAssignmentTarget"] = "Included group"
$script:AssignmentTargets["#microsoft.graph.exclusionGroupAssignmentTarget"] = "Excluded group"
$script:AssignmentTargets["#microsoft.graph.allDevicesAssignmentTarget"] = "All devices"
$script:AssignmentTargets["#microsoft.graph.allLicensedUsersAssignmentTarget"] = "All users"
$script:AssignmentTargets["#microsoft.graph.allUsersAssignmentTarget"] = "All users"

function Get-TvClip {
    param([AllowEmptyString()][string]$Text)
    if ($Text.Length -gt $script:MaxValueLength) { return $Text.Substring(0, $script:MaxValueLength - 3) + "..." }
    return $Text
}

function Get-TvAssignmentLine {
    param([AllowNull()][object]$Value)
    $target = Get-TvMember $Value "target"
    if ($target -isnot [System.Collections.IDictionary]) { return $null }
    $type = Get-TvMember $target "@odata.type"
    $kind = if ($type -is [string]) { if ($script:AssignmentTargets.ContainsKey($type)) { $script:AssignmentTargets[$type] } else { $type -creplace '^#microsoft\.graph\.', '' } } else { "Assignment" }
    $groupId = Get-TvMember $target "groupId"
    $group = if ($groupId -is [string]) { " $groupId" } else { "" }
    $filterType = Get-TvMember $target "deviceAndAppManagementAssignmentFilterType"
    $filterId = Get-TvMember $target "deviceAndAppManagementAssignmentFilterId"
    $filter = ""
    if ($filterId -is [string] -and $filterId -and $filterType -cne "none") {
        $typeText = if ((Test-TvUndef $filterType) -or $null -eq $filterType) { "" } else { ConvertTo-TvJsString $filterType }
        $filter = " (filter $typeText $filterId)"
        $at = $filter.IndexOf("  ")
        if ($at -ge 0) { $filter = $filter.Remove($at, 1) }
    }
    return "$kind$group$filter"
}

function Get-TvReportValue {
    param([string]$Field, [AllowNull()][object]$Value, [AllowNull()][string]$DefinitionId, [AllowNull()][object]$Names, [AllowNull()][string]$Property)
    if ($Field.StartsWith("assignments[") -and (Test-TvJsObject $Value)) {
        $line = Get-TvAssignmentLine $Value
        if ($line) { return $line }
    }
    if ($null -ne $Value -and (Test-TvJsObject $Value)) {
        # An app entry reads as its package or bundle ID.
        $identifier = Get-TvMember $Value "mobileAppIdentifier"
        if ((Test-TvUndef $identifier) -or $null -eq $identifier) { $identifier = $Value }
        $app = Get-TvMember $identifier "packageId"
        if ((Test-TvUndef $app) -or $null -eq $app) { $app = Get-TvMember $identifier "bundleId" }
        if ($app -is [string] -and $app) { return Get-TvClip $app }
    }
    if ($Field -match 'omaSettings\[[^\]]+\]$' -and (Test-TvJsObject $Value)) {
        $uri = Get-TvMember $Value "omaUri"
        $inner = Get-TvMember $Value "value"
        $prefix = if ($uri -is [string]) { "$uri = " } else { "" }
        $text = if ($inner -is [string] -or $inner -is [bool] -or (Test-TvJsNumber $inner)) { ConvertTo-TvJsString $inner } else { ConvertTo-TvJsJson $(if (Test-TvUndef $inner) { $null } else { $inner }) }
        return Get-TvClip "$prefix$text"
    }
    $formatted = Format-TvValue $Value $DefinitionId $Names $Property
    if ($formatted.Kind -ne "json") { return Get-TvClip $formatted.Text }
    if ($formatted.Summary) {
        $summary = [string]$formatted.Summary
        $at = $summary.IndexOf(" = ")
        if ($at -ge 0) { return Get-TvClip $summary.Substring($at + 3) }
        return Get-TvClip $summary
    }
    return Get-TvClip (ConvertTo-TvJsJson $Value)
}

# definitionIdsIn: the Settings Catalog setting definitions the changes mention.
function Get-TvDefinitionIds {
    param([Parameter(Mandatory)][AllowEmptyCollection()][object]$Rows)
    $ids = [System.Collections.Generic.List[string]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $walk = $null
    $walk = {
        param($value, $depth)
        if ($ids.Count -ge $script:MaxDefinitions -or $depth -gt 12 -or -not (Test-TvJsObject $value)) { return }
        if (Test-TvJsArray $value) { foreach ($entry in $value) { & $walk $entry ($depth + 1) }; return }
        $id = Get-TvMember $value "settingDefinitionId"
        if ($id -is [string] -and $id -and $seen.Add($id)) { $ids.Add($id) }
        foreach ($key in $value.Keys) { & $walk $value[$key] ($depth + 1) }
    }
    foreach ($row in $Rows) {
        if (-not ([string]$row.field).StartsWith("settings[")) { continue }
        foreach ($match in [regex]::Matches([string]$row.field, '\[([^\]"]*[_.][^\]"]*)\]')) { if ($seen.Add($match.Groups[1].Value)) { $ids.Add($match.Groups[1].Value) } }
        & $walk $row.oldValue 0
        & $walk $row.newValue 0
        if ($ids.Count -ge $script:MaxDefinitions) { break }
    }
    return , @($ids | Select-Object -First $script:MaxDefinitions)
}

# Setting and option names from Graph setting definition bodies, like readSettingNames.
# $Definitions maps a definition id to its body, or to $null when Graph does not know it.
function ConvertTo-TvSettingNames {
    param([Parameter(Mandatory)][AllowEmptyCollection()][string[]]$Ids, [Parameter(Mandatory)][hashtable]$Definitions)
    $names = @{ settings = [System.Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal); options = [System.Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal) }
    foreach ($id in $Ids) {
        if (-not $Definitions.ContainsKey($id)) { continue }
        $body = $Definitions[$id]
        if ($body -isnot [System.Collections.IDictionary]) { continue }
        $options = [System.Collections.Generic.List[object]]::new()
        $optionList = Get-TvMember $body "options"
        if (Test-TvJsArray $optionList) {
            foreach ($option in $optionList) {
                $itemId = Get-TvMember $option "itemId"
                $display = Get-TvMember $option "displayName"
                if ($itemId -is [string] -and $display -is [string] -and $display.Trim()) { $options.Add(@($itemId, $display.Trim())) }
            }
        }
        $display = Get-TvMember $body "displayName"
        if ($display -isnot [string] -or -not $display.Trim()) { continue }
        $name = $display.Trim()
        if ($name -ceq $script:GenericGroupName) {
            $name = $null
            $keywords = Get-TvMember $body "keywords"
            if (Test-TvJsArray $keywords) { foreach ($word in $keywords) { if ($word -is [string] -and $word.Trim() -ne "") { $name = $word.Trim(); break } } }
        }
        if ($name) { $names.settings[$id] = $name }
        foreach ($option in $options) { $names.options[$option[0]] = $option[1] }
    }
    return $names
}

# ---------------------------------------------------------------------------
# Backups and the items that changed (mirror compareBackups, sameItem and coveredFolders)
# ---------------------------------------------------------------------------

# Mirror LEGACY_FOLDERS in src/shared/intune/scope.ts: what backups covered before they recorded Scope.Included.
$script:LegacyFolders = @(
    "DeviceConfigurations", "ConfigurationPolicies", "GroupPolicyConfigurations", "ReusablePolicySettings", "HardwareConfigurations",
    "CompliancePolicies", "ComplianceSettingsPolicies", "ComplianceScripts", "EndpointSecurityIntents", "PowerShellScripts", "ShellScripts",
    "CustomAttributeScripts", "Remediations", "FeatureUpdateProfiles", "QualityUpdateProfiles", "QualityUpdatePolicies", "DriverUpdateProfiles",
    "AppCategories", "Apps", "AppConfigurationPolicies", "ManagedAppConfigurations", "AppProtectionIOS", "AppProtectionAndroid",
    "AppProtectionWindows", "PolicySets", "EnrollmentConfigurations", "AutopilotProfiles", "AppleEnrollmentProfiles", "AppleAutomatedEnrollment",
    "AndroidEnrollmentProfiles", "DeviceCategories", "TermsAndConditions", "AssignmentFilters", "ScopeTags", "RoleDefinitions",
    "NotificationTemplates", "Branding", "DeviceCleanupRules", "MultiAdminApprovalPolicies")
$script:LegacyLabels = @{ DeviceConfigurations = "Device Configuration"; CompliancePolicies = "Compliance Policy"; DeviceCompliancePolicies = "Compliance Policy"; ConfigurationPolicies = "Configuration Policy" }
$script:ConditionalAccessLabels = @("Conditional Access policies", "Named locations", "Authentication strengths")

# Mirror backupReadCoverage. Keep the 0.5.3 scope rule when the manifest only has a failure count.
function Get-TvBackupReadCoverage {
    param([Parameter(Mandatory)][object]$Metadata, [Parameter(Mandatory)][string[]]$Known)
    $scope = Get-TvProp $Metadata "Scope"
    $recorded = Get-TvMember $scope "Included"
    $outcomes = Get-TvMember $Metadata "Outcomes"
    $attempted = if (Test-TvJsArray $recorded) { @($recorded | Where-Object { $_ -is [string] }) } else { $script:LegacyFolders }
    $excluded = Get-TvMember $scope "Excluded"
    $excluded = if (Test-TvJsArray $excluded) { @($excluded | Where-Object { $_ -is [string] }) } else { @() }
    $byFolder = [System.Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
    if (Test-TvJsArray $outcomes) {
        foreach ($outcome in $outcomes) {
            $folder = Get-TvProp $outcome "Folder"
            if ($folder -isnot [string]) { continue }
            # What the tenant has no license for, or only a signed-in admin can read, was never going to be compared.
            if (($folder -clike "CloudPc*" -or $folder -ceq "RemoteHelpSettings") -and (Get-TvProp $outcome "Outcome") -ceq "skipped" -and (Get-TvProp $outcome "Cause") -cin @("license", "signedIn")) { $excluded = @($excluded) + $folder }
            $byFolder[$folder] = if ($byFolder.ContainsKey($folder)) { $null } else { Get-TvProp $outcome "Outcome" }
        }
    }
    $selectedSources = if ((Test-TvJsArray $outcomes) -and -not (Test-TvJsArray $recorded)) { @($byFolder.Keys) } else { @($attempted) + @($byFolder.Keys) }
    $selected = @($selectedSources | Where-Object { $excluded -cnotcontains $_ } | Select-Object -Unique)
    $status = Get-TvProp $Metadata "Status"
    if ($null -eq $status) { $status = Get-TvProp $Metadata "status" }
    $needsOutcomes = -not (Test-TvUndef $outcomes) -or (Get-TvProp $Metadata "Coverage") -ceq "Incomplete"
    $failed = Get-TvMember $Metadata "FailedTypes"
    $failed = if (Test-TvJsArray $failed) { @($failed | Where-Object { $_ -is [string] }) } else { @() }
    $failures = Get-TvProp $Metadata "Failures"
    $assigned = @($failed | Where-Object { $selected -ccontains $_ } | Select-Object -Unique).Count
    $legacyReadFailure = -not $needsOutcomes -and (Test-TvJsNumber $failures) -and $failures -gt $assigned
    $missing = @($excluded) + @($failed)
    foreach ($field in @("SkippedTypes", "AppOnlyExcludedTypes")) {
        $source = Get-TvMember $Metadata $field
        if (Test-TvJsArray $source) { $missing += @($source | Where-Object { $_ -is [string] }) }
    }
    $indexes = Get-TvMember $Metadata "LargeItems"
    $readable = @()
    if ([string]$status -notmatch 'fail|^\s*cancelled\s*$') {
        $readable = @($Known | Where-Object {
            $index = Get-TvProp $indexes $_
            $selected -ccontains $_ -and $missing -cnotcontains $_ -and
                (-not $needsOutcomes -or $byFolder[$_] -cin @("saved", "notConfigured")) -and
                ($null -eq $index -or ($index.complete -is [bool] -and $index.complete))
        })
    }
    # Match desktop registry order for known types and retain the declarations from other services.
    $ordered = @($Known | Where-Object { $selected -ccontains $_ }) + @($selected | Where-Object { $Known -cnotcontains $_ })
    return @{ Selected = $ordered; Readable = $readable; LegacyReadFailure = $legacyReadFailure }
}

function Test-TvSameItem {
    param([Parameter(Mandatory)][object]$Previous, [Parameter(Mandatory)][object]$Item)
    if ((Get-TvProp $Previous "hash") -ceq (Get-TvProp $Item "hash")) { return $true }
    $configuration = Get-TvProp $Previous "hashWithoutTokenSync"
    if ($configuration -and $configuration -ceq (Get-TvProp $Item "hashWithoutTokenSync")) { return $true }
    $previousLegacyRole = Get-TvProp $Previous "hashWithLegacyRoleAssignments"
    $legacyRole = Get-TvProp $Item "hashWithLegacyRoleAssignments"
    if ($null -eq $previousLegacyRole -and $null -ne $legacyRole -and $legacyRole -ceq (Get-TvProp $Previous "hash")) { return $true }
    if ($null -eq $legacyRole -and $null -ne $previousLegacyRole -and $previousLegacyRole -ceq (Get-TvProp $Item "hash")) { return $true }
    $previousMasked = Get-TvProp $Previous "hashWithMaskedSecrets"
    if (((Get-TvProp $Previous "secretsMasked") -eq $true -or (Get-TvProp $Item "secretsMasked") -eq $true) -and $null -ne $previousMasked) { return $previousMasked -ceq (Get-TvProp $Item "hashWithMaskedSecrets") }
    return $null -eq (Get-TvProp $Previous "hashWithEmptyAssignments") -and $null -ne (Get-TvProp $Item "hashWithEmptyAssignments") -and (Get-TvProp $Previous "hash") -ceq (Get-TvProp $Item "hashWithEmptyAssignments")
}

# Severity of a change, like determineSeverity in the drift route.
function Get-TvChangeSeverity {
    param([string]$PolicyType, [string]$ChangeType, [AllowNull()][object]$Rows)
    if ($ChangeType -eq "deleted" -and $PolicyType -ceq "Compliance Policy") { return "critical" }
    if ($script:ConditionalAccessLabels -ccontains $PolicyType) {
        if ($ChangeType -eq "deleted") { return "critical" }
        foreach ($row in @($Rows)) { if ($row -and [string]$row.field -cmatch '^(state|conditions\.users|grantControls|sessionControls|conditions\.locations|ipRanges|countriesAndRegions|isTrusted|allowedCombinations)') { return "critical" } }
        return "warning"
    }
    if ($null -ne $Rows) {
        foreach ($row in @($Rows)) {
            $field = ([string]$row.field).ToLowerInvariant()
            foreach ($critical in @("passwordrequired", "encryption", "jailbreak", "firewall", "antivirus", "bitlocker", "securebydefault")) { if ($field.Contains($critical)) { return "critical" } }
        }
    }
    if ($ChangeType -eq "deleted") { return "warning" }
    if ($ChangeType -eq "modified" -and ($PolicyType -ceq "Compliance Policy" -or $PolicyType -ceq "Device Configuration" -or $PolicyType -ceq "Compliance policy settings")) { return "warning" }
    return "info"
}

# The changed items between two backups as drift entries. $ReadItem returns an item's parsed
# content for (backup name, "<folder>/<file>") or throws; $Types is the runbook type table.
function Get-TvBackupDrifts {
    param(
        [Parameter(Mandatory)][hashtable]$Older,
        [Parameter(Mandatory)][hashtable]$Newer,
        [Parameter(Mandatory)][object[]]$Types,
        [Parameter(Mandatory)][scriptblock]$ReadItem,
        [string[]]$Folders
    )
    $known = [string[]]@($Types | ForEach-Object { $_.Folder })
    $byFolder = @{}
    foreach ($type in $Types) { $byFolder[$type.Folder] = $type }
    $before = Get-TvProp $Older.Metadata "Items"
    $after = Get-TvProp $Newer.Metadata "Items"
    $beforeCoverage = Get-TvBackupReadCoverage $Older.Metadata $known
    $afterCoverage = Get-TvBackupReadCoverage $Newer.Metadata $known
    $shared = @($afterCoverage.Readable | Where-Object { $beforeCoverage.Readable -ccontains $_ })
    $unknown = @($beforeCoverage.Selected + $afterCoverage.Selected | Where-Object { $shared -cnotcontains $_ } | Select-Object -Unique)
    if ($PSBoundParameters.ContainsKey("Folders")) { $shared = @($shared | Where-Object { $Folders -ccontains $_ }) }
    $ordinary = @($shared | Where-Object { $null -eq (Get-TvProp (Get-TvProp $Older.Metadata "LargeItems") $_) -and $null -eq (Get-TvProp (Get-TvProp $Newer.Metadata "LargeItems") $_) })
    $drifts = [System.Collections.Generic.List[object]]::new()
    $warnings = [System.Collections.Generic.List[string]]::new()
    $tasks = [System.Collections.Generic.List[object]]::new()
    foreach ($key in (Get-TvKeys $after)) {
        $folder = $key.Substring(0, $key.IndexOf("/"))
        if ($ordinary -cnotcontains $folder) { continue }
        $item = $after[$key]
        $previous = Get-TvProp $before $key
        if ($null -eq $previous) { $tasks.Add(@{ Change = "added"; Folder = $folder; Newer = $item }) }
        elseif (-not (Test-TvSameItem $previous $item)) { $tasks.Add(@{ Change = "modified"; Folder = $folder; Newer = $item; Older = $previous }) }
    }
    foreach ($key in (Get-TvKeys $before)) {
        $folder = $key.Substring(0, $key.IndexOf("/"))
        if ($ordinary -ccontains $folder -and $null -eq (Get-TvProp $after $key)) { $tasks.Add(@{ Change = "deleted"; Folder = $folder; Older = $before[$key] }) }
    }
    foreach ($task in $tasks) {
        $type = $byFolder[$task.Folder]
        $policyType = if ($script:LegacyLabels.ContainsKey($task.Folder)) { $script:LegacyLabels[$task.Folder] } elseif ($type) { [string]$type.Label.Substring(0, 1).ToUpperInvariant() + $type.Label.Substring(1) } else { "Unknown Policy" }
        $read = {
            param($backup, $record)
            $file = "$($task.Folder)/$(Get-TvProp $record 'file')"
            try { return , (& $ReadItem $backup.Name $file) }
            catch { $warnings.Add("$file ($($backup.Name)): $(Get-TvSafeError $_.Exception.Message)"); return $null }
        }
        $nameOf = {
            param($content, $record)
            foreach ($candidate in @((Get-TvProp $content "displayName"), (Get-TvProp $content "name"))) { if ($candidate -is [string] -and $candidate) { return $candidate } }
            $file = [string](Get-TvProp $record "file")
            if ($file) { $short = ([regex]'\.json').Replace($file, '', 1); if ($short) { return $short } }
            return "Unknown"
        }
        $entry = $null
        if ($task.Change -eq "added") {
            $content = & $read $Newer $task.Newer
            $name = & $nameOf $content $task.Newer
            $rows = if ($null -ne $content) { Get-TvDocumentedRows $content "added" } else { $null }
            $entry = [ordered]@{ changeType = "added"; type = $policyType; configName = $name; configId = [string](Get-TvProp $content "id"); severity = Get-TvChangeSeverity $policyType "added" $null; changes = $rows; fromBackup = $Older.Name }
            $restored = @((Get-TvProp $content "displayName"), (Get-TvProp $content "name")) | Where-Object { $_ -is [string] -and $_.StartsWith("[Restored]") }
            if (@($restored).Count) { $entry.likelyRestoredCopy = $true }
        } elseif ($task.Change -eq "deleted") {
            $content = & $read $Older $task.Older
            $name = & $nameOf $content $task.Older
            $rows = if ($null -ne $content) { Get-TvDocumentedRows $content "deleted" } else { $null }
            $entry = [ordered]@{ changeType = "deleted"; type = $policyType; configName = $name; configId = [string](Get-TvProp $content "id"); severity = Get-TvChangeSeverity $policyType "deleted" $null; changes = $rows; fromBackup = $Older.Name }
        } else {
            $newContent = & $read $Newer $task.Newer
            $oldContent = & $read $Older $task.Older
            if ($null -eq $newContent -or $null -eq $oldContent) { continue }
            # withoutUnreadAssignments: an older backup that could not read assignments compares without them.
            $unread = Get-TvMember $oldContent "assignments"
            if ($type -and $type.AssignmentsFormerlyExpanded -and $oldContent.Contains("assignments@odata.context") -and (Test-TvJsArray $unread) -and $unread.Count -eq 0) {
                $oldContent = Copy-TvDeep $oldContent; $newContent = Copy-TvDeep $newContent
                $oldContent.Remove("assignments"); if ($newContent -is [System.Collections.IDictionary]) { $newContent.Remove("assignments") }
            }
            $rows = Get-TvRedactedChangeRows $oldContent $newContent
            if ($rows.Count -eq 0) { continue }
            $name = & $nameOf $newContent $task.Older
            $entry = [ordered]@{ changeType = "modified"; type = $policyType; configName = $name; configId = [string](Get-TvProp $newContent "id"); severity = Get-TvChangeSeverity $policyType "modified" $rows; changes = $rows; fromBackup = $Older.Name }
            $previousName = @((Get-TvProp $oldContent "displayName"), (Get-TvProp $oldContent "name")) | Where-Object { $_ -is [string] -and $_ } | Select-Object -First 1
            $currentName = @((Get-TvProp $newContent "displayName"), (Get-TvProp $newContent "name")) | Where-Object { $_ -is [string] -and $_ } | Select-Object -First 1
            if ($previousName -and $previousName -cne $currentName) { $entry.previousName = $previousName }
        }
        $drifts.Add($entry)
    }
    return @{ Drifts = $drifts; Warnings = $warnings; UnknownTypes = $unknown; LegacyReadFailure = $beforeCoverage.LegacyReadFailure -or $afterCoverage.LegacyReadFailure }
}

# ---------------------------------------------------------------------------
# The report (mirror buildChangeReport and its text helpers in change-report.ts)
# ---------------------------------------------------------------------------

# publicAuditNote: an audit note fit to show and send. Reports are emailed outside the
# organization, so a raw Microsoft Graph error (URLs, tenant IDs, the request filter) is replaced
# by what it means. Plain sentences pass through. ECMAScript regex options keep \b, \d and \w ASCII.
# Every report this runbook makes is a cloud report (publicAuditNote with cloud set): it arrives by
# email, so a throttled read is named without advising to generate the report again.
function Get-TvPublicAuditNote {
    param([AllowNull()][object]$Note)
    if ($Note -isnot [string] -or -not $Note) { return $null }
    $js = [Text.RegularExpressions.RegexOptions]::ECMAScript
    $jsCase = $js -bor [Text.RegularExpressions.RegexOptions]::IgnoreCase
    $space = '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+'
    $text = ([regex]::Replace($Note, $space, " ")).Trim(" ")
    if (-not $text) { return $null }
    if ([regex]::IsMatch($text, '\b429\b|throttl', $jsCase)) { return $script:CloudThrottledNote }
    $payload = [regex]::IsMatch($text, '[{[]|Operation ID|"_version"|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b', $jsCase)
    $raw = $payload -or $text.Length -gt 280 -or [regex]::IsMatch($text, 'https?://', $js)
    if (-not $raw) { return $text }
    $status = [regex]::Match($text, '\breturned (\d{3})\b', $js)
    if ($payload) { if ($status.Success) { return "Microsoft Graph returned $($status.Groups[1].Value)." } else { return "The audit log could not be read." } }
    $cleaned = [regex]::Replace([regex]::Replace($text, 'https?://[^ ]+', "", $js), ' +', " ").Trim(" ")
    if ($cleaned.Length -gt 240) { return $cleaned.Substring(0, 237).TrimEnd(" ") + "..." }
    return $cleaned
}

$script:CloudThrottledNote = "Microsoft Graph throttled the Intune audit log request."

function Get-TvReportTime {
    param([Parameter(Mandatory)][string]$Iso)
    $parsed = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse($Iso, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$parsed)) { return $Iso }
    $utc = $parsed.UtcDateTime
    $months = @("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
    return "$($utc.Day) $($months[$utc.Month - 1]) $($utc.Year), $($utc.ToString('HH:mm', [Globalization.CultureInfo]::InvariantCulture)) UTC"
}

function Get-TvReportTitle {
    param([Parameter(Mandatory)][object]$Report)
    $from = (Get-TvReportTime $Report.from.timestamp) -creplace ', \d{2}:\d{2} UTC$', ''
    $to = (Get-TvReportTime $Report.to.timestamp) -creplace ', \d{2}:\d{2} UTC$', ''
    $range = if ($from -ceq $to) { $from } else { "$from to $to" }
    return "Changes in $($Report.tenantName), $range"
}

function Get-TvReadCoverageLines {
    param([Parameter(Mandatory)][object]$Report)
    if ($Report.comparison.legacyReadFailure) { "An older backup recorded a read failure without identifying the type. Some reported deletions may be policies that failed to read." }
    if ($Report.comparison.unknownTypes.Count) {
        $names = $Report.comparison.unknownTypes | ForEach-Object { $_ -creplace '([a-z0-9])([A-Z])', '$1 $2' -creplace '([A-Z])([A-Z][a-z])', '$1 $2' }
        "Types not compared: $($names -join ', ')."
    }
}

function Test-TvExportCoverage {
    param([Parameter(Mandatory)][object]$Report)
    return [bool]($Report.comparison.inventory.Count -or $Report.comparison.unknownTypes.Count -or $Report.comparison.legacyReadFailure)
}

function Get-TvSummaryLine {
    param([Parameter(Mandatory)][object]$Report, [switch]$Reason)
    $s = $Report.summary
    $total = $s.added + $s.modified + $s.deleted
    $notes = @()
    if (-not $Report.comparison) { $notes += "Comparison coverage was not recorded." }
    elseif ($Report.comparison.ordinary -ne "complete") { $notes += "The ordinary comparison was incomplete." }
    $notes += @(Get-TvReadCoverageLines $Report)
    foreach ($entry in @($Report.comparison.inventory | Where-Object { $_ })) {
        if ($entry.status -ne "complete") { $notes += "$($entry.folder): inventory comparison was not performed." }
    }
    $suffix = if ($notes.Count) { " " + ($notes -join " ") } else { "" }
    if ($total -eq 0) { if ($notes.Count) { return $notes -join " " }; return "No changes between the two backups." }
    $parts = @()
    if ($s.modified) { $parts += "$($s.modified) changed" }
    if ($s.added) { $parts += "$($s.added) added" }
    if ($s.deleted) { $parts += "$($s.deleted) deleted" }
    $text = $parts -join ", "
    if ($Report.audit.status -ne "included") {
        $why = if ($Reason) { Get-TvPublicAuditNote $Report.audit.note } else { $null }
        if ($why) { return "$text. Who made them is unknown. $why$suffix" }
        return "$text. Who made them is unknown: the audit log could not be read.$suffix"
    }
    return "$text; $($s.attributed) of $total with matching audit events.$suffix"
}

function Get-TvInventoryLines {
    param([Parameter(Mandatory)][object]$Report)
    if (-not $Report.comparison) { return ,@("Comparison coverage was not recorded.") }
    $lines = @(if (-not $Report.comparison.unknownTypes.Count -or $Report.comparison.ordinary -ne "complete") { "Ordinary comparison: $($Report.comparison.ordinary)." })
    $lines += @(Get-TvReadCoverageLines $Report)
    foreach ($entry in @($Report.comparison.inventory | Where-Object { $_ })) {
        $lines += "$($entry.folder) inventory: comparison was not performed; 0 added, 0 changed, 0 deleted, 0 unchanged (0 examined)."
    }
    return ,$lines
}

function Get-TvReportFileName {
    param([Parameter(Mandatory)][object]$Report)
    $slug = ($Report.tenantName.ToLowerInvariant() -creplace '[^a-z0-9]+', '-') -creplace '^-+|-+$', ''
    if ($slug.Length -gt 40) { $slug = $slug.Substring(0, 40) }
    $parts = @("change-report", $slug, $Report.to.timestamp.Substring(0, 10)) | Where-Object { $_ }
    return $parts -join "-"
}

$script:NoMatchingEvent = "No matching audit event in this window"
$script:NoMatchingEventPartial = "No matching audit event in the part of the audit log that could be read"
$script:ChangeLabels = @{ added = "Added"; modified = "Changed"; deleted = "Deleted" }
$script:ChangeOrder = @{ deleted = 0; modified = 1; added = 2 }
$script:SeverityOrder = @{ critical = 0; warning = 1; info = 2 }
$script:SkippedDocumented = '^(?:@odata\.type|displayName|name|settingCount|isAssigned|creationSource|supportsScopeTags|roleScopeTagIds(?:\[.*\])?)$'

function Get-TvActivity {
    param([Parameter(Mandatory)][object]$Event, [bool]$IncludeActors)
    $who = $null
    if ($IncludeActors) { $who = if ($Event.actorUpn) { $Event.actorUpn } elseif ($Event.actorAppName) { $Event.actorAppName } else { $null } }
    return [ordered]@{ at = $Event.at; change = $Event.changeType; who = $who; activity = $Event.activity; source = $Event.source }
}

function Compare-TvLocale {
    param([string]$A, [string]$B)
    return [string]::Compare($A, $B, [Globalization.CultureInfo]::InvariantCulture, [Globalization.CompareOptions]::None)
}

# buildChangeReport. $Audit is @{ Changes = mapped events with a source; Note = text or $null } or @{ Error = text }.
function New-TvChangeReport {
    param(
        [Parameter(Mandatory)][object]$Drift,
        [Parameter(Mandatory)][hashtable]$Audit,
        [Parameter(Mandatory)][hashtable]$Options
    )
    $hasAudit = $Audit.ContainsKey("Changes")
    # Events oldest first, ties in the order they were read, like the stable sort of the desktop.
    $events = @()
    if ($hasAudit) {
        $sorted = [System.Collections.Generic.List[object]]::new()
        $position = 0
        foreach ($event in @($Audit.Changes)) { if ($null -ne $event) { $sorted.Add([pscustomobject]@{ Event = $event; Index = $position++ }) } }
        $sorted.Sort([Comparison[object]] { param($a, $b) $c = [string]::CompareOrdinal([string]$a.Event.at, [string]$b.Event.at); if ($c) { $c } else { $a.Index - $b.Index } })
        $events = @($sorted | ForEach-Object { $_.Event })
    }
    $used = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $items = [System.Collections.Generic.List[object]]::new()
    $index = 0
    foreach ($entry in $Drift.drifts) {
        $ids = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        if ($entry.configId) { [void]$ids.Add($entry.configId.ToLowerInvariant()) }
        $names = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($name in @($entry.configName, $(if ($entry.Contains("previousName")) { $entry.previousName } else { $null }))) { if ($name) { [void]$names.Add(([string]$name).ToLowerInvariant()) } }
        $itemBaseline = if ($Drift.baselineByFolder) { Get-TvBackupTimestamp $entry.fromBackup } else { $null }
        $matching = @($events | Where-Object {
            if ($itemBaseline -and $_.at -le $itemBaseline) { return $false }
            # A name match only when the event names no ID at all, so two items sharing a name are not mixed up.
            $byId = [bool]$_.resourceId -and $ids.Contains(([string]$_.resourceId).ToLowerInvariant())
            $byName = -not $_.resourceId -and $null -ne $_.resourceName -and $names.Contains(([string]$_.resourceName).ToLowerInvariant())
            $byId -or $byName
        })
        foreach ($event in $matching) { [void]$used.Add($event.auditId) }
        $settings = [System.Collections.Generic.List[object]]::new()
        foreach ($row in @($entry.changes | Where-Object { $null -ne $_ })) {
            if ($entry.changeType -ne "modified" -and [string]$row.field -cmatch $script:SkippedDocumented) { continue }
            $label = Get-TvSettingLabel $row $Drift.settingNames
            $before = $null; $after = $null
            if ($Options.IncludeValues) {
                if ($entry.changeType -ne "added") { $before = Get-TvReportValue $row.field $row.oldValue $label.DefinitionId $Drift.settingNames $label.Property }
                if ($entry.changeType -ne "deleted") { $after = Get-TvReportValue $row.field $row.newValue $label.DefinitionId $Drift.settingNames $label.Property }
            }
            $settings.Add([ordered]@{ name = $label.Label; path = [string]$row.field; before = $before; after = $after })
        }
        $item = [ordered]@{ change = $entry.changeType; type = $entry.type; name = $entry.configName }
        if ($entry.Contains("previousName") -and $entry.previousName) { $item.previousName = $entry.previousName }
        $item.id = $entry.configId
        $item.severity = $entry.severity
        $item.settings = @($settings | Select-Object -First $script:MaxReportSettings)
        $item.moreSettings = [Math]::Max(0, $settings.Count - $script:MaxReportSettings)
        $item.activity = @($matching | ForEach-Object { Get-TvActivity $_ $Options.IncludeActors })
        if ($entry.changeType -ne "added") { $item.restoreFrom = $entry.fromBackup }
        if ($entry.Contains("likelyRestoredCopy") -and $entry.likelyRestoredCopy) { $item.likelyRestoredCopy = $true }
        $items.Add([pscustomobject]@{ Item = $item; Index = $index++ })
    }
    # Type and name compare locale aware, like localeCompare; the sort keeps the drift order for ties.
    $list = [System.Collections.Generic.List[object]]::new()
    foreach ($entry in $items) { $list.Add($entry) }
    $list.Sort([Comparison[object]] {
        param($a, $b)
        $c = $script:ChangeOrder[$a.Item.change] - $script:ChangeOrder[$b.Item.change]
        if ($c) { return $c }
        $c = $script:SeverityOrder[$a.Item.severity] - $script:SeverityOrder[$b.Item.severity]
        if ($c) { return $c }
        $c = Compare-TvLocale $a.Item.type $b.Item.type
        if ($c) { return $c }
        $c = Compare-TvLocale $a.Item.name $b.Item.name
        if ($c) { return $c }
        return $a.Index - $b.Index
    })
    $reportItems = @($list | ForEach-Object { $_.Item })
    $other = @($events | Where-Object { -not $used.Contains($_.auditId) } | ForEach-Object {
        $activity = Get-TvActivity $_ $Options.IncludeActors
        $activity.target = if ($null -ne $_.resourceName) { $_.resourceName } elseif ($null -ne $_.resourceType) { $_.resourceType } else { $_.category }
        $activity
    })
    $report = [ordered]@{
        schemaVersion = 1
        tenantId = $Options.TenantId.ToLowerInvariant()
        tenantName = $Options.TenantName
        generatedAt = $Options.GeneratedAt
        trigger = if ($Options.Trigger -eq "manual") { "manual" } else { "scheduled" }
        cloud = $true
        from = $Drift.baseline
        to = $Drift.comparison
        summary = [ordered]@{
            added = @($reportItems | Where-Object { $_.change -eq "added" }).Count
            modified = @($reportItems | Where-Object { $_.change -eq "modified" }).Count
            deleted = @($reportItems | Where-Object { $_.change -eq "deleted" }).Count
            critical = @($reportItems | Where-Object { $_.severity -eq "critical" }).Count
            attributed = @($reportItems | Where-Object { @($_.activity).Count -gt 0 }).Count
        }
        comparison = [ordered]@{
            ordinary = if (@($Drift.warnings).Count) { "incomplete" } else { "complete" }
            inventory = @($Drift.largeFolders | Where-Object { $_ } | ForEach-Object { [ordered]@{ folder = $_; status = "not-performed"; added = 0; modified = 0; deleted = 0; unchanged = 0; examined = 0 } })
        }
        items = $reportItems
        otherActivity = @($other | Select-Object -Last $script:MaxOtherActivity)
        moreActivity = [Math]::Max(0, $other.Count - $script:MaxOtherActivity)
        audit = [ordered]@{
            status = if ($hasAudit) { "included" } else { "unavailable" }
            note = Get-TvPublicAuditNote $(if ($hasAudit) { $Audit.Note } else { $Audit.Error })
            actors = [bool]$Options.IncludeActors
        }
        values = [bool]$Options.IncludeValues
        warnings = @($Drift.warnings | Select-Object -First 50)
    }
    if ($hasAudit -and $Audit.Incomplete) { $report.audit.incomplete = $true }
    if ($Drift.baselineByFolder) { $report.comparison.baselineByFolder = $Drift.baselineByFolder }
    if ($BackupProfile) { $report.profile = $BackupProfile }
    if ($Drift.unknownTypes.Count) { $report.comparison.unknownTypes = @($Drift.unknownTypes) }
    if ($Drift.legacyReadFailure) { $report.comparison.legacyReadFailure = $true }
    return $report
}

function Get-TvActivityLine {
    param([Parameter(Mandatory)][object]$Event)
    $verb = $Event.change.Substring(0, 1).ToUpperInvariant() + $Event.change.Substring(1)
    $who = if ($Event.who) { " by $($Event.who)" } else { "" }
    return "$verb$who, $(Get-TvReportTime $Event.at) ($($Event.source): $($Event.activity))"
}

# ---------------------------------------------------------------------------
# Markdown (mirror changeReportMarkdown)
# ---------------------------------------------------------------------------

function Get-TvMarkdownText {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    $text = (Get-TvRedactedText $Value) -creplace '\r?\n', ' '
    return [regex]::Replace($text, '[\\`*_{}\[\]()#+!|<>~]', { param($m) "\" + $m.Value })
}

function ConvertTo-TvReportMarkdown {
    param([Parameter(Mandatory)][object]$Report)
    $lines = [System.Collections.Generic.List[string]]::new()
    $md = { param($v) Get-TvMarkdownText $v }
    $lines.Add("# $(& $md (Get-TvReportTitle $Report))"); $lines.Add("")
    $lines.Add("- Tenant: $(& $md $Report.tenantName) ($($Report.tenantId))")
    if ($Report.profile) { $lines.Add("- Backup profile: $(& $md $Report.profile)") }
    $lines.Add("- From backup: $($Report.from.id) ($(Get-TvReportTime $Report.from.timestamp))")
    $lines.Add("- To backup: $($Report.to.id) ($(Get-TvReportTime $Report.to.timestamp))")
    $lines.Add("- Generated: $(Get-TvReportTime $Report.generatedAt)$(if ($Report.trigger -eq 'scheduled') { ' after a scheduled backup' })")
    $lines.Add("- Summary: $(& $md (Get-TvSummaryLine $Report))")
    $auditNote = Get-TvPublicAuditNote $Report.audit.note
    if ($auditNote) { $lines.Add("- Audit log: $(& $md $auditNote)") }
    if (-not $Report.values) { $lines.Add("- Setting values are left out of this report.") }
    $lines.Add("")
    if (@($Report.comparison.baselineByFolder.Values | Sort-Object -Unique).Count -gt 1) {
        $lines.Add("## Baselines by category"); $lines.Add("")
        foreach ($folder in $Report.comparison.baselineByFolder.Keys) {
            $lines.Add("- $(& $md $folder) from backup $($Report.comparison.baselineByFolder[$folder])")
        }
        $lines.Add("")
    }
    if (Test-TvExportCoverage $Report) {
        $lines.Add("## Comparison coverage"); $lines.Add(""); foreach ($line in (Get-TvInventoryLines $Report)) { $lines.Add("- $(Get-TvMarkdownText $line)") }; $lines.Add("")
    } elseif (-not @($Report.items).Count) { $lines.Add("No items were added, changed or deleted between the two backups."); $lines.Add("") }
    foreach ($change in @("deleted", "modified", "added")) {
        $items = @($Report.items | Where-Object { $_.change -eq $change })
        if (-not $items.Count) { continue }
        $lines.Add("## $($script:ChangeLabels[$change]) ($($items.Count))"); $lines.Add("")
        foreach ($item in $items) {
            $lines.Add("### $(& $md $item.name)"); $lines.Add("")
            $lines.Add("- Type: $(& $md $item.type)")
            if ($item.Contains("previousName")) { $lines.Add("- Previously named: $(& $md $item.previousName)") }
            $lines.Add("- Severity: $($item.severity)")
            if ($item.id) { $lines.Add("- ID: $(& $md $item.id)") }
            if ($item.Contains("restoreFrom")) { $lines.Add("- Previous version in backup: $($item.restoreFrom)") }
            if ($item.Contains("likelyRestoredCopy")) { $lines.Add("- Likely a copy made by a restore") }
            foreach ($event in @($item.activity)) { $lines.Add("- $(& $md (Get-TvActivityLine $event))") }
            if (-not @($item.activity).Count -and $Report.audit.status -eq "included") { $lines.Add("- $(if ($Report.audit.incomplete) { $script:NoMatchingEventPartial } else { $script:NoMatchingEvent })") }
            $lines.Add("")
            if (@($item.settings).Count) {
                if (-not $Report.values) {
                    $lines.Add("| Setting |"); $lines.Add("| --- |")
                    foreach ($setting in $item.settings) { $lines.Add("| $(& $md $setting.name) |") }
                } elseif ($change -eq "modified") {
                    $lines.Add("| Setting | Before | After |"); $lines.Add("| --- | --- | --- |")
                    foreach ($setting in $item.settings) { $lines.Add("| $(& $md $setting.name) | $(& $md $(if ($null -ne $setting.before) { $setting.before } else { '' })) | $(& $md $(if ($null -ne $setting.after) { $setting.after } else { '' })) |") }
                } else {
                    $lines.Add("| Setting | Value |"); $lines.Add("| --- | --- |")
                    foreach ($setting in $item.settings) {
                        $value = if ($change -eq "added") { $setting.after } else { $setting.before }
                        $lines.Add("| $(& $md $setting.name) | $(& $md $(if ($null -ne $value) { $value } else { '' })) |")
                    }
                }
                if ($item.moreSettings) { $lines.Add(""); $lines.Add("$($item.moreSettings) more settings are not listed.") }
                $lines.Add("")
            }
        }
    }
    if (@($Report.otherActivity).Count) {
        $lines.Add("## Other activity ($(@($Report.otherActivity).Count + $Report.moreActivity))"); $lines.Add("")
        $lines.Add("Audit events in this window that match no item in the report, for example a change that was undone before the second backup."); $lines.Add("")
        $lines.Add("| When | What | Object | Who |"); $lines.Add("| --- | --- | --- | --- |")
        foreach ($event in $Report.otherActivity) { $lines.Add("| $(Get-TvReportTime $event.at) | $(& $md "$($event.source): $($event.activity)") | $(& $md $(if ($null -ne $event.target) { $event.target } else { '' })) | $(& $md $(if ($null -ne $event.who) { $event.who } else { '' })) |") }
        if ($Report.moreActivity) { $lines.Add(""); $lines.Add("$($Report.moreActivity) older events are not listed.") }
        $lines.Add("")
    }
    if (@($Report.warnings).Count) {
        $lines.Add("## Not compared"); $lines.Add("")
        foreach ($warning in $Report.warnings) { $lines.Add("- $(& $md $warning)") }
        $lines.Add("")
    }
    return ($lines -join "`n").TrimEnd() + "`n"
}

# ---------------------------------------------------------------------------
# HTML (mirror buildChangeReportDocument in change-report-html.ts, TenuVault design)
# ---------------------------------------------------------------------------

$script:ReportFontStack = '"Segoe UI Variable", "Segoe UI", -apple-system, "Helvetica Neue", Arial, "Noto Sans", "Noto Sans CJK JP", "Hiragino Sans", "Microsoft YaHei", sans-serif'
# The resolved TenuVault theme as CSS variables (themeCssVariables(TENUVAULT_THEME)).
$script:ReportRootVariables = @'
:root { --primary: rgb(22 21 20); --strong: rgb(22 21 20); --primary-tint: rgb(238 236 233); --accent: rgb(228 103 75); --accent-text: rgb(201 75 48); --accent-wash: rgb(253 244 241); --accent-border: rgb(247 203 190); --on-band: rgb(255 255 255); --band-muted: rgb(210 206 201); --band-accent: rgb(241 167 146); --band-rule: rgb(62 61 60); --ring-soft: rgb(51 32 28); --ring-strong: rgb(109 55 43); --door: rgb(244 243 241); --ink: rgb(43 41 39); --body: rgb(69 66 62); --muted: rgb(118 113 107); --faint: rgb(163 158 152); --rule: rgb(228 225 221); --border: rgb(218 214 209); --panel: rgb(244 243 241); --zebra: rgb(249 248 247); --tint: rgb(238 236 233); --track: rgb(228 225 221); --dashed: rgb(210 206 201); --white: rgb(255 255 255); --good-text: rgb(24 104 64); --good-fill: rgb(231 242 236); --warn-text: rgb(143 79 16); --warn-fill: rgb(250 239 227); --bad-text: rgb(173 62 38); --bad-fill: rgb(252 236 231); --neutral-text: rgb(71 85 105); --neutral-fill: rgb(238 240 243); --info-text: rgb(22 21 20); --info-fill: rgb(238 236 233); --conflict-text: rgb(185 28 28); --conflict-fill: rgb(251 233 233); }
'@.Trim()
$script:ReportStyle = ("`n" + @'
@page { size: A4; margin: 21mm 15mm 21mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; padding: 0; }
body { font-family: __FONT_STACK__; color: var(--ink); font-size: 7.6pt; line-height: 1.4; }
h1, h2, h3, p { margin: 0; }
.band { padding: 7mm 7mm 6mm; border-radius: 2.5mm; background: var(--primary); color: var(--on-band); margin-bottom: 6mm; }
.brand { display: flex; align-items: center; gap: 2.4mm; height: 7mm; }
.brand-name { font-size: 10pt; font-weight: 700; }
.logo { display: block; max-width: 40mm; max-height: 10mm; }
.logo.plate { background: var(--white); border-radius: 1.5mm; padding: 1.5mm 2mm; }
.eyebrow { margin-top: 6mm; font-size: 7pt; font-weight: 700; letter-spacing: 0.25mm; text-transform: uppercase; color: var(--band-accent); }
h1 { margin-top: 1.4mm; font-size: 19pt; line-height: 1.15; overflow-wrap: anywhere; }
.period { margin-top: 2mm; font-size: 9pt; color: var(--band-muted); }
.facts { display: flex; flex-wrap: wrap; gap: 1.2mm 8mm; margin-top: 4mm; padding-top: 3mm; border-top: 0.25mm solid var(--band-rule); font-size: 7.6pt; }
.facts span { color: var(--band-muted); margin-right: 1.4mm; }
.tiles { display: flex; gap: 3mm; margin-bottom: 4mm; }
.tile { flex: 1 1 0; min-width: 0; padding: 3.4mm 3.6mm; border: 0.25mm solid var(--border); border-radius: 2mm; }
.tile .key { font-size: 5.8pt; font-weight: 700; letter-spacing: 0.1mm; text-transform: uppercase; color: var(--muted); }
.tile .value { margin-top: 1.2mm; font-size: 18pt; font-weight: 700; line-height: 1; color: var(--strong); }
.lead { margin-bottom: 5mm; font-size: 8.8pt; color: var(--body); }
.callout { padding: 3.4mm 4.4mm; margin-bottom: 5mm; border: 0.25mm solid var(--accent-border); border-radius: 2mm; background: var(--accent-wash); font-size: 8pt; }
.callout b { color: var(--accent-text); }
h2 { margin: 7mm 0 3mm; padding-bottom: 1.4mm; border-bottom: 0.4mm solid var(--strong); font-size: 12pt; color: var(--strong); break-after: avoid; }
.item { margin-bottom: 5mm; break-inside: auto; }
.keep { break-inside: avoid; break-after: avoid; }
.item-head { break-inside: avoid; break-after: avoid; }
h3 { font-size: 10pt; color: var(--strong); overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: 1.2mm; margin: 1.2mm 0 1.6mm; }
.pill { display: inline-block; padding: 0.5mm 2.2mm; border-radius: 2mm; font-size: 6.4pt; font-weight: 700; }
.tone-good { color: var(--good-text); background: var(--good-fill); }
.tone-warn { color: var(--warn-text); background: var(--warn-fill); }
.tone-bad { color: var(--bad-text); background: var(--bad-fill); }
.tone-neutral { color: var(--neutral-text); background: var(--neutral-fill); }
.meta { font-size: 7.2pt; color: var(--muted); overflow-wrap: anywhere; }
.activity { margin: 1mm 0 2mm; padding: 0; list-style: none; font-size: 7.4pt; color: var(--body); }
.activity li { padding: 0.4mm 0; overflow-wrap: anywhere; }
.activity li::before { content: ""; display: inline-block; width: 1.4mm; height: 1.4mm; margin-right: 1.6mm; border-radius: 50%; background: var(--accent); vertical-align: 0.2mm; }
.unknown { font-style: italic; color: var(--muted); }
table { width: 100%; border-collapse: collapse; table-layout: fixed; margin-top: 1mm; }
thead { display: table-header-group; }
th { padding: 0 1.5mm 1.2mm; text-align: left; font-size: 5.8pt; font-weight: 700; letter-spacing: 0.2mm; text-transform: uppercase; color: var(--muted); border-bottom: 0.3mm solid var(--strong); }
td { padding: 1.6mm 1.5mm; vertical-align: top; border-bottom: 0.2mm solid var(--rule); overflow-wrap: anywhere; font-size: 7.3pt; }
tbody tr:nth-child(even) td { background: var(--zebra); }
tr { break-inside: avoid; }
td.before { color: var(--bad-text); }
td.after { color: var(--good-text); }
td.empty { color: var(--faint); font-style: italic; }
.more { margin-top: 1.2mm; font-size: 7pt; color: var(--muted); }
.none { font-size: 8pt; font-style: italic; color: var(--muted); }
.provenance { margin-top: 8mm; padding-top: 3mm; border-top: 0.2mm solid var(--rule); font-size: 7pt; color: var(--muted); break-inside: avoid; }
@media screen { body { max-width: 210mm; margin: 0 auto; padding: 10mm 12mm; background: var(--white); } }
'@ + "`n").Replace("__FONT_STACK__", $script:ReportFontStack)

function Get-TvHtmlText {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    $text = Get-TvRedactedText $Value
    return $text.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;").Replace("'", "&#39;")
}

function Get-TvCssString {
    param([AllowEmptyString()][string]$Value, [int]$Max)
    $line = ((Get-TvRedactedText $Value) -replace '[\x00-\x1F\x7F]+', ' ').Trim()
    if ($line.Length -gt $Max) { $line = $line.Substring(0, $Max - 3).TrimEnd() + "..." }
    $sb = [Text.StringBuilder]::new()
    foreach ($rune in $line.EnumerateRunes()) {
        $char = $rune.ToString()
        if ($char -cmatch '^[A-Za-z0-9 .,:;|()_-]$') { [void]$sb.Append($char) } else { [void]$sb.Append("\" + $rune.Value.ToString("x") + " ") }
    }
    return '"' + $sb.ToString() + '"'
}

function Get-TvPlural {
    param([int]$Count, [string]$One, [string]$Many)
    if ($Count -eq 1) { return "$Count $One" }
    return "$Count $Many"
}

function ConvertTo-TvReportItemHtml {
    param([Parameter(Mandatory)][object]$Item, [Parameter(Mandatory)][object]$Report)
    $tones = @{ added = "good"; modified = "warn"; deleted = "bad" }
    $chips = "<span class=`"pill tone-$($tones[$Item.change])`">$(Get-TvHtmlText $script:ChangeLabels[$Item.change])</span>"
    $chips += "<span class=`"pill tone-neutral`">$(Get-TvHtmlText $Item.type)</span>"
    if ($Item.severity -ne "info") {
        $tone = if ($Item.severity -eq "critical") { "bad" } else { "warn" }
        $label = if ($Item.severity -eq "critical") { "Critical" } else { "Warning" }
        $chips += "<span class=`"pill tone-$tone`">$(Get-TvHtmlText $label)</span>"
    }
    if ($Item.Contains("likelyRestoredCopy") -and $Item.likelyRestoredCopy) { $chips += '<span class="pill tone-neutral">Likely a restored copy</span>' }
    $meta = @()
    if ($Item.Contains("previousName") -and $Item.previousName) { $meta += "Previously named $($Item.previousName)" }
    if ($Item.id) { $meta += "ID $($Item.id)" }
    if ($Item.Contains("restoreFrom") -and $Item.restoreFrom) { $meta += "Previous version in backup $($Item.restoreFrom)" }
    $metaText = $meta -join " $([char]0x00B7) "
    $activity = ""
    if (@($Item.activity).Count) {
        $activity = '<ul class="activity">' + ((@($Item.activity) | ForEach-Object { "<li>$(Get-TvHtmlText (Get-TvActivityLine $_))</li>" }) -join "") + '</ul>'
    } elseif ($Report.audit.status -eq "included") { $activity = "<p class=`"activity unknown`">$(if ($Report.audit.incomplete) { $script:NoMatchingEventPartial } else { $script:NoMatchingEvent }).</p>" }
    $cell = {
        param($value, $kind)
        if ($null -eq $value -or $value -ceq "Not set") { return '<td class="empty">Not set</td>' }
        return "<td class=`"$kind`">$(Get-TvHtmlText $value)</td>"
    }
    $table = ""
    if (@($Item.settings).Count) {
        if (-not $Report.values) {
            $table = '<table><thead><tr><th>Setting</th></tr></thead><tbody>' + ((@($Item.settings) | ForEach-Object { "<tr><td>$(Get-TvHtmlText $_.name)</td></tr>" }) -join "") + '</tbody></table>'
        } elseif ($Item.change -eq "modified") {
            $table = '<table><colgroup><col style="width:36%"><col style="width:32%"><col style="width:32%"></colgroup><thead><tr><th>Setting</th><th>Before</th><th>After</th></tr></thead><tbody>' + ((@($Item.settings) | ForEach-Object { "<tr><td>$(Get-TvHtmlText $_.name)</td>$(& $cell $_.before 'before')$(& $cell $_.after 'after')</tr>" }) -join "") + '</tbody></table>'
        } else {
            $added = $Item.change -eq "added"
            $table = '<table><colgroup><col style="width:40%"><col style="width:60%"></colgroup><thead><tr><th>Setting</th><th>Value</th></tr></thead><tbody>' + ((@($Item.settings) | ForEach-Object { "<tr><td>$(Get-TvHtmlText $_.name)</td>$(& $cell $(if ($added) { $_.after } else { $_.before }) '')</tr>" }) -join "") + '</tbody></table>'
        }
    }
    $more = if ($Item.moreSettings) { "<p class=`"more`">$(Get-TvPlural $Item.moreSettings 'more setting is' 'more settings are') not listed.</p>" } else { "" }
    $metaHtml = if ($metaText) { "<p class=`"meta`">$(Get-TvHtmlText $metaText)</p>" } else { "" }
    return "<div class=`"item`"><div class=`"item-head`"><h3>$(Get-TvHtmlText $Item.name)</h3><div class=`"chips`">$chips</div>$metaHtml$activity</div>$table$more</div>"
}

function ConvertTo-TvReportHtml {
    param([Parameter(Mandatory)][object]$Report)
    $title = Get-TvReportTitle $Report
    $footer = "TenuVault | Change report"
    $facts = @(@("Tenant", $Report.tenantName), @("Tenant ID", $Report.tenantId), @("Generated", (Get-TvReportTime $Report.generatedAt)))
    if ($Report.profile) { $facts += ,@("Backup profile", $Report.profile) }
    $factsHtml = ($facts | ForEach-Object { "<div><span>$(Get-TvHtmlText $_[0])</span><b>$(Get-TvHtmlText $_[1])</b></div>" }) -join ""
    $header = "<header class=`"band`"><div class=`"brand`"><span class=`"brand-name`">TenuVault</span></div>`n<p class=`"eyebrow`">Change report</p><h1>$(Get-TvHtmlText $title)</h1>`n<p class=`"period`">From backup $(Get-TvHtmlText $Report.from.id) ($(Get-TvHtmlText (Get-TvReportTime $Report.from.timestamp))) to $(Get-TvHtmlText $Report.to.id) ($(Get-TvHtmlText (Get-TvReportTime $Report.to.timestamp)))</p>`n<div class=`"facts`">$factsHtml</div></header>"
    $s = $Report.summary
    $tile = { param($label, $value) "<div class=`"tile`"><div class=`"key`">$(Get-TvHtmlText $label)</div><div class=`"value`">$(Get-TvHtmlText ([string]$value))</div></div>" }
    $attributed = if ($Report.audit.status -eq "included") { $s.attributed } else { "Unknown" }
    $tiles = "<div class=`"tiles`">$(& $tile 'Changed' $s.modified)$(& $tile 'Added' $s.added)$(& $tile 'Deleted' $s.deleted)$(& $tile 'Critical' $s.critical)$(& $tile 'With audit events' $attributed)</div>"
    $callouts = ""
    $auditNote = Get-TvPublicAuditNote $Report.audit.note
    if ($Report.audit.status -ne "included") {
        $note = if ($null -ne $auditNote) { $auditNote } else { "The audit log could not be read." }
        $callouts += "<div class=`"callout`"><b>Who made the changes is unknown.</b> $(Get-TvHtmlText $note)</div>"
    } elseif ($auditNote) { $callouts += "<div class=`"callout`"><b>Part of the audit log was not read.</b> $(Get-TvHtmlText $auditNote)</div>" }
    if (-not $Report.values) { $callouts += '<div class="callout"><b>Setting values are left out.</b> This report lists which settings changed, not their values.</div>' }
    $sections = ""
    foreach ($change in @("deleted", "modified", "added")) {
        $items = @($Report.items | Where-Object { $_.change -eq $change })
        if (-not $items.Count) { continue }
        $sections += "<section><h2>$(Get-TvHtmlText $script:ChangeLabels[$change]) ($($items.Count))</h2>" + (($items | ForEach-Object { ConvertTo-TvReportItemHtml $_ $Report }) -join "") + "</section>"
    }
    $empty = if (Test-TvExportCoverage $Report) { '<section><h2>Comparison coverage</h2><ul class="activity">' + (((Get-TvInventoryLines $Report) | ForEach-Object { "<li>$(Get-TvHtmlText $_)</li>" }) -join "") + '</ul></section>' } elseif (@($Report.items).Count) { "" } else { '<p class="none">No items were added, changed or deleted between the two backups.</p>' }
    if (@($Report.comparison.baselineByFolder.Values | Sort-Object -Unique).Count -gt 1) {
        $baselines = foreach ($folder in $Report.comparison.baselineByFolder.Keys) {
            "<li>$(Get-TvHtmlText $folder) from backup $(Get-TvHtmlText $Report.comparison.baselineByFolder[$folder])</li>"
        }
        $empty += "<section><h2>Baselines by category</h2><ul class=`"activity`">$($baselines -join '')</ul></section>"
    }
    $other = ""
    if (@($Report.otherActivity).Count) {
        $rows = (@($Report.otherActivity) | ForEach-Object {
            $target = if ($null -ne $_.target) { $_.target } else { "" }
            $who = if ($null -ne $_.who) { $_.who } else { "" }
            "<tr><td>$(Get-TvHtmlText (Get-TvReportTime $_.at))</td><td>$(Get-TvHtmlText "$($_.source): $($_.activity)")</td><td>$(Get-TvHtmlText $target)</td><td>$(Get-TvHtmlText $who)</td></tr>"
        }) -join ""
        $moreHtml = if ($Report.moreActivity) { "<p class=`"more`">$(Get-TvPlural $Report.moreActivity 'older event is' 'older events are') not listed.</p>" } else { "" }
        $other = "<section><div class=`"keep`"><h2>Other activity ($(@($Report.otherActivity).Count + $Report.moreActivity))</h2><p class=`"lead`">Audit events in this window that match no item above, for example a change that was undone before the second backup, or an object TenuVault does not back up.</p></div>`n<table><colgroup><col style=`"width:20%`"><col style=`"width:34%`"><col style=`"width:26%`"><col style=`"width:20%`"></colgroup><thead><tr><th>When</th><th>What</th><th>Object</th><th>Who</th></tr></thead><tbody>$rows</tbody></table>$moreHtml</section>"
    }
    $warnings = if (@($Report.warnings).Count) { '<section><h2>Not compared</h2><ul class="activity">' + ((@($Report.warnings) | ForEach-Object { "<li>$(Get-TvHtmlText $_)</li>" }) -join "") + '</ul></section>' } else { "" }
    $provenance = "<p class=`"provenance`">$(Get-TvHtmlText "Generated by TenuVault from the backups $($Report.from.id) and $($Report.to.id) of tenant $($Report.tenantId). Values are shown as the backups recorded them; secret values are never shown. Who made a change comes from the Intune and Entra audit logs and is shown only when an audit event names the item.")</p>"
    $margin = { param($box, $content, $extra) "@$box { content: $content; font-family: $($script:ReportFontStack); font-size: 6.5pt; color: var(--muted); $extra }" }
    $pageBoxes = "@page {`n  $(& $margin 'top-left' (Get-TvCssString $title 90) 'vertical-align: bottom; padding-bottom: 1.6mm; border-bottom: 0.2mm solid var(--rule); width: 130mm; font-weight: 700; color: var(--strong);')`n  $(& $margin 'top-right' (Get-TvCssString $Report.tenantName 40) 'vertical-align: bottom; padding-bottom: 1.6mm; border-bottom: 0.2mm solid var(--rule); width: 50mm; text-align: right;')`n  $(& $margin 'bottom-left' (Get-TvCssString $footer 76) 'vertical-align: top; padding-top: 2.4mm; border-top: 0.2mm solid var(--rule); width: 130mm;')`n  $(& $margin 'bottom-right' '"Page " counter(page) " of " counter(pages)' 'vertical-align: top; padding-top: 2.4mm; border-top: 0.2mm solid var(--rule); width: 50mm; text-align: right;')`n}"
    $head = "<!doctype html><html lang=`"en`"><head><meta charset=`"utf-8`"><meta http-equiv=`"Content-Security-Policy`" content=`"default-src 'none'; style-src 'unsafe-inline'; img-src data:`"><title>$(Get-TvHtmlText $title)</title><style>$($script:ReportRootVariables)$($script:ReportStyle)$pageBoxes</style></head><body>"
    return "$head`n$header`n$tiles`n<p class=`"lead`">$(Get-TvHtmlText (Get-TvSummaryLine $Report))</p>`n$callouts$empty$sections$other$warnings$provenance`n</body></html>"
}

# The email summary the watcher sends (mirror reportEmail in src/main/features/reports): the
# watcher builds the notification envelope and its HTML from these fields.
# An email field clipped to the length the watcher accepts, so a long policy or tenant name
# shortens one line of the email instead of getting the whole report refused.
function Get-TvEmailText {
    param([AllowNull()][object]$Text, [Parameter(Mandatory)][int]$Max)
    if ($null -eq $Text) { return $null }
    $value = [string]$Text
    if ($value.Length -le $Max) { return $value }
    # Never cut between the two halves of a surrogate pair, which UTF-8 would turn into a
    # replacement character in the email.
    $cut = $Max - 3
    if ([char]::IsHighSurrogate($value[$cut - 1])) { $cut-- }
    return $value.Substring(0, $cut) + "..."
}

# The email fields of a report, within the limits ConvertFrom-TenuVaultChangeReport in the watcher
# checks: title 400, summary 1000, natural key 300, detail values 500, item fields 600.
function Get-TvReportEmail {
    param([Parameter(Mandatory)][object]$Report)
    $s = $Report.summary
    $verbs = @{ added = "Created"; modified = "Changed"; deleted = "Deleted" }
    $items = @(@($Report.items) | Select-Object -First 20 | ForEach-Object {
        $count = @($_.settings).Count + $_.moreSettings
        $detail = $_.type
        if (@($_.settings).Count) { $detail += ", $count $(if ($_.change -eq 'modified') { 'changed ' })$(if ($count -eq 1) { 'setting' } else { 'settings' })" }
        $entry = [ordered]@{ title = Get-TvEmailText "$($verbs[$_.change]): $($_.name)" 600; detail = Get-TvEmailText $detail 600 }
        $latest = @($_.activity) | Select-Object -Last 1
        if ($latest -and $latest.who) { $entry.actor = Get-TvEmailText $latest.who 600 }
        if ($latest) { $entry.at = $latest.at }
        $entry
    })
    # The summary is capped by the watcher. Keep coverage in bounded facts as well.
    $coverage = @(
        if ($Report.comparison.legacyReadFailure) {
            [ordered]@{ label = "Comparison coverage"; value = @(Get-TvReadCoverageLines $Report)[0] }
        }
        $folders = @($Report.comparison.unknownTypes) + @($Report.comparison.inventory | Where-Object { $_.status -ne "complete" } | ForEach-Object { $_.folder })
        $line = ""
        foreach ($folder in @($folders | Where-Object { $_ } | Select-Object -Unique)) {
            $name = $folder -creplace '([a-z0-9])([A-Z])', '$1 $2' -creplace '([A-Z])([A-Z][a-z])', '$1 $2'
            if ($line -and ($line.Length + $name.Length + 2) -gt 500) {
                [ordered]@{ label = "Types not compared"; value = $line }
                $line = ""
            }
            $line = if ($line) { "$line, $name" } else { $name }
        }
        if ($line) { [ordered]@{ label = "Types not compared"; value = $line } }
    )
    return [ordered]@{
        severity = if ($s.deleted -gt 0 -or $s.critical -gt 0) { "warning" } else { "info" }
        title = Get-TvEmailText (Get-TvReportTitle $Report) 400
        # The email says why no one is named: its reader cannot open the report in the app.
        summary = Get-TvEmailText (Get-TvSummaryLine $Report -Reason) 1000
        naturalKey = Get-TvEmailText "report:$($Report.from.id):$($Report.to.id):$($Report.generatedAt)" 300
        occurredAt = $Report.generatedAt
        details = @(
            [ordered]@{ label = "From backup"; value = $Report.from.id }
            [ordered]@{ label = "To backup"; value = $Report.to.id }
            if ($Report.profile) { [ordered]@{ label = "Backup profile"; value = $Report.profile } }
            [ordered]@{ label = "Changed"; value = [string]$s.modified }
            [ordered]@{ label = "Added"; value = [string]$s.added }
            [ordered]@{ label = "Deleted"; value = [string]$s.deleted }
        ) + $coverage
        items = $items
        moreCount = [Math]::Max(0, @($Report.items).Count - 20)
    }
}

# ---------------------------------------------------------------------------
# Audit events (mirror mapAuditEvent in src/shared/notifications/audit.ts, as the watcher does;
# a change report matches items by resourceId, the object the event names)
# ---------------------------------------------------------------------------

function Get-TvAuditText {
    param([AllowNull()][object]$Value)
    if ($Value -is [string] -and $Value.Trim()) {
        $trimmed = $Value.Trim()
        if ($trimmed.ToLowerInvariant() -eq "<null>") { return $null }
        return $trimmed
    }
    return $null
}

function ConvertFrom-TvAuditEvent {
    param([AllowNull()][object]$Raw)
    if ($null -eq $Raw) { return $null }
    $id = Get-TvAuditText (Get-TvProp $Raw "id")
    $atText = Get-TvAuditText (Get-TvProp $Raw "activityDateTime")
    $parsed = [DateTimeOffset]::MinValue
    if (-not $id -or -not $atText -or -not [DateTimeOffset]::TryParse($atText, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$parsed)) { return $null }
    $at = $parsed.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
    $operationText = Get-TvAuditText (Get-TvProp $Raw "activityOperationType")
    $operationLower = if ($operationText) { $operationText.ToLowerInvariant() } else { "" }
    if ($operationLower -eq "get" -or $operationLower -eq "search") { return $null }
    $resultText = Get-TvAuditText (Get-TvProp $Raw "activityResult")
    $resultLower = if ($resultText) { $resultText.ToLowerInvariant() } else { "" }
    if ($resultLower.Contains("fail") -or $resultLower.Contains("error")) { return $null }
    # Live events carry the operation in activityType with activity null, like mapAuditEvent.
    $activity = Get-TvAuditText (Get-TvProp $Raw "activity")
    if (-not $activity) { $activity = Get-TvAuditText (Get-TvProp $Raw "activityType") }
    if (-not $activity) { $activity = Get-TvAuditText (Get-TvProp $Raw "displayName") }
    $activityLower = (@((Get-TvAuditText (Get-TvProp $Raw "activityType")), (Get-TvAuditText (Get-TvProp $Raw "activity")), (Get-TvAuditText (Get-TvProp $Raw "displayName"))) -join " ").ToLowerInvariant()
    $resources = @(@(Get-TvProp $Raw "resources") | Where-Object { $_ -is [System.Collections.IDictionary] })
    $isAssignment = $activityLower.Contains("assignment")
    if (-not $isAssignment) {
        foreach ($entry in $resources) {
            $entryType = (@((Get-TvAuditText (Get-TvProp $entry "type")), (Get-TvAuditText (Get-TvProp $entry "auditResourceType"))) -join " ").ToLowerInvariant()
            if ($entryType.Contains("assignment")) { $isAssignment = $true; break }
        }
    }
    $changeType = "changed"
    if ($isAssignment) {
        if ($operationLower.Contains("delet") -or $operationLower.Contains("remov") -or $activityLower -match "(^|\s)(delete|remove|unassign)") { $changeType = "unassigned" } else { $changeType = "assigned" }
    } else {
        foreach ($source in @($operationLower, $activityLower)) {
            if ($source.Contains("assign")) { $changeType = "assigned"; break }
            if ($source.Contains("creat") -or $source -eq "post") { $changeType = "created"; break }
            if ($source.Contains("delet") -or $source.Contains("remov") -or $source -eq "delete") { $changeType = "deleted"; break }
            if ($source.Contains("updat") -or $source.Contains("patch") -or $source.Contains("edit") -or $source -eq "put") { $changeType = "updated"; break }
        }
    }
    $resource = $null
    foreach ($entry in $resources) { if (Get-TvAuditText (Get-TvProp $entry "displayName")) { $resource = $entry; break } }
    if (-not $resource) {
        # Without any name, the policy says more than the assignment listed with it, as in the watcher.
        foreach ($entry in $resources) {
            $entryType = Get-TvAuditText (Get-TvProp $entry "type")
            if (-not $entryType) { $entryType = Get-TvAuditText (Get-TvProp $entry "auditResourceType") }
            if ($entryType -notmatch 'assignment(?!filter)') { $resource = $entry; break }
        }
    }
    if (-not $resource -and $resources.Count -gt 0) { $resource = $resources[0] }
    $resourceName = if ($resource) { Get-TvAuditText (Get-TvProp $resource "displayName") } else { $null }
    if ($resourceName -and $resourceName.Length -gt 200) { $resourceName = $resourceName.Substring(0, 200) }
    $resourceType = $null
    if ($resource) {
        $resourceType = Get-TvAuditText (Get-TvProp $resource "type")
        if (-not $resourceType) { $resourceType = Get-TvAuditText (Get-TvProp $resource "auditResourceType") }
    }
    if (-not $resourceType) { $resourceType = Get-TvAuditText (Get-TvProp $Raw "componentName") }
    $actor = Get-TvProp $Raw "actor"
    $category = Get-TvAuditText (Get-TvProp $Raw "category")
    return [ordered]@{
        auditId = $id; at = $at; category = $(if ($category) { $category } else { "Unknown" }); changeType = $changeType
        resourceName = $resourceName; resourceType = $resourceType
        actorUpn = Get-TvAuditText (Get-TvProp $actor "userPrincipalName"); actorAppId = Get-TvAuditText (Get-TvProp $actor "applicationId"); actorAppName = Get-TvAuditText (Get-TvProp $actor "applicationDisplayName")
        activity = $(if ($activity) { $activity } else { "Change" })
        resourceId = $(if ($resource) { $resourceIdText = Get-TvAuditText (Get-TvProp $resource "resourceId"); if ($resourceIdText -and $resourceIdText.Length -gt 200) { $resourceIdText.Substring(0, 200) } else { $resourceIdText } } else { $null })
        source = "Intune"
    }
}

# ---------------------------------------------------------------------------
# Reading the previous backup, setting names and audit events, and leaving the report
# ---------------------------------------------------------------------------

# Backups in Azure are plain JSON. Blobs sealed in the legacy TVAZ1 envelope (cloud backups
# before runbook 1.2.0, desktop backups before plain Azure backups) need a key this runbook never
# has, so they are recognised by their first bytes, like isLegacySealed, and never opened.
class TvSealedBlobError : System.Exception {
    TvSealedBlobError([string]$message) : base($message) { }
}

function Test-TvSealedBlob {
    param([AllowNull()][byte[]]$Raw)
    $magic = [Text.Encoding]::ASCII.GetBytes("TVAZ1`n")
    if ($null -eq $Raw -or $Raw.Length -lt $magic.Length) { return $false }
    for ($i = 0; $i -lt $magic.Length; $i++) { if ($Raw[$i] -ne $magic[$i]) { return $false } }
    return $true
}

# The most TenuVault reads of one backup file, like MAX_BACKUP_ARCHIVE_BYTES in the app.
$script:MaxBlobBytes = 33554432

# One plain JSON object from intune-backups, at most $script:MaxBlobBytes, checked before it is
# buffered or parsed. A sealed blob throws TvSealedBlobError, a larger one TvOversizedError, a
# missing one TvHttpError 404, and anything that is not a JSON object a plain error.
function Read-TvPlainJson {
    param([Parameter(Mandatory)][hashtable]$Context, [Parameter(Mandatory)][string]$BlobName, [int]$BudgetMs = 0)
    $target = Get-TvBlobTarget $Context.StorageAccount $BlobName
    $file = ($BlobName -split "/")[-1]
    $tooLarge = "$file is larger than the 32 MiB TenuVault reads."
    try { $result = Invoke-TvHttp -Uri $target.Uri -Token $Context.StorageToken -Method "Get" -Headers @{ "x-ms-version" = "2021-12-02" } -MaxBytes $script:MaxBlobBytes -BudgetMs $BudgetMs -RetryWithinBudget:($BudgetMs -gt 0) }
    catch [TvOversizedError] { throw [TvOversizedError]::new($tooLarge) }
    catch [TvReadTimeoutError] { throw [TvReadTimeoutError]::new("$file did not arrive within $($script:BodyReadSeconds) seconds.") }
    if ($result.Bytes.Length -gt $script:MaxBlobBytes) { throw [TvOversizedError]::new($tooLarge) }
    if (Test-TvSealedBlob $result.Bytes) { throw [TvSealedBlobError]::new("The backup file is sealed with a key from before plain Azure backups, which TenuVault in Azure does not have.") }
    try { $value = ConvertFrom-TvJson ([Text.Encoding]::UTF8.GetString($result.Bytes)) } catch { throw "The backup file is not valid JSON." }
    if ($value -isnot [System.Collections.IDictionary]) { throw "The backup file is not a JSON object." }
    return , $value
}

# A recorded tenant, like validTenant in backup-ownership.ts: a string that is not blank.
function Test-TvRecordedTenant { param([AllowNull()][object]$Value) return ($Value -is [string]) -and $Value.Trim() -ne "" }

# The ownership marker of a backup folder: owned, other (names another tenant), missing, sealed or
# unreadable (too large, damaged, or naming no tenant), like the marker step of resolveBackupOwnership.
function Read-TvOwnerMarker {
    param([Parameter(Mandatory)][hashtable]$Context, [Parameter(Mandatory)][string]$Name, [int]$BudgetMs = 0)
    try { $marker = Read-TvPlainJson $Context "$Name/.tenuvault-owner.json" -BudgetMs $BudgetMs }
    catch [TvSealedBlobError] { return "sealed" }
    catch [TvHttpError] { if ($_.Exception.Status -eq 404) { return "missing" } return "unreadable" }
    catch { return "unreadable" }
    $recorded = $marker["TenantId"]
    if (-not (Test-TvRecordedTenant $recorded)) { return "unreadable" }
    if ($recorded.ToLowerInvariant() -eq $Context.TenantId.ToLowerInvariant()) { return "owned" }
    return "other"
}

# Whether a backup belongs to this tenant, with the rules of resolveBackupOwnership: the
# manifest's TenantId decides; a manifest that names no tenant is placed by the ownership marker.
# Only a positive match counts: another tenant, an untagged backup, a damaged marker or a
# manifest with an invalid tenant are never compared with.
function Test-TvOwnedBackup {
    param([Parameter(Mandatory)][hashtable]$Context, [Parameter(Mandatory)][System.Collections.IDictionary]$Metadata, [Parameter(Mandatory)][string]$Marker)
    if ($Metadata.Contains("TenantId")) {
        $recorded = $Metadata["TenantId"]
        if (-not (Test-TvRecordedTenant $recorded)) { return $false }
        return $recorded.ToLowerInvariant() -eq $Context.TenantId.ToLowerInvariant()
    }
    return $Marker -eq "owned"
}

# A complete backup to compare with: Status (or status) Success, Succeeded or Completed, like the
# app's status normalizer, and no recorded failures (Failures 0 or absent).
function Test-TvCompleteBackup {
    param([Parameter(Mandatory)][System.Collections.IDictionary]$Metadata)
    $status = Get-TvProp $Metadata "Status"
    if ($null -eq $status) { $status = Get-TvProp $Metadata "status" }
    if ($status -isnot [string] -or $status.Trim().ToLowerInvariant() -notin @("success", "succeeded", "completed")) { return $false }
    $failures = Get-TvProp $Metadata "Failures"
    if ((Test-TvJsNumber $failures) -and $failures -gt 0) { return $false }
    return $true
}

# "backup-2026-11-05-020000" as 2026-11-05T02:00:00.000Z, like backupFoldersIn.
function Get-TvBackupTimestamp {
    param([Parameter(Mandatory)][string]$Name)
    $match = [regex]::Match($Name, '^backup-(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})$')
    if (-not $match.Success) { return $null }
    return "$($match.Groups[1].Value)T$($match.Groups[2].Value):$($match.Groups[3].Value):$($match.Groups[4].Value).000Z"
}

function Get-TvBackupRef {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][object]$Metadata)
    $trigger = Get-TvProp $Metadata "Trigger"
    if ($null -eq $trigger) { $trigger = Get-TvProp $Metadata "trigger" }
    $status = Get-TvProp $Metadata "Status"
    if ($null -eq $status) { $status = Get-TvProp $Metadata "status" }
    return [ordered]@{ id = $Name; timestamp = Get-TvBackupTimestamp $Name; trigger = $(if ($trigger -is [string]) { $trigger } else { $null }); status = $(if ($null -ne $status) { ConvertTo-TvJsString $status } else { "unknown" }) }
}

# Bounds of the search for the previous backup. Ownership markers are tiny, so other tenants'
# folders in a shared storage account are skipped by their marker without downloading their
# manifest. Up to 500 earlier folders are examined. Owned profile manifests that do not
# provide a baseline for any remaining folder do not count toward the 30-manifest limit.
$script:MaxPredecessorFolders = 500
$script:MaxPredecessorManifests = 30

function Get-TvBackupFolders {
    param([Parameter(Mandatory)][hashtable]$Context, [DateTime]$Deadline = [DateTime]::MaxValue)
    $names = [System.Collections.Generic.List[string]]::new()
    $marker = $null
    $markers = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    do {
        $uri = "https://$($Context.StorageAccount).blob.core.windows.net/$script:Container`?restype=container&comp=list&delimiter=/&prefix=backup-&maxresults=5000"
        if ($marker) { $uri += "&marker=$([uri]::EscapeDataString($marker))" }
        $budgetMs = if ($Deadline -ne [DateTime]::MaxValue) { Get-TvArchiveBudgetMs $Deadline } else { 0 }
        $text = (Invoke-TvHttp -Uri $uri -Token $Context.StorageToken -Method "Get" -Headers @{ "x-ms-version" = "2021-12-02" } -BudgetMs $budgetMs -RetryWithinBudget:($budgetMs -gt 0)).Text
        foreach ($match in [regex]::Matches($text, '<BlobPrefix><Name>(backup-\d{4}-\d{2}-\d{2}-\d{6})/</Name></BlobPrefix>')) { $names.Add($match.Groups[1].Value) }
        $marker = [Net.WebUtility]::HtmlDecode([regex]::Match($text, '<NextMarker>([^<]+)</NextMarker>').Groups[1].Value)
        if ($marker -and (-not $markers.Add($marker) -or $markers.Count -ge 10000)) { throw "Storage listing did not finish." }
    } while ($marker)
    return $names
}

# Find the newest complete plain backup for each readable folder.
function Find-TvPreviousBackup {
    param([Parameter(Mandatory)][hashtable]$Context, [Parameter(Mandatory)][string]$Current, [string[]]$Known, [string[]]$CurrentFolders)
    $remaining = @($CurrentFolders)
    $first = $null
    $groups = [System.Collections.Generic.List[object]]::new()
    $names = @(Get-TvBackupFolders $Context)
    $older = @($names | Where-Object { [string]::CompareOrdinal($_, $Current) -lt 0 } | Sort-Object -Descending -CaseSensitive -Unique)
    $sealed = 0
    $notes = [System.Collections.Generic.List[string]]::new()
    $examined = 0
    $manifests = 0
    foreach ($name in $older) {
        if ($examined -ge $script:MaxPredecessorFolders -or $manifests -ge $script:MaxPredecessorManifests) {
            $notes.Add("Stopped looking for an earlier backup after $examined folders and $manifests manifests.")
            break
        }
        $examined++
        # Tenant evidence first: a folder whose marker names another tenant is never this tenant's
        # (the manifest of a backup names the same tenant as its marker), so it is skipped unread.
        $owner = Read-TvOwnerMarker $Context $name
        if ($owner -eq "other") { continue }
        $manifests++
        try { $metadata = Read-TvPlainJson $Context "$name/metadata.json" }
        catch [TvSealedBlobError] { $sealed++; continue }
        catch [TvOversizedError] { $notes.Add("Skipped $($name): $($_.Exception.Message)"); continue }
        catch [TvReadTimeoutError] { $notes.Add("Skipped $($name): $($_.Exception.Message)"); continue }
        catch { continue }
        if (-not (Test-TvOwnedBackup $Context $metadata $owner)) { continue }
        $profile = Get-TvProp $metadata "Profile"
        if ($profile) { $manifests-- }
        if (-not (Test-TvCompleteBackup $metadata)) { continue }
        if ((Get-TvProp $metadata "Items") -isnot [System.Collections.IDictionary]) { continue }
        if (-not $first) { $first = @{ Name = $name; Metadata = $metadata } }
        $coverage = Get-TvBackupReadCoverage $metadata $Known
        $assigned = @($remaining | Where-Object { $coverage.Readable -ccontains $_ })
        if (-not $assigned.Count) { continue }
        if ($profile) { $manifests++ }
        $groups.Add(@{ Name = $name; Metadata = $metadata; Folders = $assigned })
        $remaining = @($remaining | Where-Object { $assigned -cnotcontains $_ })
        if (-not $remaining.Count) { break }
    }
    return @{ First = $first; Groups = $groups; Sealed = $sealed; Notes = $notes }
}

# Setting definitions from Graph, one read each: the runbook only ever reads from Graph, so no
# $batch POST. Unknown IDs (404) are recorded as unknown; any other failure stops the lookup and
# keeps what was read, like readSettingNames, since names only make the report easier to read.
function Read-TvSettingDefinitions {
    param([Parameter(Mandatory)][AllowEmptyCollection()][string[]]$Ids, [Parameter(Mandatory)][string]$GraphToken)
    $definitions = @{}
    foreach ($id in $Ids) {
        try { $definitions[$id] = Invoke-TvGraphGet "deviceManagement/configurationSettings/$([uri]::EscapeDataString($id))" $GraphToken }
        catch [TvHttpError] {
            if ($_.Exception.Status -eq 404) { $definitions[$id] = $null; continue }
            break
        }
    }
    return $definitions
}

# Read the same window and raw Graph event envelope written by the desktop.
# Walk the prior archive's UTF-8 tokens without materializing its event objects in PowerShell.
function Initialize-TvArchiveOverlapReader {
    if (-not ("TvAuditOverlapReader" -as [type])) {
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.Json;

public static class TvAuditOverlapReader
{
    public static HashSet<string> Read(byte[] bytes, string from, string to, int count, long overlapStart, long overlapEnd)
    {
        var reader = new Utf8JsonReader(bytes, new JsonReaderOptions { MaxDepth = 100 });
        var ids = new HashSet<string>(StringComparer.Ordinal);
        bool window = false, events = false;
        Require(reader.Read() && reader.TokenType == JsonTokenType.StartObject);
        while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
        {
            string property = reader.GetString();
            Require(reader.Read());
            if (property == "window")
            {
                Require(!window && reader.TokenType == JsonTokenType.StartObject);
                string savedFrom = null, savedTo = null;
                int savedCount = -1;
                while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
                {
                    string field = reader.GetString();
                    Require(reader.Read());
                    if (field == "from") savedFrom = reader.GetString();
                    else if (field == "to") savedTo = reader.GetString();
                    else if (field == "count") savedCount = reader.GetInt32();
                    else reader.Skip();
                }
                Require(reader.TokenType == JsonTokenType.EndObject && savedFrom == from && savedTo == to && savedCount == count);
                window = true;
            }
            else if (property == "value")
            {
                Require(!events && reader.TokenType == JsonTokenType.StartArray);
                int savedCount = 0;
                while (reader.Read() && reader.TokenType == JsonTokenType.StartObject)
                {
                    string id = null, activityDateTime = null;
                    while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
                    {
                        string field = reader.GetString();
                        Require(reader.Read());
                        if (field == "id") id = reader.GetString();
                        else if (field == "activityDateTime") activityDateTime = reader.GetString();
                        else reader.Skip();
                    }
                    Require(reader.TokenType == JsonTokenType.EndObject && !String.IsNullOrEmpty(id));
                    var at = DateTimeOffset.Parse(activityDateTime, CultureInfo.InvariantCulture).ToUnixTimeMilliseconds();
                    if (at >= overlapStart && at <= overlapEnd) ids.Add(id);
                    savedCount++;
                }
                Require(reader.TokenType == JsonTokenType.EndArray && savedCount == count);
                events = true;
            }
            else reader.Skip();
        }
        Require(reader.TokenType == JsonTokenType.EndObject && window && events && !reader.Read());
        return ids;
    }

    private static void Require(bool valid)
    {
        if (!valid) throw new JsonException("The saved Intune audit archive is invalid.");
    }
}
'@
    }
}

function Read-TvArchiveOverlap {
    param([hashtable]$Context, [string]$Name, $Window, [long]$From, [long]$To, [DateTime]$Deadline)
    $target = Get-TvBlobTarget $Context.StorageAccount "$Name/$script:AuditArchiveFile"
    $result = Invoke-TvHttp -Uri $target.Uri -Token $Context.StorageToken -Headers @{ "x-ms-version" = "2021-12-02" } -MaxBytes $script:MaxBlobBytes -BytesOnly -BudgetMs (Get-TvArchiveBudgetMs $Deadline) -RetryWithinBudget
    if ((Get-TvSha256Hex $result.Bytes) -cne [string]$Window.sha256) { throw [TvAuditArchiveError]::new("The saved Intune audit archive was changed.") }
    return , [TvAuditOverlapReader]::Read($result.Bytes, $Window.from, $Window.to, $Window.count, $From, $To)
}

function Get-TvSha256Hex {
    param([byte[]]$Bytes)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace("-", "").ToLowerInvariant() } finally { $sha.Dispose() }
}

function Get-TvArchiveBudgetMs {
    param([DateTime]$Deadline)
    $left = [int]($Deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($left -le 0) { throw [TvAuditBudgetError]::new() }
    return $left
}

function ConvertTo-TvArchiveTime {
    param([long]$Time)
    return [DateTimeOffset]::FromUnixTimeMilliseconds($Time).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
}

class TvAuditArchiveError : System.Exception {
    TvAuditArchiveError([string]$message) : base($message) { }
}

function Get-TvArchiveFailure {
    param([System.Exception]$Error)
    if ($Error -is [TvAuditBudgetError]) {
        if ($Error.Status) { return "The Intune audit archive timed out after HTTP $($Error.Status)." }
        return "The Intune audit archive timed out."
    }
    if ($Error -is [TvHttpError]) {
        if ($Error.Status -eq 403) { return "Microsoft Graph returned 403 for the Intune audit log. The cloud backup identity needs DeviceManagementApps.Read.All." }
        if ($Error.Status) { return "HTTP $($Error.Status)." }
    }
    if ($Error -is [TvOversizedError]) { return "The Intune audit archive reached its size limit." }
    if ($Error -is [TvAuditArchiveError]) { return $Error.Message }
    return "The Intune audit archive could not be read or saved."
}

# One page of audit events. Each event keeps the text Graph sent, and only its ID and time are read: as objects,
# a page takes about 20 times its size in memory, and a worker in Azure has 400 MB.
function Read-TvAuditEventPage {
    param([string]$Uri, [string]$Token, [int]$BudgetMs)
    $bytes = (Invoke-TvHttp -Uri (Get-TvGraphUrl $Uri) -Token $Token -Headers @{ Accept = "application/json" } -MaxBytes $script:MaxBlobBytes -BytesOnly -BudgetMs $BudgetMs -RetryWithinBudget).Bytes
    $document = [System.Text.Json.JsonDocument]::Parse([ReadOnlyMemory[byte]]::new($bytes))
    try {
        if ($document.RootElement.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) { return }
        $page = [ordered]@{}
        foreach ($property in $document.RootElement.EnumerateObject()) {
            if ($property.Name -ceq "@odata.nextLink") { $page["@odata.nextLink"] = ConvertFrom-TvJsonElement $property.Value }
            elseif ($property.Name -ceq "value" -and $property.Value.ValueKind -eq [System.Text.Json.JsonValueKind]::Array) {
                $events = [System.Collections.Generic.List[object]]::new()
                foreach ($element in $property.Value.EnumerateArray()) {
                    if ($element.ValueKind -ne [System.Text.Json.JsonValueKind]::Object) { $events.Add($null); continue }
                    $event = [ordered]@{ json = [Text.Encoding]::UTF8.GetBytes($element.GetRawText()) }
                    foreach ($name in "id", "activityDateTime") {
                        $field = [System.Text.Json.JsonElement]::new()
                        if ($element.TryGetProperty($name, [ref]$field)) { $event[$name] = ConvertFrom-TvJsonElement $field }
                    }
                    $events.Add($event)
                }
                $page["value"] = $events.ToArray()
            }
        }
        return $page
    } finally { $document.Dispose() }
}

function Save-TvIntuneAuditArchive {
    param(
        [hashtable]$Context, [string]$Folder, [DateTime]$Started, [string]$GraphToken,
        [System.Collections.Generic.List[string]]$Notes = [System.Collections.Generic.List[string]]::new(),
        [DateTime]$Deadline = [DateTime]::UtcNow.AddMinutes(2),
        # When the job must be done with the archive, upload included.
        [DateTime]$JobDeadline = [DateTime]::MaxValue
    )
    if ($JobDeadline -lt $Deadline) { $Deadline = $JobDeadline }
    $end = ([DateTimeOffset]$Started).ToUnixTimeMilliseconds()
    $dayMs = 24L * 60 * 60000
    $historyStart = $end - 365 * $dayMs
    $start = $historyStart
    $checkpoint = $null
    # The latest end of archives from before the history Intune keeps.
    $expired = $null
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    # A slow read ends with the search, so there is always time left to read events.
    # It starts after the listing, like in the app: a slow listing would otherwise leave no time to read any archive.
    $folders = @(Get-TvBackupFolders $Context -Deadline $Deadline | Sort-Object -Descending -CaseSensitive -Unique)
    $searchEnd = [DateTime]::UtcNow.AddSeconds($script:AuditArchiveSearchSeconds)
    if ($Deadline -lt $searchEnd) { $searchEnd = $Deadline }
    # Saving some events again is better than never getting past a long history without an archive.
    # Settled: no older archive can reach further than the checkpoint. Not after a wrong clock or a search that missed some.
    $search = @{ Settled = $false; Incomplete = $false; EndedEarly = $false }
    $addStopped = {
        $search.EndedEarly = $true
        if (-not $search.Settled) { $search.Incomplete = $true }
        $Notes.Add($(if ($null -eq $checkpoint) { "Stopped looking for an earlier Intune audit archive at $name. The archive starts with the whole history." }
            else { "Stopped looking for Intune audit events that are already saved at $name. Some may be saved again." }))
    }
    foreach ($name in $folders) {
        if ($name -eq $Folder) { continue }
        $date = [DateTimeOffset]::MinValue
        if (-not [DateTimeOffset]::TryParse((Get-TvBackupTimestamp $name), [ref]$date)) { continue }
        $time = $date.ToUnixTimeMilliseconds()
        # Without a checkpoint the search goes on past the history, to say which events were missed since the last archive.
        if ($time + 999 -lt $start -and $null -ne $checkpoint) { break }
        if ([DateTime]::UtcNow -ge $searchEnd) { & $addStopped; break }
        $metadata = $null
        try { $metadata = Read-TvPlainJson $Context "$name/metadata.json" -BudgetMs (Get-TvArchiveBudgetMs $searchEnd) }
        catch [TvHttpError] {
            if ($_.Exception.Status -ne 404) {
                $Notes.Add("Skipped $name for the Intune audit checkpoint: its backup metadata could not be read.")
                if (-not $search.Settled) { $search.Incomplete = $true }
                continue
            }
        }
        catch [TvAuditBudgetError] { & $addStopped; break }
        catch {
            $Notes.Add("Skipped $name for the Intune audit checkpoint: its backup metadata could not be read.")
            if (-not $search.Settled) { $search.Incomplete = $true }
            continue
        }
        if (-not $metadata) {
            $claim = $null
            if ($time -ge $end - 6 * 60 * 60000) {
                try { $claim = Read-TvPlainJson $Context "$name/.tenuvault-owner.json" -BudgetMs ([int][Math]::Max(1.0, ($searchEnd - [DateTime]::UtcNow).TotalMilliseconds)) } catch { $claim = $null }
            }
            # Only a run that says it archives is worth leaving the events to.
            if ($claim -and [string]$claim.TenantId -eq $Context.TenantId -and $claim.ArchivesIntuneAudit -eq $true) {
                # Of two runs at the same time the one that started first keeps the audit log, so they never save it twice.
                if ([string]::CompareOrdinal($name, $Folder) -gt 0) { continue }
                $Notes.Add("Another backup is still running, so this one leaves the Intune audit log to it.")
                return
            }
            $Notes.Add("Skipped $name for the Intune audit checkpoint: its backup metadata is missing.")
            continue
        }
        # An imported backup comes from a file somebody chose, and a failed one can be cleaned up, so neither decides which events count as saved.
        if ([string]$metadata.Status -match 'fail|^\s*cancelled\s*$' -or [string]$metadata.TenantId -ne $Context.TenantId -or -not $metadata.Contains("AuditArchive") -or $metadata.Contains("Import")) { continue }
        $previous = $metadata.AuditArchive
        $previousFrom = $previousTo = [DateTimeOffset]::MinValue
        if ($previous.from -isnot [string] -or $previous.to -isnot [string] -or
            -not (Test-TvJsNumber $previous.count) -or $previous.count -lt 0 -or $previous.count -gt [int]::MaxValue -or $previous.count % 1 -ne 0 -or
            -not [DateTimeOffset]::TryParse($previous.from, [ref]$previousFrom) -or
            -not [DateTimeOffset]::TryParse($previous.to, [ref]$previousTo) -or $previousFrom -gt $previousTo) {
            $Notes.Add("Skipped $name for the Intune audit checkpoint: its archive window is invalid.")
            continue
        }
        $to = $previousTo.ToUnixTimeMilliseconds()
        if ($to -lt $start) {
            if ($null -eq $checkpoint) {
                # Only an intact file shows until when events were saved.
                Initialize-TvArchiveOverlapReader
                try { $null = Read-TvArchiveOverlap $Context $name $previous $to $to $searchEnd }
                catch [TvAuditBudgetError] { & $addStopped; break }
                catch {
                    $Notes.Add("Skipped $name for the Intune audit checkpoint: its archive is missing or unreadable.")
                    if (-not $search.Settled) { $search.Incomplete = $true }
                    continue
                }
                if ($null -eq $expired -or $to -gt $expired) { $expired = $to }
            }
            # Its name says more than its archive holds, so older names can still reach further.
            $misleading = $metadata["AuditArchiveClockAhead"] -eq $true -or $previous.searchIncomplete -eq $true
            if ($misleading -or ($null -ne $checkpoint -and -not $search.Settled)) { continue }
            break
        }
        # A backup that started later was faster and saved everything up to its own start. A start that is still ahead comes from a wrong clock.
        if ($to -ge $end -and [string]::CompareOrdinal($name, $Folder) -gt 0 -and $to -le $time + 999 -and $time -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
            Initialize-TvArchiveOverlapReader
            try {
                $null = Read-TvArchiveOverlap $Context $name $previous $to $to $searchEnd
                $Notes.Add("$name started later and already saved the Intune audit events of this backup.")
                return
            }
            catch [TvAuditBudgetError] { & $addStopped; break }
            catch {
                $Notes.Add("Skipped $name for the Intune audit checkpoint: its archive is missing or unreadable.")
                if (-not $search.Settled) { $search.Incomplete = $true }
                continue
            }
        }
        if ($to -ge $end) {
            $Notes.Add("Skipped $name for the Intune audit checkpoint: its archive window ends after this backup started.")
            continue
        }
        # Usually the first one found. A backup made with a clock that was ahead has a later name than its archive reaches.
        $latest = $null -eq $checkpoint -or $to -gt $checkpoint
        $overlapStart = if ($latest) { [Math]::Max($historyStart, $to - 30 * 60000) } else { $start }
        Initialize-TvArchiveOverlapReader
        try { $seen.UnionWith((Read-TvArchiveOverlap $Context $name $previous $overlapStart $to $searchEnd)) }
        catch [TvAuditBudgetError] { & $addStopped; break }
        catch {
            $Notes.Add("Skipped $name for the Intune audit checkpoint: its archive is missing or unreadable.")
            if (-not $search.Settled) { $search.Incomplete = $true }
            continue
        }
        if ($latest) {
            $checkpoint = $to
            $start = $overlapStart
            $search.Settled = $metadata["AuditArchiveClockAhead"] -ne $true -and $previous.searchIncomplete -ne $true
            # It holds every saved event of the overlap itself, the first moment included, so older archives add nothing.
            if ($search.Settled -and $previousFrom.ToUnixTimeMilliseconds() + 30 * 60000 -lt $start) { break }
        }
    }

    # Not when the search ended early: an archive nobody read can still hold those events.
    if ($null -eq $checkpoint -and $null -ne $expired -and -not $search.EndedEarly) { $Notes.Add("The last Intune audit archive ended $(ConvertTo-TvArchiveTime $expired). Intune no longer has the events between then and $(ConvertTo-TvArchiveTime $start), so they are not archived.") }

    # The events are written as bytes right away: a worker in Azure has 400 MB for everything.
    $events = [IO.MemoryStream]::new()
    $count = 0
    $bytes = 256 # Reserve space for the JSON envelope and its window.
    $cursor = $start
    # Slices start small and double, so a busy first day still leaves something saved for the next backup to go on from.
    $sliceMs = 45L * 60000
    # Graph refuses the audit log for about a minute after some 20 to 30 requests, so whole days
    # would need more requests for a quiet month than one backup gets.
    $maxSliceMs = 30 * $dayMs
    while ($cursor -lt $end) {
        $sliceEnd = [Math]::Min($cursor + $sliceMs, $end)
        $upper = if ($sliceEnd -eq $end) { "le" } else { "lt" }
        $filter = [uri]::EscapeDataString("activityDateTime ge $(ConvertTo-TvArchiveTime $cursor) and activityDateTime $upper $(ConvertTo-TvArchiveTime $sliceEnd)")
        $long = $sliceEnd - $cursor -gt $dayMs
        $pages = 0
        $next = "$script:GraphBeta/deviceManagement/auditEvents?`$filter=$filter&`$top=1000"
        $first = [uri]$next
        $links = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        [void]$links.Add($first.AbsoluteUri)
        $sliceIds = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $sliceCount = $count
        $sliceStart = $events.Length
        $sliceBytes = 0
        try {
            while ($next) {
                if ($links.Count -gt 10000) { throw [TvAuditArchiveError]::new("Intune audit listing did not finish.") }
                # The page before must not stay in memory while the next one is read.
                $page = $event = $null
                $page = Read-TvAuditEventPage $next $GraphToken (Get-TvArchiveBudgetMs $Deadline)
                $pages++
                # A page that is not a full answer never counts as the end of the listing.
                try {
                    $next = Test-TvGraphListPage $page $first $links
                    # A link to another period would look like the end of this one, and one without the filter gets it back.
                    if ($next) {
                        $filtered = $false
                        foreach ($part in ([uri]$next).Query.TrimStart("?").Split("&")) {
                            $key, $text = $part.Split("=", 2)
                            if ([uri]::UnescapeDataString($key) -notmatch '^\$?filter$') { continue }
                            if ([uri]::UnescapeDataString(([string]$text).Replace("+", " ")) -cne [uri]::UnescapeDataString($filter)) { throw "Another filter." }
                            $filtered = $true
                        }
                        if (-not $filtered) { $next += "$(if (([uri]$next).Query) { "&" } else { "?" })`$filter=$filter" }
                    }
                } catch { throw [TvAuditArchiveError]::new("Graph returned an invalid Intune audit collection.") }
                if ($next -and $long -and $pages -ge $script:AuditArchiveLongSlicePages) { throw [TvOversizedError]::new("The slice has too many pages.") }
                foreach ($event in $page["value"]) {
                    $date = [DateTimeOffset]::MinValue
                    if ($event.id -isnot [string] -or -not $event.id -or $event.activityDateTime -isnot [string] -or
                        -not [DateTimeOffset]::TryParse($event.activityDateTime, [ref]$date)) { throw [TvAuditArchiveError]::new("Invalid Intune audit event.") }
                    $time = $date.ToUnixTimeMilliseconds()
                    if ($time -lt $cursor -or $time -gt $sliceEnd -or ($upper -eq "lt" -and $time -eq $sliceEnd) -or
                        $seen.Contains($event.id) -or -not $sliceIds.Add($event.id)) { continue }
                    $json = $event.json
                    $sliceBytes += $json.Length + 1
                    if ($bytes + $sliceBytes -gt $script:AuditArchiveMaxBytes) { throw [TvOversizedError]::new("The Intune audit archive reached its size limit.") }
                    if ($events.Length) { $events.WriteByte(44) }
                    $events.Write($json, 0, $json.Length)
                    $count++
                }
            }
            $null = Get-TvArchiveBudgetMs $Deadline
        } catch {
            $size = $_.Exception -is [TvOversizedError]
            $refused = $_.Exception -is [TvHttpError]
            if (-not $size -and -not $refused -and $_.Exception -isnot [TvAuditBudgetError]) { throw }
            $events.SetLength($sliceStart)
            $count = $sliceCount
            if ($size -and $long) {
                # Whole days, so a busy day ends the archive no earlier than it has to.
                $sliceMs = $maxSliceMs = [Math]::Max(1L, [long][Math]::Floor(($sliceEnd - $cursor) / 4 / $dayMs)) * $dayMs
                continue
            }
            if ($cursor -gt [Math]::Max($start, [long]$checkpoint)) {
                if ($refused) {
                    $reason = if ($_.Exception.Status) { "with HTTP $($_.Exception.Status)" } else { "because Microsoft Graph did not answer" }
                    $Notes.Add("Reading the Intune audit log stopped $reason. The events read before that are saved, and the next backup continues from there.")
                }
                break
            }
            if (-not $size -or $sliceEnd - $cursor -le 1000) { throw }
            $sliceMs = [Math]::Max(1000L, [long][Math]::Floor(($sliceEnd - $cursor) / 2))
            $maxSliceMs = $dayMs
            continue
        }
        $seen.UnionWith($sliceIds)
        $bytes += $sliceBytes
        $cursor = $sliceEnd
        $sliceMs = [Math]::Min($maxSliceMs, $sliceMs * 2)
    }
    $window = [ordered]@{ from = (ConvertTo-TvArchiveTime $start); to = (ConvertTo-TvArchiveTime $cursor); count = $count }
    $head = [Text.Encoding]::UTF8.GetBytes('{"window":' + (ConvertTo-Json -InputObject $window -Compress) + ',"value":[')
    $length = [int]$events.Length
    $body = [byte[]]::new($head.Length + $length + 2)
    $head.CopyTo($body, 0)
    [Array]::Copy($events.GetBuffer(), 0, $body, $head.Length, $length)
    $events.Dispose()
    $body[$head.Length + $length] = 93
    $body[$head.Length + $length + 1] = 125
    try {
        Set-TvBlob $Context.StorageAccount "$Folder/$script:AuditArchiveFile" -BodyBytes $body -Token $Context.StorageToken -BudgetMs ([int][Math]::Max(1.0, [Math]::Min(90000.0, ($JobDeadline - [DateTime]::UtcNow).TotalMilliseconds)))
    } catch [TvHttpError] {
        $detail = if ($_.Exception.Status) { " HTTP $($_.Exception.Status)." } else { "" }
        throw [TvAuditArchiveError]::new("Could not save the Intune audit archive to backup storage.$detail")
    }
    # The manifest names the file with its hash, like the desktop engine, so retention and copies can check it.
    $window.sha256 = Get-TvSha256Hex $body
    # The next backup then goes on looking for an archive that reaches further.
    if ($search.Incomplete) { $window.searchIncomplete = $true }
    return $window
}

# Intune audit events between the two backups, like readAudit in the desktop app. No $orderby:
# with it, Graph scans the whole audit history from the oldest event and answers with empty
# pages until it reaches the window; the report sorts the events itself.
function Read-TvReportAudit {
    param([Parameter(Mandatory)][string]$From, [Parameter(Mandatory)][string]$To, [Parameter(Mandatory)][string]$GraphToken)
    $select = "id,displayName,componentName,actor,activity,activityDateTime,activityType,activityOperationType,activityResult,category,resources"
    $filter = [uri]::EscapeDataString("activityDateTime gt $From and activityDateTime le $To and activityOperationType ne 'Get' and activityOperationType ne 'Search'")
    $next = "$script:GraphBeta/deviceManagement/auditEvents?`$select=$select&`$filter=$filter&`$top=200"
    $start = [uri]$next
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    [void]$seen.Add($start.AbsoluteUri)
    $changes = [System.Collections.Generic.List[object]]::new()
    $pages = 0
    $failure = $null
    try {
        while ($next -and $pages -lt 200) {
            $pages++
            $page = Invoke-TvGraphGet $next $GraphToken
            $next = Test-TvGraphListPage $page $start $seen
            foreach ($raw in $page["value"]) { $change = ConvertFrom-TvAuditEvent $raw; if ($change) { $changes.Add($change) } }
        }
    } catch {
        $failure = "The Intune audit log could not be read: $(Get-TvSafeError $_.Exception.Message)"
        if ($_.Exception -is [TvHttpError]) {
            if ($_.Exception.Status -eq 403) { $failure = "Microsoft Graph returned 403 for the Intune audit log. The cloud backup identity needs DeviceManagementApps.Read.All." }
            if ($_.Exception.Status -eq 429) { $failure = $script:CloudThrottledNote }
        }
    }
    # A page that fails after others were read keeps those events, so the report still names who it can.
    if ($failure) {
        if (-not $changes.Count) { return @{ Error = $failure } }
        $punctuation = if ($failure -match '[.!?]$') { "" } else { "." }
        return @{ Changes = @($changes); Note = "$failure$punctuation The events read before that are kept, but some changes may have no actors."; Incomplete = $true }
    }
    # Pages are unordered, so every event is kept: the report decides which ones belong to an item,
    # and only its other activity is capped.
    if ($next) { return @{ Changes = @($changes); Note = "The Intune audit log was not read to the end of this window, so some changes may have no actors."; Incomplete = $true } }
    return @{ Changes = @($changes); Note = $null }
}

# After a successful backup: the report of what changed since the previous complete backup,
# left in the results container for the watcher. Best effort: never fails the backup.
# The change report level from TenuVaultChangeReport: "names", "full" or "off".
function Get-TvChangeReportLevel {
    $level = ([string](Get-TvAutomationVariable "TenuVaultChangeReport")).Trim().ToLowerInvariant()
    if ($level -in @("names", "full")) { return $level }
    return "off"
}

# Directory capture stays desktop-only. Declarations survive even when the large companion
# is missing or unreadable, so an ordinary cloud comparison cannot claim it compared inventory.
function Get-TvReportLargeFolders {
    param([Parameter(Mandatory)][object[]]$Manifests)
    $folders = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($metadata in $Manifests) {
        $indexes = Get-TvProp $metadata "LargeItems"
        if ($indexes -is [System.Collections.IDictionary]) {
            foreach ($folder in $indexes.Keys) { if ($folder) { [void]$folders.Add([string]$folder) } }
        }
        foreach ($outcome in @(Get-TvProp $metadata "LargeBackupOutcomes")) {
            $folder = Get-TvProp $outcome "Folder"
            if ($folder -is [string] -and $folder) { [void]$folders.Add($folder) }
        }
    }
    if (-not $folders.Count) {
        foreach ($metadata in $Manifests) {
            if (Get-TvProp $metadata "CompanionBackup") { [void]$folders.Add("Large inventory") }
        }
    }
    return ,@($folders | Sort-Object)
}

# Counts and bounded samples only. The watcher applies the alert's thresholds on receipt.
function Get-TvMassChangeComparison {
    param([object]$Report)
    $comparison = [ordered]@{}
    $kinds = [ordered]@{ deleted = "deleted"; updated = "modified"; created = "added" }
    $policies = @($Report.items | Where-Object {
        $_.type -match 'polic(?:y|ies)|configuration|intent|(?:update|enrollment|deployment|template) ?profiles?|security baselines|administrative templates|managedAppProtection' -and $_.type -notmatch 'conditional ?access|unknown policy'
    })
    foreach ($kind in $kinds.Keys) {
        $group = @($policies | Where-Object { $_.change -eq $kinds[$kind] })
        $items = @($group | Select-Object -First 5 | ForEach-Object {
            $sample = [ordered]@{ title = Get-TvEmailText $_.name 100 }
            $first = $_.activity | Where-Object { $_.who } | Select-Object -First 1
            if ($first) { $sample.actor = Get-TvEmailText $first.who 80 }
            $sample
        })
        $comparison[$kind] = @{ count = $group.Count; items = $items }
    }
    return $comparison
}

function Invoke-TvChangeReport {
    param([Parameter(Mandatory)][hashtable]$Context, [Parameter(Mandatory)][string]$BackupFolder, [Parameter(Mandatory)][object]$Metadata, [Parameter(Mandatory)][object[]]$Types, [Parameter(Mandatory)][string]$GraphToken, [Parameter(Mandatory)][string]$RunId, [string]$RunTrigger = "scheduled", [ref]$ComparisonResult)
    $level = Get-TvChangeReportLevel
    if ($level -eq "off") { return }
    try {
        $known = [string[]]@($Types | ForEach-Object { $_.Folder })
        $coverage = Get-TvBackupReadCoverage $Metadata $known
        $previous = Find-TvPreviousBackup $Context $BackupFolder $known $coverage.Readable
        foreach ($line in $previous.Notes) { Write-Output $line }
        if (-not $previous.First) {
            $why = if ($previous.Sealed) { " ($($previous.Sealed) earlier backup(s) sealed before plain Azure backups were skipped: TenuVault in Azure cannot open them)" } else { "" }
            Write-Output "No earlier complete plain backup of this tenant to compare with$why, so no change report was made."
            return
        }
        if ($previous.Sealed) { Write-Output "Skipped $($previous.Sealed) earlier sealed backup(s)." }
        $newer = @{ Name = $BackupFolder; Metadata = $Metadata }
        $readItem = { param($backup, $file) Read-TvPlainJson $Context "$backup/$file" }
        $drifts = [System.Collections.Generic.List[object]]::new()
        $warnings = [System.Collections.Generic.List[string]]::new()
        $baselineByFolder = [ordered]@{}
        $legacyReadFailure = $coverage.LegacyReadFailure
        foreach ($group in $previous.Groups) {
            $compared = Get-TvBackupDrifts -Older $group -Newer $newer -Types $Types -ReadItem $readItem -Folders $group.Folders
            foreach ($entry in $compared.Drifts) { $drifts.Add($entry) }
            foreach ($warning in $compared.Warnings) { $warnings.Add($warning) }
            foreach ($folder in $group.Folders) { $baselineByFolder[$folder] = $group.Name }
            $legacyReadFailure = $legacyReadFailure -or $compared.LegacyReadFailure
        }
        $rows = [System.Collections.Generic.List[object]]::new()
        foreach ($entry in $drifts) { foreach ($row in @($entry.changes | Where-Object { $null -ne $_ })) { $rows.Add($row) } }
        $ids = [string[]](Get-TvDefinitionIds $rows)
        $names = ConvertTo-TvSettingNames $ids $(if ($ids.Count) { Read-TvSettingDefinitions $ids $GraphToken } else { @{} })
        $first = if ($previous.Groups.Count) { $previous.Groups[0] } else { $previous.First }
        $last = if ($previous.Groups.Count) { $previous.Groups[$previous.Groups.Count - 1] } else { $first }
        $baseline = Get-TvBackupRef $first.Name $first.Metadata
        $comparison = Get-TvBackupRef $newer.Name $newer.Metadata
        $audit = Read-TvReportAudit (Get-TvBackupTimestamp $last.Name) $comparison.timestamp $GraphToken
        $unknown = @($coverage.Selected | Where-Object { -not $baselineByFolder.Contains($_) })
        $manifests = @($Metadata, $first.Metadata) + @($previous.Groups | ForEach-Object { $_.Metadata })
        $drift = @{ drifts = $drifts; warnings = $warnings; unknownTypes = $unknown; legacyReadFailure = $legacyReadFailure; settingNames = $names; baseline = $baseline; comparison = $comparison; baselineByFolder = $baselineByFolder; largeFolders = (Get-TvReportLargeFolders $manifests) }
        $tenantName = Get-TvAutomationVariable "TenuVaultTenantName"
        $options = @{
            TenantId = $Context.TenantId; TenantName = $(if ($tenantName) { [string]$tenantName } else { $Context.TenantId })
            GeneratedAt = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
            Trigger = $RunTrigger
            IncludeValues = $level -eq "full"; IncludeActors = ([string](Get-TvAutomationVariable "TenuVaultChangeReportActors")).Trim().ToLowerInvariant() -ne "false"
        }
        # Reads that failed because the time was up would look like missing data.
        [void](Get-TvCopyTimeLeft)
        $report = New-TvChangeReport -Drift $drift -Audit $audit -Options $options
        if ($ComparisonResult) { $ComparisonResult.Value = Get-TvMassChangeComparison $report }
        $fileName = Get-TvReportFileName $report
        $note = [ordered]@{
            schema = "tenuvault.cloud-change-report/v1"
            tenantId = $Context.TenantId.ToLowerInvariant()
            runId = $RunId
            backupFolder = $BackupFolder
            createdAt = $options.GeneratedAt
            changes = @($report.items).Count
            email = Get-TvReportEmail $report
            files = @(
                [ordered]@{ name = "$fileName.html"; contentType = "text/html"; content = ConvertTo-TvReportHtml $report },
                [ordered]@{ name = "$fileName.md"; contentType = "text/markdown"; content = ConvertTo-TvReportMarkdown $report }
            )
        }
        if ($BackupProfile) { $note.profile = $BackupProfile }
        $note.baselineByFolder = $baselineByFolder
        $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-TvJsJson $note))
        if ($bytes.Length -gt 3500000) {
            # Too large for one mail: the HTML goes first, then the Markdown, so the summary still arrives.
            $note.files = @($note.files | Select-Object -Last 1)
            $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-TvJsJson $note))
            if ($bytes.Length -gt 3500000) { $note.files = @(); $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-TvJsJson $note)) }
        }
        $uri = "https://$($Context.StorageAccount).blob.core.windows.net/$script:OutcomeContainer/$script:ReportPrefix$([uri]::EscapeDataString($BackupFolder)).json"
        $headers = @{ "x-ms-blob-type" = "BlockBlob"; "x-ms-version" = "2021-12-02"; "x-ms-date" = [DateTime]::UtcNow.ToString("R", [Globalization.CultureInfo]::InvariantCulture); "If-None-Match" = "*" }
        [void](Invoke-TvHttp -Uri $uri -Token $Context.StorageToken -Method "Put" -Headers $headers -BodyBytes $bytes -ContentType "application/json; charset=utf-8")
        Write-Output "Left a change report for the notification watcher: $(Get-TvSummaryLine $report)"
    } catch [TvHttpError] {
        $code = $_.Exception.Status
        if ($code -in @(409, 412)) { Write-Output "The change report for this backup was already left for the notification watcher." }
        else { Write-Output "No change report was made: $(Get-TvSafeError $_.Exception.Message)" }
    } catch {
        Write-Output "No change report was made: $(Get-TvSafeError $_.Exception.Message)"
    }
}

# ---------------------------------------------------------------------------
# One backup run
# ---------------------------------------------------------------------------

function Set-TvCloudStatus {
    param(
        [Parameter(Mandatory)][hashtable]$Context,
        [Parameter(Mandatory)][string]$Status,
        [Parameter(Mandatory)][string]$Message,
        [AllowNull()][string]$BackupFolder
    )
    $body = [ordered]@{
        LastRunAt      = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", [Globalization.CultureInfo]::InvariantCulture)
        LastStatus     = $Status
        LastMessage    = $Message
        BackupFolder   = $BackupFolder
        RunbookVersion = $script:RunbookVersion
        Source         = "TenuVault Cloud Backup"
        TenantId       = $Context.TenantId.ToLowerInvariant()
        RunId          = $Context.RunId
        AuditCapability = $true
        AuditStatusInResults = $true
    }
    $key = $Context.TenantId.Substring(0, 8).ToLowerInvariant()
    $prefix = "$script:StatusBlobPrefix$key"
    if ($Context.SecondaryCopy) {
        $copy = [ordered]@{
            LastRunAt = $body.LastRunAt; SecondaryCopy = $Context.SecondaryCopy
            Source = $body.Source; TenantId = $body.TenantId; RunId = $body.RunId
        }
        if ($Context.SecondaryTarget) {
            $copy.SecondaryStorageAccount = $Context.SecondaryTarget.Account
            $copy.SecondaryContainer = $Context.SecondaryTarget.Container
        }
        try { Set-TvBlob $Context.StorageAccount "$script:CopyStatusBlobPrefix$key.json" ($copy | ConvertTo-Json) $Context.StorageToken }
        catch { Write-Output "Could not record the second copy status: $(Get-TvSafeError $_.Exception.Message)" }
    }
    if ($BackupProfile) {
        $body.Profile = $BackupProfile
        $hours = 0
        $value = Get-TvAutomationVariable (Get-TvProfileVariableName "TenuVaultProfileMaxGapHours") -ExactName
        if ([int]::TryParse($value, [ref]$hours) -and $hours -gt 0) { $body.ExpectedEveryHours = $hours }
        try { Set-TvBlob $Context.StorageAccount "$prefix-$BackupProfile.json" ($body | ConvertTo-Json) $Context.StorageToken }
        catch { Write-Output "Could not record the backup profile status: $(Get-TvSafeError $_.Exception.Message)" }
    } else {
        try { Set-TvBlob $Context.StorageAccount "$prefix.json" ($body | ConvertTo-Json) $Context.StorageToken }
        catch { Write-Output "Could not record the cloud backup status: $(Get-TvSafeError $_.Exception.Message)" }
    }
}

# Why a backup read none of its types, or nothing when it did (mirror nothingRead in src/shared/backup-outcomes.ts).
# A missing license hides nothing, because the rest of the backup still counts.
function Get-TvNothingReadReason {
    param([object[]]$Outcomes)
    if (-not $Outcomes.Count) { return }
    $skipped = @($Outcomes | Where-Object { $_.Outcome -eq "skipped" })
    $rest = @($Outcomes | Where-Object { -not (($_.Folder -clike "CloudPc*" -or $_.Folder -ceq "RemoteHelpSettings") -and $_.Outcome -eq "skipped" -and $_.Cause -in @("license", "signedIn")) })
    $signedInOnly = @($skipped | Where-Object { $_.Cause -eq "signedIn" }).Count -eq $Outcomes.Count
    if (-not $signedInOnly -and (-not $rest.Count -or @($rest | Where-Object { $_.Outcome -ne "skipped" }).Count)) { return }
    return [string]$(if ($signedInOnly) { $skipped[0] } else { $rest[0] }).Reason
}

function Invoke-TvBackup {
    if ($BackupProfile -and $BackupProfile -cnotmatch '^[a-z0-9][a-z0-9-]{0,23}\z') {
        throw "BackupProfile must be 1 to 24 lowercase letters, digits or hyphens and start with a letter or digit."
    }
    $started = [DateTime]::UtcNow
    $startedMs = $script:RunClock.ElapsedMilliseconds
    $runId = [guid]::NewGuid().ToString()
    $runInfo = Get-TvRunTrigger $Trigger
    $runTrigger = $runInfo.Trigger
    $tenantId = Get-TvRequiredVariable "TenuVaultTenantId"
    if ($tenantId -notmatch '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw "TenuVaultTenantId is not a tenant id (GUID)." }
    $storageAccount = Get-TvRequiredVariable "TenuVaultStorageAccount"
    if ($storageAccount -notmatch '^[a-z0-9]{3,24}$') { throw "TenuVaultStorageAccount is not a storage account name." }

    $scope = Get-TvAutomationVariable "TenuVaultScope"
    $excluded = if ($BackupProfile) { @() } else { Get-TvFolderList (Get-TvAutomationVariable "TenuVaultExcludedFolders") }
    if (-not $BackupProfile -and -not $excluded.Count -and $scope -eq "policies") { $excluded = @("Apps") }
    if ([string](Get-TvAutomationVariable "TenuVaultIncludeConditionalAccess") -ne "true") { $excluded = @($excluded) + $script:ConditionalAccessFolders }
    $appOnlyExcluded = Get-TvFolderList (Get-TvAutomationVariable "TenuVaultAppOnlyExcluded")

    Write-Output "Backing up tenant $tenantId to storage account $storageAccount (runbook $script:RunbookVersion, run $runId)."
    if ($runInfo.Warning) { Write-Output $runInfo.Warning }
    # The storage token comes first: the status blob and the result note need only it, so
    # every later failure (Graph token, a scope that leaves nothing) is still recorded and
    # reaches the notification watcher as Failed. A run that cannot even get a storage token
    # is reported by the Azure Monitor alert on failed jobs.
    $storageToken = Get-TvManagedIdentityToken "https://storage.azure.com/"
    $context = @{ TenantId = $tenantId; StorageAccount = $storageAccount; StorageToken = $storageToken; RunId = $runId; AuditPending = 0; AuditOlderPending = 0 }
    if ($ReplayOlderAudit) {
        $auditReplay = Invoke-TvAuditReplay $context -IncludeOlder
        Write-Output "Older audit replay checked one page. Pending across checked pages: $($auditReplay.Count). Older receipts still unchecked: $($auditReplay.OlderUnchecked)."
        return
    }
    Write-TvAuditStart $context $started $runTrigger
    try {
        $includeWindows365 = [string](Get-TvAutomationVariable "TenuVaultIncludeWindows365") -eq "true"
        $includeCloudPki = [string](Get-TvAutomationVariable "TenuVaultIncludeCloudPki") -eq "true"
        $allTypes = @(Get-TvTypes | Where-Object { ($includeWindows365 -or -not $_.Windows365) -and ($includeCloudPki -or -not $_.CloudPki) })
        $known = @($allTypes | ForEach-Object { $_.Folder })
        if ($BackupProfile) {
            $name = Get-TvProfileVariableName "TenuVaultProfileFolders"
            $included = Get-TvFolderList (Get-TvAutomationVariable $name -ExactName)
            if (-not $included.Count) { throw "Backup profile '$BackupProfile' requires a non-empty $name variable." }
            foreach ($folder in $included) {
                if ($known -cnotcontains $folder) { Write-Warning "Ignoring unknown backup folder '$folder' in profile '$BackupProfile'." }
            }
            $excluded = @($excluded) + @($known | Where-Object { $included -cnotcontains $_ })
        }
        $excluded = @($known | Where-Object { $excluded -contains $_ })
        $notReadable = @($known | Where-Object { $appOnlyExcluded -contains $_ -and $excluded -notcontains $_ })
        $signedInOnly = @($allTypes | Where-Object { $_.SignedInOnly -and $excluded -notcontains $_.Folder })
        $types = @($allTypes | Where-Object { -not $_.SignedInOnly -and $excluded -notcontains $_.Folder -and $appOnlyExcluded -notcontains $_.Folder })
        foreach ($type in $signedInOnly) {
            Write-Output "Leaving out $($type.Label): only a signed-in admin can read this type. Manual backups include it."
        }
        if (-not $types.Count) { throw "The configured scope leaves nothing to back up." }
        $graphToken = Get-TvManagedIdentityToken "https://graph.microsoft.com/"
    } catch {
        Set-TvCloudStatus $context "Failed" (Get-TvSafeError $_.Exception.Message) $null
        Send-TvBackupOutcome -Account $storageAccount -Token $storageToken -TenantId $tenantId -RunId $runId -Status "Failed" -BackupFolder $null -TotalPolicies $null -Trigger $runTrigger
        Complete-TvAuditRun $context "Failed" "" 0 1 $runTrigger "GRAPH_START_FAILED"
        throw
    }
    if ($excluded.Count) { Write-Output "Leaving out $($excluded.Count) of $($known.Count) types: $($excluded -join ', ')." }
    $notReadable = @($notReadable | Where-Object { $signedInOnly.Folder -notcontains $_ })
    if ($notReadable.Count) { Write-Output "Leaving out $($notReadable.Count) type(s) the cloud identity has no permission for: $($notReadable -join ', '). Desktop backups include them." }
    $notReadable += @($signedInOnly | ForEach-Object { $_.Folder })

    # List everything first, like the desktop engine, so a denied list is reported per type.
    # A run that stops anywhere before the write phase still records why.
    $auditStartFailure = "GRAPH_LIST_FAILED"
    try {
    $counts = [ordered]@{}
    foreach ($type in $types) { $counts[$type.Folder] = 0 }
    $lists = @{}
    $outcomes = [ordered]@{}
    foreach ($type in $types) {
        $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "failed"; Saved = 0; Error = "The backup stopped before this type was read in full." }
    }
    # Left out by design, with the reason the app shows for a Backup Reader. It does not count as a gap.
    foreach ($type in $signedInOnly) {
        $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = "signedIn"; Reason = "Microsoft Graph lets only a signed-in admin read this type, so the Backup Reader leaves it out. Manual backups include it." }
    }
    $skippedTypes = [System.Collections.Generic.List[string]]::new()
    $failedTypes = [System.Collections.Generic.List[string]]::new()
    $failures = 0
    $consecutiveAuth = 0
    $grant = if ($includeWindows365 -or $includeCloudPki) { Get-TvTokenClaims $graphToken }
    $windows365ConsentMissing = $grant -and $grant.roles -notcontains "CloudPC.Read.All" -and $grant.roles -notcontains "CloudPC.ReadWrite.All"
    $cloudPkiConsentMissing = $grant -and $grant.roles -notcontains "DeviceManagementCloudCA.Read.All" -and $grant.roles -notcontains "DeviceManagementCloudCA.ReadWrite.All"
    $windows365Notice = $false
    $windows365Types = @($types | Where-Object Windows365)
    $windows365Refusals = [System.Collections.Generic.List[object]]::new()
    foreach ($type in $types) {
        if ($type.CloudPki -and $cloudPkiConsentMissing) {
            $reason = "Cloud PKI was not read. The managed identity needs DeviceManagementCloudCA.Read.All."
            $skippedTypes.Add([string]$type.Folder)
            $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = "permission"; Reason = $reason }
            Write-Output $reason
            continue
        }
        if ($type.Windows365 -and $windows365ConsentMissing) {
            $reason = "Windows 365 was not read. The managed identity needs CloudPC.Read.All."
            $skippedTypes.Add([string]$type.Folder)
            $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = "permission"; Reason = $reason }
            if (-not $windows365Notice) { Write-Output $reason; $windows365Notice = $true }
            continue
        }
        try {
            $listPath = [string]$type.Path
            if ($type.ListQuery) { $listPath += "?" + $type.ListQuery }
            $all = if ($type.Singleton) {
                $one = Invoke-TvGraphDetail $listPath $graphToken -ValueObject:($type.DetailValueObject -eq $true)
                Set-TvProp $one "id" $type.Singleton.Id
                @($one)
            } else { @(Invoke-TvGraphList $listPath $graphToken) }
            $kept = [System.Collections.Generic.List[object]]::new()
            $seen = [System.Collections.Generic.HashSet[string]]::new()
            $skippedBuiltIn = 0
            foreach ($item in $all) {
                if (Test-TvSkipped $type $item) { $skippedBuiltIn++; continue }
                # Lists of this type return IDs URL-encoded, single reads decoded, like the registry entryId.
                if ($type.DecodeListIds) { Set-TvProp $item "id" ([uri]::UnescapeDataString([string](Get-TvProp $item "id"))) }
                $id = [string](Get-TvProp $item "id")
                if (-not $seen.Add($id.ToLowerInvariant())) { continue }
                $kept.Add($item)
            }
            Write-Output "Found $($kept.Count) $($type.Label)$(if ($skippedBuiltIn) { " ($skippedBuiltIn built-in skipped)" })."
            $lists[$type.Folder] = @{ Type = $type; Items = $kept }
            $consecutiveAuth = 0
        } catch [TvHttpError] {
            $status = $_.Exception.Status
            $reason = Get-TvGraphReadError $_.Exception
            # The answer the type declares for a tenant that never set it up, like the registry notConfigured.
            $answer = [string]$_.Exception.Message
            if (@($type.NotConfigured | Where-Object { $_ -and $_.Status -eq $status -and (-not $_.Message -or $answer.IndexOf([string]$_.Message, [StringComparison]::OrdinalIgnoreCase) -ge 0) }).Count) {
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "notConfigured" }
                Write-Output "$($type.Label.Substring(0, 1).ToUpper())$($type.Label.Substring(1)) is not set up in this tenant."
                $consecutiveAuth = 0
                continue
            }
            if ($status -eq 401) { throw [TvHttpError]::new($status, $reason) }
            if ($type.Folder -eq "RemoteHelpSettings" -and $status -eq 403 -and $_.Exception.GraphCode -eq "Forbidden" -and $answer -like "*RemoteAssistService*") {
                $reason = "Remote Help settings were not read. The tenant may have no Remote Help license, or Microsoft may not allow this sign-in to read them."
                $skippedTypes.Add($type.Folder)
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = "license"; Reason = $reason; Status = $status }
                Write-Output $reason
                $consecutiveAuth = 0
                continue
            }
            if ($type.Windows365 -and $status -eq 403 -and -not $_.Exception.ContinuationPage -and
                $_.Exception.GraphCode -eq "accessDenied" -and $_.Exception.Message -like "*Access is denied to the requested resource.*") {
                $windows365Refusals.Add($type)
                continue
            }
            if ($status -in @(401, 403)) {
                if (++$consecutiveAuth -ge 5) { throw "Backup stopped: Microsoft Graph refused five reads in a row ($status). Check the managed identity's Graph application roles." }
            } else { $consecutiveAuth = 0 }
            # A tenant that never set the object up, such as a push certificate nobody uploaded: not a failure.
            if ($type.NotConfigured -and $status -in $type.NotConfigured) {
                $lists[$type.Folder] = @{ Type = $type; Items = [System.Collections.Generic.List[object]]::new() }
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "notConfigured" }
                Write-Output "No $($type.Label) set up."
                $consecutiveAuth = 0
                continue
            }
            if ($status -eq 403 -and $script:OriginalFolders -notcontains $type.Folder -and -not (($type.Windows365 -or $type.CloudPki) -and $_.Exception.ContinuationPage)) {
                $skippedTypes.Add([string]$type.Folder)
                $reason = "Access was denied. The managed identity may lack the permission or admin consent."
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = "permission"; Reason = $reason; Status = $status }
                Write-Output "Skipped $($type.Label): $reason"
            } else {
                $failures++
                $failedTypes.Add([string]$type.Folder)
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "failed"; Saved = 0; Error = $reason; Status = $status }
                Write-Output "Could not read $($type.Label): $reason"
            }
        } catch {
            $consecutiveAuth = 0
            $failures++
            $failedTypes.Add([string]$type.Folder)
            $reason = Get-TvSafeError $_.Exception.Message
            $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "failed"; Saved = 0; Error = $reason }
            Write-Output "Could not read $($type.Label): $reason"
        }
    }

    # Only uniform first-page refusals can indicate that Windows 365 is unavailable.
    $allWindows365Refused = $windows365Refusals.Count -eq $windows365Types.Count
    foreach ($type in $windows365Refusals) {
        $reason = if ($allWindows365Refused) { "Windows 365 is not available. The tenant may have no Windows 365 license, or the role may not include Windows 365." }
            else { "Access was denied. The managed identity may lack the permission or admin consent." }
        $cause = if ($allWindows365Refused) { "license" } else { "permission" }
        $skippedTypes.Add([string]$type.Folder)
        $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "skipped"; Cause = $cause; Reason = $reason; Status = 403; Code = "accessDenied" }
        if (-not $allWindows365Refused) { Write-Output "Skipped $($type.Label): $reason" }
        elseif (-not $windows365Notice) { Write-Output $reason; $windows365Notice = $true }
    }

    # Claim the folder before writing any policy. The create-only write is atomic.
    $auditStartFailure = "FOLDER_CLAIM_FAILED"
    $backupFolder = "backup-$(ConvertTo-TvFolderTimestamp $started)"
    # A profile of Conditional Access alone reads nothing of Intune.
    $archivesAudit = @($types | Where-Object { $script:ConditionalAccessFolders -cnotcontains $_.Folder }).Count -gt 0 -and ([string](Get-TvAutomationVariable "TenuVaultArchiveIntuneAudit")).Trim() -eq "true"
    $owner = [ordered]@{ Source = "TenuVault Cloud Backup"; TenantId = $tenantId.ToLowerInvariant(); RunId = $runId }
    if ($archivesAudit) { $owner.ArchivesIntuneAudit = $true }
    $owner = $owner | ConvertTo-Json -Compress
    try {
        Set-TvBlob $storageAccount "$backupFolder/.tenuvault-owner.json" $owner $storageToken -CreateOnly
    } catch [TvHttpError] {
        if ($_.Exception.Status -in @(409, 412)) {
            throw "Backup folder $backupFolder is already in use by another backup for this tenant and storage. Nothing from this backup was written. Wait for the other backup to finish, then try again."
        }
        throw
    }
    } catch {
        Set-TvCloudStatus $context "Failed" (Get-TvSafeError $_.Exception.Message) $null
        Send-TvBackupOutcome -Account $storageAccount -Token $storageToken -TenantId $tenantId -RunId $runId -Status "Failed" -BackupFolder $null -TotalPolicies $null -Failures $failures -FailedTypes @($failedTypes) -Trigger $runTrigger
        Complete-TvAuditRun $context "Failed" "" 0 ([Math]::Max(1, $failures)) $runTrigger $auditStartFailure
        throw
    }

    $items = [ordered]@{}
    $maskedItems = [System.Collections.Generic.List[object]]::new()
    $metadataWritten = $false
    try {
        foreach ($type in $types) {
            $list = $lists[$type.Folder]
            if (-not $list) { continue }
            $used = [System.Collections.Generic.HashSet[string]]::new()
            foreach ($item in $list.Items) {
                $id = [string](Get-TvProp $item "id")
                $displayName = Get-TvItemName $type $item
                $fileName = Get-TvUniqueName (Get-TvSafeFileName $displayName) $id $used
                $uploadFailed = $false
                try {
                    $outcome = @{ Masked = $false }
                    # A list-only type's list entry already holds everything its snapshot keeps.
                    $detail = if ($type.ListOnly) { Get-TvListSnapshot $type $item } else { Read-TvObject $type $id $graphToken $outcome }
                    $body = $detail | ConvertTo-Json -Depth 100
                    # A storage refusal is not a Graph read refusal, so it stays out of the count below.
                    try { Set-TvBlob $storageAccount "$backupFolder/$($type.Folder)/$fileName.json" $body $storageToken }
                    catch { $uploadFailed = $true; throw }
                    $record = [ordered]@{ file = "$fileName.json"; hash = Get-TvSnapshotHash $detail }
                    if ($type.Folder -ceq "AppleAutomatedEnrollment") {
                        $record.hashWithoutTokenSync = Get-TvSnapshotHash (Get-TvEnrollmentComparison $detail)
                    }
                    if ($type.Folder -ceq "RoleDefinitions") {
                        $legacyRole = Get-TvRoleAssignmentSnapshot $detail -Legacy
                        if (-not [object]::ReferenceEquals($legacyRole, $detail)) {
                            $record.hashWithLegacyRoleAssignments = Get-TvSnapshotHash $legacyRole
                        }
                    }
                    if ($type.AssignmentsFormerlyExpanded) {
                        $without = Copy-TvDeep $detail
                        Set-TvProp $without "assignments" @()
                        $record.hashWithEmptyAssignments = Get-TvSnapshotHash $without
                    }
                    $maskedView = Get-TvMaskedView $detail
                    if ($maskedView) { $record.hashWithMaskedSecrets = Get-TvSnapshotHash $maskedView }
                    if ($outcome.Masked) {
                        $record.secretsMasked = $true
                        $maskedItems.Add([ordered]@{ Folder = [string]$type.Folder; Id = $id; Name = $displayName })
                    }
                    $items["$($type.Folder)/$id"] = $record
                    $counts[$type.Folder]++
                    $consecutiveAuth = 0
                } catch {
                    if ($_.Exception -is [TvHttpError] -and $_.Exception.StorageCode) { throw }
                    $failures++
                    $reason = Get-TvGraphReadError $_.Exception
                    if (-not $failedTypes.Contains([string]$type.Folder)) {
                        $failedTypes.Add([string]$type.Folder)
                        $outcomes[$type.Folder].Error = $reason
                        if ($_.Exception -is [TvHttpError]) { $outcomes[$type.Folder].Status = $_.Exception.Status }
                    }
                    if ($_.Exception -is [TvHttpError]) {
                        if ($_.Exception.Status -eq 401) { throw [TvHttpError]::new(401, $reason) }
                        if ($uploadFailed) { <# A storage error leaves the Graph refusal count as it is. #> }
                        elseif ($_.Exception.Status -eq 403) {
                            if (++$consecutiveAuth -ge 5) { throw "Backup stopped: Microsoft Graph refused five reads in a row. Earlier policies in this run were saved; the backup is incomplete." }
                        } else { $consecutiveAuth = 0 }
                    }
                    Write-Output "Could not back up $($type.Label): $reason"
                }
                $outcomes[$type.Folder].Saved = $counts[$type.Folder]
            }
            if (-not $failedTypes.Contains([string]$type.Folder)) {
                $outcomes[$type.Folder] = [ordered]@{ Folder = $type.Folder; Outcome = "saved"; Saved = $counts[$type.Folder] }
            }
            if ($list.Items.Count) { Write-Output "Backed up $($counts[$type.Folder]) $($type.Label)." }
        }

        # Inventory such as Autopilot devices is counted under its own folder, not as policies.
        $totalPolicies = 0
        $saved = 0
        foreach ($type in $types) {
            $count = [int]$counts[$type.Folder]
            $saved += $count
            if (-not $type.Inventory) { $totalPolicies += $count }
        }
        $itemCounts = [ordered]@{}
        foreach ($key in $counts.Keys) { $itemCounts[$key] = $counts[$key] }
        $itemCounts.TotalPolicies = $totalPolicies
        $sortedItems = [ordered]@{}
        foreach ($key in @($items.Keys | Sort-Object)) { $sortedItems[$key] = $items[$key] }
        $status = if ($failures -gt 0) { if ($saved -eq 0) { "Failed" } else { "CompletedWithWarnings" } } else { "Success" }
        # With optional areas every selected type can be left out without a failed read. Such a backup holds nothing, like in the desktop app.
        $unread = if ($failures -eq 0 -and ($includeWindows365 -or $includeCloudPki)) { Get-TvNothingReadReason @($outcomes.Values) }
        if ($unread) { $status = "Failed" }
        $archive = $null
        $archivePartial = $false
        $archiveEnd = $started
        $archiveWarning = $null
        if ($status -ne "Failed" -and $archivesAudit) {
            $archiveNotes = [System.Collections.Generic.List[string]]::new()
            try {
                # A window into hours that have not happened would hide their events from every later backup.
                $microsoftStart = if ($script:MicrosoftZero) { $script:MicrosoftZero.AddMilliseconds($startedMs) }
                if ($microsoftStart -and ($started - $microsoftStart).TotalMinutes -gt 1) {
                    $archiveEnd = $microsoftStart
                    Write-Output "This computer's clock is ahead of Microsoft's time, so the Intune audit archive ends at $(ConvertTo-TvArchiveTime ([DateTimeOffset]$archiveEnd).ToUnixTimeMilliseconds())."
                }
                $archive = Save-TvIntuneAuditArchive $context $backupFolder $archiveEnd $graphToken -Notes $archiveNotes -JobDeadline $started.AddMinutes($script:ArchiveLimitMinutes)
                $archivePartial = $archive -and $archive.to -ne (ConvertTo-TvArchiveTime ([DateTimeOffset]$archiveEnd).ToUnixTimeMilliseconds())
                if ($archivePartial) { Write-Output "Intune audit log partial: archived up to $($archive.to)." }
            }
            catch {
                $archiveWarning = "$script:AuditArchiveWarning $(Get-TvArchiveFailure $_.Exception)"
                Write-Warning -WarningAction Continue $archiveWarning
            } finally {
                foreach ($note in $archiveNotes) { Write-Output $note }
            }
        }
        $ended = [DateTime]::UtcNow
        $seconds = [int][Math]::Round(($ended - $started).TotalSeconds)
        $metadata = [ordered]@{
            BackupDate     = ConvertTo-TvFolderTimestamp $started
            BackupFolder   = $backupFolder
            StartTime      = ConvertTo-TvDisplayTime $started
            EndTime        = ConvertTo-TvDisplayTime $ended
            Duration       = if ($seconds -lt 60) { "${seconds}s" } else { "{0}m {1}s" -f [Math]::Floor($seconds / 60), ($seconds % 60) }
            DurationSeconds = $seconds
            ItemCounts     = $itemCounts
            Status         = $status
            RunbookVersion = $script:RunbookVersion
            BackupFormat   = "Individual policy files with Intune-compatible JSON"
            Source         = "TenuVault Cloud Backup"
            TenantId       = $tenantId.ToLowerInvariant()
            Trigger        = $runTrigger
            RunId          = $runId
            Scope          = [ordered]@{ Excluded = $excluded; Included = @($types | ForEach-Object { $_.Folder }) }
            Failures       = $failures
            SkippedTypes   = @($skippedTypes)
            FailedTypes    = @($failedTypes)
            Outcomes       = @($outcomes.Values)
            Coverage       = if ($failedTypes.Count -or @($skippedTypes | Where-Object { $outcomes[$_].Cause -ne "license" }).Count) { "Incomplete" } else { "Complete" }
            AuthMode       = "app-only"
        }
        if ($BackupProfile) { $metadata.Profile = $BackupProfile }
        if ($notReadable.Count) { $metadata.AppOnlyExcludedTypes = $notReadable }
        if ($maskedItems.Count) { $metadata.MaskedSecretItems = @($maskedItems) }
        if ($unread) { $metadata.Error = $unread }
        if ($archive) { $metadata.AuditArchive = $archive }
        if ($archivePartial) { $metadata.AuditArchivePartial = $true }
        if ($archive -and $archiveEnd -ne $started) { $metadata.AuditArchiveClockAhead = $true }
        if ($archiveWarning) {
            $metadata.AuditArchiveWarning = $true
            $metadata.Warnings = @($archiveWarning)
        }
        $metadata.Items = $sortedItems
        Set-TvBlob $storageAccount "$backupFolder/metadata.json" ($metadata | ConvertTo-Json -Depth 100) $storageToken
        $metadataWritten = $true
        Write-Output "Backup completed: $totalPolicies policies in $($metadata.Duration) ($status). Older backups were kept: the cloud identity cannot delete. The next desktop backup made with an admin's sign-in applies retention."
        $reportedStatus = $status
        try {
            $context.SecondaryTarget = Get-TvSecondaryTarget $storageAccount
            if ($context.SecondaryTarget) {
                $context.SecondaryCopy = "Skipped"
                if ($status -eq "Success") {
                    $script:CopyDeadline = $started.AddMinutes($script:CopyLimitMinutes)
                    Copy-TvBackupToSecondary $context $context.SecondaryTarget $backupFolder $saved $metadata.AuditArchive
                    $context.SecondaryCopy = "Verified"
                    Write-Output "Secondary backup copy verified."
                }
            }
        } catch {
            # An unusable target counts as a failed copy too: a copy that stops must not look like success.
            $context.SecondaryCopy = if ($status -eq "Success") { "Failed" } else { "Skipped" }
            if ($status -eq "Success") { $reportedStatus = "CompletedWithWarnings" }
            Write-Warning -WarningAction Continue "Secondary backup copy could not be verified: $(Get-TvSafeError $_.Exception.Message)"
        } finally {
            $script:CopyDeadline = $null
        }
        $copyFailed = $context.SecondaryCopy -eq "Failed"
        $auditArchiveOnlyWarning = $status -eq "Success" -and [bool]$archiveWarning -and -not $copyFailed
        if ($auditArchiveOnlyWarning) { $reportedStatus = "CompletedWithWarnings" }
        $message = if ($copyFailed) {
            "Primary backup succeeded, $totalPolicies policies. Secondary copy could not be verified."
        } elseif ($unread) { $unread } else { "Backup $reportedStatus, $totalPolicies policies." }
        Set-TvCloudStatus $context $reportedStatus $message $backupFolder
        $comparison = $null
        $outcomeArgs = @{ Account = $storageAccount; Token = $storageToken; TenantId = $tenantId; RunId = $runId; Status = $reportedStatus; BackupFolder = $backupFolder; TotalPolicies = $totalPolicies; Failures = $failures; FailedTypes = @($failedTypes); Trigger = $runTrigger; FinishedAt = $ended }
        if ($context.SecondaryCopy) { $outcomeArgs.SecondaryCopy = $context.SecondaryCopy }
        if ($auditArchiveOnlyWarning) { $outcomeArgs.AuditArchiveOnlyWarning = $true }
        # Azure stops a cloud job after three hours. After a long run the result goes first, because a slow
        # report must not cost it. The comparison is then missing from the note.
        if (([DateTime]::UtcNow - $started).TotalMinutes -ge $script:ReportFirstMinutes) {
            Write-Output "The run took more than $script:ReportFirstMinutes minutes, so its result goes out before the change report and mass change alerts skip this backup."
            Send-TvBackupOutcome @outcomeArgs
        }
        # Automatic reports run after a successful backup, like scheduled desktop reports.
        # The report is optional: nothing it does may change the backup's result.
        if ($status -eq "Success") {
            $script:LimitedStep = "report"
            $script:CopyDeadline = $started.AddMinutes($script:ReportLimitMinutes)
            try { Invoke-TvChangeReport -Context $context -BackupFolder $backupFolder -Metadata $metadata -Types $allTypes -GraphToken $graphToken -RunId $runId -RunTrigger $runTrigger -ComparisonResult ([ref]$comparison) }
            catch { Write-Output "No change report was made: $(Get-TvSafeError $_.Exception.Message)" }
            finally { $script:CopyDeadline = $null; $script:LimitedStep = "copy" }
        } else {
            try { if ((Get-TvChangeReportLevel) -ne "off") { Write-Output "No change report: the backup completed with warnings." } } catch { }
        }
        # Otherwise the result goes out after the report, so the watcher can read its comparison counts.
        Send-TvBackupOutcome @outcomeArgs -Comparison $comparison
        if ($status -eq "Failed") { throw "The backup saved no policies. See the runbook output above." }
    } catch {
        $reason = Get-TvSafeError $_.Exception.Message
        if (-not $metadataWritten) {
            # Record the claimed folder as a failed backup, create-only, like the desktop engine.
            try {
                $ended = [DateTime]::UtcNow
                $seconds = [int][Math]::Round(($ended - $started).TotalSeconds)
                $itemCounts = [ordered]@{}
                foreach ($key in $counts.Keys) { $itemCounts[$key] = $counts[$key] }
                $totalPolicies = 0
                foreach ($type in $types) { if (-not $type.Inventory) { $totalPolicies += [int]$counts[$type.Folder] } }
                $itemCounts.TotalPolicies = $totalPolicies
                $sortedItems = [ordered]@{}
                foreach ($key in @($items.Keys | Sort-Object)) { $sortedItems[$key] = $items[$key] }
                $failed = [ordered]@{
                    BackupDate = ConvertTo-TvFolderTimestamp $started; BackupFolder = $backupFolder
                    StartTime = ConvertTo-TvDisplayTime $started; EndTime = ConvertTo-TvDisplayTime $ended
                    Duration = if ($seconds -lt 60) { "${seconds}s" } else { "{0}m {1}s" -f [Math]::Floor($seconds / 60), ($seconds % 60) }
                    DurationSeconds = $seconds; ItemCounts = $itemCounts; Status = "Failed"
                    RunbookVersion = $script:RunbookVersion; BackupFormat = "Individual policy files with Intune-compatible JSON"
                    Source = "TenuVault Cloud Backup"; TenantId = $tenantId.ToLowerInvariant(); Trigger = $runTrigger; RunId = $runId
                    Scope = [ordered]@{ Excluded = $excluded; Included = @($types | ForEach-Object { $_.Folder }) }
                    Failures = [Math]::Max(1, $failures); SkippedTypes = @($skippedTypes); FailedTypes = @($failedTypes)
                    Outcomes = @($outcomes.Values); Coverage = "Incomplete"
                    AuthMode = "app-only"; Items = $sortedItems; Error = $reason
                }
                if ($BackupProfile) { $failed.Profile = $BackupProfile }
                # The audit archive may be there. A failed backup is never where the next archive continues, so it is only marked for retention.
                if ($archive -or $archiveWarning) { $failed.AuditArchiveWarning = $true }
                if ($notReadable.Count) { $failed.AppOnlyExcludedTypes = $notReadable }
                if ($maskedItems.Count) { $failed.MaskedSecretItems = @($maskedItems) }
                Set-TvBlob $storageAccount "$backupFolder/metadata.json" ($failed | ConvertTo-Json -Depth 100) $storageToken -CreateOnly
            } catch { Write-Output "Could not record this backup as Failed: $(Get-TvSafeError $_.Exception.Message). It is listed as incomplete." }
            Set-TvCloudStatus $context "Failed" $reason $backupFolder
        }
        Send-TvBackupOutcome -Account $storageAccount -Token $storageToken -TenantId $tenantId -RunId $runId -Status "Failed" -BackupFolder $backupFolder -TotalPolicies $totalPolicies -Failures ([Math]::Max(1, $failures)) -FailedTypes @($failedTypes) -Trigger $runTrigger
        Complete-TvAuditRun $context "Failed" $backupFolder $totalPolicies ([Math]::Max(1, $failures)) $runTrigger "BACKUP_FAILED"
        throw
    }
    $auditStatus = if ($status -eq "Success" -and ($maskedItems.Count -or $archiveWarning)) { "CompletedWithWarnings" } else { $status }
    $auditReason = if ($auditStatus -eq "CompletedWithWarnings") { "BACKUP_WARNINGS" }
    Complete-TvAuditRun $context $auditStatus $backupFolder $totalPolicies $failures $runTrigger $auditReason
}

if (-not $LibraryOnly) {
    $ErrorActionPreference = "Stop"
    Invoke-TvBackup
}



