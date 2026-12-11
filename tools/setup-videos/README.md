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
  --fps 30 --location westeurope --rg tenuvault-demo-rg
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

## Regenerate the v2 publication edit

From the repository root, run the offline edit with Node.js, FFmpeg with `drawtext` and `libx264`, ffprobe, and DejaVu Sans available through Fontconfig (`fc-match`). No Azure session is needed.

```bash
node tools/setup-videos/edit-azure-storage-setup-v2.mjs \
  ~/tenuvault-videos/azure-storage-setup-v1.mp4
```

The script checks the approved recording's SHA-256 before applying its source-specific cuts and masks. It writes the v2 MP4, WebVTT and SRT captions, transcript, chapter list, and poster beside the input. It also regenerates the three PNGs in `tools/setup-videos/screenshots/` from the finished MP4. The v1 MP4 and original stills are separate inputs and review material.

Review the v2 video, caption and chapter timing, and all three PNGs before sharing. After any cut or mask change, inspect the adjacent frames at full size for flashes of the original content. The desktop scene uses a simulated access result and carries that label throughout.

## FV-09 Windows App Backup

FV-09 uses footage captured by an operator on a dedicated, enrolled Windows demo lab VM. Set
`TV_VIDEO_WINDOWS_LAB_HOST` to that VM's Windows hostname and `AZURE_DEV_TENANT_ID` to its
allowed lab tenant ID. Set `AZURE_FORBID_TENANT_ID` if there is a separate tenant to deny.
Use a 1920×1080 desktop region on one display at 100% scaling. Install or provide FFmpeg
with `gdigrab`, `libx264`, and `drawtext`, plus FFprobe. Use `FFMPEG_PATH` and
`FFPROBE_PATH` for executable paths outside PATH.

Run preflight with a draft sidecar containing `capture.region` and one marker with planned
`redactionRegions` per step. The JSON report exits with status 1 when blocked. An MDM URL
is a hint. In App Backup, verify enrollment in the selected lab tenant, the Intune
Management Extension, administrator access, and system-context Win32 app eligibility.
Sign in and complete MFA yourself before recording. Use generic lab data, hide unrelated
windows and notifications, and pause or cut the footage around any prompt that exposes
account or device information. Approve Windows access yourself, then show capture progress
and the verified installer in Backups.

```powershell
node tools/setup-videos/cli.mjs preflight-win --sidecar capture.json
(Get-FileHash -Algorithm SHA256 .\fv-09-raw.mp4).Hash.ToLowerInvariant()
```

Save private raw footage as an MP4 or MKV with one unrotated square-pixel video stream,
1920×1080 at a constant 30 fps. Finish all raw trimming before hashing and setting timecodes.
Keep the raw file and sidecar outside the repository and the export directory. The completed
schema 1 sidecar has this shape. Replace the illustrative hashes with values from the actual
file and captured app build.

```json
{
  "schemaVersion": 1,
  "scenarioId": "FV-09",
  "rawSha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "capture": {
    "platform": "win32",
    "windowsBuild": 26100,
    "region": { "x": 0, "y": 0, "width": 1920, "height": 1080 },
    "capturedAt": "2026-01-01T00:00:00.000Z",
    "labCaptureReviewed": true,
    "appBuild": {
      "packageVersion": "1.0.0",
      "gitCommit": "0000000000000000000000000000000000000000",
      "gitDirty": false,
      "mainEntrySha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "preloadEntrySha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "rendererIndexSha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "rendererAssetsSha256": "0000000000000000000000000000000000000000000000000000000000000000"
    }
  },
  "markers": [
    {
      "stepId": "check-eligibility", "readySeconds": 0, "endSeconds": 49,
      "readyVerified": true, "spinnerCount": 0,
      "redactionRegions": [{ "x": 36, "y": 36, "width": 250, "height": 55 }]
    },
    {
      "stepId": "approve-windows-access", "readySeconds": 49, "endSeconds": 59,
      "readyVerified": true, "spinnerCount": 0,
      "redactionRegions": [{ "x": 36, "y": 36, "width": 250, "height": 55 }],
      "focusRect": { "x": 675, "y": 175, "width": 530, "height": 420 }
    },
    {
      "stepId": "capture-installer", "readySeconds": 59, "endSeconds": 110,
      "readyVerified": true, "spinnerCount": 0,
      "redactionRegions": [{ "x": 36, "y": 36, "width": 250, "height": 55 }]
    },
    {
      "stepId": "verify-retained-installer", "readySeconds": 110, "endSeconds": 120,
      "readyVerified": true, "spinnerCount": 0,
      "redactionRegions": [{ "x": 36, "y": 36, "width": 250, "height": 55 }],
      "focusRect": { "x": 675, "y": 175, "width": 530, "height": 420 }
    }
  ]
}
```

You can obtain `appBuild` from the exact capture checkout and build via the shared helper,
from that repository's root:

```sh
node --input-type=module -e "import { computeAppBuildIdentity } from './tools/setup-videos/lib/toolchain.mjs'; console.log(JSON.stringify(await computeAppBuildIdentity(process.cwd()), null, 2))"
```

Set `readySeconds` at the first usable frame after readiness checks and `endSeconds` at the
exclusive end. Timestamps round to the nearest 30 fps frame and must follow scenario order
without overlap. Masks use integer coordinates relative to the raw frame and cover the
union of sensitive positions throughout each retained clip. Supply a focus rectangle for
the approval and verification steps to frame their controls in portrait. Set
`labCaptureReviewed` only after confirming the footage is from the approved lab and
reviewing all retained clips and their mask coverage.

Ingest from any host with the shared editing dependencies, including DejaVu Sans
(`TV_VIDEO_FONT_REGULAR` and `TV_VIDEO_FONT_BOLD` can name the font files). The master retains
all four steps plus 9 seconds of cards within the 120–180 second target. The optional
20–45 second portrait cut retains approval and verification plus 4 seconds of cards.
Use separate, new or empty output directories for the cuts.

```sh
node tools/setup-videos/cli.mjs ingest FV-09 --raw fv-09-raw.mp4 --sidecar capture.json --out master
node tools/setup-videos/cli.mjs ingest FV-09 --raw fv-09-raw.mp4 --sidecar capture.json --out portrait --aspect 9:16
```

Each command prints the private capture manifest path and the shared media verification
report. The output contains the MP4, captions, transcript, chapters, poster, timeline, and
cut-boundary stills. Before publishing, review the final pictures and run the separate
`verify` command with the reported manifest path to check the docs player at both widths.
