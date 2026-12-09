import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const GOOS_BY_PLATFORM = { darwin: 'darwin', win32: 'windows', linux: 'linux' }
const GOARCH_BY_ARCH = { arm64: 'arm64', x64: 'amd64' }

/** The GOOS/GOARCH pair for this run: explicit overrides win, then GOOS/GOARCH, then the host. */
export function mcpBridgeTarget(overrides = {}) {
  const goos = overrides.goos ?? process.env.GOOS ?? GOOS_BY_PLATFORM[process.platform]
  const goarch = overrides.goarch ?? process.env.GOARCH ?? GOARCH_BY_ARCH[process.arch]
  if (!Object.values(GOOS_BY_PLATFORM).includes(goos) || !Object.values(GOARCH_BY_ARCH).includes(goarch)) {
    throw new Error(`Unsupported MCP bridge target: ${goos}/${goarch}`)
  }
  return { goos, goarch }
}

function goBuild(root, goos, goarch, output) {
  execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', output, '.'], {
    cwd: join(root, 'native', 'mcp-bridge'),
    env: { ...process.env, CGO_ENABLED: '0', GOOS: goos, GOARCH: goarch },
    stdio: 'inherit',
  })
}

/**
 * Cross-compiles the MCP stdio bridge to resources/mcp/tenuvault-mcp[.exe], which
 * electron-builder ships via extraResources. A macOS build without an explicit
 * GOARCH produces one universal binary so the arm64 and x64 apps share it.
 */
export function buildMcpBridge(overrides = {}) {
  const root = resolve(import.meta.dirname, '..')
  const outputDir = join(root, 'resources', 'mcp')
  mkdirSync(outputDir, { recursive: true })
  const { goos, goarch } = mcpBridgeTarget(overrides)
  const output = join(outputDir, goos === 'windows' ? 'tenuvault-mcp.exe' : 'tenuvault-mcp')
  // resources/mcp holds only the current target: go build also refuses to
  // overwrite a previous target's binary in place.
  rmSync(join(outputDir, 'tenuvault-mcp'), { force: true })
  rmSync(join(outputDir, 'tenuvault-mcp.exe'), { force: true })
  const explicitArch = overrides.goarch ?? process.env.GOARCH
  if (goos === 'darwin' && process.platform === 'darwin' && !explicitArch) {
    const slices = ['arm64', 'amd64'].map((sliceArch) => join(outputDir, `tenuvault-mcp-${sliceArch}`))
    try {
      goBuild(root, goos, 'arm64', slices[0])
      goBuild(root, goos, 'amd64', slices[1])
      execFileSync('/usr/bin/lipo', ['-create', '-output', output, ...slices], { stdio: 'inherit' })
    } finally {
      for (const slice of slices) rmSync(slice, { force: true })
    }
  } else {
    goBuild(root, goos, goarch, output)
  }
  console.log(`Built the MCP bridge for ${goos}/${explicitArch ?? (goos === 'darwin' && process.platform === 'darwin' ? 'universal' : goarch)}: ${output}`)
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const overrides = {}
  for (let index = 2; index < process.argv.length; index++) {
    if (process.argv[index] === '--goos') overrides.goos = process.argv[++index]
    else if (process.argv[index] === '--goarch') overrides.goarch = process.argv[++index]
    else throw new Error(`Unknown argument: ${process.argv[index]}`)
  }
  buildMcpBridge(overrides)
}
