<#
.SYNOPSIS
    Parity check: builds the flat JSON, Datadog and CEF bodies for formats.json.

.DESCRIPTION
    Dot sources the watcher runbook with -LibraryOnly and, for every case in
    formats.json, writes one line with the three bodies as base64 of their UTF-8
    bytes, so the test compares bytes without console encoding in the way. The
    TypeScript side (formats.ts) must produce the same golden bodies.
#>
[CmdletBinding()]
param(
    [string]$FixturePath,
    [string]$RunbookPath,
    # Writes the headers of a few webhook setups instead of the bodies.
    [switch]$Headers
)

$ErrorActionPreference = "Stop"

if (-not $FixturePath) { $FixturePath = Join-Path $PSScriptRoot "formats.json" }
if (-not $RunbookPath) {
    $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
    $RunbookPath = Join-Path $repoRoot "resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1"
}

. $RunbookPath -LibraryOnly

# Read like the runbook reads its state: timestamps stay strings.
$fixture = ConvertFrom-TvJson (Get-Content $FixturePath -Raw -Encoding UTF8)
if ($Headers) {
    $envelope = $fixture.cases[0].envelope
    $setups = @(
        @{ name = "legacy"; secret = "s3cret"; preset = ""; headerName = ""; sign = $false },
        @{ name = "splunk"; secret = "hec-token"; preset = "splunk-raw"; headerName = "Authorization"; sign = $false },
        @{ name = "datadog-signed"; secret = "dd-key"; preset = "datadog"; headerName = "DD-API-KEY"; sign = $true },
        @{ name = "sumo"; secret = "ignored"; preset = "sumo"; headerName = "X-Key"; sign = $true },
        @{ name = "none"; secret = ""; preset = ""; headerName = ""; sign = $false },
        @{ name = "forbidden"; secret = "s"; preset = ""; headerName = "Content-Type"; sign = $false },
        @{ name = "spaces"; secret = "s"; preset = ""; headerName = "X Key"; sign = $false }
    )
    foreach ($setup in $setups) {
        try {
            $result = Get-TvWebhookHeaders -Envelope $envelope -Body "BODY" -Secret $setup.secret -Preset $setup.preset -HeaderName $setup.headerName -SignRequests $setup.sign -Timestamp 1792198800
            Write-Output (@{ name = $setup.name; headers = $result } | ConvertTo-Json -Compress)
        } catch {
            Write-Output (@{ name = $setup.name; error = $_.Exception.Message } | ConvertTo-Json -Compress)
        }
    }
    return
}
$encode = { param([string]$Text) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text)) }
foreach ($case in $fixture.cases) {
    $maxBytes = 4096
    if ($null -ne $case.maxBytes) { $maxBytes = [int]$case.maxBytes }
    $flat = (Get-TvWebhookBody -Envelope $case.envelope -Format "flat-json" -Preset "generic" -DeviceVersion $fixture.deviceVersion).body
    $datadog = (Get-TvWebhookBody -Envelope $case.envelope -Format "flat-json" -Preset "datadog" -DeviceVersion $fixture.deviceVersion).body
    $cef = ConvertTo-TvCef -Envelope $case.envelope -DeviceVersion $fixture.deviceVersion -MaxBytes $maxBytes
    $standard = (Get-TvWebhookBody -Envelope $case.envelope -Format "" -Preset "" -DeviceVersion $fixture.deviceVersion).body
    Write-Output (@{ name = $case.name; flat = (& $encode $flat); datadog = (& $encode $datadog); cef = (& $encode $cef); standard = (& $encode $standard) } | ConvertTo-Json -Compress)
}
