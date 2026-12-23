# TenuVault feature catalog

For the latest stable version, fetch
[features.json](https://aip4uoqwpdmqzreb.public.blob.vercel-storage.com/desktop/latest/features.json).
The [PDF](https://aip4uoqwpdmqzreb.public.blob.vercel-storage.com/desktop/latest/tenuvault-features.pdf)
uses the same data. The aliases cache for 60 seconds and update separately, PDF first.
For a matching pair, read `version` from the JSON and replace `latest` with `v<version>` in both paths.
Versioned files are immutable.

## Schema version 1

Fields are add-only within version 1. Ignore unknown fields and check `schemaVersion` before rendering.
The TypeScript type and runtime validator are [FeatureManifest and featureManifestSchema](../src/shared/feature-manifest.ts).

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Integer `1` |
| `product` | String `TenuVault` |
| `version` | Stable version string such as `0.7.0`, without the tag prefix |
| `releasedAt` | UTC catalog build date in `YYYY-MM-DD` format |
| `counts.coverageFeatures` | Number of entries in `coverage` |
| `counts.backedUpIntuneObjectTypes` | Number of Intune backup types in the release registry |
| `counts.backedUpEntraObjectTypes` | Number of Entra ID backup types in the release registry, including Conditional Access |
| `coverage[]` | Intune features grouped by `area`, with `section` and `feature` strings, a unique `id`, and `backup`, `compare` and `restore` all set to `true` |
| `coverage[].since` | Optional first stable version string. Omission means the date of introduction is unknown |
| `features[]` | Plan features with a unique `id`, a display `name` and the lowest qualifying `plan` (`community`, `pro` or `msp`) |

Coverage IDs are permanent slugs assigned in the catalog. Keep the ID when wording changes.
Plan IDs are lowercase hyphenated slugs of the feature keys. Use IDs instead of array positions.
Several features can share a backup type. Each plan includes the preceding plans' features.

To reproduce the files from the release checkout, use the published version and date, for example
`npx jiti scripts/build-feature-manifest.ts 0.7.0 2026-12-23 out/features`.
