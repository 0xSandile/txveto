import { createPublicClient, http, type PublicClient, toHex } from "viem";
import type {
  Address,
  Hex,
  SimulatedLog,
  SimulationCapabilities,
  SimulationResult,
  TxInput,
} from "../types.js";

type RawSimLog = {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
};

type RawSimCallResult = {
  status?: Hex;
  gasUsed?: Hex;
  returnData?: Hex;
  error?: { code?: number; message?: string };
  logs?: readonly RawSimLog[];
};

type RawSimBlockResult = {
  number?: Hex;
  calls?: readonly RawSimCallResult[];
};

const ETH_SIMULATE_CAPABILITIES: SimulationCapabilities = {
  callTrace: false,
  stateDiffs: false,
};

export function createClientFromUrlOrClient(rpcUrlOrClient: string | PublicClient): PublicClient {
  if (typeof rpcUrlOrClient === "string") {
    return createPublicClient({
      transport: http(rpcUrlOrClient),
    });
  }
  return rpcUrlOrClient;
}

export function buildRpcCallObject(tx: TxInput): Record<string, unknown> {
  const call: Record<string, unknown> = {
    from: tx.from,
  };
  if (tx.to !== undefined && tx.to !== null) call.to = tx.to;
  if (tx.data !== undefined) call.data = tx.data;
  if (tx.value !== undefined) call.value = toHex(tx.value);
  if (tx.gas !== undefined) call.gas = toHex(tx.gas);
  if (tx.authorizationList !== undefined && tx.authorizationList.length > 0) {
    call.type = "0x4";
    call.authorizationList = tx.authorizationList.map((auth) => ({
      chainId: toHex(BigInt(auth.chainId)),
      address: auth.address,
      nonce: toHex(BigInt(auth.nonce)),
      ...(auth.yParity !== undefined ? { yParity: toHex(auth.yParity) } : {}),
      ...(auth.r !== undefined ? { r: toHex(BigInt(auth.r)) } : {}),
      ...(auth.s !== undefined ? { s: toHex(BigInt(auth.s)) } : {}),
    }));
  }
  return call;
}

function extractErrorChain(err: unknown): {
  codes: number[];
  names: string[];
  messages: string[];
} {
  const codes: number[] = [];
  const names: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;

  while (cur !== null && cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    if (typeof cur === "string") {
      messages.push(cur);
      break;
    }
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (typeof rec.code === "number") codes.push(rec.code);
      if (typeof rec.name === "string") names.push(rec.name);
      if (typeof rec.message === "string") messages.push(rec.message);
      if (typeof rec.shortMessage === "string") messages.push(rec.shortMessage);
      if (typeof rec.details === "string") messages.push(rec.details);
      cur = rec.cause;
    } else {
      messages.push(String(cur));
      break;
    }
  }

  return { codes, names, messages };
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const { codes } = extractErrorChain(err);
    const code = codes[0];
    if (code !== undefined && !err.message.includes(String(code))) {
      return `${err.message} (code ${code})`;
    }
    return err.message;
  }
  return String(err);
}

export function isMethodUnsupportedError(errOrMessage: unknown): boolean {
  const { codes, names, messages } = extractErrorChain(errOrMessage);
  if (codes.some((code) => code === -32601 || code === -32004)) {
    return true;
  }
  if (
    names.some((name) => name === "MethodNotFoundRpcError" || name === "MethodNotSupportedRpcError")
  ) {
    return true;
  }
  const combined = messages.join("\n").toLowerCase();
  return (
    combined.includes("method not found") ||
    combined.includes("method_not_found") ||
    combined.includes("does not exist/is not available") ||
    combined.includes("does not exist / is not available") ||
    combined.includes("unsupported method") ||
    combined.includes("method not supported") ||
    combined.includes("is not supported") ||
    combined.includes("-32601") ||
    combined.includes("-32004")
  );
}

export function createEthSimulateSimulator(rpcUrlOrClient: string | PublicClient) {
  const client = createClientFromUrlOrClient(rpcUrlOrClient);

  return {
    name: "eth_simulateV1" as const,
    async simulate(tx: TxInput): Promise<SimulationResult> {
      try {
        const result = (await client.request({
          method: "eth_simulateV1" as never,
          params: [
            {
              blockStateCalls: [
                {
                  calls: [buildRpcCallObject(tx)],
                },
              ],
              traceTransfers: true,
              validation: false,
            },
            "latest",
          ] as never,
        })) as readonly RawSimBlockResult[] | undefined;

        const firstBlock = result?.[0];
        const firstCall = firstBlock?.calls?.[0];
        if (!firstCall) {
          return {
            ok: false,
            backend: "eth_simulateV1",
            capabilities: ETH_SIMULATE_CAPABILITIES,
            error: "eth_simulateV1 returned an empty response",
            logs: [],
            stateDiffs: [],
          };
        }

        const logs: SimulatedLog[] = (firstCall.logs ?? []).map((log) => ({
          address: log.address,
          topics: log.topics,
          data: log.data,
        }));

        const reverted =
          (firstCall.status !== undefined && !/^0x0*1$/i.test(firstCall.status)) ||
          firstCall.error !== undefined;
        const revertReason = reverted
          ? (firstCall.error?.message ?? "execution reverted")
          : undefined;

        return {
          ok: true,
          backend: "eth_simulateV1",
          capabilities: ETH_SIMULATE_CAPABILITIES,
          ...(firstBlock?.number ? { blockNumber: BigInt(firstBlock.number) } : {}),
          ...(firstCall.gasUsed ? { gasUsed: BigInt(firstCall.gasUsed) } : {}),
          ...(revertReason !== undefined ? { revertReason } : {}),
          logs,
          stateDiffs: [],
        };
      } catch (err) {
        return {
          ok: false,
          backend: "eth_simulateV1",
          capabilities: ETH_SIMULATE_CAPABILITIES,
          error: formatErrorMessage(err),
          logs: [],
          stateDiffs: [],
        };
      }
    },
  };
}
