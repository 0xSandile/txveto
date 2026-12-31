import { createPublicClient, custom, encodeAbiParameters, padHex, parseEther, toHex } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  createSimulator,
  evaluatePolicy,
  extractEffects,
  formatReport,
  parsePolicyObject,
  type SimulationResult,
  type Simulator,
  serializeReportJson,
  TRANSFER_TOPIC,
  type TxInput,
  TxVetoBlockedError,
  vetoTransaction,
} from "../src/index.js";
import {
  createTxVetoTransport,
  inspectRpcWriteMethod,
  txInputFromRpcObject,
} from "../src/viem/index.js";

const from = "0x1111111111111111111111111111111111111111";
const to = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const tx: TxInput = { from, to };
const complete = (input: TxInput = tx): SimulationResult => ({
  ok: true,
  backend: "custom",
  chainId: 1,
  blockNumber: 1n,
  capabilities: { callTrace: true, stateDiffs: true },
  callTrace: { type: "CALL", from: input.from, to: input.to ?? undefined, value: input.value },
  logs: [],
  stateDiffs: [],
  gasUsed: 21000n,
});
function run(input: TxInput, result: SimulationResult, policy = parsePolicyObject({})) {
  return vetoTransaction({
    tx: input,
    policy,
    simulator: { name: "custom", simulate: async () => result },
  });
}

describe("coverage and financial reporting", () => {
  it("distinguishes unknown, partial and complete empty evidence", async () => {
    const unknown = { ...complete(), capabilities: undefined };
    const blocked = await run(tx, unknown);
    expect(blocked.decision).toBe("BLOCK");
    expect(blocked.coverage).toBe("partial");
    expect(blocked.checks).toContainEqual({
      rule: "proxy-upgrade",
      status: "incomplete",
      missing: ["stateDiffs"],
    });
    expect((await run(tx, { ...complete(), callTrace: undefined })).decision).toBe("BLOCK");
    const partial = await run(
      tx,
      unknown,
      parsePolicyObject({ rules: { allowPartialSimulation: true } }),
    );
    expect(partial.decision).toBe("ALLOW");
    expect(formatReport(partial)).toContain("incomplete");
    expect(formatReport(partial)).not.toContain("all policy rules passed");
    const full = await run(tx, complete());
    expect(full.coverage).toBe("complete");
    expect(full.checks.every((c) => c.status === "passed")).toBe(true);
  });
  it("ignores gas usage from failed simulations when checking a supplied fee cap", () => {
    const input = { ...tx, gas: 21000n, gasPrice: 1n };
    const failed: SimulationResult = { ...complete(), ok: false, failure: "rpc", gasUsed: 22000n };
    const report = evaluatePolicy(
      input,
      failed,
      extractEffects(input, failed),
      parsePolicyObject({ rules: { maxGasFeeEth: "1" } }),
    );
    expect(report.decision).toBe("BLOCK");
    expect(report.checks).toContainEqual({ rule: "max-gas-fee-eth", status: "passed" });
  });
  it("requires a real gas ceiling, even when estimated consumption is available", async () => {
    const policy = parsePolicyObject({
      rules: { allowPartialSimulation: true, maxGasFeeEth: "0.000000000000021" },
    });
    for (const fees of [{ gas: 21000n }, { gasPrice: 1n }, {}]) {
      const report = await run({ ...tx, ...fees }, complete(), policy);
      expect(report.decision).toBe("BLOCK");
      expect(report.coverage).toBe("partial");
      expect(
        report.checks.find((c) => c.rule === "max-gas-fee-eth")?.missing?.length,
      ).toBeGreaterThan(0);
    }
    for (const fees of [{ gasPrice: 1n }, { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }]) {
      const at = await run({ ...tx, ...fees, gas: 21000n }, complete(), policy);
      expect(at.maxExecutionFeeWei).toBe(21000n);
      expect(at.decision).toBe("ALLOW");
      expect((await run({ ...tx, ...fees, gas: 21001n }, complete(), policy)).decision).toBe(
        "BLOCK",
      );
    }
  });
  it("normalizes custom failures, keeps callbacks and diagnostics free of provider details", async () => {
    const marker = "private-provider-marker";
    for (const throws of [true, false]) {
      const onReport = vi.fn();
      const report = await inspectRpcWriteMethod("eth_sendTransaction", [tx], {
        policy: "strict-agent",
        onReport,
        simulator: {
          name: "custom",
          async simulate() {
            if (throws) throw new Error(marker);
            return { ...complete(), ok: false, error: marker };
          },
        },
      });
      expect(onReport).toHaveBeenCalledExactlyOnceWith(report);
      expect(report?.decision).toBe("BLOCK");
      expect(
        JSON.stringify(report, (_, v) => (typeof v === "bigint" ? String(v) : v)),
      ).not.toContain(marker);
    }
  });
  it("keeps requested authorization evidence without inventing a sponsor or a transfer", () => {
    const request = {
      ...tx,
      value: 5n,
      authorizationList: [{ chainId: 1, address: token, nonce: 1 }],
    } as const;
    for (const result of [
      { ...complete(), ok: false },
      { ...complete(), revertReason: "revert", callTrace: undefined },
    ]) {
      const effects = extractEffects(request, result);
      expect(effects.nativeTransfers).toEqual([]);
      expect(effects.eip7702Delegations).toEqual([
        { account: null, delegate: token, source: "authorizationList", attribution: "unknown" },
      ]);
    }
  });
  it("keeps the opcode in both the policy finding and human output", async () => {
    const r = await run(tx, {
      ...complete(),
      callTrace: { type: "CALL", from, to, calls: [{ type: "CALLCODE", from: to, to: token }] },
    });
    expect(formatReport(r)).toContain("CALLCODE:");
    expect(r.findings[0]?.message).toContain("CALLCODE");
  });
});

function simulatorFor(
  handler: (method: string, params: unknown[]) => unknown,
  backend: "debug_traceCall" | "eth_simulateV1" | "auto" = "debug_traceCall",
) {
  const client = createPublicClient({
    transport: custom(
      {
        async request({ method, params }) {
          return method === "eth_chainId" ? "0x1" : handler(method, params as unknown[]);
        },
      },
      { retryCount: 0 },
    ),
  });
  return createSimulator({ rpcUrl: "http://unused.invalid", client, backend });
}
describe("RPC evidence", () => {
  it("preserves typed context and interleaves parent and child logs by position", async () => {
    const log = (data: string, position: string) => ({ address: to, topics: [], data, position });
    const accessList = [{ address: to, storageKeys: [] }] as const;
    const calls: unknown[] = [];
    const simulator = simulatorFor((method, params) => {
      if (method === "eth_blockNumber") return "0x10";
      calls.push(params[0]);
      return (params[2] as { tracer: string }).tracer === "prestateTracer"
        ? { pre: {}, post: {} }
        : {
            type: "CALL",
            from,
            to,
            logs: [log("0x01", "0x0"), log("0x03", "0x1")],
            calls: [{ type: "CALL", from: to, to: token, logs: [log("0x02", "0x0")] }],
          };
    });
    const input = txInputFromRpcObject({
      from,
      to,
      type: "0x2",
      chainId: "0x1",
      nonce: "0x8",
      maxFeePerGas: "0x4",
      maxPriorityFeePerGas: "0x1",
      accessList,
    });
    if (!input) throw new Error("Unexpected invalid request");
    const result = await simulator.simulate(input);
    expect(result.logs.map((l) => l.data)).toEqual(["0x01", "0x02", "0x03"]);
    expect(calls).toHaveLength(2);
    for (const call of calls)
      expect(call).toEqual({
        from,
        to,
        type: "0x2",
        chainId: "0x1",
        nonce: "0x8",
        maxFeePerGas: "0x4",
        maxPriorityFeePerGas: "0x1",
        accessList,
      });
  });
  it("stops on chain mismatch, mixed fees and blob requests", async () => {
    const handler = vi.fn();
    const simulator = simulatorFor(handler);
    const report = await vetoTransaction({
      tx: { ...tx, chainId: 2 },
      policy: parsePolicyObject({ failOpen: true }),
      simulator,
    });
    expect(report.decision).toBe("BLOCK");
    expect(report.simulation.failure).toBe("chain-mismatch");
    expect(
      txInputFromRpcObject({ from, to, gasPrice: "0x1", maxFeePerGas: "0x1" }),
    ).toBeUndefined();
    expect(txInputFromRpcObject({ from, to, type: "0x3" })).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });
  it("does not retry against latest if the snapshot cannot be pinned", async () => {
    const methods: string[] = [];
    const result = await simulatorFor((method) => {
      methods.push(method);
      throw Error("offline");
    }, "auto").simulate(tx);
    expect(result.ok).toBe(false);
    expect(methods).toEqual(["eth_blockNumber"]);
  });
  it("rejects incomplete trace and simulation envelopes", async () => {
    const debug = simulatorFor((method) =>
      method === "eth_blockNumber" ? "0x1" : { pre: {}, post: {} },
    );
    expect((await debug.simulate(tx)).failure).toBe("invalid-response");
    const partial = simulatorFor(
      () => [{ number: "0x1", calls: [{ gasUsed: "0x1", logs: [] }] }],
      "eth_simulateV1",
    );
    expect((await partial.simulate(tx)).failure).toBe("invalid-response");
  });
  it("keeps method and status without logging request data", async () => {
    const simulator = simulatorFor(() => {
      throw Object.assign(Error("URL: https://example.org/private-marker"), { status: 401 });
    });
    const r = await vetoTransaction({ tx, simulator, policy: "strict-agent" });
    expect(serializeReportJson(r)).not.toContain("private-marker");
    expect(formatReport(r)).toContain("HTTP 401");
  });
});

describe("wallet groups", () => {
  const item = { to, value: toHex(parseEther("0.06")) };
  const params = [{ from, chainId: "0x1", calls: [item, item] }];
  const simulate = vi.fn(async () => complete());
  const inspect = (simulateCalls?: Simulator["simulateCalls"]) =>
    inspectRpcWriteMethod("wallet_sendCalls", params, {
      policy: parsePolicyObject({ rules: { maxEthOut: "0.1", maxTokenOut: { [token]: "5" } } }),
      simulator: { name: "custom", simulate, ...(simulateCalls ? { simulateCalls } : {}) },
    });
  it("declines unsupported groups without reading individual calls", async () => {
    const read = vi.fn(() => to);
    const calls = [
      {
        get to() {
          return read();
        },
      },
      item,
    ];
    const report = await inspectRpcWriteMethod("wallet_sendCalls", [{ from, calls }], {
      policy: "strict-agent",
      simulator: { name: "custom", simulate },
    });
    expect(report?.decision).toBe("BLOCK");
    expect(report?.tx.from).toBe(from);
    expect(read).not.toHaveBeenCalled();
  });
  it("refuses independent or inconsistent evidence", async () => {
    for (const report of [
      await inspect(),
      await inspect(async () => [complete()]),
      await inspect(async (calls) =>
        calls.map((call, i) => ({ ...complete(call), blockNumber: BigInt(i + 1) })),
      ),
      await inspect(async (calls) =>
        calls.map((call, i) => ({ ...complete(call), chainId: i + 1 })),
      ),
    ]) {
      expect(report?.decision).toBe("BLOCK");
      expect(report?.findings[0]?.rule).toBe("insufficient-simulation-coverage");
    }
    expect(simulate).not.toHaveBeenCalled();
  });
  it("keeps warnings and blocks for dependent calls in one report", async () => {
    const onReport = vi.fn();
    const report = await inspectRpcWriteMethod(
      "wallet_sendCalls",
      [
        {
          from,
          chainId: "0x1",
          calls: [
            { to, data: "0x01" },
            { to: token, data: "0x02" },
          ],
        },
      ],
      {
        policy: "strict-agent",
        onReport,
        simulator: {
          name: "custom",
          simulate,
          async simulateCalls(calls) {
            let initialized = false;
            return calls.map((call) => {
              if (call.data === "0x01") {
                initialized = true;
                return {
                  ...complete(call),
                  callTrace: {
                    type: "CALL",
                    from,
                    to,
                    input: call.data,
                    calls: [{ type: "DELEGATECALL", from: to, to: token }],
                  },
                };
              }
              return {
                ...complete(call),
                revertReason: initialized ? "already initialized" : undefined,
              };
            });
          },
        },
      },
    );
    expect(report?.children?.map((child) => child.decision)).toEqual(["WARN", "BLOCK"]);
    expect(report?.decision).toBe("BLOCK");
    expect(report?.findings.map((f) => f.details?.callIndex)).toEqual([0, 1]);
    expect(onReport).toHaveBeenCalledExactlyOnceWith(report);
  });
  it("applies both limits to the entire ordered execution and retains child results", async () => {
    const report = await inspect(async (calls) =>
      calls.map((call) => ({
        ...complete(call),
        logs: [
          {
            address: token,
            topics: [TRANSFER_TOPIC, padHex(from, { size: 32 }), padHex(to, { size: 32 })],
            data: encodeAbiParameters([{ type: "uint256" }], [3n]),
          },
        ],
      })),
    );
    expect(report?.children?.map((child) => child.decision)).toEqual(["ALLOW", "ALLOW"]);
    expect(report?.decision).toBe("BLOCK");
    expect(report?.findings.map((f) => f.rule)).toEqual(["max-eth-out", "max-token-out"]);
  });
});

describe("RPC edge cases", () => {
  it("allows failed calls without logs and requires positive evidence on success", async () => {
    const result = (call: object) =>
      simulatorFor(
        () => [{ number: "0x10", calls: [{ gasUsed: "0x5208", ...call }] }],
        "eth_simulateV1",
      ).simulate(tx);
    expect(await result({ status: "0x0", error: { code: 3 } })).toMatchObject({
      ok: true,
      revertReason: "execution reverted",
      logs: [],
    });
    expect(await result({ status: "0x1", error: null, logs: [] })).toMatchObject({
      ok: true,
      logs: [],
    });
    for (const logs of [undefined, null])
      expect((await result({ status: "0x1", logs })).failure).toBe("invalid-response");
  });
  it("rejects partially positioned logs", async () => {
    const log = { address: token, topics: [], data: "0x" };
    const sim = simulatorFor((method, params) =>
      method === "eth_blockNumber"
        ? "0x1"
        : (params[2] as { tracer: string }).tracer === "prestateTracer"
          ? { pre: {}, post: {} }
          : { ...tx, type: "CALL", logs: [log, { ...log, position: 5 }] },
    );
    expect((await sim.simulate(tx)).failure).toBe("invalid-response");
  });
  it("prevents unsigned authorizations from reaching live RPC", async () => {
    const r = await simulatorFor(() => {
      throw new Error("unexpected RPC");
    }).simulate({ ...tx, authorizationList: [{ address: token, nonce: 0, chainId: 1 }] });
    expect(r.failure).toBe("invalid-transaction");
    expect(r.failedMethod).toBeUndefined();
  });
});

describe("inspection boundaries", () => {
  it.each(["WARN", "BLOCK"] as const)(
    "honors explicit %s coverage severity in partial mode",
    async (level) => {
      const policy = parsePolicyObject({
        rules: {
          allowPartialSimulation: true,
          severityOverrides: { "insufficient-simulation-coverage": level },
        },
      });
      const partial = await run(tx, { ...complete(), capabilities: undefined }, policy);
      expect(partial.decision).toBe(level);
      expect(partial.coverage).toBe("partial");
      expect((await run(tx, complete(), policy)).decision).toBe("ALLOW");
    },
  );

  it("reports sparse lists and uncloneable transaction data as input errors", async () => {
    const simulate = vi.fn(async () => complete());
    for (const input of [
      { ...tx, accessList: new Array(1) },
      { ...tx, accessList: [{ address: to, storageKeys: new Array(1) }] },
      { ...tx, extra: () => {} },
    ]) {
      const report = await vetoTransaction({
        tx: input,
        policy: "strict-agent",
        simulator: { name: "custom", simulate },
      });
      expect(report.simulation.failure).toBe("invalid-transaction");
      expect(report.decision).toBe("BLOCK");
    }
    expect(simulate).not.toHaveBeenCalled();
  });

  it("bounds and sanitizes the error summary while preserving structured evidence", () => {
    for (const reason of ["", `\u001b[31mtest\n\u202etext${"x".repeat(5000)}`]) {
      const sim = { ...complete(), backend: "debug_traceCall" as const, revertReason: reason };
      const report = evaluatePolicy(tx, sim, extractEffects(tx, sim), parsePolicyObject({}));
      const error = new TxVetoBlockedError(report);
      expect(error.message).toContain(reason ? "test  text" : "execution reverted");
      expect(error.message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(error.message.length).toBeLessThan(1100);
      expect(error.report.simulation.revertReason).toBe(reason);
    }
  });

  it("treats undefined dataSuffix as absent but rejects explicit wallet extensions", async () => {
    for (const dataSuffix of [undefined, null, "0x01"]) {
      const report = await inspectRpcWriteMethod(
        "wallet_sendCalls",
        [{ from, dataSuffix, calls: [{ to, dataSuffix }] }],
        {
          simulator: { name: "custom", simulate: async () => complete() },
          policy: "strict-agent",
        },
      );
      expect(report?.decision).toBe(dataSuffix === undefined ? "ALLOW" : "BLOCK");
    }
  });

  it.each(["before", "simulation", "callback", "global"])(
    "stops cancelled writes at %s",
    async (stage) => {
      const local = new AbortController();
      const global = new AbortController();
      const provider = vi.fn(async () => "ok");
      const simulate = vi.fn(async (_input: TxInput, signal?: AbortSignal) => {
        if (stage === "simulation") local.abort();
        if (stage === "global") global.abort();
        signal?.throwIfAborted();
        return complete();
      });
      const onReport = vi.fn(() => {
        if (stage === "callback") local.abort();
      });
      const transport = createTxVetoTransport(custom({ request: provider }), {
        signal: global.signal,
        simulator: { name: "custom", simulate },
        policy: "strict-agent",
        onReport,
      })({});
      if (stage === "before") local.abort();
      await expect(
        transport.request(
          { method: "eth_sendTransaction", params: [{ from, to }] },
          { signal: local.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(simulate).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
      if (stage !== "before") expect(simulate.mock.calls[0]?.[1]?.aborted).toBe(true);
      expect(onReport).toHaveBeenCalledTimes(stage === "callback" ? 1 : 0);
      expect(provider).not.toHaveBeenCalled();
    },
  );
});
