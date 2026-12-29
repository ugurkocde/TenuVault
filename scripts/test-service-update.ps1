# Run the actual decision and swap functions against local files and simulated Windows services.
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot '../native/managed-backup/Install-TenuVaultService.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([scriptblock]::Create($definition.Extent.Text))
}
function Get-CimInstance([string]$ClassName, [string]$Filter) {
    if ($ClassName -ne 'Win32_Group') { throw 'Expected a group check' }
    if ($Filter -ne "SID='S-1-5-21-10-20-30-1001'") { return @{ Name='Operators' } }
}
Assert-OperatorGroup 'S-1-5-32-544'
Assert-OperatorGroup 'S-1-5-21-10-20-30-1000'
Assert-OperatorGroup 'S-1-5-21-10-20-30-1027'
foreach ($sid in @('S-1-1-0','S-1-5-11','S-1-5-4','S-1-5-32-545','S-1-5-32-546','S-1-5-21-10-20-30-513','S-1-5-21-10-20-30-515',
    'S-1-2-0','S-1-2-1','S-1-5-14','S-1-5-15','S-1-5-32-555','S-1-5-21-10-20-30-999','S-1-5-21-10-20-30-1001')) {
    $rejected = $false
    try { Assert-OperatorGroup $sid } catch { $rejected = $_.Exception.Message -like 'Choose a dedicated*' }
    if (!$rejected) { throw "Accepted broad operator group $sid" }
}
# Exercise the helper's retry decision without depending on the machine's certificate cache.
$helper = (Get-Command Get-UpdateSignature).ScriptBlock.Ast.Find({
    param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$command'
}, $true).Right.Extent.Text
Add-Type -TypeDefinition @'
public static class TestUpdateTrust {
    public static string Calls;
    public static bool Cached;
    public static string Verify(string path, bool cacheOnly) {
        Calls += cacheOnly ? "cache" : "online";
        return cacheOnly && !Cached ? null : "CN=Publisher";
    }
}
'@
& {
    function Add-Type([string]$TypeDefinition) {}
    $probe = [scriptblock]::Create($helper.Replace('[UpdateTrust]', '[TestUpdateTrust]').Replace('[Console]::Write', 'Write-Output '))
    foreach ($cached in @($true, $false)) {
        [TestUpdateTrust]::Cached = $cached
        [TestUpdateTrust]::Calls = ''
        $encoded = & (& $probe)
        $result = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
        $expected = if ($cached) { 'cache' } else { 'cacheonline' }
        if ([TestUpdateTrust]::Calls -ne $expected -or $result.SignerCertificate.Subject -ne 'CN=Publisher') {
            throw 'Unexpected signature retrieval sequence.'
        }
    }
}
if ($env:OS -eq 'Windows_NT') {
    if ((Get-UpdateSignature $installer).Status -ne 'Invalid') { throw 'Accepted an unsigned fixture.' }
}
$timedOut = $false
try { Get-UpdateSignature $installer 1 } catch { $timedOut = $_.Exception.Message -like '*signature check timed out*' }
if (!$timedOut) { throw 'The signature check did not enforce its deadline.' }
function Get-UpdateSignature([string]$LiteralPath) {
    $script:signatureReads++
    if ($signatureReads -eq $stallCheck) { throw [TimeoutException]::new('Service update signature check timed out. Retry the update.') }
    Get-AuthenticodeSignature -LiteralPath $LiteralPath
}
$unsigned = @{ Status='NotSigned' }
$signed = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Publisher'; Thumbprint='old' } }
$renewed = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Publisher'; Thumbprint='new' } }
$other = @{ Status='Valid'; SignerCertificate=@{ Subject='CN=Other' } }
$invalid = @{ Status='HashMismatch'; SignerCertificate=$signed.SignerCertificate }
Assert-SamePublisher $signed $renewed
foreach ($pair in @(@($unsigned,$unsigned),@($signed,$unsigned),@($unsigned,$signed),@($signed,$other),@($signed,$invalid),@($invalid,$signed),@($invalid,$invalid))) {
    $rejected = $false
    try { Assert-SamePublisher $pair[0] $pair[1] } catch { $rejected = $true }
    if (!$rejected) { throw 'Accepted an invalid signature transition.' }
}

$ordered = @('0.7.0-A','0.7.0-a','0.7.0-a.1','0.7.0-a.2','0.7.0-a.10','0.7.0-a.999999999999999999999999',
    '0.7.0-a.1000000000000000000000000','0.7.0-a.beta','0.7.0','0.7.1-nightly.1','0.9.9','0.10.0')
for ($i=1; $i -lt $ordered.Length; $i++) {
    if ((Compare-AppVersion $ordered[$i-1] $ordered[$i]) -ge 0) { throw "Bad precedence for $($ordered[$i])" }
}
foreach ($bad in @('0.7','0.07.0','0.7.0-01','0.7.0-nightly..1','0.7.0+')) {
    $rejected = $false
    try { Get-VersionParts $bad } catch { $rejected = $true }
    if (!$rejected) { throw "Accepted malformed version $bad" }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$install = Join-Path $root 'desktop'
$service = Join-Path $root 'service'
$source = Join-Path $install 'TenuVault.Service.exe'
$installedHost = Join-Path $service 'TenuVault.Service.exe'
$app = Join-Path $service 'app/TenuVault.exe'
$recordPath = Join-Path $service 'update.json'
$updateAll = $true
$id = [Guid]::NewGuid()
$running = $true
function Get-CimInstance { return @{ Name="TenuVaultBackup-$id" } }
function Get-ServiceDirectory { return $service }
function Assert-ProtectedPath {}
function Get-AuthenticodeSignature([string]$LiteralPath) {
    if ($LiteralPath.StartsWith($service + [IO.Path]::DirectorySeparatorChar)) { return $signed }
    if ($LiteralPath -eq $source -and $badHost) { return $other }
    return $signature
}
# Use real managed assemblies with the same literal as the packaged host. The mock desktop
# version resource deliberately exposes only the core, including for different nightly builds.
function Set-TestPackage([string]$Desktop, [string]$Image, [string]$Value) {
    $assembly = Join-Path $root "$Value.dll"
    if (!(Test-Path -LiteralPath $assembly)) {
        Add-Type -TypeDefinition ('static class BuildInfo { public const string Handshake = "TVS1 ' + $Value + ' 1 2"; }') -OutputAssembly $assembly
    }
    Copy-Item -LiteralPath $assembly -Destination $Image -Force
    [IO.File]::WriteAllText($Desktop,($Value -split '[-+]')[0])
}
function Get-AppCore([string]$Path) { return [version][IO.File]::ReadAllText($Path) }
function Copy-ServiceFiles([string]$Destination) {
    $managed = Join-Path $Destination 'app/resources/managed'
    [void][IO.Directory]::CreateDirectory($managed)
    Copy-Item (Join-Path $install 'TenuVault.exe') (Join-Path $Destination 'app')
    Copy-Item $source $Destination
    Copy-Item $source $managed
    if ($changeStage) { Copy-Item $installedHost $managed -Force }
}
function Stop-Service { $script:running = $false }
function Start-CheckedService {
    if ($breakStart -and (Get-AppCore $app) -gt [version]'0.9.9') { throw 'Simulated handshake failure' }
    $script:running = $true
}
function Test-Update([string]$Candidate, [string]$Expected, [string]$Result, [string]$Recorded=$Candidate) {
    Set-TestPackage (Join-Path $install 'TenuVault.exe') $source $Candidate
    $before = if (Test-Path $recordPath) { [IO.File]::ReadAllText($recordPath) }
    $script:signatureReads = 0
    $failed = $false
    try { Invoke-TenantUpdate $id } catch { $failed = $true; if ($Result -ne 'failed') { throw } }
    $actual = Get-AppVersion $app $installedHost $signed
    if (!$running -or $actual -cne $Expected -or ($failed -ne ($Result -eq 'failed'))) { throw "Unexpected service state after $Candidate ($actual)" }
    $after = if (Test-Path $recordPath) { [IO.File]::ReadAllText($recordPath) }
    if ($Result) {
        $record = $after | ConvertFrom-Json
        if ($Result -eq 'failed' -and !$record.reason) { throw "Missing failure reason: $after" }
        if ($signature.Status -ne 'Valid' -and $record.reason -notlike '*signature is invalid*') { throw "Missing signature reason: $after" }
        if (($badHost -or $signature -eq $other) -and $record.reason -notlike '*publisher does not match*') { throw "Missing publisher reason: $after" }
        if ($stallCheck -and $record.reason -notlike '*signature check timed out*') { throw "Missing timeout reason: $after" }
        if ($record.version -cne $Recorded -or $record.result -ne $Result -or !$record.time) { throw "Unexpected update result: $after" }
    } elseif ($before -cne $after) { throw 'Unexpected update' }
    if (Get-ChildItem $root | Where-Object { $_.Name -like 'service.*' }) { throw 'Left a staged installation behind' }
}
try {
    [void][IO.Directory]::CreateDirectory($install)
    [void][IO.Directory]::CreateDirectory((Join-Path $service 'app'))
    $first = '0.7.0-nightly.20261216233340'
    $second = '0.7.0-nightly.20261217125250'
    Set-TestPackage $app $installedHost $first
    $signature = $renewed
    # Candidate, installed desktop and host, source host, staged desktop and both staged hosts.
    foreach ($stallCheck in 1..7) {
        $recorded = if ($stallCheck -le 4) { '' } else { $second }
        Test-Update $second $first 'failed' $recorded
    }
    $stallCheck = 0
    $badHost = $true
    Test-Update $second $first 'failed' ''
    $badHost = $false
    $changeStage = $true
    Test-Update $second $first 'failed'
    $changeStage = $false
    Test-Update $second $second 'updated'
    Test-Update $first $second ''
    Test-Update $second $second ''
    Test-Update "$second+rebuild" $second ''
    Test-Update '0.7.0' '0.7.0' 'updated'
    Test-Update $second '0.7.0' ''
    Test-Update '0.7.0' '0.7.0' ''
    Test-Update '0.7.1-nightly.1' '0.7.1-nightly.1' 'updated'
    Test-Update '0.9.9' '0.9.9' 'updated'
    Test-Update '0.9.8' '0.9.9' ''
    $signature = $invalid
    Test-Update '0.10.0' '0.9.9' 'failed' ''
    $signature = $other
    Test-Update '0.10.0' '0.9.9' 'failed' ''
    $signature = $renewed
    $breakStart = $true
    Test-Update '0.10.0' '0.9.9' 'failed'
    $breakStart = $false
    Test-Update '0.10.0' '0.10.0' 'updated'
    $updateAll = $false
    Test-Update $first $first 'updated'
    Write-Output 'PASS publisher continuity, SemVer ordering, staged version checks, rollback, update status and manual downgrade'
} finally { Remove-Item -LiteralPath $root -Recurse -Force }

$line = '"C:\Program Files\TenuVault.Service.exe" service ' + $id + ' S-1-5-21-10-20-30-1027'
foreach ($suffix in @('',' roles')) {
    $registration = Get-AccessRegistration ($line + $suffix)
    if ($registration.Base -cne $line -or $registration.Operator -ne 'S-1-5-21-10-20-30-1027' -or $registration.Roles -ne [bool]$suffix) {
        throw 'Incorrect service mode'
    }
}
foreach ($suffix in @(' extra',' roles extra',' roles roles')) {
    $refused = $false
    try { Get-AccessRegistration ($line + $suffix) } catch { $refused = $true }
    if (!$refused) { throw 'Accepted an invalid service registration' }
}
[void][IO.Directory]::CreateDirectory($root)
try {
    $header = [byte[]]::new(64)
    [Text.Encoding]::ASCII.GetBytes("SQLite format 3`0").CopyTo($header,0)
    foreach ($schema in @(2,3)) {
        $header[63] = $schema
        [IO.File]::WriteAllBytes((Join-Path $root 'managed.sqlite'),$header)
        Assert-DatabaseMode $root $true
        $refused = $false
        try { Assert-DatabaseMode $root $false } catch { $refused = $true }
        if ($refused -ne ($schema -eq 3)) { throw 'Incorrect database downgrade check' }
    }
    if ($env:OS -eq 'Windows_NT') {
        $deployment = Join-Path $root 'deployment.json'
        [IO.File]::WriteAllText($deployment,'{"account":"storage"}')
        Set-AccessDeployment $deployment 'S-1-5-32-544' $registration.Operator $false
        $config = Get-Content -Raw $deployment | ConvertFrom-Json
        if ($config.account -ne 'storage' -or !$config.access.operator -or $config.access.resetId) { throw 'Upgrade lost deployment options' }
        Set-AccessDeployment $deployment 'S-1-5-32-544' '' $true
        $config = Get-Content -Raw $deployment | ConvertFrom-Json
        if (!$config.access.resetId -or $config.access.operator) { throw 'Reset did not replace bootstrap options' }
    }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
