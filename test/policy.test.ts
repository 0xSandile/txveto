import { encodeAbiParameters, maxUint256, padHex, parseEther, parseGwei } from "viem";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_FOR_ALL_TOPIC,
  APPROVAL_TOPIC,
  EIP1967_ADMIN_SLOT,
  EIP1967_IMPLEMENTATION_SLOT,
  ERC1155_TRANSFER_SINGLE_TOPIC,
  ETH_SIMULATE_NATIVE_ADDRESS,
  evaluatePolicy,
  extractEffects,
  getPreset,
  loadPolicyFromYaml,
  PERMIT2_APPROVAL_TOPIC,
  POLICY_PRESETS,
  PolicyValidationError,
  PRESET_NAMES,
  renderPresetYaml,
  TRANSFER_TOPIC,
  ZERO_ADDRESS,
  ZERO_SLOT,
} from "../src/index.js";
import type { Address, SimulationResult, TxInput } from "../src/types.js";

const ALICE: Address = "0x1111111111111111111111111111111111111111";
const BOB: Address = "0x2222222222222222222222222222222222222222";
const SAFE: Address = "0x3333333333333333333333333333333333333333";
const TOKEN: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_CHECKSUM: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const DELEGATE: Address = "0xcccccccccccccccccccccccccccccccccccccccc";
const PERMIT2: Address = "0x000000000022d473030f116ddee9f6b43ac78ba3";

function okSim(overrides: Partial<SimulationResult> = {}): SimulationResult {
  return {
    ok: true,
    backend: "custom",
    capabilities: { callTrace: true, stateDiffs: true },
    callTrace: { type: "CALL", from: ALICE, to: TOKEN },
    logs: [],
    stateDiffs: [],
    ...overrides,
  };
}

describe("policy schema & loader", () => {
  it("parses valid YAML and normalizes addresses", () => {
    const policy = loadPolicyFromYaml(`
version: 1
name: custom
failOpen: false
rules:
  maxEthOut: "0.5"
  maxGasFeeEth: "0.02"
  watchedAccounts:
    - "${TOKEN_CHECKSUM}"
  allowedTargets:
    - "${TOKEN_CHECKSUM}"
  maxTokenOut:
    "${TOKEN_CHECKSUM}": "5000000"
`);

    expect(policy.rules.maxEthOut).toBe("0.5");
    expect(policy.rules.maxGasFeeEth).toBe("0.02");
    expect(policy.rules.watchedAccounts).toEqual([TOKEN]);
    expect(policy.rules.allowedTargets).toEqual([TOKEN]);
    expect(policy.rules.maxTokenOut?.[TOKEN]).toBe("5000000");
  });

  it("rejects unknown YAML keys loudly via strict schema", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  denyUnlimtedApproval: true
`),
    ).toThrow(PolicyValidationError);
  });

  it("rejects unknown top-level keys loudly", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
typoFlag: true
rules: {}
`),
    ).toThrow(PolicyValidationError);
  });

  it("rejects unknown rule IDs in severityOverrides", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  severityOverrides:
    proxy_upgrade: WARN
`),
    ).toThrow(PolicyValidationError);
  });

  it("rejects case-insensitive duplicate keys in maxTokenOut", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  maxTokenOut:
    "${TOKEN_CHECKSUM}": "100"
    "${TOKEN}": "999999999"
`),
    ).toThrow(PolicyValidationError);
  });

  it("rejects ETH decimals exceeding 18 decimal places and accepts exact wei precision", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  maxEthOut: "0.0000000000000000001"
`),
    ).toThrow(PolicyValidationError);

    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  maxGasFeeEth: "0.1234567890123456789"
`),
    ).toThrow(PolicyValidationError);

    const valid = loadPolicyFromYaml(`
version: 1
rules:
  maxEthOut: "0.000000000000000001"
  maxGasFeeEth: "1.123456789012345678"
`);
    expect(valid.rules.maxEthOut).toBe("0.000000000000000001");
    expect(valid.rules.maxGasFeeEth).toBe("1.123456789012345678");
  });

  it("rejects empty watchedAccounts array", () => {
    expect(() =>
      loadPolicyFromYaml(`
version: 1
rules:
  watchedAccounts: []
`),
    ).toThrow(PolicyValidationError);
  });

  it("deep-freezes POLICY_PRESETS and returns isolated clones from getPreset", () => {
    expect(Object.isFrozen(POLICY_PRESETS)).toBe(true);
    expect(Object.isFrozen(POLICY_PRESETS["strict-agent"])).toBe(true);
    expect(Object.isFrozen(POLICY_PRESETS["strict-agent"].rules)).toBe(true);

    const copy = getPreset("strict-agent");
    copy.failOpen = true;
    copy.rules.denyUnlimitedApproval = false;

    const fresh = getPreset("strict-agent");
    expect(fresh.failOpen).toBe(false);
    expect(fresh.rules.denyUnlimitedApproval).toBe(true);
  });

  it("round-trips renderPresetYaml through loadPolicyFromYaml for all presets", () => {
    for (const presetName of PRESET_NAMES) {
      const yaml = renderPresetYaml(presetName);
      const parsed = loadPolicyFromYaml(yaml);
      expect(parsed.name).toBe(presetName);
      expect(parsed.rules.allowPartialSimulation).toBe(false);
    }
  });
});

describe("evaluatePolicy", () => {
  it("fails closed when simulation fails by default and forbids downgrading simulation-failed when failOpen is false", () => {
    const tx: TxInput = { from: ALICE, to: BOB };
    const sim: SimulationResult = {
      ok: false,
      backend: "eth_simulateV1",
      error: "RPC timeout",
      logs: [],
      stateDiffs: [],
    };
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), getPreset("strict-agent"));
    expect(report.decision).toBe("BLOCK");
    expect(report.findings[0]?.rule).toBe("simulation-failed");

    const overridePolicy = loadPolicyFromYaml(`
version: 1
failOpen: false
rules:
  severityOverrides:
    simulation-failed: WARN
`);
    const overrideReport = evaluatePolicy(tx, sim, extractEffects(tx, sim), overridePolicy);
    expect(overrideReport.decision).toBe("BLOCK");
    expect(overrideReport.findings[0]?.severity).toBe("BLOCK");
  });

  it("downgrades failed simulation to WARN only when failOpen is true", () => {
    const policy = loadPolicyFromYaml("version: 1\nfailOpen: true\nrules: {}");
    const tx: TxInput = { from: ALICE, to: BOB };
    const sim: SimulationResult = {
      ok: false,
      backend: "eth_simulateV1",
      error: "RPC timeout",
      logs: [],
      stateDiffs: [],
    };
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("WARN");
  });

  it("blocks partial simulation backends unless allowPartialSimulation is true or no trace/stateDiff rules are active", () => {
    const tx: TxInput = { from: ALICE, to: BOB };
    const partialSim = okSim({
      backend: "eth_simulateV1",
      callTrace: undefined,
      capabilities: { callTrace: false, stateDiffs: false, nativeTransfers: true },
    });

    const blocked = evaluatePolicy(
      tx,
      partialSim,
      extractEffects(tx, partialSim),
      getPreset("strict-agent"),
    );
    expect(blocked.decision).toBe("BLOCK");
    expect(blocked.findings.map((f) => f.rule)).toContain("insufficient-simulation-coverage");

    const optInPolicy = loadPolicyFromYaml(`
version: 1
rules:
  allowPartialSimulation: true
`);
    const allowed = evaluatePolicy(tx, partialSim, extractEffects(tx, partialSim), optInPolicy);
    expect(allowed.decision).toBe("ALLOW");

    const logOnlyPolicy = loadPolicyFromYaml(`
version: 1
rules:
  allowPartialSimulation: false
  denyProxyUpgrade: false
  denyEip7702Delegation: false
  denyDelegateCall: false
  warnOnDelegateCall: false
  denySelfDestruct: false
`);
    const logOnlyReport = evaluatePolicy(
      tx,
      partialSim,
      extractEffects(tx, partialSim),
      logOnlyPolicy,
    );
    expect(logOnlyReport.decision).toBe("ALLOW");
  });

  it("blocks contract creation (tx.to null) under allowedTargets and enforces maxEthOut under eth_simulateV1", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  allowPartialSimulation: true
  maxEthOut: "0.1"
  allowedTargets:
    - "${TOKEN}"
`);
    const tx: TxInput = { from: ALICE, to: null, value: parseEther("5"), data: "0x6000" };
    const sim = okSim({
      backend: "eth_simulateV1",
      callTrace: undefined,
      capabilities: { callTrace: false, stateDiffs: false, nativeTransfers: true },
      logs: [
        {
          address: ETH_SIMULATE_NATIVE_ADDRESS,
          topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [parseEther("5")]),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("BLOCK");
    expect(report.findings.map((f) => f.rule)).toContain("allowed-targets");
    expect(report.findings.map((f) => f.rule)).toContain("max-eth-out");
  });

  it("treats explicit empty allowedTargets, allowedSpenders, and allowedDelegates as deny-all", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  allowedTargets: []
  allowedSpenders: []
  denyEip7702Delegation: false
  allowedDelegates: []
`);
    const tx: TxInput = {
      from: ALICE,
      to: TOKEN,
      authorizationList: [{ chainId: 1, address: DELEGATE, nonce: 1 }],
    };
    const sim = okSim({
      logs: [
        {
          address: TOKEN,
          topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [100n]),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("BLOCK");
    const rules = report.findings.map((f) => f.rule);
    expect(rules).toContain("allowed-targets");
    expect(rules).toContain("allowed-spenders");
    expect(rules).toContain("deny-eip7702-delegation");
  });

  it("enforces allowedTargets, deniedTargets, and allowedSpenders case-insensitively", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  allowedTargets:
    - "${TOKEN_CHECKSUM}"
  deniedTargets:
    - "${BOB}"
  allowedSpenders:
    - "${TOKEN_CHECKSUM}"
`);
    const tx: TxInput = { from: ALICE, to: TOKEN };
    const sim = okSim({
      logs: [
        {
          address: TOKEN,
          topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    const rules = report.findings.map((f) => f.rule);
    expect(rules).toContain("denied-target");
    expect(rules).toContain("allowed-spenders");
    expect(rules).toContain("deny-unlimited-approval");
    expect(rules).not.toContain("allowed-targets");
  });

  it("enforces maxEthOut, maxTokenOut across watchedAccounts and enforces maxGasFeeEth", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  watchedAccounts:
    - "${SAFE}"
  maxEthOut: "0.2"
  maxGasFeeEth: "0.01"
  maxTokenOut:
    "${TOKEN}": "100"
`);
    const tx: TxInput = {
      from: ALICE,
      to: SAFE,
      gas: 500_000n,
      maxFeePerGas: parseGwei("50"), // 0.025 ETH > 0.01 ETH
    };
    const sim = okSim({
      callTrace: {
        type: "CALL",
        from: ALICE,
        to: SAFE,
        value: 0n,
        calls: [{ type: "CALL", from: SAFE, to: BOB, value: parseEther("0.5") }],
      },
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, padHex(SAFE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [150n]),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("BLOCK");
    const rules = report.findings.map((f) => f.rule);
    expect(rules).toContain("max-eth-out");
    expect(rules).toContain("max-token-out");
    expect(rules).toContain("max-gas-fee-eth");

    const legacyTx: TxInput = {
      from: ALICE,
      to: SAFE,
      gas: 21_000n,
      gasPrice: parseGwei("10"), // 0.00021 ETH <= 0.01 ETH
    };
    const legacyReport = evaluatePolicy(
      legacyTx,
      okSim(),
      extractEffects(legacyTx, okSim()),
      policy,
    );
    expect(legacyReport.decision).toBe("ALLOW");
  });

  it("enforces deniedTargets across ERC-20/721/1155 recipients, native transfers, EIP-7702 delegates, and SELFDESTRUCT beneficiaries without duplicates", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  denyEip7702Delegation: false
  denySelfDestruct: false
  deniedTargets:
    - "${BOB}"
`);

    const erc20Sim = okSim({
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [10n]),
        },
      ],
    });
    expect(
      evaluatePolicy(
        { from: ALICE, to: TOKEN },
        erc20Sim,
        extractEffects({ from: ALICE, to: TOKEN }, erc20Sim),
        policy,
      ).decision,
    ).toBe("BLOCK");

    const erc721Sim = okSim({
      logs: [
        {
          address: TOKEN,
          topics: [
            TRANSFER_TOPIC,
            padHex(ALICE, { size: 32 }),
            padHex(BOB, { size: 32 }),
            padHex("0x01", { size: 32 }),
          ],
          data: "0x",
        },
      ],
    });
    expect(
      evaluatePolicy(
        { from: ALICE, to: TOKEN },
        erc721Sim,
        extractEffects({ from: ALICE, to: TOKEN }, erc721Sim),
        policy,
      ).decision,
    ).toBe("BLOCK");

    const erc1155Sim = okSim({
      logs: [
        {
          address: TOKEN,
          topics: [
            ERC1155_TRANSFER_SINGLE_TOPIC,
            padHex(ALICE, { size: 32 }),
            padHex(ALICE, { size: 32 }),
            padHex(BOB, { size: 32 }),
          ],
          data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 5n]),
        },
      ],
    });
    expect(
      evaluatePolicy(
        { from: ALICE, to: TOKEN },
        erc1155Sim,
        extractEffects({ from: ALICE, to: TOKEN }, erc1155Sim),
        policy,
      ).decision,
    ).toBe("BLOCK");

    const eip7702Tx: TxInput = {
      from: ALICE,
      to: ALICE,
      authorizationList: [{ chainId: 1, address: BOB, nonce: 1 }],
    };
    expect(
      evaluatePolicy(eip7702Tx, okSim(), extractEffects(eip7702Tx, okSim()), policy).decision,
    ).toBe("BLOCK");

    const sdSim = okSim({
      callTrace: {
        type: "CALL",
        from: ALICE,
        to: TOKEN,
        calls: [{ type: "SELFDESTRUCT", from: TOKEN, to: BOB }],
      },
    });
    expect(
      evaluatePolicy(
        { from: ALICE, to: TOKEN },
        sdSim,
        extractEffects({ from: ALICE, to: TOKEN }, sdSim),
        policy,
      ).decision,
    ).toBe("BLOCK");

    // Checksummed touchedContracts matching tx.to does not emit duplicate denied-target finding
    const dupPolicy = loadPolicyFromYaml(`
version: 1
rules:
  deniedTargets:
    - "${TOKEN_CHECKSUM}"
`);
    const dupReport = evaluatePolicy(
      { from: ALICE, to: TOKEN_CHECKSUM },
      okSim(),
      {
        reverted: false,
        nativeTransfers: [],
        erc20Transfers: [],
        erc721Transfers: [],
        erc1155Transfers: [],
        approvals: [],
        proxySlotChanges: [],
        eip7702Delegations: [],
        delegateCalls: [],
        selfDestructs: [],
        touchedContracts: [TOKEN_CHECKSUM],
      },
      dupPolicy,
    );
    expect(dupReport.findings.filter((f) => f.rule === "denied-target")).toHaveLength(1);
  });

  it("exempts ERC-721 zero-address revocations from allowedSpenders and all revocations from deniedTargets", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  allowedSpenders:
    - "${TOKEN}"
  deniedTargets:
    - "${BOB}"
`);
    const tx: TxInput = { from: ALICE, to: TOKEN };
    const sim = okSim({
      logs: [
        // ERC-721 revoke / transfer clear
        {
          address: TOKEN,
          topics: [
            APPROVAL_TOPIC,
            padHex(ALICE, { size: 32 }),
            padHex(ZERO_ADDRESS, { size: 32 }),
            padHex("0x01", { size: 32 }),
          ],
          data: "0x",
        },
        // ERC-20 revoke to denied spender
        {
          address: TOKEN,
          topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [0n]),
        },
        // ApprovalForAll revoke to denied operator
        {
          address: TOKEN,
          topics: [APPROVAL_FOR_ALL_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
          data: encodeAbiParameters([{ type: "bool" }], [false]),
        },
        // Permit2 revoke to denied spender
        {
          address: PERMIT2,
          topics: [
            PERMIT2_APPROVAL_TOPIC,
            padHex(ALICE, { size: 32 }),
            padHex(TOKEN, { size: 32 }),
            padHex(BOB, { size: 32 }),
          ],
          data: encodeAbiParameters([{ type: "uint160" }, { type: "uint48" }], [0n, 0]),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("ALLOW");
  });

  it("blocks unlimited Permit2 approvals and enforces allowedSpenders on bounded Permit2 approvals", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  denyUnlimitedApproval: true
  allowedSpenders:
    - "${TOKEN}"
`);
    const tx: TxInput = { from: ALICE, to: PERMIT2 };
    const sim = okSim({
      logs: [
        {
          address: PERMIT2,
          topics: [
            PERMIT2_APPROVAL_TOPIC,
            padHex(ALICE, { size: 32 }),
            padHex(TOKEN, { size: 32 }),
            padHex(BOB, { size: 32 }),
          ],
          data: encodeAbiParameters(
            [{ type: "uint160" }, { type: "uint48" }],
            [(1n << 160n) - 1n, 1_900_000_000],
          ),
        },
      ],
    });
    const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), policy);
    expect(report.decision).toBe("BLOCK");
    expect(report.findings.map((f) => f.rule)).toContain("deny-unlimited-approval");
    expect(report.findings.map((f) => f.rule)).toContain("allowed-spenders");
  });

  it("enforces allowedDelegates even when denyEip7702Delegation is false", () => {
    const policy = loadPolicyFromYaml(`
version: 1
rules:
  denyEip7702Delegation: false
  allowedDelegates:
    - "${DELEGATE}"
`);
    const allowedTx: TxInput = {
      from: ALICE,
      to: ALICE,
      authorizationList: [{ chainId: 1, address: DELEGATE, nonce: 1 }],
    };
    expect(
      evaluatePolicy(allowedTx, okSim(), extractEffects(allowedTx, okSim()), policy).decision,
    ).toBe("ALLOW");

    const blockedTx: TxInput = {
      from: ALICE,
      to: ALICE,
      authorizationList: [{ chainId: 1, address: BOB, nonce: 1 }],
    };
    const blockedReport = evaluatePolicy(
      blockedTx,
      okSim(),
      extractEffects(blockedTx, okSim()),
      policy,
    );
    expect(blockedReport.decision).toBe("BLOCK");
    expect(blockedReport.findings.map((f) => f.rule)).toContain("deny-eip7702-delegation");
  });

  it("applies delegate-call severityOverrides consistently with proxy-upgrade and deduplicates findings", () => {
    const tx: TxInput = { from: ALICE, to: TOKEN };
    const sim = okSim({
      callTrace: {
        type: "CALL",
        from: ALICE,
        to: TOKEN,
        calls: [
          { type: "DELEGATECALL", from: TOKEN, to: DELEGATE },
          { type: "CALLCODE", from: TOKEN, to: DELEGATE },
        ],
      },
    });
    const effects = extractEffects(tx, sim);

    // Override BLOCK activates even when denyDelegateCall & warnOnDelegateCall are both false
    const activateBlockPolicy = loadPolicyFromYaml(`
version: 1
rules:
  denyDelegateCall: false
  warnOnDelegateCall: false
  severityOverrides:
    delegate-call: BLOCK
`);
    const blockReport = evaluatePolicy(tx, sim, effects, activateBlockPolicy);
    expect(blockReport.decision).toBe("BLOCK");
    expect(blockReport.findings).toHaveLength(1);
    expect(blockReport.findings[0]?.message).toContain("denied by policy");
    expect(blockReport.findings[0]?.message).toContain("DELEGATECALL/CALLCODE");

    // Override WARN on denyDelegateCall: true deduplicates and uses WARN wording
    const downgradeWarnPolicy = loadPolicyFromYaml(`
version: 1
rules:
  denyDelegateCall: true
  severityOverrides:
    delegate-call: WARN
`);
    const warnReport = evaluatePolicy(tx, sim, effects, downgradeWarnPolicy);
    expect(warnReport.decision).toBe("WARN");
    expect(warnReport.findings).toHaveLength(1);
    expect(warnReport.findings[0]?.message).not.toContain("denied by policy");
  });

  it("warns on proxy upgrades under multisig preset and blocks real EIP-1967 admin slot under strict-agent", () => {
    const tx: TxInput = { from: ALICE, to: TOKEN };
    const sim = okSim({
      stateDiffs: [
        {
          address: TOKEN,
          storageDiffs: [
            {
              slot: EIP1967_IMPLEMENTATION_SLOT,
              pre: ZERO_SLOT,
              post: padHex(BOB, { size: 32 }),
            },
            {
              slot: EIP1967_ADMIN_SLOT,
              pre: ZERO_SLOT,
              post: padHex(BOB, { size: 32 }),
            },
          ],
        },
      ],
    });
    const effects = extractEffects(tx, sim);
    expect(effects.proxySlotChanges.map((c) => c.slotName)).toEqual(["implementation", "admin"]);
    expect(evaluatePolicy(tx, sim, effects, getPreset("strict-agent")).decision).toBe("BLOCK");
    expect(evaluatePolicy(tx, sim, effects, getPreset("multisig")).decision).toBe("WARN");
    expect(evaluatePolicy(tx, sim, effects, getPreset("ci-deploy")).decision).toBe("WARN");
  });
});
