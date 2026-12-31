import { extractEffects } from "./extractor/index.js";
import { evaluatePolicy } from "./policy/evaluator.js";
import type { PolicyConfig } from "./policy/schema.js";
import { validEvidence } from "./simulator/evidence.js";
import { validateContext } from "./transaction.js";
import type { SimulationResult, Simulator, TxInput, VetoReport } from "./types.js";

export function reportReasons(report: VetoReport) {
  return (
    report.findings
      .filter((f) => f.severity === report.decision)
      .map((f) => `${f.rule}: ${f.message}`)
      .join("; ") || report.decision
  );
}

export function shouldBlock(report: VetoReport, blockOnWarn = false) {
  return report.decision === "BLOCK" || (blockOnWarn && report.decision === "WARN");
}

function failure(
  simulator: Simulator,
  reason: SimulationResult["failure"],
  error: string,
): SimulationResult {
  return { ok: false, backend: simulator.name, failure: reason, error, logs: [], stateDiffs: [] };
}

export async function inspectTransaction(
  tx: TxInput,
  policy: PolicyConfig,
  simulator: Simulator,
  signal?: AbortSignal,
): Promise<VetoReport> {
  let simulation: SimulationResult;
  const error = validateContext(tx);
  if (error) simulation = failure(simulator, "invalid-transaction", error);
  else {
    try {
      signal?.throwIfAborted();
      simulation = await simulator.simulate(tx, signal);
      if (simulation.ok && tx.chainId !== undefined && simulation.chainId !== tx.chainId) {
        simulation = failure(
          simulator,
          "chain-mismatch",
          "Simulator did not confirm the requested chain",
        );
      } else if (simulation.ok && simulator.name === "custom" && !validEvidence(tx, simulation)) {
        simulation = failure(simulator, "invalid-response", "Invalid custom simulation evidence");
      } else if (!simulation.ok && simulator.name === "custom") {
        simulation = failure(simulator, simulation.failure ?? "rpc", "Custom simulation failed");
      }
    } catch {
      simulation = failure(simulator, "rpc", "Simulator request failed");
    }
  }
  if (signal?.aborted) simulation = failure(simulator, "cancelled", "Simulation cancelled");
  const effects = extractEffects(tx, simulation);
  return evaluatePolicy(tx, simulation, effects, policy);
}
