import { z } from "zod";
import type { SimulationResult, TxInput } from "../types.js";
import { address, bytes, callType, hexQuantity, logSchema } from "./rpc.js";

// Custom adapters supply normalized values, while RPC adapters parse wire quantities.
const frame = z.object({
  type: callType,
  from: address,
  to: address.optional(),
  value: z.bigint().nonnegative().optional(),
  input: bytes.optional(),
  output: bytes.optional(),
  error: z.string().min(1).optional(),
  get calls(): z.ZodOptional<z.ZodArray<typeof frame>> {
    return z.array(frame).optional();
  },
});
const word = hexQuantity.refine((v) => v.length <= 66);
const evidence = z.object({
  ok: z.literal(true),
  chainId: z.number().int().nonnegative().optional(),
  blockNumber: z.bigint().nonnegative().optional(),
  gasUsed: z.bigint().nonnegative().optional(),
  logs: z.array(logSchema),
  callTrace: frame.optional(),
  revertReason: z.string().optional(),
  capabilities: z.object({ callTrace: z.boolean(), stateDiffs: z.boolean() }).optional(),
  stateDiffs: z.array(
    z.object({
      address,
      preCode: bytes.optional(),
      postCode: bytes.optional(),
      storageDiffs: z.array(z.object({ slot: word, pre: word, post: word })),
    }),
  ),
});

export function validEvidence(tx: TxInput, simulation: SimulationResult): boolean {
  if (!evidence.safeParse(simulation).success) return false;
  const root = simulation.callTrace;
  if (!root) return true; // planChecks distinguishes unavailable evidence from empty state diffs.
  return (
    root.from.toLowerCase() === tx.from.toLowerCase() &&
    (tx.to
      ? root.type === "CALL" && root.to?.toLowerCase() === tx.to.toLowerCase()
      : root.type === "CREATE") &&
    (root.value ?? 0n) === (tx.value ?? 0n) &&
    (root.input === undefined || root.input.toLowerCase() === (tx.data ?? "0x").toLowerCase())
  );
}
