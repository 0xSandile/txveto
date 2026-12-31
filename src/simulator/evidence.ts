import { z } from "zod";
import type { SimulationResult, Simulator, TxInput } from "../types.js";
import { address, bytes, callType, hexQuantity, logSchema } from "./rpc.js";

// Custom adapters supply normalized values, while RPC adapters parse wire quantities.
const builtins = new WeakSet<Simulator>();
export function builtin<T extends Simulator>(adapter: T): T {
  builtins.add(adapter);
  return Object.freeze(adapter);
}
export function isBuiltin(adapter: Simulator) {
  return builtins.has(adapter);
}

const backend = z.enum(["anvil", "custom", "eth_simulateV1", "debug_traceCall", "auto"]);
export function backendName(adapter: Simulator) {
  return backend.safeParse(adapter.name).data ?? "custom";
}

const frame = z.object({
  type: callType,
  from: address,
  to: address.optional(),
  value: z.bigint().nonnegative().optional(),
  input: bytes.optional(),
  output: bytes.optional(),
  error: z
    .string()
    .min(1)
    .transform(() => "execution failed")
    .optional(),
  get calls(): z.ZodOptional<z.ZodArray<typeof frame>> {
    return z.array(frame).optional();
  },
});
const word = hexQuantity.refine((v) => v.length <= 66);
const evidence = z.object({
  backend,
  ok: z.literal(true),
  chainId: z.number().int().nonnegative().optional(),
  blockNumber: z.bigint().nonnegative().optional(),
  gasUsed: z.bigint().nonnegative().optional(),
  logs: z.array(logSchema),
  callTrace: frame.optional(),
  revertReason: z
    .string()
    .transform(() => "execution reverted")
    .optional(),
  capabilities: z
    .object({
      nativeTransfers: z.boolean().optional(),
      callTrace: z.boolean(),
      stateDiffs: z.boolean(),
    })
    .optional(),
  stateDiffs: z.array(
    z.object({
      address,
      preBalance: z.bigint().nonnegative().optional(),
      postBalance: z.bigint().nonnegative().optional(),
      preCode: bytes.optional(),
      postCode: bytes.optional(),
      storageDiffs: z.array(z.object({ slot: word, pre: word, post: word })),
    }),
  ),
});

function validFrame(node: z.infer<typeof frame>): boolean {
  return (
    Boolean(node.error || node.to || node.type === "CREATE" || node.type === "CREATE2") &&
    (node.calls?.every(validFrame) ?? true)
  );
}

export function parseEvidence(
  tx: TxInput,
  raw: unknown,
  adapter: Simulator,
): SimulationResult | undefined {
  const result = evidence.safeParse(raw);
  if (!result.success || result.data.backend !== adapter.name || adapter.name === "auto") return;
  const root = result.data.callTrace;
  if (!root) return result.data;
  if (
    validFrame(root) &&
    root.from.toLowerCase() === tx.from.toLowerCase() &&
    (tx.to
      ? root.type === "CALL" && root.to?.toLowerCase() === tx.to.toLowerCase()
      : root.type === "CREATE") &&
    (root.value ?? 0n) === (tx.value ?? 0n) &&
    (root.input === undefined || root.input.toLowerCase() === (tx.data ?? "0x").toLowerCase())
  )
    return result.data;
}
