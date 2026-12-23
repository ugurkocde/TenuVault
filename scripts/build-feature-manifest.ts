import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildFeatureManifest } from "../src/shared/feature-manifest"
import { featurePdf } from "../src/shared/pdf/features"

const [version, date, directory] = process.argv.slice(2)
if (!version || !date || !directory) throw new Error("Usage: npx jiti scripts/build-feature-manifest.ts <version> <YYYY-MM-DD> <directory>")
const manifest = buildFeatureManifest(version, date)
const pdf = featurePdf(manifest)
mkdirSync(directory, { recursive: true })
writeFileSync(join(directory, "features.json"), JSON.stringify(manifest, null, 2) + "\n")
writeFileSync(join(directory, "tenuvault-features.pdf"), pdf)
