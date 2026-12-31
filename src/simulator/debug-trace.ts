import { type PublicClient, padHex } from "viem";
import { z } from "zod";
import { ZERO_SLOT } from "../constants.js";
import type {
  AccountStateDiff,
  Address,
  CallFrame,
  Hex,
  SimulatedLog,
  SimulationCapabilities,
  SimulationResult,
  StorageDiff,
  TxInput,
} from "../types.js";
import { createClientFromUrlOrClient } from "./eth-simulate.js";
import { builtin } from "./evidence.js";
import {
  address,
  bytes,
  callType,
  hexQuantity,
  logSchema,
  prepareCall,
  rpcFailure,
  SimulationError,
} from "./rpc.js";

const position = z.union([hexQuantity, z.number().int().nonnegative()]).transform(Number);
const traceSchema = z.object({
  type: callType,
  from: address,
  to: address.optional(),
  value: hexQuantity.optional(),
  input: bytes.optional(),
  output: bytes.optional(),
  gasUsed: hexQuantity.optional(),
  error: z.string().min(1).optional(),
  revertReason: z.string().optional(),
  logs: z.array(logSchema.extend({ position: position.optional() })).optional(),
  get calls(): z.ZodOptional<z.ZodArray<typeof traceSchema>> {
    return z.array(traceSchema).optional();
  },
});
const word = hexQuantity.refine((v) => v.length <= 66);
const accountSchema = z.object({
  balance: hexQuantity.optional(),
  code: bytes.optional(),
  storage: z.record(word, word).optional(),
});
const accountMap = z.record(address, accountSchema);
const diffSchema = z.object({ pre: accountMap, post: accountMap });
type RawPrestateAccount = z.infer<typeof accountSchema>;
type RawPrestateDiff = z.infer<typeof diffSchema>;
type RawCallTrace = z.infer<typeof traceSchema>;

const DEBUG_TRACE_CAPABILITIES: SimulationCapabilities = Object.freeze({
  callTrace: true,
  stateDiffs: true,
});

function parseHexBigInt(value: Hex | undefined): bigint | undefined {
  if (!value) return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

function normalizeWordHex(value: Hex): Hex {
  const lower = value.toLowerCase() as Hex;
  if (lower === "0x") return ZERO_SLOT;
  if (!/^0x[0-9a-f]+$/.test(lower)) return lower;
  try {
    return padHex(lower, { size: 32 }).toLowerCase() as Hex;
  } catch {
    return lower;
  }
}

function normalizeCallFrame(
  raw: RawCallTrace,
  logsOut: SimulatedLog[],
  parentReverted = false,
): CallFrame {
  const isReverted = parentReverted || Boolean(raw.error);
  if (!raw.to && !raw.error && raw.type !== "CREATE" && raw.type !== "CREATE2")
    throw new SimulationError("invalid-response", "Missing trace recipient");
  const logs = isReverted ? [] : (raw.logs ?? []);
  const children = raw.calls ?? [];
  // Geth position is the number of completed subcalls at the time of LOG.
  const positioned = logs.every((log) => log.position !== undefined);
  if (!positioned && logs.some((log) => log.position !== undefined))
    throw new SimulationError("invalid-response", "Mixed trace log positions");
  let cursor = 0;
  const childCalls: CallFrame[] = [];
  for (let i = 0; i <= children.length; i++) {
    while (cursor < logs.length) {
      const log = logs[cursor];
      if (!log || (positioned && log.position !== i)) break;
      logsOut.push({ address: log.address, topics: log.topics, data: log.data });
      cursor++;
    }
    const child = children[i];
    if (child) childCalls.push(normalizeCallFrame(child, logsOut, isReverted));
  }
  if (cursor !== logs.length)
    throw new SimulationError("invalid-response", "Invalid trace log positions");
  const value = parseHexBigInt(raw.value);

  return {
    type: raw.type,
    from: raw.from,
    ...(raw.to ? { to: raw.to } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(raw.input ? { input: raw.input } : {}),
    ...(raw.output ? { output: raw.output } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(childCalls && childCalls.length > 0 ? { calls: childCalls } : {}),
  };
}

function indexAccountsByLowercase(
  map: Readonly<Record<string, RawPrestateAccount>> | undefined,
): Map<string, RawPrestateAccount> {
  const out = new Map<string, RawPrestateAccount>();
  if (!map) return out;
  for (const [addr, account] of Object.entries(map)) {
    out.set(addr.toLowerCase(), account);
  }
  return out;
}

function indexStorageByNormalizedSlot(
  storage: Readonly<Record<string, Hex>> | undefined,
): Map<Hex, Hex> {
  const out = new Map<Hex, Hex>();
  if (!storage) return out;
  for (const [slot, value] of Object.entries(storage)) {
    out.set(normalizeWordHex(slot as Hex), normalizeWordHex(value));
  }
  return out;
}

function normalizePrestateDiff(raw: RawPrestateDiff): AccountStateDiff[] {
  const preMap = indexAccountsByLowercase(raw.pre);
  const postMap = indexAccountsByLowercase(raw.post);
  const addresses = new Set<string>([...preMap.keys(), ...postMap.keys()]);

  const diffs: AccountStateDiff[] = [];
  for (const addr of addresses) {
    const pre = preMap.get(addr);
    const post = postMap.get(addr);
    const preStorage = indexStorageByNormalizedSlot(pre?.storage);
    const postStorage = indexStorageByNormalizedSlot(post?.storage);
    const slots = new Set<Hex>([...preStorage.keys(), ...postStorage.keys()]);

    const storageDiffs: StorageDiff[] = [];
    for (const slot of slots) {
      const preVal = preStorage.get(slot) ?? ZERO_SLOT;
      const postVal = postStorage.get(slot) ?? ZERO_SLOT;
      if (preVal !== postVal) {
        storageDiffs.push({
          slot,
          pre: preVal,
          post: postVal,
        });
      }
    }

    const preBalance = parseHexBigInt(pre?.balance);
    const postBalance = parseHexBigInt(post?.balance);

    diffs.push({
      address: addr as Address,
      ...(preBalance !== undefined ? { preBalance } : {}),
      ...(postBalance !== undefined ? { postBalance } : {}),
      ...(pre?.code !== undefined ? { preCode: pre.code } : {}),
      ...(post?.code !== undefined ? { postCode: post.code } : {}),
      storageDiffs,
    });
  }

  return diffs;
}

export function createDebugTraceSimulator(
  rpcUrlOrClient: string | PublicClient,
  backendName: "debug_traceCall" | "anvil" = "debug_traceCall",
) {
  const client = createClientFromUrlOrClient(rpcUrlOrClient);

  return builtin({
    name: backendName,
    async simulate(tx: TxInput, signal?: AbortSignal): Promise<SimulationResult> {
      let method = "eth_chainId";
      try {
        const { call, chainId } = await prepareCall(client, tx, signal);
        method = "eth_blockNumber";
        const block = hexQuantity.parse(
          await client.request({ method: "eth_blockNumber" }, { signal }),
        );
        method = "debug_traceCall";
        const trace = (tracer: string, tracerConfig: Record<string, boolean>) =>
          client.request(
            {
              method: "debug_traceCall" as never,
              params: [call, block, { tracer, tracerConfig }] as never,
            },
            { signal },
          );
        const [callRaw, prestateRaw] = await Promise.all([
          trace("callTracer", { withLog: true }),
          trace("prestateTracer", { diffMode: true }),
        ]);
        method = "prestateTracer";
        const stateDiffs = normalizePrestateDiff(diffSchema.parse(prestateRaw));
        method = "callTracer";
        const raw = traceSchema.parse(callRaw);
        if (
          (tx.to ? raw.type !== "CALL" : raw.type !== "CREATE") ||
          (raw.input !== undefined &&
            raw.input.toLowerCase() !== (tx.data ?? "0x").toLowerCase()) ||
          raw.from.toLowerCase() !== tx.from.toLowerCase() ||
          (tx.to && raw.to?.toLowerCase() !== tx.to.toLowerCase()) ||
          BigInt(raw.value ?? 0) !== (tx.value ?? 0n)
        )
          throw new SimulationError("invalid-response", "Trace does not match transaction");
        const logs: SimulatedLog[] = [];
        const callTrace = normalizeCallFrame(raw, logs);
        return {
          ok: true,
          backend: backendName,
          chainId,
          blockNumber: BigInt(block),
          capabilities: DEBUG_TRACE_CAPABILITIES,
          gasUsed: parseHexBigInt(raw.gasUsed),
          revertReason: raw.error ? (raw.revertReason ?? raw.error) : undefined,
          logs,
          callTrace,
          stateDiffs,
        };
      } catch (err) {
        return rpcFailure(err, backendName, method, signal);
      }
    },
  });
}
