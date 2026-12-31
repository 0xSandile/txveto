import { extractEffects } from "../extractor/index.js";
import { validEvidence } from "../simulator/evidence.js";
import type {
  PolicyFinding,
  RuleCheck,
  Simulator,
  TransactionEffects,
  TxInput,
  VetoReport,
} from "../types.js";
import { checkLimits, computeDecision, evaluatePolicy } from "./evaluator.js";
import type { PolicyConfig } from "./schema.js";

function mergeEffects(children: VetoReport[]): TransactionEffects {
  const effects = children.map((c) => c.effects);
  return {
    reverted: effects.some((e) => e.reverted),
    nativeTransfers: effects.flatMap((e) => e.nativeTransfers),
    erc20Transfers: effects.flatMap((e) => e.erc20Transfers),
    erc721Transfers: effects.flatMap((e) => e.erc721Transfers),
    erc1155Transfers: effects.flatMap((e) => e.erc1155Transfers),
    approvals: effects.flatMap((e) => e.approvals),
    proxySlotChanges: effects.flatMap((e) => e.proxySlotChanges),
    eip7702Delegations: effects.flatMap((e) => e.eip7702Delegations),
    delegateCalls: effects.flatMap((e) => e.delegateCalls),
    selfDestructs: effects.flatMap((e) => e.selfDestructs),
    touchedContracts: [...new Set(effects.flatMap((e) => e.touchedContracts))],
  };
}

// A list of independent simulate() calls cannot model a stateful wallet execution.
export async function inspectGroup(
  calls: TxInput[],
  simulator: Simulator,
  policy: PolicyConfig,
  signal?: AbortSignal,
): Promise<VetoReport | undefined> {
  if (!simulator.simulateCalls) return;
  const results = await simulator.simulateCalls(calls, signal);
  const first = results[0];
  const sender = calls[0]?.from;
  if (
    !sender ||
    !first ||
    results.length !== calls.length ||
    first.chainId === undefined ||
    first.blockNumber === undefined
  )
    return;
  const children: VetoReport[] = [];
  for (const [index, tx] of calls.entries()) {
    const sim = results[index];
    if (
      !sim?.ok ||
      !validEvidence(tx, sim) ||
      sim.chainId !== first.chainId ||
      sim.blockNumber !== first.blockNumber ||
      (tx.chainId !== undefined && tx.chainId !== sim.chainId)
    )
      return;
    children.push(evaluatePolicy(tx, sim, extractEffects(tx, sim), policy));
  }
  const tx: TxInput = { from: sender, chainId: first.chainId };
  const effects = mergeEffects(children);
  const maxExecutionFeeWei = children.every((c) => c.maxExecutionFeeWei !== undefined)
    ? children.reduce((sum, c) => sum + (c.maxExecutionFeeWei ?? 0n), 0n)
    : undefined;
  const limits = new Set(["max-eth-out", "max-token-out", "max-gas-fee-eth"]);
  const findings: PolicyFinding[] = [];
  const checks: RuleCheck[] = [];
  const combined = new Map<string, RuleCheck>();
  for (const [index, child] of children.entries()) {
    for (const finding of child.findings) {
      if (!limits.has(finding.rule))
        findings.push({
          ...finding,
          message: `Call ${index + 1}: ${finding.message}`,
          details: { ...finding.details, callIndex: index },
        });
    }
    for (const check of child.checks) {
      if (limits.has(check.rule)) {
        if (check.missing || !combined.has(check.rule)) combined.set(check.rule, check);
      } else checks.push({ ...check, rule: `calls[${index}].${check.rule}` });
    }
  }
  checkLimits(tx, effects, policy, maxExecutionFeeWei, ["gas and fee per call"], findings);
  for (const check of combined.values()) {
    checks.push({
      ...check,
      status:
        findings.find((f) => f.rule === check.rule)?.severity ??
        (check.missing ? "incomplete" : "passed"),
    });
  }
  return {
    schemaVersion: 2,
    policyName: policy.name ?? "custom",
    tx,
    calls,
    children,
    checks,
    findings,
    effects,
    maxExecutionFeeWei,
    simulation: {
      ok: true,
      backend: simulator.name,
      chainId: first.chainId,
      blockNumber: first.blockNumber,
      logs: results.flatMap((r) => r.logs),
      stateDiffs: results.flatMap((r) => r.stateDiffs),
    },
    coverage: children.every((c) => c.coverage === "complete") ? "complete" : "partial",
    decision: computeDecision(findings),
    evaluatedAt: new Date().toISOString(),
  };
}
