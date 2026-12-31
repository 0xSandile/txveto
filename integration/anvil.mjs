import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import {
  createSimulator,
  EIP1967_IMPLEMENTATION_SLOT,
  TRANSFER_TOPIC,
  vetoTransaction,
} from "txveto";
import { startProxyServer } from "txveto/proxy";

test("local Anvil backend parity", { timeout: 60000 }, async (t) => {
  const child = spawn("anvil", ["--host", "127.0.0.1", "--port", "0", "--color", "never"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  await once(child, "spawn");
  let rpcUrl;
  for await (const line of createInterface({ input: child.stdout })) {
    const port = line.match(/Listening on 127\.0\.0\.1:(\d+)/)?.[1];
    if (port) {
      rpcUrl = `http://127.0.0.1:${port}`;
      break;
    }
  }
  child.stdout.resume();
  assert.ok(rpcUrl);
  let id = 0;
  async function rpc(method, params = [], url = rpcUrl) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();
    assert.equal(result.error, undefined);
    return result.result;
  }
  const [from, to] = await rpc("eth_accounts");
  const chainId = Number(await rpc("eth_chainId"));
  const tx = { from, to, chainId, value: 10n ** 16n, gas: 21000n };
  const make = (backend) => createSimulator({ rpcUrl, backend });
  const check = (backend, input) =>
    vetoTransaction({ simulator: make(backend), policy: "strict-agent", tx: input });
  const contract = `0x${"42".repeat(20)}`;
  async function setCode(code) {
    await rpc("anvil_setCode", [contract, code]);
    await rpc("evm_mine");
  }
  await t.test("bounded transfer, partial coverage and proxy read", async () => {
    for (const backend of ["auto", "debug_traceCall", "eth_simulateV1", "anvil"]) {
      const result = await check(backend, tx);
      assert.ok(result.simulation.ok, result.simulation.error);
      assert.equal(result.simulation.chainId, chainId);
      assert.equal(result.decision, backend === "eth_simulateV1" ? "BLOCK" : "ALLOW");
      assert.deepEqual(result.effects.nativeTransfers, [{ from, to, value: tx.value }]);
    }
    const proxy = await startProxyServer({
      port: 0,
      upstreamRpcUrl: rpcUrl,
      policy: "strict-agent",
    });
    try {
      assert.equal(Number(await rpc("eth_chainId", [], proxy.url)), chainId);
    } finally {
      await proxy.close();
    }
  });
  await t.test("legacy and dynamic fee traces agree with direct RPC", async () => {
    // GASPRICE, store the result, return one word.
    await setCode("0x3a60005260206000f3");
    for (const fees of [
      { gasPrice: 3000000000n },
      { maxFeePerGas: 3000000000n, maxPriorityFeePerGas: 1000000000n },
    ]) {
      const feeFields = Object.fromEntries(
        Object.entries(fees).map(([key, value]) => [key, `0x${value.toString(16)}`]),
      );
      const reference = await rpc("debug_traceCall", [
        { from, to: contract, ...feeFields },
        "latest",
        { tracer: "callTracer", tracerConfig: { withLog: true } },
      ]);
      const report = await check("debug_traceCall", { from, to: contract, ...fees });
      assert.equal(report.simulation.callTrace?.output, reference.output, report.simulation.error);
      assert.ok(BigInt(reference.output) > 0n);
    }
  });
  await t.test("reverted value is never reported as transferred", async () => {
    await setCode("0x60006000fd");
    for (const backend of ["debug_traceCall", "eth_simulateV1"]) {
      const result = await check(backend, { ...tx, to: contract, gas: 80000n });
      assert.ok(result.effects.reverted, result.simulation.error);
      assert.deepEqual(result.effects.nativeTransfers, []);
    }
  });
  await t.test("storage and log evidence on local and forked nodes", async () => {
    // Write one fixture address into the EIP-1967 implementation slot.
    await setCode(`0x73${to.slice(2)}7f${EIP1967_IMPLEMENTATION_SLOT.slice(2)}5500`);
    for (const backend of ["debug_traceCall", "anvil"]) {
      const result = await check(backend, { from, to: contract });
      assert.equal(
        result.effects.proxySlotChanges[0]?.slotName,
        "implementation",
        result.simulation.error,
      );
      assert.equal(result.decision, "BLOCK");
    }
    // Emit a Transfer event for 42 raw units.
    await setCode(
      `0x602a60005273${to.slice(2)}73${from.slice(2)}7f${TRANSFER_TOPIC.slice(2)}60206000a300`,
    );
    for (const backend of ["debug_traceCall", "eth_simulateV1", "anvil"]) {
      const result = await check(backend, { from, to: contract });
      assert.equal(result.effects.erc20Transfers[0]?.amount, 42n, result.simulation.error);
    }
  });
});
