import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { resolvePolicy } from "../policy/loader.js";
import type { PresetName } from "../policy/presets.js";
import type { PolicyConfig } from "../policy/schema.js";
import {
  type AnvilSimulatorOptions,
  createSimulator,
  type SimulatorBackendOption,
} from "../simulator/index.js";
import type { Simulator, VetoReport } from "../types.js";
import { acceptsAuthority, hostname, listenName } from "./authority.js";
import { handleSingleOrBatch, type JsonRpcRequest, UpstreamRpcError } from "./batch.js";

export type ProxyServerOptions = {
  upstreamRpcUrl: string;
  policy: PolicyConfig | PresetName | string;
  simulator?: Simulator | undefined;
  anvilOptions?: AnvilSimulatorOptions | undefined;
  backend?: SimulatorBackendOption | undefined;
  host?: string | undefined;
  port?: number | undefined;
  maxBodyBytes?: number | undefined;
  upstreamTimeoutMs?: number | undefined;
  blockOnWarn?: boolean | undefined;
  onReport?: ((report: VetoReport) => void | Promise<void>) | undefined;
};

export type RunningProxyServer = {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
};

function readBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const onAborted = () => {
      fail(Object.assign(new Error("Request aborted by client"), { statusCode: 400 }));
    };

    const onClose = () => {
      if (!req.complete) {
        fail(
          Object.assign(new Error("Connection closed before request completed"), {
            statusCode: 400,
          }),
        );
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  options: { closeConnection?: boolean; onFinish?: () => void } = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  };
  if (options.closeConnection) {
    headers.connection = "close";
  }
  res.writeHead(statusCode, headers);
  res.end(payload, options.onFinish);
}

function sendNoContent(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(204);
  res.end();
}

// Also bound user callbacks and injected simulators that may ignore cancellation.
async function withDeadline<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function startProxyServer(options: ProxyServerOptions): Promise<RunningProxyServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8546;
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1)
    throw new RangeError("Invalid maximum body size");
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;
  if (
    !Number.isSafeInteger(upstreamTimeoutMs) ||
    upstreamTimeoutMs < 1 ||
    upstreamTimeoutMs > 2147483647
  )
    throw new RangeError("Invalid request timeout");
  const resolvedPolicy = await resolvePolicy(options.policy);
  const simulator =
    options.simulator ??
    createSimulator({
      rpcUrl: options.upstreamRpcUrl,
      backend: options.backend,
      anvilOptions: options.anvilOptions,
    });

  const shutdown = new AbortController();
  const bind = hostname(host);
  const server = http.createServer(
    {
      headersTimeout: Math.min(10_000, upstreamTimeoutMs),
      requestTimeout: 30000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      const rejectBody = { closeConnection: true, onFinish: () => req.destroy() };
      if (
        req.headersDistinct.host?.length !== 1 ||
        (req.headersDistinct.origin?.length ?? 0) > 1 ||
        !acceptsAuthority(
          bind,
          req.socket.localAddress,
          req.socket.localPort,
          req.headers.host,
          req.headers.origin,
        )
      ) {
        sendJson(
          res,
          403,
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Host or Origin" } },
          rejectBody,
        );
        return;
      }
      if (req.method !== "POST") {
        sendJson(
          res,
          405,
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Only POST requests are supported" },
          },
          rejectBody,
        );
        return;
      }

      const rawContentType = req.headers["content-type"] ?? "";
      const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mediaType !== "application/json") {
        sendJson(
          res,
          415,
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: "Unsupported Media Type: Content-Type must be application/json",
            },
          },
          rejectBody,
        );
        return;
      }

      const contentLengthHeader = req.headers["content-length"];
      if (contentLengthHeader !== undefined) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          sendJson(
            res,
            413,
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Request body too large" },
            },
            { closeConnection: true, onFinish: () => req.destroy() },
          );
          return;
        }
      }

      const disconnected = new AbortController();
      const signal = AbortSignal.any([
        shutdown.signal,
        disconnected.signal,
        AbortSignal.timeout(upstreamTimeoutMs),
      ]);
      const cancel = () => disconnected.abort();
      res.once("close", cancel);
      const expire = () =>
        sendJson(
          res,
          502,
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Upstream RPC error: request deadline exceeded" },
          },
          { closeConnection: true, onFinish: () => req.destroy() },
        );
      signal.addEventListener("abort", expire, { once: true });
      let rawBody: string;
      try {
        rawBody = await readBodyWithLimit(req, maxBodyBytes);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
        sendJson(
          res,
          status,
          {
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: err instanceof Error ? err.message : "Failed to read request body",
            },
          },
          status === 413 ? { closeConnection: true, onFinish: () => req.destroy() } : {},
        );
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        });
        return;
      }

      const singleRequestId =
        !Array.isArray(parsed) && parsed && typeof parsed === "object"
          ? ((parsed as JsonRpcRequest).id ?? null)
          : null;

      try {
        signal.removeEventListener("abort", expire);
        signal.throwIfAborted();
        const handled = await withDeadline(
          handleSingleOrBatch(options, simulator, resolvedPolicy, parsed, signal),
          signal,
        );
        if (handled.isEmpty) {
          sendNoContent(res);
        } else {
          sendJson(res, handled.status, handled.body);
        }
      } catch (err) {
        if (err instanceof UpstreamRpcError || signal.aborted) {
          const failure = signal.aborted
            ? new UpstreamRpcError("Request deadline exceeded", 502)
            : (err as UpstreamRpcError);
          sendJson(
            res,
            failure.statusCode,
            {
              jsonrpc: "2.0",
              id: singleRequestId,
              error: {
                code: -32603,
                message: `Upstream RPC error: ${failure.message}`,
              },
            },
            { closeConnection: signal.aborted },
          );
        } else {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            id: singleRequestId,
            error: {
              code: -32603,
              message: "Internal proxy error",
            },
          });
        }
      }
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Failed to resolve bound proxy server address");
  }

  return {
    host,
    port: addr.port,
    url: `http://${listenName(host)}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        shutdown.abort();
        const forceClose = setTimeout(() => server.closeAllConnections(), 1000);
        forceClose.unref();
        server.close((err) => {
          clearTimeout(forceClose);
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
