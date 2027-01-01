# Documentation screenshots

The guides use lossless WebP captures from the running Electron app. The 0.7.0 refresh used `f781f167` and the Services and permissions update used `e6033889`. Five older PNGs remain. The PNGs show two historical 0.2.0 update examples and three examples of delivered Teams and email notifications.

## Capture sources

- Use Windows for every `shared-*.webp` figure. The disposable runner simulates the service for Contoso in both modes. It imports the protocol, schema versions and role permissions from the app. The screenshots show a sample 0.7.1 nightly. Both access modes are available starting in 0.7.0. The runner never installs a service or signs in.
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

For a layout preview only on macOS, use `DOCS_WINDOWS_PREVIEW=1 DOCS_SHOTS=1 DOCS_SHOTS_ONLY=windows node scripts/marketing-shots.mjs out/docs-windows`. This exposes the Windows controls in the Mac renderer. Replace preview images with Windows captures before publishing.

On macOS, run the setup and Azure settings sync sequences. The latter uses a fictional Contoso storage account, local IPC responses and a disposable profile with network access blocked by a loopback proxy.

```sh
node scripts/mac-setup-shots.mjs out/docs-mac
DOCS_SHOTS=1 DOCS_SHOTS_ONLY=azure-sync MARKETING_SCALE=2 node scripts/marketing-shots.mjs out/docs-azure-sync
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


## Capture shared administration on a Windows runner

For a temporary job under `jobs` in the CI workflow, use the same revision as the guide. The runner captures the light interface at twice the display density. The crops follow the controls. The publisher requires every shared image referenced by the guides. Include the measured control rectangles with the final WebPs. The capture records the left, top, right and bottom edges in image pixels. Publishing adds a margin and updates each shared figure’s `data-focus`. Use `data-control` for a second target on the same image, as in Settings.

```yaml
  shared-screenshots:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce
        with:
          node-version: 26
      - name: Capture shared administration
        shell: pwsh
        env:
          DOCS_SHOTS: '1'
          DOCS_SHOTS_ONLY: windows
        run: |
          $PSNativeCommandUseErrorActionPreference = $true
          npm ci
          node scripts/install-electron.mjs
          npm run build
          npm --prefix docs-site ci
          node scripts/marketing-shots.mjs out/docs-windows
          node scripts/docs-shots-publish.mjs --shared
          npx vitest run test/docs-screenshots.test.ts
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: shared-windows
          path: |
            docs-site/public/images/screenshots/shared-*.webp
            docs-site/shared-controls.json
          if-no-files-found: error
```

With the docs dependencies installed, set `RUN_ID` to the numeric run ID shown in the run URL. From the repository root, install the images and refresh every reference, including the join screen used on both pages.

```sh
shots=$(mktemp -d) &&
gh run download "$RUN_ID" -n shared-windows -D "$shots" &&
cp "$shots"/public/images/screenshots/shared-*.webp docs-site/public/images/screenshots/ &&
cp "$shots"/shared-controls.json docs-site/ &&
node scripts/docs-shots-publish.mjs --sync-shared &&
npx vitest run test/docs-screenshots.test.ts &&
npm --prefix docs-site run build
```

Check the focus boxes again at desktop and phone widths. Verify that **Last successful backup** and **Run while users are signed out** fit. In Backup Details, keep **Hidden · Not compared** visible. The native tooltip on the disabled restore button sits outside the captured page. The runner checks its text against the caption.
