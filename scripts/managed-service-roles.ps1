# Dot-sourced by managed-service-smoke.ps1 on a disposable Windows runner.
function Start-ProfileClient($User, $Request, [switch]$FileCheck, [string]$ProfileScript, [switch]$HoldInput) {
    $info = [Diagnostics.ProcessStartInfo]::new("$bin\TenuVault.Service.exe", "client $id")
    if ($Request -is [array]) { $info.Arguments = "session $id" }
    if ($FileCheck -or $ProfileScript) {
        $info.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $check = "try { [void][IO.Directory]::GetFiles('$data\Backups'); exit 1 } catch [UnauthorizedAccessException] { exit 0 } catch { exit 2 }"
        if ($ProfileScript) { $check = $ProfileScript }
        $info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($check))
    }
    $info.WorkingDirectory = $bin
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.LoadUserProfile = $true
    $info.UserName = $User.Name
    $info.Domain = $env:COMPUTERNAME
    $info.Password = $User.Password
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $true
    $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $info.RedirectStandardError = $true
    $child = [Diagnostics.Process]::Start($info)
    [void]$clients.Add($child)
    # Drain both pipes immediately, including when two clients race an edit.
    $output = $child.StandardOutput.ReadToEndAsync()
    [void]$child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    if (!$FileCheck -and !$ProfileScript) {
        foreach ($frame in @($Request)) {
            $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @{request=$frame} -Compress -Depth 20) + "`n")
            $child.StandardInput.BaseStream.Write($bytes,0,$bytes.Length)
        }
    }
    if (!$HoldInput) { $child.StandardInput.Close() }
    return @{Process=$child;Output=$output}
}
function Stop-ProfileClient($Process) {
    try {
        if (!$Process.HasExited) { $Process.Kill(); [void]$Process.WaitForExit(2000) }
    } finally { $Process.Dispose(); [void]$clients.Remove($Process) }
}
function Receive-ProfileClient($Child, [int]$Expected=0) {
    try {
        if (!$Child.Process.WaitForExit(30000)) { throw 'Profile client timed out' }
        if ($Child.Process.ExitCode -ne $Expected) { throw "Unexpected profile exit code $($Child.Process.ExitCode)" }
        foreach ($line in ($Child.Output.Result -split "`n")) {
            if ($line.Trim()) { ConvertFrom-Json -InputObject $line }
        }
    } finally { Stop-ProfileClient $Child.Process }
}
function Get-HelperMode {
    $mode = @(& $helper mode $id)
    if ($LASTEXITCODE -or $mode.Count -ne 1) { throw "Could not read registration mode ($LASTEXITCODE)" }
    return $mode[0]
}
function Assert-Refused($User, $Request, $Code='denied') {
    $requests = @($Request)
    $replies = @(Receive-ProfileClient (Start-ProfileClient $User $Request))
    if ($replies.Count -ne $requests.Count) { throw 'Missing refusal response' }
    for ($i=0; $i -lt $requests.Count; $i++) {
        $reply = $replies[$i]
        if ($reply.code -ne $Code -or $reply.file -or $reply.page -or $reply.access -or $reply.activity) {
            throw "Expected $Code for $($requests[$i].action), got $($reply.code)"
        }
    }
}

function Test-SharedHistory {
    $key = (Receive-ProfileClient (Start-ProfileClient $admin @{action='recovery'})).file
    if (!$key -or $key -cne $export.file) { throw 'Administrator could not retrieve the original service key' }
    $custody = Receive-ProfileClient (Start-ProfileClient $custodian @{action='recovery'})
    if ($custody.file -cne $key -or $custody.status.rights.'raw.export' -or $custody.status.rights.'access.manage') {
        throw 'Explicit key export was not isolated from raw export and administration'
    }
    $lines = @($key | & $FixtureRuntime --no-warnings "$PSScriptRoot\seed.mjs" "$data\Backups" $id)
    if ($LASTEXITCODE -or $lines.Count -ne 1 -or $lines[0] -notmatch '^[a-f0-9]{64}$') { throw 'Failed to seed encrypted history' }
    $digest = $lines[0]
    Receive-ProfileClient (Start-ProfileClient $viewer $read -FileCheck)
    $folder = 'backup-2026-12-16-010000'
    $item = @{action='broker';query=@{operation='get';container='intune-backups';name="$folder/DeviceConfigurations/one.json"}}
    foreach ($user in @($viewer,$restore,$raw)) {
        $reply = Receive-ProfileClient (Start-ProfileClient $user $item)
        $page = $reply.page
        if (!$page.data) { throw "History read failed: $($reply.code)" }
        $bytes = [Convert]::FromBase64String($page.data)
        $body = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','') } finally { $sha.Dispose() }
        if ($actual -ne $page.digest) { throw 'Page digest does not match the data' }
        if ($body.displayName -ne 'Contoso Wi-Fi') { throw 'Wrong shared item' }
        if ($user.Sid -eq $viewer.Sid) {
            if ($body.installCommandLine -ne '[redacted by Windows service]' -or $body.encodedSettingXml -ne '[redacted by Windows service]' -or
                $body.settings[0].appConfigKeyValue -ne '[redacted by Windows service]') { throw 'Opaque setting exposed' }
            if (!$page.redacted -or $actual -eq $digest -or $body.password -ne '[redacted by Windows service]') { throw 'Viewer received a secret' }
        } elseif ($page.redacted -or $actual -ne $digest) { throw 'Expected original bytes for authorized reader' }
        if ([bool]$reply.status.rights.'raw.export' -ne ($user.Sid -eq $raw.Sid) -or
            [bool]$reply.status.rights.restore -ne ($user.Sid -eq $restore.Sid)) { throw 'Raw and restore grants were combined' }
    }
    foreach ($user in @($operator,$admin,$auditor,$custodian)) { Assert-Refused $user $item }
    $item.query.name = "$folder/metadata.json"
    foreach ($user in @($viewer,$restore)) {
        $page = (Receive-ProfileClient (Start-ProfileClient $user $item)).page
        $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($page.data))
        if ($text.Contains('ConditionalAccessPolicies') -or !$text.Contains('DeviceConfigurations/one')) { throw 'Incorrect single-workload inventory' }
        if (($user.Sid -eq $viewer.Sid) -eq $text.Contains($digest)) { throw 'Incorrect manifest fingerprint visibility' }
    }
    $item.query.name = "$folder/ConditionalAccessPolicies/other.json"
    foreach ($user in @($viewer,$raw,$restore)) { Assert-Refused $user $item }
    foreach ($user in @($viewer,$operator,$restore,$auditor,$raw)) {
        Assert-Refused $user @(@{action='recovery'},@{action='saved'},@{action='access'})
    }
}

function Test-SharedSettings {
    $notification = @{action='notifications';channels=@(@{kind='webhook';url='https://contoso.example/private-contoso-hook'
        headerName='X-Auth';headerValue='contoso-private-header'})}
    $saved = Receive-ProfileClient (Start-ProfileClient $admin $notification)
    if ($saved.status.channels[0].host -ne 'contoso.example' -or !$saved.status.channels[0].hasSecret) { throw 'Channel save failed' }
    Assert-Refused $operator $notification
    Assert-Refused $admin @{action='notifications';channels=@(@{kind='webhook';url='https://169.254.169.254/hook'})} 'channel'
    Write-Host 'Roles: Desktop audit and activity'
    $entry = @{id=[Guid]::NewGuid().ToString();timestamp='2025-01-02T03:04:05.000Z';eventType='RESTORE_COMPLETED'
        result='SUCCESS';severity='INFO';action='Windows service activity';windowsSid=$admin.Sid
        user=@{id=$id;tenantId=$id;name='Example';email='test@example.org'}
        resource=@{type='backup';id=$id;name='Example'};context=@{ipAddress='unknown';userAgent='desktop'}}
    Assert-Refused $viewer @{action='audit';entry=$entry} 'invalid'
    $entry.action='Restore backup as policy copies'
    $receipt = Receive-ProfileClient (Start-ProfileClient $viewer @{action='audit';entry=$entry})
    if (!$receipt.status) { throw 'Offline desktop audit delivery failed' }
    $query = @{operation='get';container='audit-logs';name="2025/01/02/audit-log-20250102-event-$($entry.id).json"}
    $auditPage = (Receive-ProfileClient (Start-ProfileClient $auditor @{action='broker';query=$query})).page
    $stored = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($auditPage.data)) | ConvertFrom-Json).entries[0]
    if ($stored.windowsSid -ne $viewer.Sid -or !$stored.desktopReceivedAt -or $stored.details.source -ne 'desktop') { throw 'Desktop submission lost its service stamp' }
    Assert-Refused $viewer @{action='activity'}
    $restricted = Receive-ProfileClient (Start-ProfileClient $viewer $read)
    if ($restricted.status.PSObject.Properties['channels']) { throw 'Viewer could see service channels' }
    $activity = Receive-ProfileClient (Start-ProfileClient $auditor @{action='activity'})
    if (!($activity.activity.entries | Where-Object { $_.action -eq 'notifications' -and $_.result -eq 'succeeded' -and $_.actor -eq $admin.Sid })) {
        throw 'Missing notification activity'
    }
    $markers = 'private-contoso-hook|contoso-private-header'
    foreach ($source in @{status=$saved;restrictedStatus=$restricted;activity=$activity}.GetEnumerator()) {
        if ((ConvertTo-Json -InputObject $source.Value -Compress -Depth 20) -match $markers) {
            throw "Channel secret exposed in $($source.Key)"
        }
    }
    function Count-ChannelMatches($Files) {
        return @($Files | Select-String -Pattern $markers).Count
    }
    $probe = New-TemporaryFile
    try {
        [IO.File]::WriteAllText($probe.FullName, 'private-contoso-hook')
        if ((Count-ChannelMatches $probe) -ne 1) { throw 'Log marker check failed' }
    } finally { Remove-Item -LiteralPath $probe.FullName -Force }
    $logs = @(Get-ChildItem "$data\Logs" -File -Recurse)
    if ((Count-ChannelMatches $logs) -gt 0) { throw 'Channel secret exposed in logs' }
    $cleared = Receive-ProfileClient (Start-ProfileClient $admin @{action='notifications';channels=@()})
    if ($cleared.status.channels -isnot [array] -or $cleared.status.channels.Count -ne 0) { throw 'Channel clear failed' }

    foreach ($user in @($admin,$viewer,$restore,$auditor)) { Assert-Refused $user @{action='run'} }
    Write-Host 'Roles: Run and policy permissions'
    # The disposable reader is intentionally unverified. Only a permitted run reaches this prerequisite.
    $run = Receive-ProfileClient (Start-ProfileClient $operator @{action='run'})
    if ($run.error -notlike 'Verify the service certificate*') { throw 'Backup Operator did not reach reader verification' }
    $status = (Receive-ProfileClient (Start-ProfileClient $operator $read)).status
    $change = @{action='save';expected=$status.revision;policy=$status.policy}
    $change.policy.retentionDays = 42
    Assert-Refused $operator $change
    $change.policy | Add-Member -NotePropertyName selection -NotePropertyValue @{services=@('intune','conditionalAccess')} -Force
    $both = Receive-ProfileClient (Start-ProfileClient $admin $change)
    if ($both.status.workloads.Count -ne 2 -or $both.status.retentionDays -ne 42) { throw 'Administrator policy edit failed' }
    $change.expected = $both.status.revision
    $change.policy.schedule.time = '04:00'
    Assert-Refused $operator $change
    Assert-Refused $operator @{action='run'}
}

function Test-ExpiredAccess {
    [Console]::WriteLine('REQUEST_SHORT_GRANT')
    [Console]::Out.Flush()
    # Console.In is a synchronized reader whose ReadLineAsync can block the caller.
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
    try {
        $grant = $reader.ReadLineAsync()
        if (!$grant.Wait(15000)) { throw 'Timed out waiting for short license fixture' }
        $token = $grant.Result
    } finally { $reader.Dispose() }
    if (!$token) { throw 'Short license fixture missing' }
    $granted = Invoke-WorkerCheck (@{token=$token;request=$read} | ConvertTo-Json -Compress)
    if (!$granted.status.expires -or [DateTimeOffset]$granted.status.expires -gt [DateTimeOffset]::UtcNow.AddSeconds(12)) {
        throw 'Short license fixture was not accepted'
    }
    for ($i=0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 500
        $after = Invoke-WorkerCheck '{"request":{"action":"read"}}'
        if (!$after.status.expires) { break }
    }
    if ($after.status.mode -ne 'roles' -or $after.status.expires) { throw 'Expected expired roles service' }
    $history = Receive-ProfileClient (Start-ProfileClient $viewer @{action='broker';query=@{
        operation='get';container='intune-backups';name='backup-2026-12-16-010000/DeviceConfigurations/one.json'}})
    if (!$history.page.redacted -or !$history.page.data) { throw 'Expired license changed Viewer history access' }
    Assert-Refused $viewer @{action='recovery'}
    Assert-Refused $admin @{action='recovery'} 'entitlement'
    $audit = Receive-ProfileClient (Start-ProfileClient $auditor @{action='activity'})
    if (@($audit.activity.entries | Where-Object { $_ }).Count -eq 0) { throw 'Expiry blocked activity' }
    $snapshot = (Invoke-WorkerCheck '{"request":{"action":"access"}}').access
    $extra = @{sid=$viewer.Sid;role='auditor';workloads=@('intune')}
    Assert-Refused $admin @{action='saveAccess';expected=$snapshot.revision;assignments=@($snapshot.assignments)+@($extra)} 'entitlement'
    $remove = @{action='saveAccess';expected=$snapshot.revision;assignments=@($access.assignments)}
    $removed = Invoke-WorkerCheck (@{request=$remove} | ConvertTo-Json -Compress -Depth 12)
    if ($removed.access.revision -ne ($snapshot.revision + 1)) { throw 'Assignment removal failed' }
    Receive-ProfileClient (Start-ProfileClient $viewer $read) 4
}

# The runner can be on a non-default window station. Open its actual USER objects
# with WRITE_DAC, snapshot just their DACLs and restore them in reverse order.
function Initialize-DesktopAccess {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

public sealed class SmokeDesktopAccess : IDisposable {
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder name, int size, out int needed);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenWindowStation(string name, bool inherit, int access);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenDesktop(string name, int flags, bool inherit, int access);
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool GetUserObjectSecurity(IntPtr handle, ref int info, byte[] buffer, int size, out int needed);
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool SetUserObjectSecurity(IntPtr handle, ref int info, byte[] buffer);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
    [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr handle);

    readonly bool desktop;
    readonly IntPtr handle;
    readonly byte[] original;

    public SmokeDesktopAccess(bool desktop) {
        this.desktop = desktop;
        IntPtr current = desktop ? GetThreadDesktop(GetCurrentThreadId()) : GetProcessWindowStation();
        var name = new StringBuilder(512);
        int needed;
        if (!GetUserObjectInformation(current, 2, name, name.Capacity * 2, out needed))
            throw new Win32Exception();
        // READ_CONTROL | WRITE_DAC. Desktop security also requires READOBJECTS and WRITEOBJECTS.
        handle = desktop ? OpenDesktop(name.ToString(), 0, false, 0x60081)
                         : OpenWindowStation(name.ToString(), false, 0x60000);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        try {
            int info = 4;
            GetUserObjectSecurity(handle, ref info, null, 0, out needed);
            original = new byte[needed];
            if (!GetUserObjectSecurity(handle, ref info, original, needed, out needed))
                throw new Win32Exception();
        } catch { Close(); throw; }
    }

    public void Grant(string[] users) {
        var descriptor = new RawSecurityDescriptor(original, 0);
        var acl = descriptor.DiscretionaryAcl;
        if (acl == null) throw new InvalidOperationException("Missing desktop DACL");
        foreach (string user in users) {
            // Object-specific rights and READ_CONTROL only. No WRITE_DAC or WRITE_OWNER.
            acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
                desktop ? 0x201ff : 0x2037f, new SecurityIdentifier(user), false, null));
        }
        var bytes = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(bytes, 0);
        Set(bytes);
    }

    void Set(byte[] bytes) {
        int info = 4;
        if (!SetUserObjectSecurity(handle, ref info, bytes)) throw new Win32Exception();
    }
    void Close() {
        if (desktop) CloseDesktop(handle);
        else CloseWindowStation(handle);
    }
    public void Dispose() {
        try { Set(original); } finally { Close(); }
    }
}
'@
}

function Test-PackagedProfiles($Driver) {
    $apps = @()
    $station = $desktop = $null
    $phase = 'window station permissions'
    try {
        Initialize-DesktopAccess
        $sids = [string[]]@($admin.Sid,$viewer.Sid)
        $station = [SmokeDesktopAccess]::new($false)
        $station.Grant($sids)
        $phase = 'desktop permissions'
        $desktop = [SmokeDesktopAccess]::new($true)
        $desktop.Grant($sids)
        foreach ($user in @($admin,$viewer)) {
            $phase = "prepare profile $($user.Name)"
            $homePath = (Get-CimInstance Win32_UserProfile -Filter "SID='$($user.Sid)'").LocalPath
            if (!$homePath) { throw 'Missing loaded user profile path' }
            $dir = Join-Path $homePath 'AppData\Local\TenuVaultSmoke'
            # Keep HKCU loaded while the elevated runner writes the update policy.
            # Software\Policies can be read-only for a standard user.
            $preparation = Start-ProfileClient $user $null -ProfileScript '[void][Console]::ReadLine()' -HoldInput
            try {
                $hive = [Microsoft.Win32.Registry]::Users.OpenSubKey($user.Sid,$true)
                if (!$hive) { throw 'Profile registry hive was not loaded' }
                try {
                    $key = $hive.CreateSubKey('Software\Policies\TenuVault')
                    try { $key.SetValue('DisableAutoUpdate',1,[Microsoft.Win32.RegistryValueKind]::DWord) }
                    finally { $key.Dispose() }
                } finally { $hive.Dispose() }
            } finally { $preparation.Process.StandardInput.Close() }
            Receive-ProfileClient $preparation
            $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
            try { $listener.Start(); $port = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
            if ($apps.Count -and $apps[0].Port -eq $port) { throw 'Duplicate debugging port' }
            $phase = "launch $($user.Name) on loopback port $port"
            Write-Host "Desktop profiles: $phase"
            $info = [Diagnostics.ProcessStartInfo]::new("$install\TenuVault.exe")
            $info.Arguments = "--user-data-dir=`"$dir`" --remote-debugging-port=$port --proxy-server=http://127.0.0.1:1 --disable-gpu"
            $info.WorkingDirectory = $install
            $info.UseShellExecute = $false
            $info.LoadUserProfile = $true
            $info.UserName = $user.Name
            $info.Domain = $env:COMPUTERNAME
            $info.Password = $user.Password
            $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
            $child = [Diagnostics.Process]::Start($info)
            $apps += @{Process=$child;Port=$port;User=$user;Dir=$dir}
            $child.StandardInput.Close()
            [void]$child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
            [void]$child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        }
        $phase = 'renderer driver'
        # Parentheses keep native arguments scalar in Windows PowerShell.
        & $FixtureRuntime --no-warnings $Driver --profiles $id ($apps[0].Port) ($admin.Sid) ($apps[1].Port) ($viewer.Sid) ($viewerGroup.SID.Value)
        if ($LASTEXITCODE) { throw "Desktop driver failed ($LASTEXITCODE)" }
        $phase = 'cross-profile directory and file access'
        foreach ($app in $apps) {
            if (!(Test-Path -LiteralPath "$($app.Dir)\app-state.bin" -PathType Leaf)) { throw 'Packaged app did not create its profile store' }
            $other = $apps | Where-Object { $_.Port -ne $app.Port }
            $check = @'
try { [void][IO.Directory]::GetFiles('OTHER'); exit 1 } catch [UnauthorizedAccessException] {} catch { exit 2 }
try { [void][IO.File]::ReadAllBytes('OTHER\app-state.bin'); exit 3 } catch [UnauthorizedAccessException] {} catch { exit 4 }
exit 0
'@
            Receive-ProfileClient (Start-ProfileClient $app.User $null -ProfileScript ($check.Replace('OTHER',$other.Dir.Replace("'","''"))))
        }
        foreach ($app in $apps) {
            if ($app.Process.HasExited) { throw 'Packaged desktop exited before cleanup' }
        }
    } finally {
        Write-Host "Desktop profiles: last phase $phase"
        $failed = $false
        foreach ($app in $apps) {
            $child = $app.Process
            try {
                if ($child.HasExited) {
                    Write-Host "Desktop $($app.User.Name) exited with code $($child.ExitCode)"
                } else {
                    Write-Host "Stopping desktop $($app.User.Name) PID $($child.Id)"
                    & "$env:SystemRoot\System32\taskkill.exe" /PID $child.Id /T /F | Out-Null
                }
            } catch { Write-Warning $_.Exception.Message }
        }
        # A browser crash or a failed tree kill can leave Chromium and pipe clients behind.
        try {
            foreach ($proc in Get-CimInstance Win32_Process -Filter "Name='TenuVault.exe' OR Name='TenuVault.Service.exe'") {
                if ($proc.ExecutablePath -notin @("$install\TenuVault.exe",$helper)) { continue }
                try { $owner = (Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid }
                catch {
                    if (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) { throw }
                    continue
                }
                if ($owner -in $sids) {
                    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
                }
            }
        } catch { Write-Warning $_.Exception.Message; $failed = $true }
        foreach ($app in $apps) {
            try {
                if (!$app.Process.WaitForExit(5000)) { throw 'Desktop process did not stop' }
                if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $app.Port) {
                    throw "Debug port $($app.Port) still listening"
                }
            } catch { Write-Warning $_.Exception.Message; $failed = $true }
            finally { $app.Process.Dispose() }
        }
        foreach ($acl in @($desktop,$station)) {
            if ($null -ne $acl) {
                try { $acl.Dispose() } catch { Write-Warning $_.Exception.Message; $failed = $true }
            }
        }
        if ($failed) { throw 'Could not clean up packaged desktops or restore USER permissions' }
    }
}

# Exercise ShouldProcess in a real runspace without reading a console or localizing prompt text.
function Invoke-InstallerPromptTest([string]$Command, [hashtable]$Variables, [int]$Expected, [bool]$Yes = $true) {
    if (!('InstallerTestHost' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Globalization;
using System.Management.Automation;
using System.Management.Automation.Host;
using System.Security;

public class InstallerTestHost : PSHost {
    public readonly InstallerTestUI Answers = new InstallerTestUI();
    public override PSHostUserInterface UI { get { return Answers; } }
    public override string Name { get { return "InstallerTest"; } }
    public override Version Version { get { return new Version(1,0); } }
    readonly Guid id = Guid.NewGuid();
    public override Guid InstanceId { get { return id; } }
    public override CultureInfo CurrentCulture { get { return CultureInfo.CurrentCulture; } }
    public override CultureInfo CurrentUICulture { get { return CultureInfo.CurrentUICulture; } }
    public override void EnterNestedPrompt() { throw new NotSupportedException(); }
    public override void ExitNestedPrompt() { throw new NotSupportedException(); }
    public override void SetShouldExit(int code) { throw new NotSupportedException(); }
    public override void NotifyBeginApplication() {}
    public override void NotifyEndApplication() {}
}
public class InstallerTestUI : PSHostUserInterface {
    public int Count;
    public bool Yes;
    public override int PromptForChoice(string caption, string message, Collection<ChoiceDescription> choices, int fallback) {
        return ++Count == 1 && Yes ? 0 : 2; // Yes once, then No. The caller asserts the count.
    }
    public override PSHostRawUserInterface RawUI { get { return null; } }
    public override string ReadLine() { throw new NotSupportedException(); }
    public override SecureString ReadLineAsSecureString() { throw new NotSupportedException(); }
    public override Dictionary<string,PSObject> Prompt(string c,string m,Collection<FieldDescription> f) { throw new NotSupportedException(); }
    public override PSCredential PromptForCredential(string c,string m,string u,string t) { throw new NotSupportedException(); }
    public override PSCredential PromptForCredential(string c,string m,string u,string t,PSCredentialTypes a,PSCredentialUIOptions b) { throw new NotSupportedException(); }
    public override void Write(string s) {}
    public override void Write(ConsoleColor f, ConsoleColor b, string s) {}
    public override void WriteLine(string s) {}
    public override void WriteErrorLine(string s) {}
    public override void WriteDebugLine(string s) {}
    public override void WriteVerboseLine(string s) {}
    public override void WriteWarningLine(string s) {}
    public override void WriteProgress(long id, ProgressRecord p) {}
}
'@
    }
    $testHost = [InstallerTestHost]::new()
    $testHost.Answers.Yes = $Yes
    $space = [RunspaceFactory]::CreateRunspace($testHost)
    $ps = [PowerShell]::Create()
    try {
        $space.Open()
        $ps.Runspace = $space
        foreach ($key in $Variables.Keys) { $space.SessionStateProxy.SetVariable($key,$Variables[$key]) }
        $failure = $null
        try { $null = $ps.AddScript('$ErrorActionPreference = "Stop"; ' + $Command).Invoke() }
        catch { $failure = $_ }
        if ($ps.Streams.Error.Count) { $failure = $ps.Streams.Error[0] }
        if ($testHost.Answers.Count -ne $Expected) { throw "Expected $Expected confirmations, got $($testHost.Answers.Count). $failure" }
        if ($failure) { throw $failure }
        if ($ps.HadErrors) { throw 'Installer runspace failed without an error record.' }
    } finally { $ps.Dispose(); $space.Dispose() }
}

function Get-SwitchState {
    $service = Get-CimInstance Win32_Service -Filter "Name='$name'"
    if ($service.State -ne 'Running' -or !$service.ProcessId) { throw 'Expected a running service' }
    if (@(Get-ChildItem -LiteralPath $data -Directory -Force | Where-Object { $_.Name -match '^(switch|install)-' }).Count) {
        throw 'Unexpected service snapshot'
    }
    # Exclude mutable SQLite files, logs and tick records. Allow the worker to keep its handles.
    $service.PathName
    $service.StartName
    $service.StartMode
    [bool]$service.DelayedAutoStart
    $service.ProcessId
    (Get-Process -Id $service.ProcessId).StartTime.ToUniversalTime().Ticks
    foreach ($path in @($data,"$data\Backups","$data\deployment.json","$data\state.bin")) {
        (Get-Acl -LiteralPath $path).Sddl
    }
    foreach ($file in @('deployment.json','state.bin','service.key')) {
        $stream = [IO.File]::Open("$data\$file",'Open','Read','ReadWrite,Delete')
        try { (Get-FileHash -InputStream $stream -ErrorAction Stop).Hash }
        finally { $stream.Dispose() }
    }
}

function Test-RoleProfiles {
    $clients = [Collections.ArrayList]::new()
    $usersCreated = @()
    $groupsCreated = @()
    $installer = "$bin\Install-TenuVaultService.ps1"
    $helper = "$bin\TenuVault.Service.exe"
    try {
        Write-Host 'Roles: Create users and groups'
        foreach ($role in @('viewer','operator','outside','admin','restore','auditor','raw','custodian')) {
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
        $viewer,$operator,$outside,$admin,$restore,$auditor,$raw,$custodian = $usersCreated
        $viewerGroup,$operatorGroup,$outsideGroup,$adminGroup,$restoreGroup,$auditorGroup,$rawGroup,$custodianGroup = $groupsCreated
        Write-Host 'Roles: Resolve group and check mode'
        $lookup = & $helper resolve "$env:COMPUTERNAME\$($viewerGroup.Name)"
        if ($LASTEXITCODE -or !$lookup) { throw "Group lookup failed ($LASTEXITCODE)" }
        $resolved = $lookup | ConvertFrom-Json
        if ($resolved.sid -ne $viewerGroup.SID.Value -or $resolved.kind -ne 'group') { throw 'Incorrect group lookup' }
        if ((Get-HelperMode) -ne 'operators') { throw 'Expected initial operators registration' }
        Write-Host 'Roles: Roll back failed role switch'
        # Exercise the actual rollback after the worker changed the schema and the live ACL.
        & {
            $errors = $null
            $ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$null,[ref]$errors)
            if ($errors.Count) { throw $errors[0] }
            foreach ($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
                . ([scriptblock]::Create($definition.Extent.Text))
            }
            $existing = Get-CimInstance Win32_Service -Filter "Name='$name'"
            $root = $data
            $before = [IO.File]::ReadAllText("$root\deployment.json")
            $acl = (Get-Acl "$root\Backups").Sddl
            function Start-CheckedService {
                if ($worker['managed.sqlite'] -and (Get-ServiceFileHash "$root\managed.sqlite") -ceq $worker['managed.sqlite']) {
                    throw 'Restored the failed database'
                }
                if (!(Test-Path "$root\switch-*\rollback.started.json") -or (Test-Path "$root\switch-*\rollback.json")) {
                    throw 'Startup with a pending rollback manifest'
                }
                Start-Service -Name $name
                Assert-ServiceRecovery $root (Get-CimInstance Win32_Service -Filter "Name='$name'")
                if ((Get-HelperMode) -eq 'roles') { throw 'Injected health failure' }
            }
            # Exercise removal and reinstall against an isolated, unregistered installation snapshot.
            & {
                $probe = [Guid]::NewGuid()
                $folder = Join-Path $env:ProgramData "TenuVaultBackup-$probe"
                $pending = Join-Path $folder ('install-' + [Guid]::NewGuid())
                [void](New-Item $folder -ItemType Directory)
                try {
                    Assert-ServiceRecovery $folder $null
                    [IO.File]::WriteAllText("$folder\managed.sqlite",'original')
                    $files = Save-ServiceData $folder $pending
                    Write-ServiceRecovery $pending $files $null $null
                    $refused = $false
                    try { Assert-ServiceRecovery $folder $null } catch {
                        $refused = $_.Exception.Message.Contains($folder) -and $_.Exception.Message -like '*S-1-5-*Disable inheritance*'
                    }
                    if (!$refused) { throw 'Accepted an inherited service data ACL with pending recovery' }
                    & icacls.exe $folder /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
                    if ($LASTEXITCODE) { throw 'Cannot protect test data' }
                    & icacls.exe $folder /setowner '*S-1-5-32-544' | Out-Null
                    if ($LASTEXITCODE) { throw 'Cannot set test data owner' }
                    [IO.File]::Delete("$folder\managed.sqlite")
                    & $installer -TenantId $probe -Remove -Confirm:$false
                    $blocked = $false
                    try { & $installer -TenantId $probe -OperatorGroup Administrators -Confirm:$false }
                    catch { $blocked = $_.Exception.Message -like '*Unfinished service recovery*' -and $_.Exception.Message.Contains($pending) }
                    if (!$blocked -or !(Test-Path "$pending\rollback.json")) { throw 'Reinstallation bypassed pending recovery' }
                    Move-ServiceRecovery $pending 'rollback.json' 'rollback.started.json'
                    [IO.File]::WriteAllText("$folder\managed.sqlite",'newer')
                    [IO.File]::WriteAllText("$folder\service.key",'only key')
                    Assert-ServiceRecovery $folder $null
                    Move-ServiceRecovery $pending 'rollback.started.json' 'rollback.json'
                    $blocked = $false
                    try { Assert-ServiceRecovery $folder $null } catch { $blocked = $_.Exception.Message -like '*Unfinished service recovery*' }
                    if (!$blocked) { throw 'Rearmed snapshot did not block' }
                    $snapshot = $pending
                    & ([scriptblock]::Create((Get-HealthyServiceCommand)))
                    Assert-ServiceRecovery $folder $null
                    if ([IO.File]::ReadAllText("$folder\service.key") -ne 'only key') { throw 'Lost newer key' }
                } finally { Remove-Item -LiteralPath $folder -Recurse -Force }
            }
            $mode = Get-ServiceStartMode $existing
            function Move-ServiceFile($Source,$Destination) {
                $file = Split-Path $Source -Leaf
                if ($Destination -like '*\failed-*\*') { $worker[$file] = Get-ServiceFileHash $Source }
                if ($interrupt -and $Source -like '*\switch-*\managed.sqlite') { throw 'Injected restore failure' }
                [IO.File]::Move($Source,$Destination)
            }
            foreach ($interrupt in @($false,$true)) {
                $worker = @{}
                $prior = @(Get-ChildItem $root -Directory -Filter 'failed-*' | ForEach-Object FullName)
                $failure = $null
                try { & { $bin = $serviceBin; Set-RoleAccess 'S-1-5-32-544' } } catch { $failure = $_.Exception.Message }
                if ($interrupt) {
                    if ($failure -notlike '*may be Disabled*Injected restore failure*' -or
                        (Get-ServiceStartMode (Get-CimInstance Win32_Service -Filter "Name='$name'")) -ne 'disabled') {
                        throw "Expected a disabled service after interruption: $failure"
                    }
                    $refused = $false
                    try { Start-Service -Name $name -ErrorAction Stop } catch { $refused = $true }
                    if (!$refused -or (Get-Service $name).Status -ne 'Stopped') { throw 'Partial restore could start' }
                    $snapshot = (Get-ChildItem $root -Directory -Filter 'switch-*').FullName
                    $blocked = $false
                    try { & $installer -TenantId $id -Update -Confirm:$false }
                    catch { $blocked = $_.Exception.Message -like '*Unfinished service recovery*' -and $_.Exception.Message.Contains($snapshot) }
                    if (!$blocked) { throw 'Update bypassed pending recovery' }
                    $recovery = Get-Content "$snapshot\rollback.json" -Raw -Encoding UTF8 | ConvertFrom-Json
                    if (!$recovery.WasRunning) { throw 'Missing original running state' }
                    foreach ($entry in $recovery.Files) {
                        if ($entry.Absent) {
                            if (Test-Path -LiteralPath $entry.Path) { throw "Unexpected file $($entry.Path)" }
                            continue
                        }
                        if (!(Test-Path -LiteralPath $entry.Path)) {
                            if ($entry.Path -match '(service\.key|state\.bin)$') { throw 'Database restored before keys' }
                            [IO.File]::Move($entry.Saved,$entry.Path)
                        }
                        Assert-ServiceCopy $entry $entry.Path
                    }
                    # Execute the same PowerShell commands printed for the administrator.
                    & ([scriptblock]::Create((Get-ServiceRecoveryCommands)))
                    if (!(Test-Path "$snapshot\rollback.complete.json")) { throw 'Recovery did not retire the manifest' }
                    Assert-ServiceRecovery $root $existing
                    Remove-ServiceSnapshot $snapshot
                } elseif ($failure -ne 'Injected health failure') { throw "Unexpected rollback: $failure" }
                $kept = @(Get-ChildItem $root -Directory -Filter 'failed-*' | Where-Object { $_.FullName -notin $prior })
                if ($kept.Count -ne 1) { throw 'Expected one new failed worker directory' }
                foreach ($file in @('managed.sqlite','service.key','state.bin')) {
                    if (!$worker[$file] -or (Get-ServiceFileHash (Join-Path $kept[0].FullName $file)) -cne $worker[$file]) {
                        throw "Lost failed worker $file"
                    }
                }
                $restored = (Invoke-WorkerCheck '{"request":{"action":"read"}}').status
                $current = Get-CimInstance Win32_Service -Filter "Name='$name'"
                if ($current.PathName -cne $existing.PathName -or (Get-ServiceStartMode $current) -ne $mode -or
                    $restored.revision -ne 1 -or $restored.policy.schedule.time -ne '01:00' -or
                    $restored.schemaVersion -ne 4 -or $restored.mode -ne 'operators' -or
                    (Get-Acl "$root\Backups").Sddl -ne $acl -or [IO.File]::ReadAllText("$root\deployment.json") -cne $before) {
                    throw 'Roles switch rollback failed'
                }
            }
        }
        Write-Host 'Roles: Enable roles and test session'
        $before = Get-SwitchState
        & $installer -TenantId $id -EnableRoles -AdministratorGroup Administrators -WhatIf
        if (Compare-Object $before (Get-SwitchState) -SyncWindow 0 -CaseSensitive) { throw 'WhatIf changed service, permissions or data' }
        $switch = '& $installer -TenantId $id -EnableRoles -AdministratorGroup Administrators -Confirm'
        Invoke-InstallerPromptTest $switch @{ installer=$installer; id=$id } 1 $false
        if (Compare-Object $before (Get-SwitchState) -SyncWindow 0 -CaseSensitive) { throw 'Cancelled switch changed service, permissions or data' }
        Invoke-InstallerPromptTest $switch @{ installer=$installer; id=$id } 1
        if ((Get-HelperMode) -ne 'roles') { throw 'Missing roles registration' }
        $session = @(@('{"request":{"action":"read"}}','{"request":{"action":"read"}}') | & $helper session $id)
        if ($LASTEXITCODE -or $session.Count -ne 2) { throw 'Session did not handle consecutive requests' }
        foreach ($reply in $session) {
            if (($reply | ConvertFrom-Json).status.mode -ne 'roles') { throw 'Session lost its access mode' }
        }
        Write-Host 'Roles: Assign roles and check isolation'
        $access = (Invoke-WorkerCheck '{"request":{"action":"access"}}').access
        $entries = @($access.assignments) + @(
            @{sid=$viewerGroup.SID.Value;role='viewer';workloads=@('intune')},
            @{sid=$operatorGroup.SID.Value;role='backupOperator';workloads=@('intune')},
            @{sid=$restoreGroup.SID.Value;role='restoreOperator';workloads=@('intune')},
            @{sid=$auditorGroup.SID.Value;role='auditor';workloads=@('intune')},
            @{sid=$rawGroup.SID.Value;role='viewer';workloads=@('intune');sensitive=@('raw.export')},
            @{sid=$custodianGroup.SID.Value;role='auditor';workloads=@('intune');sensitive=@('recovery.key')},
            @{sid=$adminGroup.SID.Value;role='administrator';workloads=@('intune','entra')}
        )
        $edit = @{action='saveAccess';expected=$access.revision;assignments=$entries}
        $saved = Invoke-WorkerCheck (@{request=$edit} | ConvertTo-Json -Compress -Depth 12)
        if ($saved.status.schemaVersion -ne 5 -or $saved.access.revision -ne 2) { throw 'Role assignments failed' }
        $read = @{action='read'}
        $result = Receive-ProfileClient (Start-ProfileClient $viewer $read)
        if ($result.status.caller -ne $viewer.Sid -or $result.status.policy -or !$result.status.rights.'history.read') { throw 'Viewer identity or scope failed' }
        Receive-ProfileClient (Start-ProfileClient $outside $read) 4
        Write-Host 'Roles: Encrypted history and file isolation'
        Test-SharedHistory
        $status = (Receive-ProfileClient (Start-ProfileClient $operator $read)).status
        Write-Host 'Roles: Concurrent policy edits'
        $policy = @{action='save';expected=$status.revision;policy=$status.policy}
        $policy.policy.schedule.time = '02:00'
        $changed = Receive-ProfileClient (Start-ProfileClient $operator $policy)
        if ($changed.status.policy.schedule.time -ne '02:00') { throw 'Operator schedule edit failed' }
        $status = $changed.status
        $policy.expected = $status.revision
        $policy.policy.schedule.time = '03:00'
        $first = Start-ProfileClient $operator $policy
        $adminPolicy = (Invoke-WorkerCheck '{"request":{"action":"read"}}').status.policy
        if (!$adminPolicy.secondaryId -or !$adminPolicy.additionalId -or $status.policy.secondaryId -or $status.policy.additionalId) { throw 'Schedule edit exposed or lost destinations' }
        $adminPolicy.schedule.time = '03:00'
        $second = Start-ProfileClient $admin @{action='save';expected=$status.revision;policy=$adminPolicy}
        $responses = @((Receive-ProfileClient $first),(Receive-ProfileClient $second))
        if (@($responses | Where-Object code -eq 'stalePolicy').Count -ne 1 -or
            @($responses | Where-Object { $_.status.revision -eq ($status.revision + 1) }).Count -ne 1) { throw 'Concurrent policy edit was lost' }
        $profiles = @($operator,$admin) | ForEach-Object {
            (Get-CimInstance Win32_UserProfile -Filter "SID='$($_.Sid)'").LocalPath
        }
        if (@($profiles | Where-Object { $_ } | Sort-Object -Unique).Count -ne 2) { throw 'Expected independent Windows profiles' }
        Write-Host 'Roles: Channel permissions'
        Test-SharedSettings
        Write-Host 'Roles: Concurrent access edits'
        $edit.expected = 2
        $first = Start-ProfileClient $admin $edit
        $second = Start-ProfileClient $admin $edit
        $responses = @((Receive-ProfileClient $first),(Receive-ProfileClient $second))
        if (@($responses | Where-Object code -eq 'staleAccess').Count -ne 1 -or
            @($responses | Where-Object { $_.access.revision -eq 3 }).Count -ne 1) { throw 'Concurrent access edit was lost' }
        Write-Host 'Roles: Reset access'
        & $installer -TenantId $id -ResetAccess -AdministratorGroup $outsideGroup.Name -Confirm:$false
        $reset = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($reset.access.revision -ne 4 -or @($reset.access.assignments).Count -ne ($entries.Count + 1)) { throw 'Reset removed assignments' }
        Write-Host 'Roles: Manual update'
        & $installer -TenantId $id -Update -Confirm:$false
        $updated = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($updated.status.schemaVersion -ne 5 -or $updated.status.mode -ne 'roles' -or $updated.access.revision -ne 4) { throw 'Update changed access' }
        Write-Host 'Roles: Automatic rollback'
        Set-DesktopPackage "$PSScriptRoot\win-unpacked"
        Rename-Item "$install\icudtl.dat" 'icudtl.disabled'
        try {
            Invoke-UpdateTask $true
            $failedUpdate = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
            if ($failedUpdate.status.schemaVersion -ne 5 -or $failedUpdate.status.mode -ne 'roles' -or $failedUpdate.access.revision -ne 4 -or
                $failedUpdate.status.serviceVersion -ne $olderVersion -or $failedUpdate.status.lastUpdate.result -ne 'failed') {
                throw 'Rollback changed role assignments or service mode'
            }
        } finally { Rename-Item "$install\icudtl.disabled" 'icudtl.dat' }
        Write-Host 'Roles: Automatic upgrade'
        Invoke-UpdateTask $false
        $automatic = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($automatic.status.serviceVersion -ne $version -or $automatic.status.mode -ne 'roles' -or
            $automatic.access.revision -ne 4) { throw 'Automatic update changed access' }
        Write-Host 'Roles: Packaged desktop'
        $driver = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts\managed-service-desktop.mjs'
        & $FixtureRuntime --no-warnings $driver "$install\TenuVault.exe" $id
        if ($LASTEXITCODE) { throw 'Packaged desktop access check failed' }
        Test-PackagedProfiles $driver
        Write-Host 'Roles: Repair unreadable policy'
        # Only the disposable service database is modified. Repair through the public admin command.
        $original = (Invoke-WorkerCheck '{"request":{"action":"read"}}').status
        Stop-Service -Name $name
        try {
            $breakPolicy = @'
const db = new (require("node:sqlite").DatabaseSync)(process.argv[2])
db.exec("UPDATE policy_history SET policy='broken' WHERE revision=(SELECT MAX(revision) FROM policy_history)")
db.close()
'@
            $breakPolicy | & $FixtureRuntime --no-warnings - "$data\managed.sqlite"
            if ($LASTEXITCODE) { throw 'Could not prepare unreadable policy' }
        } finally { Start-Service -Name $name }
        $broken = (Invoke-WorkerCheck '{"request":{"action":"read"}}').status
        if (!$broken.policyUnreadable) { throw 'Missing policy warning' }
        Assert-Refused $operator @{action='run'} 'policyUnreadable'
        Assert-Refused $operator @{action='save';expected=$broken.revision;policy=$broken.policy}
        $repair = @{action='save';expected=$broken.revision;policy=$original.policy}
        $repaired = Receive-ProfileClient (Start-ProfileClient $admin $repair)
        if (!$repaired.status -or $repaired.status.policyUnreadable) { throw 'Administrator repair failed' }
        Write-Host 'Roles: Expired grant'
        Test-ExpiredAccess
        Write-Host 'Roles: Reinstall with access reset'
        $before = (Invoke-WorkerCheck '{"request":{"action":"access"}}').access
        & $installer -TenantId $id -Remove -Confirm:$false
        & $installer -TenantId $id -EnableRoles -AdministratorGroup $outsideGroup.Name -SecondaryFolder "$data\TestCopies" -AdditionalFolder "$data\TestCopies2" -Confirm:$false
        $installed = Receive-ProfileClient (Start-ProfileClient $outside @{action='access'})
        if ($installed.status.schemaVersion -ne 5 -or $installed.status.copies.destinations.Count -ne 2) { throw 'Role redeployment lost destinations' }
        if ($installed.access.revision -ne ($before.revision + 1) -or @($installed.access.assignments).Count -ne (@($before.assignments).Count + 1)) {
            throw 'Reinstallation did not preserve assignments and add the named administrator'
        }
        $activity = Receive-ProfileClient (Start-ProfileClient $outside @{action='activity'})
        if ($activity.activity.entries[0].action -ne 'resetAccess') { throw 'Reinstallation did not audit the access reset' }
        Write-Output 'PASS Windows profiles, role isolation, encrypted history, activity, expiry, reset, upgrade and rollback'
    } finally {
        Write-Host 'Roles: Clean up local clients and profiles'
        $cleanupFailed = $false
        foreach ($client in $clients.ToArray()) {
            try { Stop-ProfileClient $client } catch { $cleanupFailed = $true }
        }
        foreach ($entry in $usersCreated) {
            $entry.Password.Dispose()
            for ($attempt=0; $attempt -lt 20; $attempt++) {
                try {
                    $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$($entry.Sid)'"
                    if (!$profile) { break }
                    if (!$profile.Loaded) { Remove-CimInstance -InputObject $profile; break }
                } catch { } # Profile unload can race deletion.
                Start-Sleep -Milliseconds 250
            }
            if ($attempt -eq 20) { $cleanupFailed = $true }
            try { Remove-LocalUser -SID $entry.Sid } catch { $cleanupFailed = $true }
        }
        foreach ($group in $groupsCreated) {
            try { Remove-LocalGroup -SID $group.SID } catch { $cleanupFailed = $true }
        }
        if ($cleanupFailed) { throw 'Could not remove every disposable Windows profile, user or group' }
    }
}
