# Releasing TenuVault Desktop

Every change reaches `main` through a pull request that passes CI (admins may push directly).

## Channels

| Channel | When | Version | Updates from |
|---|---|---|---|
| Nightly | Every push to `main` whose CI passed | `0.1.0-nightly.20260926181500`: the next stable version and the build time (UTC) | `nightly.yml` on prereleases |
| Stable | A version tag, or the Release workflow with channel `stable` | `0.1.0` | `latest.yml` on stable releases |

Nightlies preview the next stable version: `package.json`'s version until it ships, then the
patch after the newest stable tag. The newest 20 nightlies stay on the release page.

Release notes list the pull requests merged and the issues closed since the previous release of
the same channel. Label pull requests `feature`, `bug`, `security` or `skip-changelog` to group them.
For a stable release, add highlights to `.github/release-notes/<tag>.md`, such as
`.github/release-notes/v0.6.1.md`. The workflow puts them before the generated changes.

## Licensing invariants

License activation must survive every release. These are contracts with the installed base and
with the licensing service in the TenuVault-Website repository; changing one needs the
compatibility order noted here, not just a green test suite. The full hardening plan and its
rationale live in
[`tasks/license-activation-reliability-2026-11-06.md`](tasks/license-activation-reliability-2026-11-06.md).

- **Entitlement token versions.** The app accepts token versions 1 and 2. Client support for a
  new token version ships in a stable release before the service starts issuing it.
- **Refusal reasons.** The service's `403` reason strings are add-only, and a new reason ships in
  the app's `REASONS` map (`src/main/license/service.ts`) before the service can send it. An
  unknown reason is treated as "service unreachable" and must stay that way: only a confirmed
  refusal with a known reason may drop a cached entitlement.
- **Response shapes.** `activate`, `refresh`, and `tenant` answer `{token, activationId}`;
  `deactivate` answers `{success: true}`. Fields are add-only on both sides.
- **Stored state.** The secure-store keys `license.state`, `license.installId`,
  `license.removedTenants`, `license.communityTenant`, `license.tenantTrials`, and
  `license.tenantTrialInstallLimit`, the `userData` location, and the app identity that protects them
  (signing identity, product name) never change without a migration that older state survives.
  Losing `license.installId` silently consumes another of a tenant's five installations.
- **Licensing host.** Requests go to `https://www.tenuvault.com`, never the apex (it redirects,
  and license requests refuse redirects so the key and Microsoft ID token in the body cannot be
  replayed to another origin). Keep `redirect: "error"` on every request that carries a key, a
  token, or an entitlement.
- **Signing keys.** The app verifies tokens with the Ed25519 public key baked in at build time,
  plus the keys in `ROTATION_LICENSE_PUBLIC_KEYS` (empty outside a rotation). The current key's
  fingerprint is pinned in `scripts/license-public-key.ts`; release builds
  (`TENUVAULT_RELEASE_BUILD=1`, set by the release and manual installer workflows) fail when the
  configured key is the placeholder or any other key. The website mirrors the fingerprint and
  its health check fails when the production signer has another. Never switch the service
  signing key before an app that trusts the new key has shipped; follow "Rotating the license
  signing key" in `docs/release-setup.md`.
- **Released state fixtures.** `test/fixtures/license/` holds the license state bytes released
  versions wrote, and `test/license-upgrade.test.ts` loads them with today's code. Never edit or
  delete a fixture; add one for each stable release whose state format changes.
- **Buyer identity.** The Polar checkout email owns billing only. Activation binds the key to a
  tenant and an installation, never to an email address or a signed-in user. Do not add an
  email, UPN, or OID comparison to any licensing route.

Paid key activation and a real Microsoft sign-in are verified for every nightly by the
[nightly verification](#nightly-verification), not by hand.

A stable release, by tag or by promotion, fails when a commit since the previous stable release
changed a licensing file (`src/main/license/`, `src/main/storage/secure-store.ts`,
`scripts/license-public-key.ts`, `electron.vite.config.ts`) and has not been in a nightly for 24
hours (`.github/scripts/license-soak.mjs`). In an emergency, run the stable promotion by hand
with `allow_unsoaked_license_change`; a pushed tag has no override.

## Sign-in test

A complete first browser sign-in runs in the packaged app before anything ships, so no manual
sign-in check is needed per release. `scripts/sign-in-e2e/` starts the app with a fresh profile,
enters a tenant and client ID, starts the sign-in, takes the Microsoft sign-in address through
Copy sign-in link and follows it in Playwright Chromium, Firefox and WebKit, and in Microsoft Edge
on Windows, one sign-in per engine. A local stand-in for `login.microsoftonline.com` answers the
authorize and token requests with a signed ID token; the app redeems the code through MSAL and
must show the storage step with the signed-in account. The licensing requests that follow are
answered by the stand-in too (`www.tenuvault.com`: the health policy and 401 `invalid_token`, as
production answers an ID token it cannot verify), so the test sends nothing to production;
production licensing stays with the license canary. It also checks that the listener closes after
the answer, that an answer with another state is refused, and that a refusal shows the app's error.

| Event | Linux | Windows | macOS |
|---|---|---|---|
| Pull request (CI) | packaged (`--linux dir`) | packaged, when installers are built | packaged, when installers are built |
| Push to `main` (CI) | packaged (`--linux dir`) | no (CI builds no installers on push) | no |
| Nightly, or stable by promotion (Release workflow on `main`) | no (no Linux release) | packaged, signed | packaged, signed |
| Stable release from a pushed tag | no | packaged, signed, only when the tagged commit has the test | same as Windows |

So every nightly's Windows and macOS packages pass it before they are published, and Linux is
checked on every pull request and push. A nightly or a promotion (the Release workflow run on
`main`) takes the test from the workflow's own commit, not from the release target, so promoting a
nightly that predates the test still runs it against that nightly's packaged app. A pushed tag runs
the Release workflow from the tagged commit itself: a tag on a commit from before the test runs no
sign-in test, so prefer the promotion for such a release.

The app has no test switch: the test changes only the runner, with hosts file entries for both
hosts and a throwaway root certificate in the operating system's trust store (`runner.mjs`). Each
change is recorded before it is made; a workflow step that always runs, also after a cancel or a
timeout, undoes them, reads the machine back and fails the job when an entry or the certificate is
left, when the macOS keychain default or search list is not restored, or when a store could not be
inspected (a failed or empty listing never counts as "removed", and the state is kept for another
cleanup). On Linux a pending regeneration of the CA bundle is retried until the generated bundle
no longer holds the root's fingerprint. The root's private key is deleted as soon as the stand-in's certificate is issued. The test
refuses to run outside CI. Every Playwright browser context skips its own certificate check
(Firefox and WebKit keep trust stores of their own); the app's certificate checks are real.

Credential stores: on Linux the job runs the app in a session bus with an unlocked gnome-keyring
(`XDG_CURRENT_DESKTOP=GNOME`), because packaged builds refuse to start without OS encryption; on
macOS the test makes a disposable unlocked keychain the default for its duration, because the
runner's login keychain can be locked by then.

Screenshots, app logs, `results.txt` and `stand-in.log` are written after every engine and
uploaded as `sign-in-e2e-<OS>` in CI and `release-sign-in-e2e-<OS>` in releases.

## Nightly verification

Every published nightly is installed and used as users get it, by
`.github/workflows/nightly-verification.yml`. It starts when a Release run completes and
verifies exactly the tag and commit that run published (the `published-nightly` artifact the
publish job uploads right after creating the release, also when a later step fails or the run is
cancelled). Runs that published nothing (stable releases, skipped nightlies) verify nothing. It
checks:

- **Installers and signatures.** Every installer is checked before anything runs it. On
  `windows-latest` every published Windows installer (x64 EXE and MSI, arm64 EXE, combined EXE)
  must carry a valid Authenticode signature with the publisher in
  `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`, all with the same certificate subject. The x64 MSI
  installs silently for all users, is checked and removed, then the x64 NSIS installer installs
  silently for the current user. On both installations `TenuVault.exe`,
  `resources/app-backup/TenuVault.Capture.exe` and `resources/mcp/tenuvault-mcp.exe` must be signed by that publisher, and the
  installed app by the installers' subject. On `macos-latest` the app in every published disk
  image and update zip (both architectures) must pass `codesign --verify --deep --strict` with
  a Developer ID Application authority of Team ID `D259ULY2B4`, carry a stapled notarization
  ticket, and be accepted by Gatekeeper as notarized. The runner's own architecture's disk image
  is mounted (license accepted) and its app copied to `/Applications`, and checked again there.
- **Paid key** (`scripts/nightly-verification/license.mjs`). The installed app starts with a
  fresh profile and is driven over the DevTools protocol like the smoke test. It saves the
  licensing canary's Pro key (`LICENSING_CANARY_KEY`) on the welcome screen, activates it against
  production for the verification tenant (the check a first sign-in runs), and checks the
  License page shows the tenant as Active, Pro. The key must not be readable in plain text in
  the profile, a refresh must reach the service and keep Pro, and the key must come back after a
  restart (the operating system credential store round trip; on macOS the login keychain, which
  must be unlocked). The activation is released at the end. On start the app itself releases
  activations of tenants that are not connected, so the activation may already be gone after the
  restart; that is expected.
- **Microsoft sign-in** (`scripts/nightly-verification/sign-in.mjs`). With a fresh profile per
  browser, the installed app goes through Connect your tenant, I already have an app
  registration, the test tenant and client IDs, and Sign in with Microsoft. The harness copies
  the sign-in link the app offers for another browser, completes Microsoft's login page in
  Playwright Chromium, Firefox and WebKit (and Microsoft Edge on Windows), answers "Stay signed
  in?" with No, and checks the app shows "Signed in as" the test user and holds an account whose
  tenant, user and app registration all match. No license key is used.

Both harnesses run with the `DisableAutoUpdate` policy set (as managed deployments use it; on
macOS the workflow writes it to `/Library/Managed Preferences/com.tenuvault.desktop.plist`, where
configuration profiles put it) and check after every start that the running app is the nightly
under test and reports updates as managed, so a newer release the app would otherwise update to
is never what gets verified.

### The canary key and its activations

The paid key check uses the canary's key but its own tenant
(`c0a1b2c3-d4e5-4f60-8a71-9b0c1d2e3f50`), never the canary tenant of
`scripts/license-canary.ts`. The Pro key covers two tenants: the canary's and this one. Each
tenant allows five installations, and each verification is a new installation (the app picks a
random installation ID per profile and keeps it in its encrypted store).

- Paid key checks never overlap: every run's paid key jobs wait in one queue
  (`nightly-verification-paid-key`, `queue: max`, up to 100 waiting in arrival order), and the
  two platforms run one after the other. A run with nothing to verify ends before any queue, so
  it never takes the place of a waiting nightly.
- An activation is released by the check itself; if that step fails, times out or is
  cancelled, by the step "Release a leftover activation", which runs regardless and starts the
  app again with the kept profile (the app also releases the never connected tenant by itself
  on that start). When that release does not succeed either, the step keeps the profile and
  fails, so the leftover shows in the run.
- What none of these can release (a runner lost mid run, a profile the app can no longer read)
  stays on the verification tenant, never on the canary tenant. At most five such activations
  can exist; with five recent ones the next verification is refused with `install_limit`, fails
  and alerts, and the licensing service frees the oldest once it has not been used for 30 days.
  The canary is not affected either way.

### Result and gate

The result is the commit status `Nightly verification` on the nightly's commit, linking to its
run, and the run's `nightly-verification-result` artifact (`{ sha, tag, state, runId }`)
(`.github/scripts/nightly-verification-outcome.mjs` has the rules):

- Only runs from `main` record them: the run a Release run starts, or a manual run from `main`.
  Runs from other branches, pushes and pull requests record nothing and never alert.
- `success` needs all four checks (paid key and sign-in, Windows and macOS) to pass.
- A failed or timed out check records `failure`, fails the run (GitHub emails the maintainer) and
  is emailed with the subject "TenuVault release: nightly verification failed", naming each check
  and how it ended. The release-triggered run always emails; a manual run only with `alert`.
- A cancelled, skipped or missing check records `error` (or `failure` when another check
  failed): the nightly counts as unverified, the stable gate refuses it, and a run with a
  cancelled check never emails.
- A run never writes over the result of a newer verification run from `main` of the same commit
  (one started later). Results are written one at a time (`nightly-verification-result`,
  `queue: max`).

The email goes to `https://www.tenuvault.com/api/desktop-license/nightly-verification-alert`
(TenuVault-Website), authorized with `LICENSING_CANARY_ALERT_SECRET`, with the body
`{ failures: string[], runUrl }`; the route refuses any other field and control, format or line
separator characters, which the alert removes. Where the route is not deployed the request
answers 404, no email is sent, and GitHub's failed run email is the only alert.

The repository is public, so screenshots are kept only for failed checks, for 3 days, with the
license key, the test account and the tenant and app IDs replaced before the capture.

Rerun it for a nightly, for example after fixing a secret or a flaky Microsoft page:

```bash
gh workflow run nightly-verification.yml -f tag=v0.5.3-nightly.20261114180404
gh workflow run nightly-verification.yml -f tag=v0.5.3-nightly.20261114180404 -f alert=true
```

Secrets (Settings > Secrets and variables > Actions):

| Secret | Value |
|---|---|
| `LICENSING_CANARY_KEY` | The canary Pro key, shared with the licensing canary |
| `LICENSING_CANARY_ALERT_SECRET` | The canary's alert secret, also authorizing the nightly verification alert route |
| `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` | The expected Authenticode publisher, shared with signing |
| `TENUVAULT_E2E_TENANT_ID` | The test tenant's ID |
| `TENUVAULT_E2E_CLIENT_ID` | Its TenuVault app registration: public client, redirect `http://localhost`, tenant-wide admin consent |
| `TENUVAULT_E2E_USERNAME` | A dedicated test user without an admin role, without MFA and outside Conditional Access |
| `TENUVAULT_E2E_PASSWORD` | Its password |

Without the sign-in secrets the sign-in jobs fail and say which are missing; they never pass.

A stable release, by promotion or by tag, fails unless its commit passed
(`.github/scripts/nightly-verified.mjs`). The gate trusts no status by itself: it fetches the
run each `Nightly verification` status links to and counts only runs of
`.github/workflows/nightly-verification.yml` in this repository, on `main`, started by a Release
run or by hand. The newest such run decides: it must have finished with success, and its result
artifact must name exactly this commit with `success`. Anything else, including any error
reading GitHub, refuses the release. Rerun the verification for the commit's nightly, or in an
emergency run the stable promotion by hand with `allow_unverified_nightly`; a pushed tag has no
override.

### App sign-in test

App sign-in needs a TPM, a managed identity and an account that may change the test tenant, which
GitHub's runners do not have. `scripts/app-sign-in-e2e/` tests it for every nightly on the
maintainer's own computers and records the commit status `App sign-in end to end`: all three
credentials of the Backup Reader, a backup with nobody signed in, a change refused without an
administrator and a real restore with one. Its README has the setup.

The stable gate reads that status from the repository owner's account only. A failure refuses the
release like a failed nightly verification. Without a result, the release continues with a warning,
because those computers may be off. Rerun it for a nightly with
`node scripts/app-sign-in-e2e/nightly.mjs <config.json> <tag>`.

Nightlies published before this gate existed have no recorded verification. For the first stable
promotion after it lands, run the verification for the nightly being promoted from `main`
(`gh workflow run nightly-verification.yml -f tag=<nightly tag>`) and wait for it to succeed, or
in an emergency promote with `allow_unverified_nightly`.

## Plan boundary changes

A change to what a plan includes (`src/shared/plans.ts`, `src/main/api/plan-gates.ts`) takes
effect with the next release that contains it. Call it out in that release's notes, and keep the
docs-site plan tables saying "from the next release" until the stable release ships. Merged
changes reach nightly users first.

## Verify the audit trail before release

Every plan records operations. Check **Recent activity** on Community and on Pro with a signed
`auditLog: false` claim. Enterprise and Pro without the claim can read, search, export, remove
old entries and archive events. Check the existing offline grace period after term end.

Use an installed Windows service in a test environment and two operator profiles.

1. Copy local service history in only one profile. Disconnect, uninstall, then repeat with the
   operator removed from the Windows group. Compare exports before and after each change.
   Check Coverage for the copy date in each profile, last confirmed queue count and known
   gaps. Accept a gap, then export a past period. The gap and acceptance must remain visible.
2. Leave entries waiting in Azure, then switch to local storage. Verify both profiles report
   the service queue. A copy while entries wait must leave the previous copy time unchanged.
3. Hang the service and then stop it. Verify the audit page shows unavailable status in Storage and retention within
   three seconds of the status request. Restart and verify the queue count returns.
4. Kill the worker during a backup. Restart and verify the run has one start and one outcome
   after recovery. An unconfirmed outcome may remain Uncertain.
5. Let the license lapse and replace the Backup Reader. Recover queued entries. Check the
   original actor, available delivering identity, destination and absence of duplicate entries.
6. Skew one profile's clock. Compare the two profiles' UTC timestamps and cleanup previews.
   New service files must survive cleanup even when an entry has an old timestamp.

Use live test storage with two tenants sharing one container.

1. Include unstamped entries. Check tenant separation on the dashboard, audit trail, exports
   and MCP. Open the separate unassigned list and compare its count with the source.
2. Use the real add-only reader role, lose a successful write reply and retry. Verify one
   stored event and no silent loss when the reader cannot confirm the write.
3. Populate more than 4,000 files. Check pagination, totals, waiting entries and unreadable
   files across pages. Compare JSON, CSV, printable output and MCP coverage notes.

## Verify the local MCP server

Use Node.js 26 LTS for this and every other local check, as CI does. Build the native bridge on each packaging runner with Go from `native/mcp-bridge/go.mod`. The two architecture folders are shared by targets, so build the intended platform immediately before packaging. The build checks the executable format and processor type of both the bridge and the first-party device verifier. On macOS install Xcode command line tools. On Windows install Visual Studio C++ Build Tools, MSVC x64 and ARM64 targets, and a Windows 11 SDK with C++/WinRT and UserConsentVerifierInterop.h. Cross-compiling only the Go bridge is insufficient for a desktop package.

```sh
(cd native/mcp-bridge && go vet ./... && go test ./...)
node scripts/build-mcp-bridge.mjs --all-arches
npm run smoke:mcp
npm run build
npm run build:lab
npm run test:release-bundle
```

The smoke test runs the compiled stdio bridge against an isolated loopback server and fixture tenant for both channels. It checks discovery under a temporary home, the real MCP handshake, tool availability, Windows manifest capture, approval denial, reconnection, entitlement expiry and shutdown. With `TENUVAULT_SMOKE_APP` set to the **executable** inside an unpacked app, it runs that app's packaged bridge. Run it on the runner's native architecture. Also run the normal desktop smoke suite with its disposable profile. The Community check verifies that MCP starts off and refuses activation.

### macOS bridge

For each signed Apple silicon and Intel app, verify the outer application, bridge and device verifier. Check for a Developer ID Application authority, Team ID `D259ULY2B4` and the hardened runtime on all three. The nightly installer verification also checks Gatekeeper and the stapled ticket.

```sh
app="dist/mac-arm64/TenuVault.app"
bridge="$app/Contents/Resources/mcp/tenuvault-mcp"
verifier="$app/Contents/Resources/mcp/tenuvault-verify"
codesign --verify --deep --strict "$app"
codesign --verify --strict "$bridge"
codesign -dv --verbose=4 "$app" 2>&1
codesign -dv --verbose=4 "$bridge" 2>&1
codesign --verify --strict "$verifier"
codesign -dv --verbose=4 "$verifier" 2>&1
file "$bridge" "$verifier"
node scripts/check-fuses.cjs "$app/Contents/MacOS/TenuVault"
TENUVAULT_SMOKE_APP="$PWD/$app/Contents/MacOS/TenuVault" npm run smoke:mcp
```

### Windows bridge

Check both x64 and arm64 unpacked directories. The script verifies the Authenticode signature and matching publisher for the application, capture helper, MCP bridge and device verifier. The installed MSI and NSIS copies go through the same signature checks during nightly verification.

```powershell
foreach ($directory in @("dist/win-unpacked", "dist/win-arm64-unpacked")) {
    ./scripts/check-capture-signatures.ps1 -AppDirectory $directory -ExpectedPublisher $env:AZURE_TRUSTED_SIGNING_PUBLISHER_NAME
    Get-AuthenticodeSignature -LiteralPath (Join-Path $directory "resources/mcp/tenuvault-mcp.exe")
}
$env:TENUVAULT_SMOKE_APP = (Resolve-Path "dist/win-unpacked/TenuVault.exe").Path
npm run smoke:mcp
Remove-Item Env:TENUVAULT_SMOKE_APP
```

### Verify external clients

After `npm run build` and the bridge build, run `npm run smoke:mcp:setup` in a graphical session. On Linux use `xvfb-run -a npm run smoke:mcp:setup`. The built renderer and preload drive the setup service with fictional tenants in a temporary Electron profile. The check cancels once, then confirms an installation into Copilot Global, runs the self-test, calls the configured bridge through the SDK and verifies tenant isolation and activity. It checks the backup health response, denies a backup, defers and reopens a restore, and simulates device verification. Cancellation must produce zero writes and a successful retry must reach the simulated write route only once. It then resets read-only access, removes the entry and stops sharing. Use the development Electron executable for this check. Packaged release builds keep their inspector fuses disabled.

`npm run smoke:mcp:clients` runs the clients whose absolute executable paths you supply. It requires at least one path. Use a disposable machine or test account, trusted binaries and the built bridge. Set `TENUVAULT_SMOKE_APP` as above to exercise the copy inside an unpacked app.

```sh
TV_MCP_TEST_CODEX="$(command -v codex)" \
TV_MCP_TEST_CLAUDE="$(command -v claude)" \
TV_MCP_TEST_COPILOT="$(command -v copilot)" \
npm run smoke:mcp:clients
```

| Variable | What the check verifies |
| --- | --- |
| `TV_MCP_TEST_CODEX` | Installs via the Codex CLI, checks tenant isolation, backup reads and policy redaction through Codex app-server, switches to guarded actions, denies a backup and returns to read-only. Uses `codex exec` with a loopback Responses API to verify what reaches the model and then removes the entry. |
| `TV_MCP_TEST_CHATGPT_CODEX` | Uses the same checks with the Codex executable bundled in ChatGPT desktop and a TOML installation. On macOS look under `ChatGPT.app/Contents/Resources/codex-cli/bin/`. |
| `TV_MCP_TEST_CLAUDE` and `TV_MCP_TEST_COPILOT` | Uses Claude Code or GitHub Copilot CLI with a deterministic loopback model. Checks the tenant list, backup health warnings and redacted policy in model requests and rejects an excluded tenant, access token or sensitive test value. Also checks Copilot's manual installation command. |
| `TV_MCP_TEST_CURSOR` | Enables the server with Cursor CLI, checks all 16 read tools, confirms the two additional tools in guarded mode and checks removal. |
| `TV_MCP_TEST_VSCODE` | Gives VS Code's `code --add-mcp` the generated definition, then calls the saved server through the MCP SDK. |
| `TV_MCP_TEST_DEVIN` | Checks the installation with Devin CLI and runs the command it reports through the SDK. |
| `TV_MCP_TEST_MCPB` | Uses Anthropic's `mcpb` CLI to unpack and validate the exported Claude Desktop extension and calls its embedded executable through the SDK. |

These checks use temporary profiles, a fictional tenant, an excluded customer and fixture backup data. Run only on a host that can execute the selected clients. The tests do not exercise provider billing, signed-in desktop prompts or a live Microsoft tenant. Validate those separately with approved test accounts. Keep real credentials, tenant data and production AI accounts out of fixtures and captures.

### Check the desktop experience

On disposable user profiles, open **Local MCP** with a covered tenant and a test backup. Confirm that the disclosure explains cloud processing and the selected tenants before activation. Leave a second tenant unchecked and verify that both enumeration and direct access by ID exclude it. Install and remove a client with an existing configuration, verify its other entries and rolling backup, run **Test local server**, request a read and deny a guarded action. Verify a restart, **Repair client paths**, token rotation and the read-only reset after disabling. For Claude Desktop, validate the exported manifest with `mcpb validate manifest.json` and import the platform-specific `.mcpb`. In a trusted test project, check `claude mcp list` and `codex mcp get tenuvault`. Confirm the client sees 16 tools in read-only mode and 18 in guarded mode. On an eligible Windows preview PC also check **Register** and **Unregister** for Windows Agent Registry. Verify that changing modes flags a stale registration and that registering again clears the warning. See the [client instructions](docs-site/src/content/docs/mcp/clients.md). Do not use tenant data in screenshots.

### Verify device confirmation

On physical test devices with Windows Hello and macOS device authentication, confirm the signed helper prompts only after a manual approval or privilege increase. Match the request number and target ID. Cancel the prompt, verify no write, then approve a fresh request with a test tenant. Check expiration and sign-out while the prompt is open. An unavailable verifier must block elevated access while read-only setup and denial remain available. Check that the unattended option applies only to the saved scope and that direct HTTP token copy always verifies again. Never automate the system prompt or use a production tenant.

## Backup readability before publication

The Release workflow blocks every stable and nightly publication until **Verify installed backup
upgrades** passes on Windows x64 and macOS arm64. Each runner verifies and installs the signed
NSIS installers or macOS update ZIPs for the preceding published stable, preceding published
nightly and candidate. A missing installer or failed signature check stops the release. Automatic
updates are disabled by policy and the test checks the running version at each launch.

The candidate opens a profile last used by stable, the default profile used by stable and then
nightly, and a fresh profile. Each build saves a local backup. The test uses Windows DPAPI or
macOS Keychain, checks the folder and key fingerprint, lists and downloads every backup, and
compares the manifests and encrypted files after restarting. The fresh profile must warn about
the other profile's unreadable backups. Reopening the original profile must still work.

These runs exclude all live object types so they need no tenant connection. The app writes the
encrypted ownership marker and manifest. Separate fixture tests on both platforms cover historical
policy payloads, older keys and recovery imports. Windows also exports those policies through the
packaged app with DPAPI.

### Manual check for the signed macOS recovery dialogs

Use a disposable macOS account with an unlocked login Keychain and signed installers.

1. Start with a fresh stable installation. Save a local backup, download its archive and save the recovery key. Keep a separate copy of the backup folder.
2. Update to the next stable build, switch to nightly, update to another nightly and return to stable. Keep the same profile and Keychain. At each step, check the folder and key fingerprint, add a backup, restart and download every backup from Backup History. Compare each policy and manifest with its original. Stop the release for any missing backup, unreadable file warning or changed payload.
3. In a second disposable account, open a copy of the backup folder. Confirm that TenuVault warns about the missing key. Import the original recovery key, restart and repeat the download checks. The warning must clear and every archive must match.

## Compatibility notes for 0.6.0

- **Local backup folders.** Lab defaults to `Documents/TenuVault Lab Backups`. A saved Lab override pointing to `Documents/TenuVault Backups` opens for browsing only. In **Settings > Storage and recovery**, switch to the Lab folder or copy backups you can verify with your Lab-created recovery key. The original files are kept. Stable keeps its existing folder settings.

- **Retention.** The app verifies every file of an expired backup before deleting it, including manifest fingerprints on encrypted policies. Cleanup uses the Microsoft time from the current run. In both storage locations, old backups are kept if that time is unavailable, Microsoft Graph and Azure Storage disagree by more than five minutes, or the device clock differs by more than one hour. Backups with dates more than one hour in the future show an Untrusted date label in Backup History and stay outside automatic retention until Microsoft time passes their date. Azure cleanup keeps manifests through payload deletion. An ordinary remnant with neither a 0.6 run record nor a large companion stays in place.

Backups that only skip types for missing access count as successful and still show incomplete coverage. A denied read with a verified grant, an incomplete capture of a readable type or a storage failure counts against backup success.

- **Azure backup coverage.** Run the cloud backup setup script again with the existing values to deploy runbook 1.7.0. It adds iOS app provisioning profiles, enrolled-device Windows Information Protection policies, derived credential settings, and Intune connector and token records. For tenants using Azure storage, the Schedule tab shows **Update the Azure backup runbook** when the last run reports an older version. The notice links to the cloud backup guide and directs you to rerun setup with the existing values. The audit capability threshold remains 1.5.0.

- Comparisons of pre-0.6 backups continue to show deletions for types with no recorded failure. An older backup with an unassigned read failure adds a warning about those deletions. Backups that record per-type outcomes need a complete read for each compared type.

- **Tenant sign-in.** Any tenant can switch sign-in method under Settings > Sign-in, including
  a tenant connected before 0.6. Its first switch starts from the own app registration in its
  profile and keeps the profile, schedules, backups, Backup Reader, retention and license.
  After a downgrade to 0.5.x, a tenant uses its own app registration if it has one. When you return
  to 0.6, a tenant on its own app registration stays signed in unless 0.5.x signed in with a
  different account or signed out. A tenant on the TenuVault app needs a fresh sign-in if you signed
  in to it again in 0.5.x. Token refreshes and restarts in 0.6 keep the sign-in. Tenants that share
  one multi-tenant app registration also share its saved sign-ins: signing one of them in or out in
  0.6 keeps the others signed in, also when TenuVault closes right after the sign-in. If 0.5.x
  signed in with a different account or signed out in any of them, every tenant on that
  registration needs a fresh sign-in. New TenuVault app
  and in-app registration setups use the tenant from Microsoft sign-in by default. Use the tenant
  ID or domain option for a guest tenant. Existing app registrations still require their IDs.

  Before downgrading to 0.5.x, switch to your own app registration in 0.6 if the tenant uses
  the TenuVault app. If you already downgraded, sign in again in 0.5.x with the tenant's own app
  registration (its profile keeps that client ID), or return to 0.6 to recover the connection.
  Removing the tenant in 0.5.x deletes its backup schedule.

  A tenant connected before 0.6 has backup access for every service, because 0.5.x stored no
  access level. Signing in, switching and the Check step ask for and require backup permissions
  only. A registration from the 0.5.x setup script keeps restoring with the write permissions it
  already has, without a new prompt. A switch is refused only when backup permissions are
  missing; restore permissions are requested at the first restore.

- **TenuVault app.** 0.6 offers two sign-in methods: the TenuVault app and your
  own app registration. If the TenuVault app is temporarily unavailable, choose your own app
  registration. Earlier 0.6 lab or nightly profiles that used Start now prompt you to choose
  a sign-in method; existing backups stay readable and scheduled backups pause with a notice
  until a method is chosen.

- **Intune policy sets.** Policy sets stay under Apps. Standard Intune setup already includes the Configuration permission. A signed-in backup with neither Configuration permission marks policy sets **Not read**. A Backup Reader without the Configuration read role fails its credential check. The restore preview blocks policy sets that lack the Configuration write scope and names the missing permission.
- **Stable Entra coverage.** Back up device registration and enrollment, authentication methods and contexts, terms of use, and optional groups and devices. Eligible group directory restore requires individual review. The expanded Entra catalog is available for lab testing.
- **Upgrade from 0.5.x.** Intune and Conditional Access retain their saved choices. Entra device and access settings are available through a switch on Check and in Settings. Groups and device inventory are opt-in. Azure Automation runbook 1.7.0 retains its Intune and Conditional Access coverage.
- **Runs that read nothing.** A run now reports Failed when every selected type was left out by a permission, role, license or sign-in requirement. This includes a run for Entra ID with every selected type left out, and a custom Intune run in which every selected optional type is denied. The scheduler treats both as failures and retention keeps earlier backups. A successful read that returns an empty list or an unset policy still counts as coverage.
- **Downgrade and unattended backups.** Before assigning a Backup Reader permissions for Entra ID beyond the old Conditional Access read role, update every computer that uses it. Versions before 0.6 reject those additional roles. Azure Automation continues to cover Intune and separately configured Conditional Access. Use desktop manual or scheduled backups for Entra device and access settings.
- **Stored state.** The existing `services.modules` keys now retain independent service switches, opt-in areas and the requested access level. The health history stores bounded evidence in encrypted app state, scoped to the tenant and connection. The first check establishes a baseline. Evidence from an old connection or reader cannot verify the one currently in use.

- The 30 minute directory consistency rule now applies only to confirming TenuVault's own uncertain relationship additions and removals when its journal records an acknowledged opposite write for the same member and object. Preview reads can still be stale after TenuVault's own write; run a fresh preview when needed. Acknowledged results survive same-session save retries. Cancellation keeps the execution page ID visible for recovery and is shown only for the active restore request.
- Directory exact member removal is not performed for Conditional Access includeGroups or excludeGroups targets because membership changes can affect policy enforcement and safe remaining membership cannot be established across concurrent edits or replication delay. Remove those members in Microsoft Entra. Unreadable targeting blocks removal; ordinary security-group removals remain available. Member additions, owner additions and nonempty descriptions retain their existing checks. Synced and formerly synced users and groups remain blocked. Throttle waits can be cancelled and safely resumed, relationship previews reuse a saved bounded difference, and Windows startup keeps file flushes without requiring directory handles.

- Directory restore opt-in adds only the admitted operation scopes and the read scopes needed for protection. Backup, Backup Reader provisioning, allowlist and renewal remain unchanged. Account state, recycle recovery, invitations, licenses, Microsoft 365 groups, dynamic rules, privileged groups and nested principals remain blocked. Recreated identities get new IDs and need reference review; recreated users need sign-in setup in Entra.

- Directory restore for eligible Entra ID groups requires Pro or Enterprise.

- Settings, Storage and recovery now saves designated recovery account IDs per tenant and shows guarded restore results, saved reference reports and read-back reconciliation. Guarded history has no manual outcome reset. Protected identity resolution includes group members, group owners and PIM eligibility; incomplete safety reads block a future identity write.

- New Azure Automation backups record which types were read in full. If a policy detail read fails, drift leaves that type out of the comparison. Older backups still report deletions for types without a recorded failure and warn when a failed read could not be assigned to a type.
- Cloud change reports now warn when either backup declares directory inventory that Azure Automation did not compare, including a missing or unreadable large companion. Ordinary report exports retain their previous JSON, Markdown and HTML layout. Azure Automation does not capture directory inventory.

- Large backups use `intune-backups-large`, with claims and manifests under `backup-large-<UTC start time>/` and snapshots and shards under `payload/backup-large-<UTC start time>/`. Ordinary and older backups keep their existing paths in `intune-backups`. Before a Backup Reader captures large types, rerun `New-TenuVaultStorage.ps1 -BackupReaderAppId <application ID>` with the usual storage arguments to provision both containers and the writer role on each. History adds one bounded discovery listing and, locally, one container-properties read; it never enumerates large payloads. No large backups using the earlier unreleased layout are migrated.
- Ordinary types always stay in `intune-backups`. Mixed runs publish ordinary snapshots first, then write a separate large companion folder with the same run ID and start time. History resolves reciprocal manifests with matching folder, tenant and nonempty run IDs into one run with combined status and coverage. Missing, unreadable, running, cancelled, interrupted or mismatched companions make the run incomplete with per-large-type causes, including recorded capture failures. Ordinary restore and comparison remain independent. Retention evaluates verified complete pairs together and protects runs inside retention. Owned incomplete, cancelled, crashed, orphaned and partly deleted halves expire after the tenant's retention period plus a 7-day recovery grace, on both storages. Cleanup requires a consistent app ownership claim for the tenant; unverified, forged and foreign claims are kept and reported. Forever deletes nothing. Claims are deleted last so the next eligible pass finishes interrupted cleanup. Logs report deleted and retained counts and bytes; history shows recovery guidance and known costs, explicitly marking unfinished large payload costs as unavailable when no size manifest exists. Ordinary backups without companions retain their existing behavior. Dashboard counts resolved history rows without regrouping copied run IDs and scopes attempt reconciliation by tenant. Complete large discovery proves an undiscovered companion is missing with zero extra GETs; failed or partial discovery permits at most 8 direct companion lookups per request and marks the rest unresolved with a cause. Complete mixed runs export and import as a single version 3 tar preserving both reciprocal manifests. An explicitly labeled ordinary-only ZIP removes companion dependencies and imports independently. Ordinary-only ZIP export and import remain unchanged. Each manifest links its companion; the ordinary manifest records large outcomes separately in `LargeBackupOutcomes`. A missing, refused or unwritable large container affects only large types, reported as not read with cause `storage` and the message "Storage not provisioned for large backups" plus the provisioning step. Large discovery failures omit large history with a warning and preserve all ordinary history. A large-only import needs no ordinary container. Existing ordinary and 0.5.x paths and request counts remain unchanged, apart from the already introduced bounded large discovery request. A Backup Reader with only its 0.5.x container assignment needs no storage changes for ordinary types; rerun the provisioning script above only to enable large storage, rather than granting a broader Contributor role.

- Large inventory infrastructure is opt-in through a type's volume declaration. Existing ordinary type snapshots and inline Items manifests remain unchanged. Large backups add bounded LargeItems indexes and sorted relationship shards, require this release to browse, and export as uncompressed POSIX tar. Backups without large types retain ZIP and remain readable by the current release. The archive importer accepts both formats, enforces proportional finite limits and commits metadata last. Large runs yield to queued tenants at page boundaries and leave other tenants' schedules eligible while running.

- Adding permissions checks the connected access token's delegated claims for existing consent and refreshed access. This avoids false refusals when the sign-in response lists fully qualified scopes or `.default`. Unreadable and app-only tokens require a delegated sign-in. Scope names and known registration GUIDs are compared without regard to case, while existing consented scopes keep their spelling when updated.

- Settings can add delegated service, area and supported restore permissions to the exact connected registration after an administrator sign-in and preview. This separate action requires existing tenant-wide consent and a credential-free, single-tenant public client with root-path HTTP localhost or 127.0.0.1 redirects, with or without a port. Individual consent requires separate administrator review. Existing grants are updated in place; partial or unanswered writes require a fresh preview before retrying. The app rereads each exact write target immediately before updating it and reports observed concurrent changes as partial. Graph offers no documented conditional update for these whole-value replacements; a simultaneous edit can still be lost. Quick setup reuse and the Backup Reader are unchanged.

* New tenant setup uses Connect, Check, Storage and First backup. Intune is included. The switch on Check adds Entra device and access settings and Conditional Access. Setup requests backup access only. Settings controls optional areas, and supported restores show how to request additional access when needed. Existing tenants keep their applicable service settings. Setup waits up to 20 seconds for the permission result before offering storage. An unavailable check is advisory.

Put these in the next stable release's notes, then remove them here.

- **Services and permissions.** Settings now checks Graph sign-in, the Backup Reader and storage
  independently, shows exact missing-permission routes and dated backup verification, and requires
  confirmation before Intune is turned off. Intune off is visible in backup history and schedules.
  Conditional Access keeps its independent choice inside the Entra ID card. Entra device and
  access settings stay off for existing tenants until enabled. Each card shows permissions and last-backup verification.
  The Azure CLI permission route skips scopes already declared on the registration. If a consent
  write fails, check consent in Entra before retrying because the request may have been applied.

- **Connection health history.** Health records now keep the active Backup Reader certificate's
  public SHA-256 thumbprint. Earlier health evidence is discarded when its account, registration,
  storage connection or active reader credential changes, including after restarting the app.
  Older health evidence with no persisted ownership is discarded conservatively at the next read.
  Acknowledgements use the displayed report's receipt, so later notices remain visible.

- **Connection checks.** TenuVault asks Microsoft for a new token of the signed-in admin when it
  starts (for the tenant that is open only), after a sign-in, and when a backup of a tenant starts
  and ends, and for a new Backup Reader token before a scheduled backup that runs with the reader.
  Admins who watch the Entra sign-in logs see more non-interactive sign-ins of the TenuVault app
  registration than before. No new destination and no new permission: the firewall allow list
  does not change.

- **Setup diagnostics.** After the first successful backup in guided setup, new installs ask
  whether to share setup diagnostics with `POST https://www.tenuvault.com/api/desktop-events`
  (schema 1). Turning it off or setting the disable policy sends `POST /api/desktop-events/erase`.
  The website's ingest and erase endpoints
  and the privacy page's setup diagnostics section must be deployed before a
  build with this feature ships, nightlies included; until then a sharing install retries with
  backoff and drops its queue after 7 days. The event names and props are a contract with that
  endpoint: they are add-only, and a new event or prop ships on the server before any app sends
  it. Existing installs are never asked. Admins can turn it off with the `DisableSetupDiagnostics`
  policy (Windows DWORD under `SOFTWARE\Policies\TenuVault`, macOS managed preference for
  `com.tenuvault.desktop`).
- **Services per tenant.** Intune can be turned off for a tenant under Settings > Services and
  permissions; it stays on for every existing tenant until an admin turns it off. The setting is
  stored in the same place and shape as before (`services.modules` in the app state), with more
  fields per service. Versions before 0.6 ignore those fields and always back up Intune, so a
  downgrade backs up Intune again for a tenant that had it off. Restore history now needs access
  to a service the tenant backs up (Intune while it is on), and its refusal message no longer
  names Intune.
- **Backup Reader per service.** A Backup Reader now follows the services its tenant backs up. The
  five Intune permissions are required only while Intune is on, and the reader may hold the read
  permission of any service (`New-TenuVaultBackupReader.ps1 -Services`, `-Areas`). Versions
  before 0.6 know only the Intune permissions and `Policy.Read.All`: they refuse a reader that
  holds any other permission ("permissions beyond read-only backup"), and its scheduled backups
  stop on that computer. A reader shared by several computers must not get Entra ID
  permissions before every one of them runs 0.6. A reader verified before the update keeps
  working unchanged. A change of its permissions no longer stops scheduled backups: they keep
  running with the verified permissions the reader still has, leave out what a removed permission
  read, and the Backup Reader card asks for a new verification.
- **Setup script parameters.** `New-TenuVaultDesktopApp.ps1` takes `-Services`, `-RestoreAccess`
  and `-Areas`. Without them it requests exactly the permissions it requested before, and every
  existing switch works as before. Quick setup still reuses an app registration that has
  tenant-wide admin consent for one of the Intune permissions of the default set, and now also one
  whose consent covers more than half of the permissions that backing up Entra ID asks
  for, or everything a setup for Conditional Access alone asks for (`User.Read`,
  `Organization.Read.All` and `Policy.Read.All`). When sign-in to the enterprise application of
  such a registration is turned off, setup stops instead of creating another one.

- **Backup coverage and outcomes.** A backup's `metadata.json` gains two fields: `Coverage`
  (`Complete` or `Incomplete`) and `Outcomes` (one entry per selected type: saved, not configured,
  skipped with a cause, or failed). `Status`, `Failures`, `SkippedTypes`, `FailedTypes` and every
  other field keep their meaning and their values, so the result of a backup, scheduled retries,
  notifications and retention do not change for a tenant that backs up what it did before. What
  is new to see: a backup with a type that was left out (for example one the app registration is
  denied, or one the Backup Reader does not read) shows "Coverage incomplete" in the backup result
  and in Backup Details. Versions before 0.6 ignore both fields and import such a backup as
  before. A backup that holds a type those versions do not know is refused there as a whole
  ("Unsupported backup item"). Backups made before 0.6 import into 0.6 and show no coverage.
- **A backup that read nothing fails.** A backup in which every selected type was left out (for a
  missing permission, role or license, or because only a signed-in admin can read it) used to end
  as successful although it held nothing. It now ends as failed with "Backup failed: nothing
  could be read" and the cause most of its types share. The scheduler retries it, the
  notification is a failure and every older backup is kept. This shows for a tenant that backs
  up only Conditional Access or Entra ID. For Intune it shows only when the backup
  choice leaves out device configuration profiles, compliance policies, settings catalog and
  endpoint security policies and administrative templates, and every remaining type is denied;
  a refused read of those four always failed the backup. A backup that read some types and left
  others out ends as before, and so does one whose types are all empty or not set up.
- **Refusals and pauses are counted per service.** For a tenant that backs up Intune and
  Conditional Access, refused reads and throttling are now counted for each service on its own.
  Five consecutive refused Intune reads end the backup even when Conditional Access reads succeed
  in between, and a pause of more than five minutes that Microsoft Graph asks of Intune no longer
  stops the Conditional Access reads. Requests that get no answer still count for both together.
- **Restore capability.** Every type has a restore capability, and a type without one is never
  written to a tenant by restore, revert, change sets, Sync, baselines or the copy to another
  tenant. Every type of earlier versions keeps what it could do.
- **Recovery drill copies.** A recovery drill (new in 0.6, Pro; Enterprise for a drill into another
  tenant) names its copies `[Drill] <name>`, also in another tenant, where a normal copy keeps the
  original name. **Delete drill copies** deletes only the IDs the drill recorded, and only while
  the name still starts with `[Drill] `, so a renamed copy is kept. Versions before 0.6 have no
  drill tab: after a downgrade, delete leftover copies in Intune with the IDs in the PDF log.


## Cutting a stable release

For 0.7.0, check the [verification record](tasks/release-0.7.0-verification.md) against the
nightly you plan to promote. If a newer nightly appears, check its commit before promotion.

- [ ] After GitHub publishes stable `v0.7.0`, run `node docs-site/scripts/finalize-0.7.mjs`
  from the repository root. It confirms publication before removing the 0.7.0 nightly notices
  and updating the current stable version references. Run `npm ci --prefix docs-site` and
  `npm run build --prefix docs-site`. Verify that the rendered guides no longer describe 0.7.0
  as nightly only or 0.6.6 as current. Review the README and docs changes and merge them by PR.

Either promote the newest nightly (recommended, it ships exactly what nightly users ran):

```bash
gh workflow run Release -f channel=stable            # version defaults to what the nightly previewed
gh workflow run Release -f channel=stable -f version=0.1.0
```

or tag a commit on `main`:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

For a minor or major release, raise the version in `package.json` first; nightlies then preview it.

## Feature catalog

Stable releases attach `TenuVault-<version>-features.json` and `TenuVault-<version>-features.pdf`
built from the release commit. A commit without the builder skips this step with a warning.
A separate job uses the Store Blob secret to verify and publish the [catalog](docs/feature-manifest.md).
Re-run that job if publication fails. It keeps newer aliases and never replaces versioned files.
Nightlies omit both files. CI keeps `feature-catalog-preview` for three days.

## Microsoft Store

TenuVault is listed in the Microsoft Store as an EXE app (Partner Center, Ugurlabs account).
Partner Center rejects GitHub release asset URLs because they redirect, so after every stable
release the `store` job of the Release workflow copies both Windows installers to the website's
public Vercel Blob store (`intunesnap-website-blob`). The package URLs follow this pattern:

```
https://aip4uoqwpdmqzreb.public.blob.vercel-storage.com/desktop/v<version>/TenuVault-<version>-win-x64.exe
https://aip4uoqwpdmqzreb.public.blob.vercel-storage.com/desktop/v<version>/TenuVault-<version>-win-arm64.exe
```

- The job uploads exactly the files on the GitHub release, checked against their SHA-256 digests,
  then fetches each URL without following redirects and checks HTTP 200 and the digest. The URLs
  are in the job summary, not in the release notes.
- Microsoft requires that the file behind a submitted URL never changes, so objects are never
  overwritten. Re-running the job passes when the stored files are identical and fails when they
  differ. A fixed build ships as a new version with new URLs.
- Nightlies are never uploaded.
- Secret `VERCEL_BLOB_READ_WRITE_TOKEN`: the `BLOB_READ_WRITE_TOKEN` of the TenuVault-Website
  Vercel project (production). Without it, stable releases still publish on GitHub, but the
  `store` job fails.

## WinGet and Homebrew

Every stable release also goes to WinGet and Homebrew, through the `package-managers` job of the
Release workflow (`.github/workflows/package-managers.yml`). Nightlies never do.

- **WinGet**: Komac (pinned version and checksum) opens a pull request for `UgurLabs.TenuVault`
  in `microsoft/winget-pkgs` with the x64 and arm64 EXE installers and the x64 MSI. It takes the
  package metadata from the newest version already there and the installer details from the
  files. The new version is installable once Microsoft's validation passes and the pull request
  merges, usually within a day. `winget install TenuVault` installs TenuVault Desktop.
- **Homebrew**: the job writes `Casks/tenuvault.rb` in
  [`ugurkocde/homebrew-UgurLabs`](https://github.com/ugurkocde/homebrew-UgurLabs) with the
  release's disk images and the SHA-256 digests GitHub recorded for them
  (`.github/scripts/homebrew-cask.mjs`). Users install with
  `brew install ugurkocde/UgurLabs/tenuvault`. The app updates itself, so the cask sets
  `auto_updates true`.
- Both steps skip a version that is already published, so re-running is safe. To publish a stable
  release again, run `gh workflow run "Package managers" -f tag=v0.1.0`.
- Secret `PACKAGE_MANAGERS_TOKEN`: a classic personal access token of the account that owns the
  `winget-pkgs` fork (ugurkocde) with the `public_repo` scope. Komac pushes the manifest branch
  to that fork and opens the pull request from it; the same token writes the cask. Without it,
  stable releases still publish on GitHub, but the `package-managers` job fails.

The earlier terminal app (TenuVault TUI, archived) used the same WinGet ID and cask name before
0.5.1. Its WinGet versions 1.2.1 to 1.7.2 were submitted for removal on 2026-11-12, so that the
desktop app is WinGet's newest version; until those removals merge, `winget install TenuVault`
still picks 1.7.2.

## Signing secrets

Every release is signed. Set these repository secrets once (Settings > Secrets and variables >
Actions, or `gh secret set NAME`); the workflow stops with the missing name when one is absent.

Windows, Azure Trusted Signing:

| Secret | Value |
|---|---|
| `AZURE_SIGNING_TENANT_ID` | Tenant of the app registration allowed to sign |
| `AZURE_SIGNING_CLIENT_ID` | Its client ID (role: Trusted Signing Certificate Profile Signer) |
| `AZURE_SIGNING_CLIENT_SECRET` | Its client secret |
| `AZURE_TRUSTED_SIGNING_ENDPOINT` | For example `https://weu.codesigning.azure.net` |
| `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME` | Trusted Signing account name |
| `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME` | Certificate profile name |
| `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` | Subject name on the certificate, for example `Ugur Koc` |

macOS, Developer ID and notarization:

| Secret | Value |
|---|---|
| `MAC_CSC_LINK` | Developer ID Application certificate as a base64 encoded `.p12` (`base64 -i cert.p12`) |
| `MAC_CSC_KEY_PASSWORD` | Its password |
| `APPLE_API_KEY` | Contents of the App Store Connect API key (`AuthKey_XXXX.p8`) |
| `APPLE_API_KEY_ID` | The key ID |
| `APPLE_API_ISSUER` | The issuer ID |

The Developer ID Application certificate belongs to Apple Team ID `D259ULY2B4`. The nightly
verification refuses an app signed by any other team (`EXPECTED_TEAM_ID` in
`scripts/nightly-verification/install-macos.sh`); change both together if the team ever changes.

Licensing (already set): secret `TENUVAULT_LICENSE_PUBLIC_KEY`, variable `TENUVAULT_LICENSE_PORTAL_URL`.

Microsoft Store (already set): secret `VERCEL_BLOB_READ_WRITE_TOKEN`, see [Microsoft Store](#microsoft-store).

## Release trust boundary

Both maintainers have the same rights and follow the same rules; nobody can bypass them.

- Merging to `main` needs a pull request and green CI (typecheck, tests, smoke test, Windows and
  macOS packaging), no approval. Every merge becomes a nightly.
- A stable release promotes the newest nightly's commit, so stable only ships a build nightly
  users already ran. That commit's nightly must also have passed the nightly verification. Any maintainer may start one.
- Releases only build commits reachable from `main`, and manual runs must be started from `main`.
- Pull request installers are unsigned and receive no signing credentials. For manual CI,
  select `signed_windows` to verify the signed Windows app and capture helper and upload a
  portable x64 verification ZIP alongside the installers. Select `signed_macos` to verify
  Developer ID signatures and notarization and upload both architectures' DMGs and ZIPs.
  Both options use release signing credentials and deliver the installers through GitHub
  Actions artifacts. To request both:
  `gh workflow run ci.yml --ref <reviewed-branch> -f signed_windows=true -f signed_macos=true`.

In 0.6, a signed-in backup keeps device configuration profiles when Microsoft requires Intune restore access to read an encrypted OMA-URI value. The backup completes with incomplete coverage. Capture a new manual backup with restore access before restoring the profile.
