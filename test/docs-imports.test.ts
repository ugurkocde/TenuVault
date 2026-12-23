import { existsSync, globSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { expect, it } from "vitest"

it("rebuilds the docs site when any external runtime import changes", () => {
  const site = resolve("docs-site")
  const { ignoreCommand }: { ignoreCommand: string } = JSON.parse(readFileSync(resolve(site, "vercel.json"), "utf8"))
  expect(ignoreCommand.length).toBeLessThanOrEqual(256)
  const watched = ignoreCommand.split(" -- ")[1]!.split(" 2>/dev/null")[0]!.split(" ")
  for (const path of watched) expect(statSync(resolve(site, path)).isDirectory(), path).toBe(true)
  const dependencies = new Set<string>()

  function inspect(file: string) {
    const source = readFileSync(file, "utf8")
    const imports = /(?:\b(?:import|export)\s+(?!type\b)(?:[^;"']*?\sfrom\s*)?|\bimport\(\s*)["'](\.\.?\/[^"'?]+)/g
    for (const [, specifier] of source.matchAll(imports)) {
      const path = resolve(dirname(file), specifier!)
      const target = existsSync(path + ".ts") ? path + ".ts" : path
      const name = relative(site, target).replaceAll("\\", "/")
      if (!name.startsWith("../") || dependencies.has(name)) continue
      dependencies.add(name)
      if (/\.[cm]?[jt]sx?$/.test(target)) inspect(target)
    }
  }

  for (const file of globSync("src/**/*.{astro,mdx,ts,tsx,js,mjs}", { cwd: site })) inspect(resolve(site, file))
  expect(dependencies).toContain("../src/shared/intune/restore-matrix.json")
  expect([...dependencies].filter(name => !watched.some(path => name === path || name.startsWith(`${path}/`)))).toEqual([])
})
