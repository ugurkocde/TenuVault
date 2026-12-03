param([string]$CasesPath)
$ErrorActionPreference = "Stop"
$root = Join-Path $PSScriptRoot "../../../resources"
$cases = Get-Content -LiteralPath $CasesPath -Raw | ConvertFrom-Json
$result = foreach ($scriptName in @("New-TenuVaultStorage.ps1", "New-TenuVaultCloudBackup.ps1")) {
    $tokens = $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $scriptName), [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors | Out-String) }
    $helper = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "Test-TenuVaultBackupArchiveRisk" }, $false)
    . ([scriptblock]::Create($helper.Extent.Text))
    @($cases | ForEach-Object { Test-TenuVaultBackupArchiveRisk -DefaultTier $_.tier -Rules $_.policy.rules })
}
ConvertTo-Json -Compress -InputObject @($result)
