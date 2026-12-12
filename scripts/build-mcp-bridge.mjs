import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const GOOS_BY_PLATFORM = { darwin: 'darwin', win32: 'windows', linux: 'linux' }
const GOARCH_BY_ARCH = { arm64: 'arm64', x64: 'amd64' }
const ARCH_BY_GOARCH = { arm64: 'arm64', amd64: 'x64' }
// electron-builder arch names, also the resources/mcp/<arch> folders.
const TARGET_ARCHES = ['x64', 'arm64']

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

function buildOneMcpBridge(root, goos, goarch) {
  const arch = ARCH_BY_GOARCH[goarch]
  const outputDir = join(root, 'resources', 'mcp', arch)
  mkdirSync(outputDir, { recursive: true })
  const output = join(outputDir, goos === 'windows' ? 'tenuvault-mcp.exe' : 'tenuvault-mcp')
  // Each arch folder holds only the current target OS's binary (packaging
  // filters on both names), and go build refuses to overwrite in place.
  rmSync(join(outputDir, 'tenuvault-mcp'), { force: true })
  rmSync(join(outputDir, 'tenuvault-mcp.exe'), { force: true })
  rmSync(join(outputDir, 'tenuvault-verify'), { force: true })
  rmSync(join(outputDir, 'tenuvault-verify.exe'), { force: true })
  goBuild(root, goos, goarch, output)
  // The verifier uses the platform SDK. A cross-compiled stdio bridge alone cannot be packaged.
  if (goos === 'darwin' && process.platform === 'darwin') {
    execFileSync('xcrun', ['clang', '-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-mmacosx-version-min=12.0',
      '-fobjc-arc', '-framework', 'Foundation', '-framework', 'LocalAuthentication',
      'native/mcp-verification/verify.m', '-o', join(outputDir, 'tenuvault-verify')], { cwd: root, stdio: 'inherit' })
  } else if (goos === 'windows' && process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/c', 'native\\mcp-verification\\build.cmd', arch], { cwd: root, stdio: 'inherit' })
  }
  console.log(`Built the MCP bridge for ${goos}/${goarch}: ${output}`)
  return output
}

/**
 * Cross-compiles the MCP stdio bridge into resources/mcp/<arch>/, one binary per
 * electron-builder arch (x64, arm64). electron-builder copies the matching arch
 * folder to the packaged resources/mcp/, so every installer ships its own arch's
 * binary at resources/mcp/tenuvault-mcp[.exe]. Without --all-arches only the one
 * requested (or host) arch is built, which is enough for a same-arch dev run.
 */
export function buildMcpBridge(overrides = {}) {
  const root = resolve(import.meta.dirname, '..')
  if (overrides.allArches) {
    if (overrides.goarch) throw new Error('--all-arches cannot be combined with --goarch')
    const goos = overrides.goos ?? process.env.GOOS ?? GOOS_BY_PLATFORM[process.platform]
    if (!Object.values(GOOS_BY_PLATFORM).includes(goos)) {
      throw new Error(`Unsupported MCP bridge target: ${goos}/all`)
    }
    return TARGET_ARCHES.map((arch) => buildOneMcpBridge(root, goos, GOARCH_BY_ARCH[arch]))
  }
  const { goos, goarch } = mcpBridgeTarget(overrides)
  return buildOneMcpBridge(root, goos, goarch)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const overrides = {}
  for (let index = 2; index < process.argv.length; index++) {
    if (process.argv[index] === '--goos') overrides.goos = process.argv[++index]
    else if (process.argv[index] === '--goarch') overrides.goarch = process.argv[++index]
    else if (process.argv[index] === '--all-arches') overrides.allArches = true
    else throw new Error(`Unknown argument: ${process.argv[index]}`)
  }
  buildMcpBridge(overrides)
}
