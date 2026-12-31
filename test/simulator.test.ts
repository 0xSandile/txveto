import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  MethodNotFoundRpcError,
  MethodNotSupportedRpcError,
  padHex,
} from "viem";
import { describe, expect, it } from "vitest";
import {
  createAnvilForkSimulator,
  createDebugTraceSimulator,
  createEthSimulateSimulator,
  createSimulator,
  formatReport,
  isMethodUnsupportedError,
  TRANSFER_TOPIC,
  TxVetoBlockedError,
  toJsonSafe,
  ZERO_SLOT,
} from "../src/index.js";
import type { Address, Hex, TxInput, VetoReport } from "../src/types.js";

const ALICE: Address = "0x1111111111111111111111111111111111111111";
const BOB: Address = "0x2222222222222222222222222222222222222222";
const TOKEN: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETH_NATIVE: Address = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const tx: TxInput = { from: ALICE, to: TOKEN, data: "0xa9059cbb" };

describe("simulators", () => {
  it("parses eth_simulateV1 responses, reports capabilities, and serializes full EIP-7702 authorizations", async () => {
    let seenCallObj: Record<string, unknown> | undefined;
    const client = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          if (method === "eth_chainId") return "0x1";
          if (method === "eth_simulateV1") {
            const payload = (
              params as [{ blockStateCalls: [{ calls: [Record<string, unknown>] }] }]
            )[0];
            seenCallObj = payload.blockStateCalls[0].calls[0];
            return [
              {
                number: "0x10",
                calls: [
                  {
                    status: "0x01",
                    gasUsed: "0x5208",
                    logs: [
                      {
                        address: TOKEN,
                        topics: [
                          TRANSFER_TOPIC,
                          padHex(ALICE, { size: 32 }),
                          padHex(BOB, { size: 32 }),
                        ],
                        data: encodeAbiParameters([{ type: "uint256" }], [50n]),
                      },
                      {
                        address: ETH_NATIVE,
                        topics: [
                          TRANSFER_TOPIC,
                          padHex(ALICE, { size: 32 }),
                          padHex(BOB, { size: 32 }),
                        ],
                        data: encodeAbiParameters([{ type: "uint256" }], [1000n]),
                      },
                    ],
                  },
                ],
              },
            ];
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
    });

    const authTx: TxInput = {
      ...tx,
      authorizationList: [
        {
          chainId: 1n,
          address: BOB,
          nonce: 7n,
          yParity: 1,
          r: "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex,
          s: "0x00000000000000000000000000000000000000000000000000000000000000bb" as Hex,
        },
      ],
    };

    const sim = createEthSimulateSimulator(client);
    const result = await sim.simulate(authTx);
    expect(result.ok).toBe(true);
    expect(result.revertReason).toBeUndefined();
    expect(result.backend).toBe("eth_simulateV1");
    expect(result.capabilities).toEqual({
      callTrace: false,
      stateDiffs: false,
      nativeTransfers: true,
    });
    expect(result.blockNumber).toBe(16n);
    expect(result.gasUsed).toBe(21_000n);
    expect(result.logs).toHaveLength(2);
    expect(seenCallObj?.type).toBe("0x4");
    expect(seenCallObj?.authorizationList).toEqual([
      {
        chainId: "0x1",
        address: BOB,
        nonce: "0x7",
        yParity: "0x1",
        r: "0xaa",
        s: "0xbb",
      },
    ]);
  });

  it("returns ok: false instead of throwing on eth_simulateV1 RPC error", async () => {
    const client = createPublicClient({
      transport: custom({
        async request() {
          throw new Error("RPC node offline");
        },
      }),
    });

    const sim = createEthSimulateSimulator(client);
    const result = await sim.simulate(tx);
    expect(result.ok).toBe(false);
    expect(result.capabilities).toEqual({
      callTrace: false,
      stateDiffs: false,
      nativeTransfers: true,
    });
    expect(result.error).toContain("request failed");
    expect(result.error).not.toContain("RPC node offline");
  });

  it("pins eth_blockNumber, skips reverted sub-frame logs, and normalizes prestateTracer diffs", async () => {
    const seenBlockTags: unknown[] = [];
    const client = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          if (method === "eth_chainId") return "0x1";
          if (method === "eth_blockNumber") {
            return "0x1234";
          }
          if (method === "debug_traceCall") {
            const p = params as [unknown, unknown, { tracer?: string }];
            seenBlockTags.push(p[1]);
            const config = p[2];
            if (config.tracer === "callTracer") {
              return {
                type: "CALL",
                from: ALICE,
                to: TOKEN,
                value: "0x0",
                gasUsed: "0x6000",
                logs: [
                  {
                    address: TOKEN,
                    topics: [
                      TRANSFER_TOPIC,
                      padHex(ALICE, { size: 32 }),
                      padHex(BOB, { size: 32 }),
                    ],
                    data: encodeAbiParameters([{ type: "uint256" }], [99n]),
                  },
                ],
                calls: [
                  { type: "DELEGATECALL", from: TOKEN, to: BOB },
                  {
                    type: "CALL",
                    from: TOKEN,
                    to: BOB,
                    error: "execution reverted",
                    logs: [
                      {
                        address: TOKEN,
                        topics: [
                          TRANSFER_TOPIC,
                          padHex(ALICE, { size: 32 }),
                          padHex(BOB, { size: 32 }),
                        ],
                        data: encodeAbiParameters([{ type: "uint256" }], [777n]),
                      },
                    ],
                    calls: [
                      {
                        // Succeeded child inside a reverted parent must also have logs ignored
                        type: "CALL",
                        from: BOB,
                        to: TOKEN,
                        logs: [
                          {
                            address: TOKEN,
                            topics: [
                              TRANSFER_TOPIC,
                              padHex(ALICE, { size: 32 }),
                              padHex(BOB, { size: 32 }),
                            ],
                            data: encodeAbiParameters([{ type: "uint256" }], [888n]),
                          },
                        ],
                      },
                    ],
                  },
                ],
              };
            }
            if (config.tracer === "prestateTracer") {
              return {
                pre: {
                  [TOKEN.toUpperCase()]: {
                    storage: {
                      // Unpadded 0x0 == ZERO_SLOT -> should NOT report a diff
                      "0x0": "0x0",
                      "0x1": "0x00000000000000000000000000000000000000000000000000000000000000AA",
                    },
                  },
                },
                post: {
                  [TOKEN.toLowerCase()]: {
                    storage: {
                      [ZERO_SLOT]: ZERO_SLOT,
                      [padHex("0x1", { size: 32 })]: padHex("0xbb", { size: 32 }),
                    },
                  },
                },
              };
            }
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
    });

    const sim = createDebugTraceSimulator(client);
    const result = await sim.simulate(tx);
    expect(result.ok).toBe(true);
    expect(result.backend).toBe("debug_traceCall");
    expect(result.capabilities).toEqual({ callTrace: true, stateDiffs: true });
    expect(result.blockNumber).toBe(0x1234n);
    expect(seenBlockTags).toEqual(["0x1234", "0x1234"]);
    // Only the non-reverted top-level log is kept; both reverted sub-frame and its child are skipped
    expect(result.logs).toHaveLength(1);
    expect(result.callTrace?.calls).toHaveLength(2);
    // Mixed-case pre/post merged into 1 account; 0x0 vs ZERO_SLOT ignored; slot 0x1 diff kept
    expect(result.stateDiffs).toHaveLength(1);
    expect(result.stateDiffs[0]?.address).toBe(TOKEN.toLowerCase());
    expect(result.stateDiffs[0]?.storageDiffs).toHaveLength(1);
    expect(result.stateDiffs[0]?.storageDiffs[0]).toEqual({
      slot: padHex("0x1", { size: 32 }),
      pre: padHex("0xaa", { size: 32 }),
      post: padHex("0xbb", { size: 32 }),
    });
  });

  it("fails closed when prestateTracer returns a non-diff or empty response", async () => {
    const client = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          if (method === "eth_chainId") return "0x1";
          if (method === "eth_blockNumber") return "0x1";
          if (method === "debug_traceCall") {
            const config = (params as unknown[])[2] as { tracer?: string };
            if (config.tracer === "callTracer") {
              return { type: "CALL", from: ALICE, to: TOKEN, gasUsed: "0x5208" };
            }
            // Flat non-diff prestate object missing pre/post keys
            return { [TOKEN]: { balance: "0x1" } };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
    });

    const sim = createDebugTraceSimulator(client);
    const result = await sim.simulate(tx);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("prestateTracer");
  });

  it("prefers debug_traceCall in auto mode and falls back to eth_simulateV1 on unsupported errors", async () => {
    const seenMethods: string[] = [];
    const debugSupportedClient = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          if (method === "eth_chainId") return "0x1";
          seenMethods.push(method);
          if (method === "eth_blockNumber") return "0x5";
          if (method === "debug_traceCall") {
            const config = (params as unknown[])[2] as { tracer?: string };
            if (config.tracer === "callTracer") {
              return { type: "CALL", from: ALICE, to: TOKEN, gasUsed: "0x5208" };
            }
            return { pre: {}, post: {} };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      }),
    });

    const autoSim1 = createSimulator({
      rpcUrl: "http://unused.local",
      backend: "auto",
      client: debugSupportedClient,
    });
    const res1 = await autoSim1.simulate(tx);
    expect(res1.ok).toBe(true);
    expect(res1.backend).toBe("debug_traceCall");
    expect(autoSim1.name).toBe("auto");
    expect(seenMethods).not.toContain("eth_simulateV1");

    // Fallback on viem MethodNotFoundRpcError (spaces around '/') and MethodNotSupportedRpcError (-32004)
    for (const rpcErr of [
      new MethodNotFoundRpcError(new Error("unknown method debug_traceCall")),
      new MethodNotSupportedRpcError(new Error("method disabled")),
    ]) {
      expect(isMethodUnsupportedError(rpcErr)).toBe(true);
      const fallbackClient = createPublicClient({
        transport: custom({
          async request({ method }) {
            if (method === "eth_chainId") return "0x1";
            if (method === "eth_blockNumber") return "0x5";
            if (method === "debug_traceCall") {
              throw rpcErr;
            }
            if (method === "eth_simulateV1") {
              return [{ number: "0x5", calls: [{ status: "0x1", gasUsed: "0x5208", logs: [] }] }];
            }
            throw new Error(`Unexpected method: ${method}`);
          },
        }),
      });

      const autoSim2 = createSimulator({
        rpcUrl: "http://unused.local",
        backend: "auto",
        client: fallbackClient,
      });
      const res2 = await autoSim2.simulate(tx);
      expect(res2.ok).toBe(true);
      expect(res2.backend).toBe("eth_simulateV1");
      expect(res2.capabilities).toEqual({
        callTrace: false,
        stateDiffs: false,
        nativeTransfers: true,
      });
      expect(autoSim2.name).toBe("auto");
    }
  });

  it("handles anvil ENOENT, fails fast without disclosing stderr on early exit, and restores SIGINT/SIGTERM listeners", async () => {
    const baseSigInt = process.listenerCount("SIGINT");
    const baseSigTerm = process.listenerCount("SIGTERM");

    const missingSim = createAnvilForkSimulator("http://127.0.0.1:8545", {
      anvilBinary: "nonexistent-anvil-binary-txveto-test",
    });
    const missingRes = await missingSim.simulate(tx);
    expect(missingRes.ok).toBe(false);
    expect(missingRes.backend).toBe("anvil");
    expect(missingRes.error).toContain("anvil not found on PATH");
    expect(process.listenerCount("SIGINT")).toBe(baseSigInt);
    expect(process.listenerCount("SIGTERM")).toBe(baseSigTerm);

    // Early crash script: prints stderr and exits immediately, must NOT wait full startupTimeoutMs
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "txveto-anvil-test-"));
    try {
      const fakeAnvil = path.join(tmpDir, "fake-anvil.mjs");
      await writeFile(
        fakeAnvil,
        `#!${process.execPath}\nprocess.stderr.write("fork rpc unauthorized (401)\\n");\nprocess.exit(1);\n`,
        "utf8",
      );
      await chmod(fakeAnvil, 0o755);

      const started = Date.now();
      const crashSim = createAnvilForkSimulator("http://127.0.0.1:8545", {
        anvilBinary: fakeAnvil,
        startupTimeoutMs: 10_000,
      });
      const crashRes = await crashSim.simulate(tx);
      const elapsed = Date.now() - started;

      expect(crashRes.ok).toBe(false);
      expect(crashRes.error).toContain("exit code 1");
      expect(crashRes.error).not.toContain("fork rpc unauthorized");
      expect(elapsed).toBeLessThan(3_000);
      expect(process.listenerCount("SIGINT")).toBe(baseSigInt);
      expect(process.listenerCount("SIGTERM")).toBe(baseSigTerm);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("formatter and TxVetoBlockedError", () => {
  it("forces ANSI color when color: true in non-TTY, renders reverts/creates/ERC-1155/Permit2, and handles toJsonSafe(undefined)", () => {
    const report: VetoReport = {
      schemaVersion: 2,
      policyName: "test",
      coverage: "complete",
      checks: [],
      decision: "WARN",
      tx: { from: ALICE, to: null },
      simulation: { ok: true, backend: "debug_traceCall", logs: [], stateDiffs: [] },
      effects: {
        reverted: true,
        revertReason: "insufficient balance",
        nativeTransfers: [{ from: ALICE, to: null, value: 1_000_000_000_000_000_000n }],
        erc20Transfers: [],
        erc721Transfers: [],
        erc1155Transfers: [
          { token: TOKEN, operator: ALICE, from: ALICE, to: BOB, id: 42n, amount: 3n },
        ],
        approvals: [
          {
            standard: "PERMIT2",
            token: TOKEN,
            owner: ALICE,
            spender: BOB,
            amount: 1n << 159n,
            isUnlimited: true,
          },
        ],
        proxySlotChanges: [],
        eip7702Delegations: [],
        delegateCalls: [],
        selfDestructs: [],
        touchedContracts: [],
      },
      findings: [
        {
          rule: "delegate-call",
          severity: "WARN",
          message: "Transaction performs DELEGATECALL",
        },
      ],
      evaluatedAt: "2026-01-01T00:00:00.000Z",
    };

    const colored = formatReport(report, { color: true });
    expect(colored.includes("\u001b[")).toBe(true);

    const plain = formatReport(report, { color: false });
    expect(plain).toContain("REVERTED: insufficient balance");
    expect(plain).toContain("-> <create>");
    expect(plain).toContain("ERC-1155 transfer: id 42 x3");
    expect(plain).toContain("0x1111…1111 -> 0x2222…2222");
    expect(plain).toContain("Permit2 approval: UNLIMITED");

    expect(toJsonSafe(undefined)).toBeUndefined();

    const blockedErr = new TxVetoBlockedError(report);
    expect(blockedErr.message).toContain("delegate-call: Transaction performs DELEGATECALL");
  });
});
