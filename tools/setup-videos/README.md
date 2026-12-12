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

## Publish to the docs CDN

The project owner connects a public Vercel Blob store to the `tenuvault-docs` project.
Load `BLOB_READ_WRITE_TOKEN` into your shell from a secret manager for publishing and
keep the token and exported media out of Git. The dry run works without credentials.

From the repository root, after reviewing and verifying your export:

```bash
node tools/setup-videos/cli.mjs publish FV-04 --dir ~/tenuvault-videos/fv-04 --dry-run
node tools/setup-videos/cli.mjs publish FV-04 --dir ~/tenuvault-videos/fv-04
node tools/setup-videos/cli.mjs publish FV-04 --dir ~/tenuvault-videos/fv-04 --aspect 9:16
```

The publisher uploads the exported assets under immutable paths and checks every
public asset's SHA-256 before updating `docs-site/src/data/feature-videos.json`.
Commit the manifest change. Merging it switches the docs to the verified bundle
on the next build. Each page can embed one 16:9 video. Its directive renders
nothing until the video is published. Only public flagship vertical cuts can be
published. The publisher refuses internal-only cuts.
