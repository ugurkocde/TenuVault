import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPLIANCE_DETECTOR_VERSION } from "../src/shared/compliance/detector-version";

// Prior fingerprint entries are immutable. Adding a new version entry is the only allowed table change.
const fingerprints: Record<number, string> = {
  2: "f22c2916e8549627242224115b3bb5f810a52c3d70a7632813beda89c416ac27",
  3: "43d185f62238cafbe477637cf408ad5864adc56227f3141737be6162a6e99a29",
  4: "05cdbc32a1d40eed6fa8e8427cd0479ad6cebddcb0fdcca8fa313d00262c6c36",
  5: "12276622cd7d852a5e446343d4a31868ca2292fc8158e2a765b2eb9d21536a3a",
  6: "1015193732c5102c30d13a09b553a69f5c413e5cda613dd10e9c48da6a69e3ba",
  7: "e4eadd27736e472e60efff37e9c853a20c45c0b471c20788f5fbeb27e0917232",
  8: "6006d7661f7f6ca885a134bc7212cd52885f2f217be78432944c50283577aa1b",
  9: "85c5e9f1067565d33f17aa2393ec3b4f5a6c2b5a48867a9327521257f6306c2c",
  10: "d2edf7d1f8c1fc36389f146205bc0049cbc9141da17ab39d4f5c1975fce4b72d",
  11: "6ba3cc364e73dc5f3a272af77ec735202a06f6d0b826c2d5b9d846cea81734d4",
  12: "3f46f95c6075b36da9b21cc4c77aeab24587339430eefd84b6f294e71eb446c5",
};
const detectorFiles = [
  "src/main/features/scores/formula.ts",
  "src/shared/compliance/framework-summary.ts",
  "src/shared/compliance/engine.ts",
  "src/shared/compliance/session-lock.ts",
  "src/shared/compliance/native.ts",
  "src/shared/compliance/policy-checks.ts",
  "src/shared/compliance/policy-check-observation.ts",
  "src/shared/compliance/assignments.ts",
  "src/shared/compliance/coverage.ts",
  "src/shared/compliance/check-results.ts",
  "src/shared/compliance/applocker.ts",
  "src/shared/compliance/oma-uri.ts",
  "src/main/frameworks/collector.ts",
];

describe("detector version contract", () => {
  it("preserves every known previous fingerprint", () => {
    const previousFingerprints: Record<number, string> = { 2: "f22c2916e8549627242224115b3bb5f810a52c3d70a7632813beda89c416ac27", 3: "43d185f62238cafbe477637cf408ad5864adc56227f3141737be6162a6e99a29" };
    for (const [version, fingerprint] of Object.entries(previousFingerprints))
      expect(fingerprints[Number(version)], `Detector version ${version} fingerprint is immutable.`).toBe(fingerprint);
  });

  it("requires a version bump when the detector source changes", () => {
    const source = detectorFiles.map(file => `${file}\n${readFileSync(file, "utf8").replace(/\r\n/g, "\n")}`).join("\n");
    const fingerprint = createHash("sha256").update(source).digest("hex");
    expect(fingerprint, "Increment COMPLIANCE_DETECTOR_VERSION and add its fingerprint when detector logic changes.").toBe(fingerprints[COMPLIANCE_DETECTOR_VERSION]);
  });
});
