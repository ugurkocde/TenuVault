# App sign-in, end to end

Tests app sign-in with a published nightly against the test tenant, on real computers. GitHub's
runners cannot do this: they have no managed identity and no TPM to count on, and the test needs an
account that may change Intune, which does not belong in a public repository's secrets. So it runs on
the maintainer's own computers and only reports its result to GitHub.

## What it checks

On Windows and on macOS, with the signed installer users get and a fresh profile:

1. An administrator connects the tenant and makes the first backup.
2. The Backup Reader is verified with each credential the computer has: a certificate of TenuVault on
   both, and on Windows also a certificate whose key is in the TPM and the managed identity of Azure Arc.
3. App sign-in is turned on in Settings, which signs the administrator out.
4. The app backs up the tenant with nobody signed in. The backup must hold the test policy.
5. The test policy is changed in Intune. Restoring it without an administrator must be refused, the app
   must ask for the sign-in, and the policy in Intune must stay as it was.
6. The administrator signs in, is shown with the end of the sign-in, and restores the policy. Intune must
   have it.
7. A restart ends the administrator's sign-in, keeps app sign-in, and the app still backs up.
8. The license installation is released.

The change and its result are read from Intune with a separate identity, not from the app.

## Files

| File | Purpose |
|---|---|
| `run.mjs` | The checks, for the computers in the configuration |
| `first-backup.mjs` | Handles automatic or manual continuation after the access check, verifies local encrypted storage and checks the first backup result |
| `target.mjs` | One computer over SSH: install, start, forwarded ports, clean up |
| `lab.mjs` | The test's own identity in the tenant: reader certificate and test policy |
| `nightly.mjs` | Finds a new nightly, runs the checks, records the result, emails a failure |

The harness, the browser with Microsoft's login page and all credentials stay on the computer that runs
`nightly.mjs`. Nothing secret is copied to the tested computers.

## Test tenant

| Object | Rights |
|---|---|
| Runner app registration, certificate | `Application.ReadWrite.OwnedBy`, `DeviceManagementConfiguration.ReadWrite.All` |
| Reader app registration, owned by the runner | The five read permissions of the Backup Reader for Intune |
| Restore account, no directory role, no MFA | A custom Intune role for device configuration, limited to one scope tag |
| Test policy with that scope tag | Never assigned |
| Azure Arc machine of the Windows computer | The same five read permissions for its managed identity |

After every run the reader accepts no certificate, so nothing a run created stays valid.

## Configuration

A JSON file outside the repository, readable only by its owner. Paths are relative to it.

```json
{
  "tenantId": "", "clientId": "", "runnerClientId": "", "readerClientId": "", "readerObjectId": "", "policyId": "",
  "username": "", "passwordFile": "secret/restore-user.password",
  "runnerCertificate": "secret/runner.crt", "runnerKey": "secret/runner.key",
  "windowsPublisher": "", "macTeamId": "",
  "before": ["vm/vm.sh", "start"], "after": ["vm/vm.sh", "stop"],
  "email": { "from": "", "to": "", "keyFile": "" },
  "targets": [
    { "name": "windows", "os": "windows", "disposable": true, "destination": "user@host", "ssh": [], "folder": "C:\\TenuVault-E2E",
      "credentials": ["generated", "tpm", "managedIdentity"], "managedIdentity": "object ID of the Arc machine" },
    { "name": "mac", "os": "macos", "destination": "user@host", "ssh": [], "folder": "/Users/user/TenuVault-E2E", "credentials": ["generated"] }
  ]
}
```

The Windows computer must exist for this test only (`disposable`): the installer replaces a TenuVault that
is there, and the backups in the account's Documents folder are deleted. On macOS the app runs from the
test's folder, with its own home folder and a mock keychain, because a session over SSH cannot unlock the
login keychain.

## Running it

```bash
npm ci --prefix scripts/nightly-verification
node scripts/nightly-verification/node_modules/playwright/cli.js install chromium-headless-shell
node scripts/app-sign-in-e2e/nightly.mjs <config.json>          # the newest nightly, if it has no result
node scripts/app-sign-in-e2e/nightly.mjs <config.json> <tag>    # this nightly, also again
```

A timer runs the first form. The result is the commit status `App sign-in end to end` on the nightly's
commit. A run that fails is tried once more before it counts, and is then emailed. `RELEASING.md` says what
the result means for a stable release.

The nightly test requires a disposable Windows target with all three credentials and a macOS
target with the generated certificate. For a diagnostic run on one target, pass its name to
`run.mjs` as the last argument. Diagnostic and license recovery runs do not publish a result.

If a result is missing, check the timer on the computer that runs `nightly.mjs`. Its working
copy must include the current test scripts. Open `logs/<tag>.log` beside the configuration file
to see each failed step on each computer. The public status names only the first failure.
Keep the log private. After correcting the failure, use the second command with the same tag.

The organization's license covers five installations. If a run could not release its own, it says so and keeps
the profile. This releases it:

```bash
APP_SIGN_IN_E2E_RECOVER=<profile> node scripts/app-sign-in-e2e/run.mjs <config.json> <tag> <installer folder> <target>
```
