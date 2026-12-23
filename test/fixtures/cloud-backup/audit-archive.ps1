$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../../../resources/runbooks/Invoke-TenuVaultBackup.ps1") -LibraryOnly

$fixture = ConvertFrom-TvJson ([Console]::In.ReadToEnd())
if ($fixture.maxBytes) { $script:AuditArchiveMaxBytes = $fixture.maxBytes }
if ($null -ne $fixture.searchSeconds) { $script:AuditArchiveSearchSeconds = $fixture.searchSeconds }
$script:notes = [System.Collections.Generic.List[string]]::new()
$script:reads = [System.Collections.Generic.List[string]]::new()
# Lists ordinary backups only, like the runbook.
function Get-TvBackupFolders { if ($fixture.listMs) { Start-Sleep -Milliseconds $fixture.listMs }; return @($fixture.folders | Where-Object { $_ -match '^backup-\d' }) }
function Read-TvPlainJson {
    param($Context, $BlobName, $BudgetMs)
    $data = $fixture.files[$BlobName]
    if ($fixture.readMs) {
        Start-Sleep -Milliseconds ([Math]::Min($fixture.readMs, $BudgetMs))
        if ($BudgetMs -lt $fixture.readMs) { throw [TvAuditBudgetError]::new() }
    }
    if ($data -eq "unreadable") { throw [InvalidOperationException]::new("Unreadable") }
    return $data
}
function Invoke-TvHttp {
    param($Uri, $Token, $Headers, $MaxBytes, [switch]$BytesOnly, $BudgetMs, [switch]$RetryWithinBudget)
    if (-not $BytesOnly -or $BudgetMs -le 0 -or -not $RetryWithinBudget) { throw "Expected a bounded UTF-8 read." }
    if ($MaxBytes -ne 32MB) { throw "Expected a read with a size limit." }
    if (([uri]$Uri).Host -eq "graph.microsoft.com") {
        $script:reads.Add($Uri)
        $page = $fixture.pages[$script:reads.Count - 1]
        if ($page -eq "timeout") { throw [TvAuditBudgetError]::new() }
        if ($page -eq "429") { throw [TvHttpError]::new(429, "Too many requests") }
        if ($page -eq "oversized") { throw [TvOversizedError]::new("Too large") }
        if ($page -eq "503") { throw [TvHttpError]::new(503, "Busy") }
        if (-not $page) { throw "Unexpected Graph request." }
        return @{ Bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $page -Depth 100 -Compress)) }
    }
    $name = ([uri]$Uri).AbsolutePath.Substring("/intune-backups/".Length)
    $data = $fixture.files[$name]
    if (-not $data) { throw [TvHttpError]::new(404, "missing") }
    return @{ Bytes = [Text.Encoding]::UTF8.GetBytes($fixture.raw[$name]) }
}
function Set-TvBlob {
    param($Account, $BlobName, [byte[]]$BodyBytes, $Token, $BudgetMs)
    if ($BudgetMs -ne 90000) { throw "Expected the time of a normal upload." }
    $sha = [Security.Cryptography.SHA256]::HashData($BodyBytes)
    $script:written = @{ name = $BlobName; body = ConvertFrom-TvJson ([Text.Encoding]::UTF8.GetString($BodyBytes)); sha256 = [Convert]::ToHexString($sha).ToLowerInvariant() }
}

$window = Save-TvIntuneAuditArchive @{ TenantId = $fixture.tenant; StorageAccount = "stcontoso"; StorageToken = "storage" } $fixture.current ([DateTime]::Parse($fixture.started).ToUniversalTime()) "graph" -Notes $script:notes
ConvertTo-Json -InputObject @{ window = $window; archive = $script:written; reads = $script:reads; notes = $script:notes } -Depth 100 -Compress
