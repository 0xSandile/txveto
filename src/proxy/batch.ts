import { reportReasons, shouldBlock } from "../inspection.js";
import type { PolicyConfig } from "../policy/schema.js";
import { inspectResolvedWrite, isInspectedWriteMethod } from "../rpc/guard.js";
import type { Simulator, VetoReport } from "../types.js";
import type { ProxyServerOptions } from "./index.js";
export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
};

type HandledResponse = {
  status: number;
  body: unknown;
  isEmpty: boolean;
};

export class UpstreamRpcError extends Error {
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

function buildBlockedRpcError(id: string | number | null | undefined, report: VetoReport) {
  const reasons = reportReasons(report);
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: -32003,
      message: `Transaction vetoed by txveto: ${reasons || report.decision}`,
      data: {
        decision: report.decision,
        policyName: report.policyName,
        coverage: report.coverage,
        checks: report.checks,
      },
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
  signal: AbortSignal,
): Promise<HandledResponse> {
  let response: Response;
  try {
    response = await fetch(upstreamRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  } catch {
    throw new UpstreamRpcError("Request failed", 502);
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
    throw new UpstreamRpcError(
      `Upstream RPC returned non-JSON response (HTTP ${response.status})`,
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

export async function handleSingleOrBatch(
  options: ProxyServerOptions,
  simulator: Simulator,
  resolvedPolicy: PolicyConfig,
  payload: unknown,
  signal: AbortSignal,
): Promise<HandledResponse> {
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
    signal.throwIfAborted();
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

    const report = await inspectResolvedWrite(
      rpcReq.method,
      rpcReq.params,
      {
        simulator,
        policy: resolvedPolicy,
        blockOnWarn: options.blockOnWarn,
        onReport: options.onReport,
        signal,
      },
      resolvedPolicy,
    );

    if (report && shouldBlock(report, options.blockOnWarn)) {
      if (!notification) blockedByIndex.set(i, buildBlockedRpcError(rpcReq.id, report));
      continue;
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
    const upstream = await forwardUpstream(options.upstreamRpcUrl, toForward[0]?.item, signal);
    return { status: upstream.status, body: upstream.body, isEmpty: upstream.isEmpty };
  }

  // Forward only the allowed items of a batch
  const upstream = await forwardUpstream(
    options.upstreamRpcUrl,
    toForward.map((entry) => entry.item),
    signal,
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
}
