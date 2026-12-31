import { formatEther, parseEther } from "viem";
import { ZERO_ADDRESS } from "../constants.js";
import { extractEffects } from "../extractor/index.js";
import { validateContext } from "../transaction.js";
import type {
  PolicyAction,
  PolicyFinding,
  RuleSeverity,
  SimulationResult,
  TransactionEffects,
  TxInput,
  VetoReport,
} from "../types.js";
import { planChecks } from "./coverage.js";
import type { PolicyConfig, PolicyRuleId } from "./schema.js";
import { checkTargets, isApprovalRevocation } from "./targets.js";

function lc(addr: string): string {
  return addr.toLowerCase();
}

function getSeverity(
  policy: PolicyConfig,
  rule: PolicyRuleId,
  defaultSeverity: RuleSeverity,
): RuleSeverity {
  if (rule === "simulation-failed" && !policy.failOpen) {
    return "BLOCK";
  }
  return policy.rules.severityOverrides?.[rule] ?? defaultSeverity;
}

export function computeDecision(findings: readonly PolicyFinding[]): PolicyAction {
  if (findings.some((f) => f.severity === "BLOCK")) return "BLOCK";
  if (findings.some((f) => f.severity === "WARN")) return "WARN";
  return "ALLOW";
}

function executionFee(tx: TxInput) {
  const price = tx.maxFeePerGas ?? tx.gasPrice;
  return tx.gas !== undefined && price !== undefined ? tx.gas * price : undefined;
}

export function checkLimits(
  tx: TxInput,
  effects: TransactionEffects,
  policy: PolicyConfig,
  maxGasFeeWei: bigint | undefined,
  missingFees: string[],
  findings: PolicyFinding[],
) {
  const { rules } = policy;
  function push(
    rule: PolicyRuleId,
    severity: RuleSeverity,
    message: string,
    details: Record<string, unknown>,
  ) {
    findings.push({ rule, severity: getSeverity(policy, rule, severity), message, details });
  }
  const watchedAccounts = new Set(
    (rules.watchedAccounts && rules.watchedAccounts.length > 0
      ? rules.watchedAccounts
      : [tx.from]
    ).map(lc),
  );

  // Max ETH outflow from watched accounts (defaults to [tx.from])
  if (rules.maxEthOut !== undefined) {
    const limitWei = parseEther(rules.maxEthOut);
    const totalOutWei = effects.nativeTransfers
      .filter((t) => watchedAccounts.has(lc(t.from)))
      .reduce((acc, t) => acc + t.value, 0n);

    if (totalOutWei > limitWei) {
      push(
        "max-eth-out",
        "BLOCK",
        `ETH outflow ${formatEther(totalOutWei)} ETH exceeds policy limit of ${rules.maxEthOut} ETH`,
        {
          outflowWei: totalOutWei.toString(),
          limitWei: limitWei.toString(),
        },
      );
    }
  }

  // Max gas fee cap (gas * (maxFeePerGas ?? gasPrice))
  if (rules.maxGasFeeEth !== undefined) {
    if (maxGasFeeWei === undefined) {
      push(
        "max-gas-fee-eth",
        "BLOCK",
        missingFees.length
          ? `Cannot establish maximum execution fee. Supply ${missingFees.join(" and ")}.`
          : "Cannot establish maximum execution fee with inconsistent gas evidence.",
        { missing: missingFees },
      );
    } else {
      const limitWei = parseEther(rules.maxGasFeeEth);
      if (maxGasFeeWei > limitWei) {
        push(
          "max-gas-fee-eth",
          "BLOCK",
          `Max gas fee ${formatEther(maxGasFeeWei)} ETH exceeds policy limit of ${rules.maxGasFeeEth} ETH`,
          {
            maxGasFeeWei: maxGasFeeWei.toString(),
            limitWei: limitWei.toString(),
          },
        );
      }
    }
  }

  // Max ERC-20 token outflow from watched accounts (defaults to [tx.from])
  if (rules.maxTokenOut) {
    const outByToken = new Map<string, bigint>();
    for (const transfer of effects.erc20Transfers) {
      if (!watchedAccounts.has(lc(transfer.from))) continue;
      const token = lc(transfer.token);
      outByToken.set(token, (outByToken.get(token) ?? 0n) + transfer.amount);
    }
    for (const [tokenAddr, maxRaw] of Object.entries(rules.maxTokenOut)) {
      const token = lc(tokenAddr);
      const outflow = outByToken.get(token) ?? 0n;
      const limit = BigInt(maxRaw);
      if (outflow > limit) {
        push(
          "max-token-out",
          "BLOCK",
          `Token ${token} outflow ${outflow.toString()} exceeds limit ${limit.toString()}`,
          { token, outflow: outflow.toString(), limit: limit.toString() },
        );
      }
    }
  }
}

export function evaluatePolicy(
  tx: TxInput,
  simulation: SimulationResult,
  effects: TransactionEffects,
  policy: PolicyConfig,
): VetoReport {
  const findings: PolicyFinding[] = [];
  const rules = policy.rules;
  const push = (
    rule: PolicyRuleId,
    defaultSeverity: RuleSeverity,
    message: string,
    details?: Record<string, unknown>,
  ) => {
    findings.push({
      rule,
      severity: getSeverity(policy, rule, defaultSeverity),
      message,
      ...(details ? { details } : {}),
    });
  };

  const invalid = validateContext(tx);
  const inconsistentGas =
    simulation.ok &&
    tx.gas !== undefined &&
    simulation.gasUsed !== undefined &&
    simulation.gasUsed > tx.gas;
  if (invalid || inconsistentGas) {
    simulation = {
      ok: false,
      backend: simulation.backend,
      failure: invalid ? "invalid-transaction" : "invalid-response",
      error: invalid ?? "Simulated gas used exceeds transaction gas limit",
      logs: [],
      stateDiffs: [],
    };
    effects = extractEffects({ from: ZERO_ADDRESS }, simulation);
    if (invalid) {
      // An invalid typed input cannot safely participate in address or fee checks.
      return {
        schemaVersion: 2,
        policyName: policy.name ?? "custom",
        tx,
        simulation,
        effects,
        checks: [{ rule: "invalid-transaction", status: "BLOCK" }],
        findings: [{ rule: "invalid-transaction", severity: "BLOCK", message: invalid }],
        coverage: "failed",
        decision: "BLOCK",
        evaluatedAt: new Date().toISOString(),
      };
    }
  }
  const plan = planChecks(tx, simulation, rules);
  const {
    proxySeverity,
    delegateCallSeverity,
    eip7702RuleActive,
    affectedRules,
    missingCapabilities,
  } = plan;
  if (!simulation.ok) {
    const hardFailure =
      simulation.failure === "invalid-transaction" ||
      simulation.failure === "chain-mismatch" ||
      simulation.failure === "invalid-response" ||
      simulation.failure === "cancelled";
    if (hardFailure) {
      findings.push({
        rule: "simulation-failed",
        severity: "BLOCK",
        message: simulation.error ?? "Invalid execution context",
      });
    } else {
      push(
        "simulation-failed",
        policy.failOpen ? "WARN" : "BLOCK",
        `Simulation failed (${simulation.backend}): ${simulation.error ?? "unknown error"}`,
        { backend: simulation.backend, failOpen: policy.failOpen },
      );
    }
  } else if (
    affectedRules.length > 0 &&
    (!rules.allowPartialSimulation || rules.severityOverrides?.["insufficient-simulation-coverage"])
  ) {
    push(
      "insufficient-simulation-coverage",
      "BLOCK",
      `Missing ${missingCapabilities.join(", ")} for ${affectedRules.join(", ")}`,
      { backend: simulation.backend, missingCapabilities, affectedRules },
    );
  }

  // Revert check
  if (effects.reverted && plan.checkRevert) {
    push(
      "tx-reverted",
      "BLOCK",
      `Transaction reverted in simulation: ${effects.revertReason || "execution reverted"}`,
      { revertReason: effects.revertReason },
    );
  }

  checkTargets(tx, effects, rules, push);
  const maxExecutionFeeWei = inconsistentGas ? undefined : executionFee(tx);
  checkLimits(tx, effects, policy, maxExecutionFeeWei, plan.missingFees, findings);
  // Approvals & spenders
  const allowedSpenders = rules.allowedSpenders?.map(lc);
  for (const approval of effects.approvals) {
    const isRevocation = isApprovalRevocation(approval);

    if (
      plan.unlimited &&
      (approval.standard === "ERC20" || approval.standard === "PERMIT2") &&
      approval.isUnlimited
    ) {
      push(
        "deny-unlimited-approval",
        "BLOCK",
        `Unlimited ${approval.standard === "PERMIT2" ? "Permit2" : "ERC-20"} approval on ${approval.token} to spender ${approval.spender}`,
        {
          standard: approval.standard,
          token: approval.token,
          spender: approval.spender,
          amount: approval.amount?.toString(),
          ...(approval.expiration !== undefined
            ? { expiration: approval.expiration.toString() }
            : {}),
        },
      );
    }

    if (plan.approvalForAll && approval.standard === "ERC721/1155" && approval.approved === true) {
      push(
        "deny-approval-for-all",
        "BLOCK",
        `ApprovalForAll granted on ${approval.token} to operator ${approval.spender}`,
        {
          token: approval.token,
          spender: approval.spender,
        },
      );
    }

    if (
      allowedSpenders !== undefined &&
      !isRevocation &&
      !allowedSpenders.includes(lc(approval.spender))
    ) {
      push(
        "allowed-spenders",
        "BLOCK",
        `Approval spender ${approval.spender} on ${approval.token} is not in allowedSpenders`,
        {
          token: approval.token,
          spender: approval.spender,
        },
      );
    }
  }

  // EIP-1967 proxy slot changes
  if (proxySeverity && effects.proxySlotChanges.length > 0) {
    for (const change of effects.proxySlotChanges) {
      push(
        "proxy-upgrade",
        proxySeverity,
        `EIP-1967 ${change.slotName} slot modified on ${change.contract}`,
        {
          contract: change.contract,
          slotName: change.slotName,
          slot: change.slot,
          before: change.before,
          after: change.after,
        },
      );
    }
  }

  // EIP-7702 delegations (enforced when denyEip7702Delegation is true OR allowedDelegates is defined)
  const allowedDelegates = rules.allowedDelegates?.map(lc);
  if (eip7702RuleActive && effects.eip7702Delegations.length > 0) {
    for (const delegation of effects.eip7702Delegations) {
      if (allowedDelegates?.includes(lc(delegation.delegate))) {
        continue;
      }
      push(
        "deny-eip7702-delegation",
        "BLOCK",
        `EIP-7702 delegation from ${delegation.account ?? "unknown authority"} to ${delegation.delegate} (${delegation.source})`,
        {
          account: delegation.account,
          delegate: delegation.delegate,
          source: delegation.source,
        },
      );
    }
  }

  // DELEGATECALL / CALLCODE (override activation and deduplication consistent with proxy-upgrade)
  if (delegateCallSeverity && effects.delegateCalls.length > 0) {
    const effectiveSeverity = getSeverity(policy, "delegate-call", delegateCallSeverity);
    const pairs = new Map<string, { caller: string; target: string; opcodes: Set<string> }>();
    for (const dc of effects.delegateCalls) {
      const key = `${lc(dc.caller)}:${lc(dc.target)}`;
      const pair = pairs.get(key) ?? {
        caller: dc.caller,
        target: dc.target,
        opcodes: new Set<string>(),
      };
      pair.opcodes.add(dc.opcode);
      pairs.set(key, pair);
    }
    for (const dc of pairs.values()) {
      const opcode = [...dc.opcodes].join("/");
      const message =
        effectiveSeverity === "BLOCK"
          ? `${opcode} from ${dc.caller} to ${dc.target} is denied by policy`
          : `Transaction performs ${opcode} from ${dc.caller} to ${dc.target}`;
      push("delegate-call", delegateCallSeverity, message, {
        opcode,
        caller: dc.caller,
        target: dc.target,
      });
    }
  }

  // SELFDESTRUCT
  if (plan.selfDestruct && effects.selfDestructs.length > 0) {
    for (const sd of effects.selfDestructs) {
      push(
        "deny-self-destruct",
        "BLOCK",
        `SELFDESTRUCT detected on ${sd.contract}${sd.beneficiary ? ` -> ${sd.beneficiary}` : ""}`,
        {
          contract: sd.contract,
          ...(sd.beneficiary ? { beneficiary: sd.beneficiary } : {}),
        },
      );
    }
  }

  return {
    schemaVersion: 2,
    policyName: policy.name ?? "custom",
    checks: plan.summarize(findings),
    coverage: !simulation.ok
      ? "failed"
      : affectedRules.length || plan.missingFees.length
        ? "partial"
        : "complete",
    maxExecutionFeeWei,
    decision: computeDecision(findings),
    tx,
    simulation,
    effects,
    findings,
    evaluatedAt: new Date().toISOString(),
  };
}
