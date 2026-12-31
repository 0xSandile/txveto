import { ZERO_ADDRESS } from "./constants.js";
import { extractEffects } from "./extractor/index.js";
import { evaluatePolicy } from "./policy/evaluator.js";
import type { PolicyConfig } from "./policy/schema.js";
import { backendName, isBuiltin, parseEvidence } from "./simulator/evidence.js";
import { terminal } from "./terminal.js";
import { validateContext } from "./transaction.js";
import type { SimulationResult, Simulator, TxInput, VetoReport } from "./types.js";

export function reportReasons(report: VetoReport) {
  // Bound the public exception and RPC summary independently of the structured report.
  let summary = "";
  for (const finding of report.findings) {
    if (finding.severity !== report.decision) continue;
    if (summary) summary += "; ";
    summary += `${finding.rule}: ${finding.message.slice(0, 1025)}`;
    if (summary.length > 1024) return `${terminal(summary.slice(0, 1023))}…`;
  }
  return terminal(summary) || report.decision;
}

export function shouldBlock(report: VetoReport, blockOnWarn = false) {
  return report.decision === "BLOCK" || (blockOnWarn && report.decision === "WARN");
}

function failure(
  simulator: Simulator,
  reason: SimulationResult["failure"],
  error: string,
): SimulationResult {
  return {
    ok: false,
    backend: backendName(simulator),
    failure: reason,
    error,
    logs: [],
    stateDiffs: [],
  };
}

export async function inspectTransaction(
  tx: TxInput,
  policy: PolicyConfig,
  simulator: Simulator,
  signal?: AbortSignal,
): Promise<VetoReport> {
  if (!tx || typeof tx !== "object") throw new TypeError("A transaction is required");
  if (!simulator || typeof simulator.simulate !== "function")
    throw new TypeError("A simulator is required");
  let simulation: SimulationResult;
  const error = validateContext(tx);
  if (error) simulation = failure(simulator, "invalid-transaction", error);
  else if (signal?.aborted) simulation = failure(simulator, "cancelled", "Simulation cancelled");
  else {
    let snapshot: TxInput;
    try {
      snapshot = structuredClone(tx);
    } catch {
      const invalid = failure(simulator, "invalid-transaction", "Transaction is not cloneable");
      return evaluatePolicy(tx, invalid, extractEffects(tx, invalid), policy);
    }
    try {
      signal?.throwIfAborted();
      const raw = await simulator.simulate(snapshot, signal);
      if (isBuiltin(simulator)) simulation = raw;
      else if (
        raw?.ok === false &&
        raw.backend === simulator.name &&
        (raw.failure === "rpc" ||
          raw.failure === "unsupported-method" ||
          raw.failure === "cancelled" ||
          raw.failure === "chain-mismatch" ||
          raw.failure === "invalid-transaction")
      ) {
        simulation = failure(simulator, raw.failure, "Custom simulation failed");
      } else
        simulation =
          parseEvidence(tx, raw, simulator) ??
          failure(simulator, "invalid-response", "Invalid custom simulation evidence");
      if (simulation.ok && tx.chainId !== undefined && simulation.chainId !== tx.chainId) {
        simulation = failure(
          simulator,
          "chain-mismatch",
          "Simulator did not confirm the requested chain",
        );
      }
    } catch {
      simulation = failure(
        simulator,
        "invalid-response",
        "Simulator did not return valid evidence",
      );
    }
  }
  if (signal?.aborted) simulation = failure(simulator, "cancelled", "Simulation cancelled");
  const effects = extractEffects(error ? { from: ZERO_ADDRESS } : tx, simulation);
  return evaluatePolicy(tx, simulation, effects, policy);
}
