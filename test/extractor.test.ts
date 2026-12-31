import { encodeAbiParameters, keccak256, maxUint256, padHex, parseEther, toHex } from "viem";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_FOR_ALL_TOPIC,
  APPROVAL_TOPIC,
  EIP1967_ADMIN_SLOT,
  EIP1967_BEACON_SLOT,
  EIP1967_IMPLEMENTATION_SLOT,
  EIP7702_DELEGATION_PREFIX,
  ERC1155_TRANSFER_BATCH_TOPIC,
  ERC1155_TRANSFER_SINGLE_TOPIC,
  ETH_SIMULATE_NATIVE_ADDRESS,
  extractEffects,
  PERMIT2_APPROVAL_TOPIC,
  PERMIT2_PERMIT_TOPIC,
  PERMIT2_UNLIMITED_THRESHOLD,
  TRANSFER_TOPIC,
  UNLIMITED_APPROVAL_THRESHOLD,
  ZERO_ADDRESS,
  ZERO_SLOT,
} from "../src/index.js";
import type { Address, Hex, SimulationResult, TxInput } from "../src/types.js";

const ALICE: Address = "0x1111111111111111111111111111111111111111";
const BOB: Address = "0x2222222222222222222222222222222222222222";
const TOKEN: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SPENDER: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DELEGATE: Address = "0xcccccccccccccccccccccccccccccccccccccccc";
const PERMIT2: Address = "0x000000000022d473030f116ddee9f6b43ac78ba3";

const baseTx: TxInput = { from: ALICE, to: TOKEN, value: 0n };

function baseSim(overrides: Partial<SimulationResult> = {}): SimulationResult {
  return {
    ok: true,
    backend: "custom",
    logs: [],
    stateDiffs: [],
    ...overrides,
  };
}

describe("constants cryptographic verification", () => {
  it("matches live keccak256 hashes for all event topics and EIP-1967 slots", () => {
    expect(TRANSFER_TOPIC).toBe(keccak256(toHex("Transfer(address,address,uint256)")));
    expect(APPROVAL_TOPIC).toBe(keccak256(toHex("Approval(address,address,uint256)")));
    expect(APPROVAL_FOR_ALL_TOPIC).toBe(keccak256(toHex("ApprovalForAll(address,address,bool)")));
    expect(ERC1155_TRANSFER_SINGLE_TOPIC).toBe(
      keccak256(toHex("TransferSingle(address,address,address,uint256,uint256)")),
    );
    expect(ERC1155_TRANSFER_BATCH_TOPIC).toBe(
      keccak256(toHex("TransferBatch(address,address,address,uint256[],uint256[])")),
    );
    expect(PERMIT2_APPROVAL_TOPIC).toBe(
      keccak256(toHex("Approval(address,address,address,uint160,uint48)")),
    );
    expect(PERMIT2_PERMIT_TOPIC).toBe(
      keccak256(toHex("Permit(address,address,address,uint160,uint48,uint48)")),
    );

    const eip1967Slot = (label: string) =>
      padHex(toHex(BigInt(keccak256(toHex(label))) - 1n), { size: 32 });

    expect(EIP1967_IMPLEMENTATION_SLOT).toBe(eip1967Slot("eip1967.proxy.implementation"));
    expect(EIP1967_ADMIN_SLOT).toBe(eip1967Slot("eip1967.proxy.admin"));
    expect(EIP1967_ADMIN_SLOT).toBe(
      "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
    );
    expect(EIP1967_BEACON_SLOT).toBe(eip1967Slot("eip1967.proxy.beacon"));
  });
});

describe("extractEffects", () => {
  it("disambiguates ERC-20 vs ERC-721 Transfer logs", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        logs: [
          {
            address: TOKEN,
            topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [1_000_000n]),
          },
          {
            address: TOKEN,
            topics: [
              TRANSFER_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(BOB, { size: 32 }),
              padHex("0x2a", { size: 32 }),
            ],
            data: "0x",
          },
        ],
      }),
    );

    expect(effects.erc20Transfers).toEqual([
      { token: TOKEN, from: ALICE, to: BOB, amount: 1_000_000n },
    ]);
    expect(effects.erc721Transfers).toEqual([{ token: TOKEN, from: ALICE, to: BOB, tokenId: 42n }]);
  });

  it("converts eth_simulateV1 native 0xeeee... Transfer logs into nativeTransfers without double-counting", () => {
    const value = parseEther("1.5");
    const effects = extractEffects(
      { from: ALICE, to: BOB, value },
      baseSim({
        backend: "eth_simulateV1",
        logs: [
          {
            address: ETH_SIMULATE_NATIVE_ADDRESS,
            topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [value]),
          },
        ],
      }),
    );

    expect(effects.nativeTransfers).toEqual([{ from: ALICE, to: BOB, value }]);
    expect(effects.erc20Transfers).toEqual([]);
    expect(effects.touchedContracts).not.toContain(ETH_SIMULATE_NATIVE_ADDRESS);
  });

  it("respects an explicit opt-out of synthetic ETH logs", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        backend: "eth_simulateV1",
        capabilities: { nativeTransfers: false, callTrace: false, stateDiffs: false },
        logs: [
          {
            address: ETH_SIMULATE_NATIVE_ADDRESS,
            topics: [TRANSFER_TOPIC, padHex(ALICE, { size: 32 }), padHex(BOB, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [1n]),
          },
        ],
      }),
    );
    expect(effects.nativeTransfers).toEqual([]);
    expect(effects.erc20Transfers).toHaveLength(1);
  });

  it("captures contract-creation tx.value fallback when tx.to is null", () => {
    const value = parseEther("2");
    const effects = extractEffects(
      { from: ALICE, to: null, value, data: "0x6000" },
      baseSim({ backend: "eth_simulateV1" }),
    );

    expect(effects.nativeTransfers).toEqual([{ from: ALICE, to: null, value }]);
  });

  it("flags unlimited ERC-20 approvals at MAX_UINT256 and 2^255 boundary, not below", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        logs: [
          {
            address: TOKEN,
            topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(SPENDER, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
          },
          {
            address: TOKEN,
            topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(SPENDER, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [UNLIMITED_APPROVAL_THRESHOLD]),
          },
          {
            address: TOKEN,
            topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(SPENDER, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [UNLIMITED_APPROVAL_THRESHOLD - 1n]),
          },
          {
            address: TOKEN,
            topics: [
              APPROVAL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
              padHex("0x07", { size: 32 }),
            ],
            data: "0x",
          },
        ],
      }),
    );

    expect(effects.approvals).toHaveLength(4);
    expect(effects.approvals[0]?.isUnlimited).toBe(true);
    expect(effects.approvals[1]?.isUnlimited).toBe(true);
    expect(effects.approvals[2]?.isUnlimited).toBe(false);
    expect(effects.approvals[3]).toMatchObject({
      standard: "ERC721",
      tokenId: 7n,
      isUnlimited: false,
    });
  });

  it("decodes Permit2 Approval and Permit logs with uint160 unlimited threshold", () => {
    const maxUint160 = (1n << 160n) - 1n;
    const expiration = 1_900_000_000;
    const effects = extractEffects(
      baseTx,
      baseSim({
        logs: [
          {
            address: PERMIT2,
            topics: [
              PERMIT2_APPROVAL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(TOKEN, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters(
              [{ type: "uint160" }, { type: "uint48" }],
              [maxUint160, expiration],
            ),
          },
          {
            address: PERMIT2,
            topics: [
              PERMIT2_APPROVAL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(TOKEN, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters(
              [{ type: "uint160" }, { type: "uint48" }],
              [PERMIT2_UNLIMITED_THRESHOLD - 1n, expiration],
            ),
          },
          {
            address: PERMIT2,
            topics: [
              PERMIT2_PERMIT_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(TOKEN, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters(
              [{ type: "uint160" }, { type: "uint48" }, { type: "uint48" }],
              [PERMIT2_UNLIMITED_THRESHOLD, expiration, 7],
            ),
          },
        ],
      }),
    );

    expect(effects.approvals).toEqual([
      {
        standard: "PERMIT2",
        token: TOKEN,
        owner: ALICE,
        spender: SPENDER,
        amount: maxUint160,
        expiration: BigInt(expiration),
        isUnlimited: true,
      },
      {
        standard: "PERMIT2",
        token: TOKEN,
        owner: ALICE,
        spender: SPENDER,
        amount: PERMIT2_UNLIMITED_THRESHOLD - 1n,
        expiration: BigInt(expiration),
        isUnlimited: false,
      },
      {
        standard: "PERMIT2",
        token: TOKEN,
        owner: ALICE,
        spender: SPENDER,
        amount: PERMIT2_UNLIMITED_THRESHOLD,
        expiration: BigInt(expiration),
        isUnlimited: true,
      },
    ]);
  });

  it("handles ApprovalForAll true, false, and non-canonical truthy uint256 words", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        logs: [
          {
            address: TOKEN,
            topics: [
              APPROVAL_FOR_ALL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters([{ type: "bool" }], [true]),
          },
          {
            address: TOKEN,
            topics: [
              APPROVAL_FOR_ALL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters([{ type: "bool" }], [false]),
          },
          {
            address: TOKEN,
            topics: [
              APPROVAL_FOR_ALL_TOPIC,
              padHex(ALICE, { size: 32 }),
              padHex(SPENDER, { size: 32 }),
            ],
            data: encodeAbiParameters([{ type: "uint256" }], [2n]),
          },
        ],
      }),
    );

    expect(effects.approvals[0]).toMatchObject({
      standard: "ERC721/1155",
      approved: true,
      isUnlimited: true,
    });
    expect(effects.approvals[1]).toMatchObject({
      standard: "ERC721/1155",
      approved: false,
      isUnlimited: false,
    });
    expect(effects.approvals[2]).toMatchObject({
      standard: "ERC721/1155",
      approved: true,
      isUnlimited: true,
    });
  });

  it("decodes ERC-1155 TransferSingle and TransferBatch logs", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        logs: [
          {
            address: TOKEN,
            topics: [
              ERC1155_TRANSFER_SINGLE_TOPIC,
              padHex(SPENDER, { size: 32 }),
              padHex(ALICE, { size: 32 }),
              padHex(BOB, { size: 32 }),
            ],
            data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [9n, 3n]),
          },
          {
            address: TOKEN,
            topics: [
              ERC1155_TRANSFER_BATCH_TOPIC,
              padHex(SPENDER, { size: 32 }),
              padHex(ALICE, { size: 32 }),
              padHex(BOB, { size: 32 }),
            ],
            data: encodeAbiParameters(
              [{ type: "uint256[]" }, { type: "uint256[]" }],
              [
                [1n, 2n],
                [10n, 20n],
              ],
            ),
          },
        ],
      }),
    );

    expect(effects.erc1155Transfers).toEqual([
      { token: TOKEN, operator: SPENDER, from: ALICE, to: BOB, id: 9n, amount: 3n },
      { token: TOKEN, operator: SPENDER, from: ALICE, to: BOB, id: 1n, amount: 10n },
      { token: TOKEN, operator: SPENDER, from: ALICE, to: BOB, id: 2n, amount: 20n },
    ]);
  });

  it("detects EIP-1967 implementation, admin, and beacon slot changes", () => {
    const nextSlot = padHex(BOB, { size: 32 });
    const effects = extractEffects(
      baseTx,
      baseSim({
        stateDiffs: [
          {
            address: TOKEN,
            storageDiffs: [
              { slot: EIP1967_IMPLEMENTATION_SLOT, pre: ZERO_SLOT, post: nextSlot },
              { slot: EIP1967_ADMIN_SLOT, pre: ZERO_SLOT, post: nextSlot },
              { slot: EIP1967_BEACON_SLOT, pre: nextSlot, post: ZERO_SLOT },
            ],
          },
        ],
      }),
    );

    expect(effects.proxySlotChanges.map((p) => p.slotName)).toEqual([
      "implementation",
      "admin",
      "beacon",
    ]);
  });

  it("detects EIP-7702 delegations with sponsored authority attribution, deduplication, and zero-address skip", () => {
    const effects = extractEffects(
      {
        from: BOB,
        to: ALICE,
        authorizationList: [
          { chainId: 1, address: DELEGATE, nonce: 1, authority: ALICE },
          { chainId: 1, address: ZERO_ADDRESS, nonce: 2, authority: ALICE },
        ],
      },
      baseSim({
        stateDiffs: [
          {
            address: ALICE,
            preCode: "0x",
            postCode: `${EIP7702_DELEGATION_PREFIX}${DELEGATE.slice(2)}` as Hex,
            storageDiffs: [],
          },
          {
            address: BOB,
            preCode: "0x",
            postCode: `${EIP7702_DELEGATION_PREFIX}${ZERO_ADDRESS.slice(2)}` as Hex,
            storageDiffs: [],
          },
        ],
      }),
    );

    expect(effects.eip7702Delegations).toEqual([
      { account: ALICE, delegate: DELEGATE, source: "stateDiff", attribution: "observed" },
    ]);
  });

  it("keeps unknown authority evidence separate from observed delegation to the same address", () => {
    const effects = extractEffects(
      { ...baseTx, authorizationList: [{ chainId: 1, address: DELEGATE, nonce: 1 }] },
      baseSim({
        stateDiffs: [
          {
            address: ALICE,
            postCode: (EIP7702_DELEGATION_PREFIX + DELEGATE.slice(2)) as Hex,
            storageDiffs: [],
          },
        ],
      }),
    );
    expect(effects.eip7702Delegations.map((d) => d.attribution)).toEqual(["observed", "unknown"]);
  });

  it("attributes EIP-7702 authorizationList entries to auth.authority when stateDiff is absent", () => {
    const effects = extractEffects(
      {
        from: BOB,
        to: ALICE,
        authorizationList: [{ chainId: 1, address: DELEGATE, nonce: 1, authority: ALICE }],
      },
      baseSim(),
    );

    expect(effects.eip7702Delegations).toEqual([
      { account: ALICE, delegate: DELEGATE, source: "authorizationList", attribution: "supplied" },
    ]);
  });

  it("detects nested native transfers, DELEGATECALL, CALLCODE, SELFDESTRUCT value, and CREATE without to, while skipping reverted sub-frames", () => {
    const effects = extractEffects(
      baseTx,
      baseSim({
        callTrace: {
          type: "CALL",
          from: ALICE,
          to: TOKEN,
          value: 100n,
          calls: [
            {
              type: "DELEGATECALL",
              from: TOKEN,
              to: DELEGATE,
            },
            {
              type: "CALLCODE",
              from: TOKEN,
              to: SPENDER,
            },
            {
              type: "SELFDESTRUCT",
              from: TOKEN,
              to: BOB,
              value: 500n,
            },
            {
              type: "CREATE2",
              from: ALICE,
              value: 250n,
            },
            {
              type: "CALL",
              from: ALICE,
              to: BOB,
              value: 9999n,
              error: "execution reverted",
              calls: [
                {
                  type: "DELEGATECALL",
                  from: BOB,
                  to: DELEGATE,
                },
                {
                  type: "SELFDESTRUCT",
                  from: BOB,
                  to: SPENDER,
                  value: 8888n,
                },
              ],
            },
          ],
        },
      }),
    );

    expect(effects.nativeTransfers).toEqual([
      { from: ALICE, to: TOKEN, value: 100n },
      { from: TOKEN, to: BOB, value: 500n },
      { from: ALICE, to: null, value: 250n },
    ]);
    expect(effects.delegateCalls).toEqual([
      { opcode: "DELEGATECALL", caller: TOKEN, target: DELEGATE },
      { opcode: "CALLCODE", caller: TOKEN, target: SPENDER },
    ]);
    expect(effects.selfDestructs).toEqual([{ contract: TOKEN, beneficiary: BOB }]);
  });
});
