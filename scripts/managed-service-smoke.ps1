#Requires -RunAsAdministrator
param([Parameter(Mandatory)][string]$FixtureRuntime)
$ErrorActionPreference = 'Stop'
$id=(Get-Content "$PSScriptRoot\example.json" -Raw | ConvertFrom-Json).request.policy.schedule.tenantId
$name="TenuVaultBackup-$id"
$install="$env:ProgramFiles\TenuVaultSmoke-$id"
$bin="$install\resources\managed"
$serviceBin="$env:ProgramFiles\Managed $name"
$data="$env:ProgramData\$name"
if ((Test-Path $data) -or (Test-Path $install) -or (Test-Path $serviceBin) -or (Get-Service $name -ErrorAction SilentlyContinue)) {throw 'Already present'}
try {
    Copy-Item -LiteralPath "$PSScriptRoot\win-unpacked" -Destination $install -Recurse
    if (Test-Path "$bin\worker.cjs") { throw 'Unexpected standalone worker' }
    # Removing a partial installation must work without an SCM registration.
    [void](New-Item $serviceBin -ItemType Directory)
    Copy-Item "$bin\TenuVault.Service.exe" $serviceBin
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    if (Test-Path $serviceBin) { throw 'Partial installation survived removal' }
    $me=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $me -SecondaryFolder "$data\TestCopies"
    $process = Get-CimInstance Win32_Process -Filter "Name='TenuVault.exe'" | Where-Object {
        $_.ExecutablePath -eq "$serviceBin\app\TenuVault.exe" -and $_.CommandLine -like "*--managed-worker $id*"
    }
    if (!$process -or $process.SessionId -ne 0 -or !(Test-Path "$data\Profile")) { throw 'Missing Session 0 worker' }
    $interactive = Start-Process "$install\TenuVault.exe" -ArgumentList '--managed-worker',$id -PassThru
    if (!$interactive.WaitForExit(15000) -or $interactive.ExitCode -ne 1) { throw 'Interactive worker was not refused' }
    function Invoke-WorkerCheck([string]$Request) {
        $raw=$Request | & "$bin\TenuVault.Service.exe" client $id
        if ($LASTEXITCODE -ne 0 -or !$raw) {throw "Client failed ($LASTEXITCODE)"}
        $raw | ConvertFrom-Json
    }
    Write-Output "Read status"
    $initial=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($initial.status.revision -ne 0) {throw 'Initial state failed'}
    if (!$initial.status.serviceVersion -or $initial.status.protocolVersion -ne 1 -or $initial.status.schemaVersion -ne 2) { throw 'Missing version handshake' }
    Write-Output "Check denial"
    $refusal=Invoke-WorkerCheck '{"request":{"action":"certificate"}}'
    if ($refusal.error -notlike 'Activate Pro*') {throw 'Unlicensed certificate was not refused'}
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
    # Break only the staged runtime, leaving the installed worker untouched.
    Rename-Item "$install\icudtl.dat" 'icudtl.disabled'
    $failed = $false
    try { & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Update } catch { $failed = $true }
    Rename-Item "$install\icudtl.disabled" 'icudtl.dat'
    if (!$failed -or (Invoke-WorkerCheck '{"request":{"action":"read"}}').status.revision -ne 1) { throw 'Update rollback failed' }
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Update -InformationAction Continue
    $restored=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($restored.status.revision -ne 1 -or $restored.status.reader.state -ne 'pending') {throw 'Service did not restore state'}
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    if ((Get-Service $name -ErrorAction SilentlyContinue) -or (Test-Path $serviceBin) -or !(Test-Path "$data\state.bin")) { throw 'Removal failed' }
    Write-Output 'PASS Session 0, named pipe, entitlement refusal, local tick, certificate, policy, update rollback, DPAPI restart and removal'
} finally {
    if (Get-Service $name -ErrorAction SilentlyContinue) {
        & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    }
    if (Test-Path $install) {Remove-Item $install -Recurse -Force}
    if (Test-Path $data) {Remove-Item $data -Recurse -Force}
}
