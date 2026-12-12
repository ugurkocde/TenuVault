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
$subjects = @()
foreach ($file in @($app, $helper, $mcpBridge, $mcpVerifier) + @($dlls | ForEach-Object FullName)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing signed binary: $file" }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
        throw "Invalid Authenticode signature for $file ($($signature.Status))."
    }
    $name = [IO.Path]::GetFileName($file)
    if ($file -in @($app, $helper, $mcpBridge, $mcpVerifier) -or $name -in $publisherDlls) {
        $publisher = $signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
        if (-not [string]::Equals($publisher, $ExpectedPublisher, [StringComparison]::Ordinal)) {
            throw "Unexpected Authenticode publisher for $file."
        }
    }
    if ($file -in @($app, $helper, $mcpBridge, $mcpVerifier)) { $subjects += $signature.SignerCertificate.Subject }
    Write-Output "Signature verified: $name"
}
if (-not [string]::Equals($subjects[0], $subjects[1], [StringComparison]::Ordinal) -or
    -not [string]::Equals($subjects[0], $subjects[3], [StringComparison]::Ordinal) -or
    -not [string]::Equals($subjects[0], $subjects[2], [StringComparison]::Ordinal)) {
    throw 'The app, capture helper, MCP bridge and device verifier have different Authenticode publishers.'
}
