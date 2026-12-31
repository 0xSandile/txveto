import { ZERO_ADDRESS } from "../constants.js";
import type { ApprovalEffect, RuleSeverity, TransactionEffects, TxInput } from "../types.js";
import type { PolicyRuleId, PolicyRules } from "./schema.js";

function lc(addr: string) {
  return addr.toLowerCase();
}
export function isApprovalRevocation(approval: ApprovalEffect): boolean {
  return (
    ((approval.standard === "ERC20" || approval.standard === "PERMIT2") &&
      approval.amount === 0n) ||
    (approval.standard === "ERC721" && lc(approval.spender) === ZERO_ADDRESS) ||
    (approval.standard === "ERC721/1155" && approval.approved === false)
  );
}

export function checkTargets(
  tx: TxInput,
  effects: TransactionEffects,
  rules: PolicyRules,
  push: (
    rule: PolicyRuleId,
    severity: RuleSeverity,
    message: string,
    details?: Record<string, unknown>,
  ) => void,
) {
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
    for (const change of effects.proxySlotChanges) {
      const target = `0x${change.after.slice(2).padStart(40, "0").slice(-40).toLowerCase()}`;
      if (target !== ZERO_ADDRESS && deniedSet.has(target)) {
        reportedTouched.add(target);
        push(
          "denied-target",
          "BLOCK",
          `Proxy ${change.slotName} target ${target} is in deniedTargets`,
          { target, contract: change.contract },
        );
      }
    }
    for (const approval of effects.approvals) {
      if (isApprovalRevocation(approval)) continue;
      const token = lc(approval.token);
      if (deniedSet.has(token) && !reportedTouched.has(token)) {
        reportedTouched.add(token);
        push("denied-target", "BLOCK", `Approval token ${token} is in deniedTargets`, {
          token,
          spender: approval.spender,
        });
      }
      if (deniedSet.has(lc(approval.spender))) {
        reportedTouched.add(lc(approval.spender));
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
}
