import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { toJsonSafe } from "../formatter/index.js";
import { resolvePolicy } from "../policy/loader.js";
import type { PresetName } from "../policy/presets.js";
import type { PolicyConfig } from "../policy/schema.js";
import { createSimulator, type SimulatorBackendOption } from "../simulator/index.js";
import type { Simulator, VetoReport } from "../types.js";
import { inspectRpcWriteMethod, isInspectedWriteMethod } from "../viem/index.js";

export type ProxyServerOptions = {
  upstreamRpcUrl: string;
  policy: PolicyConfig | PresetName | string;
  simulator?: Simulator | undefined;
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

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
};

type UpstreamResponse = {
  status: number;
  body: unknown;
  isEmpty: boolean;
};

type HandledResponse = {
  status: number;
  body: unknown;
  isEmpty: boolean;
};

class UpstreamRpcError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = "UpstreamRpcError";
    this.statusCode = statusCode;
  }
}

const DENIED_WRITE_METHOD_RE =
  /^(?:eth|wallet|personal|mev|flashbots|debug)_send(?:private|raw)*(?:transaction|bundle|calls|useroperation)/i;

function isDeniedWriteMethod(method: string): boolean {
  if (isInspectedWriteMethod(method)) return false;
  return DENIED_WRITE_METHOD_RE.test(method);
}

function isWriteMethod(method: string): boolean {
  return isInspectedWriteMethod(method) || isDeniedWriteMethod(method);
}

function isNotification(rpcReq: JsonRpcRequest): boolean {
  return !("id" in rpcReq) || rpcReq.id === undefined;
}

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

function buildBlockedRpcError(id: string | number | null | undefined, report: VetoReport) {
  const blockReasons = report.findings
    .filter((f) => f.severity === "BLOCK")
    .map((f) => `${f.rule}: ${f.message}`);
  const reasons = (
    blockReasons.length > 0
      ? blockReasons
      : report.findings.filter((f) => f.severity === "WARN").map((f) => `${f.rule}: ${f.message}`)
  ).join("; ");
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: -32003,
      message: `Transaction vetoed by txveto: ${reasons || report.decision}`,
      data: toJsonSafe(report),
    },
  };
}

function buildPolicyRejectError(id: string | number | null | undefined, message: string) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: -32003,
      message,
    },
  };
}

async function forwardUpstream(
  upstreamRpcUrl: string,
  payload: unknown,
  timeoutMs: number,
): Promise<UpstreamResponse> {
  let response: Response;
  try {
    response = await fetch(upstreamRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new UpstreamRpcError(msg, 502);
  }

  const text = await response.text();
  if (response.status === 204 || text.trim().length === 0) {
    if (!response.ok) {
      throw new UpstreamRpcError(
        `Upstream RPC returned empty error response (HTTP ${response.status})`,
        response.status,
      );
    }
    return { status: response.status, body: undefined, isEmpty: true };
  }

  try {
    return { status: response.status, body: JSON.parse(text), isEmpty: false };
  } catch {
    const snippet = text.slice(0, 200).replace(/\s+/g, " ").trim();
    throw new UpstreamRpcError(
      `Upstream RPC returned non-JSON response (HTTP ${response.status}): ${snippet}`,
      response.status >= 400 ? response.status : 502,
    );
  }
}

function getResponseIdKey(item: unknown): string | number | null | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const rec = item as Record<string, unknown>;
  if (!("id" in rec)) return undefined;
  const id = rec.id;
  if (typeof id === "string" || typeof id === "number" || id === null) {
    return id;
  }
  return undefined;
}

export async function startProxyServer(options: ProxyServerOptions): Promise<RunningProxyServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8546;
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? 30_000;
  const resolvedPolicy = await resolvePolicy(options.policy);
  const simulator =
    options.simulator ??
    createSimulator({
      rpcUrl: options.upstreamRpcUrl,
      backend: options.backend,
    });

  const handleSingleOrBatch = async (payload: unknown): Promise<HandledResponse> => {
    const isBatch = Array.isArray(payload);
    const items: unknown[] = isBatch ? payload : [payload];

    if (isBatch && items.length === 0) {
      return {
        status: 200,
        isEmpty: false,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch" },
        },
      };
    }

    // Fail-closed: reject batches with >1 write/submission transaction so independent
    // simulations cannot be bypassed via multi-tx limit splitting or state chaining.
    let batchWriteCount = 0;
    if (isBatch) {
      for (const item of items) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const method = (item as JsonRpcRequest).method;
          if (typeof method === "string" && isWriteMethod(method)) {
            batchWriteCount++;
          }
        }
      }
    }
    const rejectMultiWriteBatch = isBatch && batchWriteCount > 1;

    const blockedByIndex = new Map<number, unknown>();
    const toForward: { index: number; item: JsonRpcRequest }[] = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        blockedByIndex.set(i, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid JSON-RPC request object" },
        });
        continue;
      }

      const rpcReq = item as JsonRpcRequest;
      if (typeof rpcReq.method !== "string") {
        blockedByIndex.set(i, {
          jsonrpc: "2.0",
          id: rpcReq.id ?? null,
          error: { code: -32600, message: "Invalid Request: missing method" },
        });
        continue;
      }

      const notification = isNotification(rpcReq);

      if (rejectMultiWriteBatch && isWriteMethod(rpcReq.method)) {
        if (!notification) {
          blockedByIndex.set(
            i,
            buildPolicyRejectError(
              rpcReq.id,
              "Transaction vetoed by txveto: batches containing multiple write transactions are rejected fail-closed",
            ),
          );
        }
        continue;
      }

      if (isDeniedWriteMethod(rpcReq.method)) {
        if (!notification) {
          blockedByIndex.set(
            i,
            buildPolicyRejectError(
              rpcReq.id,
              `Transaction vetoed by txveto: unsupported write method "${rpcReq.method}" is blocked by proxy`,
            ),
          );
        }
        continue;
      }

      const report = await inspectRpcWriteMethod(rpcReq.method, rpcReq.params, {
        simulator,
        policy: resolvedPolicy,
        blockOnWarn: options.blockOnWarn,
        onReport: options.onReport,
      });

      if (report) {
        const shouldBlock =
          report.decision === "BLOCK" ||
          (options.blockOnWarn === true && report.decision === "WARN");
        if (shouldBlock) {
          if (!notification) {
            blockedByIndex.set(i, buildBlockedRpcError(rpcReq.id, report));
          }
          continue;
        }
      }

      toForward.push({ index: i, item: rpcReq });
    }

    if (toForward.length === 0) {
      if (!isBatch) {
        if (!blockedByIndex.has(0)) {
          return { status: 204, body: undefined, isEmpty: true };
        }
        return { status: 200, body: blockedByIndex.get(0), isEmpty: false };
      }
      const blockedList = Array.from(blockedByIndex.entries())
        .sort(([a], [b]) => a - b)
        .map(([, resp]) => resp);
      if (blockedList.length === 0) {
        return { status: 204, body: undefined, isEmpty: true };
      }
      return { status: 200, body: blockedList, isEmpty: false };
    }

    if (!isBatch) {
      const upstream = await forwardUpstream(
        options.upstreamRpcUrl,
        toForward[0]?.item,
        upstreamTimeoutMs,
      );
      return { status: upstream.status, body: upstream.body, isEmpty: upstream.isEmpty };
    }

    // Forward only the allowed items of a batch
    const upstream = await forwardUpstream(
      options.upstreamRpcUrl,
      toForward.map((entry) => entry.item),
      upstreamTimeoutMs,
    );

    if (upstream.isEmpty) {
      const blockedList = Array.from(blockedByIndex.entries())
        .sort(([a], [b]) => a - b)
        .map(([, resp]) => resp);
      if (blockedList.length === 0) {
        return { status: 204, body: undefined, isEmpty: true };
      }
      return { status: 200, body: blockedList, isEmpty: false };
    }

    if (!Array.isArray(upstream.body)) {
      if (blockedByIndex.size === 0) {
        return { status: upstream.status, body: upstream.body, isEmpty: false };
      }
      const blockedList = Array.from(blockedByIndex.entries())
        .sort(([a], [b]) => a - b)
        .map(([, resp]) => resp);
      return {
        status: upstream.status,
        body: [...blockedList, upstream.body],
        isEmpty: false,
      };
    }

    // Correlate upstream batch responses by JSON-RPC id (JSON-RPC 2.0 §6) without
    // relying on positional alignment or ever emitting undefined/null holes.
    const upstreamById = new Map<string | number | null, unknown[]>();
    const unmatchedUpstream: unknown[] = [];
    for (const resp of upstream.body) {
      const idKey = getResponseIdKey(resp);
      if (idKey === undefined) {
        unmatchedUpstream.push(resp);
        continue;
      }
      const bucket = upstreamById.get(idKey);
      if (bucket) {
        bucket.push(resp);
      } else {
        upstreamById.set(idKey, [resp]);
      }
    }

    const forwardByIndex = new Map<number, JsonRpcRequest>(
      toForward.map((entry) => [entry.index, entry.item]),
    );
    const merged: unknown[] = [];

    for (let i = 0; i < items.length; i++) {
      if (blockedByIndex.has(i)) {
        merged.push(blockedByIndex.get(i));
        continue;
      }
      const forwarded = forwardByIndex.get(i);
      if (forwarded && !isNotification(forwarded)) {
        const idKey = forwarded.id ?? null;
        const bucket = upstreamById.get(idKey);
        if (bucket && bucket.length > 0) {
          merged.push(bucket.shift());
        }
      }
    }

    for (const remaining of upstreamById.values()) {
      for (const resp of remaining) {
        merged.push(resp);
      }
    }
    for (const resp of unmatchedUpstream) {
      merged.push(resp);
    }

    if (merged.length === 0) {
      return { status: 204, body: undefined, isEmpty: true };
    }
    return { status: upstream.status, body: merged, isEmpty: false };
  };

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Only POST requests are supported" },
      });
      return;
    }

    const rawContentType = req.headers["content-type"] ?? "";
    const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      sendJson(res, 415, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Unsupported Media Type: Content-Type must be application/json",
        },
      });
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
      const handled = await handleSingleOrBatch(parsed);
      if (handled.isEmpty) {
        sendNoContent(res);
      } else {
        sendJson(res, handled.status, handled.body);
      }
    } catch (err) {
      if (err instanceof UpstreamRpcError) {
        sendJson(res, err.statusCode, {
          jsonrpc: "2.0",
          id: singleRequestId,
          error: {
            code: -32603,
            message: `Upstream RPC error: ${err.message}`,
          },
        });
      } else {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          id: singleRequestId,
          error: {
            code: -32603,
            message: `Internal proxy error: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      }
    }
  });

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
    url: `http://${host}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
