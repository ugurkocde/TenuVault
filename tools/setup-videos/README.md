# Record the Azure storage setup

This Linux tool records the real Azure Portal workflow for creating and securing a storage account. It then uses the built TenuVault desktop app to show how to connect that account from **Settings → Sign-in → Change storage**.

## Prerequisites

- Node.js 22.12 or later, the root dependencies, and a current production build of TenuVault.
- Azure CLI, Xvfb, xauth, xset, and ffmpeg with X11 capture and libx264 support. ffprobe must also be available. The tool checks their usual locations, including `~/.local/bin`.
- Azure CLI signed in to a dedicated development tenant and active development subscription. The CLI account needs permission to read the tenant, inspect and create the demo security group, and verify and remove the demo resources. The automatic recorder identity also requires permission to create users, add group members and grant subscription Owner. Allow the portal user to enroll or use a third-party authenticator app under the tenant’s existing policies.
- Use the Azure Portal in English and a development subscription with no real customer data. Portal resource lists and content outside the known identity fields may still appear in the recording.

## Run

From the repository root:

```bash
npm ci --prefix tools/setup-videos
npm exec --prefix tools/setup-videos -- playwright install chromium
npm run build
export AZURE_DEV_TENANT_ID='your-development-tenant-id'
node tools/setup-videos/record-azure-storage-setup.mjs \
  --output ~/tenuvault-videos/azure-storage-setup-v1.mp4 \
  --stills-dir ~/tenuvault-videos/stills \
  --fps 30 --location westeurope --rg tenuvault-backup-rg
```

Use new output paths for each run. Run with `--help` for all options. Use `--verify-real` to also try creating `intune-backups` with Azure CLI's Entra identity. That optional check can remain unconfirmed while Azure permissions propagate. The desktop's **Access confirmed** state is scripted for the demonstration. The post-recording Azure CLI checks verify the actual storage settings and role assignments before publishing the local files.

| Environment variable | Purpose |
| --- | --- |
| `AZURE_DEV_TENANT_ID` | Require an exact match for the active Azure CLI tenant. |
| `AZURE_FORBID_TENANT_ID` | Refuse to run against this tenant. |
| `AZURE_PORTAL_USERNAME`, `AZURE_PORTAL_PASSWORD`, `AZURE_PORTAL_TOTP_SECRET` | Supply all three through your secret manager to use an existing dev recorder account with an enrolled authenticator. The account needs Azure rights to create the demo resources and assign both storage roles. With none supplied, the tool creates a temporary user and enrolls its authenticator. |
| `FFMPEG_PATH`, `FFPROBE_PATH` | Optional executable overrides. |

## Privacy and cleanup

Sign-in and MFA enrollment finish before capture starts. The overlay replaces the discovered tenant, subscription, user and verified domain identifiers in the Portal and its frames. It also masks account-menu fields and common inputs for keys and connection strings. Review the MP4 and PNGs before sharing them. Keep the MP4 and working captures outside Git.

The Portal creates the resource group with a unique run tag in the **Resource groups** wizard, then selects it on the storage account's **Basics** tab. The recorder refuses an existing group name and verifies the exact subscription, resource group ID, and tag before deleting the group. `--keep-rg` preserves it. A temporary user and its subscription role assignment are removed using their exact IDs. The reusable `TenuVault Intune Admins` security group is retained. A supplied user is only used to sign in. The tool leaves MFA and Conditional Access policies as configured.

The stills directory includes chapter PNGs and `recording-metadata.json` with timecodes, video properties, and verification results. A failed run discards its staged media. If Azure refuses a cleanup operation, the error names the operation so you can check the development subscription before rerunning.

## Record FV-01 with the scenario engine

`cli.mjs record FV-01` records the same Portal workflow as a scenario capture, so the walkthrough goes through `edit`, `cut-vertical` and `verify` like the offline scenarios and publishes through `local.mjs` (see [Record and publish locally](#record-and-publish-locally)). It uses the same Azure CLI checks, Portal sign-in with recording off, identifier masking and cleanup as `record-azure-storage-setup.mjs`, and it also replaces any other GUID the Portal shows, such as deployment correlation IDs, with the zero GUID. The desktop part runs the offline fixture app: **Settings → Sign-in → Change storage**, the new storage account, **Check access** (the access result comes from the fixture) and **Save**.

```bash
export AZURE_DEV_TENANT_ID='your-development-tenant-id'
node tools/setup-videos/cli.mjs record FV-01 --out "$capture_dir" [--location westeurope] [--rg tenuvault-backup-rg]
node tools/setup-videos/cli.mjs edit FV-01 --manifest "$capture_dir/capture-manifest.json" --out "$export_dir"
node tools/setup-videos/cli.mjs verify FV-01 --dir "$export_dir" --manifest "$capture_dir/capture-manifest.json"
```

Each scenario step keeps only its on-screen work. Navigation, Azure validation, the storage deployment and the switch to TenuVault happen before a step is ready and are cut. The capture warns when the landscape edit would fall outside 120 to 180 seconds. After recording it verifies the storage settings and both role assignments with Azure CLI and refuses to publish the capture if any check or any cleanup fails.

### Recorder service principal

`local.mjs record FV-01` signs in inside the container with `az login --service-principal` from `AZURE_RECORDER_CLIENT_ID`, `AZURE_RECORDER_CLIENT_SECRET`, `AZURE_RECORDER_TENANT_ID` and `AZURE_RECORDER_SUBSCRIPTION_ID`, read from the macOS keychain. Use a dedicated development tenant and subscription. The service principal needs:

| Where | Permission | Used for |
| --- | --- | --- |
| Microsoft Graph (application) | `Organization.Read.All` | Read `/organization` for the tenant name and verified domains the overlay masks. |
| Microsoft Graph (application) | `Group.ReadWrite.All`, or `Group.Read.All` with `Group.Create` | Find the `TenuVault Intune Admins` security group and create it on the first run. |
| Microsoft Graph (application) | `GroupMember.ReadWrite.All` | Add the temporary Portal user to the group. |
| Microsoft Graph (application) | `User.ReadWrite.All` | Create the temporary Portal user and delete it afterwards. |
| Azure RBAC, subscription scope | **Owner**, or **Contributor** with **User Access Administrator** | Create, check and delete the tagged resource group, read the storage account and its role assignments, and grant and remove the temporary user's subscription **Owner** assignment, which the Portal user needs to create the account and assign both storage roles. |

The temporary user enrolls a third-party authenticator app through the TOTP flow in `lib/portal-auth.mjs` before recording starts, so the tenant must allow software OATH tokens, and Conditional Access or Identity Protection must not block a new user signing in from your network. After every FV-01 run, `docker/run.sh` deletes any remaining resource groups tagged `tenuvault-recording-run` and users named `tv-video-user-*`. A subscription **Owner** assignment for a deleted user can remain and shows as an unknown principal. Remove it by hand.

## Record and publish locally

No video is recorded in GitHub Actions. Videos are made on a developer machine, only when someone asks for them. The engine needs Linux (Xvfb, x11grab, Landlock and the pinned Linux FFmpeg), so `local.mjs` runs it in a container built from `docker/Dockerfile` for the host's architecture. Rosetta-emulated amd64 containers lack the Landlock syscalls that confine the offline app, so Apple silicon uses a native arm64 image, and the x64-only pinned FFmpeg runs inside it through Rosetta. OrbStack (`brew install --cask orbstack`) is the tested runtime.

```bash
node tools/setup-videos/local.mjs record FV-04 FV-05   # record, edit and verify into .video-runs/<run>/
node tools/setup-videos/local.mjs publish              # upload the latest run and update walkthroughs.json
node tools/setup-videos/local.mjs check                # tool tests, every offline scenario (16:9, plus 9:16 where the scenario defines a vertical cut), FV-01 parity
node tools/setup-videos/local.mjs secrets              # store the FV-01 and Blob credentials in the keychain
```

- **Record.** The container copies the tracked files of the checkout, installs Linux dependencies, builds the app and runs `record`, `edit` (16:9) and `verify` for each scenario. Each run gets a folder under `.video-runs/` (ignored by Git) with `<id>/walkthrough` (video, captions, poster, `walkthrough.json`) and `<id>/review` (embed stills). The first run builds the image, which takes a few minutes. FV-01 also needs the recorder credentials.
- **Review.** Watch each video and look at the embed stills before publishing.
- **Publish.** `publish` runs on the host. It uploads each walkthrough to the `tenuvault-docs-videos` Vercel Blob store under a hash-versioned path, checks every public URL and updates `docs-site/src/data/walkthroughs.json`. Commit that file in a normal pull request. Its CI starts like any other pull request's.
- **Check.** Run `check` after changing installer, setup or video tooling files. It replaces the setup video job that used to run in CI.
- **Credentials.** The macOS keychain holds them under the service `tenuvault-setup-videos`: `BLOB_READ_WRITE_TOKEN` for publishing, and the four `AZURE_RECORDER_*` values for FV-01. An environment variable with the same name takes precedence. They reach the container as environment variables, never as command arguments.

## Live desktop scenarios

`node tools/setup-videos/local.mjs record FV-06` records a live desktop scenario: the built app, signed in to the lab tenant, with real Graph writes on disposable objects that the scenario creates and deletes. See the `setup-videos` skill for the lab account, license and keychain items. Long operations (backups, restores, applies) run between steps, so the editor never exports the wait.

## Regenerate the v2 publication edit

From the repository root, run the offline edit with Node.js, FFmpeg with `drawtext` and `libx264`, ffprobe, and DejaVu Sans available through Fontconfig (`fc-match`). No Azure session is needed.

```bash
node tools/setup-videos/edit-azure-storage-setup-v2.mjs \
  ~/tenuvault-videos/azure-storage-setup-v1.mp4
```

The script checks the approved recording's SHA-256 before applying its source-specific cuts and masks. It writes the v2 MP4, WebVTT and SRT captions, transcript, chapter list, and poster beside the input. It also regenerates the three PNGs in `tools/setup-videos/screenshots/` from the finished MP4. The v1 MP4 and original stills are separate inputs and review material.

Review the v2 video, caption and chapter timing, and all three PNGs before sharing. After any cut or mask change, inspect the adjacent frames at full size for flashes of the original content. The desktop scene uses a scripted access result. Published walkthroughs carry no demo badge or disclosure.
