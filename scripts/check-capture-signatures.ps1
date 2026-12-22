param(
    [Parameter(Mandatory = $true)][string]$AppDirectory,
    [Parameter(Mandatory = $true)][string]$ExpectedPublisher
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($ExpectedPublisher)) { throw 'The expected publisher is required.' }
$app = Join-Path $AppDirectory 'TenuVault.exe'
$helper = Join-Path $AppDirectory 'resources/app-backup/TenuVault.Capture.exe'
# Source builds are per-arch (resources/mcp/<arch>/), but the builder maps the
# packaged arch's folder to resources/mcp/, so every unpacked app (win-unpacked,
# win-arm64-unpacked) is verified at this same path by the caller's per-folder loop.
$mcpBridge = Join-Path $AppDirectory 'resources/mcp/tenuvault-mcp.exe'
$mcpVerifier = Join-Path $AppDirectory 'resources/mcp/tenuvault-verify.exe'
$publisherDlls = @('ffmpeg.dll', 'vk_swiftshader.dll', 'vulkan-1.dll', 'dxcompiler.dll', 'electron_wer.dll')
$dlls = @(Get-ChildItem -LiteralPath $AppDirectory -Recurse -File -Force -Filter '*.dll')
foreach ($dll in $dlls) {
    foreach ($suffix in $publisherDlls) {
        if ($dll.Name.EndsWith($suffix, [StringComparison]::OrdinalIgnoreCase) -and $dll.Name -ne $suffix) {
            throw "Unexpected electron-builder signing suffix match: $($dll.FullName)"
        }
    }
}
$service = Join-Path $AppDirectory 'resources/managed/TenuVault.Service.exe'
$installer = Join-Path $AppDirectory 'resources/managed/Install-TenuVaultService.ps1'
$certificates = Join-Path $AppDirectory 'resources/certificates/TenuVault.Certificates.exe'
$publisherFiles = @($app, $helper, $certificates, $mcpBridge, $mcpVerifier, $service, $installer)
$subject = $null
foreach ($file in $publisherFiles + @($dlls | ForEach-Object FullName)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing signed file: $file" }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
        throw "Invalid Authenticode signature for $file ($($signature.Status))."
    }
    $name = [IO.Path]::GetFileName($file)
    if ($file -in $publisherFiles -or $name -in $publisherDlls) {
        $publisher = $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
        if (-not [string]::Equals($publisher, $ExpectedPublisher, [StringComparison]::Ordinal)) {
            throw "Unexpected Authenticode publisher for $file."
        }
    }
    if ($file -in $publisherFiles) {
        if ($null -eq $subject) { $subject = $signature.SignerCertificate.Subject }
        if (![string]::Equals($subject, $signature.SignerCertificate.Subject, [StringComparison]::Ordinal)) {
            throw "Authenticode publisher differs from the app for $file."
        }
    }
    Write-Output "Signature verified: $name"
}
# Release builds of this helper refuse to work when their own signature check fails. The answer can
# name certificates of this computer, so it is not printed.
$answer = '{"action":"list"}' | & $certificates
if ($LASTEXITCODE -ne 0 -or $null -eq ($answer | ConvertFrom-Json).certificates) { throw 'The signed certificate helper does not run.' }
Write-Output 'The signed certificate helper runs.'
