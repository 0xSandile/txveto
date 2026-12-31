import type { PublicClient } from "viem";
import type { SimulationBackend, SimulationResult, Simulator, TxInput } from "../types.js";
import { type AnvilSimulatorOptions, createAnvilForkSimulator } from "./anvil.js";
import { createDebugTraceSimulator } from "./debug-trace.js";
import { createEthSimulateSimulator } from "./eth-simulate.js";
import { isMethodUnsupportedError } from "./rpc.js";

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
    async simulate(tx: TxInput, signal?: AbortSignal): Promise<SimulationResult> {
      const first = await debugSim.simulate(tx, signal);
      if (
        !first.ok &&
        first.failure === "unsupported-method" &&
        first.failedMethod === "debug_traceCall"
      ) {
        const fallback = await ethSim.simulate(tx, signal);
        activeBackend = fallback.backend;
        return {
          ...fallback,
          attempts: [first.backend, fallback.backend],
          fallbackReason: "debug_traceCall unsupported",
        };
      }
      activeBackend = first.backend;
      return { ...first, attempts: [first.backend] };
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
