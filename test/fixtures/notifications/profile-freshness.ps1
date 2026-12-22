$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../../../resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1") -LibraryOnly
$tenant = "11111111-2222-3333-4444-555555555555"
$root = "https://teststorage.blob.core.windows.net/intune-backups"
$script:daily = @{ TenantId = $tenant; Source = "TenuVault Cloud Backup"; Profile = "daily"; ExpectedEveryHours = 24; LastStatus = "Success"; LastRunAt = "2026-11-01T00:00:00Z" }
$script:weekly = @{ TenantId = $tenant; Source = "TenuVault Cloud Backup"; Profile = "weekly"; ExpectedEveryHours = 168; LastStatus = "Success"; LastRunAt = "2026-11-01T00:00:00Z" }
function Invoke-TvStorageRequest {
    param($Uri, $Method, $Token)
    if ($Uri -like "*marker=page2") {
        return @{ Content = "<EnumerationResults><Blobs><Blob><Name>cloud-backup-status-11111111-weekly.json</Name></Blob></Blobs></EnumerationResults>" }
    }
    if ($Uri -notlike "*prefix=cloud-backup-status-11111111-*") { throw "Expected a profile listing." }
    return @{ Content = "<EnumerationResults><Blobs><Blob><Name>cloud-backup-status-11111111-daily.json</Name></Blob></Blobs><NextMarker>page2</NextMarker></EnumerationResults>" }
}
function Get-TvBlobText {
    param($Uri, $Token)
    if ($Uri -like "*-daily.json") { return $script:daily | ConvertTo-Json }
    if ($Uri -like "*-weekly.json") { return $script:weekly | ConvertTo-Json }
    throw "Unexpected blob."
}
function Check-Profiles {
    param([string]$At, $Previous)
    Read-TvProfileFreshness -ContainerUri $root -Token fixture -TenantId $tenant -Now ([DateTimeOffset]::Parse($At).UtcDateTime) -Previous $Previous -RenewLease {}
}
$initial = Check-Profiles "2026-11-02T06:00:00Z" $null
$script:daily.LastStatus = "Failed"
$script:daily.LastRunAt = "2026-11-02T06:15:00Z"
$late = Check-Profiles "2026-11-02T06:30:00Z" $initial.Profiles
$script:daily.LastRunAt = "2026-11-02T08:30:00Z"
$deduped = Check-Profiles "2026-11-02T09:00:00Z" $late.Profiles
$script:daily.LastStatus = "Success"
$script:daily.LastRunAt = "2026-11-03T00:00:00Z"
$recovered = Check-Profiles "2026-11-03T00:30:00Z" $deduped.Profiles
$weeklyLate = Check-Profiles "2026-11-09T18:01:00Z" $recovered.Profiles
@{ initial = $initial.Events; late = $late.Events; deduped = $deduped.Events; recovered = $recovered.Events; weeklyLate = $weeklyLate.Events } | ConvertTo-Json -Compress -Depth 20
