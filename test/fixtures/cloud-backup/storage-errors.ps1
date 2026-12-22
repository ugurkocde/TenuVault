$ErrorActionPreference = "Stop"
. "$PSScriptRoot/../../../resources/runbooks/Invoke-TenuVaultBackup.ps1" -LibraryOnly

$script:HttpClient = [pscustomobject]@{}
$script:HttpClient | Add-Member -MemberType ScriptMethod -Name SendAsync -Value {
    $response = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]::Forbidden)
    $response.Content = [System.Net.Http.StringContent]::new($script:responseBody)
    if ($script:responseCode) { [void]$response.Headers.TryAddWithoutValidation("x-ms-error-code", $script:responseCode) }
    return [System.Threading.Tasks.Task]::FromResult($response)
}
$common = @{ Account = "storagefixture"; Token = "mock"; TenantId = "11111111-2222-3333-4444-555555555555"
    RunId = "a1b2c3d4-0000-4000-8000-000000000009"; Status = "Failed"; BackupFolder = $null; TotalPolicies = $null }

foreach ($case in @(
    @{ Code = "AuthorizationFailure"; Body = "" }
    @{ Code = ""; Body = "<Error><Code>AuthorizationFailure</Code><Message>Internal provider details</Message></Error>" }
    @{ Code = ""; Body = "<Error><Code>AuthorizationPermissionMismatch</Code></Error>" }
    @{ Code = "UnknownCode"; Body = "" }
)) {
    $script:responseCode = $case.Code
    $script:responseBody = $case.Body
    $script:OutcomeSent = $false
    $errorText = try { Set-TvBlob $common.Account "backup/metadata.json" "{}" $common.Token }
        catch [TvHttpError] { $_.Exception.Message }
    $output = Send-TvBackupOutcome @common
    @{ error = $errorText; output = $output } | ConvertTo-Json -Compress
}
