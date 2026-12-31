import { isAddress, padHex } from "viem";
import {
  EIP1967_SLOTS,
  EIP7702_CODE_LENGTH,
  EIP7702_DELEGATION_PREFIX,
  ZERO_ADDRESS,
  ZERO_SLOT,
} from "../constants.js";
import type {
  Address,
  CallFrame,
  DelegateCallEffect,
  Eip7702DelegationEffect,
  Hex,
  NativeTransferEffect,
  ProxySlotChangeEffect,
  SelfDestructEffect,
  SimulationResult,
  TransactionEffects,
  TxInput,
} from "../types.js";
import { decodeLogs } from "./logs.js";

function normalizeAddress(value: string): Address {
  return value.toLowerCase() as Address;
}

function normalizeSlot(slot: Hex): Hex {
  const lower = slot.toLowerCase() as Hex;
  try {
    return padHex(lower, { size: 32 }).toLowerCase() as Hex;
  } catch {
    return lower;
  }
}

function walkCallTrace(
  frame: CallFrame,
  parentReverted: boolean,
  out: {
    nativeTransfers: NativeTransferEffect[];
    delegateCalls: DelegateCallEffect[];
    selfDestructs: SelfDestructEffect[];
    touched: Set<Address>;
  },
): void {
  const isReverted = parentReverted || Boolean(frame.error);
  if (isReverted) {
    return;
  }

  const frameType = frame.type.toUpperCase();
  const from = normalizeAddress(frame.from);
  const to = frame.to ? normalizeAddress(frame.to) : undefined;

  if (to) {
    out.touched.add(to);
  }

  if (
    (frameType === "CALL" ||
      frameType === "CREATE" ||
      frameType === "CREATE2" ||
      frameType === "SELFDESTRUCT") &&
    frame.value !== undefined &&
    frame.value > 0n &&
    (to !== undefined ||
      frameType === "CREATE" ||
      frameType === "CREATE2" ||
      frameType === "SELFDESTRUCT")
  ) {
    out.nativeTransfers.push({ from, to: to ?? null, value: frame.value });
  }

  if ((frameType === "DELEGATECALL" || frameType === "CALLCODE") && to) {
    out.delegateCalls.push({ opcode: frameType, caller: from, target: to });
  }

  if (frameType === "SELFDESTRUCT") {
    out.selfDestructs.push({
      contract: from,
      ...(to ? { beneficiary: to } : {}),
    });
  }

  if (frame.calls) {
    for (const child of frame.calls) {
      walkCallTrace(child, isReverted, out);
    }
  }
}

function extractEip7702DelegateFromCode(code: Hex | undefined): Address | undefined {
  if (!code) return undefined;
  const lower = code.toLowerCase();
  if (lower.length !== EIP7702_CODE_LENGTH || !lower.startsWith(EIP7702_DELEGATION_PREFIX)) {
    return undefined;
  }
  const delegate = `0x${lower.slice(8)}`;
  return isAddress(delegate) ? normalizeAddress(delegate) : undefined;
}

export function extractEffects(tx: TxInput, sim: SimulationResult): TransactionEffects {
  const proxySlotChanges: ProxySlotChangeEffect[] = [];
  const eip7702Delegations: Eip7702DelegationEffect[] = [];
  const delegateCalls: DelegateCallEffect[] = [];
  const selfDestructs: SelfDestructEffect[] = [];
  const touched = new Set<Address>();

  if (tx.to) {
    touched.add(normalizeAddress(tx.to));
  }

  const committed = sim.ok && sim.revertReason === undefined && !sim.callTrace?.error;
  const txFromLower = normalizeAddress(tx.from);
  const { nativeTransfers, erc20Transfers, erc721Transfers, erc1155Transfers, approvals } =
    decodeLogs(
      committed ? sim.logs : [],
      sim.capabilities?.nativeTransfers ?? sim.backend === "eth_simulateV1",
      touched,
    );

  // Extract call trace effects (or fallback to top-level tx value)
  if (committed && sim.callTrace) {
    nativeTransfers.length = 0;
    walkCallTrace(sim.callTrace, false, {
      nativeTransfers,
      delegateCalls,
      selfDestructs,
      touched,
    });
  } else if (
    committed &&
    !nativeTransfers.some(
      (t) =>
        t.from === txFromLower && (!tx.to || t.to === tx.to.toLowerCase()) && t.value === tx.value,
    ) &&
    tx.value !== undefined &&
    tx.value > 0n
  ) {
    nativeTransfers.push({
      from: txFromLower,
      to: tx.to ? normalizeAddress(tx.to) : null,
      value: tx.value,
    });
  }

  // Track seen EIP-7702 delegations to deduplicate authorizationList vs stateDiff
  const seenDelegations = new Set<string>();

  // Inspect state diffs for EIP-1967 proxy slot changes and EIP-7702 code delegations
  for (const diff of sim.ok ? sim.stateDiffs : []) {
    const account = normalizeAddress(diff.address);
    touched.add(account);

    for (const sdiff of committed ? diff.storageDiffs : []) {
      const slot = normalizeSlot(sdiff.slot);
      const slotName = EIP1967_SLOTS[slot];
      if (!slotName) continue;

      const before = normalizeSlot(sdiff.pre ?? ZERO_SLOT);
      const after = normalizeSlot(sdiff.post ?? ZERO_SLOT);
      if (before !== after) {
        proxySlotChanges.push({
          contract: account,
          slotName,
          slot,
          before,
          after,
        });
      }
    }

    const postCode = diff.postCode?.toLowerCase();
    const preCode = diff.preCode?.toLowerCase();
    if (postCode && postCode !== preCode) {
      const delegate = extractEip7702DelegateFromCode(postCode as Hex);
      if (delegate && delegate !== ZERO_ADDRESS) {
        const key = `${account}:${delegate}`;
        if (!seenDelegations.has(key)) {
          seenDelegations.add(key);
          eip7702Delegations.push({
            account,
            delegate,
            source: "stateDiff",
            attribution: "observed",
          });
        }
      }
    }
  }

  // Inspect EIP-7702 authorizationList on the transaction itself
  if (tx.authorizationList) {
    for (const auth of tx.authorizationList) {
      // A matching delegate alone cannot identify an unknown authority. Keep both sources.
      const account = auth.authority ? normalizeAddress(auth.authority) : null;
      const delegate = normalizeAddress(auth.address);
      if (delegate === ZERO_ADDRESS) continue;
      const key = `${account}:${delegate}`;
      if (!seenDelegations.has(key)) {
        seenDelegations.add(key);
        eip7702Delegations.push({
          account,
          delegate,
          source: "authorizationList",
          attribution: account ? (auth.authoritySource ?? "supplied") : "unknown",
        });
      }
    }
  }

  return {
    reverted: sim.ok && !committed,
    ...(sim.ok && !committed
      ? { revertReason: sim.revertReason || sim.callTrace?.error || "execution reverted" }
      : {}),
    nativeTransfers,
    erc20Transfers,
    erc721Transfers,
    erc1155Transfers,
    approvals,
    proxySlotChanges,
    eip7702Delegations,
    delegateCalls,
    selfDestructs,
    touchedContracts: Array.from(touched),
  };
}
