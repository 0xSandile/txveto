import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  loadPolicyFromFile,
  loadPolicyFromYaml,
  PRESET_NAMES,
  renderPresetYaml,
} from "../src/index.js";
import type { VetoReport } from "../src/types.js";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.resolve(ROOT_DIR, "dist");

describe("examples & preset YAML validation", () => {
  it("parses examples/agent-strict.policy.yaml and examples/multisig.policy.yaml cleanly", async () => {
    const agentStrict = await loadPolicyFromFile(
      path.join(ROOT_DIR, "examples/agent-strict.policy.yaml"),
    );
    expect(agentStrict.version).toBe(1);
    expect(agentStrict.name).toBe("strict-agent");
    expect(agentStrict.failOpen).toBe(false);
    expect(agentStrict.rules.maxEthOut).toBe("0.1");
    expect(agentStrict.rules.denyProxyUpgrade).toBe(true);

    const multisig = await loadPolicyFromFile(path.join(ROOT_DIR, "examples/multisig.policy.yaml"));
    expect(multisig.version).toBe(1);
    expect(multisig.name).toBe("multisig");
    expect(multisig.failOpen).toBe(false);
    expect(multisig.rules.denyProxyUpgrade).toBe(false);
    expect(multisig.rules.severityOverrides?.["proxy-upgrade"]).toBe("WARN");
  });

  it("validates the treasury example and its exact limits", async () => {
    const policy = await loadPolicyFromFile(path.join(ROOT_DIR, "examples/safe.policy.yaml"));
    expect(policy.rules.watchedAccounts).toEqual(["0x3333333333333333333333333333333333333333"]);
    expect(policy.rules.maxGasFeeEth).toBe("0.02");
    expect(policy.rules.maxEthOut).toBe("0.5");
  });

  it("round-trips renderPresetYaml for all built-in presets through strict schema", () => {
    for (const presetName of PRESET_NAMES) {
      const yaml = renderPresetYaml(presetName);
      const parsed = loadPolicyFromYaml(yaml);
      expect(parsed.version).toBe(1);
      expect(parsed.name).toBe(presetName);
      expect(parsed.failOpen).toBe(false);
    }
  });
});

describe.runIf(existsSync(DIST_DIR) || Boolean(process.env.CI))(
  "built dist/ packaging & cross-entrypoint class identity",
  () => {
    it("shares identical TxVetoBlockedError and PolicyValidationError constructors across dist entrypoints", async () => {
      const distIndex = path.join(DIST_DIR, "index.js");
      const distViem = path.join(DIST_DIR, "viem/index.js");
      const distProxy = path.join(DIST_DIR, "proxy/index.js");

      expect(existsSync(distIndex), "Expected dist/index.js").toBe(true);
      expect(existsSync(distViem), "Expected dist/viem/index.js").toBe(true);
      expect(existsSync(distProxy), "Expected dist/proxy/index.js").toBe(true);

      const rootMod = (await import(
        pathToFileURL(distIndex).href
      )) as typeof import("../src/index.js");
      const viemMod = (await import(pathToFileURL(distViem).href)) as Record<string, unknown>;
      const proxyMod = (await import(pathToFileURL(distProxy).href)) as {
        startProxyServer: (opts: { upstreamRpcUrl: string; policy: unknown }) => Promise<unknown>;
      };

      // C1 regression check: withTxVeto must be removed from txveto/viem
      expect("withTxVeto" in viemMod).toBe(false);

      // H1: TxVetoBlockedError must be identical across txveto and txveto/viem
      const ViemBlockedError = viemMod.TxVetoBlockedError as typeof rootMod.TxVetoBlockedError;
      expect(rootMod.TxVetoBlockedError).toBe(ViemBlockedError);

      const dummyReport: VetoReport = {
        schemaVersion: 2,
        policyName: "test",
        coverage: "complete",
        checks: [],
        decision: "BLOCK",
        tx: { from: "0x1111111111111111111111111111111111111111" },
        simulation: { ok: false, backend: "custom", error: "blocked", logs: [], stateDiffs: [] },
        effects: {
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
          touchedContracts: [],
        },
        findings: [{ rule: "simulation-failed", severity: "BLOCK", message: "blocked" }],
        evaluatedAt: "2026-12-31T00:00:00.000Z",
      };
      const viemErr = new ViemBlockedError(dummyReport);
      expect(viemErr instanceof rootMod.TxVetoBlockedError).toBe(true);
      expect(viemErr instanceof ViemBlockedError).toBe(true);

      // H1: PolicyValidationError thrown by txveto/proxy and txveto/viem must match instanceof root
      let proxyErr: unknown;
      try {
        await proxyMod.startProxyServer({
          upstreamRpcUrl: "http://127.0.0.1:1",
          policy: { version: 2, rules: {} },
        });
      } catch (err) {
        proxyErr = err;
      }
      expect(proxyErr).toBeInstanceOf(rootMod.PolicyValidationError);

      const inspectRpcWriteMethod = viemMod.inspectRpcWriteMethod as (
        method: string,
        params: unknown,
        options: { simulator: unknown; policy: unknown },
      ) => Promise<unknown>;
      let viemPolicyErr: unknown;
      try {
        await inspectRpcWriteMethod(
          "eth_sendTransaction",
          [{ from: "0x1111111111111111111111111111111111111111" }],
          {
            simulator: { name: "custom", simulate: async () => dummyReport.simulation },
            policy: { version: 2, rules: {} },
          },
        );
      } catch (err) {
        viemPolicyErr = err;
      }
      expect(viemPolicyErr).toBeInstanceOf(rootMod.PolicyValidationError);
    });
  },
);
