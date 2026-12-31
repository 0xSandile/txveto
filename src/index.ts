import { inspectTransaction, reportReasons } from "./inspection.js";
import { resolvePolicy } from "./policy/loader.js";
import type { PresetName } from "./policy/presets.js";
import type { PolicyConfig } from "./policy/schema.js";
import { enrichAuthorizationAuthorities, validateContext } from "./transaction.js";
import type { Simulator, TxInput, VetoReport } from "./types.js";

export class TxVetoBlockedError extends Error {
  readonly report: VetoReport;

  constructor(report: VetoReport) {
    const summary = reportReasons(report);
    super(`Transaction vetoed by txveto: ${summary}`);
    this.name = "TxVetoBlockedError";
    this.report = report;
  }
}

export type VetoTransactionOptions = {
  tx: TxInput;
  policy: PolicyConfig | PresetName | string;
  simulator: Simulator;
  signal?: AbortSignal | undefined;
};

export async function vetoTransaction(options: VetoTransactionOptions): Promise<VetoReport> {
  const policy = await resolvePolicy(options.policy);
  const tx =
    validateContext(options.tx) || options.signal?.aborted
      ? options.tx
      : await enrichAuthorizationAuthorities(options.tx, options.signal).catch((err) => {
          if (options.signal?.aborted) return options.tx;
          throw err;
        });
  return inspectTransaction(tx, policy, options.simulator, options.signal);
}

export * from "./constants.js";
export * from "./extractor/index.js";
export * from "./formatter/index.js";
export { evaluatePolicy } from "./policy/evaluator.js";
export * from "./policy/loader.js";
export * from "./policy/presets.js";
export * from "./policy/schema.js";
export * from "./simulator/index.js";
export * from "./types.js";
