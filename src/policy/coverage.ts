import type { PolicyFinding, RuleCheck, SimulationResult, TxInput } from "../types.js";
import type { PolicyRuleId, PolicyRules } from "./schema.js";

export function planChecks(tx: TxInput, sim: SimulationResult, rules: PolicyRules) {
  const proxySeverity = rules.denyProxyUpgrade
    ? "BLOCK"
    : rules.severityOverrides?.["proxy-upgrade"];
  const delegateCallSeverity = rules.denyDelegateCall
    ? "BLOCK"
    : rules.warnOnDelegateCall
      ? "WARN"
      : rules.severityOverrides?.["delegate-call"];
  const eip7702RuleActive = rules.denyEip7702Delegation || rules.allowedDelegates !== undefined;
  const plan = new Map<string, string[]>();
  function add(
    rule: PolicyRuleId,
    active: boolean,
    evidence?: "callTrace" | "stateDiffs" | "simulation",
  ) {
    if (!active) return;
    const missing: string[] = [];
    if (evidence && !sim.ok) missing.push("simulation");
    else if (evidence === "callTrace" && (sim.capabilities?.callTrace !== true || !sim.callTrace))
      missing.push("callTrace");
    else if (
      evidence === "stateDiffs" &&
      (sim.capabilities?.stateDiffs !== true || !Array.isArray(sim.stateDiffs))
    )
      missing.push("stateDiffs");
    plan.set(rule, missing);
  }
  add("simulation-failed", true);
  add("tx-reverted", !rules.allowRevert, "simulation");
  add("allowed-targets", rules.allowedTargets !== undefined);
  add("denied-target", !!rules.deniedTargets?.length, "callTrace");
  add(
    "max-eth-out",
    rules.maxEthOut !== undefined,
    sim.backend === "eth_simulateV1" ? "simulation" : "callTrace",
  );
  add("max-token-out", !!rules.maxTokenOut, "simulation");
  add("deny-unlimited-approval", rules.denyUnlimitedApproval, "simulation");
  add("deny-approval-for-all", rules.denyApprovalForAll, "simulation");
  add("allowed-spenders", rules.allowedSpenders !== undefined, "simulation");
  add("proxy-upgrade", !!proxySeverity, "stateDiffs");
  add("deny-eip7702-delegation", eip7702RuleActive, "stateDiffs");
  add("delegate-call", !!delegateCallSeverity, "callTrace");
  add("deny-self-destruct", rules.denySelfDestruct, "callTrace");
  const missingFees: string[] = [];
  if (rules.maxGasFeeEth !== undefined) {
    if (tx.gas === undefined) missingFees.push("gas");
    if (tx.maxFeePerGas === undefined && tx.gasPrice === undefined)
      missingFees.push("maxFeePerGas or gasPrice");
    plan.set("max-gas-fee-eth", missingFees);
  }
  const affectedRules = [...plan.keys()].filter((rule) => plan.get(rule)?.length);
  const missingCapabilities = [...new Set([...plan.values()].flat())];
  function summarize(findings: readonly PolicyFinding[]): RuleCheck[] {
    for (const f of findings) if (!plan.has(f.rule)) plan.set(f.rule, []);
    return [...plan].map(([rule, missing]) => {
      const finding = findings.find((f) => f.rule === rule);
      return {
        rule,
        status: finding?.severity ?? (missing.length ? "incomplete" : "passed"),
        ...(missing.length ? { missing } : {}),
      };
    });
  }
  return {
    proxySeverity,
    delegateCallSeverity,
    eip7702RuleActive,
    affectedRules,
    missingCapabilities,
    missingFees,
    summarize,
  };
}
