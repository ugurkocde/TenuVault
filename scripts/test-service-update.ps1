# Run the actual decision and swap functions against local files and simulated Windows services.
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot '../native/managed-backup/Install-TenuVaultService.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([scriptblock]::Create($definition.Extent.Text))
}
$unsigned = @{ Status='NotSigned' }
$signed = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Publisher'; Thumbprint='old' } }
$renewed = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Publisher'; Thumbprint='new' } }
$other = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Other' } }
$invalid = @{ Status='HashMismatch'; SignerCertificate=$signed.SignerCertificate }
Assert-SamePublisher $signed $renewed
Assert-SamePublisher $unsigned $unsigned
foreach ($pair in @(@($signed,$unsigned),@($unsigned,$signed),@($signed,$other),@($signed,$invalid),@($invalid,$signed),@($invalid,$invalid))) {
    $rejected = $false
    try { Assert-SamePublisher $pair[0] $pair[1] } catch { $rejected = $true }
    if (!$rejected) { throw 'Accepted an invalid signature transition.' }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$install = Join-Path $root 'desktop'
$service = Join-Path $root 'service'
$updateAll = $true
$id = [Guid]::NewGuid()
$running = $true
function Get-CimInstance { return @{ Name="TenuVaultBackup-$id" } }
function Get-ServiceDirectory { return $service }
function Assert-ProtectedPath {}
function Get-AuthenticodeSignature([string]$LiteralPath) {
    if ($LiteralPath.StartsWith($service + [IO.Path]::DirectorySeparatorChar)) { return $signed }
    return $signature
}
function Get-AppVersion([string]$Path) { return [version][IO.File]::ReadAllText($Path) }
function Copy-ServiceFiles([string]$Destination) {
    [void][IO.Directory]::CreateDirectory((Join-Path $Destination 'app'))
    Copy-Item (Join-Path $install 'TenuVault.exe') (Join-Path $Destination 'app')
}
function Stop-Service { $script:running = $false }
function Start-CheckedService {
    if ($breakStart -and (Get-AppVersion $app) -gt [version]'0.9.9') { throw 'Simulated handshake failure' }
    $script:running = $true
}
function Test-Update([string]$Candidate, [string]$Expected, [string]$Result) {
    [IO.File]::WriteAllText((Join-Path $install 'TenuVault.exe'),$Candidate)
    $failed = $false
    try { Invoke-TenantUpdate $id } catch { $failed = $true; if ($Result -ne 'failed') { throw } }
    if (!$running -or (Get-AppVersion $app) -ne [version]$Expected -or ($failed -ne ($Result -eq 'failed'))) { throw 'Unexpected service state' }
    if ($Result) {
        $record = Get-Content (Join-Path $service 'update.json') -Raw | ConvertFrom-Json
        if ($record.version -ne $Candidate -or $record.result -ne $Result -or !$record.time) { throw 'Missing update result' }
    } elseif (Test-Path (Join-Path $service 'update.json')) { throw 'Unexpected update' }
    if (Get-ChildItem $root | Where-Object { $_.Name -like 'service.*' }) { throw 'Left a staged installation behind' }
}
try {
    [void][IO.Directory]::CreateDirectory($install)
    [void][IO.Directory]::CreateDirectory((Join-Path $service 'app'))
    $app = Join-Path $service 'app/TenuVault.exe'
    [IO.File]::WriteAllText($app,'0.9.9')
    $signature = $other
    Test-Update '0.9.8' '0.9.9' ''
    Test-Update '0.9.9' '0.9.9' ''
    Test-Update '0.10.0' '0.9.9' 'failed'
    $signature = $renewed
    $breakStart = $true
    Test-Update '0.10.0' '0.9.9' 'failed'
    $breakStart = $false
    Test-Update '0.10.0' '0.10.0' 'updated'
    $updateAll = $false
    Test-Update '0.9.9' '0.9.9' 'updated'
    Write-Output 'PASS publisher continuity, version ordering, rollback, update status and manual downgrade'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
