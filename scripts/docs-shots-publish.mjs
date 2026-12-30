/** Publish all referenced WebPs, or just the image names passed on the command line. */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createRequire } from 'node:module'

const root = resolve(import.meta.dirname, '..')
const sharp = createRequire(join(root, 'docs-site/package.json'))('sharp')
const docs = join(root, 'docs-site/src/content/docs')
const destination = join(root, 'docs-site/public/images/screenshots')
const files = readdirSync(docs, { recursive: true }).filter(name => /\.mdx?$/.test(name))
const pages = files.map(name => ({ path: join(docs, name), text: readFileSync(join(docs, name), 'utf8') }))
const referenced = new Set(pages.flatMap(page =>
  [...page.text.matchAll(/src="\/images\/screenshots\/([\w-]+)\.webp"/g)].map(match => match[1])))
// Install the measured controls with the images so font changes follow the capture.
const installed = process.argv[2] === '--sync-shared'
const assets = installed || process.argv[2] === '--shared'
  ? new Set([...referenced].filter(name => name.startsWith('shared-')))
  : process.argv.length > 2 ? new Set(process.argv.slice(2)) : referenced

const controlsPath = join(root, 'docs-site/shared-controls.json')
const controls = existsSync(controlsPath) ? JSON.parse(readFileSync(controlsPath, 'utf8')) : {}
const measured = !installed && [...assets].some(name => name.startsWith('shared-'))
  ? JSON.parse(readFileSync(join(root, 'out/docs-windows/shared-controls.json'), 'utf8')) : controls

function focus(key, { width, height }) {
  controls[key] = measured[key]
  const { rect: [left, top, right, bottom] } = controls[key]
  const pad = 12 // six CSS pixels at the capture scale
  return [(left - pad) / width, (top - pad) / height, (right - left + 2 * pad) / width, (bottom - top + 2 * pad) / height]
    .map(value => Math.round(value * 10000) / 100).join(' ')
}

// Most scenes are already framed by the Electron runner. Fixed crops below are in
// source pixels (left, top, width, height) at the sizes documented in SCREENSHOTS.md.
const groups = ['mac', 'windows', 'backups', 'restore', 'drill', 'oib', 'setup', 'mcp', 'workflows']
const frames = {
  'azure-sync-compare': ['azure-sync/azure-sync-compare', 1136, 596, 1666, 1750],
  'azure-sync-publisher': ['azure-sync/azure-sync-publisher', 1136, 990, 1666, 962],
  'azure-sync-follower': ['azure-sync/azure-sync-follower', 1136, 970, 1666, 1002],
  'azure-sync-damaged': ['azure-sync/azure-sync-damaged', 1136, 1074, 1666, 794],
  'azure-sync-schedule': ['azure-sync/azure-sync-schedule', 608, 1136, 1484, 1584],
  'setup-first-backup': ['onboarding/18-backup-complete-light'],
  'missing-permission': ['services/missing-permission-light', 1160, 1014, 1620, 1328],
  'restore-access': ['services/restore-only-gap-light', 1160, 1014, 1640, 1038],
  'graph-sign-in': ['services/graph-signInNeeded-light', 1160, 1220, 1650, 444],
  'graph-blocked': ['services/graph-blockedByConditionalAccess-light', 1160, 1220, 1650, 540],
  'permissions-preview': ['add/preview-light', 304, 516, 1440, 1168],
  'permissions-partial': ['add/partial-result-light', 304, 196, 1440, 1802],
  'app-sign-in': ['signin/sign-in-off', 444, 0, 1716, 912],
  'admin-session': ['signin/sign-in-administrator', 444, 0, 1716, 912],
  'updates-managed': ['setup/updates-managed', 588, 0, 2292, 1240],
  'setup-diagnostics': ['setup/setup-diagnostics', 588, 0, 2292, 1240],
  'settings-services': ['workflows/services-2x/healthy-light', 1120, 286, 1640, 1250],
  'settings-intune-off': ['workflows/services-2x/dashboard-intune-off-light', 580, 28, 2170, 1060],
  'reader-access-warning': ['workflows/services-2x/reader-lost-access-dark', 1166, 1014, 1524, 1192],
  'storage-consent-warning': ['workflows/services-2x/storage-consentMissing-dark', 1160, 1220, 1570, 568],
  'backup-coverage-warning': ['workflows/services-2x/backup-incomplete-light', 852, 786, 1096, 1328],
}
mkdirSync(destination, { recursive: true })
let bytes = 0
for (const name of assets) {
  if (!referenced.has(name)) throw new Error('No documentation figure uses ' + name)
  const output = join(destination, name + '.webp')
  const [source, left, top, width, height] = frames[name] ?? []
  const candidates = source ? [source] : groups.map(group => group + '/' + name)
  const input = installed ? output : candidates.map(path => join(root, 'out/docs-' + path + '.png')).find(existsSync)
  if (!input) throw new Error(`Missing capture: ${name}. Run the capture commands in docs-site/SCREENSHOTS.md.`)
  const image = sharp(input)
  if (width) image.extract({ left, top, width, height })
  const metadata = installed ? await image.metadata() : await image.webp({ lossless: true, effort: 5 }).toFile(output)
  bytes += metadata.size ?? 0
  for (const page of pages) {
    if (name.startsWith('shared-')) {
      const target = new RegExp(`(<figure [^>]*?data-focus=")[^"]+(">[\\s]*<a href="/images/screenshots/${name}\\.webp")`, 'g')
      page.text = page.text.replace(target, (_, before, after) =>
        before + focus(before.match(/data-control="([^"]+)"/)?.[1] ?? name, metadata) + after)
    }
    const pattern = new RegExp(`(src="/images/screenshots/${name}\\.webp"[^>]*?width=")[^"]+(" height=")[^"]+(")`, 'g')
    page.text = page.text.replace(pattern, `$1${metadata.width}$2${metadata.height}$3`)
  }
}
if (measured !== controls) writeFileSync(controlsPath, JSON.stringify(controls, null, 2) + '\n')
for (const page of pages) if (page.text !== readFileSync(page.path, 'utf8')) writeFileSync(page.path, page.text)
console.log(installed ? `Updated dimensions and focus for ${assets.size} shared captures.` : `Published ${assets.size} lossless WebP captures (${(bytes / 1024 / 1024).toFixed(2)} MiB).`)
