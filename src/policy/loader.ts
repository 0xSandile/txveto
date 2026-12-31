import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { getPreset, isPresetName, type PresetName } from "./presets.js";
import { type PolicyConfig, policySchema } from "./schema.js";

export class PolicyValidationError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    super(message);
    this.name = "PolicyValidationError";
    this.issues = issues;
  }
}

export function parsePolicyObject(raw: unknown): PolicyConfig {
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    });
    throw new PolicyValidationError(
      `Invalid txveto policy:\n${issues.map((i) => `  - ${i}`).join("\n")}`,
      issues,
    );
  }
  return parsed.data;
}

export function loadPolicyFromYaml(yamlText: string): PolicyConfig {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new PolicyValidationError(
      `Failed to parse policy YAML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PolicyValidationError("Policy YAML must be a mapping/object at the top level");
  }
  return parsePolicyObject(raw);
}

export async function loadPolicyFromFile(filePath: string): Promise<PolicyConfig> {
  const text = await readFile(filePath, "utf8");
  return loadPolicyFromYaml(text);
}

export async function resolvePolicy(
  input: PolicyConfig | PresetName | string,
): Promise<PolicyConfig> {
  if (typeof input !== "string") {
    return parsePolicyObject(input);
  }
  if (isPresetName(input)) {
    return getPreset(input);
  }
  return await loadPolicyFromFile(input);
}

export function renderPresetYaml(name: PresetName): string {
  const preset = getPreset(name);
  const lines = [
    "# txveto declarative transaction policy",
    "# Unknown keys fail validation loudly (fail-closed).",
    "version: 1",
    `name: ${preset.name ?? name}`,
    `failOpen: ${preset.failOpen}`,
    "rules:",
    `  allowRevert: ${preset.rules.allowRevert}`,
    `  # Set true to allow backends without callTrace/stateDiffs (e.g. eth_simulateV1) to evaluate partial rules:`,
    `  allowPartialSimulation: ${preset.rules.allowPartialSimulation}`,
  ];
  if (preset.rules.maxEthOut !== undefined) {
    lines.push(`  maxEthOut: "${preset.rules.maxEthOut}"`);
  }
  lines.push(
    `  denyUnlimitedApproval: ${preset.rules.denyUnlimitedApproval}`,
    `  denyApprovalForAll: ${preset.rules.denyApprovalForAll}`,
    `  denyProxyUpgrade: ${preset.rules.denyProxyUpgrade}`,
    `  denyEip7702Delegation: ${preset.rules.denyEip7702Delegation}`,
    `  denyDelegateCall: ${preset.rules.denyDelegateCall}`,
    `  warnOnDelegateCall: ${preset.rules.warnOnDelegateCall}`,
    `  denySelfDestruct: ${preset.rules.denySelfDestruct}`,
  );
  if (preset.rules.severityOverrides) {
    lines.push("  severityOverrides:");
    for (const [rule, severity] of Object.entries(preset.rules.severityOverrides)) {
      lines.push(`    ${rule}: ${severity}`);
    }
  }
  lines.push(
    "  # Optional smart-account / multisig addresses to monitor for maxEthOut & maxTokenOut (defaults to [tx.from]):",
    "  # watchedAccounts:",
    '  #   - "0x..."',
    "  # Optional cap on maximum gas fee (gas * (maxFeePerGas ?? gasPrice)) in ETH:",
    '  # maxGasFeeEth: "0.05"',
    "  # Optional allow/deny lists (addresses are compared case-insensitively).",
    "  # WARNING: An explicit empty allowlist ([]) DENIES ALL entries; omit the key to leave unrestricted.",
    "  # allowedTargets:",
    '  #   - "0x..."',
    "  # deniedTargets:",
    '  #   - "0x..."',
    "  # allowedSpenders:",
    '  #   - "0x..."',
    "  # allowedDelegates:",
    '  #   - "0x..."',
    "  # maxTokenOut:",
    '  #   "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "100000000"  # 100 USDC (6 decimals)',
    "",
  );
  return lines.join("\n");
}
