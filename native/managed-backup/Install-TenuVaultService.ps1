#Requires -RunAsAdministrator
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High')]
param(
    [Parameter(Mandatory, ParameterSetName='Tenant')][Guid]$TenantId,
    [Parameter(Mandatory, ParameterSetName='Automatic')][switch]$UpdateAll,
    [Parameter(ParameterSetName='Tenant')][switch]$EnableRoles,
    [Parameter(ParameterSetName='Tenant')][string]$AdministratorGroup,
    [Parameter(ParameterSetName='Tenant')][switch]$KeepOperatorAccess,
    [Parameter(ParameterSetName='Tenant')][switch]$ResetAccess,
    [string]$OperatorGroup,
    [string]$AzureStorageAccount,
    [string]$SecondaryFolder,
    [string]$AdditionalFolder,
    [string]$S3Bucket,
    [string]$S3Region,
    [string]$S3Prefix,
    [string]$S3AccountId,
    [string]$S3KmsKey,
    [ValidateSet("json", "encrypted")][string]$S3Format = "encrypted",
    [string]$AwsProfile,
    [string]$AwsConfigFile,
    [Parameter(ParameterSetName='Tenant')][switch]$Update,
    [Parameter(ParameterSetName='Tenant')][switch]$Remove
)
$ErrorActionPreference = 'Stop'
# Load modules only from this PowerShell's own directory and the machine path. A PSModulePath inherited
# from another PowerShell edition breaks built-in cmdlets, and user module folders must not load as SYSTEM.
if (!$WhatIfPreference) { $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine') }
if ($Update -and ($PSBoundParameters.Keys | Where-Object { $_ -notin (@('TenantId','Update') +
        [System.Management.Automation.Cmdlet]::CommonParameters + [System.Management.Automation.Cmdlet]::OptionalCommonParameters) })) {
    throw 'Update only replaces binaries. Remove and reinstall to change deployment options.'
}

if (($EnableRoles -and $ResetAccess) -or ($KeepOperatorAccess -and !$EnableRoles) -or
    (($EnableRoles -or $ResetAccess) -ne [bool]$AdministratorGroup) -or ($Remove -and ($EnableRoles -or $ResetAccess))) {
    throw 'Choose -EnableRoles or -ResetAccess with -AdministratorGroup. Only -EnableRoles accepts -KeepOperatorAccess.'
}
$deploymentArguments = @($PSBoundParameters.Keys | Where-Object { $_ -in @('OperatorGroup','AzureStorageAccount','SecondaryFolder','AdditionalFolder','S3Bucket','S3Region','S3Prefix','S3AccountId','S3KmsKey','S3Format','AwsProfile','AwsConfigFile') })
if (($UpdateAll -or $Remove) -and $deploymentArguments.Count) { throw 'Change deployment options only during installation.' }
if ($EnableRoles -and $OperatorGroup) { throw 'Specify only the administrator group when installing with roles.' }
$programFiles = [Environment]::GetFolderPath('ProgramFiles')
$taskName = 'TenuVault Backup Service Updates'
$source = Join-Path $PSScriptRoot 'TenuVault.Service.exe'
$install = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
function Get-TenantServices {
    Get-CimInstance Win32_Service -Filter "Name LIKE 'TenuVaultBackup-%'" | Where-Object {
        $_.Name -match '^TenuVaultBackup-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$'
    }
}
function Assert-ProtectedPath([string]$Path, [switch]$ServiceData) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in the installation.' }
    $acl = Get-Acl -LiteralPath $Path
    # Administrators, LocalSystem and TrustedInstaller. Ignore inherit-only creator rules.
    $trusted = @('S-1-5-32-544','S-1-5-18','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $write = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($ServiceData) {
        $location = $Path -replace '[\x00-\x1f\x7f]', '?'
        $repair = "Before reading pending recovery data, verify the snapshot and restore ownership by Administrators or SYSTEM. Disable inheritance and restrict write access to Administrators, SYSTEM and the tenant service, then retry."
        if ($owner -notin @('S-1-5-32-544','S-1-5-18')) { throw "Unexpected owner $owner on $location. $repair" }
        # The service SID can retain Modify after removal. showsid also works without registration.
        $sid = (& sc.exe showsid $item.Name | Out-String) -match 'S-1-5-80-(?:[0-9]+-){4}[0-9]+'
        if ($LASTEXITCODE -or !$sid) { throw "Cannot verify the service identity on $location (owner $owner). $repair" }
        $trusted = @('S-1-5-32-544','S-1-5-18',$Matches[0])
    } elseif ($owner -notin $trusted) {
        throw 'The installation must be owned by administrators or Windows.'
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $write) -and
            !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            $rule.IdentityReference.Value -notin $trusted) {
            if ($ServiceData) { throw "Unexpected write access for $($rule.IdentityReference.Value) on $location. $repair" }
            throw 'The installation must be administrator-controlled.'
        }
    }
    if ($ServiceData -and !$acl.AreAccessRulesProtected) { throw "Inherited permissions on $location (owner $owner). $repair" }
}
function Reset-ServiceContents([string]$Path, [Security.Principal.SecurityIdentifier]$Owner) {
    # Reset each child before descending. Existing files can have their own owner and explicit rules.
    foreach ($item in Get-ChildItem -LiteralPath $Path -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in the service data directory.' }
        $access = Get-Acl -LiteralPath $item.FullName
        $access.SetOwner($Owner)
        $access.SetAccessRuleProtection($false, $false)
        foreach ($rule in $access.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) {
            $access.RemoveAccessRuleSpecific($rule)
        }
        Set-Acl -LiteralPath $item.FullName -AclObject $access
        if ($item.PSIsContainer) { Reset-ServiceContents $item.FullName $Owner }
    }
}
function Resolve-OperatorGroupSid([string]$Group) {
    # English built-in names from setup instructions are localized on Windows.
    $known = @{
        'Administrators' = 'S-1-5-32-544'
        'BUILTIN\Administrators' = 'S-1-5-32-544'
        'Users' = 'S-1-5-32-545'
        'BUILTIN\Users' = 'S-1-5-32-545'
        'Everyone' = 'S-1-1-0'
        'Authenticated Users' = 'S-1-5-11'
        'NT AUTHORITY\Authenticated Users' = 'S-1-5-11'
    }
    if ($known.ContainsKey($Group)) { return $known[$Group] }
    try {
        return ([Security.Principal.NTAccount]$Group).Translate([Security.Principal.SecurityIdentifier]).Value
    } catch {
        throw "Windows could not resolve '$Group'. Enter the group name as Windows shows it, including the domain if needed."
    }
}
function Assert-OperatorGroup([string]$Sid) {
    if ($Sid -eq 'S-1-5-32-544') { return }
    # Custom account SIDs also identify individual users. Require a group for the resolved SID.
    if ($Sid -notmatch '^S-1-5-21-\d+-\d+-\d+-(\d+)$' -or [long]$Matches[1] -lt 1000 -or
        !(Get-CimInstance Win32_Group -Filter "SID='$Sid'")) {
        throw 'Choose a dedicated Windows operator group. Members can export the service recovery key.'
    }
}
function Assert-InstallPath {
    if (!$install.StartsWith($programFiles + '\', [StringComparison]::OrdinalIgnoreCase) -or
        $install.Contains('%') -or $PSScriptRoot -ne (Join-Path $install 'resources\managed')) {
        throw 'Run this script from the machine-wide TenuVault installation in Program Files.'
    }
    # The task runs this exact file as SYSTEM. Check each ancestor, including custom install directories.
    for ($path = $PSCommandPath; $path -ne $programFiles; $path = Split-Path $path -Parent) {
        Assert-ProtectedPath $path
    }
}
function Register-UpdateTask {
    $shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    # Windows client defaults to Restricted if no policy is configured. Preserve explicit machine policies.
    $policy = if ((Get-ExecutionPolicy -Scope LocalMachine) -eq 'Undefined') { '-ExecutionPolicy RemoteSigned ' } else { '' }
    $arguments = '-NoProfile -NonInteractive {0}-File "{1}" -UpdateAll' -f $policy,$PSCommandPath
    $action = New-ScheduledTaskAction -Execute $shell -Argument $arguments
    $boot = New-ScheduledTaskTrigger -AtStartup
    $repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddHours(4) -RepetitionInterval (New-TimeSpan -Hours 4)
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskPath '\' -TaskName $taskName -User 'SYSTEM' -RunLevel Highest -Trigger @($boot,$repeat) `
        -Action $action -Settings $settings -Force | Out-Null
}
function Get-AppCore([string]$Path) {
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    if (!$info.ProductVersion) { throw 'Missing app version.' }
    return [version]::new($info.ProductMajorPart,$info.ProductMinorPart,$info.ProductBuildPart)
}
function Get-VersionParts([string]$Value) {
    # Build metadata has no precedence. Numeric prerelease identifiers cannot have leading zeros.
    if ($Value -cnotmatch '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z') {
        throw 'Invalid service version.'
    }
    $core = @($Matches[1],$Matches[2],$Matches[3])
    $pre = @()
    if ($Matches[4]) {
        $pre = $Matches[4].Split('.')
        if ($pre -match '^0[0-9]+$') { throw 'Invalid numeric prerelease identifier.' }
    }
    return @{ Core=$core; Pre=$pre }
}
function Compare-AppVersion([string]$Left, [string]$Right) {
    $a = Get-VersionParts $Left
    $b = Get-VersionParts $Right
    $leftParts = $a.Core + $a.Pre
    $rightParts = $b.Core + $b.Pre
    for ($i = 0; $i -lt [Math]::Min($leftParts.Length,$rightParts.Length); $i++) {
        $x = $leftParts[$i]
        $y = $rightParts[$i]
        $numericX = $x -match '^[0-9]+$'
        $numericY = $y -match '^[0-9]+$'
        if ($numericX -ne $numericY) { if ($numericX) { return -1 } else { return 1 } }
        # Compare digit counts before ordinal text so even long nightly timestamps stay exact.
        if ($numericX -and $x.Length -ne $y.Length) { return $x.Length - $y.Length }
        $order = [string]::CompareOrdinal($x,$y)
        if ($order) { return $order }
    }
    # Stable outranks every prerelease of its core. Otherwise a longer equal prefix wins.
    if (!$a.Pre.Length -or !$b.Pre.Length) { return $b.Pre.Length - $a.Pre.Length }
    return $a.Pre.Length - $b.Pre.Length
}
# Run the signature provider out of process so a stalled trust check can be stopped.
function Get-UpdateSignature([string]$LiteralPath, [int]$TimeoutMs = 600000) {
    $command = {
        $ErrorActionPreference = 'Stop'
        # A new SYSTEM profile may still need to retrieve signing certificates.
        # Both attempts share the same process deadline.
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;

public static class UpdateTrust {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    class FileInfo {
        public uint size = (uint)Marshal.SizeOf(typeof(FileInfo));
        public string path;
        public IntPtr handle, subject;
    }
    [StructLayout(LayoutKind.Sequential)]
    class TrustData {
        public uint size = (uint)Marshal.SizeOf(typeof(TrustData));
        public IntPtr policy, client;
        public uint ui = 2, revoke = 0, choice = 1; // NONE, REVOKE_NONE, CHOICE_FILE
        public IntPtr file;
        public uint action = 1; // WTD_STATEACTION_VERIFY
        public IntPtr state, url;
        public uint flags = 0x1000, context; // WTD_CACHE_ONLY_URL_RETRIEVAL
        public IntPtr settings;
    }
    [DllImport("wintrust.dll", ExactSpelling = true)]
    static extern int WinVerifyTrust(IntPtr window, ref Guid policy, [In, Out] TrustData data);
    [DllImport("wintrust.dll")]
    static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);
    [DllImport("wintrust.dll")]
    static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr data, uint index, bool counter, uint counterIndex);
    [DllImport("wintrust.dll")]
    static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, uint index);

    public static string Verify(string path, bool cacheOnly) {
        Guid policy = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        FileInfo file = new FileInfo { path = path };
        TrustData data = new TrustData();
        if (!cacheOnly) data.flags = 0x10; // WTD_REVOCATION_CHECK_NONE
        data.file = Marshal.AllocHGlobal(Marshal.SizeOf(file));
        Marshal.StructureToPtr(file, data.file, false);
        try {
            if (WinVerifyTrust(new IntPtr(-1), ref policy, data) != 0 || data.state == IntPtr.Zero) return null;
            // Read the leaf from the verified chain, including for multi-signed files.
            IntPtr provider = WTHelperProvDataFromStateData(data.state);
            if (provider == IntPtr.Zero) return null;
            IntPtr signer = WTHelperGetProvSignerFromChain(provider, 0, false, 0);
            if (signer == IntPtr.Zero) return null;
            IntPtr cert = WTHelperGetProvCertFromChain(signer, 0);
            if (cert == IntPtr.Zero) return null;
            // CRYPT_PROVIDER_CERT starts with cbStruct followed by the aligned pCert.
            using (var leaf = new X509Certificate2(Marshal.ReadIntPtr(cert, IntPtr.Size))) return leaf.Subject;
        } finally {
            data.action = 2; // WTD_STATEACTION_CLOSE
            WinVerifyTrust(new IntPtr(-1), ref policy, data);
            Marshal.DestroyStructure(data.file, typeof(FileInfo));
            Marshal.FreeHGlobal(data.file);
        }
    }
}
'@
        $subject = [UpdateTrust]::Verify($env:TV_SIGNATURE_PATH, $true)
        if (!$subject) { $subject = [UpdateTrust]::Verify($env:TV_SIGNATURE_PATH, $false) }
        $result = if ($subject) { @{ Status='Valid'; SignerCertificate=@{ Subject=$subject } } }
                  else { @{ Status='Invalid'; SignerCertificate=$null } }
        [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Compress))))
    }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command.ToString()))
    $shell = if ($PSVersionTable.PSEdition -eq 'Desktop') { 'powershell.exe' } elseif ($IsWindows) { 'pwsh.exe' } else { 'pwsh' }
    $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME $shell), "-NoProfile -NonInteractive -EncodedCommand $encoded")
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.EnvironmentVariables['TV_SIGNATURE_PATH'] = $LiteralPath
    $check = [Diagnostics.Process]::Start($info)
    try {
        $output = $check.StandardOutput.ReadToEndAsync()
        if (!$check.WaitForExit($TimeoutMs)) {
            if (!$check.HasExited) { $check.Kill() }
            throw [TimeoutException]::new('Service update signature check timed out. Retry the update.')
        }
        if ($check.ExitCode -ne 0) { throw 'Service update signature check failed.' }
        return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($output.Result)) | ConvertFrom-Json
    } finally { $check.Dispose() }
}
function Get-AppVersion([string]$AppPath, [string]$ServicePath, $Publisher) {
    Assert-ProtectedPath $ServicePath
    Assert-SamePublisher $Publisher (Get-UpdateSignature -LiteralPath $ServicePath)
    # Even the first nightlies embed the full version in the host's handshake constant.
    # Loading bytes avoids locking the image during the swap or reusing an older assembly by name.
    $assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($ServicePath))
    $handshake = $assembly.GetType('BuildInfo',$true).GetField('Handshake').GetRawConstantValue()
    if ($handshake -cnotmatch '\ATVS1 ([^ ]+) [0-9]+ [0-9]+\z') { throw 'Invalid service handshake.' }
    $full = $Matches[1]
    $parts = Get-VersionParts $full
    if (($parts.Core -join '.') -cne [string](Get-AppCore $AppPath)) { throw 'Service and desktop versions disagree.' }
    return $full
}
function Assert-SamePublisher($Current, $Candidate) {
    # Timestamped releases can have different short-lived certificates for the same publisher.
    if ($Current.Status -ne 'Valid' -or $Candidate.Status -ne 'Valid' -or
        !$Current.SignerCertificate.Subject -or !$Candidate.SignerCertificate.Subject) {
        throw 'The service update signature is invalid.'
    }
    if (![string]::Equals($Current.SignerCertificate.Subject,$Candidate.SignerCertificate.Subject,[StringComparison]::Ordinal)) {
        throw 'The service update publisher does not match the installed publisher.'
    }
}
function Write-UpdateResult([string]$Result, [string]$Reason) {
    $record = @{ time=$attempt; version=[string]$version; result=$Result }
    if ($Reason) { $record.reason = $Reason }
    [IO.File]::WriteAllText((Join-Path $bin 'update.json'),($record | ConvertTo-Json -Compress))
}
function Get-ServiceDirectory {
    # Keep the path outside the desktop installer's process path prefix.
    $bin = Join-Path $programFiles "Managed $name"
    $legacy = Join-Path $programFiles $name
    if (($existing -and $existing.PathName.StartsWith(('"'+$legacy+'\'),[StringComparison]::OrdinalIgnoreCase)) -or
        (!$existing -and $Remove -and !(Test-Path -LiteralPath $bin) -and (Test-Path -LiteralPath $legacy))) { $bin = $legacy }
    $exe = Join-Path $bin 'TenuVault.Service.exe'
    if ($existing -and !$existing.PathName.StartsWith(('"{0}" service {1} ' -f $exe,$TenantId),[StringComparison]::OrdinalIgnoreCase)) {throw 'Unexpected service image. Check the installed version.'}
    if ((Test-Path -LiteralPath $bin) -and ((Get-Item -LiteralPath $bin -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected service directory.'
    }
    return $bin
}
function Remove-ServiceFiles {
    if (!(Test-Path -LiteralPath $bin)) { return }
    # Older workers can leave Chromium processes behind. Match only this tenant's image.
    $image = Join-Path $bin 'app\TenuVault.exe'
    foreach ($worker in [Diagnostics.Process]::GetProcessesByName('TenuVault')) {
        try {
            if (![string]::Equals($worker.Path,$image,[StringComparison]::OrdinalIgnoreCase)) { continue }
            if (!$worker.HasExited) { $worker.Kill() }
            if (!$worker.WaitForExit(10000)) { throw 'Timed out stopping a service worker.' }
        } catch [InvalidOperationException] {
            if (!$worker.HasExited) { throw }
        } finally { $worker.Dispose() }
    }
    foreach ($file in @('worker.cjs','TenuVault.Service.exe','app','update.json')) {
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
function Copy-ServiceFiles([string]$Destination) {
    if (!(Test-Path -LiteralPath (Join-Path $install 'TenuVault.exe') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $install 'resources\app.asar') -PathType Leaf)) { throw 'Missing desktop application.' }
    Assert-ProtectedPath $source
    Copy-Item -LiteralPath $source -Destination $Destination
    $app = Join-Path $Destination 'app'
    [void](New-Item $app -ItemType Directory)
    # Copy the installed, fused executable and its matching runtime, resources and integrity-bound archive.
    Get-ChildItem -LiteralPath $install -File | Where-Object {
        $_.Name -eq 'TenuVault.exe' -or $_.Extension -in @('.dll','.pak','.dat','.bin','.json')
    } | ForEach-Object {
        Assert-ProtectedPath $_.FullName
        Copy-Item -LiteralPath $_.FullName -Destination $app
    }
    foreach ($directory in @('locales','resources')) {
        $folder = Join-Path $install $directory
        Assert-ProtectedPath $folder
        Get-ChildItem -LiteralPath $folder -Recurse -Force | ForEach-Object { Assert-ProtectedPath $_.FullName }
        Copy-Item -LiteralPath $folder -Destination $app -Recurse
    }
}
function Start-CheckedService {
    # OnStart returns only after the listener and Electron worker have passed the pipe handshake.
    Start-Service -Name $name
    (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
}
function Move-ServiceDirectory([string]$From, [string]$To) {
    # SCM can report Stopped just before the worker releases its last file handle.
    for ($retry = 0; ; $retry++) {
        try { [IO.Directory]::Move($From,$To); return }
        catch [IO.IOException], [UnauthorizedAccessException] {
            if ($retry -ge 20) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}
function Update-ServiceFiles {
    $stage = $bin + '.new-' + [Guid]::NewGuid()
    $backup = $bin + '.old-' + [Guid]::NewGuid()
    [void](New-Item $stage -ItemType Directory)
    try {
        Copy-ServiceFiles $stage
        $staged = Join-Path $stage 'app\TenuVault.exe'
        Assert-SamePublisher $publisher (Get-UpdateSignature -LiteralPath $staged)
        foreach ($file in @((Join-Path $stage 'TenuVault.Service.exe'),(Join-Path $stage 'app\resources\managed\TenuVault.Service.exe'))) {
            if ((Get-AppVersion $staged $file $publisher) -cne $version) { throw 'The desktop changed while staging.' }
        }
        Stop-Service -Name $name
        try {
            Move-ServiceDirectory $bin $backup
            Move-ServiceDirectory $stage $bin
            Start-CheckedService
        } catch {
            $failure = $_
            try {
                Stop-Service -Name $name
                if (Test-Path -LiteralPath $backup) {
                    if (Test-Path -LiteralPath $bin) { Move-ServiceDirectory $bin $stage }
                    Move-ServiceDirectory $backup $bin
                }
                Start-CheckedService
            } catch { throw "$failure Update rollback failed. Check $bin and $backup. $_" }
            throw
        }
        try { Remove-Item -LiteralPath $backup -Force -Recurse }
        catch { Write-Warning "Updated the service but could not remove $backup. $_" }
    } finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force } }
}

function Invoke-TenantUpdate([Guid]$TenantId) {
    $name = "TenuVaultBackup-$TenantId"
    $existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if (!$existing) { throw 'The service has not been installed.' }
    $bin = Get-ServiceDirectory
    Assert-ProtectedPath $bin
    $attempt = [DateTime]::UtcNow.ToString('o')
    $version = $null
    try {
        Assert-ServiceRecovery (Join-Path $env:ProgramData $name) $existing
        $candidate = Join-Path $install 'TenuVault.exe'
        Assert-ProtectedPath $candidate
        $publisher = Get-UpdateSignature -LiteralPath $candidate
        if ($UpdateAll) {
            $current = Join-Path $bin 'app\TenuVault.exe'
            Assert-ProtectedPath (Join-Path $bin 'app')
            Assert-ProtectedPath $current
            $installedPublisher = Get-UpdateSignature -LiteralPath $current
            Assert-SamePublisher $installedPublisher $publisher
            $installed = Get-AppVersion $current (Join-Path $bin 'TenuVault.Service.exe') $installedPublisher
        }
        $version = Get-AppVersion $candidate $source $publisher
        if ($UpdateAll -and (Compare-AppVersion $version $installed) -le 0) { return }
        Update-ServiceFiles
    } catch {
        try { Write-UpdateResult 'failed' $_.Exception.Message }
        catch { Write-Warning "Could not record update failure. $_" }
        throw
    }
    Write-UpdateResult 'updated'
}
function Get-AccessRegistration([string]$Image) {
    if ($Image -cnotmatch '^(?<base>"[^"]+" service [a-f0-9-]{36} (?<sid>S-1-[0-9-]+))(?<roles> roles)?\z') {
        throw 'Unexpected service registration.'
    }
    return @{ Operator=$Matches.sid; Roles=[bool]$Matches.roles; Base=$Matches.base }
}
function Assert-DatabaseMode([string]$Root, [bool]$Roles) {
    $file = Join-Path $Root 'managed.sqlite'
    if (!(Test-Path -LiteralPath $file)) { return }
    $stream = [IO.File]::OpenRead($file)
    try {
        $header = [byte[]]::new(64)
        if ($stream.Read($header,0,64) -ne 64 -or [Text.Encoding]::ASCII.GetString($header,0,16) -cne "SQLite format 3`0") {
            throw 'Cannot determine the saved service database version.'
        }
        if ($header[60] -or $header[61] -or $header[62] -or $header[63] -gt 5) { throw 'Unsupported service database.' }
        $savedRoles = $header[63] -in @(3,5)
        if (!$Roles -and ($savedRoles -or
            (Test-Path -LiteralPath "$file-wal") -or (Test-Path -LiteralPath "$file-journal"))) {
            throw 'Saved access data requires -EnableRoles and -AdministratorGroup.'
        }
    } finally { $stream.Dispose() }
    return $savedRoles
}
function Set-ServiceImage([string]$Image) {
    $result = Invoke-CimMethod -InputObject (Get-CimInstance Win32_Service -Filter "Name='$name'") -MethodName Change -Arguments @{PathName=$Image}
    if ($null -eq $result -or $result.ReturnValue -ne 0) { throw 'Windows refused the service registration change.' }
}
function Set-AccessDeployment([string]$Path, [string]$Administrator, [string]$Operator, [bool]$Reset) {
    $config = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
    $access = @{ administrator=$Administrator; actor=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    if ($Operator) { $access.operator = $Operator }
    if ($Reset) { $access.resetId = [Guid]::NewGuid().ToString() }
    $config | Add-Member -NotePropertyName access -NotePropertyValue $access -Force
    [IO.File]::WriteAllText($Path,($config | ConvertTo-Json -Compress -Depth 10))
}
function Wait-ServiceWorkers([string]$Directory) {
    $image = Join-Path $Directory 'app\TenuVault.exe'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    foreach ($worker in [Diagnostics.Process]::GetProcessesByName('TenuVault')) {
        try {
            if (![string]::Equals($worker.Path,$image,[StringComparison]::OrdinalIgnoreCase)) { continue }
            if (!$worker.WaitForExit([Math]::Max(0,10000 - [int]$clock.ElapsedMilliseconds))) {
                throw "Timed out waiting for $image to exit."
            }
        } catch [InvalidOperationException] {
            if (!$worker.HasExited) { throw }
        } finally { $worker.Dispose() }
    }
}
function Invoke-ServiceFile([scriptblock]$Operation) {
    for ($retry = 0; ; $retry++) {
        try { & $Operation; return }
        catch [IO.IOException], [UnauthorizedAccessException] {
            # Sharing, locking, delete-pending and ERROR_UNABLE_TO_REMOVE_REPLACED.
            # Do not retry 1176/1177: Replace may already have renamed files.
            $cause = $_.Exception.GetBaseException()
            $transient = $cause -is [UnauthorizedAccessException] -or
                $cause.HResult -in @(0x80070020,0x80070021,0x80070497) -or
                ([Environment]::OSVersion.Platform -ne 'Win32NT' -and $cause.HResult -in @(11,35))
            if (!$transient -or $retry -ge 20) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
}
function Get-ServiceFileHash([string]$Path) {
    # Open directly so the original sharing error reaches the retry loop.
    Invoke-ServiceFile {
        $stream = [IO.File]::OpenRead($Path)
        try { (Get-FileHash -InputStream $stream -Algorithm SHA256 -ErrorAction Stop).Hash }
        finally { $stream.Dispose() }
    }
}
function Copy-ServiceFile([string]$LiteralPath, [string]$Destination, [switch]$Force) {
    [IO.File]::Copy($LiteralPath,$Destination,[bool]$Force)
}
function Remove-ServiceSnapshot([string]$Snapshot) {
    try { Remove-Item -LiteralPath $Snapshot -Recurse -Force -ErrorAction Stop }
    catch { Write-Warning "Could not remove $Snapshot. It holds service key state. Delete this folder after resolving the cleanup error. $_" -WarningAction Continue }
}
function Assert-ServiceCopy($Entry, [string]$Path) {
    if ((Get-Item -LiteralPath $Path -Force).Length -ne $Entry.Length -or
        (Get-ServiceFileHash $Path) -cne $Entry.Hash) {
        throw "Service file verification failed for $Path."
    }
}
function Get-ServiceDataFiles {
    'deployment.json','service.key','state.bin','managed.sqlite','managed.sqlite-wal','managed.sqlite-shm','managed.sqlite-journal'
}
function Assert-SnapshotSpace([string]$Root) {
    # Allow for sidecar growth and filesystem metadata while the worker stops.
    $required = 64MB
    foreach ($file in Get-ServiceDataFiles) {
        $path = Join-Path $Root $file
        if (Test-Path -LiteralPath $path) { $required += (Get-Item -LiteralPath $path -Force).Length }
    }
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($Root)).AvailableFreeSpace -lt $required) {
        throw "Free at least $required bytes on the service data volume before continuing."
    }
}
function Move-ServiceFile([string]$Source, [string]$Destination) {
    # Both directories are children of the same protected service data root.
    [IO.File]::Move($Source,$Destination)
}
function Save-ServiceData([string]$Root, [string]$Snapshot, [switch]$Move) {
    [void](New-Item $Snapshot -ItemType Directory -ErrorAction Stop)
    $entries = @()
    foreach ($file in Get-ServiceDataFiles) {
        $path = Join-Path $Root $file
        $saved = Join-Path $Snapshot $file
        try { $attributes = [IO.File]::GetAttributes($path) }
        catch [IO.FileNotFoundException] {
            $entries += @{ Path=$path; Saved=$saved; Absent=$true }
            continue
        }
        if ($attributes -band [IO.FileAttributes]'Directory,ReparsePoint') { throw "Unexpected service file at $path." }
        $entry = @{ Path=$path; Saved=$saved; Length=(Get-Item -LiteralPath $path -Force).Length
            Hash=(Get-ServiceFileHash $path) }
        if (!$entry.Hash) { throw "Cannot hash $path." }
        if ($Move) { Invoke-ServiceFile { Move-ServiceFile $path $saved } }
        else { Invoke-ServiceFile { Copy-ServiceFile $path $saved } }
        Assert-ServiceCopy $entry $saved
        $entries += $entry
    }
    return $entries
}
function Restore-ServiceData($Entries) {
    # Validate the entire snapshot before overwriting anything, including SQLite sidecars.
    foreach ($entry in $Entries) {
        if (!$entry.Absent) { Assert-ServiceCopy $entry $entry.Saved }
    }
    # A worker can stage new copies before a subsequent health or ACL check
    # fails. Keep a verified set of that generation before replacing its queue.
    $database = $Entries | Where-Object { $_.Path -match '[\\/]managed\.sqlite$' }
    if (!$database.Absent -and (Test-Path -LiteralPath $database.Path)) {
        $changed = (Get-ServiceFileHash $database.Path) -cne $database.Hash
        foreach ($entry in $Entries) {
            if ($entry.Path -notmatch '[\\/](managed\.sqlite-(wal|journal)|service\.key|state\.bin)$') { continue }
            if ((Test-Path -LiteralPath $entry.Path) -and ($entry.Absent -or (Get-ServiceFileHash $entry.Path) -cne $entry.Hash)) {
                $changed = $true
            }
        }
        if ($changed) {
            $directory = Split-Path $database.Path -Parent
            $retained = Join-Path $directory ('failed-' + [Guid]::NewGuid())
            try { $null = Save-ServiceData $directory $retained -Move }
            catch { throw "Keep the failed worker files in $directory and $retained. $_" }
            Write-Warning "Kept the failed worker's state at $retained. Check for new queued copies before deleting it." -WarningAction Continue
        }
    }
    foreach ($entry in $Entries) {
        if ($entry.Absent) {
            # A first start can create the only copy of a key or database.
            if (($entry.Path -match '[\\/](service\.key|state\.bin|managed\.sqlite)$' -or ($database.Absent -and $entry.Path -match 'managed\.sqlite-')) -and (Test-Path -LiteralPath $entry.Path)) {
                $created = @{ Length=(Get-Item -LiteralPath $entry.Path -Force).Length; Hash=(Get-ServiceFileHash $entry.Path) }
                Invoke-ServiceFile { Move-ServiceFile $entry.Path $entry.Saved }
                Assert-ServiceCopy $created $entry.Saved
                $entry.Retained = $true
            } else { Invoke-ServiceFile { [IO.File]::Delete($entry.Path) } }
        } else {
            if (Test-Path -LiteralPath $entry.Path) {
                if ((Get-ServiceFileHash $entry.Path) -ceq $entry.Hash) { continue }
                Invoke-ServiceFile { [IO.File]::Replace($entry.Saved,$entry.Path,[System.Management.Automation.Language.NullString]::Value) }
            } else {
                Invoke-ServiceFile { Move-ServiceFile $entry.Saved $entry.Path }
            }
            Assert-ServiceCopy $entry $entry.Path
        }
    }
}
function Assert-RoleAccess([string]$Image, [string]$History, [string]$Operator) {
    if ((Get-CimInstance Win32_Service -Filter "Name='$name'").PathName -cne $Image) {
        throw 'Windows did not register the service in roles mode.'
    }
    # Host administrators retain their inherited full control of ProgramData.
    $acl = Get-Acl -LiteralPath $History
    foreach ($rule in $acl.GetAccessRules($true,($Operator -ne 'S-1-5-32-544'),[Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -eq $Operator -and $rule.AccessControlType -eq 'Allow' -and
            ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData)) {
            throw 'The previous operator group still has read access to Backups.'
        }
    }
}
function Get-ServiceStartMode($Service) {
    switch ($Service.StartMode) {
        'Auto' { if ($Service.DelayedAutoStart) { return 'delayed-auto' }; return 'auto' }
        'Manual' { return 'demand' }
        'Disabled' { return 'disabled' }
        default { throw 'Cannot determine the service start mode.' }
    }
}
function Set-ServiceStartMode([string]$Mode) {
    & sc.exe config $name start= $Mode | Out-Null
    if ($LASTEXITCODE -or (Get-ServiceStartMode (Get-CimInstance Win32_Service -Filter "Name='$name'")) -ne $Mode) {
        throw "Cannot set $name start mode to $Mode."
    }
}
function Write-ServiceRecovery([string]$Snapshot, $Entries, $Registration, $Acl) {
    $record = @{ Files=$Entries; WasRunning=($Registration.State -eq 'Running') }
    if ($Registration) {
        $record.StartMode = Get-ServiceStartMode $Registration
        $record.Image = $Registration.PathName
        $record.BackupsAcl = $Acl.Sddl
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($record | ConvertTo-Json -Depth 4))
    $stream = [IO.File]::Open((Join-Path $Snapshot 'rollback.tmp'),'CreateNew','Write','None')
    try {
        $stream.Write($bytes,0,$bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    Move-ServiceRecovery $Snapshot 'rollback.tmp' 'rollback.json'
}
function Move-ServiceRecovery([string]$Snapshot, [string]$From, [string]$To) {
    Invoke-ServiceFile { [IO.File]::Move((Join-Path $Snapshot $From),(Join-Path $Snapshot $To)) }
}
function Start-ServiceGeneration([string]$Snapshot, [string]$Mode) {
    # The complete generation can now change independently of its snapshot, including on reboot.
    Move-ServiceRecovery $Snapshot 'rollback.json' 'rollback.started.json'
    Set-ServiceStartMode $Mode
}
function Protect-ServiceRollback([string]$Snapshot) {
    # Disable and stop before marking recovery pending so a reboot cannot start a writer.
    Set-ServiceStartMode disabled
    Stop-Service -Name $name
    Wait-ServiceWorkers $bin
    if (Test-Path -LiteralPath (Join-Path $Snapshot 'rollback.started.json') -ErrorAction Stop) {
        Move-ServiceRecovery $Snapshot 'rollback.started.json' 'rollback.json'
    }
    if (!(Test-Path -LiteralPath (Join-Path $Snapshot 'rollback.json') -PathType Leaf)) { throw 'Missing rollback manifest.' }
}
function Complete-ServiceRecovery([string]$Snapshot, [string]$Outcome) {
    try { Move-ServiceRecovery $Snapshot 'rollback.started.json' 'rollback.complete.json' }
    catch {
        Write-Warning "$Outcome succeeded. Could not retire $Snapshot\rollback.started.json. Keep the current service data. $_" -WarningAction Continue
    }
}
function Get-HealthyServiceCommand {
    'Rename-Item -LiteralPath "$snapshot\rollback.json" -NewName ''rollback.complete.json'' -ErrorAction Stop'
}
function Get-ServiceRecoveryCommands {
    @'
$ErrorActionPreference = 'Stop'
$root = Split-Path $snapshot -Parent
$name = Split-Path $root -Leaf
$r = Get-Content -LiteralPath "$snapshot\rollback.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if ($r.Files.Count -ne 7) { throw 'Incomplete file list.' }
foreach ($file in $r.Files) {
    if ($file.Absent) {
        if (Test-Path -LiteralPath $file.Path) { throw "Set aside $($file.Path)." }
    } elseif ((Get-FileHash -LiteralPath $file.Path -Algorithm SHA256).Hash -cne $file.Hash) {
        throw "Check $($file.Path)."
    }
}
$service = Get-CimInstance Win32_Service -Filter "Name='$name'"
if ($service) {
    if (!$r.Image -or $service.State -ne 'Stopped' -or $service.StartMode -ne 'Disabled') { throw 'Remove a failed installation or stop and disable the service first.' }
    $result = Invoke-CimMethod -InputObject $service -MethodName Change -Arguments @{PathName=[string]$r.Image}
    if ($result.ReturnValue -ne 0) { throw 'Registration change failed.' }
    $acl = Get-Acl -LiteralPath "$root\Backups"
    $acl.SetSecurityDescriptorSddlForm($r.BackupsAcl)
    Set-Acl -LiteralPath "$root\Backups" -AclObject $acl
    if ((Get-CimInstance Win32_Service -Filter "Name='$name'").PathName -cne $r.Image -or (Get-Acl -LiteralPath "$root\Backups").Sddl -cne $r.BackupsAcl) { throw 'Check registration and permissions.' }
}
Rename-Item -LiteralPath "$snapshot\rollback.json" -NewName 'rollback.complete.json'
if ($service) {
    & sc.exe config $name start= $r.StartMode
    if ($LASTEXITCODE) { throw 'Start mode change failed.' }
    if ($r.WasRunning) { Start-Service -Name $name }
}
'@
}
function Get-ServiceRecoverySteps([string]$Snapshot) {
    if (![IO.File]::Exists((Join-Path $Snapshot 'rollback.json'))) {
        return "Keep $Snapshot and the current database and keys. No pending manifest is available. Verify the registration, files and start mode before restarting a disabled service. If the service is running and healthy, keep its current state."
    }
    $quoted = [Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Snapshot)
    return @"
Keep $Snapshot and failed-* folders. Check the actual service state and choose only one path.
If the service is running and healthy, verify its mode, access, history and queue. Keep the current database and keys. Retire only a stale pending manifest:
`$snapshot = '$quoted'
$(Get-HealthyServiceCommand)

Only for confirmed partial data: stop and disable the service if registered. Remove a failed installation with -Remove. Preserve differing live files and files marked Absent separately before restoring originals from Saved. Verify each Path against Hash with SHA256. Recover missing originals from backup. Only after verifying the complete set and the recorded registration, run in elevated PowerShell:
`$snapshot = '$quoted'
$(Get-ServiceRecoveryCommands)
"@
}
function Assert-ServiceRecovery([string]$Root, $Registration) {
    if (!(Test-Path -LiteralPath $Root -ErrorAction Stop)) { return }
    $directory = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected service directory $Root." }
    foreach ($folder in Get-ChildItem -LiteralPath $Root -Directory -Force -ErrorAction Stop) {
        if ($folder.Name -notmatch '^(switch|install)-') { continue }
        $snapshot = $folder.FullName
        if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in the service snapshot directory.' }
        $manifest = Join-Path $snapshot 'rollback.json'
        # Check only for presence until the root is trusted. Reinstalls can repair a loose ACL when no recovery is pending.
        if (!(Test-Path -LiteralPath $manifest -ErrorAction Stop)) { continue }
        Assert-ProtectedPath $Root -ServiceData
        if ($folder.Name -notmatch '^(switch|install)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z') {
            throw 'Unexpected recovery folder name. Inspect the switch and install folders under the service data root before retrying.'
        }
        try {
            if ((Get-Item -LiteralPath $manifest -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link.' }
            $record = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json -ErrorAction Stop
            $files = @(Get-ServiceDataFiles)
            if ($record.Files -isnot [array] -or $record.Files.Count -ne $files.Count -or $record.WasRunning -isnot [bool]) { throw 'Incomplete file list or service state.' }
            $switching = $folder.Name -like 'switch-*'
            if ($switching) {
                if ($record.BackupsAcl -isnot [string] -or !$record.BackupsAcl -or $record.StartMode -notin @('auto','delayed-auto','demand','disabled')) { throw 'Incomplete registration.' }
                $null = Get-AccessRegistration $record.Image
            } elseif ($record.WasRunning -or $record.Image -or $record.StartMode -or $record.BackupsAcl) { throw 'Unexpected installation registration.' }
            for ($i=0; $i -lt $files.Count; $i++) {
                $entry = $record.Files[$i]
                if ($entry.Path -isnot [string] -or $entry.Saved -isnot [string] -or
                    $entry.Path -ne (Join-Path $Root $files[$i]) -or $entry.Saved -ne (Join-Path $snapshot $files[$i]) -or
                    ($null -ne $entry.Absent -and $entry.Absent -isnot [bool]) -or
                    ($entry.Absent -and ($entry.Hash -or $entry.PSObject.Properties['Length'])) -or
                    (!$entry.Absent -and ($entry.Hash -isnot [string] -or $entry.Hash -notmatch '^[0-9a-f]{64}$' -or
                    !$entry.PSObject.Properties['Length'] -or ($entry.Length -isnot [int] -and $entry.Length -isnot [long]) -or $entry.Length -lt 0))) {
                    throw 'Invalid file entry.'
                }
            }
        } catch { throw "Damaged recovery manifest at $manifest. Preserve the current data. Keep a healthy service running or leave a stopped service disabled. Restore a trusted manifest or verify the entire live set against saved copies before moving the damaged manifest aside. $_" }
        try {
            foreach ($entry in $record.Files) {
                if ($entry.Absent) {
                    if (Test-Path -LiteralPath $entry.Path -ErrorAction Stop) { throw "Unexpected file $($entry.Path)." }
                } else {
                    if ([IO.File]::GetAttributes($entry.Path) -band [IO.FileAttributes]'Directory,ReparsePoint') { throw 'Unexpected service file.' }
                    Assert-ServiceCopy $entry $entry.Path
                }
            }
            if ($Registration -and (!$switching -or $Registration.PathName -cne $record.Image -or
                (Get-ServiceStartMode $Registration) -ne $record.StartMode -or
                (Get-Acl -LiteralPath (Join-Path $Root 'Backups')).Sddl -cne $record.BackupsAcl)) { throw 'Service configuration differs.' }
        } catch { throw "Unfinished service recovery. $_ $(Get-ServiceRecoverySteps $snapshot)" }
        Move-ServiceRecovery $snapshot 'rollback.json' 'rollback.complete.json'
    }
}
function Set-RoleAccess([string]$Administrator) {
    $registration = Get-AccessRegistration $existing.PathName
    if ($registration.Roles -ne [bool]$ResetAccess) { throw 'Use -EnableRoles for operators, or -ResetAccess for an existing roles service.' }
    if ($KeepOperatorAccess) { Assert-OperatorGroup $registration.Operator }
    $history = Join-Path $root 'Backups'
    $deployment = Join-Path $root 'deployment.json'
    $snapshot = Join-Path $root ('switch-' + [Guid]::NewGuid())
    $wasRunning = $existing.State -eq 'Running'
    $startMode = Get-ServiceStartMode $existing
    Assert-SnapshotSpace $root
    Stop-Service -Name $name
    $entries = $null
    $disabled = $false
    try {
        foreach ($path in @($root,$history)) {
            if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'Unexpected link in the service data directory.'
            }
        }
        $oldAcl = Get-Acl -LiteralPath $history
        Wait-ServiceWorkers $bin
        $saved = Save-ServiceData $root $snapshot
        $disabled = $true
        Set-ServiceStartMode disabled
        Write-ServiceRecovery $snapshot $saved $existing $oldAcl
        $entries = $saved
        $acl = Get-Acl -LiteralPath $history
        foreach ($rule in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) {
            if ($rule.IdentityReference.Value -eq $registration.Operator -and $rule.AccessControlType -eq 'Allow') {
                $acl.RemoveAccessRuleSpecific($rule)
            }
        }
        Set-Acl -LiteralPath $history -AclObject $acl
        $keep = if ($KeepOperatorAccess) { $registration.Operator } else { '' }
        Set-AccessDeployment $deployment $Administrator $keep ([bool]$ResetAccess)
        $image = $registration.Base + ' roles'
        Set-ServiceImage $image
        Start-ServiceGeneration $snapshot $startMode
        Start-CheckedService
        Assert-RoleAccess $image $history $registration.Operator
    } catch {
        $failure = $_
        try {
            if ($entries) {
                Protect-ServiceRollback $snapshot
                Set-Acl -LiteralPath $history -AclObject $oldAcl
                Set-ServiceImage $existing.PathName
                if ((Get-CimInstance Win32_Service -Filter "Name='$name'").PathName -cne $existing.PathName -or
                    (Get-Acl -LiteralPath $history).Sddl -cne $oldAcl.Sddl) {
                    throw 'Could not verify the restored registration and backup permissions.'
                }
                Restore-ServiceData $entries
                Start-ServiceGeneration $snapshot $startMode
            } elseif ($disabled) { Set-ServiceStartMode $startMode }
            $disabled = $false
            if ($wasRunning) { Start-CheckedService }
            if ($entries) { Complete-ServiceRecovery $snapshot 'Rollback' }
        } catch {
            if ($disabled) {
                throw "$failure Rollback failed. $name may be Disabled. Check its state before recovery. $_ $(Get-ServiceRecoverySteps $snapshot)"
            }
            throw "$failure Rollback failed. Keep the snapshot at $snapshot. $_"
        }
        if ($entries | Where-Object { $_.Retained }) { throw "$failure New service data was preserved at $snapshot." }
        if (Test-Path -LiteralPath $snapshot) { Remove-ServiceSnapshot $snapshot }
        throw
    }
    Complete-ServiceRecovery $snapshot 'Service change'
    Remove-ServiceSnapshot $snapshot
}

function Get-CopyDestinations([string]$PrimaryFolder) {
    # Check spelling without connecting to a share. The service checks aliases and access on enrollment.
    $paths = @()
    if (!$AzureStorageAccount) { $paths += [IO.Path]::GetFullPath($PrimaryFolder).TrimEnd('\') + '\' }
    foreach ($directory in @($SecondaryFolder,$AdditionalFolder)) {
        if (!$directory) { continue }
        if ($directory -notmatch '^(?:[A-Za-z]:\\|\\\\[^\\/?]+\\[^\\/?]+(?:\\|$))') { throw 'Choose an absolute secondary folder.' }
        $path = [IO.Path]::GetFullPath($directory).TrimEnd('\') + '\'
        foreach ($other in $paths) {
            if ($path.StartsWith($other,[StringComparison]::OrdinalIgnoreCase) -or $other.StartsWith($path,[StringComparison]::OrdinalIgnoreCase)) {
                throw 'Choose separate folders for the primary backup and each copy.'
            }
        }
        $paths += $path
        # Preserve the configured spelling because it is part of the destination ID.
        @{ kind='folder'; root=$directory }
    }
    if ($S3Bucket) {
        if (!$S3Region -or !$S3Prefix -or !$S3AccountId) { throw 'Specify the region, prefix and AWS account.' }
        if ($S3Format -eq "json") {
            Write-Warning "S3 readers can see sensitive settings in JSON backups. Use -S3Format encrypted for TenuVault encryption."
        }
        @{ kind='s3'; region=$S3Region; bucket=$S3Bucket; prefix=$S3Prefix; owner=$S3AccountId; kmsKey=$S3KmsKey; format=$S3Format.ToLowerInvariant() }
    }
}
function Install-OrRemoveService {
    $name = "TenuVaultBackup-$TenantId"
    $root = Join-Path $env:ProgramData $name
    $existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
    $bin = Get-ServiceDirectory
    $exe = Join-Path $bin 'TenuVault.Service.exe'
    if ($Remove) {
        if ($existing) { Remove-Registration }
        Remove-ServiceFiles
        if (!(Get-TenantServices | Where-Object { $_.Name -ne $name }) -and (Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -eq $taskName })) {
            Unregister-ScheduledTask -TaskPath '\' -TaskName $taskName -Confirm:$false
        }
        Write-Output "Kept encrypted data in $root."
        return
    }
    Assert-ServiceRecovery $root $existing
    if ($EnableRoles -or $ResetAccess) {
        $administrator = Resolve-OperatorGroupSid $AdministratorGroup
        Assert-OperatorGroup $administrator
        if ($existing) {
            if ($deploymentArguments.Count) { throw 'Change access separately from deployment options.' }
            Set-RoleAccess $administrator
            return
        }
        if ($ResetAccess -or $KeepOperatorAccess) { throw 'This access change requires an installed service.' }
    }
    if ($AwsConfigFile) { $AwsConfigFile = [IO.Path]::GetFullPath($AwsConfigFile) }
    if (!$OperatorGroup -and !$EnableRoles) { throw 'Specify a trusted Windows operator group.' }
    if ($AwsProfile -and $AwsProfile -notmatch '^[A-Za-z0-9._-]{1,128}$') { throw 'Invalid AWS profile.' }
    if ($AwsConfigFile -and !$AwsConfigFile.StartsWith($programFiles + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Use an administrator-controlled AWS config file under Program Files.' }
    if ($AwsConfigFile) {
        if (!(Test-Path -LiteralPath $AwsConfigFile -PathType Leaf)) { throw 'Choose an existing AWS config file.' }
        for ($path = $AwsConfigFile; $path -ne $programFiles; $path = Split-Path $path -Parent) {
            Assert-ProtectedPath $path
        }
    }
    if ($AzureStorageAccount -and $AzureStorageAccount -notmatch '^[a-z0-9]{3,24}$') { throw 'Invalid Azure account.' }
    $targets = @(Get-CopyDestinations (Join-Path $root 'Backups'))
    $sid = if ($OperatorGroup) { Resolve-OperatorGroupSid $OperatorGroup } else { $administrator }
    Assert-OperatorGroup $sid
    if ($existing) { throw 'Remove the existing service before changing its deployment settings.' }
    if (Test-Path -LiteralPath $bin) { throw 'The target service installation directory already exists.' }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $admin = [Security.Principal.SecurityIdentifier]'S-1-5-32-544'
    $acl.SetOwner($admin)
    foreach ($principal in @($admin, [Security.Principal.SecurityIdentifier]'S-1-5-18')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    $savedRoles = $false
    if (Test-Path $root) {
        $directory = Get-Item -LiteralPath $root -Force
        if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-Acl -LiteralPath $root).GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-32-544','S-1-5-18')) { throw 'Refusing to reuse an untrusted service data directory.' }
        $savedRoles = Assert-DatabaseMode $root ([bool]$EnableRoles)
        Set-Acl -LiteralPath $root -AclObject $acl
        Reset-ServiceContents $root $admin
    } else {
        if ($PSVersionTable.PSVersion.Major -ge 7) {
            [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($root),$acl)
        } else { [void][IO.Directory]::CreateDirectory($root,$acl) }
    }
    [void](New-Item $bin -ItemType Directory)
    $registered = $false
    $snapshot = Join-Path $root ('install-' + [Guid]::NewGuid())
    $entries = $null
    try {
        Assert-SnapshotSpace $root
        Copy-ServiceFiles $bin
        Wait-ServiceWorkers $bin
        $entries = Save-ServiceData $root $snapshot
        Write-ServiceRecovery $snapshot $entries $null $null
        $line = '"{0}" service {1} {2}' -f $exe,$TenantId,$sid
        if ($EnableRoles) { $line += ' roles' }
        # Omit the password for the virtual service account.
        $created = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
            Name=$name; DisplayName=$name; PathName=$line; ServiceType=[byte]16; ErrorControl=[byte]1
            StartMode='Disabled'; DesktopInteract=$false; StartName="NT SERVICE\$name"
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
        if (!$AzureStorageAccount -and !$EnableRoles) {
            $historyAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
        }
        Set-Acl -LiteralPath $history -AclObject $historyAcl
        $config = @{ account=$AzureStorageAccount; destinations=$targets; awsProfile=$AwsProfile; awsConfigFile=$AwsConfigFile } | ConvertTo-Json -Compress -Depth 4
        [IO.File]::WriteAllText((Join-Path $root 'deployment.json'),$config)
        if ($EnableRoles) { Set-AccessDeployment (Join-Path $root 'deployment.json') $administrator '' ([bool]$savedRoles) }
        & sc.exe failure $name reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null
        if ($LASTEXITCODE) { throw 'Cannot configure service recovery.' }
        Start-ServiceGeneration $snapshot auto
        Start-CheckedService
        if ($EnableRoles) { Assert-RoleAccess $line $history $sid }
        Register-UpdateTask
    } catch {
        $failure = $_
        try {
            if ($registered) {
                Protect-ServiceRollback $snapshot
                Remove-Registration
                Restore-ServiceData $entries
                Move-ServiceRecovery $snapshot 'rollback.json' 'rollback.started.json'
                Complete-ServiceRecovery $snapshot 'Installation rollback'
            }
            Remove-ServiceFiles
        } catch { throw "$failure Installation rollback failed. $_ $(Get-ServiceRecoverySteps $snapshot)" }
        if ($entries | Where-Object { $_.Retained }) { throw "$failure New service data was preserved at $snapshot." }
        if (Test-Path -LiteralPath $snapshot) { Remove-ServiceSnapshot $snapshot }
        throw
    }
    Complete-ServiceRecovery $snapshot 'Service change'
    Remove-ServiceSnapshot $snapshot
    if ($savedRoles) { Write-Output "Recorded an access reset adding $AdministratorGroup as Administrator. Existing assignments were retained." }
    Write-Output "Started $name. Open Storage and recovery in TenuVault to finish enrollment."
}

if ($EnableRoles -or $ResetAccess) {
    $change = if ($ResetAccess) { "Add $AdministratorGroup as Administrator and retain existing assignments" }
        elseif ($KeepOperatorAccess) { "Enable roles with $AdministratorGroup as Administrator and retain all operator permissions through the service" }
        else { "Enable roles with $AdministratorGroup as Administrator and remove previous operator access" }
    if ($EnableRoles) { $change += ". Reinstalling over saved roles records an access reset and retains existing assignments" }
    if (!$PSCmdlet.ShouldProcess("TenuVaultBackup-$TenantId",$change)) { return }
} elseif ($PSBoundParameters['Confirm'] -or $WhatIfPreference -or $ConfirmPreference -in @('Low','Medium')) {
    # Preserve unattended updates and ordinary installs unless confirmation was requested.
    $change = if ($Remove) { 'Remove service' } elseif ($Update -or $UpdateAll) { 'Update service' } else { 'Install service' }
    $target = if ($UpdateAll) { 'All TenuVault backup services' } else { "TenuVaultBackup-$TenantId" }
    if (!$PSCmdlet.ShouldProcess($target,$change)) { return }
}
$ConfirmPreference = 'None'
if (!$Remove) { Assert-InstallPath }
# Serialize task, manual changes and last-service removal across Windows sessions.
$lockPath = Join-Path $programFiles 'TenuVaultBackup.lock'
# Windows refuses deletion while another installer holds the exclusive file handle.
if (!$UpdateAll -and !$Update) { [IO.File]::Delete($lockPath) }
$lock = [IO.FileStream]::new($lockPath, 'OpenOrCreate', 'ReadWrite', 'None', 1, 'DeleteOnClose')
try {
    if ($UpdateAll) {
        $failed = $false
        foreach ($service in Get-TenantServices) {
            try { Invoke-TenantUpdate ([Guid]$service.Name.Substring('TenuVaultBackup-'.Length)) }
            catch { $failed = $true; Write-Warning "Service update failed for $($service.Name). $($_.Exception.Message)" }
        }
        if ($failed) { throw 'One or more service updates failed.' }
    } elseif ($Update) {
        Invoke-TenantUpdate $TenantId
        Register-UpdateTask
    } else {
        Install-OrRemoveService
    }
} finally {
    $lock.Dispose()
    # Delete-on-close can leave the file behind when another process briefly opened it. Another
    # installer that holds the lock refuses the delete, so this never removes a lock in use.
    try { [IO.File]::Delete($lockPath) } catch { }
}
