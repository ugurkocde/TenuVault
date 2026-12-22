import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { OPTIONAL_PERMISSIONS, optionalPermissionStatus } from "../src/shared/services/optional-permissions"

describe("optional permissions", () => {
  it("reports each optional permission from a delegated token, counting ReadWrite as Read", () => {
    const status = optionalPermissionStatus({ kind: "delegated", permissions: new Set(["Mail.Send", "GroupMember.Read.All", "User.ReadWrite.All", "Group.Read.All"]) })
    const byId = Object.fromEntries(status.map((entry) => [entry.id, entry]))
    expect(byId.notificationEmail).toMatchObject({ granted: true, missing: [] })
    expect(byId.groupRecipients).toMatchObject({ granted: true, missing: [] })
    expect(byId.conditionalAccessWatching).toMatchObject({ granted: false, missing: ["AuditLog.Read.All"], setupSwitch: "-IncludeAuditLog" })
    expect(byId.groupRead).toMatchObject({ granted: true })
  })

  it.each(["GroupMember.Read.All", "GroupMember.ReadWrite.All", "Group.Read.All", "Group.ReadWrite.All", "Directory.Read.All", "Directory.ReadWrite.All"])("accepts %s for group reads", (scope) => {
    const status = optionalPermissionStatus({ kind: "delegated", permissions: new Set([scope]) })
    expect(status.find(entry => entry.id === "groupRead")).toMatchObject({ granted: true, missing: [] })
    expect(status.find(entry => entry.id === "groupRecipients")).toMatchObject({ granted: false, missing: ["User.Read.All"] })
  })

  it.each(["User.Read.All", "User.ReadWrite.All"])("grants the group recipients row with %s while reporting missing group read separately", (scope) => {
    const status = optionalPermissionStatus({ kind: "delegated", permissions: new Set([scope, "Group.Create"]) })
    expect(status.find(entry => entry.id === "groupRecipients")).toMatchObject({ permissions: ["User.Read.All"], granted: true, missing: [] })
    expect(status.find(entry => entry.id === "groupRead")).toMatchObject({ granted: false, missing: ["GroupMember.Read.All"] })
  })

  it("cannot judge an unreadable or app-only token", () => {
    expect(optionalPermissionStatus(undefined).every((entry) => entry.granted === null)).toBe(true)
    expect(optionalPermissionStatus({ kind: "application", permissions: new Set(["AuditLog.Read.All"]) }).every((entry) => entry.granted === null)).toBe(true)
  })

  it("lists user restore only in the expanded lab scope", async () => {
    expect(OPTIONAL_PERMISSIONS.some(entry => entry.id === "userRestore")).toBe(false)
    vi.resetModules(); vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true)
    try {
      const lab = await import("../src/shared/services/optional-permissions")
      expect(lab.OPTIONAL_PERMISSIONS.find(entry => entry.id === "userRestore")).toEqual({ id: "userRestore", label: "User restore (restore deleted users from the Entra recycle bin)", permissions: ["User.DeleteRestore.All"], setupSwitch: "-IncludeUserRestore" })
      expect(lab.optionalPermissionStatus({ kind: "delegated", permissions: new Set(["User.DeleteRestore.All"]) }).find(entry => entry.id === "userRestore")).toMatchObject({ granted: true, missing: [] })
      expect(lab.optionalPermissionStatus({ kind: "delegated", permissions: new Set() }).find(entry => entry.id === "userRestore")).toMatchObject({ granted: false, missing: ["User.DeleteRestore.All"] })
    } finally { vi.unstubAllGlobals(); vi.resetModules() }
  })

  it("has the -IncludeUserRestore setup switch add User.DeleteRestore.All, and nothing else", () => {
    const script = readFileSync(new URL("../resources/New-TenuVaultDesktopApp.ps1", import.meta.url), "utf8")
    expect(script).toContain("[switch]$IncludeUserRestore")
    expect(script).toContain(".PARAMETER IncludeUserRestore")
    expect(script).toMatch(/if \(\$IncludeUserRestore\) \{ Write-Warning "[^"]*lab builds only/)
    expect(script).toContain('if ($IncludeUserRestore) { $optional += "User.DeleteRestore.All" }')
  })
})
