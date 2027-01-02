<div align="center">

<img src="build/icon.png" alt="TenuVault Desktop app icon" width="88" height="88">

# TenuVault: Intune Backup, Restore and Disaster Recovery

**Back up Intune and selected Entra ID configuration, restore supported policies and detect drift on your machine.**

A desktop app for Windows and macOS, built for organisations whose admins are not allowed to sign in
to third-party web apps, or whose Conditional Access policies block them.

[Website](https://www.tenuvault.com) · [Intune backup](https://www.tenuvault.com/intune-backup) · [Intune restore](https://www.tenuvault.com/intune-restore) · [Intune disaster recovery](https://www.tenuvault.com/intune-disaster-recovery) · [Documentation](https://docs.tenuvault.com/getting-started/) · [Pricing](https://www.tenuvault.com/pricing) · [Trust Center](https://www.tenuvault.com/trust)

</div>

> **Formerly a PowerShell script.** The first versions of TenuVault were a free PowerShell script
> and a hosted web portal. TenuVault Desktop, released in October 2026, is the current product for
> new users; the web portal remains available for existing users. This repository contains
> TenuVault Desktop.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.webp">
  <img src="docs/screenshots/dashboard-light.webp" alt="TenuVault Desktop dashboard with the last backup, success rate, next scheduled backup, protected policies and drift status of a tenant">
</picture>

<p align="center">
  <a href="https://www.tenuvault.com/download/windows"><img src="docs/assets/download-windows.svg" alt="Download the latest stable TenuVault release for Windows" width="240" height="64"></a>
  &nbsp;
  <a href="https://www.tenuvault.com/download/mac-arm64"><img src="docs/assets/download-macos.svg" alt="Download the latest stable TenuVault release for macOS" width="240" height="64"></a>
</p>

<p align="center">
  <a href="https://apps.microsoft.com/detail/xpfp6qq47l0gdk"><img src="docs/assets/microsoft-store-badge.png" alt="Get TenuVault from the Microsoft Store" height="64"></a>
</p>

The buttons download the latest stable Windows `.exe` setup or macOS `.dmg` for Apple silicon directly.
On Windows you can also install TenuVault from the Microsoft Store, which ships the same signed installer.
For Intel Macs, use the [Intel download](https://www.tenuvault.com/download/mac-x64).
A Windows x64 `.msi` is also available on the [release page](https://github.com/ugurkocde/TenuVault/releases/latest) for managed deployment.
See the [installation guide](https://docs.tenuvault.com/getting-started/install/) for help choosing.

You can also install from the command line.

- Windows (WinGet) `winget install --id UgurLabs.TenuVault -e`
- macOS (Homebrew) `brew install ugurkocde/UgurLabs/tenuvault`

Rather set it up together? Book a [free setup call](https://www.tenuvault.com/setup-call?src=github): 30 minutes, free on every plan. You share your screen and we guide you through connecting your tenant and the first backup.

## What it does

- **Entra ID.** Back up device registration and enrollment, authentication methods and contexts, terms of use, and Conditional Access. Turn on groups and device inventory separately. See [Entra ID coverage](https://docs.tenuvault.com/backups/entra/).
- **Intune.** Back up policies, scripts and enrollment settings, including Defender settings you manage in Intune, with their assignments where supported. Restore eligible policies and review dependencies before copying them to another tenant. See [Intune coverage](https://docs.tenuvault.com/backups/intune/).
- **[CIS Benchmarks](https://docs.tenuvault.com/baselines/cis-benchmarks/).** Community shows a preview and a sample report. Pro and Enterprise include assessments at all available Levels, evidence, manual steps, exports, trends, owners, due dates and exceptions. Enterprise adds reviewed fixes, assignments, automatic re-checks and portfolio results. Existing Pro subscriptions with remediation retain it through the current term. Saved results and rollback remain available on every plan.
- **Backup storage and schedules.** Back up on demand or on a desktop schedule, to encrypted local storage or your Azure storage account. [Azure Automation](https://docs.tenuvault.com/backups/cloud/) supports Intune and separately configured Conditional Access on Pro and Enterprise.
- **[Shared Windows service](https://docs.tenuvault.com/getting-started/multiple-admins/#share-a-schedule-on-one-windows-computer).** On Pro and Enterprise, admins on one Windows computer can manage a shared schedule that runs even when everyone is signed out. Choose a trusted operator group or [assign roles](https://docs.tenuvault.com/getting-started/service-roles/) per tenant and workload.
- **[Secondary copies](https://docs.tenuvault.com/settings/#secondary-copies).** On Pro and Enterprise, keep a recovery copy in a separate folder, on a network share or in Amazon S3. TenuVault encrypts folder and network copies and defaults to encryption for new S3 destinations. Readable JSON is optional for S3.
- **[Tenant documentation](https://docs.tenuvault.com/tenant-documentation/).** Create a PDF or editable Word document from live Microsoft Intune and Microsoft Entra ID settings on Community, Pro and Enterprise, even before your first backup. Pro and Enterprise include branding, [backup comparisons and scheduled local reports](https://docs.tenuvault.com/reports/). Enterprise adds a separate evidence ZIP per tenant for a selected period.
- **[Drift detection](https://www.tenuvault.com/intune-drift-detection).** See what changed between backups, down to the setting, and export the result
  as JSON or CSV.
- **[Local MCP](https://docs.tenuvault.com/mcp/)** lets Pro, Pro trial and Enterprise admins choose tenants and connect [GitHub Copilot, Codex, Claude or another local client](https://docs.tenuvault.com/mcp/clients/). Check backup health, coverage, storage, schedules and cached connection status. Search or compare policies and preview a restore. Start read-only and verify each restore on your device.
- **OpenIntuneBaseline.** Deploy, compare and validate OpenIntuneBaseline policies from the latest
  upstream version, with a backup first and undo per run. New policies are created unassigned.
- **Frameworks.** Compare your Intune configuration with framework controls such as NIST, ISO 27001
  and UK NCSC Device Security Guidance. Pro and Enterprise also include individual [NIS2 and DORA technical assessments](https://docs.tenuvault.com/governance/#nis2-and-dora) for selected controls. See how to [compare Intune with security frameworks](https://www.tenuvault.com/guides/compare-intune-with-security-frameworks).
- **Deprecated settings.** Find Settings Catalog policies that still use settings Microsoft marks
  as deprecated or obsolete, in the hygiene scan (Pro and Enterprise), and get a warning in the restore
  wizard before restoring one. See how to [find deprecated Intune settings](https://www.tenuvault.com/guides/find-deprecated-intune-settings).

## How it keeps your data yours

- **Runs on your machine.** The app talks to Microsoft (sign-in, Microsoft Graph, Azure) and, for
  app services, to tenuvault.com. Microsoft access tokens go only to Microsoft. Feedback you choose to send may
  contain tenant details. Apart from feedback and setup diagnostics you choose to share, TenuVault
  servers do not receive or store tenant configuration, settings, backups, Microsoft access or refresh
  tokens, or credentials. License and trial checks can include a short-lived Microsoft ID token, tenant ID,
  client ID and installation ID.
  See [Outbound network access](#outbound-network-access).
- **Local MCP is off by default.** The server connects to your client on this computer. TenuVault keeps Microsoft credentials and decryption keys out of tool results. When you use a cloud model, the client sends results outside your Microsoft tenant to its AI provider, even in read-only mode. Local MCP cannot control the desktop. Disable separate computer use, file and shell permissions in your client for an MCP-only session. Review the [data flow and managed policy](https://docs.tenuvault.com/security/data-flows/#local-mcp-access) before enabling it.
- **Signs in as you.** Delegated sign-in with your own admin account through an app registration in
  your own tenant: a public client with no secret. MFA and Conditional Access apply as they do in
  the Intune portal, and every change is attributed to you in the Entra and Intune audit logs.
- **Backups stay where you want them.** Encrypted on this device by default (AES-256-GCM, key
  protected by Windows DPAPI or the macOS Keychain), or in your own Azure storage account, where
  Azure encrypts them at rest and your role assignments decide which admins share them.
  Admins who share backups in that account can also read the shared audit history if their
  tenant has audit trail access. They can opt in to [Azure settings sync](https://docs.tenuvault.com/getting-started/multiple-admins/#sync-backup-choices-between-computers)
  to share backup choices or hand over an [exported settings file](https://docs.tenuvault.com/settings/#import-and-export).

## Frequently asked questions

### Does Intune have built-in backup?

No. Intune has no native backup or recycle bin for policies. Microsoft Graph's
[Tenant Configuration Management](https://learn.microsoft.com/graph/unified-tenant-configuration-management-concept-overview)
APIs can take configuration snapshots, but a snapshot is retained for at most seven days
([API limits](https://learn.microsoft.com/graph/api/resources/unified-tenant-configuration-management-api-overview#api-limits)),
and the APIs offer snapshots, monitors and drift reports, not a restore: drifts are resolved in the
admin centers.

### What does TenuVault back up?

Of the 65 Intune types in TenuVault 0.7, 41 are fully restorable, 11 are partly covered and 13 are record only.
The current stable version, 0.6.6, covers 56 Intune types.

TenuVault backs up device configuration, compliance (including the tenant-wide compliance policy settings),
endpoint security, scripts, Windows updates, apps, app protection, enrollment and tenant administration,
with their assignments where Intune has them. In 0.7, four Windows 365 types and Cloud PKI authority
records are available by opt-in. App installer files, Apple tokens and private keys cannot be exported by
Microsoft Graph.
See [What gets backed up](https://docs.tenuvault.com/backups/coverage/)
for the Entra ID breakdown and restore limits.

### Where is my data stored?

Encrypted on your device by default, in a folder you choose (a network share works), or in your own
Azure storage account on Pro and Enterprise, as plain JSON protected by Azure encryption at rest and your
Azure role assignments. Backups never reach a TenuVault server. See
[Backup storage and retention](https://docs.tenuvault.com/backups/storage/).

### Is TenuVault free?

Community is free for one tenant and needs no license key. Pro covers two tenants and Enterprise the
subscribed number of tenants. New [Enterprise subscriptions](https://docs.tenuvault.com/licensing/)
cover up to three tenants, and you can add more.
Existing annual subscriptions to Pro or MSP keep their tenant count until the end of the current 12-month term.
An eligible new tenant starts a Pro trial of up to 14 days automatically, with no card and no email needed.
See [pricing](https://tenuvault.com/pricing).

## Restore, recovery and assessment scope

Desktop backups include **Administrative Templates** by default, under Device configuration in
the backup scope picker. Each `GroupPolicyConfigurations` snapshot includes the policy,
assignments, configured definition values and their presentation values. Settings Catalog
policies are backed up separately under `ConfigurationPolicies`.

An Administrative Templates access failure marks the backup incomplete and preserves older
backups. Check the backup log and your Intune permissions if this category is missing; a custom
backup scope can also exclude it. See [Administrative Templates verification](docs/administrative-templates.md)
for the verified API coverage and its limits.

Copy creates separate policies; replacement updates supported existing policies or recreates missing ones. The tenant-wide compliance policy settings are only replaced in place in the same tenant, writing just the settings that differ, and are never copied. Assignments are explicit and have type-specific limits. Cross-tenant copies remain unassigned and require reviewed target dependencies. Partial operations retain created IDs for repair, and ambiguous writes require reconciliation.

The OpenIntuneBaseline section deploys, compares and validates OIB policies (the OIBDeployer workflows); Frameworks compares Settings Catalog configuration with separate assignment evidence. Neither claims device enforcement or framework certification. See the [framework guide](docs/frameworks.md), [coverage metadata](docs/framework-coverage.md) and [reliability scope](docs/reliability-review.md).

For recovery, see [readiness and manual artifacts](docs/disaster-recovery.md), [encryption and recovery keys](https://docs.tenuvault.com/security/encryption/), and [background scheduling limits](docs/background-backups.md). ZIP import reviews complete exports before saving locally; it does not modify Intune.

## Customer setup

1. In the app, open **Set up TenuVault** and select **Set up with Microsoft sign-in** on the Connect step. A Global
   Administrator, Cloud Application Administrator or Application Administrator signs in once in the browser, and the
   app creates the app registration through Microsoft Graph, grants admin consent and signs in. The setup sign-in goes
   through Microsoft's own Microsoft Graph Command Line Tools and is kept in memory only. A tenant that already has a
   TenuVault app registration that an administrator approved keeps it: the app uses it as it is instead of creating a
   second one.

   [`resources/New-TenuVaultDesktopApp.ps1`](resources/New-TenuVaultDesktopApp.ps1) does the same from PowerShell, for
   another administrator or for reading what runs first; the Connect step offers it under **Use the setup script instead**.
   Both create a single-tenant public client app registration with these delegated permissions and grant admin consent:
   - Microsoft Graph: `User.Read`, `Organization.Read.All`, `Policy.Read.All`,
     `DeviceManagementConfiguration.ReadWrite.All`, `DeviceManagementApps.ReadWrite.All`,
     `DeviceManagementServiceConfig.ReadWrite.All`, `DeviceManagementScripts.ReadWrite.All`,
     `DeviceManagementRBAC.ReadWrite.All`, `DeviceManagementManagedDevices.Read.All`
   - Azure Service Management and Azure Storage: `user_impersonation` (only used when backups go to
     an Azure storage account)

   Redirect URI: `http://localhost`.
   The script's `-AllowedGroupId` restricts sign-in to one group.
   To remove TenuVault's access, delete **TenuVault Desktop** under App registrations in the Entra admin center.
2. Admins need an Intune role, for example Intune Administrator. To store backups in Azure they
   also need `Storage Blob Data Contributor` on the storage account.

## Outbound network access

In addition to Microsoft sign-in, tenant APIs, Azure storage, and the licensing service,
these optional features need outbound HTTPS (TCP 443) to GitHub:

| Destination | Purpose and timing | If blocked |
|---|---|---|
| `github.com` | The updater reads the public `ugurkocde/TenuVault` release feed and channel metadata, then requests installer assets. Packaged apps with updates enabled check after 15 seconds and every 6 hours; Settings offers a manual check when updates are enabled and platform policy permits them. | Update checks or downloads fail; the installed version remains available. |
| `release-assets.githubusercontent.com`, `objects.githubusercontent.com` | GitHub release-asset redirects used to download installers and update files. Permit the redirect destinations as well as `github.com`. | Release metadata may load but downloads fail. |
| `github.com`, `raw.githubusercontent.com` | The OpenIntuneBaseline section reads the public list of branches and release tags of the OpenIntuneBaseline repository and its release list when it needs them. | The OpenIntuneBaseline workflows cannot start; uncached packs cannot load. |
| `codeload.github.com` | Downloads the public archive of the selected OpenIntuneBaseline version when a pack is loaded. | Uncached OpenIntuneBaseline packs cannot load. |
| `api.github.com` | Reads the public release notes of `ugurkocde/TenuVault` for What's new. | What's new falls back to the release feed on `github.com`. |

GitHub receives requests for public repository paths and normal connection metadata, such
as the source IP. These download paths do not upload tenant snapshots, policy contents,
Microsoft tokens, or licensing tokens. GitHub does not execute tenant changes; downloading
a pack and applying it are separate actions.

The OpenIntuneBaseline section caches the resolved `main` commit for 10 minutes and up to four loaded packs in memory.
A loaded pack may remain usable during a network outage in the current app session; this
is not a persistent offline pack library. GitHub rate limits can also interrupt downloads.
Blocking GitHub does not itself disable backup, restore, or local file access, which still
have their own authentication, licensing, and storage requirements.

Admins can disable automatic updates in Settings or with the `DisableAutoUpdate` policy
(Windows: HKLM/HKCU `SOFTWARE\Policies\TenuVault`, DWORD `1`; macOS: managed preference
`com.tenuvault.desktop`, boolean `true`, from a configuration profile). Development builds do not auto-update.
GitHub may change asset redirect hosts; validate the redirect chain for the release being
deployed when maintaining a strict proxy allowlist. See GitHub's
[release asset download documentation](https://docs.github.com/en/rest/releases/assets).

Source: `src/main/updates.ts`, `src/main/oib/source.ts`,
`src/main/frameworks/service.ts`, and the installed `electron-updater` GitHub provider.

## Architecture

Electron with a React renderer (Vite) and a Node main process.

| Folder | Contents |
|---|---|
| `src/main` | Main process: sign-in (`auth`), licensing (`license`), backup engine (`backup`), encrypted storage (`storage`), API host (`api`) |
| `src/preload` | The `window.tenuvault` bridge exposed to the renderer (context isolation, sandboxed) |
| `src/renderer` | App shell, desktop pages (onboarding, settings, license) and Next.js API shims |
| `src/portal` | Portal UI pages and their API routes (`app/api/**/route.ts`), imported with the `~/` alias |
| `src/shared` | Types and constants used by both processes |

- **API routes** run in the main process behind an IPC bridge. The renderer's `fetch("/api/...")`
  is forwarded over IPC (`src/renderer/lib/fetch-bridge.ts`); `next/server`, `next/navigation` and
  `next/headers` are small shims.
- **Tokens.** Tenant profiles carry the placeholder `DELEGATED_CLIENT_SECRET` instead of a secret.
  When route code asks for a client credentials token with it, `src/main/api/fetch-bridge.ts`
  answers with a delegated MSAL token for the signed-in admin. Background requests never open a
  sign-in window; the app shows a banner when the admin must sign in again.
- **Sign-in** (`src/main/auth/msal.ts`, `@azure/msal-node`): the system browser on Windows and
  macOS, so admins can use a separate admin account rather than the one signed in to the OS.
- **Backups** (`src/main/backup`) export every Intune object type listed in
  `src/shared/intune/registry.ts` (configuration, compliance, endpoint security, scripts,
  updates, apps, app protection, enrollment and tenant administration), including assignments, as
  `backup-<timestamp>/<type>/<name>.json` plus `metadata.json`. Restore uses the same registry to
  create copies or replace objects in place. App installer files, Apple tokens and certificates
  cannot be exported by Microsoft Graph; those items are kept for reference.
- **Schedules** (`src/main/backup/scheduler.ts`): daily or weekly per tenant, run either on the
  admin's computer or, on Pro and Enterprise, in Azure with no computer on. On the computer the app runs
  them while it is open or in the system tray; slots missed while the computer was off or
  TenuVault was not running run once at the next start. Optional start at login. After each
  backup, backups older than the retention period (default 30 days) are deleted, always keeping
  the newest. In Azure,
  `resources/runbooks/Invoke-TenuVaultBackup.ps1` is an Automation runbook
  with a managed identity that writes the same backup format (setup:
  `resources/New-TenuVaultCloudBackup.ps1` or `resources/cloud-backup/azuredeploy.json`); the app
  only records the setup and reads the runbook's status blob.
- **Local storage** (`src/main/storage`): one AES-256-GCM file per blob, named by an HMAC of the
  blob name, in a folder the admin chooses. The master key is random; admins save a recovery key
  (`TVK2.` bundle containing all key generations) from Settings to read backups on another device.
  Legacy `TVK1.` keys remain importable; save a fresh bundle after importing keys. `blob-emulator.ts` serves the Azure
  Blob REST subset the routes use for local (`tvlocal-<tenant id>`) accounts, so the same code
  reads local and Azure backups. Azure backups are plain JSON; `azure-seal.ts` only opens Azure
  backups an earlier version encrypted (`TVAZ1`) with the device keyring.

## Development

Releases (nightly on every green push to `main`, stable from a version tag) and the signing
secrets they need are described in [RELEASING.md](RELEASING.md).

Development needs Node.js 26 LTS, the version CI uses.

```bash
npm ci
node scripts/build-mcp-bridge.mjs  # Go for the bridge and the platform SDK for device verification
npm run dev          # Electron with hot reload
npm run typecheck
npm run lint
npm test             # unit tests
npm run smoke:mcp    # built stdio bridge, SDK client and local HTTP server with fixtures
npm run smoke:mcp:setup    # built Electron setup screen and a disposable Copilot profile
npm run smoke:mcp:clients  # opt-in external client checks, see RELEASING.md for executable paths
npm run test:coverage # unit tests with coverage
npm run build && npm run smoke -- out/smoke [license-key-file]   # drive the built app, save screenshots
npm run build && node scripts/marketing-shots.mjs out/marketing   # product screenshots with demo data
```

Use `node scripts/mcp-shots.mjs` after a build to capture the Local MCP screen and approval dialogs in both themes with fictional data. See the [native bridge guide](native/mcp-bridge/README.md) for cross-compilation and the [release checks](RELEASING.md#verify-the-local-mcp-server).

`scripts/marketing-shots.mjs` captures the real app UI with fictional demo data injected at the IPC
boundary (no Microsoft or licensing calls, no source changes). The README screenshots in
`docs/screenshots/` come from it.

`npm run test:e2e` runs read-only calls and compares two backups in a temporary encrypted store against
a real tenant. It needs `TENUVAULT_E2E_TENANT_ID`, `TENUVAULT_E2E_CLIENT_ID` and
`TENUVAULT_E2E_CLIENT_SECRET` (an app registration with read access to Intune), and optionally
`TENUVAULT_E2E_STORAGE_ACCOUNT` to check Azure storage access. Set `TENUVAULT_E2E_STORAGE_WRITE=1`
only with a lab storage account. The test creates private containers for that run, checks the
backups, download and tenant metadata, then verifies that it removed the containers.

## Licensing

Community is free for one tenant and needs no license key. Pro covers two tenants and Enterprise the
subscribed quantity. Existing annual subscriptions to Pro or MSP keep their tenant count until the end of the current 12-month term.
Enterprise includes the [audit trail and Intune audit archive](https://docs.tenuvault.com/audit-log/).
[Earlier Pro licenses](https://docs.tenuvault.com/licensing/#existing-pro-and-msp-subscriptions) retain audit access and CIS fixes through the qualifying subscription term or, for one-time and manually issued licenses, for 12 months from issue. Every plan records operations. Without trail access, Recent activity shows up to five recent backups.
Paid access can continue offline for up to 14 days after the last successful license check.
The features each plan includes are defined in
`src/shared/plans.ts`. Pro and Enterprise are bought on [tenuvault.com/pricing](https://tenuvault.com/pricing)
(Polar checkout). An eligible new tenant starts a Pro trial of up to 14 days automatically, with
no card and no email needed, within the limit of tenant trials per installation. Another installation
joins the same trial with its existing end date.
The key holder for a paid plan receives a `TENU` license key by email and pastes it on the License
page. Other admins can use a shared organization license without receiving the key.

- **Online activation, offline verification** (`src/main/license/service.ts`). The app never talks to
  Polar. It calls `www.tenuvault.com/api/desktop-license/{activate,refresh,deactivate,tenant}`, which
  checks the key with Polar and answers with an Ed25519 signed entitlement token bound to one tenant
  and this installation. The app verifies the token with the public key built into it, refreshes it
  every 6 hours and keeps working offline until it expires (14 days). A confirmed refusal (HTTP 403)
  drops the paid token; an outage preserves it only until expiry. A paid activation with an unavailable service is not silently downgraded. Community can work offline without a licensing token, but Microsoft sign-in and live tenant operations still require connectivity.
- **Paid activation per tenant.** Each paid tenant gets its own Polar activation, one per installation and tenant, created
  the first time the tenant is signed in or used. The service ranks a key's tenants by their oldest
  activation: a Pro key covers 2 tenants, an Enterprise key as many as the subscription quantity, and each
  tenant allows 5 installations. Feature and storage access checks use the tenant's effective
  Community or paid plan (`authorizeTenant` in `src/main/api/fetch-bridge.ts`). Removing a tenant releases
  its activation and frees its place on the key. Scheduled and tray backups check the tenant's
  plan first; a tenant that fits neither a paid license nor the one-tenant Community allowance is not backed up, and the failure shows as a
  notification and on the tenant's schedule. The tenant's audit trail lives in its own storage, which
  is closed without a license, so each refusal is also kept in a log on this device (the most recent
  200, in the encrypted app store) and listed on the tenant's Schedule tab.
- **Adding a tenant.** The license is checked when the admin signs in to a new tenant and again
  before the tenant is saved. When the license does not cover it, the tenant is not added, the new
  sign-in is removed and the reason is shown. Connected tenants without a check (for example from
  an older version) are checked at start when they are signed in, otherwise at their next sign-in;
  until then the overview shows "License checked at first use".
- **First run.** Without a key and without a connected tenant the app opens on a welcome screen
  with one **Connect your tenant** button, which opens the guided setup (Set up TenuVault), and quiet
  links for the free Pro trial and a license key. A setup already in progress skips the welcome
  screen, and with no tenant connected the app always opens the guided setup. The tenant's plan is
  shown after the sign-in; admins licensed through their organization need no key. The tenant switcher and the all tenants overview mark tenants the
  license does not cover.
- **Organization licenses.** The key holder can share the license with a tenant's other admins. They
  sign in with the same app registration and are licensed through the `tenant` route, checked with a
  fresh Microsoft ID token; the key never reaches their machine. Pro keys share by default, Enterprise keys
  do not. Shared admins count toward the same per-tenant installation limit.
- **Storage.** Key, activations and tokens live in the app's encrypted store (`safeStorage`: DPAPI or
  Keychain). Without OS encryption they are kept in memory only.
- **Build configuration** (`electron.vite.config.ts`): `TENUVAULT_LICENSE_API_BASE` (default
  `https://www.tenuvault.com`), `TENUVAULT_LICENSE_PUBLIC_KEY` (default: an inert placeholder, so an
  unconfigured build cannot verify paid entitlements), `TENUVAULT_LICENSE_BUY_URL` and
  `TENUVAULT_LICENSE_PORTAL_URL`. `npm run license:keypair` prints a new key pair: the private key goes
  into the website's `DESKTOP_LICENSE_SIGNING_KEY`, the public key into
  `TENUVAULT_LICENSE_PUBLIC_KEY`.
- **Release builds** take the production public key from the `TENUVAULT_LICENSE_PUBLIC_KEY` repository
  secret and the portal URL from the `TENUVAULT_LICENSE_PORTAL_URL` repository variable
  (`https://polar.sh/ugurlabs/portal`). Vercel preview deployments of the website sign with a separate
  sandbox key pair, so their tokens never verify in a release build.

## Releases and code signing

Everything to set up before the first release (Polar, Vercel, GitHub variables and secrets, Apple
and Azure signing) is in [docs/release-setup.md](docs/release-setup.md).

[CI](.github/workflows/ci.yml) runs Linux checks and two batches of setup video tests in parallel.
On pull requests that need installers, it also builds and smoke tests unsigned Windows installers
(NSIS for x64 and arm64, MSI for Intune deployment) and macOS installers (DMG and ZIP for arm64
and x64) at the same time. Both package checks require all tests and both installer builds to pass.
Documentation-only pull requests skip the installer builds.

Manual verification builds wait for the Linux and video checks. After CI passes on `main`,
[Release](.github/workflows/release.yml) builds a signed nightly if the app changed. Pushing a
version tag matching `version` in `package.json` publishes the stable installers and auto-update
feed to this repository's GitHub releases.

The app checks for updates every 6 hours and installs them on restart. Admins can turn this off in
Settings, or for managed devices by policy: the DWORD `DisableAutoUpdate` = 1 under
`HKLM\SOFTWARE\Policies\TenuVault` (or HKCU) on Windows, or the managed preference
`DisableAutoUpdate` = true for `com.tenuvault.desktop` on macOS, from a configuration profile in
`/Library/Managed Preferences` (a value in the user's own defaults is ignored). macOS updates
require signed builds.

A packaged smoke run (`TENUVAULT_SMOKE_APP`) sets the same policy so the build under test never
updates itself, and removes it when it ends. On macOS that file is root's, so run `sudo -v` first
(CI runners have passwordless sudo). The policy it writes carries a `TenuVaultSmokeRun` mark, so
the next run, or `node scripts/smoke-update-policy.mjs --clean`, removes what a killed run left,
once the app that run started has quit. On Windows the policy is per user (HKCU), so run
`--clean` as the user whose run was killed.
One run at a time per machine holds the policy (its lock is the loopback port 47319). A run
refuses to start when any other TenuVault policy is there that does not turn updates off: a
profile for the device or the user on macOS, or a policy key in HKLM or HKCU on Windows.

Signing turns on when these repository secrets exist, and release tags fail without them:

- Windows, Azure Trusted Signing: `AZURE_SIGNING_TENANT_ID`, `AZURE_SIGNING_CLIENT_ID`,
  `AZURE_SIGNING_CLIENT_SECRET` (an app registration with the *Trusted Signing Certificate Profile
  Signer* role), `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
  `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`.
- macOS: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` (Developer ID Application certificate) and
  `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` for notarization.

## Maintainers

- [Ugur Koc (@ugurkocde)](https://github.com/ugurkocde)
- [James Robinson (@SkipToTheEndpoint)](https://github.com/SkipToTheEndpoint)

## License

TenuVault Desktop is licensed under the [Business Source License 1.1](LICENSE). It is source
available, not open source:

- You may read, build, modify and use it at no charge to back up, restore, assess and manage
  Microsoft tenants owned by your organization and its affiliates.
- Managing any customer or third party tenant (for example as an MSP, even with delegated
  access), or offering it, a derivative or its functionality to others, whether paid or free,
  requires a commercial license from Ugurlabs UG.
- Official builds (the signed installers and updates we publish) are licensed under the
  [TenuVault Desktop EULA](EULA.txt), which follows the TenuVault plans (Community, Pro, Enterprise)
  described in [Licensing](#licensing). The installers show it before installation.
- Four years after each version is published, that version becomes available under the Apache
  License 2.0.

Contributions require signing the [Contributor License Agreement](CLA.md). A bot asks for the
signature on your first pull request.
