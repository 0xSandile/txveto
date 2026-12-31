import { decodeAbiParameters, isAddress, padHex } from "viem";
import {
  APPROVAL_FOR_ALL_TOPIC,
  APPROVAL_TOPIC,
  EIP1967_SLOTS,
  EIP7702_CODE_LENGTH,
  EIP7702_DELEGATION_PREFIX,
  ERC1155_TRANSFER_BATCH_TOPIC,
  ERC1155_TRANSFER_SINGLE_TOPIC,
  ETH_SIMULATE_NATIVE_ADDRESS,
  PERMIT2_APPROVAL_TOPIC,
  PERMIT2_PERMIT_TOPIC,
  PERMIT2_UNLIMITED_THRESHOLD,
  TRANSFER_TOPIC,
  UNLIMITED_APPROVAL_THRESHOLD,
  ZERO_ADDRESS,
  ZERO_SLOT,
} from "../constants.js";
import type {
  Address,
  ApprovalEffect,
  CallFrame,
  DelegateCallEffect,
  Eip7702DelegationEffect,
  Erc20TransferEffect,
  Erc721TransferEffect,
  Erc1155TransferEffect,
  Hex,
  NativeTransferEffect,
  ProxySlotChangeEffect,
  SelfDestructEffect,
  SimulationResult,
  TransactionEffects,
  TxInput,
} from "../types.js";

function normalizeAddress(value: string): Address {
  return value.toLowerCase() as Address;
}

function topicToAddress(topic: Hex | undefined): Address | undefined {
  if (!topic?.startsWith("0x") || topic.length !== 66) {
    return undefined;
  }
  const candidate = `0x${topic.slice(26)}`.toLowerCase();
  return isAddress(candidate) ? (candidate as Address) : undefined;
}

function topicToUint256(topic: Hex | undefined): bigint | undefined {
  if (!topic?.startsWith("0x") || topic.length !== 66) {
    return undefined;
  }
  try {
    return BigInt(topic);
  } catch {
    return undefined;
  }
}

function normalizeSlot(slot: Hex): Hex {
  const lower = slot.toLowerCase() as Hex;
  try {
    return padHex(lower, { size: 32 }).toLowerCase() as Hex;
  } catch {
    return lower;
  }
}

function byteLength(hex: Hex): number {
  if (!hex.startsWith("0x")) return 0;
  return (hex.length - 2) / 2;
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
    out.delegateCalls.push({ caller: from, target: to });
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
  const nativeTransfers: NativeTransferEffect[] = [];
  const erc20Transfers: Erc20TransferEffect[] = [];
  const erc721Transfers: Erc721TransferEffect[] = [];
  const erc1155Transfers: Erc1155TransferEffect[] = [];
  const approvals: ApprovalEffect[] = [];
  const proxySlotChanges: ProxySlotChangeEffect[] = [];
  const eip7702Delegations: Eip7702DelegationEffect[] = [];
  const delegateCalls: DelegateCallEffect[] = [];
  const selfDestructs: SelfDestructEffect[] = [];
  const touched = new Set<Address>();

  if (tx.to) {
    touched.add(normalizeAddress(tx.to));
  }

  // Decode logs
  const txFromLower = normalizeAddress(tx.from);
  let sawEthSimulateSenderTransfer = false;

  for (const log of sim.logs) {
    const token = normalizeAddress(log.address);
    const topic0 = log.topics[0]?.toLowerCase();

    // eth_simulateV1 (traceTransfers: true) synthesizes native ETH Transfer logs at 0xeeee...eeee
    if (sim.backend === "eth_simulateV1" && token === ETH_SIMULATE_NATIVE_ADDRESS) {
      if (topic0 === TRANSFER_TOPIC && log.topics.length === 3 && byteLength(log.data) >= 32) {
        const from = topicToAddress(log.topics[1]);
        const to = topicToAddress(log.topics[2]);
        if (from && to) {
          try {
            const [amount] = decodeAbiParameters([{ type: "uint256" }], log.data);
            if (amount > 0n) {
              nativeTransfers.push({ from, to, value: amount });
              if (from === txFromLower) {
                sawEthSimulateSenderTransfer = true;
              }
            }
          } catch {
            // Ignore malformed synthetic transfer log
          }
        }
      }
      continue;
    }

    touched.add(token);

    if (!topic0) continue;

    if (topic0 === TRANSFER_TOPIC) {
      const from = topicToAddress(log.topics[1]);
      const to = topicToAddress(log.topics[2]);
      if (!from || !to) continue;

      if (log.topics.length === 3 && byteLength(log.data) >= 32) {
        try {
          const [amount] = decodeAbiParameters([{ type: "uint256" }], log.data);
          erc20Transfers.push({ token, from, to, amount });
        } catch {
          // Ignore malformed log data
        }
      } else if (log.topics.length === 4) {
        const tokenId = topicToUint256(log.topics[3]);
        if (tokenId !== undefined) {
          erc721Transfers.push({ token, from, to, tokenId });
        }
      }
      continue;
    }

    if (topic0 === APPROVAL_TOPIC) {
      const owner = topicToAddress(log.topics[1]);
      const spender = topicToAddress(log.topics[2]);
      if (!owner || !spender) continue;

      if (log.topics.length === 3 && byteLength(log.data) >= 32) {
        try {
          const [amount] = decodeAbiParameters([{ type: "uint256" }], log.data);
          approvals.push({
            standard: "ERC20",
            token,
            owner,
            spender,
            amount,
            isUnlimited: amount >= UNLIMITED_APPROVAL_THRESHOLD,
          });
        } catch {
          // Ignore malformed log data
        }
      } else if (log.topics.length === 4) {
        const tokenId = topicToUint256(log.topics[3]);
        if (tokenId !== undefined) {
          approvals.push({
            standard: "ERC721",
            token,
            owner,
            spender,
            tokenId,
            isUnlimited: false,
          });
        }
      }
      continue;
    }

    if (topic0 === PERMIT2_APPROVAL_TOPIC || topic0 === PERMIT2_PERMIT_TOPIC) {
      const owner = topicToAddress(log.topics[1]);
      const permitToken = topicToAddress(log.topics[2]);
      const spender = topicToAddress(log.topics[3]);
      const minDataBytes = topic0 === PERMIT2_PERMIT_TOPIC ? 96 : 64;
      if (
        !owner ||
        !permitToken ||
        !spender ||
        log.topics.length !== 4 ||
        byteLength(log.data) < minDataBytes
      ) {
        continue;
      }
      try {
        const [rawAmount, rawExpiration] =
          topic0 === PERMIT2_PERMIT_TOPIC
            ? decodeAbiParameters(
                [{ type: "uint160" }, { type: "uint48" }, { type: "uint48" }],
                log.data,
              )
            : decodeAbiParameters([{ type: "uint160" }, { type: "uint48" }], log.data);
        const amount = BigInt(rawAmount);
        const expiration = BigInt(rawExpiration);
        approvals.push({
          standard: "PERMIT2",
          token: permitToken,
          owner,
          spender,
          amount,
          expiration,
          isUnlimited: amount >= PERMIT2_UNLIMITED_THRESHOLD,
        });
      } catch {
        // Ignore malformed log data
      }
      continue;
    }

    if (topic0 === APPROVAL_FOR_ALL_TOPIC) {
      const owner = topicToAddress(log.topics[1]);
      const spender = topicToAddress(log.topics[2]);
      if (!owner || !spender || log.topics.length !== 3 || byteLength(log.data) < 32) {
        continue;
      }
      try {
        const [rawApproved] = decodeAbiParameters([{ type: "uint256" }], log.data);
        const approved = rawApproved !== 0n;
        approvals.push({
          standard: "ERC721/1155",
          token,
          owner,
          spender,
          approved,
          isUnlimited: approved,
        });
      } catch {
        // Ignore malformed log data
      }
      continue;
    }

    if (topic0 === ERC1155_TRANSFER_SINGLE_TOPIC) {
      const operator = topicToAddress(log.topics[1]);
      const from = topicToAddress(log.topics[2]);
      const to = topicToAddress(log.topics[3]);
      if (!operator || !from || !to || log.topics.length !== 4 || byteLength(log.data) < 64) {
        continue;
      }
      try {
        const [id, amount] = decodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }],
          log.data,
        );
        erc1155Transfers.push({ token, operator, from, to, id, amount });
      } catch {
        // Ignore malformed log data
      }
      continue;
    }

    if (topic0 === ERC1155_TRANSFER_BATCH_TOPIC) {
      const operator = topicToAddress(log.topics[1]);
      const from = topicToAddress(log.topics[2]);
      const to = topicToAddress(log.topics[3]);
      if (!operator || !from || !to || log.topics.length !== 4 || byteLength(log.data) < 64) {
        continue;
      }
      try {
        const [ids, amounts] = decodeAbiParameters(
          [{ type: "uint256[]" }, { type: "uint256[]" }],
          log.data,
        );
        const count = Math.min(ids.length, amounts.length);
        for (let i = 0; i < count; i++) {
          const id = ids[i];
          const amount = amounts[i];
          if (id !== undefined && amount !== undefined) {
            erc1155Transfers.push({ token, operator, from, to, id, amount });
          }
        }
      } catch {
        // Ignore malformed log data
      }
    }
  }

  // Extract call trace effects (or fallback to top-level tx value)
  if (sim.callTrace) {
    walkCallTrace(sim.callTrace, false, {
      nativeTransfers,
      delegateCalls,
      selfDestructs,
      touched,
    });
  } else if (!sawEthSimulateSenderTransfer && tx.value !== undefined && tx.value > 0n) {
    nativeTransfers.push({
      from: txFromLower,
      to: tx.to ? normalizeAddress(tx.to) : null,
      value: tx.value,
    });
  }

  // Track seen EIP-7702 delegations to deduplicate authorizationList vs stateDiff
  const seenDelegations = new Set<string>();

  // Inspect state diffs for EIP-1967 proxy slot changes and EIP-7702 code delegations
  for (const diff of sim.stateDiffs) {
    const account = normalizeAddress(diff.address);
    touched.add(account);

    for (const sdiff of diff.storageDiffs) {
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
          });
        }
      }
    }
  }

  // Inspect EIP-7702 authorizationList on the transaction itself
  if (tx.authorizationList) {
    for (const auth of tx.authorizationList) {
      const account = auth.authority ? normalizeAddress(auth.authority) : txFromLower;
      const delegate = normalizeAddress(auth.address);
      if (delegate === ZERO_ADDRESS) continue;
      const key = `${account}:${delegate}`;
      if (!seenDelegations.has(key)) {
        seenDelegations.add(key);
        eip7702Delegations.push({
          account,
          delegate,
          source: "authorizationList",
        });
      }
    }
  }

  return {
    reverted: sim.revertReason !== undefined,
    ...(sim.revertReason !== undefined ? { revertReason: sim.revertReason } : {}),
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
