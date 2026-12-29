#Requires -RunAsAdministrator
param([Parameter(Mandatory)][string]$FixtureRuntime)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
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
$otherBin="$env:ProgramFiles\Managed $otherName"
$otherData=Join-Path $env:ProgramData $otherName
$name="TenuVaultBackup-$id"
$install="$env:ProgramFiles\TenuVaultSmoke-$id"
$bin="$install\resources\managed"
$serviceBin="$env:ProgramFiles\Managed $name"
$data="$env:ProgramData\$name"
if ((Test-Path "$env:ProgramFiles\$name") -or (Test-Path "$env:ProgramFiles\$otherName") -or
    (Test-Path $otherBin) -or (Test-Path $otherData) -or (Test-Path $data) -or (Test-Path $install) -or (Test-Path $serviceBin) -or (Get-Service $name -ErrorAction SilentlyContinue)) {throw 'Already present'}
. "$PSScriptRoot\managed-service-roles.ps1"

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
                Get-Content -LiteralPath $file -Tail 160 | Where-Object { $_ -notmatch 'private-contoso-hook|contoso-private-header' } | ForEach-Object { Write-Host $_ }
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
    $originalEncoding = [Console]::OutputEncoding
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Write-Host 'Sign packages'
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
    Write-Host 'Remove partial installation'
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
        Write-Host 'Probe interactive worker'
        Test-WorkerStdio
    }
    Write-Host 'Reject invalid groups'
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
    Write-Host 'Reject writable config'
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
    foreach ($overlap in @("$data\testcopies\", "$data\TestCopies\Other", "$data\Backups\Other")) {
        try {
            & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $admins -SecondaryFolder "$data\TestCopies" -AdditionalFolder $overlap
            throw 'Accepted overlapping copy folders'
        } catch { if ($_.Exception.Message -notlike 'Choose separate folders*') { throw } }
    }
    [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None').Dispose()
    Write-Host 'Install and verify handshake'
    # Configure all three destinations. Leave S3 unchecked so the smoke test never makes an AWS request.
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $admins -SecondaryFolder "$data\TestCopies" -AdditionalFolder "$data\TestCopies2" -S3Bucket 'example-archive' -S3Prefix 'test' -S3Region 'eu-west-1' -S3AccountId '123456789012'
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
    Write-Host 'Reject interactive worker'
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
    function New-SmokePipe {
        return [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeAccessRights]::ReadWrite,
            [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
    }
    $readFrame = '{"request":{"action":"read"}}'
    $activityFrame = '{"request":{"action":"activity"}}'
    # The worker caps JSON at 950000 bytes. Use an unlisted operation so only
    # activity returns the oversized fixture, never ordinary status or diagnostics.
    Write-Host 'Pipe: stage large activity reply'
    $largeFixture = @'
const db = new (require("node:sqlite").DatabaseSync)(process.argv[2])
db.exec("PRAGMA busy_timeout=5000")
if (process.argv[3] === "add") {
  db.prepare("INSERT INTO operations(actor,action) VALUES(?,?)").run("smoke-large", "x".repeat(930000))
} else {
  db.prepare("DELETE FROM operations WHERE actor=?").run("smoke-large")
}
db.close()
'@
    $largeFixture | & $FixtureRuntime --no-warnings - "$data\managed.sqlite" add
    if ($LASTEXITCODE) { throw 'Could not stage large activity reply' }
    foreach ($case in @('idle','idle','idle','half frame','unread','unread','unread','unread large','close mid-reply')) {
        Write-Host "Pipe: $case"
        $held = New-SmokePipe
        $clock = [Diagnostics.Stopwatch]::new()
        try {
            $held.Connect(5000)
            $clock.Start()
            if ($case -eq 'idle') {
                $readFrame | & "$bin\TenuVault.Service.exe" client $id --no-wait | Out-Null
                if ($LASTEXITCODE -ne 5) { throw "Expected a busy service ($LASTEXITCODE)" }
            } else {
                $message = if ($case -eq 'half frame') { $readFrame.Substring(0,14) }
                    elseif ($case -eq 'unread') { $readFrame + [char]10 }
                    else { $activityFrame + [char]10 }
                $frame = [Text.Encoding]::UTF8.GetBytes($message)
                $held.Write($frame,0,$frame.Length)
                if ($case -eq 'close mid-reply') {
                    if ($held.ReadByte() -ne 123) { throw 'Missing start of activity reply' }
                    $held.Dispose()
                }
            }
            $next = Invoke-WorkerCheck $readFrame
            if (!$next.status) { throw "Listener unavailable after $case" }
            if ($case -ne 'close mid-reply' -and $clock.ElapsedMilliseconds -lt 2000) { throw "Premature eviction: $case" }
        } finally {
            $held.Dispose()
            Write-Host "Pipe: $case elapsedMs=$($clock.ElapsedMilliseconds)"
        }
    }
    Write-Host 'Pipe: close immediately after connect'
    foreach ($attempt in 1..5) {
        $held = New-SmokePipe
        try { $held.Connect(5000) } finally { $held.Dispose() }
    }
    Write-Host 'Pipe: verify complete large reply'
    $large = Invoke-WorkerCheck $activityFrame
    if ($large.activity.entries[0].action -cne ('x' * 930000)) { throw 'Incomplete large activity reply' }
    $largeFixture | & $FixtureRuntime --no-warnings - "$data\managed.sqlite" remove
    if ($LASTEXITCODE) { throw 'Could not remove large activity reply' }
    Write-Output "Read status"
    $initial=Invoke-WorkerCheck '{"protocolVersion":2,"request":{"action":"read"}}'
    if ($initial.status.revision -ne 0) {throw ('Initial state failed: error=' + $initial.error + ' revision=' + $initial.status.revision + ' keys=' + (($initial.PSObject.Properties.Name) -join ','))}
    if ($initial.status.serviceVersion -ne $olderVersion -or $initial.status.protocolVersion -ne 2 -or $initial.status.schemaVersion -ne 4) { throw 'Missing version handshake' }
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
    Write-Host 'Save policy and confirm key'
    $enabled=($licensed.Replace('ACTION','save') | ConvertFrom-Json)
    $enabled.request.policy.schedule.enabled=$true
    $denied=Invoke-WorkerCheck ($enabled | ConvertTo-Json -Compress -Depth 10)
    if ($denied.error -notlike 'Verify the service*') { throw 'Unverified reader was accepted' }
    $destinations=$initial.status.copies.destinations
    if ($destinations.Count -ne 3 -or $destinations[2].location.kind -ne 's3') { throw 'Missing deployment destinations' }
    $copyFolders=@($destinations | Where-Object { $_.location.kind -eq 'folder' })
    if ($copyFolders.Count -ne 2 -or $copyFolders[0].location.root -ne "$data\TestCopies" -or $copyFolders[1].location.root -ne "$data\TestCopies2") {
        throw 'Missing copy folders'
    }
    foreach ($copy in $copyFolders) { [void](New-Item $copy.location.root -ItemType Directory) }
    $enabled.request.policy.schedule.enabled=$false
    $enabled.request.policy.secondaryId=$initial.status.secondaryId
    $enabled.request.policy | Add-Member -NotePropertyName additionalId -NotePropertyValue $copyFolders[1].destinationId
    $enabled.request | Add-Member -NotePropertyName connection -NotePropertyValue @{ clientId=$id;name='Contoso Ltd';storage=@{kind='local'} }
    $saved=Invoke-WorkerCheck ($enabled | ConvertTo-Json -Compress -Depth 10)
    foreach ($copy in $copyFolders) {
        if (!(Get-ChildItem -LiteralPath $copy.location.root -Filter '*.check')) { throw ('Destination enrollment failed '+$saved.error) }
    }
    if ($saved.status.connection.clientId -ne $id) { throw 'Operator onboarding missing' }
    if ($saved.status.revision -ne 1) {throw ('Save failed '+$saved.error)}
    $conflict=Invoke-WorkerCheck ($licensed.Replace('ACTION','save'))
    if ($conflict.error -notlike 'Policy changed*') {throw 'Lost edit was not refused'}
    $export=Invoke-WorkerCheck ($licensed.Replace('ACTION','recovery'))
    if ($export.file -notlike 'TVK2.*') {throw 'Service key was unavailable'}
    $ack=Invoke-WorkerCheck ($licensed.Replace('ACTION','saved'))
    if (!$ack.status.savedKey) { throw 'Key acknowledgement failed' }
    Write-Host 'Local copy and recovery index'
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
    foreach ($copy in $copyFolders) {
        $digest = $fixture | & $FixtureRuntime --no-warnings - "$data\managed.sqlite" $copy.destinationId $id
        if ($LASTEXITCODE -or !$digest) { throw 'Could not stage local test data' }
        $scoped = $licensed.Replace('ACTION','retryCopies') | ConvertFrom-Json
        $scoped.request | Add-Member -NotePropertyName destinationId -NotePropertyValue $copy.destinationId
        [void](Invoke-WorkerCheck ($scoped | ConvertTo-Json -Compress -Depth 10))
        for ($attempt=0; $attempt -lt 30; $attempt++) {
            $tick=Invoke-WorkerCheck '{"request":{"action":"read"}}'
            $result=$tick.status.copies.destinations | Where-Object { $_.destinationId -eq $copy.destinationId }
            if ($tick.status.lastTick -and $result.lastObject -eq "$digest.tvc") { break }
            Start-Sleep -Milliseconds 250
        }
        if (!$tick.status.lastTick -or $result.lastObject -ne "$digest.tvc" -or
            (Get-FileHash (Join-Path $copy.location.root "$digest.tvc")).Hash -ne $digest) { throw 'Local service tick did not deliver the fixture' }
        $scoped.request.action = 'index'
        $index = (Invoke-WorkerCheck ($scoped | ConvertTo-Json -Compress -Depth 10)).index
        if ($index.entries.Count -ne 1 -or $index.entries[0].catalog -ne "$digest.tvc" -or $index.destination.root -ne $copy.location.root) {
            throw 'Missing verified service recovery entry'
        }
    }
    function Invoke-UpdateTask([bool]$ExpectFailure) {
        $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName
        if ($task.Principal.UserId -notin @('SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM') -or $task.Triggers.Count -ne 2) {
            throw 'Unexpected task principal or triggers'
        }
        $previous = ($task | Get-ScheduledTaskInfo).LastRunTime
        Start-Sleep -Seconds 1
        $task | Start-ScheduledTask
        $taskClock = [Diagnostics.Stopwatch]::StartNew()
        while ($taskClock.Elapsed.TotalSeconds -lt 150) {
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
    Write-Host 'Second tenant and ACL reset'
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
    Write-Host 'Automatic rollback'
    # Break only the newer runtime. The rollback must restore a responsive worker.
    Rename-Item "$install\icudtl.dat" 'icudtl.disabled'
    Invoke-UpdateTask $true
    $rollback=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($rollback.schemaVersion -ne 4 -or $rollback.serviceVersion -ne $olderVersion -or $rollback.revision -ne 1 -or $rollback.lastUpdate.result -ne 'failed' -or
        $rollback.lastUpdate.version -ne $version -or !$rollback.lastUpdate.time) { throw 'Automatic update rollback failed' }
    Write-Host 'Automatic upgrade'
    Rename-Item "$install\icudtl.disabled" 'icudtl.dat'
    Invoke-UpdateTask $false
    $updated=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($updated.schemaVersion -ne 4 -or $updated.serviceVersion -ne $version -or $updated.lastUpdate.result -ne 'updated' -or
        $updated.lastUpdate.version -ne $version -or !$updated.lastUpdate.time -or
        (Test-Path "$serviceBin.old-*") -or (Test-Path "$serviceBin.new-*")) { throw 'Automatic upgrade failed' }
    $other=(Invoke-WorkerCheck '{"request":{"action":"read"}}' $otherId).status
    if ($other.serviceVersion -ne $version -or $other.lastUpdate.result -ne 'updated') { throw 'Second tenant was not updated' }
    Write-Host 'Stop and remove second tenant'
    $otherImage = "$env:ProgramFiles\Managed $otherName\app\TenuVault.exe"
    Stop-Service -Name $otherName
    for ($retry = 0; $retry -lt 20; $retry++) {
        if (!(Get-Process -Name TenuVault -ErrorAction SilentlyContinue | Where-Object Path -eq $otherImage)) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($retry -eq 20) { throw 'A worker child survived service shutdown after update' }
    & "$bin\Install-TenuVaultService.ps1" -TenantId $otherId -Remove
    Write-Host 'Repeat update and reject downgrade'
    # Neither a repeat nor an older desktop may replace the worker.
    Invoke-UpdateTask $false
    Set-DesktopPackage "$PSScriptRoot\older\win-unpacked"
    Invoke-UpdateTask $false
    $unchanged=(Invoke-WorkerCheck '{"request":{"action":"read"}}').status
    if ($unchanged.serviceVersion -ne $version -or $unchanged.lastUpdate.time -ne $updated.lastUpdate.time) { throw 'Unexpected automatic reinstall or downgrade' }
    Write-Host 'Manual downgrade and persistence'
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Update -InformationAction Continue
    $restored=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($restored.status.mode -ne 'operators' -or $restored.status.schemaVersion -ne 4 -or $restored.status.serviceVersion -ne $olderVersion -or $restored.status.lastUpdate.version -ne $olderVersion -or
        $restored.status.revision -ne 1 -or $restored.status.reader.state -ne 'pending') {throw 'Service did not restore state'}
    $legacy = Invoke-WorkerCheck ($licensed.Replace('ACTION','recovery'))
    if ($legacy.file -cne $export.file -or $restored.status.policy.schedule.time -ne '01:00') { throw 'Operator rights or policy changed during update' }
    Write-Host 'Role profiles'
    Test-RoleProfiles
    Write-Host 'Remove final service'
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
    Write-Host 'Clean up disposable services'
    # Removal supports a missing installation. Use the intact fixture if the desktop copy failed.
    $installer = "$PSScriptRoot\win-unpacked\resources\managed\Install-TenuVaultService.ps1"
    $cleanupFailed = $false
    try {
        $pending = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
        if ($pending -and $pending.State -eq 'Running') { $pending | Stop-ScheduledTask }
    } catch { $cleanupFailed = $true }
    foreach ($tenant in @($otherId,$id)) {
        try {
            if ((Get-Service "TenuVaultBackup-$tenant" -ErrorAction SilentlyContinue) -or
                (Test-Path -LiteralPath "$env:ProgramFiles\Managed TenuVaultBackup-$tenant") -or
                (Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue)) {
                & $installer -TenantId $tenant -Remove
            }
        } catch { $cleanupFailed = $true }
    }
    if ($cert) { Remove-Item "Cert:\LocalMachine\Root\$($cert.Thumbprint)" -ErrorAction SilentlyContinue }
    foreach ($path in @($otherData,$data,$install)) {
        for ($retry=0; $retry -lt 20 -and (Test-Path -LiteralPath $path); $retry++) {
            try { Remove-Item -LiteralPath $path -Recurse -Force } catch { Start-Sleep -Milliseconds 250 }
        }
        if (Test-Path -LiteralPath $path) { $cleanupFailed = $true }
    }
    if ($originalEncoding) { [Console]::OutputEncoding = $originalEncoding }
    if ($cleanupFailed) { throw 'Disposable service cleanup failed' }
}
