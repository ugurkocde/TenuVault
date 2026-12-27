import type {
  ComplianceCapability,
  GraphPropertySignal,
  SettingsCatalogSignal,
} from "./types";

// Adapted from IntuneDocumentation 71c8da75b6eb49c0dc8ce3f1fa0057e11ce06071.
// The positive timeout is measured in minutes except for the machine limit (seconds).
const PASSWORD_ENABLED = "device_vendor_msft_policy_config_devicelock_devicepasswordenabled";
// DeviceLock CSP: option value 0 ("Enabled") turns the device lock on.
const PASSWORD_ENABLED_ON = `${PASSWORD_ENABLED}_0`;

const positive = { kind: "atLeast", value: 1, integer: true } as const;
const zero = { kind: "equals", value: 0 } as const;

const catalogLimit = (
  id: string,
  prerequisite?: string,
): SettingsCatalogSignal => ({
  source: "settingsCatalog",
  settingDefinitionId: id,
  enforcedWhen: positive,
  disabledWhen: zero,
  ...(prerequisite
    ? {
        prerequisites: [
          { settingDefinitionId: PASSWORD_ENABLED, values: [prerequisite] },
        ],
      }
    : {}),
});

const property = (
  odataTypes: string[],
  propertyPath: string,
): GraphPropertySignal => ({
  source: "graphProperty",
  odataTypes,
  propertyPath,
  enforcedWhen: positive,
  disabledWhen: zero,
});

const caveat = {
  en: "A configured inactivity limit locks the screen; it does not sign the user out or end the session. Whether the limit meets the organisation's required period is not assessed.",
  de: "Ein konfiguriertes Inaktivitätslimit sperrt den Bildschirm; es meldet den Benutzer nicht ab und beendet die Sitzung nicht. Ob das Limit dem vorgeschriebenen Zeitraum der Organisation entspricht, wird nicht bewertet.",
};

const complianceDocs = (type: string) =>
  `https://learn.microsoft.com/en-us/graph/api/resources/intune-deviceconfig-${type.toLowerCase()}?view=graph-rest-beta`;

export const SESSION_LOCK_CAPABILITIES: readonly ComplianceCapability[] = [
  {
    id: "windows-inactivity-lock",
    platform: "windows",
    name: "Screen lock after inactivity (Windows)",
    description:
      "A positive inactivity limit locks Windows devices: the DeviceLock maximum inactivity time (minutes, with the device lock enabled), the interactive logon machine inactivity limit (seconds) or the compliance requirement for minutes of inactivity before a password is required.",
    caveat,
    documentationUrl:
      "https://learn.microsoft.com/en-us/windows/client-management/mdm/policy-csp-devicelock#maxinactivitytimedevicelock",
    signals: [
      catalogLimit(
        "device_vendor_msft_policy_config_devicelock_maxinactivitytimedevicelock",
        PASSWORD_ENABLED_ON,
      ),
      catalogLimit(
        "device_vendor_msft_policy_config_localpoliciessecurityoptions_interactivelogon_machineinactivitylimit_v2",
      ),
      property(
        ["windows10CompliancePolicy"],
        "passwordMinutesOfInactivityBeforeLock",
      ),
    ],
  },
  {
    id: "macos-inactivity-lock",
    platform: "macos",
    name: "Screen lock after inactivity (macOS)",
    description:
      "A macOS compliance policy requires a password after a positive number of minutes of inactivity.",
    caveat,
    documentationUrl: complianceDocs("macOSCompliancePolicy"),
    signals: [
      property(
        ["macOSCompliancePolicy"],
        "passwordMinutesOfInactivityBeforeLock",
      ),
    ],
  },
  {
    id: "ios-inactivity-lock",
    platform: "ios",
    name: "Screen lock after inactivity (iOS/iPadOS)",
    description:
      "An iOS compliance policy sets a positive number of minutes of inactivity before the screen times out. The separate grace period before the passcode is required is not this check.",
    caveat,
    documentationUrl: complianceDocs("iosCompliancePolicy"),
    signals: [
      property(
        ["iosCompliancePolicy"],
        "passcodeMinutesOfInactivityBeforeScreenTimeout",
      ),
    ],
  },
  {
    id: "android-inactivity-lock",
    platform: "android",
    name: "Screen lock after inactivity (Android)",
    description:
      "An Android compliance policy requires a password after a positive number of minutes of inactivity.",
    caveat,
    documentationUrl: complianceDocs("androidCompliancePolicy"),
    signals: [
      property(
        [
          "androidCompliancePolicy",
          "androidWorkProfileCompliancePolicy",
          "androidDeviceOwnerCompliancePolicy",
        ],
        "passwordMinutesOfInactivityBeforeLock",
      ),
    ],
  },
];
