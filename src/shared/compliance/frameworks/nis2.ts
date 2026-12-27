import type { FrameworkControl, FrameworkDefinition } from "../types";

// Directive (EU) 2022/2555, Article 21(2). Short paraphrases.
function measure(
  letter: string,
  title: string,
  summary: string,
): FrameworkControl {
  return {
    id: `21.2.${letter}`,
    evidenceStrength: "supporting",
    granularity: "requirement",
    title,
    summary,
  };
}

const CONTROLS: FrameworkControl[] = [
  measure(
    "a",
    "Risk analysis and information system security policies",
    "Policies on risk analysis and information system security are defined.",
  ),
  measure(
    "b",
    "Incident handling",
    "Security incidents are handled; device logging supports their detection and investigation.",
  ),
  measure(
    "c",
    "Business continuity and crisis management",
    "Business continuity is maintained, including backup management, disaster recovery and crisis management.",
  ),
  measure(
    "d",
    "Supply chain security",
    "Security in relationships with direct suppliers and service providers is managed.",
  ),
  measure(
    "e",
    "Security in acquisition, development and maintenance",
    "Network and information systems are maintained securely, including vulnerability handling and disclosure through timely updates and minimum versions.",
  ),
  measure(
    "f",
    "Assessing the effectiveness of measures",
    "Policies and procedures assess the effectiveness of cybersecurity risk-management measures.",
  ),
  measure(
    "g",
    "Basic cyber hygiene and training",
    "Basic cyber hygiene practices such as malware protection, host firewalls and system hardening are applied, alongside security training.",
  ),
  measure(
    "h",
    "Cryptography and encryption",
    "Policies and procedures govern the use of cryptography and, where appropriate, encryption of stored data.",
  ),
  measure(
    "i",
    "Human resources security, access control and asset management",
    "Access to managed devices and organisational data is controlled and managed assets are protected.",
  ),
  measure(
    "j",
    "Multi-factor authentication and secured communications",
    "Multi-factor or continuous authentication is used, together with secured communications where appropriate.",
  ),
];

export const NIS2: FrameworkDefinition = {
  id: "nis2-2022-2555",
  name: "NIS2",
  version: "Directive (EU) 2022/2555, Art. 21(2)",
  totalRequirements: 10,
  note: "Authentication method configuration and security defaults are unassessed. Supporting device-management evidence for selected cybersecurity risk-management measures of Art. 21(2). Risk analysis policies (a), business continuity (c), supply chain security (d) and effectiveness assessment (f) are unassessed. Training, personnel security, secured communications and other organisational obligations require separate evidence.",
  source: {
    url: "https://eur-lex.europa.eu/eli/dir/2022/2555/oj",
    verifiedAt: "2026-10-01",
  },
  controls: Object.fromEntries(
    CONTROLS.map((control) => [control.id, control]),
  ),
  mappings: {
    // The source deliberately leaves all four inactivity mappings empty.
    "windows-inactivity-lock": [],
    "macos-inactivity-lock": [],
    "ios-inactivity-lock": [],
    "android-inactivity-lock": [],

    "windows-lsa-protection": ["21.2.i"],
    "windows-remote-credential-guard": ["21.2.i"],
    "windows-laps-management": ["21.2.i"],
    "windows-process-creation-logging": ["21.2.b"],
    "windows-powershell-module-logging": ["21.2.b"],

    "windows-applocker-rule-collections": ["21.2.g"],
    "windows-office-v3-signatures": [],
    "windows-office-macros-disabled": ["21.2.g"],
    "windows-office-internet-macros-blocked": ["21.2.g"],
    "windows-office-macro-antivirus": ["21.2.g"],
    "windows-office-signed-macros": ["21.2.g"],
    "macos-office-macros-disabled": ["21.2.g"],
    "windows-office-macro-settings-managed": ["21.2.g"],
    "windows-ie-disabled": ["21.2.g"],
    "windows-browser-java-blocked": ["21.2.g"],
    "windows-browser-intrusive-ads-blocked": ["21.2.g"],
    "macos-browser-intrusive-ads-blocked": ["21.2.g"],
    "windows-browser-security-settings-managed": ["21.2.g"],
    "tenant-mfa-all-apps": ["21.2.j"],
    "tenant-phishing-resistant-mfa": ["21.2.j"],
    "windows-powershell-scriptblock-logging": ["21.2.b"],
    "windows-powershell-transcription": ["21.2.b"],

    "windows-office-macro-win32-block": ["21.2.g"],
    "windows-office-child-process-block": ["21.2.g"],
    "windows-office-executable-block": ["21.2.g"],
    "windows-office-injection-block": ["21.2.g"],
    "windows-adobe-child-process-block": ["21.2.g"],

    "windows-virtualization-security": [],
    "windows-credential-theft-protection": [],

    "windows-antivirus-required": ["21.2.g"],
    "windows-periodic-antimalware-scan": ["21.2.g"],
    "windows-quality-update-deadline": ["21.2.e"],
    "windows-application-control": ["21.2.g"],
    "windows-behavior-monitoring": ["21.2.g"],
    "windows-network-inspection": ["21.2.g"],
    "windows-memory-integrity": ["21.2.g"],
    "windows-credential-guard": ["21.2.i"],
    "tenant-mfa-required": ["21.2.j"],
    "tenant-compliant-device-required": ["21.2.i"],
    "ios-app-data-transfer": ["21.2.i"],
    "android-app-data-transfer": ["21.2.i"],

    "windows-disk-encryption": ["21.2.h"],
    "macos-disk-encryption": ["21.2.h"],
    "android-storage-encryption": ["21.2.h"],
    "windows-realtime-antimalware": ["21.2.g"],
    "windows-firewall": ["21.2.g"],
    "macos-firewall": ["21.2.g"],
    "windows-password-required": ["21.2.i"],
    "macos-password-required": ["21.2.i"],
    "ios-passcode-required": ["21.2.i"],
    "android-password-required": ["21.2.i"],
    "windows-automatic-updates": ["21.2.e"],
    "windows-minimum-os-version": ["21.2.e"],
    "macos-minimum-os-version": ["21.2.e"],
    "ios-minimum-os-version": ["21.2.e"],
    "android-minimum-os-version": ["21.2.e"],
    "windows-secure-boot": ["21.2.g"],
    "windows-code-integrity": ["21.2.g"],
    "macos-system-integrity": ["21.2.g"],
    "windows-telemetry-minimized": [],
    "windows-cortana-disabled": [],
    "windows-microsoft-account-blocked": [],
    "ios-jailbreak-block": ["21.2.g"],
    "android-device-integrity": ["21.2.g"],
    "macos-gatekeeper": ["21.2.g"],
    "android-app-source-restriction": ["21.2.g"],
  },
};
