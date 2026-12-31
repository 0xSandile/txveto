import type { PublicClient } from "viem";
import type { SimulationBackend, SimulationResult, Simulator, TxInput } from "../types.js";
import { type AnvilSimulatorOptions, createAnvilForkSimulator } from "./anvil.js";
import { createDebugTraceSimulator } from "./debug-trace.js";
import { createEthSimulateSimulator, isMethodUnsupportedError } from "./eth-simulate.js";

export type SimulatorBackendOption = "auto" | "eth_simulateV1" | "debug_traceCall" | "anvil";

export type CreateSimulatorOptions = {
  rpcUrl: string;
  backend?: SimulatorBackendOption | undefined;
  client?: PublicClient | undefined;
  anvilOptions?: AnvilSimulatorOptions | undefined;
};

export function createSimulator(options: CreateSimulatorOptions): Simulator {
  const backend = options.backend ?? "auto";
  const target = options.client ?? options.rpcUrl;

  if (backend === "eth_simulateV1") {
    return createEthSimulateSimulator(target);
  }
  if (backend === "debug_traceCall") {
    return createDebugTraceSimulator(target);
  }
  if (backend === "anvil") {
    return createAnvilForkSimulator(options.rpcUrl, options.anvilOptions);
  }

  const debugSim = createDebugTraceSimulator(target);
  const ethSim = createEthSimulateSimulator(target);
  let activeBackend: SimulationBackend = "debug_traceCall";

  return {
    get name(): SimulationBackend {
      return activeBackend;
    },
    async simulate(tx: TxInput): Promise<SimulationResult> {
      const first = await debugSim.simulate(tx);
      if (!first.ok && first.error && isMethodUnsupportedError(first.error)) {
        const fallback = await ethSim.simulate(tx);
        activeBackend = fallback.backend;
        return fallback;
      }
      activeBackend = first.backend;
      return first;
    },
  };
}

export {
  type AnvilSimulatorOptions,
  createAnvilForkSimulator,
  createDebugTraceSimulator,
  createEthSimulateSimulator,
  isMethodUnsupportedError,
};
