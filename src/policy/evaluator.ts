import { formatEther, parseEther } from "viem";
import { ZERO_ADDRESS } from "../constants.js";
import type {
  ApprovalEffect,
  PolicyAction,
  PolicyFinding,
  RuleSeverity,
  SimulationResult,
  TransactionEffects,
  TxInput,
  VetoReport,
} from "../types.js";
import type { PolicyConfig, PolicyRuleId } from "./schema.js";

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

function isApprovalRevocation(approval: ApprovalEffect): boolean {
  return (
    ((approval.standard === "ERC20" || approval.standard === "PERMIT2") &&
      approval.amount === 0n) ||
    (approval.standard === "ERC721" && lc(approval.spender) === ZERO_ADDRESS) ||
    (approval.standard === "ERC721/1155" && approval.approved === false)
  );
}

function computeDecision(findings: readonly PolicyFinding[]): PolicyAction {
  if (findings.some((f) => f.severity === "BLOCK")) return "BLOCK";
  if (findings.some((f) => f.severity === "WARN")) return "WARN";
  return "ALLOW";
}

export function evaluatePolicy(
  tx: TxInput,
  simulation: SimulationResult,
  effects: TransactionEffects,
  policy: PolicyConfig,
): VetoReport {
  const findings: PolicyFinding[] = [];
  const rules = policy.rules;
  const watchedAccounts = new Set(
    (rules.watchedAccounts && rules.watchedAccounts.length > 0
      ? rules.watchedAccounts
      : [tx.from]
    ).map(lc),
  );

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

  const proxySeverity: RuleSeverity | undefined = rules.denyProxyUpgrade
    ? "BLOCK"
    : rules.severityOverrides?.["proxy-upgrade"];
  const delegateCallSeverity: RuleSeverity | undefined = rules.denyDelegateCall
    ? "BLOCK"
    : rules.warnOnDelegateCall
      ? "WARN"
      : rules.severityOverrides?.["delegate-call"];
  const eip7702RuleActive = rules.denyEip7702Delegation || rules.allowedDelegates !== undefined;

  // Fail-closed simulation check
  if (!simulation.ok) {
    const defaultSev: RuleSeverity = policy.failOpen ? "WARN" : "BLOCK";
    push(
      "simulation-failed",
      defaultSev,
      `Simulation failed (${simulation.backend}): ${simulation.error ?? "unknown error"}`,
      { backend: simulation.backend, failOpen: policy.failOpen },
    );
  } else if (!rules.allowPartialSimulation) {
    // Fail-closed capability coverage check when backend lacks callTrace or stateDiffs
    const capabilities = simulation.capabilities ?? { callTrace: true, stateDiffs: true };
    const missingCapabilities: string[] = [];
    const affectedRules: string[] = [];

    const callTraceRules: PolicyRuleId[] = [];
    if (delegateCallSeverity) callTraceRules.push("delegate-call");
    if (rules.denySelfDestruct) callTraceRules.push("deny-self-destruct");
    if (rules.deniedTargets && rules.deniedTargets.length > 0) {
      callTraceRules.push("denied-target");
    }

    const stateDiffRules: PolicyRuleId[] = [];
    if (proxySeverity) stateDiffRules.push("proxy-upgrade");
    if (eip7702RuleActive) stateDiffRules.push("deny-eip7702-delegation");

    if (!capabilities.callTrace && callTraceRules.length > 0) {
      missingCapabilities.push("callTrace");
      affectedRules.push(...callTraceRules);
    }
    if (!capabilities.stateDiffs && stateDiffRules.length > 0) {
      missingCapabilities.push("stateDiffs");
      affectedRules.push(...stateDiffRules);
    }

    if (missingCapabilities.length > 0) {
      const uniqueRules = Array.from(new Set(affectedRules));
      push(
        "insufficient-simulation-coverage",
        "BLOCK",
        `Simulation backend "${simulation.backend}" lacks ${missingCapabilities.join(" and ")} required by active policy rules (${uniqueRules.join(", ")})`,
        {
          backend: simulation.backend,
          missingCapabilities,
          affectedRules: uniqueRules,
        },
      );
    }
  }

  // Revert check
  if (effects.reverted && !rules.allowRevert) {
    push(
      "tx-reverted",
      "BLOCK",
      `Transaction reverted in simulation: ${effects.revertReason ?? "execution reverted"}`,
      { revertReason: effects.revertReason },
    );
  }

  // Target allowlist (enforced whenever defined; empty array denies all; null/contract-creation blocked)
  if (rules.allowedTargets !== undefined) {
    const allowedTargets = rules.allowedTargets.map(lc);
    if (!tx.to) {
      push(
        "allowed-targets",
        "BLOCK",
        "Contract creation transaction (null target) is not permitted when allowedTargets is configured",
        { target: null },
      );
    } else {
      const target = lc(tx.to);
      if (!allowedTargets.includes(target)) {
        push("allowed-targets", "BLOCK", `Target contract ${tx.to} is not in allowedTargets`, {
          target,
        });
      }
    }
  }

  // Target denylist across top-level target, approvals, transfers, delegations, selfdestructs, and touched contracts
  const deniedTargets = rules.deniedTargets?.map(lc);
  if (deniedTargets && deniedTargets.length > 0) {
    const deniedSet = new Set(deniedTargets);
    const txToLower = tx.to ? lc(tx.to) : "";
    const reportedTouched = new Set<string>();

    if (txToLower && deniedSet.has(txToLower)) {
      reportedTouched.add(txToLower);
      push("denied-target", "BLOCK", `Target contract ${tx.to} is in deniedTargets`, {
        target: txToLower,
      });
    }
    for (const approval of effects.approvals) {
      if (!isApprovalRevocation(approval) && deniedSet.has(lc(approval.spender))) {
        push("denied-target", "BLOCK", `Approval spender ${approval.spender} is in deniedTargets`, {
          spender: lc(approval.spender),
          token: approval.token,
        });
      }
    }
    for (const transfer of effects.nativeTransfers) {
      if (transfer.to && deniedSet.has(lc(transfer.to))) {
        const recipient = lc(transfer.to);
        reportedTouched.add(recipient);
        push(
          "denied-target",
          "BLOCK",
          `Native ETH transfer recipient ${transfer.to} is in deniedTargets`,
          {
            recipient,
            valueWei: transfer.value.toString(),
          },
        );
      }
    }
    for (const transfer of effects.erc20Transfers) {
      if (deniedSet.has(lc(transfer.to))) {
        const recipient = lc(transfer.to);
        reportedTouched.add(recipient);
        push(
          "denied-target",
          "BLOCK",
          `ERC-20 transfer recipient ${transfer.to} is in deniedTargets`,
          {
            recipient,
            token: transfer.token,
            amount: transfer.amount.toString(),
          },
        );
      }
    }
    for (const transfer of effects.erc721Transfers) {
      if (deniedSet.has(lc(transfer.to))) {
        const recipient = lc(transfer.to);
        reportedTouched.add(recipient);
        push(
          "denied-target",
          "BLOCK",
          `ERC-721 transfer recipient ${transfer.to} is in deniedTargets`,
          {
            recipient,
            token: transfer.token,
            tokenId: transfer.tokenId.toString(),
          },
        );
      }
    }
    for (const transfer of effects.erc1155Transfers) {
      if (deniedSet.has(lc(transfer.to))) {
        const recipient = lc(transfer.to);
        reportedTouched.add(recipient);
        push(
          "denied-target",
          "BLOCK",
          `ERC-1155 transfer recipient ${transfer.to} is in deniedTargets`,
          {
            recipient,
            token: transfer.token,
            id: transfer.id.toString(),
            amount: transfer.amount.toString(),
          },
        );
      }
    }
    for (const delegation of effects.eip7702Delegations) {
      if (deniedSet.has(lc(delegation.delegate))) {
        const delegate = lc(delegation.delegate);
        reportedTouched.add(delegate);
        push(
          "denied-target",
          "BLOCK",
          `EIP-7702 delegate ${delegation.delegate} is in deniedTargets`,
          {
            account: delegation.account,
            delegate,
            source: delegation.source,
          },
        );
      }
    }
    for (const sd of effects.selfDestructs) {
      if (sd.beneficiary && deniedSet.has(lc(sd.beneficiary))) {
        const beneficiary = lc(sd.beneficiary);
        reportedTouched.add(beneficiary);
        push(
          "denied-target",
          "BLOCK",
          `SELFDESTRUCT beneficiary ${sd.beneficiary} is in deniedTargets`,
          {
            contract: sd.contract,
            beneficiary,
          },
        );
      }
    }
    for (const contract of effects.touchedContracts) {
      const contractLower = lc(contract);
      if (
        contractLower !== txToLower &&
        !reportedTouched.has(contractLower) &&
        deniedSet.has(contractLower)
      ) {
        reportedTouched.add(contractLower);
        push("denied-target", "BLOCK", `Transaction interacts with denied contract ${contract}`, {
          contract: contractLower,
        });
      }
    }
  }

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
    const gasLimit = tx.gas ?? simulation.gasUsed;
    const feePerGas = tx.maxFeePerGas ?? tx.gasPrice;
    if (gasLimit !== undefined && feePerGas !== undefined) {
      const maxGasFeeWei = gasLimit * feePerGas;
      const limitWei = parseEther(rules.maxGasFeeEth);
      if (maxGasFeeWei > limitWei) {
        push(
          "max-gas-fee-eth",
          "BLOCK",
          `Max gas fee ${formatEther(maxGasFeeWei)} ETH exceeds policy limit of ${rules.maxGasFeeEth} ETH`,
          {
            maxGasFeeWei: maxGasFeeWei.toString(),
            limitWei: limitWei.toString(),
            gas: gasLimit.toString(),
            feePerGasWei: feePerGas.toString(),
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

  // Approvals & spenders
  const allowedSpenders = rules.allowedSpenders?.map(lc);
  for (const approval of effects.approvals) {
    const isRevocation = isApprovalRevocation(approval);

    if (
      rules.denyUnlimitedApproval &&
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

    if (
      rules.denyApprovalForAll &&
      approval.standard === "ERC721/1155" &&
      approval.approved === true
    ) {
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
        `EIP-7702 delegation from ${delegation.account} to ${delegation.delegate} (${delegation.source})`,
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
    const seen = new Set<string>();
    for (const dc of effects.delegateCalls) {
      const key = `${lc(dc.caller)}:${lc(dc.target)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const message =
        effectiveSeverity === "BLOCK"
          ? `DELEGATECALL from ${dc.caller} to ${dc.target} is denied by policy`
          : `Transaction performs DELEGATECALL from ${dc.caller} to ${dc.target}`;
      push("delegate-call", delegateCallSeverity, message, {
        caller: dc.caller,
        target: dc.target,
      });
    }
  }

  // SELFDESTRUCT
  if (rules.denySelfDestruct && effects.selfDestructs.length > 0) {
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
    decision: computeDecision(findings),
    tx,
    simulation,
    effects,
    findings,
    evaluatedAt: new Date().toISOString(),
  };
}
