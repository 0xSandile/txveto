import { type PublicClient, padHex } from "viem";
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
import {
  buildRpcCallObject,
  createClientFromUrlOrClient,
  formatErrorMessage,
} from "./eth-simulate.js";

type RawCallTrace = {
  type?: string;
  from?: Address;
  to?: Address;
  value?: Hex;
  input?: Hex;
  output?: Hex;
  gasUsed?: Hex;
  error?: string;
  revertReason?: string;
  logs?: readonly { address: Address; topics: readonly Hex[]; data: Hex }[];
  calls?: readonly RawCallTrace[];
};

type RawPrestateAccount = {
  balance?: Hex;
  code?: Hex;
  storage?: Readonly<Record<string, Hex>>;
};

type RawPrestateDiff = {
  pre?: Readonly<Record<string, RawPrestateAccount>>;
  post?: Readonly<Record<string, RawPrestateAccount>>;
};

const ZERO_SLOT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

const DEBUG_TRACE_CAPABILITIES: SimulationCapabilities = {
  callTrace: true,
  stateDiffs: true,
};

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
  if (!isReverted && raw.logs) {
    for (const log of raw.logs) {
      logsOut.push({
        address: log.address,
        topics: log.topics,
        data: log.data,
      });
    }
  }

  const childCalls = raw.calls?.map((child) => normalizeCallFrame(child, logsOut, isReverted));
  const value = parseHexBigInt(raw.value);

  return {
    type: raw.type ?? "CALL",
    from: (raw.from ?? "0x0000000000000000000000000000000000000000") as Address,
    ...(raw.to ? { to: raw.to } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(raw.input ? { input: raw.input } : {}),
    ...(raw.output ? { output: raw.output } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(childCalls && childCalls.length > 0 ? { calls: childCalls } : {}),
  };
}

function isValidPrestateDiff(raw: unknown): raw is RawPrestateDiff {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  const hasPre = "pre" in rec && rec.pre !== undefined;
  const hasPost = "post" in rec && rec.post !== undefined;
  if (!hasPre && !hasPost) {
    return false;
  }
  if (hasPre && (typeof rec.pre !== "object" || rec.pre === null || Array.isArray(rec.pre))) {
    return false;
  }
  if (hasPost && (typeof rec.post !== "object" || rec.post === null || Array.isArray(rec.post))) {
    return false;
  }
  return true;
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

  return {
    name: backendName,
    async simulate(tx: TxInput): Promise<SimulationResult> {
      try {
        const callObj = buildRpcCallObject(tx);

        // Pin both debug_traceCall invocations to the same block to avoid state skew
        let blockTag: Hex | "latest" = "latest";
        let blockNumber: bigint | undefined;
        try {
          const latestBlockHex = (await client.request({
            method: "eth_blockNumber",
          })) as unknown;
          if (typeof latestBlockHex === "string" && /^0x[0-9a-fA-F]+$/.test(latestBlockHex)) {
            blockTag = latestBlockHex as Hex;
            blockNumber = BigInt(latestBlockHex);
          }
        } catch {
          // Fall back to "latest" if eth_blockNumber is not stubbed on a custom transport;
          // genuine RPC failures will surface on debug_traceCall below.
        }

        const [callTraceRaw, prestateRaw] = await Promise.all([
          client.request({
            method: "debug_traceCall" as never,
            params: [
              callObj,
              blockTag,
              { tracer: "callTracer", tracerConfig: { withLog: true } },
            ] as never,
          }) as Promise<RawCallTrace | undefined>,
          client.request({
            method: "debug_traceCall" as never,
            params: [
              callObj,
              blockTag,
              { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
            ] as never,
          }) as Promise<unknown>,
        ]);

        if (!callTraceRaw) {
          return {
            ok: false,
            backend: backendName,
            capabilities: DEBUG_TRACE_CAPABILITIES,
            error: "debug_traceCall returned an empty call trace",
            logs: [],
            stateDiffs: [],
          };
        }

        if (!isValidPrestateDiff(prestateRaw)) {
          return {
            ok: false,
            backend: backendName,
            capabilities: DEBUG_TRACE_CAPABILITIES,
            error:
              "debug_traceCall prestateTracer (diffMode) returned an invalid or non-diff response",
            logs: [],
            stateDiffs: [],
          };
        }

        const logs: SimulatedLog[] = [];
        const callTrace = normalizeCallFrame(callTraceRaw, logs);
        const stateDiffs = normalizePrestateDiff(prestateRaw);
        const gasUsed = parseHexBigInt(callTraceRaw.gasUsed);
        const revertReason = callTraceRaw.error
          ? (callTraceRaw.revertReason ?? callTraceRaw.error)
          : undefined;

        return {
          ok: true,
          backend: backendName,
          capabilities: DEBUG_TRACE_CAPABILITIES,
          ...(blockNumber !== undefined ? { blockNumber } : {}),
          ...(gasUsed !== undefined ? { gasUsed } : {}),
          ...(revertReason !== undefined ? { revertReason } : {}),
          logs,
          callTrace,
          stateDiffs,
        };
      } catch (err) {
        return {
          ok: false,
          backend: backendName,
          capabilities: DEBUG_TRACE_CAPABILITIES,
          error: formatErrorMessage(err),
          logs: [],
          stateDiffs: [],
        };
      }
    },
  };
}
