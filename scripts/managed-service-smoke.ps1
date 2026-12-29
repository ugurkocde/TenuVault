#Requires -RunAsAdministrator
param([Parameter(Mandatory)][string]$FixtureRuntime)
$ErrorActionPreference = 'Stop'
# Runners put PowerShell 7 modules first on the path. Load this shell's own security module, which provides
# the certificate drive used to sign the test fixtures, as the installer does.
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')
Import-Module Microsoft.PowerShell.Security
$fixtureConfig=Get-Content "$PSScriptRoot\example.json" -Raw | ConvertFrom-Json
$id=$fixtureConfig.request.policy.schedule.tenantId
$version=$fixtureConfig.version
$olderVersion=$fixtureConfig.olderVersion
$taskName='TenuVault Backup Service Updates'
if ((Get-Service 'TenuVaultBackup-*') -or (Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue)) {
    throw 'Run this test on a disposable machine without managed backup services or an existing update task.'
}
$size=[Math]::Ceiling((Get-ChildItem "$PSScriptRoot\win-unpacked" -File -Recurse -Force | Measure-Object Length -Sum).Sum / 1MB)
Write-Output "Windows x64 unpacked size: $size MiB"
if ($size -gt 512) { throw 'Update the documented per-tenant disk budget.' }
$otherId=[Guid]::NewGuid().ToString()
$otherName="TenuVaultBackup-$otherId"
$otherData=Join-Path $env:ProgramData $otherName
$name="TenuVaultBackup-$id"
$install="$env:ProgramFiles\TenuVaultSmoke-$id"
$bin="$install\resources\managed"
$serviceBin="$env:ProgramFiles\Managed $name"
$data="$env:ProgramData\$name"
if ((Test-Path $otherData) -or (Test-Path $data) -or (Test-Path $install) -or (Test-Path $serviceBin) -or (Get-Service $name -ErrorAction SilentlyContinue)) {throw 'Already present'}
function Start-ProfileClient($User, $Request, [switch]$FileCheck) {
    $info = [Diagnostics.ProcessStartInfo]::new("$bin\TenuVault.Service.exe", "client $id")
    if ($FileCheck) {
        $info.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $info.Arguments = "-NoProfile -NonInteractive -Command `"try { [void][IO.Directory]::GetFiles('$data\Backups'); exit 1 } catch [UnauthorizedAccessException] { exit 0 } catch { exit 2 }`""
    }
    $info.WorkingDirectory = $bin
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.LoadUserProfile = $true
    $info.UserName = $User.Name
    $info.Domain = $env:COMPUTERNAME
    $info.Password = $User.Password
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $true
    $child = [Diagnostics.Process]::Start($info)
    if (!$FileCheck) {
        $bytes = [Text.Encoding]::UTF8.GetBytes((@{request=$Request} | ConvertTo-Json -Compress -Depth 12) + "`n")
        $child.StandardInput.BaseStream.Write($bytes,0,$bytes.Length)
    }
    $child.StandardInput.Close()
    return $child
}
function Receive-ProfileClient($Child, [int]$Expected=0) {
    try {
        $read = $Child.StandardOutput.ReadToEndAsync()
        if (!$Child.WaitForExit(30000)) { $Child.Kill(); throw 'Profile client timed out' }
        if ($Child.ExitCode -ne $Expected) { throw "Unexpected profile exit code $($Child.ExitCode)" }
        if ($read.Result) { $read.Result | ConvertFrom-Json }
    } finally { $Child.Dispose() }
}
function Test-RoleProfiles {
    $usersCreated = @()
    $groupsCreated = @()
    $installer = "$bin\Install-TenuVaultService.ps1"
    $helper = "$bin\TenuVault.Service.exe"
    try {
        foreach ($role in @('viewer','operator','outside','admin')) {
            $suffix = [Guid]::NewGuid().ToString('N').Substring(0,12)
            $username = "tvU$suffix"
            $password = ConvertTo-SecureString ('T!8a' + [Guid]::NewGuid().ToString('N')) -AsPlainText -Force
            $user = New-LocalUser -Name $username -Password $password
            $usersCreated += @{Name=$username;Password=$password;Sid=$user.SID.Value}
            $group = New-LocalGroup -Name "tvG$suffix"
            $groupsCreated += $group
            Add-LocalGroupMember -Group $group -Member $user
            if (!(Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object { $_.SID.Value -eq $user.SID.Value })) {
                Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
            }
        }
        $viewer,$operator,$outside,$admin = $usersCreated
        $viewerGroup,$operatorGroup,$outsideGroup,$adminGroup = $groupsCreated
        $resolved = & $helper resolve "$env:COMPUTERNAME\$($viewerGroup.Name)" | ConvertFrom-Json
        if ($resolved.sid -ne $viewerGroup.SID.Value -or $resolved.kind -ne 'group') { throw 'Incorrect group lookup' }
        if ((& $helper mode $id) -ne 'operators') { throw 'Expected initial operators registration' }
        # Exercise the actual rollback after the worker changed the schema and the live ACL.
        & {
            $errors = $null
            $ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$null,[ref]$errors)
            foreach ($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
                . ([scriptblock]::Create($definition.Extent.Text))
            }
            $existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
            $root = $data
            $before = [IO.File]::ReadAllText("$root\deployment.json")
            $acl = (Get-Acl "$root\Backups").Sddl
            function Start-CheckedService {
                Start-Service -Name $name
                if ((& $helper mode $id) -eq 'roles') { throw 'Injected health failure' }
            }
            $failed = $false
            try { Set-RoleAccess 'S-1-5-32-544' } catch {
                if ($_.Exception.Message -ne 'Injected health failure') { throw }
                $failed = $true
            }
            $restored = (Invoke-WorkerCheck '{"request":{"action":"read"}}').status
            if (!$failed -or $restored.schemaVersion -ne 2 -or $restored.mode -ne 'operators' -or
                (Get-Acl "$root\Backups").Sddl -ne $acl -or [IO.File]::ReadAllText("$root\deployment.json") -cne $before) {
                throw 'Roles switch rollback failed'
            }
        }
        & $installer -TenantId $id -EnableRoles -AdministratorGroup Administrators -Confirm:$false
        if ((& $helper mode $id) -ne 'roles') { throw 'Missing roles registration' }
        $session = @('{"request":{"action":"read"}}','{"request":{"action":"read"}}') | & $helper session $id
        if ($LASTEXITCODE -or $session.Count -ne 2) { throw 'Session did not handle consecutive requests' }
        foreach ($reply in $session) {
            if (($reply | ConvertFrom-Json).status.mode -ne 'roles') { throw 'Session lost its access mode' }
        }
        $access = (Invoke-WorkerCheck '{"request":{"action":"access"}}').access
        $entries = @($access.assignments) + @(
            @{sid=$viewerGroup.SID.Value;role='viewer';workloads=@('intune')},
            @{sid=$operatorGroup.SID.Value;role='backupOperator';workloads=@('intune')},
            @{sid=$adminGroup.SID.Value;role='administrator';workloads=@('intune','entra')}
        )
        $edit = @{action='saveAccess';expected=$access.revision;assignments=$entries}
        $saved = Invoke-WorkerCheck (@{request=$edit} | ConvertTo-Json -Compress -Depth 12)
        if ($saved.status.schemaVersion -ne 3 -or $saved.access.revision -ne 2) { throw 'Role assignments failed' }
        $read = @{action='read'}
        $result = Receive-ProfileClient (Start-ProfileClient $viewer $read)
        if ($result.status.caller -ne $viewer.Sid -or $result.status.policy -or !$result.status.rights.'history.read') { throw 'Viewer identity or scope failed' }
        Receive-ProfileClient (Start-ProfileClient $outside $read) 4
        Receive-ProfileClient (Start-ProfileClient $viewer $read -FileCheck)
        foreach ($user in @($viewer,$operator)) {
            foreach ($action in @('recovery','saved','access')) {
                $denied = Receive-ProfileClient (Start-ProfileClient $user @{action=$action})
                if ($denied.code -ne 'denied' -or $denied.file) { throw 'A restricted account obtained privileged access' }
            }
        }
        $status = (Receive-ProfileClient (Start-ProfileClient $operator $read)).status
        $policy = @{action='save';expected=$status.revision;policy=$status.policy}
        $policy.policy.schedule.time = '03:00'
        $first = Start-ProfileClient $operator $policy
        $second = Start-ProfileClient $admin $policy
        $responses = @((Receive-ProfileClient $first),(Receive-ProfileClient $second))
        if (@($responses | Where-Object code -eq 'stalePolicy').Count -ne 1 -or
            @($responses | Where-Object { $_.status.revision -eq ($status.revision + 1) }).Count -ne 1) { throw 'Concurrent policy edit was lost' }
        $edit.expected = 2
        $first = Start-ProfileClient $admin $edit
        $second = Start-ProfileClient $admin $edit
        $responses = @((Receive-ProfileClient $first),(Receive-ProfileClient $second))
        if (@($responses | Where-Object code -eq 'staleAccess').Count -ne 1 -or
            @($responses | Where-Object { $_.access.revision -eq 3 }).Count -ne 1) { throw 'Concurrent access edit was lost' }
        & $installer -TenantId $id -ResetAccess -AdministratorGroup $outsideGroup.Name -Confirm:$false
        $reset = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($reset.access.revision -ne 4 -or $reset.access.assignments.Count -ne 5) { throw 'Reset removed assignments' }
        & $installer -TenantId $id -Update -Confirm:$false
        $updated = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($updated.status.mode -ne 'roles' -or $updated.access.revision -ne 4) { throw 'Update changed access' }
        Set-DesktopPackage "$PSScriptRoot\win-unpacked"
        Invoke-UpdateTask $false
        $automatic = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($automatic.status.serviceVersion -ne $version -or $automatic.status.mode -ne 'roles' -or
            $automatic.access.revision -ne 4) { throw 'Automatic update changed access' }
        $edit.expected = 4
        $edit.assignments = @($access.assignments)
        $removed = Invoke-WorkerCheck (@{request=$edit} | ConvertTo-Json -Compress -Depth 12)
        if ($removed.access.revision -ne 5) { throw 'Assignment removal failed' }
        Receive-ProfileClient (Start-ProfileClient $viewer $read) 4
    } finally {
        foreach ($entry in $usersCreated) {
            Remove-LocalUser -SID $entry.Sid -ErrorAction Continue
            $entry.Password.Dispose()
            for ($attempt=0; $attempt -lt 20; $attempt++) {
                $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$($entry.Sid)'" -ErrorAction Continue
                if (!$profile -or !$profile.Loaded) { break }
                Start-Sleep -Milliseconds 250
            }
            if ($profile) { Remove-CimInstance -InputObject $profile -ErrorAction Continue }
        }
        foreach ($group in $groupsCreated) { Remove-LocalGroup -SID $group.SID -ErrorAction Continue }
    }
}

function Test-WorkerStdio {
    # Match the host's anonymous pipes and environment, but run as the interactive administrator.
    # No key or other input is sent. The identity check must reject this account.
    $nonce = [Guid]::NewGuid().ToString('N')
    $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $install 'TenuVault.exe'), "--managed-worker $id $nonce")
    $info.WorkingDirectory = $install
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    $info.EnvironmentVariables.Clear()
    foreach ($key in @('SystemRoot','SystemDrive','windir','ProgramFiles','ProgramFiles(x86)','ProgramData',
                       'COMPUTERNAME','USERNAME','USERDOMAIN','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $info.EnvironmentVariables[$key] = $value }
    }
    $info.EnvironmentVariables['PATH'] = [Environment]::SystemDirectory
    $probe = [Diagnostics.Process]::Start($info)
    try {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $stdout = $probe.StandardOutput.BaseStream
        $sample = [byte[]]::new(256)
        $count = 0
        $read = $stdout.ReadAsync($sample,0,$sample.Length)
        $stderr = $probe.StandardError.ReadToEndAsync()
        $result = 'pending'
        $aliveAtRead = 'unknown'
        $alive = $false
        while ($clock.ElapsedMilliseconds -lt 25000) {
            if ($read -and $read.IsCompleted) {
                if ($result -eq 'pending') {
                    $aliveAtRead = !$probe.HasExited
                    $kind = if ($read.IsFaulted) { 'read error' } elseif ($read.Result -eq 0) { 'EOF' } else { 'byte' }
                    $result = "$kind at $($clock.ElapsedMilliseconds) ms"
                }
                if ($read.IsFaulted -or !$read.Result) {
                    $read = $null
                } else {
                    $count += $read.Result
                    if ($count -eq $sample.Length) {
                        [void]$stdout.CopyToAsync([IO.Stream]::Null)
                        $read = $null
                    } else { $read = $stdout.ReadAsync($sample,$count,($sample.Length - $count)) }
                }
            }
            if ($clock.ElapsedMilliseconds -ge 3000 -and !$probe.HasExited) { $alive = $true }
            if ($probe.HasExited -and !$read) { break }
            Start-Sleep -Milliseconds 5
        }
        $killed = !$probe.HasExited
        if ($killed) { $probe.Kill() }
        $exitCode = if ($probe.WaitForExit(2000)) { $probe.ExitCode } else { 'unknown' }
        $elapsed = $clock.ElapsedMilliseconds
        $known = @()
        $markers = 'none'
        if ([Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($stderr),2000) -eq 0 -and !$stderr.IsFaulted) {
            $known = $stderr.Result -split '\r?\n' | Where-Object {
                $_ -cmatch '^TVS1 (process start|identity check|invalid arguments|identity refused|identity timeout|identity failed|startup exception)$'
            }
            if ($known) { $markers = $known -join ', ' }
        }
        Write-Host "Worker probe stdout=$result aliveAt3s=$alive exitCode=$exitCode killed=$killed aliveAtRead=$aliveAtRead elapsedMs=$elapsed stderr=$markers"
        # Sample only this keyless, refused CI launch. The service never inspects its worker's stdout.
        if ($env:GITHUB_ACTIONS -eq 'true' -and !$killed -and $exitCode -eq 1 -and $known -ccontains 'TVS1 identity refused' -and $count) {
            $hex = [BitConverter]::ToString($sample,0,$count)
            $printable = [Text.Encoding]::GetEncoding(28591).GetString($sample,0,$count) -replace '[^ -~]', '.'
            Write-Host "Refused probe stdout ($count bytes) hex=$hex printable=$printable"
        }
    } finally {
        if (!$probe.HasExited) { $probe.Kill(); [void]$probe.WaitForExit(2000) }
        $probe.Dispose()
    }
}
function Wait-LockRemoved([string]$Path, [string]$Message) {
    # A scanner can hold the file for a moment after the installer closed and deleted it.
    for ($i = 0; $i -lt 50 -and (Test-Path -LiteralPath $Path); $i++) { Start-Sleep -Milliseconds 100 }
    if (Test-Path -LiteralPath $Path) { throw $Message }
}
function Show-StartupDiagnostics {
    # Never print service state, raw event messages, Chromium stderr or the contents of memory dumps.
    $ErrorActionPreference = 'Continue'
    foreach ($root in @($data,$otherData)) {
        if (!(Test-Path -LiteralPath $root)) { continue }
        $label = if ($root -eq $data) { 'first service' } else { 'second service' }
        foreach ($log in @('host-startup.log','worker-startup.log','request-errors.log')) {
            Write-Host "[$label] $log"
            $file = Join-Path $root "Logs\$log"
            if (Test-Path -LiteralPath $file -PathType Leaf) {
                Get-Content -LiteralPath $file -Tail 160 | ForEach-Object { Write-Host $_ }
            } else { Write-Host 'Log not present' }
        }
        $profile = Join-Path $root 'Profile'
        if (Test-Path -LiteralPath $profile) {
            Get-ChildItem -LiteralPath $profile -Recurse -Force -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.dmp','.mdmp','.dump') } |
                ForEach-Object { Write-Host "[$label] crash dump $($_.LastWriteTimeUtc.ToString('o')) $($_.Length) bytes" }
        }
    }
    $since = (Get-Date).AddMinutes(-15)
    foreach ($filter in @(@{LogName='System'; ProviderName='Service Control Manager'; StartTime=$since},
                          @{LogName='Application'; StartTime=$since})) {
        Write-Host "Recent $($filter.LogName) events for the smoke services and worker"
        Get-WinEvent -FilterHashtable $filter -ErrorAction SilentlyContinue | ForEach-Object {
            $event = $_
            $values = @($event.Properties | ForEach-Object { [string]$_.Value })
            $text = ($values -join ' ') + ' ' + $event.Message
            if ($text -match [regex]::Escape($name) -or $text -match [regex]::Escape($otherName) -or
                $text -match '\bTenuVault(?:\.Service)?\.exe\b') {
                # Only expose numeric status fields and known module names. SCM error inserts use %%<code>.
                $details = @($values | Where-Object {
                    $_ -match '^(?:%%\d+|0x[0-9a-f]{1,16}|[0-9a-f]{8}|\d{1,10}|TenuVault(?:\.Service)?\.exe|[a-z0-9_-]{1,48}\.dll)$'
                })
                Write-Host "$($event.TimeCreated.ToUniversalTime().ToString('o')) $($event.ProviderName) event=$($event.Id) level=$($event.Level) $($details -join ' ')"
            }
        }
    }
}
try {
    # Give both disposable packages the same test publisher for the SYSTEM task.
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=ServiceSmoke-$id" -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddHours(2)
    try {
        $public = Export-Certificate -Cert $cert -FilePath "$PSScriptRoot\smoke.cer"
        Import-Certificate -FilePath $public.FullName -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
        foreach ($package in @("$PSScriptRoot\older\win-unpacked","$PSScriptRoot\win-unpacked")) {
            foreach ($image in @("$package\TenuVault.exe","$package\resources\managed\TenuVault.Service.exe")) {
                if ((Set-AuthenticodeSignature -LiteralPath $image -Certificate $cert -HashAlgorithm SHA256).Status -ne 'Valid') {
                    throw 'Could not sign service test fixture.'
                }
            }
        }
    } finally { Remove-Item "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey }
    Copy-Item -LiteralPath "$PSScriptRoot\older\win-unpacked" -Destination $install -Recurse
    if (Test-Path "$bin\worker.cjs") { throw 'Unexpected standalone worker' }
    $lockPath = Join-Path $env:ProgramFiles 'TenuVaultBackup.lock'
    [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None').Dispose()
    # Removing a partial installation must work without an SCM registration.
    [void](New-Item $serviceBin -ItemType Directory)
    Copy-Item "$bin\TenuVault.Service.exe" $serviceBin
    # Simulate a leftover worker in a partial installation without an SCM entry.
    [void](New-Item "$serviceBin\app" -ItemType Directory)
    Copy-Item -LiteralPath $FixtureRuntime "$serviceBin\app\TenuVault.exe"
    $leftover = Start-Process "$serviceBin\app\TenuVault.exe" -ArgumentList '-e "setInterval(() => {}, 1000)"' -WindowStyle Hidden -PassThru
    try {
        if ($leftover.WaitForExit(500)) { throw 'Leftover fixture exited early' }
        & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
        if (!$leftover.WaitForExit(5000)) { throw 'Leftover worker survived removal' }
    } finally { if (!$leftover.HasExited) { $leftover.Kill() }; $leftover.Dispose() }
    Wait-LockRemoved $lockPath 'Stale installer lock survived removal'
    if (Test-Path $serviceBin) { throw 'Partial installation survived removal' }
    if ($env:GITHUB_ACTIONS -eq 'true') {
        Test-WorkerStdio
    }
    $admins = ([Security.Principal.SecurityIdentifier]'S-1-5-32-544').Translate([Security.Principal.NTAccount]).Value
    $users = ([Security.Principal.SecurityIdentifier]'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
    foreach ($invalid in @($users,'Users','BUILTIN\Users','Everyone','NT AUTHORITY\Authenticated Users',[Security.Principal.WindowsIdentity]::GetCurrent().Name)) {
        try {
            & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $invalid
            throw 'Accepted an invalid operator group'
        } catch { if ($_.Exception.Message -notlike 'Choose a dedicated*') { throw } }
    }
    try {
        & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup "Missing-$id"
        throw 'Accepted an unknown operator group'
    } catch { if ($_.Exception.Message -notlike 'Windows could not resolve*') { throw } }
    $folder = Join-Path $install 'TestConfig'
    [void](New-Item $folder -ItemType Directory)
    $config = Join-Path $folder 'config'
    [IO.File]::WriteAllText($config,'[default]')
    foreach ($path in @($config,$folder)) {
        & icacls.exe $path /grant '*S-1-5-32-545:(M)' | Out-Null
        if ($LASTEXITCODE) { throw 'Cannot prepare config fixture' }
        try {
            & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $admins -AwsConfigFile $config
            throw 'Accepted writable config path'
        } catch { if ($_.Exception.Message -notlike 'The installation must be administrator-controlled*') { throw } }
        & icacls.exe $path /reset | Out-Null
        if ($LASTEXITCODE) { throw 'Cannot reset config fixture' }
    }
    Remove-Item -LiteralPath $folder -Recurse -Force
    [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None').Dispose()
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $admins -SecondaryFolder "$data\TestCopies"
    Wait-LockRemoved $lockPath 'Stale installer lock survived installation'
    $hostLog = Get-Content -LiteralPath "$data\Logs\host-startup.log" -Raw
    $workerLog = Get-Content -LiteralPath "$data\Logs\worker-startup.log" -Raw
    if ($hostLog -notmatch '(?s)worker pipe created.*worker connected.*worker PID verified.*send key.* ready' -or
        $workerLog -notmatch '(?s)worker pipe connected.*key received.*handshake.* ready') { throw 'Missing private worker handshake' }
    if (($hostLog + $workerLog) -match 'TenuVaultWorker-') { throw 'Worker pipe name appeared in startup logs' }
    $process = Get-CimInstance Win32_Process -Filter "Name='TenuVault.exe'" | Where-Object {
        $_.ExecutablePath -eq "$serviceBin\app\TenuVault.exe" -and $_.CommandLine -cmatch " --managed-worker $id [0-9a-f]{32}$"
    }
    if (!$process -or $process.SessionId -ne 0 -or !(Test-Path "$data\Profile")) { throw 'Missing Session 0 worker' }
    $nonce = [Guid]::NewGuid().ToString('N')
    # Process.Start keeps the handle from creation. Start-Process can report no exit code for a process that exits quickly.
    $info = [Diagnostics.ProcessStartInfo]::new("$install\TenuVault.exe", "--managed-worker $id $nonce")
    $info.UseShellExecute = $false
    foreach ($attempt in 1..3) {
        $interactive = [Diagnostics.Process]::Start($info)
        try {
            if (!$interactive.WaitForExit(15000)) { $interactive.Kill(); throw 'Interactive worker did not exit' }
            if ($interactive.ExitCode -ne 1) { throw "Interactive worker was not refused (exit code $($interactive.ExitCode))" }
        } finally { $interactive.Dispose() }
    }
    function Invoke-WorkerCheck([string]$Request, [string]$Tenant=$id) {
        # Match the desktop client's UTF-8 input regardless of the PowerShell host's default encoding.
        $OutputEncoding = [Text.UTF8Encoding]::new($false)
        $raw=$Request | & "$bin\TenuVault.Service.exe" client $Tenant
        if ($LASTEXITCODE -ne 0 -or !$raw) {throw "Client failed ($LASTEXITCODE)"}
        $raw | ConvertFrom-Json
    }
    # An idle connector must release the only instance before the next connection times out.
    $held = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeAccessRights]::ReadWrite,
        [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
    try {
        $held.Connect(5000)
        $next = Invoke-WorkerCheck '{"request":{"action":"read"}}'
        if (!$next.status) { throw 'Idle client kept the listener' }
    } finally { $held.Dispose() }
    Write-Output "Read status"
    $initial=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($initial.status.revision -ne 0) {throw ('Initial state failed: error=' + $initial.error + ' revision=' + $initial.status.revision + ' keys=' + (($initial.PSObject.Properties.Name) -join ','))}
    if ($initial.status.serviceVersion -ne $olderVersion -or $initial.status.protocolVersion -ne 2 -or $initial.status.schemaVersion -ne 2) { throw 'Missing version handshake' }
    Write-Output "Check denial"
    $refusal=Invoke-WorkerCheck '{"request":{"action":"certificate"}}'
    if ($refusal.error -notlike 'Activate Pro*') {throw 'Unlicensed certificate was not refused'}
    if ((Get-Content -LiteralPath "$data\Logs\request-errors.log" -Tail 1) -notmatch ' action=certificate step=authorize Error$') {
        throw 'Missing request failure diagnostic'
    }
    $licensed=Get-Content "$PSScriptRoot\example.json" -Raw
    Write-Output "Enroll"
    $certificate=Invoke-WorkerCheck ($licensed.Replace('ACTION','certificate'))
    if ($certificate.file -notlike '*BEGIN CERTIFICATE*') {throw 'Public certificate missing'}
    $enabled=($licensed.Replace('ACTION','save') | ConvertFrom-Json)
    $enabled.request.policy.schedule.enabled=$true
    $denied=Invoke-WorkerCheck ($enabled | ConvertTo-Json -Compress -Depth 10)
    if ($denied.error -notlike 'Verify the service*') { throw 'Unverified reader was accepted' }
    [void](New-Item "$data\TestCopies" -ItemType Directory)
    $enabled.request.policy.schedule.enabled=$false
    $enabled.request.policy.secondaryId=$initial.status.secondaryId
    $enabled.request | Add-Member -NotePropertyName connection -NotePropertyValue @{ clientId=$id;name='Example';storage=@{kind='local'} }
    $saved=Invoke-WorkerCheck ($enabled | ConvertTo-Json -Compress -Depth 10)
    if (!(Get-ChildItem "$data\TestCopies" -Filter '*.check')) { throw ('Destination enrollment failed '+$saved.error) }
    if ($saved.status.connection.clientId -ne $id) { throw 'Operator onboarding missing' }
    if ($saved.status.revision -ne 1) {throw ('Save failed '+$saved.error)}
    $conflict=Invoke-WorkerCheck ($licensed.Replace('ACTION','save'))
    if ($conflict.error -notlike 'Policy changed*') {throw 'Lost edit was not refused'}
    $export=Invoke-WorkerCheck ($licensed.Replace('ACTION','recovery'))
    if ($export.file -notlike 'TVK2.*') {throw 'Service key was unavailable'}
    $ack=Invoke-WorkerCheck ($licensed.Replace('ACTION','saved'))
    if (!$ack.status.savedKey) { throw 'Key acknowledgement failed' }
    # A licensed, paused local schedule runs the real tick and outbox without a tenant request.
    $fixture = @'
const { DatabaseSync } = require("node:sqlite")
const { randomBytes, createHash } = require("node:crypto")
const db = new DatabaseSync(process.argv[2])
const data = randomBytes(4096)
const digest = createHash("sha256").update(data).digest("hex")
db.prepare("INSERT INTO copies(destination,tenant,backup,digest,name,payload) VALUES(?,?,?,?,?,?)")
  .run(process.argv[3], process.argv[4], "backup-2026-12-15-010000", digest, digest + ".tvc", data)
db.close()
process.stdout.write(digest)
'@
    $digest = $fixture | & $FixtureRuntime --no-warnings - "$data\managed.sqlite" $initial.status.secondaryId $id
    if ($LASTEXITCODE -or !$digest) { throw 'Could not stage local test data' }
    [void](Invoke-WorkerCheck ($licensed.Replace('ACTION','retryCopies')))
    for ($attempt=0; $attempt -lt 30; $attempt++) {
        $tick=Invoke-WorkerCheck '{"request":{"action":"read"}}'
        if ($tick.status.lastTick -and $tick.status.copies.lastObject -eq "$digest.tvc") { break }
        Start-Sleep -Milliseconds 250
    }
    if (!$tick.status.lastTick -or $tick.status.copies.lastObject -ne "$digest.tvc" -or
        (Get-FileHash "$data\TestCopies\$digest.tvc").Hash -ne $digest) { throw 'Local service tick did not deliver the fixture' }
    $index = (Invoke-WorkerCheck ($licensed.Replace('ACTION','index'))).index
    if ($index.entries.Count -ne 1 -or $index.entries[0].catalog -ne "$digest.tvc" -or $index.destination.root -ne "$data\TestCopies") {
        throw 'Missing verified service recovery entry'
    }
    function Invoke-UpdateTask([bool]$ExpectFailure) {
        $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName
        if ($task.Principal.UserId -notin @('SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM') -or $task.Triggers.Count -ne 2) {
            throw 'Unexpected task principal or triggers'
        }
        $previous = ($task | Get-ScheduledTaskInfo).LastRunTime
        Start-Sleep -Seconds 1
        $task | Start-ScheduledTask
        for ($i=0; $i -lt 840; $i++) {
            Start-Sleep -Milliseconds 500
            $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName
            $info = $task | Get-ScheduledTaskInfo
            if ($info.LastRunTime -gt $previous -and $task.State -eq 'Ready') {
                if (($info.LastTaskResult -ne 0) -ne $ExpectFailure) { throw "Unexpected update task result $($info.LastTaskResult)" }
                return
            }
        }
        throw 'Update task did not finish'
    }
    function Set-DesktopPackage([string]$Path) {
        Remove-Item -LiteralPath $install -Recurse -Force
        Copy-Item -LiteralPath $Path -Destination $install -Recurse
    }
    # Installing a second tenant must reuse the machine task and update both copies.
    [void](New-Item $otherData -ItemType Directory)
    & icacls.exe $otherData /setowner '*S-1-5-32-544' | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot set test owner' }
    & icacls.exe $otherData /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot prepare reused folder' }
    $nested = New-Item (Join-Path $otherData 'Existing') -ItemType Directory
    $existingFile = Join-Path $nested.FullName 'previous.txt'
    [IO.File]::WriteAllText($existingFile,'preserved')
    & icacls.exe $existingFile /inheritance:r /grant '*S-1-5-32-544:F' '*S-1-5-32-545:M' | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot prepare reused file' }
    & icacls.exe $existingFile /setowner ([Security.Principal.WindowsIdentity]::GetCurrent().Name) | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot set test file owner' }
    & "$bin\Install-TenuVaultService.ps1" -TenantId $otherId -OperatorGroup 'BUILTIN\Administrators'
    foreach ($path in @($nested.FullName,$existingFile)) {
        $child = Get-Acl -LiteralPath $path
        if ($child.AreAccessRulesProtected -or $child.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544' -or
            $child.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]).Count -or
            $child.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]).IdentityReference.Value -contains 'S-1-5-32-545') {
            throw 'Reused service contents were not reset'
        }
    }
    if ([IO.File]::ReadAllText($existingFile) -ne 'preserved') { throw 'Reused file content changed' }
    $acl = Get-Acl -LiteralPath $otherData
    if (!$acl.AreAccessRulesProtected -or $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]).IdentityReference.Value -contains 'S-1-5-32-545') {
        throw 'Reused service directory permissions were not reset'
    }
    Set-DesktopPackage "$PSScriptRoot\win-unpacked"
    # Break only the newer runtime. The rollback must restore a responsive worker.
    Rename-Item "$install\icudtl.dat" 'icudtl.disabled'
    Invoke-UpdateTask $true
    $rollback=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($rollback.serviceVersion -ne $olderVersion -or $rollback.revision -ne 1 -or $rollback.lastUpdate.result -ne 'failed' -or
        $rollback.lastUpdate.version -ne $version -or !$rollback.lastUpdate.time) { throw 'Automatic update rollback failed' }
    Rename-Item "$install\icudtl.disabled" 'icudtl.dat'
    Invoke-UpdateTask $false
    $updated=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($updated.serviceVersion -ne $version -or $updated.lastUpdate.result -ne 'updated' -or
        $updated.lastUpdate.version -ne $version -or !$updated.lastUpdate.time -or
        (Test-Path "$serviceBin.old-*") -or (Test-Path "$serviceBin.new-*")) { throw 'Automatic upgrade failed' }
    $other=(Invoke-WorkerCheck '{"request":{"action":"read"}}' $otherId).status
    if ($other.serviceVersion -ne $version -or $other.lastUpdate.result -ne 'updated') { throw 'Second tenant was not updated' }
    $otherImage = "$env:ProgramFiles\Managed $otherName\app\TenuVault.exe"
    Stop-Service -Name $otherName
    for ($retry = 0; $retry -lt 20; $retry++) {
        if (!(Get-Process -Name TenuVault -ErrorAction SilentlyContinue | Where-Object Path -eq $otherImage)) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($retry -eq 20) { throw 'A worker child survived service shutdown after update' }
    & "$bin\Install-TenuVaultService.ps1" -TenantId $otherId -Remove
    # Neither a repeat nor an older desktop may replace the worker.
    Invoke-UpdateTask $false
    Set-DesktopPackage "$PSScriptRoot\older\win-unpacked"
    Invoke-UpdateTask $false
    $unchanged=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($unchanged.serviceVersion -ne $version -or $unchanged.lastUpdate.time -ne $updated.lastUpdate.time) { throw 'Unexpected automatic reinstall or downgrade' }
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Update -InformationAction Continue
    $restored=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($restored.status.serviceVersion -ne $olderVersion -or $restored.status.lastUpdate.version -ne $olderVersion -or
        $restored.status.revision -ne 1 -or $restored.status.reader.state -ne 'pending') {throw 'Service did not restore state'}
    Test-RoleProfiles
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    if ((Get-Service $name -ErrorAction SilentlyContinue) -or (Test-Path $serviceBin) -or !(Test-Path "$data\state.bin")) { throw 'Removal failed' }
    if (Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'Last service left its update task' }
    Write-Output 'PASS Session 0, named pipe, entitlement refusal, local tick, certificate, policy, automatic upgrade, rollback, manual downgrade, DPAPI restart and removal'
} catch {
    if ($env:GITHUB_ACTIONS -eq 'true') {
        try { Show-StartupDiagnostics } catch { Write-Warning 'Could not collect all startup diagnostics.' }
    }
    throw
} finally {
    if ($cert) { Remove-Item "Cert:\LocalMachine\Root\$($cert.Thumbprint)" -ErrorAction SilentlyContinue }
    if (Get-Service $otherName -ErrorAction SilentlyContinue) {
        & "$bin\Install-TenuVaultService.ps1" -TenantId $otherId -Remove
    }
    if (Test-Path $otherData) { Remove-Item $otherData -Recurse -Force }
    if (Get-Service $name -ErrorAction SilentlyContinue) {
        & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    }
    if (Test-Path $install) {Remove-Item $install -Recurse -Force}
    if (Test-Path $data) {Remove-Item $data -Recurse -Force}
}
