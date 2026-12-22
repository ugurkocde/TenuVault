import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const storageScript = readFileSync(new URL("../resources/New-TenuVaultStorage.ps1", import.meta.url), "utf8")
const desktopScript = readFileSync(new URL("../resources/New-TenuVaultDesktopApp.ps1", import.meta.url), "utf8")
const createStoragePage = readFileSync(
  new URL("../docs-site/src/content/docs/getting-started/create-storage-account.md", import.meta.url),
  "utf8",
)

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh"].find(candidate => existsSync(candidate))

describe("New-TenuVaultStorage.ps1", () => {
  // Runs the step with stand-ins for the Az.Storage commands, which refuse a null rule like the real one.
  it.runIf(Boolean(pwsh)).each([
    ["an account without lifecycle rules", "$null", ["tenuvault-previous-versions:90:::"]],
    ["a rule of the admin", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'mine'; Days = 5 }) }", ["mine:5:::", "tenuvault-previous-versions:90:::"]],
    ["a longer period from an earlier run", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 365 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", []],
    ["a longer period, and a shorter one passed explicitly", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 365 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", ["tenuvault-previous-versions:90:True::intune-backups/ intune-backups-large/"]],
    ["a shorter period from an earlier run", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 30 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", []],
    ["a rule with an action of the admin for a narrow prefix", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = 'delete current blobs after 14 days'; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 30 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/old/') } } }) }", []],
    ["a rule the admin disabled", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $false; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 30 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", []],
    ["a rule of the admin whose name differs in case", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'TenuVault-Previous-Versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 45 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", ["TenuVault-Previous-Versions:45:True::intune-backups/ intune-backups-large/", "tenuvault-previous-versions:90:::"]],
    ["a rule for the first container only", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 90 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/') } } }) }", []],
    ["a rule the admin extended to another container", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 90 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'other/') } } }) }", []],
    ["a rule the admin opened for every container", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 90 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @() } } }) }", []],
    ["a rule the admin limited by an index tag", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = [pscustomobject]@{ DaysAfterCreationGreaterThan = 90 } } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/'); BlobIndexMatch = @('tag') } } }) }", []],
    ["a rule that no longer deletes versions", "[pscustomobject]@{ Rules = @([pscustomobject]@{ Name = 'tenuvault-previous-versions'; Enabled = $true; Definition = [pscustomobject]@{ Actions = [pscustomobject]@{ BaseBlob = $null; Version = [pscustomobject]@{ Delete = $null } }; Filters = [pscustomobject]@{ BlobTypes = @('blockBlob'); PrefixMatch = @('intune-backups/', 'intune-backups-large/') } } }) }", []],
  ])("sets the lifecycle rule for previous versions with %s", (name, policy, expected) => {
    const explicit = name.endsWith("passed explicitly") ? " -VersionRetentionDays 90" : ""
    const writer = /^function Set-TenuVaultLifecycleRules \{[\s\S]*?^\}/m.exec(storageScript)![0]
    const step = /^if \(\$BackupReaderAppId -and -not \$Immutable\) \{[\s\S]*?^\}/m.exec(storageScript)![0]
    const output = execFileSync(pwsh!, ["-NoProfile", "-Command", `$ErrorActionPreference = "Stop"
function Add-AzStorageAccountManagementPolicyAction { param($BlobVersionAction, $DaysAfterCreationGreaterThan) $DaysAfterCreationGreaterThan }
function New-AzStorageAccountManagementPolicyFilter { param($PrefixMatch, $BlobType) }
function New-AzStorageAccountManagementPolicyRule { param($Name, $Action, $Filter) [pscustomobject]@{ Name = $Name; Days = $Action } }
function Set-AzStorageAccountManagementPolicy { param($ResourceGroupName, $StorageAccountName, [ValidateNotNull()][object[]]$Rule) $global:written = $Rule }
function Invoke-Step { [CmdletBinding(SupportsShouldProcess)] param([int]$VersionRetentionDays = 90)
$Immutable = $false; $BackupReaderAppId = "reader"; $immutablePolicies = [ordered]@{}
$ResourceGroupName = "group"; $StorageAccountName = "account"
function Get-TenuVaultLifecyclePolicy { ${policy} }
${writer}
${step}
}
Invoke-Step${explicit}
"RESULT " + ((@($written | Where-Object { $_ }) | ForEach-Object { "$($_.Name):$($_.Days)$($_.Definition.Actions.Version.Delete.DaysAfterCreationGreaterThan):$($_.Enabled):$($_.Definition.Actions.BaseBlob):$($_.Definition.Filters.PrefixMatch)" }) -join ",")`], { encoding: "utf8" })
    expect(output.trim().split("\n").at(-1)!.replace(/^RESULT ?/, "").split(",").filter(Boolean)).toEqual(expected)
  }, 30_000)

  describe.runIf(Boolean(pwsh))("run against stand-ins for the Az commands", () => {
    const account = { Id: "/account", Kind: "StorageV2", Location: "westeurope", Sku: { Name: "Standard_LRS" }, AccessTier: "Hot", MinimumTlsVersion: "TLS1_0", AllowBlobPublicAccess: false, AllowSharedKeyAccess: true, EnableHttpsTrafficOnly: true, EnableHierarchicalNamespace: false }
    const container = (Name: string, more = {}) => ({ Name, ImmutableStorageWithVersioning: { Enabled: true }, HasImmutabilityPolicy: true, Days: 90, ...more })
    const run = (state: object, args: object = {}): { changes: string[]; error: string | null } => {
      const directory = mkdtempSync(join(tmpdir(), "storage-setup-"))
      try {
        writeFileSync(join(directory, "state.json"), JSON.stringify({ account: null, containers: [], containersFail: false, ...state }))
        writeFileSync(join(directory, "arguments.json"), JSON.stringify({ Immutable: true, ImmutableDays: 90, ...args }))
        const path = (name: string) => fileURLToPath(new URL(name, import.meta.url))
        const output = execFileSync(pwsh!, ["-NoProfile", "-File", path("./fixtures/cloud-backup/storage-setup.ps1"), "-ScriptPath", path("../resources/New-TenuVaultStorage.ps1"), "-StatePath", join(directory, "state.json"), "-ArgumentsPath", join(directory, "arguments.json")], { encoding: "utf8" })
        return JSON.parse(output.trim().split("\n").at(-1)!)
      } finally { rmSync(directory, { recursive: true, force: true }) }
    }

    it("protects both containers of a new account and finishes", () => {
      expect(run({})).toEqual({ error: null, changes: ["create account", "versioning", "create intune-backups immutable", "policy intune-backups 90", "create intune-backups-large immutable", "policy intune-backups-large 90", "create audit-logs"] })
    }, 30_000)

    it("keeps container policies next to a shorter locked default of the account", () => {
      const result = run({ account: { ...account, ImmutableStorageWithVersioning: { Enabled: true, ImmutabilityPolicy: { ImmutabilityPeriodSinceCreationInDays: 30, State: "Locked" } } }, containers: [container("intune-backups"), container("intune-backups-large")] })
      expect(result.error).toBeNull()
      expect(result.changes.filter((change) => change.startsWith("policy"))).toEqual([])
    }, 30_000)

    it("neither writes nor needs lifecycle rules, which Azure does not apply to immutable containers", () => {
      const result = run({ lifecycle: "ServiceUnavailable" })
      expect(result.error).toBeNull()
      expect(result.changes.filter((change) => change.startsWith("lifecycle"))).toEqual([])
    }, 30_000)

    it("finishes an ordinary setup that may not read lifecycle rules", () => {
      const result = run({ lifecycle: "Forbidden" }, { Immutable: false, ImmutableDays: undefined })
      expect(result.error).toBeNull()
      expect(result.changes.filter((change) => change.startsWith("lifecycle"))).toEqual([])
    }, 30_000)

    it("does not replace a locked default of the account that appears while it runs", () => {
      const result = run({ account, accountPolicyAppears: { ImmutabilityPeriodSinceCreationInDays: 30, State: "Locked" } })
      expect(result.error).toContain("locked default policy of 30 days")
      expect(result.changes.filter((change) => change.startsWith("policy"))).toEqual([])
    }, 30_000)

    // Set by another administrator after the script looked at the containers and before it writes.
    it("keeps a longer policy that appears while it runs", () => {
      const result = run({ policyAppears: 180 })
      expect(result.error).toBeNull()
      expect(result.changes.filter((change) => change.startsWith("policy"))).toEqual([])
    }, 30_000)

    it("stops at a shorter policy that appears while it runs", () => {
      const result = run({ policyAppears: 30 })
      expect(result.error).toContain("shorter than 90 days")
      expect(result.changes.filter((change) => change.startsWith("policy"))).toEqual([])
    }, 30_000)

    it.each([
      ["keeps a longer default of the account", { Enabled: true, ImmutabilityPolicy: { ImmutabilityPeriodSinceCreationInDays: 365, State: "Unlocked" } }, []],
      ["sets its own when the default of the account is shorter", { Enabled: true, ImmutabilityPolicy: { ImmutabilityPeriodSinceCreationInDays: 30, State: "Unlocked" } }, ["policy intune-backups 90", "policy intune-backups-large 90"]],
      ["sets its own when the default of the account is disabled", { Enabled: true, ImmutabilityPolicy: { ImmutabilityPeriodSinceCreationInDays: 365, State: "Disabled" } }, ["policy intune-backups 90", "policy intune-backups-large 90"]],
      ["sets its own when the account has version-level support without a default", { Enabled: true, ImmutabilityPolicy: null }, ["policy intune-backups 90", "policy intune-backups-large 90"]],
    ])("%s", (_name, ImmutableStorageWithVersioning, policies) => {
      const result = run({ account: { ...account, ImmutableStorageWithVersioning } })
      expect(result.error).toBeNull()
      expect(result.changes.filter((change) => change.startsWith("policy"))).toEqual(policies)
    }, 30_000)

    it("changes nothing with -WhatIf", () => {
      expect(run({ account }, { WhatIf: true })).toEqual({ error: null, changes: [] })
    }, 30_000)

    it.each([
      ["whose containers cannot be read", { containersFail: true }, "AuthorizationFailed"],
      ["whose large container needs a migration", { containers: [container("intune-backups"), container("intune-backups-large", { ImmutableStorageWithVersioning: null })] }, "needs a version-level immutability migration"],
      ["with a shorter policy", { containers: [container("intune-backups", { Days: 30 })] }, "shorter than 90 days"],
      ["with a shorter locked default", { account: { ...account, ImmutableStorageWithVersioning: { Enabled: true, ImmutabilityPolicy: { ImmutabilityPeriodSinceCreationInDays: 30, State: "Locked" } } } }, "locked default policy of 30 days"],
      ["with a hierarchical namespace", { account: { ...account, EnableHierarchicalNamespace: true } }, "without hierarchical namespace"],
    ])("leaves an existing account alone %s", (_name, state, error) => {
      const result = run({ account, ...state })
      expect(result.error).toContain(error)
      expect(result.changes).toEqual([])
    }, 30_000)
  })

  it.runIf(Boolean(pwsh)).each([["an older", "public object TierToCool { get; set; }", false], ["a current", "public object TierToCold { get; set; }", true]])("sends other lifecycle rules back only with %s Az.Storage that knows all actions: %s", (_name, member, writes) => {
    const writer = /^function Set-TenuVaultLifecycleRules \{[\s\S]*?^\}/m.exec(storageScript)![0]
    const write = (names: string) => execFileSync(pwsh!, ["-NoProfile", "-Command", `$ErrorActionPreference = "Stop"
Add-Type "namespace Microsoft.Azure.Commands.Management.Storage.Models { public class PSManagementPolicyBaseBlob { ${member} } }"
function Set-AzStorageAccountManagementPolicy { param($ResourceGroupName, $StorageAccountName, $Rule) "WRITTEN" }
function Out-Null { process { $global:sent = $_ } }
${writer}
try { Set-TenuVaultLifecycleRules @("new rule") @(${names}); "RESULT $global:sent" } catch { "RESULT $($_.Exception.Message)" }`], { encoding: "utf8" }).trim().split("\n").at(-1)
    expect(write("")).toBe("RESULT WRITTEN")
    for (const name of ["mine", "tenuvault-previous-versions"]) expect(write(`[pscustomobject]@{ Name = '${name}' }`)).toContain(writes ? "RESULT WRITTEN" : "Update-Module Az.Storage")
  }, 30_000)

  it.runIf(Boolean(pwsh))("replaces lifecycle rules only when it knows the existing ones", () => {
    const reader = /^function Get-TenuVaultLifecyclePolicy \{[\s\S]*?^\}/m.exec(storageScript)![0]
    const read = (status: string, options: string) => execFileSync(pwsh!, ["-NoProfile", "-Command", `$ErrorActionPreference = "Stop"
function Get-AzStorageAccountManagementPolicy { [CmdletBinding()] param($ResourceGroupName, $StorageAccountName)
  $exception = [Exception]::new("refused"); $exception | Add-Member Response ([pscustomobject]@{ StatusCode = [Net.HttpStatusCode]"${status}" }); throw $exception }
${options}
${reader}
try { $null = Get-TenuVaultLifecyclePolicy; "RESULT continues" } catch { "RESULT $($_.Exception.Message)" }`], { encoding: "utf8" }).trim().split("\n").at(-1)
    expect(read("NotFound", "$BackupReaderAppId = 'reader'")).toBe("RESULT continues")
    expect(read("ServiceUnavailable", "$BackupReaderAppId = 'reader'")).toContain("could not be read")
    expect(read("ServiceUnavailable", "$BackupReaderAppId = ''")).toBe("RESULT continues")
    // The rules are read again inside the step that writes them.
    expect(/^if \(\$BackupReaderAppId -and -not \$Immutable\) \{[\s\S]*?^\}/m.exec(storageScript)![0]).toContain("$policy = Get-TenuVaultLifecyclePolicy")
  }, 30_000)

  it("assigns both roles TenuVault needs to the admin group, not to an individual", () => {
    expect(storageScript).toContain("[Parameter(Mandatory)][string]$AdminGroupId")
    expect(storageScript).toContain('"Reader", "Storage Blob Data Contributor"')
    expect(storageScript).toContain("New-AzRoleAssignment -ObjectId $AdminGroupId")
    // Existing assignments are detected so a rerun stays a no-op.
    expect(storageScript).toContain("Get-AzRoleAssignment -ObjectId $AdminGroupId")
  })

  it("hardens the account the way the docs promise", () => {
    for (const setting of [
      'MinimumTlsVersion     = "TLS1_2"',
      "AllowBlobPublicAccess = $false",
      "AllowSharedKeyAccess  = $false",
      "EnableHttpsTrafficOnly = $true",
      "StorageV2",
      "Enable-AzStorageBlobDeleteRetentionPolicy",
      "Enable-AzStorageContainerDeleteRetentionPolicy",
      "-RetentionDays 7",
    ]) {
      expect(storageScript).toContain(setting)
    }
    expect(createStoragePage).toContain("New-TenuVaultStorage.ps1")
    // Update-AzStorageBlobServiceProperty has no retention parameters; the Enable cmdlets are the supported call.
    // It is only used to turn on versioning.
    expect(storageScript).not.toMatch(/Update-AzStorageBlobServiceProperty(?![^\n]*-IsVersioningEnabled \$true)/)
  })

  it("enables versioning before creating an immutable container and leaves locking to the admin", () => {
    const immutableSetup = /\$immutablePolicies = \[ordered\]@\{\}\r?\nif \(\$Immutable\) \{([\s\S]*?)^}/m.exec(storageScript)?.[1] ?? ""
    const versioningAt = immutableSetup.indexOf("-IsVersioningEnabled $true")
    const immutabilityAt = immutableSetup.indexOf("-Name $container -EnableImmutableStorageWithVersioning")
    expect(storageScript).toContain("[ValidateRange(1, 146000)][int]$ImmutableDays = 30")
    expect(versioningAt).toBeGreaterThan(0)
    expect(immutabilityAt).toBeGreaterThan(versioningAt)
    expect(storageScript).toContain("Set-AzRmStorageContainerImmutabilityPolicy -Container $backupContainer -ImmutabilityPeriod $ImmutableDays")
    expect(storageScript).not.toMatch(/ -LockPolicy|Lock-AzRmStorageContainerImmutabilityPolicy/)
    expect(createStoragePage).toContain("**Lock policy**")
  })

  it("requires StorageV2 and a completed version-level migration before setting up immutability", () => {
    expect(storageScript).toContain('if ($account.Kind -ne "StorageV2" -or $account.EnableHierarchicalNamespace')
    const migrationAt = storageScript.indexOf('if ($versioning -and $versioning.MigrationState -eq "InProgress")')
    const enabledAt = storageScript.indexOf("if (-not $versioning -or -not $versioning.Enabled)")
    const policyAt = storageScript.indexOf("Set-AzRmStorageContainerImmutabilityPolicy -Container $backupContainer")
    expect(migrationAt).toBeGreaterThan(0)
    expect(enabledAt).toBeGreaterThan(migrationAt)
    expect(policyAt).toBeGreaterThan(enabledAt)
    expect(storageScript).toContain('$backupContainers = @("intune-backups", "intune-backups-large")')
    expect(storageScript.match(/foreach \(\$container in \$backupContainers\)/g)).toHaveLength(2)
  })

  it("configures previous-version cleanup for either option and respects the immutable policy period", () => {
    const lifecycle = /^if \(\$BackupReaderAppId -and -not \$Immutable\) \{([\s\S]*?)^}/m.exec(storageScript)?.[1]
    expect(lifecycle).toContain("$previousVersionDays = $VersionRetentionDays")
    expect(lifecycle).toContain("-BlobVersionAction Delete -DaysAfterCreationGreaterThan $previousVersionDays")
    expect(lifecycle).not.toContain("-BaseBlobAction")
  })

  it("adds firewall addresses before switching the default action to deny", () => {
    const addAt = storageScript.indexOf("Add-AzStorageAccountNetworkRule")
    const denyAt = storageScript.indexOf("-DefaultAction Deny -Bypass AzureServices")
    expect(addAt).toBeGreaterThan(0)
    expect(denyAt).toBeGreaterThan(addAt)
    // Azure rejects private, IPv6 and /31 or /32 rules; the script refuses them up front.
    expect(storageScript).toContain("AddressFamily")
    expect(storageScript).toContain("$prefix -gt 30")
    expect(storageScript).toContain("PublicNetworkAccess")
  })

  it("warns at runtime that PIM eligible assignments do not satisfy scheduled backups", () => {
    // The warning must be printed when the script runs, not only sit in comment help.
    expect(storageScript).toContain('Write-Host "active: a PIM eligible assignment that nobody activated makes scheduled backups fail."')
    expect(storageScript).toContain("Firewall:")
    expect(storageScript).toContain("open to all networks")
  })

  it("uses the Permissions role model Az.Resources 10 exposes", () => {
    expect(storageScript).toContain("PSObject.Properties.Name -contains 'Permissions'")
    expect(storageScript).toContain("$definition.Permissions.Add($permission)")
    expect(storageScript).toContain("foreach ($permission in $role.Permissions)")
    expect(storageScript).toContain("New-AzRoleAssignment -ObjectId $reader.Id -RoleDefinitionId $role.Id")
    expect(storageScript).not.toMatch(/\$extra = @\(\$role\.DataActions/)
  })

  it("derives the default account name with APIs that exist in Windows PowerShell 5.1", () => {
    expect(storageScript).not.toContain("HashData")
    expect(storageScript).not.toContain("ToHexString")
    expect(storageScript).toContain("ComputeHash")
  })

  it("validates the group id and firewall addresses before connecting to Azure", () => {
    const validationAt = storageScript.indexOf("TryParse")
    const connectAt = storageScript.indexOf("Connect-AzAccount")
    expect(validationAt).toBeGreaterThan(0)
    expect(connectAt).toBeGreaterThan(validationAt)
  })

  it("stops cleanly under WhatIf instead of dereferencing a missing account", () => {
    expect(storageScript).toContain("if (-not $account) {")
    expect(storageScript).toContain("What if: nothing was changed.")
  })

  it("keeps the firewall open unless addresses are explicitly named", () => {
    const firewallAt = storageScript.indexOf("if ($AllowIpAddresses)")
    const denyAt = storageScript.indexOf("-DefaultAction Deny")
    expect(firewallAt).toBeGreaterThan(0)
    expect(denyAt).toBeGreaterThan(firewallAt)
  })
})

describe("New-TenuVaultDesktopApp.ps1", () => {
  it("no longer mentions an Automation account the desktop app does not use", () => {
    expect(desktopScript).not.toContain("Automation Contributor")
    expect(desktopScript).not.toContain("Azure Automation")
    expect(desktopScript).toContain("New-TenuVaultStorage.ps1")
  })

  it("points at the Sign in step of the guided setup the app shows", () => {
    expect(desktopScript).toContain("paste them into the Sign in step of Set up TenuVault")
    expect(desktopScript).not.toContain("Add tenant")
    expect(desktopScript).not.toContain("Tenants > Connect tenant")
  })

  it("lists the permissions it grants admin consent for", () => {
    expect(desktopScript).toContain('Write-Host "  $($resource.Name): $($resource.Scopes -join \', \')"')
    expect(desktopScript.indexOf("$($resource.Scopes -join ', ')")).toBeLessThan(desktopScript.indexOf("Invoke-Graph POST '/oauth2PermissionGrants'"))
  })

  it("uses browser authentication and direct REST without installing modules", () => {
    expect(desktopScript).not.toMatch(/Install-Module|Import-Module|Connect-MgGraph|New-MgOauth2PermissionGrant/)
    expect(desktopScript).toContain("code_challenge_method = 'S256'")
    expect(desktopScript).toContain("return Invoke-RestMethod @parameters")
  })
})
