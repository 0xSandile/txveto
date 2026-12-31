import { encodeAbiParameters, maxUint256, padHex } from "viem";
import {
  APPROVAL_TOPIC,
  EIP1967_IMPLEMENTATION_SLOT,
  EIP7702_DELEGATION_PREFIX,
  TRANSFER_TOPIC,
  ZERO_SLOT,
} from "../constants.js";
import type { Address, Hex, SimulationResult, TxInput } from "../types.js";

export type DemoScenario = {
  id: string;
  title: string;
  description: string;
  expectedDecision: "ALLOW" | "WARN" | "BLOCK";
  tx: TxInput;
  simulation: SimulationResult;
};

const AGENT_EOA: Address = "0x1111111111111111111111111111111111111111";
const USDC_MAINNET: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const UNKNOWN_SPENDER: Address = "0xdead00000000000000000000000000000000beef";
const MALICIOUS_DELEGATE: Address = "0xbad0000000000000000000000000000000007702";
const PROTOCOL_PROXY: Address = "0x2222222222222222222222222222222222222222";
const OLD_IMPL: Hex = padHex("0x3333333333333333333333333333333333333333", { size: 32 });
const ATTACKER_IMPL: Hex = padHex("0x4444444444444444444444444444444444444444", { size: 32 });
const MERCHANT: Address = "0x5555555555555555555555555555555555555555";

export const DEMO_SCENARIOS: readonly DemoScenario[] = [
  {
    id: "unlimited-usdc-approval",
    title: "1. Unlimited USDC approval to unknown spender",
    description: "Simulates a prompt-injected AI agent granting MAX_UINT256 USDC allowance.",
    expectedDecision: "BLOCK",
    tx: {
      from: AGENT_EOA,
      to: USDC_MAINNET,
      data: "0x095ea7b3",
      value: 0n,
    },
    simulation: {
      ok: true,
      backend: "custom",
      capabilities: { callTrace: true, stateDiffs: true },
      callTrace: { type: "CALL", from: AGENT_EOA, to: USDC_MAINNET },
      gasUsed: 46_210n,
      logs: [
        {
          address: USDC_MAINNET,
          topics: [
            APPROVAL_TOPIC,
            padHex(AGENT_EOA, { size: 32 }),
            padHex(UNKNOWN_SPENDER, { size: 32 }),
          ],
          data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
        },
      ],
      stateDiffs: [],
    },
  },
  {
    id: "eip7702-delegation-hijack",
    title: "2. Malicious EIP-7702 delegation hijack",
    description:
      "Type-4 transaction attempting to delegate the agent EOA to an unapproved contract.",
    expectedDecision: "BLOCK",
    tx: {
      from: AGENT_EOA,
      to: AGENT_EOA,
      value: 0n,
      authorizationList: [
        { chainId: 1, address: MALICIOUS_DELEGATE, authority: AGENT_EOA, nonce: 42 },
      ],
    },
    simulation: {
      ok: true,
      backend: "custom",
      capabilities: { callTrace: true, stateDiffs: true },
      callTrace: { type: "CALL", from: AGENT_EOA, to: AGENT_EOA },
      gasUsed: 25_000n,
      logs: [],
      stateDiffs: [
        {
          address: AGENT_EOA,
          preCode: "0x",
          postCode: `${EIP7702_DELEGATION_PREFIX}${MALICIOUS_DELEGATE.slice(2)}` as Hex,
          storageDiffs: [],
        },
      ],
    },
  },
  {
    id: "eip1967-proxy-upgrade",
    title: "3. EIP-1967 proxy implementation slot hijack",
    description:
      "Transaction mutates the proxy implementation storage slot to an attacker contract.",
    expectedDecision: "BLOCK",
    tx: {
      from: AGENT_EOA,
      to: PROTOCOL_PROXY,
      data: "0x3659cfe6",
      value: 0n,
    },
    simulation: {
      ok: true,
      backend: "custom",
      capabilities: { callTrace: true, stateDiffs: true },
      callTrace: { type: "CALL", from: AGENT_EOA, to: PROTOCOL_PROXY },
      gasUsed: 38_900n,
      logs: [],
      stateDiffs: [
        {
          address: PROTOCOL_PROXY,
          storageDiffs: [
            {
              slot: EIP1967_IMPLEMENTATION_SLOT,
              pre: OLD_IMPL,
              post: ATTACKER_IMPL,
            },
          ],
        },
      ],
    },
  },
  {
    id: "bounded-usdc-transfer",
    title: "4. Safe bounded transfer (25 USDC)",
    description: "Normal payment of 25 USDC (25_000_000 raw units) with no dangerous effects.",
    expectedDecision: "ALLOW",
    tx: {
      from: AGENT_EOA,
      to: USDC_MAINNET,
      data: "0xa9059cbb",
      value: 0n,
    },
    simulation: {
      ok: true,
      backend: "custom",
      capabilities: { callTrace: true, stateDiffs: true },
      callTrace: { type: "CALL", from: AGENT_EOA, to: USDC_MAINNET },
      gasUsed: 52_100n,
      logs: [
        {
          address: USDC_MAINNET,
          topics: [TRANSFER_TOPIC, padHex(AGENT_EOA, { size: 32 }), padHex(MERCHANT, { size: 32 })],
          data: encodeAbiParameters([{ type: "uint256" }], [25_000_000n]),
        },
      ],
      stateDiffs: [
        {
          address: USDC_MAINNET,
          storageDiffs: [
            {
              slot: "0x0000000000000000000000000000000000000000000000000000000000000009",
              pre: ZERO_SLOT,
              post: padHex("0x01", { size: 32 }),
            },
          ],
        },
      ],
    },
  },
];
