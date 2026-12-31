import { decodeAbiParameters, isAddress } from "viem";
import {
  APPROVAL_FOR_ALL_TOPIC,
  APPROVAL_TOPIC,
  ERC1155_TRANSFER_BATCH_TOPIC,
  ERC1155_TRANSFER_SINGLE_TOPIC,
  ETH_SIMULATE_NATIVE_ADDRESS,
  PERMIT2_APPROVAL_TOPIC,
  PERMIT2_PERMIT_TOPIC,
  PERMIT2_UNLIMITED_THRESHOLD,
  TRANSFER_TOPIC,
  UNLIMITED_APPROVAL_THRESHOLD,
} from "../constants.js";
import type {
  Address,
  ApprovalEffect,
  Erc20TransferEffect,
  Erc721TransferEffect,
  Erc1155TransferEffect,
  Hex,
  NativeTransferEffect,
  SimulationResult,
} from "../types.js";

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

function byteLength(hex: Hex): number {
  if (!hex.startsWith("0x")) return 0;
  return (hex.length - 2) / 2;
}

export function decodeLogs(
  logs: SimulationResult["logs"],
  backend: SimulationResult["backend"],
  txFromLower: Address,
  touched: Set<Address>,
) {
  const nativeTransfers: NativeTransferEffect[] = [];
  const erc20Transfers: Erc20TransferEffect[] = [];
  const erc721Transfers: Erc721TransferEffect[] = [];
  const erc1155Transfers: Erc1155TransferEffect[] = [];
  const approvals: ApprovalEffect[] = [];
  // Decode logs

  let sawEthSimulateSenderTransfer = false;

  for (const log of logs) {
    const token = log.address.toLowerCase() as Address;
    const topic0 = log.topics[0]?.toLowerCase();

    // eth_simulateV1 (traceTransfers: true) synthesizes native ETH Transfer logs at 0xeeee...eeee
    if (backend === "eth_simulateV1" && token === ETH_SIMULATE_NATIVE_ADDRESS) {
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

  return {
    nativeTransfers,
    erc20Transfers,
    erc721Transfers,
    erc1155Transfers,
    approvals,
    sawEthSimulateSenderTransfer,
  };
}
