import { once } from "node:events";
import http from "node:http";
import { connect } from "node:net";
import { encodeAbiParameters, maxUint256, padHex, parseEther, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";
import { APPROVAL_TOPIC, getPreset } from "../src/index.js";
import { acceptsAuthority, hostname, listenName } from "../src/proxy/authority.js";
import { startProxyServer } from "../src/proxy/index.js";
import type { Address, Simulator, VetoReport } from "../src/types.js";

const ALICE: Address = "0x1111111111111111111111111111111111111111";
const USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ATTACKER: Address = "0xdead00000000000000000000000000000000beef";
const TEST_ACCOUNT = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

async function startMockUpstream(
  customHandler?: (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string) => boolean,
) {
  const receivedMethods: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (customHandler?.(req, res, raw)) {
        return;
      }
      const body = JSON.parse(raw) as unknown;
      const handleOne = (item: { id?: unknown; method?: string }) => {
        receivedMethods.push(String(item.method));
        if (item.id === undefined) return undefined;
        if (item.method === "eth_blockNumber") {
          return { jsonrpc: "2.0", id: item.id, result: "0x1234" };
        }
        return { jsonrpc: "2.0", id: item.id, result: `0xforwarded-${String(item.id)}` };
      };
      if (Array.isArray(body)) {
        const responses = body.map(handleOne).filter((r) => r !== undefined);
        if (responses.length === 0) {
          res.writeHead(204);
          res.end();
          return;
        }
        // Intentionally reverse response order to verify JSON-RPC 2.0 §6 id correlation
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(responses.reverse()));
        return;
      }
      const single = handleOne(body as never);
      if (single === undefined) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(single));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock upstream failed");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    receivedMethods,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

describe("local JSON-RPC proxy", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("passes reads through, blocks unsafe single & batched txs, rejects multi-write batches, and denies unsupported write methods", async () => {
    const upstream = await startMockUpstream();
    cleanups.push(upstream.close);

    const reports: VetoReport[] = [];
    const simulator: Simulator = {
      name: "custom",
      async simulate(tx) {
        if (tx.data === "0xbad0") {
          return {
            ok: true,
            backend: "custom",
            capabilities: { callTrace: true, stateDiffs: true },
            chainId: 1,
            logs: [
              {
                address: USDC,
                topics: [
                  APPROVAL_TOPIC,
                  padHex(ALICE, { size: 32 }),
                  padHex(ATTACKER, { size: 32 }),
                ],
                data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
              },
            ],
            stateDiffs: [],
          };
        }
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

    const proxy = await startProxyServer({
      upstreamRpcUrl: upstream.url,
      policy: getPreset("strict-agent"),
      simulator,
      port: 0,
      onReport(report) {
        reports.push(report);
      },
    });
    cleanups.push(proxy.close);

    const post = async (body: unknown) => {
      const res = await fetch(proxy.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, json: text ? (JSON.parse(text) as unknown) : undefined };
    };

    // 1. Read-only passthrough
    const readRes = await post({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
    expect(readRes.status).toBe(200);
    expect(readRes.json).toEqual({ jsonrpc: "2.0", id: 1, result: "0x1234" });

    // 2. Unsafe single tx blocked with -32003 and invokes onReport
    const badRes = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "eth_sendTransaction",
      params: [{ from: ALICE, to: USDC, data: "0xbad0" }],
    });
    expect((badRes.json as { error: { code: number } }).error.code).toBe(-32003);
    expect(reports).toHaveLength(1);

    // 3. Batch mixing read + 1 safe tx + notification (no null holes, reordered upstream correlated by id)
    const singleWriteBatch = await post([
      { jsonrpc: "2.0", method: "eth_chainId" }, // notification -> omitted
      { jsonrpc: "2.0", id: 10, method: "eth_blockNumber", params: [] },
      {
        jsonrpc: "2.0",
        id: 12,
        method: "eth_sendTransaction",
        params: [{ from: ALICE, to: ATTACKER, value: toHex(1n) }],
      },
    ]);
    expect(singleWriteBatch.status).toBe(200);
    const singleArr = singleWriteBatch.json as { id: number; result?: string }[];
    expect(singleArr).toHaveLength(2);
    expect(singleArr[0]).toEqual({ jsonrpc: "2.0", id: 10, result: "0x1234" });
    expect(singleArr[1]).toEqual({ jsonrpc: "2.0", id: 12, result: "0xforwarded-12" });

    // 4. Multi-write batch (>1 write tx) rejected fail-closed even if each tx is individually safe
    const methodsBeforeMulti = upstream.receivedMethods.length;
    const multiWriteBatch = await post([
      { jsonrpc: "2.0", id: 20, method: "eth_blockNumber", params: [] },
      {
        jsonrpc: "2.0",
        id: 21,
        method: "eth_sendTransaction",
        params: [{ from: ALICE, to: ATTACKER, value: toHex(parseEther("0.08")) }],
      },
      {
        jsonrpc: "2.0",
        id: 22,
        method: "eth_sendTransaction",
        params: [{ from: ALICE, to: ATTACKER, value: toHex(parseEther("0.08")) }],
      },
    ]);
    const multiArr = multiWriteBatch.json as {
      id: number;
      result?: string;
      error?: { code: number };
    }[];
    expect(multiArr).toHaveLength(3);
    expect(multiArr[0]?.result).toBe("0x1234");
    expect(multiArr[1]?.error?.code).toBe(-32003);
    expect(multiArr[2]?.error?.code).toBe(-32003);
    expect(upstream.receivedMethods.slice(methodsBeforeMulti)).toEqual(["eth_blockNumber"]);

    // 5. Unsupported write/submission methods blocked by default
    for (const deniedMethod of [
      "personal_sendTransaction",
      "ETH_sendTransaction",
      "mev_sendOrder",
      "eth_sendMevBundle",
      "bundler_sendUserOperation",
      "anvil_sendUnsignedTransaction",
      "wallet_sendPreparedCalls",
      "eth_sendPrivateTransaction",
      "eth_sendPrivateRawTransaction",
      "eth_sendBundle",
      "ETH_sendRawTransaction",
    ]) {
      const denied = await post({ jsonrpc: "2.0", id: 30, method: deniedMethod, params: [] });
      expect((denied.json as { error: { code: number } }).error.code).toBe(-32003);
    }

    // 6. Signed eth_sendRawTransactionSync inspected and blocked when unsafe
    const signedBad = await TEST_ACCOUNT.signTransaction({
      chainId: 1,
      nonce: 0,
      to: ATTACKER,
      value: parseEther("2"),
      gas: 21_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    const rawSyncRes = await post({
      jsonrpc: "2.0",
      id: 31,
      method: "eth_sendRawTransactionSync",
      params: [signedBad],
    });
    expect((rawSyncRes.json as { error: { code: number } }).error.code).toBe(-32003);
  });

  it("enforces Content-Type 415, clean HTTP 413, HTTP 405, HTTP 204 notifications, upstream status/non-JSON handling, and timeouts", async () => {
    const upstream = await startMockUpstream((_req, res, raw) => {
      const parsed = JSON.parse(raw) as { id?: number; method?: string };
      if (parsed.method === "test_rate_limited") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: 429, message: "Too Many Requests" },
          }),
        );
        return true;
      }
      if (parsed.method === "test_html_error") {
        res.writeHead(503, { "content-type": "text/html" });
        res.end("<html><body>Service Unavailable</body></html>");
        return true;
      }
      if (parsed.method === "test_hang") {
        // Deliberately never respond to test upstreamTimeoutMs
        return true;
      }
      return false;
    });
    cleanups.push(upstream.close);

    const proxy = await startProxyServer({
      upstreamRpcUrl: upstream.url,
      policy: getPreset("strict-agent"),
      port: 0,
      maxBodyBytes: 128,
      upstreamTimeoutMs: 150,
    });
    cleanups.push(proxy.close);

    // 1. Non-POST -> 405
    const getRes = await fetch(proxy.url, { method: "GET" });
    expect(getRes.status).toBe(405);

    // 2. Non-application/json Content-Type -> 415 (CSRF protection)
    const csrfRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
    });
    expect(csrfRes.status).toBe(415);

    // 3a. Oversized body with Content-Length -> clean HTTP 413 (not ECONNRESET / socket destroy)
    const bigRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "eth_blockNumber",
        params: ["x".repeat(300)],
      }),
    });
    expect(bigRes.status).toBe(413);
    const bigJson = (await bigRes.json()) as { error: { message: string } };
    expect(bigJson.error.message).toContain("too large");

    // 3b. Oversized chunked body (no Content-Length) -> readBodyWithLimit returns clean HTTP 413
    const chunkedRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        proxy.url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.write(
        `{"jsonrpc":"2.0","id":3,"method":"eth_blockNumber","params":["${"y".repeat(250)}"]}`,
      );
      req.end();
    });
    expect(chunkedRes.status).toBe(413);
    expect(JSON.parse(chunkedRes.body).error.message).toContain("too large");

    // 4. Single JSON-RPC notification -> HTTP 204
    const notifRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "eth_chainId" }),
    });
    expect(notifRes.status).toBe(204);

    // 5. Upstream HTTP 429 JSON error preserves status 429
    const rateRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "test_rate_limited" }),
    });
    expect(rateRes.status).toBe(429);
    const rateJson = (await rateRes.json()) as { id: number; error: { code: number } };
    expect(rateJson.id).toBe(42);
    expect(rateJson.error.code).toBe(429);

    // 6. Upstream HTTP 503 HTML error returns 503 JSON-RPC error with preserved id
    const htmlRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 43, method: "test_html_error" }),
    });
    expect(htmlRes.status).toBe(503);
    const htmlJson = (await htmlRes.json()) as { id: number; error: { message: string } };
    expect(htmlJson.id).toBe(43);
    expect(htmlJson.error.message).toContain("HTTP 503");

    // 7. Upstream timeout aborts cleanly with HTTP 502 and preserved id
    const timeoutRes = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 44, method: "test_hang" }),
    });
    expect(timeoutRes.status).toBe(502);
    const timeoutJson = (await timeoutRes.json()) as { id: number; error: { message: string } };
    expect(timeoutJson.id).toBe(44);
    expect(timeoutJson.error.message).toContain("Upstream RPC error");
  });
});

describe("proxy request lifetime and diagnostics", () => {
  it.each(["simulation", "callback"])(
    "applies one deadline through %s and prevents late forwarding",
    async (stage) => {
      const upstream = await startMockUpstream();
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let observed: AbortSignal | undefined;
      const proxy = await startProxyServer({
        upstreamRpcUrl: upstream.url,
        port: 0,
        policy: "strict-agent",
        upstreamTimeoutMs: 150,
        simulator: {
          name: "custom",
          async simulate(tx, signal) {
            observed = signal;
            if (stage === "simulation") await hold;
            return {
              ok: true,
              backend: "custom",
              capabilities: { callTrace: true, stateDiffs: true },
              logs: [],
              stateDiffs: [],
              callTrace: { type: "CALL", from: tx.from, to: tx.to ?? undefined },
            };
          },
        },
        onReport: async () => {
          if (stage === "callback") await hold;
        },
      });
      try {
        const response = await fetch(proxy.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: 45,
            jsonrpc: "2.0",
            method: "eth_sendTransaction",
            params: [{ from: ALICE, to: USDC }],
          }),
        });
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({ id: 45, error: { code: -32603 } });
        expect(observed?.aborted).toBe(true);
        release();
        await new Promise((resolve) => setImmediate(resolve));
        expect(upstream.receivedMethods).toEqual([]);
      } finally {
        release();
        await proxy.close();
        await upstream.close();
      }
    },
  );
  it("does not echo provider URL or response body in errors", async () => {
    const marker = "provider-marker";
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(401, { "content-type": "text/html" });
      res.end(marker);
      return true;
    });
    const proxy = await startProxyServer({
      upstreamRpcUrl: `${upstream.url}/${marker}`,
      policy: "strict-agent",
      port: 0,
    });
    try {
      for (const method of ["eth_chainId", "eth_sendTransaction"]) {
        const response = await fetch(proxy.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: 10,
            jsonrpc: "2.0",
            method,
            params: [{ from: ALICE, to: USDC }],
          }),
        });
        const text = await response.text();
        expect(text).not.toContain(marker);
        expect(text).toContain("401");
      }
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

describe("proxy request boundaries", () => {
  const config = { port: 0, policy: "strict-agent", upstreamRpcUrl: "http://127.0.0.1:1" };
  const post = (url: string, payload: unknown) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  it("requires an exact origin and bound port for each accepted host", async () => {
    const proxy = await startProxyServer(config);
    const status = (host: string, origin: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        http
          .request(
            proxy.url,
            { method: "POST", headers: { host, origin, "content-type": "application/json" } },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          )
          .on("error", reject)
          .end("[]");
      });
    try {
      const alias = `localhost:${proxy.port}`;
      const literal = `127.0.0.1:${proxy.port}`;
      const reference = await status(literal, proxy.url);
      expect(reference).not.toBe(403);
      expect(await status(alias, `HTTP://LOCALHOST:${proxy.port}`)).toBe(reference);
      expect(await status(alias, proxy.url)).toBe(403);
      expect(await status(literal, `${proxy.url}/`)).toBe(403);
      expect(await status("localhost:1", "http://localhost:1")).toBe(403);
    } finally {
      await proxy.close();
    }
  });
  it("uses the receiving interface for wildcard binds and handles IPv6 and port 80", () => {
    expect(listenName("::")).toBe("[::1]");
    expect(acceptsAuthority("[::]", "fe80::1%eth0", 80, "[fe80::1]", undefined)).toBe(false);
    expect(listenName("0.0.0.0")).toBe("127.0.0.1");
    expect(acceptsAuthority("0.0.0.0", "192.0.2.1", 80, "192.0.2.1:80", "http://192.0.2.1")).toBe(
      true,
    );
    expect(acceptsAuthority("0.0.0.0", "192.0.2.1", 80, "localhost", undefined)).toBe(false);
    expect(acceptsAuthority("0.0.0.0", "192.0.2.1", 80, "0.0.0.0", undefined)).toBe(false);
    expect(
      acceptsAuthority(hostname("::"), "::ffff:192.0.2.1", 81, "192.0.2.1:81", undefined),
    ).toBe(true);
    expect(acceptsAuthority(hostname("::"), "::1", 81, "[::1]:81", "http://[::1]:81")).toBe(true);
    expect(
      acceptsAuthority("example.com", "192.0.2.1", 80, "example.com", "https://example.com"),
    ).toBe(false);
  });
  it("closes in-flight keep-alive connections on shutdown", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proxy = await startProxyServer({
      ...config,
      simulator: {
        name: "custom",
        async simulate() {
          started();
          return new Promise<never>(() => {});
        },
      },
    });
    const pending = post(proxy.url, {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendTransaction",
      params: [{ from: ALICE, to: USDC }],
    });
    await ready;
    const closing = proxy.close();
    const response = await pending;
    expect(response.status).toBe(502);
    expect(response.headers.get("connection")).toBe("close");
    await response.text();
    await closing;
  });
  it("limits body size, checks Host and Origin and closes unfinished HTTP connections", async () => {
    await expect(startProxyServer({ ...config, maxBodyBytes: NaN })).rejects.toThrow("body size");
    const proxy = await startProxyServer(config);
    const socket = connect(proxy.port, proxy.host);
    try {
      await once(socket, "connect");
      socket.write("POST / HTTP/1.1\r\n");
      const origin = await fetch(proxy.url, {
        method: "POST",
        headers: { Origin: "https://external.invalid" },
      });
      expect(origin.status).toBe(403);
      expect(origin.headers.get("connection")).toBe("close");
      const status = await new Promise((resolve) => {
        http
          .request(proxy.url, { method: "POST", headers: { Host: "external.invalid" } }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .end();
      });
      expect(status).toBe(403);
    } finally {
      await proxy.close();
      socket.destroy();
    }
  });
  it("returns gateway errors for redirects, empty 304 and truncated bodies", async () => {
    for (const status of [307, 304, 200]) {
      const upstream = await startMockUpstream((_req, res) => {
        if (status === 200) {
          res.writeHead(200, { "content-length": "90" });
          res.end("{");
          res.socket?.destroy();
        } else {
          res.writeHead(status, { location: "/redirect" });
          res.end();
        }
        return true;
      });
      const proxy = await startProxyServer({
        ...config,
        upstreamRpcUrl: upstream.url,
        upstreamTimeoutMs: 1500,
      });
      try {
        const response = await post(proxy.url, { id: 1, method: "eth_blockNumber" });
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({ error: { code: -32603 } });
      } finally {
        await proxy.close();
        await upstream.close();
      }
    }
  });
  it("blocks warnings, redacts evidence, and counts alternate sends in mixed batches", async () => {
    const upstream = await startMockUpstream();
    const proxy = await startProxyServer({
      ...config,
      upstreamRpcUrl: upstream.url,
      blockOnWarn: true,
      simulator: {
        name: "custom",
        async simulate() {
          return {
            ok: true,
            backend: "custom",
            capabilities: { callTrace: true, stateDiffs: true },
            logs: [],
            stateDiffs: [],
            callTrace: {
              type: "CALL",
              from: ALICE,
              to: USDC,
              calls: [{ type: "DELEGATECALL", from: USDC, to: ATTACKER }],
            },
          };
        },
      },
    });
    const read = { id: 1, method: "eth_blockNumber" };
    const send = { id: 2, method: "eth_sendTransaction", params: [{ from: ALICE, to: USDC }] };
    try {
      const result = (await (await post(proxy.url, [read, send])).json()) as {
        error?: { data: unknown };
      }[];
      expect(result[1]?.error?.data).toMatchObject({ decision: "WARN" });
      expect(result[1]?.error?.data).not.toHaveProperty("tx");
      expect(result[1]?.error?.data).not.toHaveProperty("simulation");
      const mixed = await (
        await post(proxy.url, [read, send, { id: 3, method: "hardhat_sendUnsignedTransaction" }])
      ).json();
      expect(mixed).toMatchObject([
        { result: "0x1234" },
        { error: { message: expect.stringContaining("multiple write") } },
        { error: { code: -32003 } },
      ]);
      expect(upstream.receivedMethods).toEqual(["eth_blockNumber", "eth_blockNumber"]);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});
