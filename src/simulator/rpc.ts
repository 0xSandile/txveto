import { type PublicClient, toHex } from "viem";
import { z } from "zod";
import { transactionTypes, validateLiveContext } from "../transaction.js";
import type { SimulationResult, TxInput } from "../types.js";

const asHex = (value: string) => value as `0x${string}`;
export const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/i)
  .transform(asHex);
export const bytes = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
  .transform(asHex);
export const hexQuantity = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/)
  .transform(asHex);
export const callType = z.enum([
  "CALL",
  "STATICCALL",
  "CALLCODE",
  "DELEGATECALL",
  "CREATE",
  "CREATE2",
  "SELFDESTRUCT",
]);
export const logSchema = z.object({
  address,
  topics: z.array(bytes.refine((s) => s.length === 66)).max(4),
  data: bytes,
});

export class SimulationError extends Error {
  constructor(
    readonly failure: NonNullable<SimulationResult["failure"]>,
    message: string,
  ) {
    super(message);
  }
}

export async function prepareCall(client: PublicClient, tx: TxInput, signal?: AbortSignal) {
  const error = validateLiveContext(tx);
  if (error) throw new SimulationError("invalid-transaction", error);
  const raw = await client.request({ method: "eth_chainId" }, { signal });
  const chainId = Number(hexQuantity.parse(raw));
  if (!Number.isSafeInteger(chainId))
    throw new SimulationError("invalid-response", "Invalid RPC chain ID");
  if (tx.chainId !== undefined && tx.chainId !== chainId)
    throw new SimulationError(
      "chain-mismatch",
      `Expected chain ${tx.chainId}, RPC returned chain ${chainId}`,
    );
  const call: Record<string, unknown> = { from: tx.from };
  if (tx.to != null) call.to = tx.to;
  if (tx.data !== undefined) call.data = tx.data;
  for (const key of [
    "gas",
    "gasPrice",
    "maxFeePerGas",
    "maxPriorityFeePerGas",
    "value",
    "nonce",
    "chainId",
  ] as const) {
    const value = tx[key];
    if (value !== undefined) call[key] = toHex(value);
  }
  if (tx.type) call.type = transactionTypes[tx.type];
  if (tx.accessList !== undefined) call.accessList = tx.accessList;
  if (tx.authorizationList?.length) {
    call.type = "0x4";
    call.authorizationList = tx.authorizationList.map((auth) => ({
      chainId: toHex(BigInt(auth.chainId)),
      address: auth.address,
      nonce: toHex(BigInt(auth.nonce)),
      yParity: auth.yParity === undefined ? undefined : toHex(auth.yParity),
      r: auth.r === undefined ? undefined : toHex(BigInt(auth.r)),
      s: auth.s === undefined ? undefined : toHex(BigInt(auth.s)),
    }));
  }
  return { call, chainId };
}

// Keep provider details local. viem Error.message can contain the full URL and JSON body.
function errorInfo(err: unknown) {
  const codes: number[] = [],
    names: string[] = [],
    messages: string[] = [];
  let status: number | undefined;
  const seen = new Set<unknown>();
  while (err && !seen.has(err)) {
    seen.add(err);
    if (typeof err === "string") {
      messages.push(err);
      break;
    }
    if (typeof err !== "object") break;
    const rec = err as Record<string, unknown>;
    if (typeof rec.code === "number" && Number.isSafeInteger(rec.code)) codes.push(rec.code);
    if (typeof rec.status === "number" && Number.isInteger(rec.status)) status = rec.status;
    if (typeof rec.name === "string") names.push(rec.name);
    for (const msg of [rec.shortMessage, rec.details, rec.message])
      if (typeof msg === "string") messages.push(msg.split("\n")[0] ?? "");
    err = rec.cause;
  }
  return { codes, names, messages, status };
}

export function isMethodUnsupportedError(err: unknown) {
  const { codes, names, messages } = errorInfo(err);
  return (
    codes.some((c) => c === -32601 || c === -32004) ||
    names.some((n) => n === "MethodNotFoundRpcError" || n === "MethodNotSupportedRpcError") ||
    messages.some((m) =>
      /method[ _]not[ _](found|supported)|unsupported method|does not exist\s*\/\s*is not available|method .* is not supported|-32601|-32004/i.test(
        m,
      ),
    )
  );
}

export function rpcFailure(
  err: unknown,
  backend: SimulationResult["backend"],
  method: string,
  signal?: AbortSignal,
): SimulationResult {
  let failure: SimulationResult["failure"] = "rpc";
  let error: string;
  if (signal?.aborted) {
    failure = "cancelled";
    error = "Simulation cancelled";
  } else if (err instanceof SimulationError) {
    failure = err.failure;
    error = err.message;
  } else if (err instanceof z.ZodError) {
    failure = "invalid-response";
    error = `Invalid ${method} response`;
  } else {
    const { codes, status } = errorInfo(err);
    if (isMethodUnsupportedError(err)) failure = "unsupported-method";
    error = `${method} ${failure === "unsupported-method" ? "unsupported" : "request failed"}${status ? ` (HTTP ${status})` : ""}${codes.length ? ` (code ${codes[0]})` : ""}`;
  }
  return {
    ok: false,
    backend,
    failure,
    failedMethod: failure === "invalid-transaction" ? undefined : method,
    error,
    logs: [],
    stateDiffs: [],
  };
}
