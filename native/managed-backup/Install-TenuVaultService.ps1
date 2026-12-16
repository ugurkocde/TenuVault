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
$existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
# Keep the path outside the desktop installer's process path prefix.
$bin = Join-Path $env:ProgramFiles "Managed $name"
$legacy = Join-Path $env:ProgramFiles $name
if (($existing -and $existing.PathName.StartsWith(('"'+$legacy+'\'),[StringComparison]::OrdinalIgnoreCase)) -or
    (!$existing -and $Remove -and !(Test-Path -LiteralPath $bin) -and (Test-Path -LiteralPath $legacy))) { $bin = $legacy }
$exe = Join-Path $bin 'TenuVault.Service.exe'
if ($existing -and !$existing.PathName.StartsWith(('"{0}" service {1} ' -f $exe,$TenantId),[StringComparison]::OrdinalIgnoreCase)) {throw 'Unexpected service image. Check the installed version.'}
if ((Test-Path -LiteralPath $bin) -and ((Get-Item -LiteralPath $bin -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Unexpected service directory.'
}
function Remove-ServiceFiles {
    if (!(Test-Path -LiteralPath $bin)) { return }
    foreach ($file in @('worker.cjs','TenuVault.Service.exe','app')) {
        $path = Join-Path $bin $file
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
    }
    if (!(Get-ChildItem -LiteralPath $bin -Force)) { Remove-Item -LiteralPath $bin }
}
function Remove-Registration {
    Stop-Service -Name $name
    & sc.exe delete $name | Out-Null
    if ($LASTEXITCODE) { throw 'Service removal failed.' }
}
if ($Update -and ($PSBoundParameters.Keys | Where-Object { $_ -notin (@('TenantId','Update') +
        [System.Management.Automation.Cmdlet]::CommonParameters + [System.Management.Automation.Cmdlet]::OptionalCommonParameters) })) {
    throw 'Update only replaces binaries. Remove and reinstall to change deployment options.'
}
if ($Remove) {
    if ($existing) { Remove-Registration }
    Remove-ServiceFiles
    Write-Output "Kept encrypted data in $root."
    return
}
if ($AwsConfigFile) { $AwsConfigFile = [IO.Path]::GetFullPath($AwsConfigFile) }
if (!$Update -and !$OperatorGroup) { throw 'Specify a trusted Windows operator group.' }
if ($AwsProfile -and $AwsProfile -notmatch '^[A-Za-z0-9._-]{1,128}$') { throw 'Invalid AWS profile.' }
if ($AwsConfigFile -and !$AwsConfigFile.StartsWith($env:ProgramFiles + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Use an administrator-controlled AWS config file under Program Files.' }
if ($AzureStorageAccount -and $AzureStorageAccount -notmatch '^[a-z0-9]{3,24}$') { throw 'Invalid Azure account.' }
if ($SecondaryFolder -and $S3Bucket) { throw 'Choose only one secondary destination.' }
if ($SecondaryFolder -and $SecondaryFolder -notmatch '^(?:[A-Za-z]:\\|\\\\)') { throw 'Choose an absolute secondary folder.' }
if ($S3Bucket -and (!$S3Region -or !$S3Prefix -or !$S3AccountId)) { throw 'Specify the region, prefix and AWS account.' }
$install = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if (!$install.StartsWith($env:ProgramFiles + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $PSScriptRoot -ne (Join-Path $install 'resources\managed') -or !(Test-Path -LiteralPath $source) -or
    !(Test-Path -LiteralPath (Join-Path $install 'TenuVault.exe')) -or !(Test-Path -LiteralPath (Join-Path $install 'resources\app.asar'))) {
    throw 'Run this script from the machine-wide TenuVault installation in Program Files.'
}
function Copy-ServiceFiles([string]$Destination) {
    Copy-Item -LiteralPath $source -Destination $Destination
    $app = Join-Path $Destination 'app'
    [void](New-Item $app -ItemType Directory)
    # Copy the installed, fused executable and its matching runtime, resources and integrity-bound archive.
    Get-ChildItem -LiteralPath $install -File | Where-Object {
        $_.Name -eq 'TenuVault.exe' -or $_.Extension -in @('.dll','.pak','.dat','.bin','.json')
    } | Copy-Item -Destination $app
    foreach ($directory in @('locales','resources')) {
        Copy-Item -LiteralPath (Join-Path $install $directory) -Destination $app -Recurse
    }
}
function Start-CheckedService {
    # OnStart returns only after the listener and Electron worker have passed the pipe handshake.
    Start-Service -Name $name
    (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
}
if ($Update) {
    if (!$existing) {throw 'The service has not been installed.'}
    $stage = $bin + '.new-' + [Guid]::NewGuid()
    $backup = $bin + '.old-' + [Guid]::NewGuid()
    [void](New-Item $stage -ItemType Directory)
    try {
        Copy-ServiceFiles $stage
        Stop-Service -Name $name
        try {
            [IO.Directory]::Move($bin,$backup)
            [IO.Directory]::Move($stage,$bin)
            Start-CheckedService
        } catch {
            Stop-Service -Name $name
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
if (Test-Path -LiteralPath $bin) { throw 'The target service installation directory already exists.' }
[void](New-Item $bin -ItemType Directory)
$registered = $false
try {
    Copy-ServiceFiles $bin
    $line = '"{0}" service {1} {2}' -f $exe,$TenantId,$sid
    # Omit the password for the virtual service account.
    $created = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
        Name=$name; DisplayName=$name; PathName=$line; ServiceType=[byte]16; ErrorControl=[byte]1
        StartMode='Automatic'; DesktopInteract=$false; StartName="NT SERVICE\$name"
    }
    if ($created.ReturnValue -ne 0) { throw "Windows refused service creation ($($created.ReturnValue))." }
    $registered = $true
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
    Start-CheckedService
} catch {
    if ($registered) { Remove-Registration }
    Remove-ServiceFiles
    throw
}
Write-Output "Started $name. Open Storage and recovery in TenuVault to finish enrollment."
