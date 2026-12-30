# Run the actual decision and swap functions against local files and simulated Windows services.
$ErrorActionPreference = 'Stop'
$installer = Join-Path $PSScriptRoot '../native/managed-backup/Install-TenuVaultService.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([scriptblock]::Create($definition.Extent.Text))
}
& {
    $primary = 'C:\ProgramData\TenuVaultBackup-Test\Backups'
    if (@(Get-CopyDestinations $primary).Count) { throw 'Unexpected copy destination' }
    $SecondaryFolder = 'E:\Offsite'
    if (@(Get-CopyDestinations $primary).Count -ne 1) { throw 'Missing single copy folder' }
    foreach ($AdditionalFolder in @('relative', 'E:\OFFSITE\', 'e:\offsite\archive', 'E:\', $primary, "$primary\test")) {
        $rejected = $false
        try { $null = Get-CopyDestinations $primary }
        catch { $rejected = $_.Exception.Message -like 'Choose *folder*' }
        if (!$rejected) { throw "Accepted an invalid destination $AdditionalFolder" }
    }
    $AdditionalFolder = '\\server\backup\tenant'
    $S3Bucket = 'example-archive'
    $S3Region = 'eu-west-1'
    $S3Prefix = 'secondary'
    $S3AccountId = '123456789012'
    $S3Format = 'encrypted'
    $AzureStorageAccount = 'examplestorage'
    $config = @{ account=$AzureStorageAccount; destinations=@(Get-CopyDestinations $primary) } |
        ConvertTo-Json -Compress -Depth 4 | ConvertFrom-Json
    if ($config.account -ne $AzureStorageAccount -or $config.destinations.Count -ne 3 -or
        $config.destinations[0].root -cne $SecondaryFolder -or $config.destinations[1].root -cne $AdditionalFolder -or
        $config.destinations[2].bucket -ne $S3Bucket -or $config.destinations[2].format -ne 'encrypted') {
        throw 'Missing a copy destination from the service deployment'
    }
    Write-Output 'PASS Windows folder validation, Azure primary, two copy folders and S3'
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
$originalProgramData = $env:ProgramData
$env:ProgramData = $root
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
        Add-Type -TypeDefinition ('static class BuildInfo { public const string Handshake = "TVS1 ' + $Value + ' 2 2"; }') -OutputAssembly $assembly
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
} finally { $env:ProgramData = $originalProgramData; Remove-Item -LiteralPath $root -Recurse -Force }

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
    foreach ($schema in @(2,3,4,5,6)) {
        $header[63] = $schema
        [IO.File]::WriteAllBytes((Join-Path $root 'managed.sqlite'),$header)
        if ($schema -lt 6 -and (Assert-DatabaseMode $root $true) -ne ($schema -in @(3,5))) { throw "Incorrect access mode" }
        $refused = $false
        try { Assert-DatabaseMode $root $false } catch { $refused = $true }
        if ($refused -ne ($schema -in @(3,5,6))) { throw 'Incorrect database downgrade check' }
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

# Use the installer's real parameter binding, confirmation and switch functions.
# Replace only the Windows boundaries and inject filesystem faults in Copy-ServiceFile.
. "$PSScriptRoot/managed-service-roles.ps1"
$text = $ast.Extent.Text
$header = $text.Substring($text.IndexOf('[CmdletBinding'),$text.IndexOf('# Load modules') - $text.IndexOf('[CmdletBinding'))
$confirmation = $text.Substring($text.LastIndexOf('if ($EnableRoles -or $ResetAccess) {'))
$confirmation = $confirmation.Substring(0,$confirmation.IndexOf('if (!$Remove) { Assert-InstallPath }'))
$functions = $text.Substring($text.IndexOf('function Get-AccessRegistration'),$text.IndexOf('function Install-OrRemoveService') - $text.IndexOf('function Get-AccessRegistration'))
$fixture = @'
$name = 'Fixture'
$existing = @{ PathName=$original; State='Running'; StartMode='Auto'; DelayedAutoStart=$true }
function Set-ServiceStartMode($Mode) { $state.Mode = $Mode; $state.Modes += $Mode }
function Stop-Service { $state.Running = $false; $state.Stops++ }
function Start-CheckedService {
    if ($state.Mode -ne 'delayed-auto') { throw 'Start mode was not restored before startup' }
    if ($state.Image -ne $original -or ($ResetAccess -and $state.Stops -eq 1)) {
        [IO.File]::WriteAllText("$root/managed.sqlite",'migrated')
        [IO.File]::WriteAllText("$root/managed.sqlite-wal",'created')
        if ($fault -in @('start','restore','missing','reset')) {
            if ($fault -eq 'missing') { Remove-Item -Path "$root/switch-*/state.bin" }
            throw 'start failed'
        }
    }
    $state.Running = $true
}
function Set-ServiceImage($Image) { if ($fault -ne 'mode') { $state.Image = $Image } }
function Get-CimInstance { @{ PathName=$state.Image } }
function Get-Acl {
    $acl = [pscustomobject]@{ Read=$state.Read; Sddl=[string]$state.Read }
    $acl | Add-Member ScriptMethod GetAccessRules {
        if ($this.Read) { @{IdentityReference=@{Value='S-1-5-21-10-20-30-1027'};AccessControlType='Allow';FileSystemRights=1} }
    }
    $acl | Add-Member ScriptMethod RemoveAccessRuleSpecific { $this.Read = $false }
    return $acl
}
function Set-Acl($AclObject,$LiteralPath) {
    $state.Changes++
    if ($fault -ne 'acl') { $state.Read = $AclObject.Read }
}
function Set-AccessDeployment($Path) {
    [IO.File]::WriteAllText($Path,'changed')
    if ($fault -eq 'disk') { throw [IO.IOException]::new('disk full') }
}
function Wait-ServiceWorkers {}
if ($fault -in @('yes','start')) { function Remove-ServiceSnapshot { Write-Warning 'Cleanup blocked' } }
if ($fault -eq 'space') { function Assert-SnapshotSpace { throw 'disk full' } }
function Move-ServiceFile($Source,$Destination) {
    if ($state.Mode -ne 'disabled') { throw 'Moved files while service enabled' }
    if ($Source -like '*switch-*managed.sqlite') {
        if (![IO.File]::Exists("$root/service.key") -or ![IO.File]::Exists("$root/state.bin")) { throw 'Database before keys' }
        if ($fault -eq 'restore') { throw 'restore failed' }
    }
    [IO.File]::Move($Source,$Destination)
}
function Copy-ServiceFile($LiteralPath,$Destination,[switch]$Force) {
    if (!$Force -and $LiteralPath -like '*state.bin') {
        if ($fault -eq 'skip') { return }
        if ($fault -eq 'copy') { Write-Error 'copy failed' }
        if ($fault -eq 'short') { [IO.File]::WriteAllText($Destination,''); return }
        if ($fault -eq 'hash') { [IO.File]::WriteAllText($Destination,'BAD'); return }
    }
    if ($state.Stops -gt 1) { throw 'disk full during rollback' }
    Microsoft.PowerShell.Management\Copy-Item -LiteralPath $LiteralPath -Destination $Destination -Force:$Force
}
Set-RoleAccess 'S-1-5-32-544'
'@
$command = '$ConfirmPreference = $preference; & {' + $header + $functions + $confirmation + $fixture + '} @params'
foreach ($action in @('Install','Remove','Update','UpdateAll')) {
    $params = @{TenantId=$id; Confirm=$true}
    if ($action -eq 'UpdateAll') { $params.Remove('TenantId') }
    if ($action -ne 'Install') { $params[$action]=$true }
    $probe = '$ConfirmPreference = "Low"; & {' + $header + $confirmation + 'New-Item $root -ItemType Directory} @params'
    try {
        Invoke-InstallerPromptTest $probe @{ root=$root; params=$params } 1
        if (!(Test-Path $root)) { throw "$action did not run" }
    } finally { if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force } }
    $params.WhatIf = $true
    Invoke-InstallerPromptTest $probe @{ root=$root; params=$params } 0
    if (Test-Path $root) { throw "$action WhatIf changed files" }
}
foreach ($case in @('yes','no','explicit','silent','low','whatif','space','skip','copy','short','hash','disk','start','restore','missing','mode','acl','reset')) {
    [void][IO.Directory]::CreateDirectory("$root/Backups")
    try {
        $params = @{TenantId=$id; AdministratorGroup='Administrators'; EnableRoles=$true}
        $original = $line
        if ($case -eq 'reset') { $params.Remove('EnableRoles'); $params.ResetAccess=$true; $original += ' roles' }
        if ($case -eq 'copy') { $params.ErrorAction='Continue' }
        if ($case -eq 'explicit') { $params.Confirm=$true }
        if ($case -eq 'silent') { $params.Confirm=$false }
        if ($case -eq 'whatif') { $params.WhatIf=$true }
        $preference = if ($case -in @('low','silent')) { 'Low' } else { 'High' }
        $expected = if ($case -in @('silent','whatif')) { 0 } else { 1 }
        $state = @{ Image=$original; Mode='delayed-auto'; Modes=@(); Read=$true; Running=$true; Stops=0; Changes=0 }
        $files = @{'service.key'='protected';'state.bin'='key';'deployment.json'='config';'managed.sqlite'='database';'managed.sqlite-shm'='shm'}
        foreach ($file in $files.Keys) { [IO.File]::WriteAllText("$root/$file",$files[$file]) }
        $vars = @{ params=$params; original=$original; state=$state; fault=$case; root=$root; preference=$preference }
        $failure = $null
        try { Invoke-InstallerPromptTest $command $vars $expected ($case -ne 'no') } catch { $failure = $_.Exception.Message }
        $unchanged = $case -in @('no','whatif')
        $success = $case -in @('yes','explicit','silent','low')
        $retained = $case -in @('restore','missing')
        if ([bool]$failure -ne (!$success -and !$unchanged) -or $failure -like '*confirmations*') { throw "$case unexpected result: $failure" }
        if ($case -in @('start','reset') -and $failure -notlike '*start failed*') { throw "$case missed startup failure: $failure" }
        if ($case -eq 'disk' -and $failure -notlike '*disk full*') { throw "Missed disk error: $failure" }
        if ($case -eq 'acl' -and $failure -notlike '*still has read access*') { throw "Missed ACL error: $failure" }
        if ($case -eq 'mode' -and $failure -notlike '*roles mode*') { throw "Missed registration error: $failure" }
        if ($case -in @('start','reset','acl')) {
            $attempt = Get-ChildItem -LiteralPath $root -Directory -Filter 'failed-*'
            if (!$attempt -or [IO.File]::ReadAllText("$($attempt.FullName)/managed.sqlite") -ne 'migrated' -or
                [IO.File]::ReadAllText("$($attempt.FullName)/managed.sqlite-wal") -ne 'created') { throw 'Lost failed worker queue' }
        }
        if ($case -eq 'space' -and ($state.Stops -or $failure -notlike '*disk full*')) { throw 'Preflight stopped the service' }
        $modes = if ($retained) { 'disabled,delayed-auto,disabled' }
            elseif ($case -eq 'disk') { 'disabled,disabled,delayed-auto' }
            elseif ($case -in @('start','reset','mode','acl')) { 'disabled,delayed-auto,disabled,delayed-auto' }
            elseif ($success) { 'disabled,delayed-auto' } else { '' }
        if (($state.Modes -join ',') -ne $modes) { throw "$case incorrect start mode changes: $($state.Modes)" }
        if ($unchanged -and $state.Stops) { throw "$case stopped service" }
        if ($case -in @('skip','copy','short','hash') -and $state.Changes) { throw "$case changed access before snapshot" }
        $saved = Get-ChildItem -LiteralPath $root -Directory -Filter 'switch-*'
        if ($case -in @('yes','start')) {
            if (!(Test-Path "$($saved.FullName)/rollback.complete.json")) { throw "$case left unfinished recovery after cleanup failure" }
            Assert-ServiceRecovery $root $null
            $saved = $null
        }
        if ($retained) {
            if (!$saved -or !$failure.Contains($saved.FullName) -or $state.Running) { throw "$case lost recovery location: $failure" }
            if ([IO.File]::ReadAllText("$($saved.FullName)/managed.sqlite") -ne 'database') { throw 'Lost database' }
            if ($failure -notlike '*may be Disabled*rollback.json*start= $r.StartMode*') { throw "Missing recovery instructions: $failure" }
            $recovery = Get-Content "$($saved.FullName)/rollback.json" -Raw | ConvertFrom-Json
            if (!$recovery.WasRunning -or $recovery.StartMode -ne 'delayed-auto' -or $recovery.Files.Count -ne 7) { throw 'Missing recovery manifest' }
            if ($case -eq 'restore' -and [IO.File]::ReadAllText("$root/state.bin") -ne 'key') { throw 'Lost restored key' }
        } elseif ($saved -or !$state.Running -or $state.Read -eq $success -or ($state.Image -ne $original) -ne $success) {
            throw "$case incorrect service state: $failure"
        }
        if ($case -ne 'restore' -and [IO.File]::ReadAllText("$root/state.bin") -ne 'key') { throw "$case lost key" }
        if (!$success -and !$retained) {
            foreach ($file in $files.Keys) {
                if ([IO.File]::ReadAllText("$root/$file") -cne $files[$file]) { throw "$case changed $file" }
            }
            if (Test-Path "$root/managed.sqlite-wal") { throw "$case kept a new sidecar" }
        }
    } finally { Remove-Item -LiteralPath $root -Recurse -Force }
}
$guide = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '../docs-site/src/content/docs/getting-started/service-roles.md'))
if (!$guide.Replace("`r","").Contains((Get-ServiceRecoveryCommands).Replace("`r",""))) { throw 'Recovery commands differ from the guide' }
if (!$guide.Contains((Get-HealthyServiceCommand))) { throw 'Healthy service instructions differ from the guide' }
$null = [scriptblock]::Create((Get-ServiceRecoveryCommands))

# A failed final rename is cleanup only. Exercise the switch and its rollback with a real worker restart stub.
foreach ($fault in @('yes','start')) {
    [void][IO.Directory]::CreateDirectory("$root/Backups")
    try {
        $state = @{ Image=$line; Mode='delayed-auto'; Modes=@(); Read=$true; Running=$true; Stops=0; Changes=0 }
        foreach ($file in $files.Keys) { [IO.File]::WriteAllText("$root/$file",$files[$file]) }
        $vars = @{ params=@{TenantId=$id; AdministratorGroup='Administrators'; EnableRoles=$true}; original=$line; state=$state; fault=$fault; root=$root; preference='High' }
        $failedCleanup = $command.Replace('try { Move-ServiceRecovery $Snapshot ''rollback.started.json'' ''rollback.complete.json'' }', "try { throw 'Access denied' }")
        $failedCleanup = $failedCleanup.Replace('Write-Warning "$Outcome succeeded.', '$state.Warning = "$Outcome succeeded."; Write-Warning "$Outcome succeeded.')
        $errorText = $null
        try { Invoke-InstallerPromptTest $failedCleanup $vars 1 } catch { $errorText = $_.Exception.Message }
        if ($fault -eq 'yes' -and ($errorText -or $state.Warning -ne 'Service change succeeded.')) { throw "Failed to report successful switch: $errorText" }
        if ($fault -eq 'start' -and ($errorText -notlike '*start failed*' -or $errorText -like '*Rollback failed*' -or $state.Warning -ne 'Rollback succeeded.')) { throw "Failed to report successful rollback: $errorText" }
        if (!$state.Running -or $state.Mode -ne 'delayed-auto' -or !(Test-Path "$root/switch-*/rollback.started.json")) { throw 'Cleanup failure prevented startup' }
        [IO.File]::WriteAllText("$root/managed.sqlite",'healthy')
        Assert-ServiceRecovery $root $null
    } finally { Remove-Item -LiteralPath $root -Recurse -Force }
}

# Exit the switch at each mutation without entering its rollback handler.
$pendingPoints = @('Write-ServiceRecovery $snapshot $saved $existing $oldAcl','Set-Acl -LiteralPath $history -AclObject $acl',
    'Set-AccessDeployment $deployment $Administrator $keep ([bool]$ResetAccess)','Set-ServiceImage $image')
foreach ($point in ($pendingPoints + @('Start-ServiceGeneration $snapshot $startMode','Start-CheckedService','Assert-RoleAccess $image $history $registration.Operator'))) {
    [void][IO.Directory]::CreateDirectory("$root/Backups")
    try {
        $state = @{ Image=$line; Mode='delayed-auto'; Modes=@(); Read=$true; Running=$true; Stops=0; Changes=0 }
        foreach ($file in $files.Keys) { [IO.File]::WriteAllText("$root/$file",$files[$file]) }
        $vars = @{ params=@{TenantId=$id; AdministratorGroup='Administrators'; EnableRoles=$true}; original=$line; state=$state; fault='crash'; root=$root; preference='High' }
        Invoke-InstallerPromptTest ($command.Replace("        $point","        $point; return")) $vars 1
        $saved = Get-ChildItem $root -Directory -Filter 'switch-*'
        if ($point -in $pendingPoints) {
            if ($state.Mode -ne 'disabled' -or $state.Running -or !(Test-Path "$($saved.FullName)/rollback.json")) { throw "Unsafe crash at $point" }
        } else {
            if ($state.Mode -ne 'delayed-auto' -or !(Test-Path "$($saved.FullName)/rollback.started.json")) { throw "Stale guard at $point" }
            [IO.File]::WriteAllText("$root/managed.sqlite",'healthy')
            Assert-ServiceRecovery $root $null
        }
    } finally { Remove-Item -LiteralPath $root -Recurse -Force }
}

& {
    $oldData = $env:ProgramData
    $env:ProgramData = $root
    $TenantId = $id
    $data = Join-Path $root "TenuVaultBackup-$id"
    $registration = @{ State='Running'; StartMode='Auto'; PathName=$line }
    function Get-CimInstance { $registration }
    function Remove-Registration { $test.Removed = $true }
    function Remove-ServiceFiles {}
    function Get-TenantServices {}
    function Get-ScheduledTask {}
    function Write-UpdateResult {}
    function Assert-RecoveryActions([bool]$Blocked) {
        # Stop just past the real guard in each caller, before signing checks or setup.
        function Get-UpdateSignature { throw 'Passed guard' }
        function Resolve-OperatorGroupSid { throw 'Passed guard' }
        $EnableRoles = $true
        $Remove = $ResetAccess = $false
        foreach ($action in @('automatic','manual','switch','reinstall')) {
            $registration = if ($action -ne 'reinstall') { @{ State='Running'; StartMode='Auto'; PathName=$line } }
            $UpdateAll = $action -eq 'automatic'
            try {
                if ($action -in @('automatic','manual')) { Invoke-TenantUpdate $id } else { Install-OrRemoveService }
                throw 'Expected a guard result'
            } catch {
                if ($Blocked) {
                    if ($_.Exception.Message -notlike '*Unfinished service recovery*') { throw }
                } elseif ($_.Exception.Message -ne 'Passed guard') { throw }
            }
        }
    }
    function Set-ServiceStartMode($Mode) { $test.Mode = $Mode }
    function Stop-Service { $test.Stopped = $true }
    function Wait-ServiceWorkers {}
    function Start-CheckedService {
        if ($test.Mode -ne 'auto') { throw 'Unexpected start mode' }
        $test.Started = $true
        [IO.File]::WriteAllText("$data/service.key",'only key')
        [IO.File]::WriteAllText("$data/managed.sqlite",'healthy database')
    }
    function Register-UpdateTask { throw 'Should have interrupted before registration' }
    function Assert-RefusedRecovery($Operation,$Expected) {
        try { & $Operation; throw 'Recovery guard did not refuse' }
        catch { if (!$_.Exception.Message.Contains($snapshot) -or $_.Exception.Message -notlike $Expected) { throw } }
    }
    try {
        [void][IO.Directory]::CreateDirectory($data)
        # A loose data ACL is repairable until a manifest is published. A stopped
        # writer can leave a temporary file, but no partially written rollback.json.
        & {
            function Assert-ProtectedPath($Path,[switch]$ServiceData) { if ($ServiceData) { throw 'Loose permissions' } }
            $snapshot = Join-Path $data ('install-' + [Guid]::NewGuid())
            $entries = Save-ServiceData $data $snapshot
            & {
                function Move-ServiceRecovery($Snapshot,$From,$To) {
                    if ($From -ne 'rollback.tmp' -or $To -ne 'rollback.json') { throw 'Unexpected publication' }
                    $saved = [IO.File]::ReadAllText((Join-Path $Snapshot $From)) | ConvertFrom-Json
                    if ($saved.Files.Count -ne 7) { throw 'Incomplete temporary manifest' }
                    throw 'Interrupted before rename'
                }
                try { Write-ServiceRecovery $snapshot $entries $null $null; throw 'Published without rename' }
                catch { if ($_.Exception.Message -ne 'Interrupted before rename') { throw } }
            }
            if (Test-Path "$snapshot/rollback.json") { throw 'Published an interrupted manifest' }
            [IO.File]::WriteAllText("$snapshot/rollback.tmp",'{')
            Assert-RecoveryActions $false
            Move-ServiceRecovery $snapshot 'rollback.tmp' 'rollback.json'
            foreach ($operation in @({ Install-OrRemoveService },{ Invoke-TenantUpdate $id })) {
                try { & $operation; throw 'Read pending recovery with loose permissions' }
                catch { if ($_.Exception.Message -ne 'Loose permissions') { throw } }
            }
            Remove-Item -LiteralPath $snapshot -Recurse -Force
        }
        foreach ($type in @('switch','install')) {
            $test = @{ Removed=$false }
            $snapshot = Join-Path $data ("$type-" + [Guid]::NewGuid())
            $database = Join-Path $data 'managed.sqlite'
            [IO.File]::WriteAllText($database,'original')
            $entries = Save-ServiceData $data $snapshot
            $registration = if ($type -eq 'switch') { @{ State='Running'; StartMode='Auto'; PathName=$line } }
            Write-ServiceRecovery $snapshot $entries $registration @{Sddl='original'}
            [IO.File]::Delete($database)
            $registration = @{ StartMode='Disabled' }
            foreach ($UpdateAll in @($true,$false)) { Assert-RefusedRecovery { Invoke-TenantUpdate $id } '*Unfinished service recovery*' }
            foreach ($ResetAccess in @($true,$false)) {
                $EnableRoles = !$ResetAccess
                Assert-RefusedRecovery { Install-OrRemoveService } '*Unfinished service recovery*'
            }
            $EnableRoles = $false
            $Remove = $true
            $null = Install-OrRemoveService
            if (!$test.Removed -or !(Test-Path "$snapshot/rollback.json")) { throw 'Removal lost pending recovery' }
            $Remove = $false
            $registration = $null
            Assert-RefusedRecovery { Install-OrRemoveService } '*Unfinished service recovery*'
            [IO.File]::WriteAllText($database,'different')
            Assert-RefusedRecovery { Install-OrRemoveService } '*Unfinished service recovery*'
            [IO.File]::WriteAllText($database,'original')
            Assert-ServiceRecovery $data $null
            if (!(Test-Path "$snapshot/rollback.complete.json")) { throw 'Manual recovery did not retire manifest' }
            [IO.File]::WriteAllText($database,'later')
            Assert-ServiceRecovery $data $null
        }
        # Simulate both sides of each atomic move. Files may change as soon as startup is enabled.
        foreach ($type in @('install','switch')) {
            $test = @{ Mode='disabled' }
            $EnableRoles = $false
            $snapshot = Join-Path $data ("$type-" + [Guid]::NewGuid())
            $registration = if ($type -eq 'switch') { @{ State='Running'; StartMode='Auto'; PathName=$line } }
            $entries = Save-ServiceData $data $snapshot
            Write-ServiceRecovery $snapshot $entries $registration @{Sddl='original'}
            [IO.File]::WriteAllText("$data/deployment.json",'changed')
            Assert-RecoveryActions $true
            if ($type -eq 'install') {
                $start = $text.IndexOf('        Start-ServiceGeneration $snapshot auto')
                $end = $text.IndexOf('        Register-UpdateTask',$start)
                # Execute the actual installation tail up to task registration, without catch.
                & ([scriptblock]::Create($text.Substring($start,$end-$start)))
                if (!$test.Started) { throw 'Skipped installation startup' }
            } else {
                Start-ServiceGeneration $snapshot auto
                [IO.File]::WriteAllText("$data/managed.sqlite",'rebooted')
                Assert-RecoveryActions $false
                Start-CheckedService
            }
            Assert-RecoveryActions $false
            if ([IO.File]::ReadAllText("$data/service.key") -ne 'only key') { throw 'Changed the current key' }
            & {
                function Move-ServiceRecovery { throw 'Rename blocked' }
                try { Protect-ServiceRollback $snapshot; throw 'Missing rename failure' }
                catch { if ($_.Exception.Message -ne 'Rename blocked') { throw } }
            }
            if ((Get-ServiceRecoverySteps $snapshot) -like '*Rename-Item*') { throw 'Suggested retiring a nonexistent pending manifest' }
            Assert-RecoveryActions $false
            Protect-ServiceRollback $snapshot
            if (!$test.Stopped -or $test.Mode -ne 'disabled') { throw 'Rearmed without stopping' }
            Assert-RecoveryActions $true
            Restore-ServiceData $entries 3>$null
            & {
                function Move-ServiceRecovery { throw 'Rename blocked' }
                try { Start-ServiceGeneration $snapshot auto; throw 'Ignored blocked startup' }
                catch { if ($_.Exception.Message -ne 'Rename blocked') { throw } }
            }
            if ($test.Mode -ne 'disabled' -or !(Test-Path "$snapshot/rollback.json")) { throw 'Enabled before safely retiring guard' }
            Start-ServiceGeneration $snapshot auto
            [IO.File]::WriteAllText("$data/managed.sqlite",'updated after rollback')
            Assert-RecoveryActions $false
            Start-CheckedService
            Assert-RecoveryActions $false
            $warning = & {
                function Move-ServiceRecovery { throw 'Access denied' }
                Complete-ServiceRecovery $snapshot 'Rollback'
            } 3>&1
            if ($warning -notlike '*Rollback succeeded*rollback.started.json*') { throw 'Missing completion warning' }
            Assert-RecoveryActions $false
            Complete-ServiceRecovery $snapshot 'Rollback'
            Assert-RecoveryActions $false
        }
        $registration = @{ State='Running'; StartMode='Auto'; PathName=$line }
        # A stale manifest from an older installer can be retired without touching live data.
        $snapshot = Join-Path $data ('install-' + [Guid]::NewGuid())
        Write-ServiceRecovery $snapshot (Save-ServiceData $data $snapshot) $null $null
        [IO.File]::WriteAllText("$data/service.key",'newer key')
        & ([scriptblock]::Create((Get-HealthyServiceCommand)))
        Assert-RecoveryActions $false
        if ([IO.File]::ReadAllText("$data/service.key") -ne 'newer key') { throw 'Lost the healthy service key' }

        # Invalid names must never be embedded in administrator commands, even as quoted strings.
        $odd = 'switch-' + [char]0x2019 + ';sample;' + [char]0x2018
        $invalid = Join-Path $data $odd
        [void][IO.Directory]::CreateDirectory($invalid)
        [IO.File]::WriteAllText("$invalid/rollback.json",'{}')
        & {
            function Assert-ProtectedPath($Path,[switch]$ServiceData) { if ($ServiceData) { throw 'Untrusted root' } }
            foreach ($operation in @({ Install-OrRemoveService },{ Invoke-TenantUpdate $id })) {
                try { & $operation; throw 'Read an untrusted root' }
                catch { if ($_.Exception.Message -ne 'Untrusted root') { throw } }
            }
        }
        try { Assert-ServiceRecovery $data $null; throw 'Accepted invalid folder name' }
        catch {
            if ($_.Exception.Message -notlike 'Unexpected recovery folder name*' -or $_.Exception.Message.Contains($odd)) { throw }
        }
        Remove-Item -LiteralPath $invalid -Recurse -Force
        $snapshot = Join-Path $data ('switch-' + [Guid]::NewGuid())
        $null = Save-ServiceData $data $snapshot
        Assert-ServiceRecovery $data $null
        foreach ($broken in @('{','{}','{"Files":[],"WasRunning":false}')) {
            [IO.File]::WriteAllText("$snapshot/rollback.json",$broken)
            Assert-RefusedRecovery { Install-OrRemoveService } '*Damaged recovery manifest*'
        }
    } finally {
        $env:ProgramData = $oldData
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
Write-Output 'PASS switch crash points, recovery after removal, update guards, completed, legacy and damaged snapshots'

# A failed first install has no previous key or database to restore.
try {
    [void][IO.Directory]::CreateDirectory($root)
    $snapshot = Join-Path $root ('install-' + [Guid]::NewGuid())
    $entries = Save-ServiceData $root $snapshot
    foreach ($file in @('service.key','state.bin','managed.sqlite','managed.sqlite-wal','deployment.json')) { [IO.File]::WriteAllText("$root/$file",$file) }
    Restore-ServiceData $entries
    if (Test-Path "$root/deployment.json") { throw 'New deployment survived rollback' }
    foreach ($file in @('service.key','state.bin','managed.sqlite','managed.sqlite-wal')) {
        if ([IO.File]::ReadAllText("$snapshot/$file") -ne $file) { throw "Lost first installation $file" }
    }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
Write-Output 'PASS confirmation, dry run, snapshot integrity, failed switches, reset and recovery'

# Fill the disk at each snapshot copy, failed-generation move and restore move.
& {
    $files = @(Get-ServiceDataFiles)
    function Test-DiskWrite {
        $counter.Step++
        if ($counter.Step -eq $stopAt) { throw [IO.IOException]::new('disk full') }
    }
    function Copy-ServiceFile($Source,$Destination) {
        Test-DiskWrite
        if ($counter.Step -gt $files.Count) { throw 'Unexpected rollback copy' }
        [IO.File]::Copy($Source,$Destination)
    }
    function Move-ServiceFile($Source,$Destination) {
        Test-DiskWrite
        [IO.File]::Move($Source,$Destination)
    }
    for ($stopAt = 1; $stopAt -le 3 * $files.Count; $stopAt++) {
        $counter = @{ Step=0 }
        [void][IO.Directory]::CreateDirectory($root)
        try {
            foreach ($file in $files) { [IO.File]::WriteAllText("$root/$file","old-$file") }
            $started = $false
            try {
                $entries = Save-ServiceData $root (Join-Path $root ('switch-' + [Guid]::NewGuid()))
                foreach ($file in $files) { [IO.File]::WriteAllText("$root/$file","new-$file") }
                $started = $true
                Restore-ServiceData $entries 3>$null
                throw "Missed disk error $stopAt"
            } catch { if ($_.Exception.Message -notlike '*disk full*') { throw } }
            $values = Get-ChildItem -LiteralPath $root -File -Recurse | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }
            foreach ($file in $files) {
                if ($values -notcontains "old-$file" -or ($started -and $values -notcontains "new-$file")) {
                    throw "Lost $file at disk error $stopAt"
                }
            }
        } finally { Remove-Item -LiteralPath $root -Recurse -Force }
    }
}
Write-Output 'PASS full disk at every snapshot copy and rollback move'

# Hold real exclusive handles. Release on the first retry or keep the handle
# until the retry budget expires, without racing a background timer.
& {
    [void][IO.Directory]::CreateDirectory($root)
    $database = Join-Path $root 'managed.sqlite'
    $snapshot = Join-Path $root ('switch-' + [Guid]::NewGuid())
    $saved = Join-Path $snapshot 'managed.sqlite'
    $lock = @{ Retries=0; Release=$true }
    function Start-Sleep([int]$Milliseconds) {
        $lock.Retries++
        if ($Milliseconds -ne 250 -or $lock.Retries -gt 20) { throw 'Unexpected retry budget' }
        if ($lock.Release) { $lock.Handle.Dispose() }
    }
    try {
        [IO.File]::WriteAllText($database,'original')
        $lock.Handle = [IO.File]::Open($database,'Open','ReadWrite','None')
        $entries = Save-ServiceData $root $snapshot
        if ($lock.Retries -ne 1 -or [IO.File]::ReadAllText($saved) -ne 'original') { throw 'Snapshot did not retry' }
        [IO.File]::WriteAllText($database,'changed')
        $lock.Retries = 0
        $lock.Handle = [IO.File]::Open($database,'Open','ReadWrite','None')
        Restore-ServiceData $entries
        if ($lock.Retries -ne 1 -or [IO.File]::ReadAllText($database) -ne 'original') { throw 'Restore did not retry' }
        $snapshot += '-restored'
        $saved = Join-Path $snapshot 'managed.sqlite'
        $entries = Save-ServiceData $root $snapshot
        $lock.Release = $false
        $lock.Handle = [IO.File]::Open($database,'Open','ReadWrite','None')
        foreach ($action in @('save','restore')) {
            $lock.Retries = 0
            $failed = $false
            try {
                if ($action -eq 'save') { Save-ServiceData $root "$snapshot-again" }
                else { Restore-ServiceData $entries }
            } catch [IO.IOException] { $failed = $true }
            if (!$failed -or $lock.Retries -ne 20 -or [IO.File]::ReadAllText($saved) -ne 'original') {
                throw "$action did not fail safely on a persistent lock"
            }
        }
        $lock.Retries = 0
        try { Invoke-ServiceFile { throw [IO.IOException]::new('disk full') }; throw 'Accepted disk failure' }
        catch [IO.IOException] { if ($_.Exception.Message -ne 'disk full' -or $lock.Retries) { throw } }
        foreach ($errorType in @([IO.IOException]::new('replace',0x80070497),[UnauthorizedAccessException]::new('denied'),
            [IO.IOException]::new('renamed',0x80070498),[IO.IOException]::new('renamed',0x80070499))) {
            $lock.Retries = 0
            if ($errorType.Message -ne 'renamed') {
                Invoke-ServiceFile { if (!$lock.Retries) { throw $errorType } }
                if ($lock.Retries -ne 1) { throw 'Transient failure did not retry' }
            }
            $lock.Retries = 0
            try { Invoke-ServiceFile { throw $errorType }; throw 'Accepted permanent failure' }
            catch { if (![object]::ReferenceEquals($_.Exception.GetBaseException(),$errorType)) { throw } }
            $expected = if ($errorType.Message -eq 'renamed') { 0 } else { 20 }
            if ($lock.Retries -ne $expected) { throw "Incorrect retries for $errorType" }
        }
        $warning = & {
            function Remove-Item { Write-Error 'locked' }
            Remove-ServiceSnapshot $snapshot
        } 3>&1
        if (!$warning -or !$warning.ToString().Contains($snapshot) -or $warning -notlike '*service key state*Delete*') {
            throw 'Missing snapshot cleanup warning'
        }
    } finally {
        if ($lock.Handle) { $lock.Handle.Dispose() }
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
Write-Output 'PASS transient and persistent service file locks, immediate disk errors and cleanup warning'
