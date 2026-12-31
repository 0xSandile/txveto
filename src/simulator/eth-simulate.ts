import { createPublicClient, http, type PublicClient } from "viem";
import { z } from "zod";
import type { SimulationResult, TxInput } from "../types.js";
import { builtin } from "./evidence.js";
import { hexQuantity, logSchema, prepareCall, rpcFailure } from "./rpc.js";

export function createClientFromUrlOrClient(target: string | PublicClient): PublicClient {
  return typeof target === "string"
    ? createPublicClient({
        transport: http(target, { retryCount: 0, fetchOptions: { redirect: "error" } }),
      })
    : target;
}

const response = z.tuple([
  z.object({
    number: hexQuantity,
    calls: z.tuple([
      z
        .object({
          status: hexQuantity.refine((s) => BigInt(s) <= 1n),
          gasUsed: hexQuantity,
          logs: z.array(logSchema).nullish(),
          error: z.object({ code: z.number().optional() }).nullish(),
        })
        .refine((call) => BigInt(call.status) === 0n || (call.logs != null && call.error == null)),
    ]),
  }),
]);
const capabilities = Object.freeze({ nativeTransfers: true, callTrace: false, stateDiffs: false });

export function createEthSimulateSimulator(target: string | PublicClient) {
  const client = createClientFromUrlOrClient(target);
  const backend = "eth_simulateV1" as const;
  return builtin({
    name: backend,
    async simulate(tx: TxInput, signal?: AbortSignal): Promise<SimulationResult> {
      let method = "eth_chainId";
      try {
        const { call, chainId } = await prepareCall(client, tx, signal);
        method = backend;
        const [block] = response.parse(
          await client.request(
            {
              method: backend as never,
              params: [
                { blockStateCalls: [{ calls: [call] }], traceTransfers: true, validation: false },
                "latest",
              ] as never,
            },
            { signal },
          ),
        );
        const result = block.calls[0];
        const reverted = BigInt(result.status) === 0n;
        return {
          ok: true,
          backend,
          chainId,
          capabilities,
          blockNumber: BigInt(block.number),
          gasUsed: BigInt(result.gasUsed),
          revertReason: reverted ? "execution reverted" : undefined,
          logs: reverted ? [] : (result.logs ?? []),
          stateDiffs: [],
        };
      } catch (err) {
        return { ...rpcFailure(err, backend, method, signal), capabilities };
      }
    },
  });
}
