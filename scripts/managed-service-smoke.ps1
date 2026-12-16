#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$id=(Get-Content "$PSScriptRoot\example.json" -Raw | ConvertFrom-Json).request.policy.schedule.tenantId
$name="TenuVaultBackup-$id"
$bin="$env:ProgramFiles\TenuVaultSmoke-$id"
$data="$env:ProgramData\$name"
if ((Test-Path $data) -or (Test-Path $bin) -or (Get-Service $name -ErrorAction SilentlyContinue)) {throw 'Already present'}
try {
    [void](New-Item $bin -ItemType Directory)
    Copy-Item "$PSScriptRoot\TenuVault.Service.exe","$PSScriptRoot\worker.cjs","$PSScriptRoot\Install-TenuVaultService.ps1" $bin
    $me=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -OperatorGroup $me -SecondaryFolder "$data\TestCopies"
    Start-Sleep -Seconds 2
    Get-Service $name | Format-Table Status,Name
    Get-ChildItem $data | Format-Table Name,Length
    function Invoke-WorkerCheck([string]$Request) {
        $raw=$Request | & "$bin\TenuVault.Service.exe" client $id
        if ($LASTEXITCODE -ne 0 -or !$raw) {throw "Client failed ($LASTEXITCODE)"}
        $raw | ConvertFrom-Json
    }
    Write-Output "Read status"
    $initial=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($initial.status.revision -ne 0) {throw 'Initial state failed'}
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
    & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Update
    Start-Sleep -Seconds 2
    $restored=Invoke-WorkerCheck '{"request":{"action":"read"}}'
    if ($restored.status.revision -ne 1 -or $restored.status.reader.state -ne 'pending') {throw 'Service did not restore state'}
    Write-Output 'PASS Windows SCM identity, named pipe, entitlement refusal, certificate, policy, conflicting edits, DPAPI restart'
} finally {
    if (Get-Service $name -ErrorAction SilentlyContinue) {
        & "$bin\Install-TenuVaultService.ps1" -TenantId $id -Remove
    }
    if (Test-Path $bin) {Remove-Item $bin -Recurse -Force}
    if (Test-Path $data) {Remove-Item $data -Recurse -Force}
}
