import {
  BaseError,
  createWalletClient,
  custom,
  encodeAbiParameters,
  maxUint256,
  padHex,
  parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { describe, expect, it } from "vitest";
import { APPROVAL_TOPIC, getPreset } from "../src/index.js";
import type { Address, Hex, Simulator, TxInput } from "../src/types.js";
import * as viemExports from "../src/viem/index.js";
import {
  createTxVetoTransport,
  inspectRpcWriteMethod,
  TxVetoBlockedError,
  txInputFromRawSignedTx,
  txInputFromRpcObject,
} from "../src/viem/index.js";

const TEST_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const SPONSOR_PK = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const account = privateKeyToAccount(TEST_PK);
const sponsorAccount = privateKeyToAccount(SPONSOR_PK);
const USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ATTACKER: Address = "0xdead00000000000000000000000000000000beef";

describe("viem middleware", () => {
  it("does not export removed withTxVeto helper", () => {
    expect("withTxVeto" in viemExports).toBe(false);
  });

  it("blocks unsafe eth_sendTransaction with TxVetoBlockedError without forwarding", async () => {
    let forwarded = false;
    const simulator: Simulator = {
      name: "custom",
      async simulate(tx) {
        return {
          ok: true,
          backend: "custom",
          capabilities: { callTrace: true, stateDiffs: true },
          chainId: 1,
          callTrace: { type: "CALL", from: tx.from, to: tx.to ?? undefined, value: tx.value },
          logs: [
            {
              address: USDC,
              topics: [
                APPROVAL_TOPIC,
                padHex(account.address, { size: 32 }),
                padHex(ATTACKER, { size: 32 }),
              ],
              data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
            },
          ],
          stateDiffs: [],
        };
      },
    };

    const client = createWalletClient({
      account,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request() {
            forwarded = true;
            return "0xhash";
          },
        }),
        { simulator, policy: getPreset("strict-agent") },
      ),
    });

    await expect(
      client.request({
        method: "eth_sendTransaction",
        params: [{ from: account.address, to: USDC, data: "0x095ea7b3" }],
      }),
    ).rejects.toBeInstanceOf(TxVetoBlockedError);
    expect(forwarded).toBe(false);
  });

  it("blocks client.sendTransaction() and exposes TxVetoBlockedError via BaseError.walk", async () => {
    let forwardedWrite = false;
    const simulator: Simulator = {
      name: "custom",
      async simulate(tx) {
        return {
          ok: true,
          backend: "custom",
          capabilities: { callTrace: true, stateDiffs: true },
          chainId: 1,
          callTrace: { type: "CALL", from: tx.from, to: tx.to ?? undefined, value: tx.value },
          logs: [],
          stateDiffs: [],
        };
      },
    };

    const client = createWalletClient({
      account: account.address,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request({ method }) {
            if (method === "eth_chainId") return "0x1";
            forwardedWrite = true;
            return "0xhash";
          },
        }),
        { simulator, policy: getPreset("strict-agent") },
      ),
    });

    let caught: unknown;
    try {
      await client.sendTransaction({
        to: ATTACKER,
        value: parseEther("2"), // exceeds strict-agent 0.1 ETH cap
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BaseError);
    const vetoErr = (caught as BaseError).walk((e) => e instanceof TxVetoBlockedError);
    expect(vetoErr).toBeInstanceOf(TxVetoBlockedError);
    expect(forwardedWrite).toBe(false);
  });

  it("blocks unsafe signed eth_sendRawTransaction and eth_sendRawTransactionSync and extracts fee fields", async () => {
    let forwarded = false;
    const seenTxs: TxInput[] = [];
    const simulator: Simulator = {
      name: "custom",
      async simulate(tx) {
        seenTxs.push(tx);
        return {
          ok: true,
          backend: "custom",
          capabilities: { callTrace: true, stateDiffs: true },
          chainId: 1,
          callTrace: { type: "CALL", from: tx.from, to: tx.to ?? undefined, value: tx.value },
          logs: [],
          stateDiffs: [],
        };
      },
    };

    const rawSigned = await account.signTransaction({
      chainId: 1,
      nonce: 0,
      to: ATTACKER,
      value: parseEther("2"), // exceeds strict-agent 0.1 ETH cap
      gas: 21_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });

    const client = createWalletClient({
      account,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request() {
            forwarded = true;
            return "0xhash";
          },
        }),
        { simulator, policy: getPreset("strict-agent") },
      ),
    });

    for (const method of ["eth_sendRawTransaction", "eth_sendRawTransactionSync"] as const) {
      seenTxs.length = 0;
      await expect(
        client.request({
          method: method as never,
          params: [rawSigned] as never,
        }),
      ).rejects.toBeInstanceOf(TxVetoBlockedError);
      const seenTx = seenTxs[0];
      expect(seenTx?.from.toLowerCase()).toBe(account.address.toLowerCase());
      expect(seenTx?.maxFeePerGas).toBe(10_000_000_000n);
      expect(seenTx?.maxPriorityFeePerGas).toBe(1_000_000_000n);
      expect(forwarded).toBe(false);
    }
  });

  it("intercepts wallet_sendTransaction and wallet_sendCalls (EIP-5792)", async () => {
    let forwarded = false;
    const simulator: Simulator = {
      name: "custom",
      async simulate(tx) {
        return {
          ok: true,
          backend: "custom",
          capabilities: { callTrace: true, stateDiffs: true },
          chainId: 1,
          callTrace: { type: "CALL", from: tx.from, to: tx.to ?? undefined, value: tx.value },
          logs: [],
          stateDiffs: [],
        };
      },
    };

    const client = createWalletClient({
      account,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request() {
            forwarded = true;
            return "0xok";
          },
        }),
        { simulator, policy: getPreset("strict-agent") },
      ),
    });

    // wallet_sendTransaction blocked on excessive ETH
    await expect(
      client.request({
        method: "wallet_sendTransaction" as never,
        params: [{ from: account.address, to: ATTACKER, value: "0xde0b6b3a7640000" }] as never, // 1 ETH
      }),
    ).rejects.toBeInstanceOf(TxVetoBlockedError);
    expect(forwarded).toBe(false);

    // Multiple calls require shared-state evidence.
    await expect(
      client.request({
        method: "wallet_sendCalls" as never,
        params: [
          {
            from: account.address,
            chainId: "0x1",
            calls: [
              { to: ATTACKER, value: "0x1" },
              { to: ATTACKER, value: "0xde0b6b3a7640000" }, // 1 ETH -> BLOCK
            ],
          },
        ] as never,
      }),
    ).rejects.toMatchObject({
      report: { findings: [{ rule: "insufficient-simulation-coverage" }] },
    });
    expect(forwarded).toBe(false);

    // A safe single call can use the ordinary simulator.
    const okRes = await client.request({
      method: "wallet_sendCalls" as never,
      params: [
        {
          from: account.address,
          chainId: "0x1",
          calls: [{ to: ATTACKER, value: "0x1" }],
        },
      ] as never,
    });
    expect(okRes).toBe("0xok");
    expect(forwarded).toBe(true);
  });

  it("decodes signed EIP-7702 Type-4 raw transactions preserving r/s/yParity and recovering authority", async () => {
    const auth = await account.signAuthorization({
      contractAddress: ATTACKER,
      chainId: 1,
      nonce: 3,
    });
    // Sponsored EIP-7702 tx: sponsorAccount signs outer tx, account signs authorization
    const raw7702 = await sponsorAccount.signTransaction({
      chainId: 1,
      nonce: 0,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      gas: 50_000n,
      to: account.address,
      authorizationList: [auth],
      type: "eip7702",
    });

    const decoded = await txInputFromRawSignedTx(raw7702);
    expect(decoded.from.toLowerCase()).toBe(sponsorAccount.address.toLowerCase());
    expect(decoded.authorizationList).toHaveLength(1);
    const decodedAuth = decoded.authorizationList?.[0];
    expect(decodedAuth?.address.toLowerCase()).toBe(ATTACKER.toLowerCase());
    expect(decodedAuth?.chainId).toBe(1n);
    expect(decodedAuth?.nonce).toBe(3n);
    expect(decodedAuth?.r).toBeDefined();
    expect(decodedAuth?.s).toBeDefined();
    expect(decodedAuth?.yParity).toBeTypeOf("number");
    expect(decodedAuth?.authority?.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it("rejects conflicting data/input, malformed quantities, and bad authorizationList without uncaught throws", async () => {
    // Conflicting data vs input smuggling -> fail closed (undefined)
    expect(
      txInputFromRpcObject({
        from: account.address,
        to: USDC,
        data: "0x",
        input: "0x095ea7b3",
      }),
    ).toBeUndefined();

    // Matching data and input (case-insensitive) -> allowed
    const matching = txInputFromRpcObject({
      from: account.address,
      to: USDC,
      data: "0x095EA7B3",
      input: "0x095ea7b3",
      gasPrice: "0x3b9aca00",
    });
    expect(matching?.data).toBe("0x095ea7b3");
    expect(matching?.gasPrice).toBe(1_000_000_000n);

    // Odd-length or non-hex calldata rejected
    expect(
      txInputFromRpcObject({ from: account.address, to: USDC, data: "0x123" }),
    ).toBeUndefined();
    expect(
      txInputFromRpcObject({ from: account.address, to: USDC, data: "deadbeef" }),
    ).toBeUndefined();

    // Malformed or negative quantities rejected (not silently coerced to undefined/0)
    expect(
      txInputFromRpcObject({ from: account.address, to: USDC, value: "0x123g" }),
    ).toBeUndefined();
    expect(txInputFromRpcObject({ from: account.address, to: USDC, value: "-1" })).toBeUndefined();
    expect(txInputFromRpcObject({ from: account.address, to: USDC, value: "0x" })).toBeUndefined();

    // Malformed authorizationList fails closed without throwing uncaught exceptions
    const simulator: Simulator = {
      name: "custom",
      async simulate() {
        throw new Error("should not run");
      },
    };
    const badAuthReport = await inspectRpcWriteMethod(
      "eth_sendTransaction",
      [
        {
          from: account.address,
          to: USDC,
          authorizationList: [{ address: ATTACKER, chainId: "not-hex" }],
        },
      ],
      { simulator, policy: getPreset("strict-agent") },
    );
    expect(badAuthReport?.decision).toBe("BLOCK");
    expect(badAuthReport?.findings[0]?.rule).toBe("invalid-transaction");

    // Non-array authorizationList also fails closed
    expect(
      txInputFromRpcObject({
        from: account.address,
        to: USDC,
        authorizationList: "not-an-array" as unknown as readonly [],
      }),
    ).toBeUndefined();
  });

  it("forwards safe eth_sendTransaction unchanged and includes WARN reasons when blockOnWarn triggers", async () => {
    let forwarded = false;
    const simulator: Simulator = {
      name: "custom",
      async simulate() {
        return {
          ok: true,
          backend: "custom",
          capabilities: { callTrace: true, stateDiffs: true },
          chainId: 1,
          logs: [],
          callTrace: {
            type: "CALL",
            from: account.address,
            to: ATTACKER,
            calls: [{ type: "DELEGATECALL", from: ATTACKER, to: USDC }],
          },
          stateDiffs: [],
        };
      },
    };

    const allowWarnClient = createWalletClient({
      account,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request() {
            forwarded = true;
            return "0x000000000000000000000000000000000000000000000000000000000000cafe" as Hex;
          },
        }),
        { simulator, policy: getPreset("strict-agent") },
      ),
    });

    const hash = await allowWarnClient.request({
      method: "eth_sendTransaction",
      params: [{ from: account.address, to: ATTACKER, value: "0x0" }],
    });
    expect(hash).toBe("0x000000000000000000000000000000000000000000000000000000000000cafe");
    expect(forwarded).toBe(true);

    const blockWarnClient = createWalletClient({
      account,
      chain: mainnet,
      transport: createTxVetoTransport(
        custom({
          async request() {
            return "0xshouldnot";
          },
        }),
        { simulator, policy: getPreset("strict-agent"), blockOnWarn: true },
      ),
    });

    await expect(
      blockWarnClient.request({
        method: "eth_sendTransaction",
        params: [{ from: account.address, to: ATTACKER, value: "0x0" }],
      }),
    ).rejects.toThrow(/delegate-call/);
  });
});
