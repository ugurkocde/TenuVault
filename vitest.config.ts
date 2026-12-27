import { resolve } from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig(({ mode }) => {
  // Lab tenant tests run separately with `npm run test:e2e` (vitest --mode e2e).
  const e2e = mode === "e2e"
  const alias = [
    { find: /^next\/server$/, replacement: resolve(import.meta.dirname, "src/main/api/next-server-shim.ts") },
    { find: /^next\/cache$/, replacement: resolve(import.meta.dirname, "src/main/api/next-cache-shim.ts") },
    { find: /^next\/headers$/, replacement: resolve(import.meta.dirname, "src/main/api/next-headers-shim.ts") },
    { find: /^next\/navigation$/, replacement: resolve(import.meta.dirname, "src/renderer/shims/next-navigation.ts") },
    { find: /^@desktop\//, replacement: `${resolve(import.meta.dirname, "src/renderer")}/` },
    { find: /^~\//, replacement: `${resolve(import.meta.dirname, "src/portal")}/` },
  ]
  // Runs the compiled native helper, including from the actual packaged app on CI.
  if (mode === "mcp-bridge") {
    return { resolve: { alias }, test: { include: ["test/mcp/*.smoke.ts"], environment: "node", testTimeout: 45_000 } }
  }
  if (mode === "mcp-clients") {
    return { resolve: { alias }, test: { include: ["test/mcp/*.external.ts"], environment: "node", testTimeout: 90_000 } }
  }
  if (e2e) {
    return {
      resolve: { alias },
      define: { __TV_LAB_EXPANDED_ENTRA__: JSON.stringify(process.env.TENUVAULT_LAB_EXPANDED_ENTRA === "1"), __TV_LAB_PRIVILEGED_RESTORE__: JSON.stringify(process.env.TENUVAULT_LAB_PRIVILEGED_RESTORE === "1") },
      test: {
        include: ["test/**/*.e2e.test.ts"],
        testTimeout: 120_000,
        environment: "node",
      },
    }
  }
  return {
    resolve: { alias },
    test: {
      // Parallel pwsh processes can crash while reading a shared JIT startup profile mid-write.
      // This hexadecimal minimum processor count is high enough to turn the profile off everywhere.
      env: { DOTNET_MultiCoreJitMinNumCpus: "7fffffff" },
      // Leaves room for other work on the computer. On a busy 16 thread computer, 8 workers took as long as 16
      // with less processor time and memory. CI runners have nothing else to do. Override with --maxWorkers.
      ...(!process.env.CI && { maxWorkers: "50%" }),
      coverage: {
        provider: "v8",
        reporter: ["text-summary", "lcov"],
        include: ["src/**"],
        exclude: ["src/**/*.html"],
        thresholds: {
          // Licensing must never break in a release: it holds a higher floor than the rest of
          // the main process (see tasks/license-activation-reliability-2026-11-06.md).
          "src/main/license/**": { lines: 90, branches: 85 },
          "src/main/**": { lines: 84 },
          "src/shared/**": { lines: 91 },
          "src/portal/**": { lines: 47 },
          "src/renderer/**": { lines: 7 },
        },
      },
      projects: [
        {
          extends: true,
          test: {
            name: "node",
            include: ["test/**/*.test.ts"],
            exclude: ["test/**/*.e2e.test.ts", "test/renderer-hooks/**"],
            environment: "node",
            testTimeout: 5_000,
          },
        },
        {
          extends: true,
          test: {
            name: "renderer-hooks",
            include: ["test/renderer-hooks/**/*.test.ts"],
            environment: "jsdom",
            testTimeout: 5_000,
          },
        },
      ],
    },
  }
})
