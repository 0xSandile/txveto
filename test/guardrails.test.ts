import { custom, maxUint256, padHex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import {
  EIP1967_IMPLEMENTATION_SLOT,
  ETH_SIMULATE_NATIVE_ADDRESS,
  evaluatePolicy,
  extractEffects,
  formatReport,
  PERMIT2_PERMIT_TOPIC,
  parsePolicyObject,
  type SimulationResult,
  type Simulator,
  serializeReportJson,
  TRANSFER_TOPIC,
  type TxInput,
  vetoTransaction,
} from "../src/index.js";
import { validateContext } from "../src/transaction.js";
import {
  createTxVetoTransport,
  inspectRpcWriteMethod,
  TxVetoBlockedError,
  txInputFromRawSignedTx,
  txInputFromRpcObject,
} from "../src/viem/index.js";

const from = "0x1111111111111111111111111111111111111111";
const to = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const tx = { from, to } as const;
const root = { type: "CALL", from, to } as const;
const complete: SimulationResult = {
  ok: true,
  backend: "custom",
  chainId: 1,
  blockNumber: 10n,
  logs: [],
  gasUsed: 21000n,
  callTrace: root,
  stateDiffs: [],
  capabilities: { stateDiffs: true, callTrace: true },
};
const feePolicy = parsePolicyObject({
  failOpen: true,
  rules: { maxGasFeeEth: "0.000000000000042" },
});
function run(input: TxInput, sim: SimulationResult = complete, policy = feePolicy) {
  return vetoTransaction({
    tx: input,
    simulator: { name: "custom", simulate: async () => sim },
    policy,
  });
}
describe("transaction validation", () => {
  it("blocks impossible gas even with failOpen and allows an exact zero-price ceiling", async () => {
    for (const gas of [0n, 20999n, 21000n]) {
      const r = await run({ ...tx, gas, gasPrice: 0n }, { ...complete, gasUsed: 21001n });
      expect(r.decision).toBe("BLOCK");
      expect(r.maxExecutionFeeWei).toBeUndefined();
      expect(r.coverage).toBe("failed");
    }
    expect((await run({ ...tx, gas: 21000n, gasPrice: 0n })).decision).toBe("ALLOW");
  });
  it("checks bounds, signature shape, transaction type and optional blob values", () => {
    const auth = { chainId: 1, address: token, nonce: 0 };
    for (const fields of [
      { nonce: 1n << 64n },
      { gas: 1n << 64n },
      { value: maxUint256 + 1n },
      { gasPrice: -1n },
      { authorizationList: [] },
      { authorizationList: Array(65).fill(auth) },
      ...[
        { chainId: NaN },
        { nonce: 1n << 64n },
        { nonce: -1 },
        { address: "0x01" },
        { r: "0x1" },
        { r: "0x2", s: "0x3", yParity: 2 },
      ].map((bad) => ({ authorizationList: [{ ...auth, ...bad }] })),
    ]) {
      expect(validateContext({ ...tx, ...fields } as TxInput)).toBeTruthy();
    }
    const padded = { ...tx, blobs: undefined, type: "0x02" };
    expect(txInputFromRpcObject(padded)?.type).toBe("eip1559");
    expect(
      txInputFromRpcObject({
        ...tx,
        authorizationList: [{ ...auth, r: "0x1", s: "0x2", yParity: 1, v: 27 }],
      }),
    ).toBeUndefined();
  });
  it("preserves zero fee slots for signed legacy and typed envelopes", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    for (const type of ["legacy", "eip2930", "eip1559"] as const) {
      const fields =
        type === "eip1559"
          ? { type, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }
          : { type, gasPrice: 0n };
      const signed = await account.signTransaction({
        to,
        chainId: 1,
        nonce: 0,
        gas: 21000n,
        ...fields,
      });
      expect(await txInputFromRawSignedTx(signed)).toMatchObject(fields);
    }
    expect(txInputFromRpcObject(tx)?.gasPrice).toBeUndefined();
  });
  it("deduplicates recovered direct authorizations and observed code", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const auth = await account.signAuthorization({ chainId: 1, contractAddress: token, nonce: 1 });
    const r = await run(
      { ...tx, authorizationList: [auth] },
      {
        ...complete,
        stateDiffs: [
          { address: account.address, postCode: `0xef0100${token.slice(2)}`, storageDiffs: [] },
        ],
      },
    );
    expect(r.tx.authorizationList?.[0]?.authority).toBe(account.address);
    expect(r.effects.eip7702Delegations).toHaveLength(1);
  });
});
describe("policy evidence", () => {
  it("denies Permit2 tokens and proxy implementation addresses independently", async () => {
    const policy = parsePolicyObject({
      rules: { deniedTargets: [token], denyProxyUpgrade: false, denyUnlimitedApproval: false },
    });
    const word = (value: bigint) => toHex(value, { size: 32 }).slice(2);
    const permit = {
      address: to,
      topics: [
        PERMIT2_PERMIT_TOPIC,
        ...[from, token, to].map((v) => padHex(v as `0x${string}`, { size: 32 })),
      ],
      data: `0x${word(1n)}${word((1n << 90n) + 3n)}${word(0n)}`,
    } as const;
    const r = await run(tx, { ...complete, logs: [permit] }, policy);
    expect(r.effects.approvals[0]?.expiration).toBe(3n);
    expect(r.findings.map((f) => f.rule)).toEqual(["denied-target"]);
    const upgrade = await run(
      tx,
      {
        ...complete,
        stateDiffs: [
          {
            address: to,
            storageDiffs: [{ slot: EIP1967_IMPLEMENTATION_SLOT, pre: "0x0", post: token }],
          },
        ],
      },
      policy,
    );
    expect(upgrade.findings.map((f) => f.rule)).toEqual(["denied-target"]);
    const revoke = await run(
      tx,
      { ...complete, logs: [{ ...permit, data: `0x${word(0n).repeat(3)}` }] },
      policy,
    );
    expect(revoke.decision).toBe("ALLOW");
  });
  it("keeps fee input gaps separate from RPC coverage and counts each status once", async () => {
    const r = await run(tx, { ...complete, capabilities: undefined });
    const details = r.findings.find((f) => f.rule === "insufficient-simulation-coverage")?.details;
    expect(details?.affectedRules).not.toContain("max-gas-fee-eth");
    expect(details?.missingCapabilities).not.toContain("gas");
    expect(formatReport(r)).toContain(
      `${r.checks.filter((c) => c.status === "incomplete").length} incomplete`,
    );
  });
  it("activates every overridden boolean rule and removes terminal control characters", () => {
    const ids = [
      "tx-reverted",
      "deny-self-destruct",
      "deny-approval-for-all",
      "deny-unlimited-approval",
      "deny-eip7702-delegation",
    ];
    const policy = parsePolicyObject({
      rules: {
        allowRevert: true,
        denySelfDestruct: false,
        denyApprovalForAll: false,
        denyUnlimitedApproval: false,
        denyEip7702Delegation: false,
        severityOverrides: Object.fromEntries(ids.map((id) => [id, "WARN"])),
      },
    });
    const effects = extractEffects(tx, complete);
    const r = evaluatePolicy(
      tx,
      complete,
      {
        ...effects,
        reverted: true,
        revertReason: "bad\x1b[31m\nforged\r\u202e",
        selfDestructs: [{ contract: to }],
        approvals: [
          {
            standard: "ERC20",
            token,
            spender: to,
            owner: from,
            isUnlimited: true,
            amount: maxUint256,
          },
          {
            standard: "ERC721/1155",
            token,
            spender: to,
            owner: from,
            isUnlimited: false,
            approved: true,
          },
        ],
        eip7702Delegations: [
          { delegate: token, source: "authorizationList", account: null, attribution: "unknown" },
        ],
      },
      policy,
    );
    expect(r.decision).toBe("WARN");
    expect(r.findings.map((f) => f.rule).sort()).toEqual(ids.sort());
    const text = formatReport(r, { color: false });
    for (const control of ["\x1b", "\nforged", "\r", "\u202e"]) expect(text).not.toContain(control);
  });
  it("distinguishes internal synthetic transfers from the root payment without duplicating a trace", () => {
    const input = { ...tx, value: 10n };
    const log = {
      address: ETH_SIMULATE_NATIVE_ADDRESS,
      topics: [TRANSFER_TOPIC, padHex(from), padHex(to)],
      data: toHex(1n, { size: 32 }),
    } as const;
    const sim = {
      ...complete,
      backend: "eth_simulateV1",
      logs: [log],
      callTrace: undefined,
    } as const;
    expect(extractEffects(input, sim).nativeTransfers.map((t) => t.value)).toEqual([1n, 10n]);
    const matching = { ...sim, logs: [{ ...log, data: toHex(10n, { size: 32 }) }] };
    expect(extractEffects(input, matching).nativeTransfers).toHaveLength(1);
    expect(
      extractEffects(input, { ...matching, callTrace: { ...root, value: 10n } }).nativeTransfers,
    ).toHaveLength(1);
  });
  it("sanitizes adapters regardless of their name and rejects malformed frames under failOpen", async () => {
    const policy = parsePolicyObject({ failOpen: true, rules: { maxEthOut: "1" } });
    const marker = "private-marker";
    const name = "eth_simulateV1";
    const base = { ...complete, backend: name, fallbackReason: marker, extra: marker } as const;
    const check = (simulate: Simulator["simulate"]) =>
      vetoTransaction({ tx, simulator: { name, simulate }, policy });
    const ok = await check(async () => base);
    expect(ok.decision).toBe("ALLOW");
    expect(serializeReportJson(ok)).not.toContain(marker);
    for (const sample of [
      complete,
      { ...base, ok: false, error: marker },
      { ...base, callTrace: { ...root, calls: [{ from, type: "DELEGATECALL" } as const] } },
    ]) {
      const r = await check(async () => sample);
      expect(r.simulation.failure).toBe("invalid-response");
      expect(r.decision).toBe("BLOCK");
      expect(serializeReportJson(r)).not.toContain(marker);
    }
    expect(
      (
        await check(async () => {
          throw new TypeError(marker);
        })
      ).decision,
    ).toBe("BLOCK");
    const noTrace = await check(async () => ({ ...base, callTrace: undefined }));
    expect(noTrace.checks.find((c) => c.rule === "max-eth-out")?.status).toBe("incomplete");
  });
});
describe("RPC write guards", () => {
  const simulate = vi.fn(async () => complete);
  const simulator: Simulator = {
    name: "custom",
    simulate,
    simulateCalls: async (calls) => calls.map(() => complete),
  };
  it("blocks unknown send methods and case variants before viem forwards them", async () => {
    const request = vi.fn(async () => "ok");
    const client = createTxVetoTransport(custom({ request }), {
      simulator,
      policy: "strict-agent",
    })({});
    for (const method of [
      "ETH_sendTransaction",
      "eth_sendUnsignedTransaction",
      "pimlico_sendUserOperationNow",
      "wallet_sendPreparedCalls",
      "mev_sendOrder",
    ]) {
      await expect(client.request({ method } as never)).rejects.toBeInstanceOf(TxVetoBlockedError);
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("rejects wallet overrides and unsupported capabilities before simulation", async () => {
    const base = { from, chainId: "0x1", calls: [{ to }] };
    const capabilities = { dataSuffix: { value: "0x01" } };
    for (const changes of [
      { capabilities },
      { capabilities: null },
      { chainId: null },
      ...[
        { capabilities },
        { dataSuffix: "0x00" },
        { from: token },
        { chainId: null },
        { chainId: "0x2" },
      ].map((fields) => ({ calls: [{ to, ...fields }] })),
    ]) {
      const r = await inspectRpcWriteMethod("wallet_sendCalls", [{ ...base, ...changes }], {
        policy: "strict-agent",
        simulator,
      });
      expect(r?.decision).toBe("BLOCK");
    }
    expect(simulate).not.toHaveBeenCalled();
  });
  it("combines missing fields, failed simulations, reverted logs and cumulative fees", async () => {
    const call = { to, gas: "0x5208", gasPrice: "0x1" };
    const inspect = (calls: unknown[], adapter = simulator) =>
      inspectRpcWriteMethod("wallet_sendCalls", [{ from, calls }], {
        simulator: adapter,
        policy: feePolicy,
      });
    expect((await inspect([call, call]))?.decision).toBe("ALLOW");
    const excess = await inspect([call, { ...call, gas: "0x5209" }]);
    expect(excess?.decision).toBe("BLOCK");
    expect(excess?.maxExecutionFeeWei).toBe(42001n);
    const missing = await inspect([
      { to, gas: call.gas },
      { to, gasPrice: call.gasPrice },
    ]);
    expect(missing?.checks.find((c) => c.rule === "max-gas-fee-eth")?.missing).toEqual([
      "maxFeePerGas or gasPrice",
      "gas",
    ]);
    const invalid = await inspect([call, call], {
      ...simulator,
      simulateCalls: async () => [complete, { ...complete, gasUsed: 21001n }],
    });
    expect(invalid?.decision).toBe("BLOCK");
    expect(invalid?.simulation).toMatchObject({ ok: false, failure: "invalid-response" });
    const reverted = await inspect([call, call], {
      ...simulator,
      simulateCalls: async () => [
        complete,
        { ...complete, revertReason: "reverted", logs: [{ address: to, data: "0x", topics: [] }] },
      ],
    });
    expect(reverted?.simulation.logs).toEqual([]);
    expect(reverted?.effects.revertReason).toBeTruthy();
    expect(reverted?.simulation.capabilities?.stateDiffs).toBe(true);
  });
});

it("forwards the inspected write even when a callback mutates the caller's object", async () => {
  const original = { from, to, value: "0x0" };
  const request = vi.fn(async (_req: unknown) => "ok");
  const client = createTxVetoTransport(custom({ request }), {
    simulator: { name: "custom", simulate: async () => complete },
    policy: "strict-agent",
    onReport() {
      original.value = "0x1234";
    },
  })({});
  await client.request({ method: "eth_sendTransaction", params: [original] } as never);
  expect(original.value).toBe("0x1234");
  expect(request.mock.calls[0]?.[0]).toMatchObject({ params: [{ value: "0x0" }] });
});
