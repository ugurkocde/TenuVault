import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

// The release workflow runs this script with plain Node.
const load = async () => (await import("../.github/scripts/release-version.mjs" as string)) as {
  nextNightly: (pkg: string, timestamp: string, tags: string[]) => { version: string; tag: string; prerelease: boolean }
  stable: (version: string) => { version: string; tag: string; prerelease: boolean }
  backupBaselines: (candidate: string, releases: { tagName: string; isDraft: boolean; isPrerelease: boolean }[]) => { stable: string; nightly: string }
}

describe("release versions", () => {
  it("previews the package version until it ships, then the next patch", async () => {
    const { nextNightly } = await load()
    expect(nextNightly("0.1.0", "20260926181500", [])).toEqual({ version: "0.1.0-nightly.20260926181500", tag: "v0.1.0-nightly.20260926181500", prerelease: true })
    expect(nextNightly("0.1.0", "20260926181500", ["v0.1.0", "v0.1.0-nightly.20260925.40"]).version).toBe("0.1.1-nightly.20260926181500")
    expect(nextNightly("0.1.0", "20260926181500", ["v0.1.2", "v0.1.10", "v0.1.9"]).version).toBe("0.1.11-nightly.20260926181500")
    expect(nextNightly("0.2.0", "20260926181500", ["v0.1.3"]).version).toBe("0.2.0-nightly.20260926181500")
    expect(() => nextNightly("0.1.0", "20260926", [])).toThrow()
  })

  it("orders nightlies the same by text as by build time", async () => {
    const { nextNightly } = await load()
    const tags = ["20260926090000", "20260926100000", "20261001000000"].map((time) => nextNightly("0.1.0", time, []).tag)
    expect([...tags].sort()).toEqual(tags)
    // Newer than the nightlies numbered by run, by text and for the updater.
    expect(tags[0]! > "v0.1.0-nightly.20260926.9").toBe(true)
  })

  it("accepts only plain versions for stable releases", async () => {
    const { stable } = await load()
    expect(stable("v0.1.0")).toEqual({ version: "0.1.0", tag: "v0.1.0", prerelease: false })
    expect(() => stable("0.1.0-nightly.1")).toThrow()
    expect(() => stable("main")).toThrow()
  })

  it("chooses the newest older published installer on each channel for stable and nightly candidates", async () => {
    const { backupBaselines } = await load()
    const released = (tagName: string, isDraft = false) => ({ tagName, isDraft, isPrerelease: tagName.includes("-nightly.") })
    const releases = [
      released("v0.10.0-nightly.20261229025637"), released("v0.9.9"), released("v0.9.10"),
      released("v0.10.0-nightly.20261228025637"), released("v0.10.0-nightly.20261230025637", true),
      released("v0.11.0-nightly.20261230025637"), released("v0.10.0"), released("v0.9.11", true),
      released("v0.10.0-nightly.20261229025638-extra"), released("main"),
    ]
    expect(backupBaselines("0.10.0", releases)).toEqual({ stable: "0.9.10", nightly: "0.10.0-nightly.20261229025637" })
    expect(backupBaselines("0.10.0-nightly.20261229025637", releases)).toEqual({ stable: "0.9.10", nightly: "0.10.0-nightly.20261228025637" })
    expect(backupBaselines("0.10.1-nightly.20261230025637", releases).stable).toBe("0.10.0")
    expect(() => backupBaselines("0.10.0", [released("v0.9.9")])).toThrow(/published stable and nightly/)
    expect(() => backupBaselines("0.10.0", [releases[0]!])).toThrow(/published stable and nightly/)
  })
})

describe("Windows certificate helper build", () => {
  it.each([false, true])("sets the compiler arguments when release is %s", async (release) => {
    const { certificateHelperArguments } = (await import("../scripts/build-certificate-helper.mjs" as string)) as {
      certificateHelperArguments: (options: { output: string; release: boolean }) => string[]
    }
    const args = certificateHelperArguments({ output: "helper.exe", release })
    expect(args.includes("/define:REQUIRE_SIGNATURE")).toBe(release)
    expect(args).toContain(`/win32manifest:${resolve(import.meta.dirname, "../native/app-backup/app.manifest")}`)
    expect(args).toContain(resolve(import.meta.dirname, "../native/certificates/Program.cs"))
  })
})
