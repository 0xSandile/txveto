import { extractEffects } from "./extractor/index.js";
import { evaluatePolicy } from "./policy/evaluator.js";
import { resolvePolicy } from "./policy/loader.js";
import type { PresetName } from "./policy/presets.js";
import type { PolicyConfig } from "./policy/schema.js";
import type { Simulator, TxInput, VetoReport } from "./types.js";

export class TxVetoBlockedError extends Error {
  readonly report: VetoReport;

  constructor(report: VetoReport) {
    const blockReasons = report.findings
      .filter((f) => f.severity === "BLOCK")
      .map((f) => `${f.rule}: ${f.message}`);
    const reasons =
      blockReasons.length > 0
        ? blockReasons
        : report.findings
            .filter((f) => f.severity === "WARN")
            .map((f) => `${f.rule}: ${f.message}`);
    const summary =
      reasons.length > 0 ? reasons.join("; ") : `Transaction blocked (${report.decision})`;
    super(`Transaction vetoed by txveto: ${summary}`);
    this.name = "TxVetoBlockedError";
    this.report = report;
  }
}

export type VetoTransactionOptions = {
  tx: TxInput;
  policy: PolicyConfig | PresetName | string;
  simulator: Simulator;
};

export async function vetoTransaction(options: VetoTransactionOptions): Promise<VetoReport> {
  const policy = await resolvePolicy(options.policy);
  const simulation = await options.simulator.simulate(options.tx);
  const effects = extractEffects(options.tx, simulation);
  return evaluatePolicy(options.tx, simulation, effects, policy);
}

export * from "./constants.js";
export * from "./extractor/index.js";
export * from "./formatter/index.js";
export * from "./policy/evaluator.js";
export * from "./policy/loader.js";
export * from "./policy/presets.js";
export * from "./policy/schema.js";
export * from "./simulator/index.js";
export * from "./types.js";
