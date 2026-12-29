# Documentation screenshots

The TenuVault 0.7.0 refresh covers 60 guides with 113 figures. It uses 99 lossless WebP captures from the running Electron app and five existing PNGs. The 14 Services and permissions captures use the updated interface at `e6033889`. The remaining 85 WebPs use `f781f167`. The PNGs show two historical 0.2.0 update examples and three examples of delivered Teams and email notifications.

## Capture sources

- The Windows Mini PC supplied the Shared administration connection, schedule, status and join screens. The service responses are simulated. No service was installed.
- The Mac mini supplied the welcome and licence key screens, connection methods, sign-in, storage choices and macOS updates.
- The other captures use the same release renderer on Linux. Disposable profiles and fixture responses supply fictional tenants, identities, policies, Windows Backup Reader capabilities, histories, approvals, errors and results.
- OpenIntuneBaseline uses the public GitHub catalog. Settings Explorer uses bundled data. No Microsoft sign-in, tenant change, backup, restore, deployment or notification delivery was needed for these captures. An example result or an empty assessment screen provides no evidence of a live operation.

## Add or update a figure

Place the screenshot beside the step it illustrates. Use a short description of the visible screen for the alt text. In the caption, tell the reader what to select or check. Identify examples when the data could be mistaken for a real result.

```html
<figure class="docs-screenshot" data-focus="3.7 53.9 22.1 4.5">
  <a href="/images/screenshots/shared-schedule.webp" aria-label="Open full-size screenshot of the shared Windows schedule">
    <img src="/images/screenshots/shared-schedule.webp" alt="The shared Windows schedule with Run while users are signed out selected" width="2048" height="1334" loading="lazy" decoding="async" />
  </a>
  <figcaption>After you verify the service identity and pause personal schedules, select Run while users are signed out.</figcaption>
</figure>
```

Set `data-focus` to the left edge, top edge, width and height of a rectangle, all in percentages of the final image. Include a little space around the control. Use a separate focus rectangle on each page when different steps share one image.

[The viewer](src/components/ScreenshotViewer.astro) outlines the rectangle and magnifies those pixels above or below it. Select the image or **Enlarge** to see the unobstructed capture. **Actual size** centers the highlighted area. Selecting a point in the image zooms there instead. **Escape** closes the viewer. With JavaScript disabled, the link opens the original image directly.

## Regenerate the captures

Run commands from the repository root with Node.js 26. Build the desktop app on each capture machine, using the same revision.

```sh
npm ci
node scripts/install-electron.mjs
npm run build
```

On Windows, run in PowerShell.

```powershell
$env:DOCS_SHOTS = '1'
$env:DOCS_SHOTS_ONLY = 'windows'
node scripts/marketing-shots.mjs out/docs-windows
```

On macOS, run the setup sequence.

```sh
node scripts/mac-setup-shots.mjs out/docs-mac
```

On Linux, use the following commands with Xvfb. The window sizes and scale factors match the crops in [the publishing script](../scripts/docs-shots-publish.mjs). The OIB sequence requires access to the public catalog.

```sh
for group in setup backups restore drill oib workflows; do
  DOCS_SHOTS=1 DOCS_SHOTS_ONLY="$group" MARKETING_SCALE=2 \
    xvfb-run -a node scripts/marketing-shots.mjs "out/docs-$group"
done
SHOT_SCALE=2 xvfb-run -a node scripts/mcp-shots.mjs out/docs-mcp
SHOT_STATES=18-backup-complete SHOT_SCALE=2 \
  xvfb-run -a node scripts/onboarding-shots.mjs out/docs-onboarding
SHOT_WIDTH=1440 SHOT_SCHEME=light \
  xvfb-run -a node scripts/app-sign-in-shots.mjs out/docs-signin sign-in-off,sign-in-administrator
SHOT_NO_DOCS=1 SHOT_SCALE=2 SHOT_STATES=preview,partial-result \
  xvfb-run -a node scripts/add-permissions-shots.mjs out/docs-add
SHOT_WIDTH=1440 SHOT_HEIGHT=1850 SHOT_SCALE=2 SHOT_NO_DOCS=1 \
  SHOT_STATES=missing-permission,restore-only-gap,graph-blockedByConditionalAccess,graph-signInNeeded \
  xvfb-run -a node scripts/services-shots.mjs out/docs-services
SHOT_WIDTH=1400 SHOT_HEIGHT=1450 SHOT_SCALE=2 SHOT_NO_DOCS=1 \
  SHOT_STATES=healthy,dashboard-intune-off,reader-lost-access,storage-consentMissing,backup-incomplete \
  xvfb-run -a node scripts/services-shots.mjs out/docs-workflows/services-2x
```

Collect the required `out/docs-*` directories under the same checkout. Inspect the raw images for personal information, incomplete loading and clipped controls. Install the docs dependencies on the publishing machine. To refresh only selected figures, pass names without extensions, for example `node scripts/docs-shots-publish.mjs shared-connect shared-join`. With no arguments the script converts all referenced WebPs and updates their intrinsic dimensions in Markdown and MDX.

```sh
npm --prefix docs-site ci
node scripts/docs-shots-publish.mjs
npx vitest run test/docs-screenshots.test.ts
npm --prefix docs-site run build
npm --prefix docs-site run preview
```

Check the updated figures on narrow and wide screens in the built site. Check that the label fits inside the close-up, the caption still matches the app and the viewer opens at the intended detail. The [coverage test](../test/docs-screenshots.test.ts) checks each page and its linked images. To list the current figures by page, run `rg -n '<img src="/images/.*" .*loading="lazy"' docs-site/src/content/docs`.
