# OpenIntuneBaseline hub overhaul

Turns the OpenIntuneBaseline (OIB) section (`/portal/oib`) from one landing page with a card grid
into a hub: an Overview page and a drop-down of Deploy, Manage, Validate and Customise screens,
with conflict flagging and friendly setting names. Existing workflow components are reused, not
rewritten.

This file is the working plan. Update the status lines as phases land so work can be picked up
from here.

## Status

| Phase | Scope | Status |
| --- | --- | --- |
| 1 | OIB icon, sub-menu, routes and redirects, page split | Done (screenshot refresh deferred) |
| 2 | `conflicts` in PolicyManifest.json and conflict flagging | Done |
| 3 | Overview page with cached status and stats | Done |
| 4 | Friendly setting names from an offline catalog | Done in code; needs the owner to add the workflow secrets and run it once (see Phase 4) |
| 5 | Explicit tenant-setting conflict scans on Overview | Done in code; live-tenant acceptance pending |
| Follow-up | Customise names a baseline before creating it; delete undeployed and archive deployed baselines | Done |

## Decisions

### Icon

- A monochrome glyph drawn in `currentColor`, taken from the glyph path of
  <https://openintunebaseline.com/logo.svg> without the blue disc, so it follows the TenuVault
  theme in light and dark.
- Used in the sidebar and on the docs site.

### Navigation

- Sidebar OIB entry becomes a parent row that opens **Overview** (`/portal/oib`) with a drop-down
  of **Deploy**, **Manage**, **Validate** and **Customise**. The parent row is the Overview link, so
  there is no separate Overview child.
- Pattern: link row plus chevron plus `Fold`, as in `FrameworkNavigation`.
- **Manage** is one page with two route-driven tabs: Existing deployment and Assignments.
- **Customise** is a launcher that links to the existing `/portal/baselines` page. It keeps the
  custom baselines plan badge.
- The version picker moves to Overview and stays changeable in each workflow's first step.
- Spelling: the nav label is "Customise" (as specified); existing UI text and the button say
  "Customize". The user confirmed the nav should remain "Customise".
- Sidebar width: 16.75rem (content column at 17.5rem, `RunOverlay` at `left-70`). Measured in
  Electron at the default 1440x920 window, where the expanded OIB list makes the nav scroll: the
  old 15.25rem clipped "OpenIntuneBaseline" (and "Copy to Tenants"/"CIS Benchmarks" beside a Pro
  badge) once the 15px scrollbar showed. 16.75rem fits the label with its folded open-page dot
  and leaves about 5px for font differences.

### Routes

| Route | Page |
| --- | --- |
| `/portal/oib` | Overview |
| `/portal/oib/deploy` | New deployment |
| `/portal/oib/manage/existing` | Existing deployment |
| `/portal/oib/manage/assignments` | Assignments |
| `/portal/oib/validate` | Policy validation |
| `/portal/oib/customise` | Customise launcher |

Legacy routes redirect: `oib/new` to `oib/deploy`, `oib/existing` and `oib/manage` to
`oib/manage/existing`, `oib/assign` to `oib/manage/assignments`. Tabs are path segments, not query
parameters, because `JobIndicator` compares the pathname with `jobRoute(job)` exactly.

The internal job flow ids (`new`, `existing`, `validate`, `assign`) are unchanged; only
`jobRoute` maps them to the new routes.

### Conflicts

- New optional `conflicts` property on each PolicyManifest.json entry: an array of OIBIDs
  (GUIDs), one-directional. Each side lists the other.
- A pair is flagged when **either** policy's manifest lists the other.
- A lint helper and test report pairs that are not reciprocal.
- Never blocks deployment.
- Flagged in: New Deployment, Existing deployment (Manage), Assignments, Policy Validation and
  Overview.
- Assignment warning only when both policies are assigned to overlapping targets: the same group,
  both All users, or both All devices. Exclusions are not counted as overlap.
- Conflict warnings never block deployment. Comparison records save the resolved conflict pairs and
  whether both policies were present; encrypted local storage keeps the latest comparison per tenant
  and platform for the Overview card.
- The public manifests do not carry `conflicts` yet; build against a fixture.

### Tenant-setting conflicts (confirmed scope)

- Keep manifest-declared OIB-to-OIB conflicts separate. Add an explicit **Scan tenant** /
  **Rescan tenant** in Overview, comparing actual deployed stock-OIB settings with non-OIB
  policies. Changing the selected upstream release does not change this scan.
- Different values are **potential conflicts**, identical values are **duplicates**. Neither
  blocks deployment, proves device impact, or authorises deleting a policy.
- Categories: both assigned with a shared include target; both assigned with overlap
  unconfirmed; one or neither assigned; assignment status unknown. Show include/exclude target
  IDs, filters and policy-set inheritance. Do not resolve memberships or claim effective
  overlap from assignments alone.
- Match only native setting identities in compatible formats. Cross-format mappings are
  intentionally not guessed. Coverage must disclose unreadable data and unsupported shapes/types.
- Identify stock OIB by an OIBID or saved stock comparison/deployment identity. A verified custom
  baseline write overrides an older stock identity or retained OIBID. A later stock deployment
  can supersede it; a later comparison cannot. Proposals without verified writes do not count.
  Expose this evidence and the inability to distinguish external copies that retain OIBIDs.
- Keep the latest completed result per tenant in encrypted local storage. Loading Overview
  and Refresh read only that cache; only Scan/Rescan obtains a token and reads Graph.
- Summary counts open a searchable, paginated detail view with both policies, setting names,
  values and assignment evidence. Counts describe setting/policy pairs, not affected devices.

### Overview

Stats, all read from cached results with a Refresh button (no live Graph read on load):

- deployment status per platform
- assigned versus unassigned
- last validation and drift
- newer release available
- conflicts
- recent runs
- custom baseline status, with rebase available

Assignments are not persisted today. Manage writes a small per-tenant assignment snapshot when it
loads assignments; Overview shows "not yet read" with a Refresh until then.

### Friendly setting names

- The raw setting definition ID (for example
  `device_vendor_msft_policy_config_webthreatdefense_notifymalicious`) was shown in the
  version editor, compare/rebase and the deploy change-set review. With the catalog it reads
  **Notify Malicious**, category "Smart Screen › Enhanced Phishing Protection", options
  Disabled/Enabled.
- Source: the **Settings Catalog names** workflow (`.github/workflows/settings-catalog.yml`,
  Mondays 05:17 UTC and on dispatch) runs `.github/scripts/settings-catalog.mjs`, which reads Graph
  beta `deviceManagement/configurationSettings` and `configurationCategories` and writes a slim
  catalog. It publishes it as a single force-pushed commit to the orphan `settings-catalog` branch,
  only when the sha256 changed. Not a copy of third-party catalogs.
- Format v1, keyed by format and locale: `v1/en-US/meta.json`
  (`{ format, locale, generatedAt, file, sha256, size, settings, categories }`) and
  `v1/en-US/catalog.json.gz`
  (`{ format, locale, categories: { id: { n, p? } }, settings: { id: { n?, d?, c?, o?: { itemId: label } } } }`).
  Options keep Graph's order. Setting names, descriptions and option labels are kept; a category
  is kept only when a setting uses it.
- Spike (full export from a lab tenant): Graph download 54.3 MB; 18,664 settings (18,546 named,
  13,067 with a description), 32,831 option labels, 1,035 categories. The full catalog is 14.4 MB of
  JSON, about 2.0 MB gzipped; without descriptions it would be 0.67 MB gzipped, and names and
  options only 0.57 MB. Descriptions were kept.
- Delivery (`src/main/settings-catalog/catalog.ts`): downloaded from
  `raw.githubusercontent.com/ugurkocde/TenuVault/settings-catalog/` on first use. Size and sha256
  are verified before gunzip (16 MB compressed and 128 MB JSON caps). It is cached in
  `<userData>/settings-catalog`, and the meta is checked at most every 24 hours (1 hour after a
  failure) in the background while the cached copy answers. The first use waits at most 10
  seconds for a download.
- Lookup order (`src/main/settings-catalog/names.ts`, `resolveSettingNames`): catalog, then Graph
  `readSettingNamesReport` only for IDs the catalog lacks (the token is requested only then), then
  the derived name. Catalog names never enter Graph's verified-definition cache.
- Where each surface gets names:
  - OIB **Show settings** and **Show what changes**: catalog, then Graph.
  - Policy Validation (`validatePolicy` labeler): catalog, then derived (it never used Graph).
  - Custom baselines `get` (editor, deployment change sets, comparisons, rebases): catalog only,
    so stored records stay readable without a token.
- `SettingNames` (`src/shared/intune/drift.ts`) gains optional `descriptions`, `categories`
  (path joined with " › ") and `choices` (option IDs in Intune's order).
- UI:
  - OIB settings lists show the category caption and a clamped description. **Filter settings**
    also matches description and category.
  - The custom baseline editor has **Search settings** (every word must match, across name, ID,
    description, category and value), category and description captions, option labels for
    read-only values, and choice dropdowns.
  - The dropdowns only offer catalog options that the editor can store: the option ID is
    prefixed with the setting ID and the suffix matches `^[A-Za-z0-9_.{}~-]+$`. 84 catalog
    options fail that pattern and 55 lack the prefix. The current value is always kept.
    Catalog options take precedence over the legacy boolean guess for IDs ending in `_0` or
    `_1`: Cloud Block Level still offers all four named options. Saves use the same catalog
    options and recheck the current version after the lookup so concurrent saves cannot overwrite
    one another.
  - Compare, rebase and change-set review show the name above the mono ID.
- English only (`en-US`). TenuVault has no UI localisation and the OS locale is only used for
  date and number formatting. Whether Graph localises names through Accept-Language is not
  verified.
- Development: an unpackaged build reads `TENUVAULT_SETTINGS_CATALOG_URL` (an https branch root or
  a local folder with the same `v1/en-US/` layout) instead of the published URL. Packaged builds
  ignore it.

## Phases

### Phase 1: icon, sub-menu, routes

- [x] `OibMark` icon component (glyph only, `currentColor`): `src/renderer/components/oib/OibMark.tsx`
- [x] Sidebar drop-down: `src/renderer/components/OibNavigation.tsx`. The parent row is the
      Overview link, so there is no separate Overview child. Children are Deploy, Manage, Validate
      and Customise.
- [x] Baselines group stays highlighted on OIB sub-routes (`holdsActive`)
- [x] Routes, legacy redirects and `jobRoute` mapping: `src/renderer/components/oib/routes.ts`
- [x] `OibPage` split: shell with tenant and versions, Overview (current landing content), flow
      pages, Manage tabs, Customise launcher (`CustomizeCard` stays exported from `OibPage.tsx`)
- [x] Update `scripts/smoke.mjs` and `scripts/marketing-shots.mjs`. The feedback page labels match
      on the `/portal/oib` prefix and need no change.
- [x] Update `test/renderer-hooks/nav-plan-badges.test.ts` and add route tests
- [x] Update docs-site OIB pages and use the icon there (`docs-site/src/assets/oib-mark.svg`,
      rendered by `PageTitle.astro` on `baselines/quick-start` only)
- [ ] Regenerate the `oib-home-*` screenshots in `docs-site` with `scripts/marketing-shots.mjs`.
      Deferred by the user; another contributor may handle this. They still show the old card grid.

### Phase 2: conflicts

- [x] `conflicts: string[]` on `ManifestEntry` in `src/shared/oib/manifest.ts`, resolved to
      `{ oibId, name }` on `OibPolicy`, in the same way as `supersededBy`
- [x] `src/shared/oib/conflicts.ts`: pair detection (either side lists the other),
      `nonReciprocalConflicts()` lint helper and tests
- [x] Flags in New Deployment (both ticked, or one ticked and the other in the tenant), Existing
      deployment (both in the tenant), Validation and Overview
- [x] Assignment overlap warning in Assignments, limited to matching group, All users and
      All devices targets
- [x] Persist found conflicts and deployment status on each comparison record for Overview

### Phase 3: Overview

- [x] Overview data from saved comparisons, validations, cached versions, saved runs, the custom
      baseline list and persisted conflicts. Status is per platform and names the exact saved
      comparison version; changed published versions are linked back to Manage.
- [x] Manage reads and stores the assigned, unassigned and unreadable counts per platform in the
      encrypted app store. The snapshot is timestamped and remains explicitly stale until Manage
      reads assignments again; the Overview itself does not read Graph.
- [x] Refresh reloads saved local data and asks for current OIB release metadata; comparison,
      validation and assignment timestamps use relative ages with the exact time on hover.
- [x] Version picker, Earlier comparisons and Deployment history remain on Overview; recent runs,
      full validations, deployed conflicts and custom-baseline rebase availability are surfaced
      there too. A rebase link opens the baseline's OIB updates section.

### Phase 4: friendly names

- [x] Size spike on a full Graph export (numbers under Decisions)
- [x] Build script with tests (`.github/scripts/settings-catalog.mjs`, run in CI) and the
      **Settings Catalog names** workflow that publishes to the `settings-catalog` branch
- [x] `settings-catalog` loader: download, verify, disk cache, daily meta check, locale key
      (`src/main/settings-catalog/catalog.ts`), and the catalog-then-Graph resolver (`names.ts`)
- [x] Apply to the custom baseline editor, compare/rebase and deploy review
- [x] Apply to the OIB flows (Show settings, Show what changes, Policy Validation) and search by
      friendly name, description and category
- [x] Renderer integration tests (`test/renderer-hooks/settings-catalog-ui.test.ts`) exercise
      category/description/name/ID/value search, named choices and the raw saved option,
      read-only values, compare/rebase/deploy names through `BaselineDetail`, and no-catalog
      fallbacks. OIB tests cover both setting lists and the changed-settings table.
- [x] Regression tests cover multi-option numeric choices, saving and reloading them, invalid
      option rejection, immutable earlier versions and concurrent save protection.
- [x] Update the `settingLabel` comment in `src/main/features/custom-baselines/model.ts`
- [x] Docs: data flows (new download), requirements, OIB quick start, My baselines, Settings
      network summary
- [ ] **Owner action:** create the app registration and secrets, then run the workflow once (see
      below). Until the branch exists, OIB names come from Graph and custom baselines and
      validation show derived names, as before.

Publishing the catalog (repository owner):

1. In a tenant you control, register an app with the **application** permission
   `DeviceManagementConfiguration.Read.All` (Microsoft Graph) and grant admin consent. Nothing
   else is needed.
2. Add repository secrets `SETTINGS_CATALOG_TENANT_ID` and `SETTINGS_CATALOG_CLIENT_ID`. Then
   either add `SETTINGS_CATALOG_CLIENT_SECRET`, or (preferred, no secret) add a federated
   credential on the app registration for this repository's `main` branch (issuer
   `https://token.actions.githubusercontent.com`, subject `repo:ugurkocde/TenuVault:ref:refs/heads/main`,
   audience `api://AzureADTokenExchange`).
3. Run **Actions** > **Settings Catalog names** > **Run workflow** on `main`. It creates the
   `settings-catalog` branch; later weekly runs push only when the catalog changed.
4. Check `https://raw.githubusercontent.com/ugurkocde/TenuVault/settings-catalog/v1/en-US/meta.json`.

Local testing without the branch: build a catalog with
`node --env-file=.env.settings-catalog .github/scripts/settings-catalog.mjs <folder> --stats`
(`.env.settings-catalog` is gitignored and holds the three `SETTINGS_CATALOG_*` values), then
start the dev app with `TENUVAULT_SETTINGS_CATALOG_URL=<folder>`.

Verification: the existing local seed passed the loader's size/hash checks (18,664 settings,
2,069,998 compressed bytes). Its Notify Malicious name, description and category matched the
editor output. Cloud Block Level offered Default State, High, High Plus and Zero Tolerance;
editing it to High Plus kept the original policy unchanged. The temporary seed check was removed
after the run; the equivalent small-fixture regressions remain in the test suite.

Final Phase 4 validation: 143 focused backend/renderer tests and all 8 catalog-builder tests
passed, as did type-check, build and lint (4 existing warnings outside these changes). Electron
smoke passed its OIB checks; the only failure remained the welcome-screen scroll assertion
(`height:857, content:924, scroll:924`). No live-tenant deployment was performed.

Follow-ups (not in Phase 4):

- Drift detection, CIS and framework findings still use Graph names; they could read the catalog
  first in the same way.
- The deprecated-settings check (`/api/settings-catalog-check`) still reads the full catalog from
  Graph during a scan.
- Changing a choice in the custom baseline editor does not add or remove the option's child
  settings (unchanged limitation).
- Screenshots that show setting lists (`oib-new-select`, custom baseline editor) predate the
  names.

### Phase 5: tenant-setting conflict review

- [x] Shared native-setting and assignment comparison model:
      `src/shared/oib/tenant-conflicts.ts`.
- [x] Read-only scanner: `src/main/oib/tenant-conflicts.ts`. Reuse registry readers with
      secret decryption disabled; read assignments separately so failure marks them unknown.
      Four concurrent policy reads per type; reject incomplete/malformed/repeated paging.
- [x] Compare Settings Catalog scalar/choice settings and uniquely keyed children; administrative
      template enabled states and scalar presentations; legacy intent scalar definitions;
      OMA-URI scalars; scalar legacy device/update/app-protection properties. Settings Catalog
      requires the same platform set, and legacy device profiles the same subtype.
- [x] Omit repeated definitions, grouped/collection rules, encrypted/secret/reference values,
      opaque payloads and missing identities. Explicitly list unsupported policy types, including
      app configuration, compliance and scripts. No plaintext secret retrieval or raw snapshot
      persistence. Graph-returned flat defaults remain a disclosed limitation.
      Explicit Not configured options are omitted when identifiable from their native value or
      catalog label; numeric option suffixes are never guessed to mean Not configured.
- [x] Inject workspace `TenantRecords` for custom-baseline provenance. Cache uses
      `oib:tenant-conflicts:<tenant>` in the app store. Reject simultaneous same-tenant scans;
      retain the previous cache on fatal failure. Partial results show coverage warnings.
- [x] Bounded results: 5,000 policies per type, 1,000 list pages, 10,000 retained setting/policy
      pairs, 500-character displayed values. Omitted pairs and incomplete coverage are explicit.
- [x] Overview summary/detail UI with assignment categories, conflict/duplicate filters, search,
      50 pairs per review page, saved scan time, and tenant-switch isolation.
- [x] Focused model/service and renderer tests for live values, identity precedence, supported
      shapes, assignment uncertainty, pagination failures, secrets, caching and UI behavior.
- [x] Related regression checks, type-check, lint and build. Lint retains four existing warnings
      outside this change. Documentation covers scan behavior and incomplete coverage.
- [ ] Live-tenant acceptance: verify Graph coverage and assignment evidence with real policies.
      Automated verification uses Graph fixtures; no live tenant scan has been performed.

### Follow-up: custom baseline lifecycle

Previously **Customize** created a baseline on click, so an abandoned start left an entry in My
baselines that could not be removed.

- [x] Customize opens a name dialog (suggested `My OpenIntuneBaseline <platform> <version>`);
      nothing is stored until **Create baseline**.
- [x] `delete` removes a never-deployed baseline with its versions, rebases and comparisons in one
      records batch; shared source records stay. Any planned deployment, whatever its outcome,
      makes it 409 so deployment history keeps its baseline.
- [x] `archive` (`archived: true | false`) archives or restores. Archived baselines refuse edit,
      deploy and rebase (409) but keep change-set review, apply and rollback, comparisons and
      reads. The UI lists them under **Archived** and Overview leaves them out.
- [x] Both actions keep the route's `customBaselines` plan gate, like `rebase-discard`.
- [x] Service/route tests and a renderer test for the name dialog; docs updated
      (`custom-baselines.md`, `quick-start.md`, `docs/roadmap/custom-baselines.md`).

## Limits

- No change to how deployments are planned, applied or rolled back.
- Customise stays tenant-scoped and plan-gated; only the entry point moves.
- Overview never reads the tenant on load; it shows what was last saved.

## Manual verification

Phase 1:

1. Open the sidebar. OpenIntuneBaseline shows the new icon and expands to Deploy, Manage, Validate
   and Customise; the row itself opens Overview.
2. Visit `#/portal/oib/new`, `#/portal/oib/existing` and `#/portal/oib/assign`. Each redirects to
   its new route.
3. Start a deployment, leave the page and return through the job indicator. It opens the Deploy
   page.
4. On Manage, switch between Existing deployment and Assignments. The URL changes and the browser
   back button returns to the previous tab.
5. Customise shows the Customize OIB card and links to `/portal/baselines`.

Phase 3:

1. Open Overview and confirm its comparison, assignment, validation, conflict, custom-baseline and
   recent-run sections show saved data or a clear not-yet-read state.
2. Use Refresh. Local results reload; only OIB release metadata is refreshed remotely, with no
   tenant Graph read from Overview.
3. Open Manage → Assignments and find deployed policies. The Overview's assignment counts update
   with the time and OIB reference of that read; unreadable policies remain reported separately.
4. Open a custom baseline marked with a newer OIB release. Its OIB updates section opens directly.

Phase 4 (with the branch published, or `TENUVAULT_SETTINGS_CATALOG_URL` pointing to a local
catalog):

1. Deploy → **Show settings** on a Settings Catalog policy. Settings show Intune names, a category
   caption and a description; **Filter settings** finds a setting by a word of its description
   or category. Manage → **Show what changes** has the same filter for long changed-setting lists.
2. Open a custom baseline. Settings show Intune names above their IDs, **Search settings** narrows
   the list, and a multi-option choice offers a dropdown of named options with the current value
   selected. For Cloud Block Level initially set to Default State, choose High Plus, save a new
   version and reopen it: High Plus remains selected, and the earlier version stays unchanged.
3. Deploy the baseline and open the change set: the review shows readable names and values. Compare
   with the tenant: differences show names above the IDs.
4. Run Policy Validation on a drifted policy: mismatches use Intune names.
5. Block `raw.githubusercontent.com` (or point the override to an empty folder) and delete
   `<userData>/settings-catalog`. Show settings falls back to Graph names; the baseline editor says
   the names could not be loaded and shows derived names.

Phase 5:

1. Open Overview without scanning: only the saved result loads. Scan explicitly, then check a
   known pair with a different value and a pair with the same value. Review both policies and
   assignment evidence; no tenant writes should occur.
2. Rescan with assigned, unassigned and overlapping-group examples, including filters and
   exclusions. Unknown assignment reads must not count as unassigned.
3. Confirm a verified custom-baseline deployment retaining OIBID is non-OIB; confirm matching
   native settings from incompatible formats do not produce guessed conflicts.
4. Review coverage for unsupported types, grouped settings and denied reads. Leave and reopen
   Overview to confirm the scan time and results persist without another Graph scan.
5. Start a scan, switch tenant, and confirm no late result appears under the new tenant.
