---
name: setup-videos
description: Record, check or publish TenuVault setup and docs walkthrough videos (FV-xx scenarios) with the local video engine in tools/setup-videos. Use when asked to make, re-record, update or publish videos, or to run the setup video checks after installer or setup changes.
---

# Setup and docs videos

Videos are made **only on request, on the local machine**. Never record or publish them in GitHub Actions, and never add a workflow for it.

## Where it runs

- The engine needs **Linux** (Xvfb, x11grab, Landlock, the pinned FFmpeg). On the Mac it runs in a container under **OrbStack** (`brew install --cask orbstack`, then `orb start`). `local.mjs` finds Docker on `PATH` or at `/Applications/OrbStack.app/Contents/MacOS/xbin/docker`.
- The container matches the host architecture: **native arm64** on Apple silicon. Don't force `linux/amd64`. Rosetta has no Landlock syscalls, so the offline Electron app fails with "requires Landlock ABI 4". The pinned FFmpeg is x64 only and runs through Rosetta inside the arm64 image, using the amd64 libc and XCB libraries the Dockerfile installs.
- `tools/setup-videos/docker/Dockerfile` builds the image and `docker/run.sh` runs inside it. The repository is mounted read-only and copied into the container, so the host's macOS `node_modules` are never touched.

## Commands (from the repository root)

```bash
node tools/setup-videos/local.mjs record FV-04 FV-05   # record, edit (16:9), verify into .video-runs/<run>/
node tools/setup-videos/local.mjs publish [run dir]    # upload to Vercel Blob, update docs-site/src/data/walkthroughs.json
node tools/setup-videos/local.mjs check                # tool tests, all offline scenarios (16:9, plus 9:16 where defined), FV-01 parity
node tools/setup-videos/local.mjs secrets              # store credentials in the macOS keychain
```

Run long recordings in the background. The first run builds the image, which takes several minutes.

## Workflow

1. **Record** the scenarios that were asked for. A run with a failed scenario has no `walkthrough` folder for it.
2. **Review** before publishing. Look at `<id>/review/*.png` and frames of the MP4. Check that no tenant, domain, email or GUID is visible and that no on-screen text says "demo" or "simulated".
3. **Publish** with `publish`, then commit `walkthroughs.json` in a normal pull request. Published Blob paths are hash-versioned and never overwritten.
4. **Placement** comes from the scenario's `docsSurface` in `scenarios/registry.mjs`. A plain page puts the video under the page title. `page.md#heading-id` puts it under that section heading. A page holds one video under its title and one per section, and the docs build fails if a section's heading is renamed or removed.
5. Run **check** after changes to installer, setup or video tooling files. It replaces the old CI video job.

## FV-01 (live Azure Portal)

- It records in the lab tenant **Ugur Koc Lab** with the "TenuVault Video Recorder" service principal. Use the Lokka-Microsoft MCP for Graph work in that tenant.
- Credentials are in the keychain service `tenuvault-setup-videos`, one item per name: `AZURE_RECORDER_CLIENT_ID`, `AZURE_RECORDER_CLIENT_SECRET`, `AZURE_RECORDER_TENANT_ID`, `AZURE_RECORDER_SUBSCRIPTION_ID`. `BLOB_READ_WRITE_TOKEN` is for publishing. An environment variable with the same name wins.
- `run.sh` deletes leftover `tenuvault-recording-run` resource groups and `tv-video-user-*` users after the run. Confirm the tenant is clean afterwards.

## Live desktop scenarios (lab tenant)

Scenarios with `liveAdapter: "tenuvault-lab"` (FV-02, FV-06, FV-07, FV-17, FV-19, FV-39) record the built app against the lab tenant **Ugur Koc Lab** (`lib/live-electron-host.mjs`, `lib/live-lab.mjs`).

- The app signs in as the lab user `tv-video-admin` (password only, lab MFA exception). Microsoft sign-in and consent pages are completed in a separate headless browser and are never recorded.
- Pro scenarios sign in through the lab app registration that the organization license is shared through (`TV_VIDEO_CLIENT_ID`) and reuse one installation ID (`TV_VIDEO_INSTALL_ID`), because a tenant allows five active installations. The build must trust the production license key (`TV_VIDEO_LICENSE_PUBLIC_KEY`, public, read from any installer).
- Each scenario creates its own disposable lab objects in `setup`, changes them only through the app, reads the outcome back with Graph, and deletes them by exact name in `cleanup`, also after a failure.
- The overlay swaps the tenant name, domains, people and every GUID for Contoso values. Review the frames anyway.
- Keychain items, besides the recorder ones: `TV_VIDEO_ADMIN_UPN`, `TV_VIDEO_ADMIN_PASSWORD`, `TV_VIDEO_CLIENT_ID`, `TV_VIDEO_INSTALL_ID`, `TV_VIDEO_LICENSE_PUBLIC_KEY`.
- `check` runs only fixture scenarios; live scenarios are recorded on request.

## Secrets

Never print a credential. Pass them through the environment, never as arguments. Write keychain items with `security -i` on stdin, not `-w <value>` on the command line.

See `tools/setup-videos/README.md` ("Record and publish locally") and `docs/feature-videos/PLAN.md` §8 for details.
