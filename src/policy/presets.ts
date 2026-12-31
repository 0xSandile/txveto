import { type PolicyConfig, policySchema } from "./schema.js";

export type PresetName = "strict-agent" | "multisig" | "ci-deploy";

export const PRESET_NAMES: readonly PresetName[] = ["strict-agent", "multisig", "ci-deploy"];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

export const POLICY_PRESETS: Readonly<Record<PresetName, PolicyConfig>> = deepFreeze({
  "strict-agent": policySchema.parse({
    version: 1,
    name: "strict-agent",
    failOpen: false,
    rules: {
      allowRevert: false,
      allowPartialSimulation: false,
      maxEthOut: "0.1",
      denyUnlimitedApproval: true,
      denyApprovalForAll: true,
      denyProxyUpgrade: true,
      denyEip7702Delegation: true,
      denyDelegateCall: false,
      warnOnDelegateCall: true,
      denySelfDestruct: true,
    },
  }),
  multisig: policySchema.parse({
    version: 1,
    name: "multisig",
    failOpen: false,
    rules: {
      allowRevert: false,
      allowPartialSimulation: false,
      denyUnlimitedApproval: true,
      denyApprovalForAll: true,
      denyProxyUpgrade: false,
      denyEip7702Delegation: true,
      denyDelegateCall: false,
      warnOnDelegateCall: true,
      denySelfDestruct: true,
      severityOverrides: {
        "proxy-upgrade": "WARN",
      },
    },
  }),
  "ci-deploy": policySchema.parse({
    version: 1,
    name: "ci-deploy",
    failOpen: false,
    rules: {
      allowRevert: false,
      allowPartialSimulation: false,
      denyUnlimitedApproval: false,
      denyApprovalForAll: false,
      denyProxyUpgrade: false,
      denyEip7702Delegation: true,
      denyDelegateCall: false,
      warnOnDelegateCall: false,
      denySelfDestruct: true,
      severityOverrides: {
        "proxy-upgrade": "WARN",
      },
    },
  }),
});

export function isPresetName(value: string): value is PresetName {
  return PRESET_NAMES.includes(value as PresetName);
}

export function getPreset(name: PresetName): PolicyConfig {
  return structuredClone(POLICY_PRESETS[name]);
}
