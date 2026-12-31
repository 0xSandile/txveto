import { type ChildProcess, spawn } from "node:child_process";
import type { SimulationCapabilities, SimulationResult, Simulator, TxInput } from "../types.js";
import { createDebugTraceSimulator } from "./debug-trace.js";
import { formatErrorMessage } from "./eth-simulate.js";

export type AnvilSimulatorOptions = {
  startupTimeoutMs?: number | undefined;
  anvilBinary?: string | undefined;
};

const ANVIL_CAPABILITIES: SimulationCapabilities = {
  callTrace: true,
  stateDiffs: true,
};

const MAX_STDERR_BYTES = 8_192;
const LISTENING_REGEX = /Listening on (?:https?:\/\/)?([^\s:]+):(\d+)/i;

const activeAnvilChildren = new Set<ChildProcess>();
let exitCleanupRegistered = false;
let signalCleanupRegistered = false;

function killAllActiveChildren(): void {
  for (const child of activeAnvilChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child errors
      }
    }
  }
  activeAnvilChildren.clear();
}

function onSigInt(): void {
  handleParentSignal("SIGINT");
}

function onSigTerm(): void {
  handleParentSignal("SIGTERM");
}

function unregisterSignalCleanup(): void {
  if (!signalCleanupRegistered) return;
  signalCleanupRegistered = false;
  process.off("SIGINT", onSigInt);
  process.off("SIGTERM", onSigTerm);
}

function handleParentSignal(signal: "SIGINT" | "SIGTERM"): void {
  killAllActiveChildren();
  unregisterSignalCleanup();
  if (process.listenerCount(signal) === 0) {
    process.kill(process.pid, signal);
  }
}

function registerSignalCleanup(): void {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.on("exit", killAllActiveChildren);
  }
  if (!signalCleanupRegistered) {
    signalCleanupRegistered = true;
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  }
}

function untrackChild(child: ChildProcess): void {
  activeAnvilChildren.delete(child);
  if (activeAnvilChildren.size === 0) {
    unregisterSignalCleanup();
  }
}

function trackChild(child: ChildProcess): void {
  activeAnvilChildren.add(child);
  registerSignalCleanup();
  child.once("exit", () => {
    untrackChild(child);
  });
}

function formatExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
): Error {
  const detail = stderr.trim();
  const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
  return new Error(`anvil exited before becoming ready (${reason})${detail ? `: ${detail}` : ""}`);
}

function waitForListeningUrl(
  child: ChildProcess,
  timeoutMs: number,
  getStderr: () => string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.off("exit", onExit);
      child.off("error", onError);
      fn();
    };

    const onStdout = (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const match = LISTENING_REGEX.exec(stdoutBuf);
      if (match?.[2]) {
        const host = match[1] === "0.0.0.0" || !match[1] ? "127.0.0.1" : match[1];
        const port = match[2];
        finish(() => resolve(`http://${host}:${port}`));
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() => reject(formatExitError(code, signal, getStderr())));
    };

    const onError = (err: Error) => {
      finish(() => reject(err));
    };

    const timer = setTimeout(() => {
      const detail = getStderr().trim();
      finish(() =>
        reject(
          new Error(
            `Timed out waiting for anvil to bind a port after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`,
          ),
        ),
      );
    }, timeoutMs);
    timer.unref();

    if (child.exitCode !== null || child.signalCode !== null) {
      finish(() => reject(formatExitError(child.exitCode, child.signalCode, getStderr())));
      return;
    }

    child.stdout?.on("data", onStdout);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function waitForAnvil(
  url: string,
  timeoutMs: number,
  child: ChildProcess,
  getStderr: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw formatExitError(child.exitCode, child.signalCode, getStderr());
    }

    const remaining = Math.max(1, deadline - Date.now());
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(Math.min(2_000, remaining)),
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: unknown } | undefined;
        if (typeof body?.result === "string" && body.result.startsWith("0x")) {
          return;
        }
      }
    } catch {
      // Retry until ready, child exits, or deadline expires
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      throw formatExitError(child.exitCode, child.signalCode, getStderr());
    }

    const sleepMs = Math.min(100, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.off("exit", onExit);
          resolve();
        }, sleepMs);
        t.unref();
        const onExit = () => {
          clearTimeout(t);
          resolve();
        };
        child.once("exit", onExit);
      });
    }
  }

  const detail = getStderr().trim();
  throw new Error(
    `Timed out waiting for anvil fork at ${url} after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`,
  );
}

function stopAnvil(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      untrackChild(child);
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child errors
      }
      untrackChild(child);
      resolve();
    }, 2_000);
    timer.unref();

    child.once("exit", () => {
      clearTimeout(timer);
      untrackChild(child);
      resolve();
    });

    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      untrackChild(child);
      resolve();
    }
  });
}

export function createAnvilForkSimulator(
  rpcUrl: string,
  options: AnvilSimulatorOptions = {},
): Simulator {
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const anvilBinary = options.anvilBinary ?? "anvil";

  return {
    name: "anvil",
    async simulate(tx: TxInput): Promise<SimulationResult> {
      let child: ChildProcess | undefined;
      try {
        const startedAt = Date.now();
        let stderrBuf = "";
        const getStderr = () => stderrBuf;

        const spawnError = await new Promise<Error | undefined>((resolve) => {
          const proc = spawn(anvilBinary, ["--fork-url", rpcUrl, "--port", "0"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          child = proc;

          proc.stderr?.on("data", (chunk: Buffer) => {
            if (stderrBuf.length < MAX_STDERR_BYTES) {
              stderrBuf += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderrBuf.length);
            }
          });

          let settled = false;
          proc.once("error", (err) => {
            if (!settled) {
              settled = true;
              resolve(err);
            }
          });
          proc.once("spawn", () => {
            trackChild(proc);
            if (!settled) {
              settled = true;
              resolve(undefined);
            }
          });
        });

        if (spawnError || !child) {
          const code = (spawnError as NodeJS.ErrnoException | undefined)?.code;
          const message =
            code === "ENOENT"
              ? "anvil not found on PATH; install Foundry (https://getfoundry.sh) or use --backend debug_traceCall"
              : formatErrorMessage(spawnError ?? new Error("Failed to spawn anvil"));
          return {
            ok: false,
            backend: "anvil",
            capabilities: ANVIL_CAPABILITIES,
            error: message,
            logs: [],
            stateDiffs: [],
          };
        }

        const anvilUrl = await waitForListeningUrl(child, startupTimeoutMs, getStderr);
        const remainingMs = Math.max(250, startupTimeoutMs - (Date.now() - startedAt));
        await waitForAnvil(anvilUrl, remainingMs, child, getStderr);

        const sim = createDebugTraceSimulator(anvilUrl, "anvil");
        return await sim.simulate(tx);
      } catch (err) {
        return {
          ok: false,
          backend: "anvil",
          capabilities: ANVIL_CAPABILITIES,
          error: formatErrorMessage(err),
          logs: [],
          stateDiffs: [],
        };
      } finally {
        if (child) {
          await stopAnvil(child);
        }
      }
    },
  };
}
