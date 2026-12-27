import { describe, expect, it } from "vitest"
import {
  cloudSetupCommand,
  cloudStatusBlobName,
  describeCloudSchedule,
  nextRunsInZone,
  parseCloudSetup,
  parseCloudStatus,
} from "../src/shared/cloud-backup"

const TENANT = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
// What setups before runbook 1.2.0 printed: they also named the Key Vault holding the recovery key.
const LEGACY_SETUP_BLOCK = `noise before
--- TenuVault cloud backup setup (paste into TenuVault) ---
tenantId=${TENANT}
subscriptionId=11111111-2222-3333-4444-555555555555
resourceGroup=rg-tenuvault-backups
automationAccount=aa-tenuvault
storageAccount=tvbkp1234567890ab
keyVault=kv-tenuvault-abc123
scheduleName=TenuVaultBackup-aaaaaaaa
frequency=weekly
time=02:30
weekDay=Wednesday
timeZone=Europe/Berlin
tenantKey=aaaaaaaa
linked=true
--- End of TenuVault cloud backup setup ---`
// What current setups print: no Key Vault.
const SETUP_BLOCK = LEGACY_SETUP_BLOCK.replace("keyVault=kv-tenuvault-abc123\n", "")

describe("parseCloudSetup", () => {
  it("reads the block the setup script prints", () => {
    expect(SETUP_BLOCK).not.toContain("keyVault")
    expect(parseCloudSetup(SETUP_BLOCK)).toEqual({
      tenantId: TENANT.toLowerCase(),
      subscriptionId: "11111111-2222-3333-4444-555555555555",
      resourceGroup: "rg-tenuvault-backups",
      automationAccount: "aa-tenuvault",
      storageAccount: "tvbkp1234567890ab",
      scheduleName: "TenuVaultBackup-aaaaaaaa",
      frequency: "weekly",
      time: "02:30",
      weekday: 3,
      timeZone: "Europe/Berlin",
      tenantKey: "aaaaaaaa",
      linked: true,
    })
  })

  it("still reads the block of an older setup that named a Key Vault", () => {
    const legacy = parseCloudSetup(LEGACY_SETUP_BLOCK)
    expect(legacy).toEqual({ ...parseCloudSetup(SETUP_BLOCK), keyVault: "kv-tenuvault-abc123" })
    // The stored JSON form of an older setup round trips too.
    const stored = Object.entries(legacy!).map(([k, v]) => `${k}=${String(v)}`).join("\n")
    expect(parseCloudSetup(stored)).toEqual(legacy)
    // A saved current setup has no keyVault key at all, not an empty one.
    expect(Object.keys(JSON.parse(JSON.stringify(parseCloudSetup(SETUP_BLOCK))))).not.toContain("keyVault")
  })

  it("round trips the stored JSON form and refuses half a setup", () => {
    const config = parseCloudSetup(SETUP_BLOCK)!
    const stored = Object.entries(config).map(([k, v]) => `${k}=${String(v)}`).join("\n")
    expect(parseCloudSetup(stored)).toEqual(config)
    expect(parseCloudSetup(stored)?.weekday).toBe(3)
    expect(parseCloudSetup("hello world")).toBeNull()
    expect(parseCloudSetup(SETUP_BLOCK.replace(TENANT, "not-a-guid"))).toBeNull()
    expect(parseCloudSetup(SETUP_BLOCK.replace("tvbkp1234567890ab", "Bad Account!"))).toBeNull()
    expect(parseCloudSetup(SETUP_BLOCK.replace("linked=true", "linked=false"))?.linked).toBe(false)
  })

  it("names the status blob per tenant and describes the schedule", () => {
    expect(cloudStatusBlobName(TENANT)).toBe("cloud-backup-status-aaaaaaaa.json")
    const config = parseCloudSetup(SETUP_BLOCK)!
    expect(describeCloudSchedule(config)).toBe("Weekly on Wednesday at 02:30 (Europe/Berlin)")
    expect(describeCloudSchedule({ ...config, linked: false })).toContain("not linked")
  })
})

describe("parseCloudStatus", () => {
  const body = {
    LastRunAt: "2026-10-30T02:02:00.000Z",
    LastStatus: "Success",
    LastMessage: "Backup Success, 42 policies.",
    BackupFolder: "backup-2026-10-30-020000",
    RunbookVersion: "1.0.0",
    Source: "TenuVault Cloud Backup",
    TenantId: TENANT.toLowerCase(),
  }
  it("reads the runbook status for its tenant only", () => {
    expect(parseCloudStatus(body, TENANT)).toMatchObject({ lastStatus: "Success", backupFolder: "backup-2026-10-30-020000" })
    expect(parseCloudStatus(body, "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee")).toBeNull()
    expect(parseCloudStatus({ ...body, Source: "Someone Else" }, TENANT)).toBeNull()
    expect(parseCloudStatus(null, TENANT)).toBeNull()
  })
})

describe("nextRunsInZone", () => {
  it("lists daily runs strictly after now in the named zone", () => {
    // 2026-10-30 12:00 in Berlin is 11:00 UTC (CET).
    const runs = nextRunsInZone({ frequency: "daily", time: "02:00", weekday: 0 }, "Europe/Berlin", new Date("2026-10-30T11:00:00Z"), 3)
    expect(runs.map((run) => run.toISOString())).toEqual([
      "2026-10-31T01:00:00.000Z",
      "2026-11-01T01:00:00.000Z",
      "2026-11-02T01:00:00.000Z",
    ])
  })

  it("follows the clock change instead of a fixed offset", () => {
    // CEST ends 2026-10-25: 02:00 Berlin is 00:00 UTC before, 01:00 UTC after.
    const runs = nextRunsInZone({ frequency: "daily", time: "02:00", weekday: 0 }, "Europe/Berlin", new Date("2026-10-23T10:00:00Z"), 4)
    expect(runs.map((run) => run.toISOString())).toEqual([
      "2026-10-24T00:00:00.000Z",
      "2026-10-25T00:00:00.000Z",
      "2026-10-26T01:00:00.000Z",
      "2026-10-27T01:00:00.000Z",
    ])
  })

  it("picks the configured weekday and rejects bad input", () => {
    // 2026-10-30 is a Friday; the next Wednesdays at 02:30 Berlin follow.
    const runs = nextRunsInZone({ frequency: "weekly", time: "02:30", weekday: 3 }, "Europe/Berlin", new Date("2026-10-30T11:00:00Z"), 2)
    expect(runs.map((run) => run.toISOString())).toEqual(["2026-11-04T01:30:00.000Z", "2026-11-11T01:30:00.000Z"])
    expect(nextRunsInZone({ frequency: "daily", time: "", weekday: 0 }, "Europe/Berlin", new Date(), 3)).toEqual([])
    expect(nextRunsInZone({ frequency: "daily", time: "02:00", weekday: 0 }, "Not/AZone", new Date(), 3)).toEqual([])
  })
})

describe("cloudSetupCommand", () => {
  it("fills in the choices and keeps secrets off the command line", () => {
    const command = cloudSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1", frequency: "weekly", time: "02:00", weekday: 1, timeZone: "Europe/Berlin", scope: "policies" })
    expect(command).toContain(`-TenantId ${TENANT}`)
    expect(command).toContain("-WeekDays Monday")
    expect(command).toContain("-Scope policies")
    expect(command).toContain("-GrantGraphRoles")
    const placed = cloudSetupCommand({ tenantId: TENANT, storageAccount: "tvbkp1", frequency: "daily", time: "02:00", weekday: 0, timeZone: "UTC", scope: "policies", resourceGroup: "rg-tenuvault-backups", location: "westeurope", subscriptionId: "99999999-8888-7777-6666-555555555555" })
    expect(placed).toContain("-ResourceGroupName rg-tenuvault-backups")
    expect(placed).toContain("-Location westeurope")
    expect(placed).toContain("-SubscriptionId 99999999-8888-7777-6666-555555555555")
    expect(command.toLowerCase()).not.toContain("recovery")
    expect(command.toLowerCase()).not.toContain("secret")
  })

  it("passes the flexible recurrence to PowerShell", () => {
    const base = { tenantId: TENANT, storageAccount: "tvbkp1", time: "02:00", timeZone: "America/New_York", scope: "policies" } as const
    expect(cloudSetupCommand({ ...base, frequency: "interval", intervalHours: 6 }))
      .toContain("-Frequency Hourly -Times '02:00' -IntervalHours 6 -TimeZone America/New_York")
    expect(cloudSetupCommand({ ...base, frequency: "weekly", times: ["02:00", "14:00"], weekdays: [1, 3, 5] }))
      .toContain("-Frequency Weekly -Times '02:00','14:00' -WeekDays Monday,Wednesday,Friday")
    expect(cloudSetupCommand({ ...base, frequency: "monthly", monthDay: -1 }))
      .toContain("-Frequency Monthly -Times '02:00' -MonthDay -1")
  })

  const base = { tenantId: TENANT, storageAccount: "tvbkp1", frequency: "daily", time: "02:00", weekday: 0, timeZone: "UTC", scope: "policies" } as const

  it.each([
    ["pro", "-ArchiveIntuneAudit"],
    ["msp", "-ArchiveIntuneAudit"],
    ["community", "-ArchiveIntuneAudit:$false"],
    [null, "-ArchiveIntuneAudit:$false"],
  ] as const)("passes the explicit audit archive choice for plan %s", (plan, flag) => {
    expect(cloudSetupCommand({ ...base, plan })).toContain(`${flag} -GrantGraphRoles`)
  })

  it("omits audit archiving for restricted Pro but keeps it for Enterprise", () => {
    expect(cloudSetupCommand({ ...base, plan: "pro", auditLog: false })).toContain("-ArchiveIntuneAudit:$false -GrantGraphRoles")
    expect(cloudSetupCommand({ ...base, plan: "msp", auditLog: false })).toContain("-ArchiveIntuneAudit -GrantGraphRoles")
  })

  it("keeps the old command for scripts without the archive switch", () => {
    expect(cloudSetupCommand(base)).not.toContain("-ArchiveIntuneAudit")
  })

  it("passes the change report choice only when one was made, so a rerun keeps the earlier one", () => {
    // No choice made in this hand-off: no parameter, and the setup keeps level and actors.
    expect(cloudSetupCommand(base)).not.toContain("-ChangeReport")
    expect(cloudSetupCommand({ ...base, tenantName: "Contoso" })).not.toContain("-TenantName")
    expect(cloudSetupCommand({ ...base, changeReport: "off" })).toContain("-Scope policies -ChangeReport Off -GrantGraphRoles")
    expect(cloudSetupCommand({ ...base, changeReport: "names" })).toContain("-Scope policies -ChangeReport Names -ChangeReportWithoutActors:$false -GrantGraphRoles")
    expect(cloudSetupCommand({ ...base, changeReport: "full", withoutActors: true })).toContain("-ChangeReport Full -ChangeReportWithoutActors -GrantGraphRoles")
    expect(cloudSetupCommand({ ...base, changeReport: "off", withoutActors: true })).not.toContain("WithoutActors")
    // The tenant name goes with a report, quoted so PowerShell expands nothing in it.
    expect(cloudSetupCommand({ ...base, changeReport: "full", tenantName: "O'Brien $(Get-Secret) & Co" })).toContain("-ChangeReport Full -ChangeReportWithoutActors:$false -TenantName 'O''Brien $(Get-Secret) & Co' -GrantGraphRoles")
    expect(cloudSetupCommand({ ...base, changeReport: "off", tenantName: "Contoso" })).not.toContain("-TenantName")
    // Clipped to 200 units without splitting an emoji that starts at the 200th.
    const long = cloudSetupCommand({ ...base, changeReport: "names", tenantName: "a".repeat(199) + "\u{1F600}" + "b".repeat(20) })
    expect(long).toContain(`-TenantName '${"a".repeat(199)}' -GrantGraphRoles`)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(long)).toBe(false)
    expect(cloudSetupCommand({ ...base, changeReport: "names", tenantName: "c".repeat(250) })).toContain(`-TenantName '${"c".repeat(200)}' -GrantGraphRoles`)
  })
})

describe("flexible cloud setup", () => {
  it.each([
    ["weekly", "times=14:00,02:00\nweekdays=Friday,Monday", { times: ["02:00", "14:00"], weekdays: [1, 5], weekday: 1, time: "02:00" }, "Mon, Fri at 02:00 and 14:00 (Europe/Berlin)"],
    ["hourly", "intervalHours=6", { frequency: "interval", intervalHours: 6 }, "Every 6 hours from 02:30 (Europe/Berlin)"],
    ["monthly", "monthDay=-1", { monthDay: -1 }, "Monthly on the last day at 02:30 (Europe/Berlin)"],
  ] as const)("reads and restores a %s setup", (frequency, fields, expected, description) => {
    const config = parseCloudSetup(SETUP_BLOCK.replace(/frequency=weekly/i, `frequency=${frequency}`) + "\n" + fields)!
    expect(config).toMatchObject(expected)
    expect(describeCloudSchedule(config)).toBe(description)
    expect(parseCloudSetup(Object.entries(config).map(([name, value]) => `${name}=${value}`).join("\n"))).toEqual(config)
  })
})
