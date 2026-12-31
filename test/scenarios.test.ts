import { describe, expect, it } from "vitest";
import { DEMO_SCENARIOS } from "../src/cli/demo-scenarios.js";
import { evaluatePolicy, extractEffects, getPreset } from "../src/index.js";

const EXPECTED_RULES: Readonly<Record<string, readonly string[]>> = {
  "unlimited-usdc-approval": ["deny-unlimited-approval"],
  "eip7702-delegation-hijack": ["deny-eip7702-delegation"],
  "eip1967-proxy-upgrade": ["proxy-upgrade"],
  "bounded-usdc-transfer": [],
};

describe("built-in demo scenarios", () => {
  const policy = getPreset("strict-agent");

  it("matches expected verdicts and finding rule IDs for all 4 scenarios", () => {
    expect(DEMO_SCENARIOS).toHaveLength(4);
    for (const scenario of DEMO_SCENARIOS) {
      const effects = extractEffects(scenario.tx, scenario.simulation);
      const report = evaluatePolicy(scenario.tx, scenario.simulation, effects, policy);
      expect(report.decision, `Scenario ${scenario.id}`).toBe(scenario.expectedDecision);
      expect(
        report.findings.map((f) => f.rule),
        `Scenario ${scenario.id} findings`,
      ).toEqual(EXPECTED_RULES[scenario.id]);
    }
  });
});
