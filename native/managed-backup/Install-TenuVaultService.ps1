#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [Parameter(Mandatory)][Guid]$TenantId,
    [string]$OperatorGroup,
    [string]$AzureStorageAccount,
    [string]$SecondaryFolder,
    [string]$S3Bucket,
    [string]$S3Region,
    [string]$S3Prefix,
    [string]$S3AccountId,
    [string]$S3KmsKey,
    [string]$AwsProfile,
    [string]$AwsConfigFile,
    [switch]$Update,
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$name = "TenuVaultBackup-$TenantId"
$root = Join-Path $env:ProgramData $name
$source = Join-Path $PSScriptRoot 'TenuVault.Service.exe'
$bin = Join-Path $env:ProgramFiles $name
$exe = Join-Path $bin 'TenuVault.Service.exe'
$existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
if ($existing -and !$existing.PathName.StartsWith(('"{0}" service {1} ' -f $exe,$TenantId),[StringComparison]::OrdinalIgnoreCase)) {throw 'Unexpected service image. Check the installed version.'}
if ($Remove) {
    if (!$existing) { throw "This service is not installed." }
    Stop-Service -Name $name
    & sc.exe delete $name
    if ($LASTEXITCODE) { throw 'Service removal failed.' }
    foreach ($file in @('worker.cjs','TenuVault.Service.exe')) {
        Remove-Item -LiteralPath (Join-Path $bin $file) -Force
    }
    if (!(Get-ChildItem -LiteralPath $bin -Force)) { Remove-Item -LiteralPath $bin }
    Write-Output "Kept encrypted data in $root."
    return
}
if ($Update -and ($PSBoundParameters.Keys | Where-Object { $_ -notin @('TenantId','Update','Verbose','Debug','ErrorAction') })) {
    throw 'Update only replaces binaries. Remove and reinstall to change deployment options.'
}
if ($AwsConfigFile) { $AwsConfigFile = [IO.Path]::GetFullPath($AwsConfigFile) }
if (!$Update -and !$OperatorGroup) { throw 'Specify a trusted Windows operator group.' }
if ($AwsProfile -and $AwsProfile -notmatch '^[A-Za-z0-9._-]{1,128}$') { throw 'Invalid AWS profile.' }
if ($AwsConfigFile -and !$AwsConfigFile.StartsWith($env:ProgramFiles + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Use an administrator-controlled AWS config file under Program Files.' }
if ($AzureStorageAccount -and $AzureStorageAccount -notmatch '^[a-z0-9]{3,24}$') { throw 'Invalid Azure account.' }
if ($SecondaryFolder -and $S3Bucket) { throw 'Choose only one secondary destination.' }
if ($SecondaryFolder -and $SecondaryFolder -notmatch '^(?:[A-Za-z]:\\|\\\\)') { throw 'Choose an absolute secondary folder.' }
if ($S3Bucket -and (!$S3Region -or !$S3Prefix -or !$S3AccountId)) { throw 'Specify the region, prefix and AWS account.' }
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (!(Test-Path $node) -or [int](& $node -p 'parseInt(process.versions.node)') -lt 24) { throw 'Install Node.js 24 or newer under Program Files.' }
if (!$source.StartsWith($env:ProgramFiles + '\', [StringComparison]::OrdinalIgnoreCase) -or !(Test-Path $source) -or !(Test-Path (Join-Path $PSScriptRoot worker.cjs))) { throw 'Run this script from the machine-wide TenuVault installation in Program Files.' }
# The service has an independent lifecycle. Desktop upgrades never overwrite running service files.
if ($Update) {
    if (!$existing) {throw 'The service has not been installed.'}
    $stage = $bin + '.new-' + [Guid]::NewGuid()
    $backup = $bin + '.old-' + [Guid]::NewGuid()
    [void](New-Item $stage -ItemType Directory)
    try {
        Copy-Item -LiteralPath $source,(Join-Path $PSScriptRoot worker.cjs) -Destination $stage
        Stop-Service -Name $name
        try {
            [IO.Directory]::Move($bin,$backup)
            [IO.Directory]::Move($stage,$bin)
            Start-Service -Name $name
        } catch {
            if (Test-Path $backup) {
                if (Test-Path $bin) { [IO.Directory]::Move($bin,$stage) }
                [IO.Directory]::Move($backup,$bin)
            }
            Start-Service -Name $name
            throw
        }
        Remove-Item -LiteralPath $backup -Force -Recurse
    } finally { if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force } }
    return
}
$sid = ([Security.Principal.NTAccount]$OperatorGroup).Translate([Security.Principal.SecurityIdentifier]).Value
if (Get-Service -Name $name -ErrorAction SilentlyContinue) { throw 'Remove the existing service before changing its deployment settings.' }
if (Test-Path $root) {
    $directory = Get-Item -LiteralPath $root -Force
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-Acl -LiteralPath $root).GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-32-544','S-1-5-18')) { throw 'Refusing to reuse an untrusted service data directory.' }
} else {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $admin = [Security.Principal.SecurityIdentifier]'S-1-5-32-544'
    $acl.SetOwner($admin)
    foreach ($principal in @($admin, [Security.Principal.SecurityIdentifier]'S-1-5-18')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    if ($PSVersionTable.PSVersion.Major -ge 7) {
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($root),$acl)
    } else { [void][IO.Directory]::CreateDirectory($root,$acl) }
}
if (Test-Path $bin) { throw 'The target service installation directory already exists.' }
[void](New-Item $bin -ItemType Directory)
Copy-Item -LiteralPath $source -Destination $exe
Copy-Item -LiteralPath (Join-Path $PSScriptRoot worker.cjs) -Destination $bin
$line = '"{0}" service {1} {2}' -f $exe,$TenantId,$sid
# Omit the password for the virtual service account.
$created = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
    Name=$name; DisplayName=$name; PathName=$line; ServiceType=[byte]16; ErrorControl=[byte]1
    StartMode='Automatic'; DesktopInteract=$false; StartName="NT SERVICE\$name"
}
if ($created.ReturnValue -ne 0) { throw "Windows refused service creation ($($created.ReturnValue))." }
try {
    & sc.exe sidtype $name unrestricted | Out-Null
    if ($LASTEXITCODE) { throw 'Could not set service SID.' }
    & icacls.exe $root /grant:r "NT SERVICE\${name}:(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot grant service storage access.' }
    # Grant operators read access only to encrypted local backup files, never to service state.
    $history = Join-Path $root 'Backups'
    if (!(Test-Path -LiteralPath $history)) { [void](New-Item $history -ItemType Directory) }
    if ((Get-Item -LiteralPath $history -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected backup directory.' }
    $historyAcl = Get-Acl -LiteralPath $history
    foreach ($rule in $historyAcl.Access) {
        if (!$rule.IsInherited) { $historyAcl.RemoveAccessRuleSpecific($rule) }
    }
    if (!$AzureStorageAccount) {
        $historyAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    }
    Set-Acl -LiteralPath $history -AclObject $historyAcl
    $target = $null
    if ($SecondaryFolder) { $target = @{ kind='folder'; root=$SecondaryFolder } }
    if ($S3Bucket) { $target = @{ kind='s3'; region=$S3Region; bucket=$S3Bucket; prefix=$S3Prefix; owner=$S3AccountId; kmsKey=$S3KmsKey } }
    $config = @{ account=$AzureStorageAccount; secondary=$target; awsProfile=$AwsProfile; awsConfigFile=$AwsConfigFile } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $root 'deployment.json'),$config)
    & sc.exe failure $name reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null
    Start-Service -Name $name
} catch {
    & sc.exe delete $name | Out-Null
    Remove-Item -LiteralPath $exe,(Join-Path $bin worker.cjs) -Force
    Remove-Item -LiteralPath $bin
    throw
}
Write-Output "Started $name. Open Storage and recovery in TenuVault to finish enrollment."
