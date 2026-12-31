import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateLiveContext } from "../transaction.js";
import type { SimulationCapabilities, SimulationResult, Simulator, TxInput } from "../types.js";
import { createDebugTraceSimulator } from "./debug-trace.js";
import { builtin } from "./evidence.js";

class AnvilError extends Error {}

export type AnvilSimulatorOptions = {
  maxConcurrentForks?: number | undefined;
  startupTimeoutMs?: number | undefined;
  anvilBinary?: string | undefined;
};

const ANVIL_CAPABILITIES: SimulationCapabilities = Object.freeze({
  callTrace: true,
  stateDiffs: true,
});

const LISTENING_REGEX = /Listening on (?:https?:\/\/)?([^\s:]+):(\d+)\r?\n/i;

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
  const hasHandler = process.listenerCount(signal) > 1;
  killAllActiveChildren();
  unregisterSignalCleanup();
  if (!hasHandler) {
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
    process.prependListener("SIGINT", onSigInt);
    process.prependListener("SIGTERM", onSigTerm);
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

function formatExitError(code: number | null, signal: NodeJS.Signals | null): Error {
  const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
  return new AnvilError(`anvil exited before becoming ready (${reason})`);
}

function waitForListeningUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stdout?.resume();
      child.off("exit", onExit);
      child.off("error", onError);
      fn();
    };

    const onStdout = (chunk: Buffer) => {
      stdoutBuf = (stdoutBuf + chunk.toString("utf8")).slice(-8192);
      const match = LISTENING_REGEX.exec(stdoutBuf);
      if (match?.[2]) {
        const host = match[1] === "0.0.0.0" || !match[1] ? "127.0.0.1" : match[1];
        const port = match[2];
        finish(() => resolve(`http://${host}:${port}`));
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() => reject(formatExitError(code, signal)));
    };

    const onError = (err: Error) => {
      finish(() => reject(err));
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(new AnvilError(`Timed out waiting for anvil to bind a port after ${timeoutMs}ms`)),
      );
    }, timeoutMs);
    timer.unref();

    if (child.exitCode !== null || child.signalCode !== null) {
      finish(() => reject(formatExitError(child.exitCode, child.signalCode)));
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
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) {
      throw formatExitError(child.exitCode, child.signalCode);
    }

    const remaining = Math.max(1, deadline - Date.now());
    try {
      const timeout = AbortSignal.timeout(Math.min(2_000, remaining));
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: unknown } | undefined;
        if (typeof body?.result === "string" && /^0x[0-9a-f]+$/i.test(body.result)) {
          return;
        }
      }
    } catch {
      // Retry until ready, child exits, or deadline expires
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      throw formatExitError(child.exitCode, child.signalCode);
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

  throw new AnvilError(`Timed out waiting for anvil fork at ${url} after ${timeoutMs}ms`);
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
  const limit = options.maxConcurrentForks ?? 2;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Invalid maximum concurrent forks");
  let inFlight = 0;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  if (
    !Number.isSafeInteger(startupTimeoutMs) ||
    startupTimeoutMs <= 0 ||
    startupTimeoutMs > 2147483647
  )
    throw new RangeError("Invalid Anvil startup timeout");
  const binary = options.anvilBinary ?? "anvil";
  // Resolve explicit paths before changing the child's working directory.
  const anvilBinary = /[\\/]/.test(binary) ? resolve(binary) : binary;

  return builtin({
    name: "anvil",
    async simulate(tx: TxInput, signal?: AbortSignal): Promise<SimulationResult> {
      if (signal?.aborted)
        return {
          ok: false,
          backend: "anvil",
          capabilities: ANVIL_CAPABILITIES,
          failure: "cancelled",
          error: "Simulation cancelled",
          logs: [],
          stateDiffs: [],
        };
      const error = validateLiveContext(tx);
      if (error)
        return {
          ok: false,
          backend: "anvil",
          capabilities: ANVIL_CAPABILITIES,
          failure: "invalid-transaction",
          error,
          logs: [],
          stateDiffs: [],
        };
      if (inFlight >= limit)
        return {
          ok: false,
          backend: "anvil",
          capabilities: ANVIL_CAPABILITIES,
          failure: "rpc",
          error: "Anvil fork concurrency limit reached",
          logs: [],
          stateDiffs: [],
        };
      inFlight++;
      let child: ChildProcess | undefined;
      let workdir: string | undefined;
      const cancel = () => child?.kill("SIGKILL");
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const startedAt = Date.now();
        workdir = await mkdtemp(join(tmpdir(), "txveto-anvil-"));
        // Stop Foundry config discovery here, even when tmpdir is inside another project.
        await writeFile(join(workdir, "foundry.toml"), "[profile.default]\n");
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !/^(FOUNDRY|DAPP)_/i.test(key)),
        );
        signal?.throwIfAborted();
        const spawnError = await new Promise<Error | undefined>((resolve) => {
          const proc = spawn(
            anvilBinary,
            ["--fork-url", "txveto", "--host", "127.0.0.1", "--port", "0", "--color", "never"],
            {
              // Resolve the URL in Foundry without exposing credentials in argv.
              cwd: workdir,
              env: {
                ...env,
                // biome-ignore lint/suspicious/noTemplateCurlyInString: Foundry expands the placeholder in the child process.
                FOUNDRY_RPC_ENDPOINTS: '{txveto="${TXVETO_FORK_RPC}"}',
                TXVETO_FORK_RPC: rpcUrl,
              },
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          child = proc;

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

        signal?.throwIfAborted();
        if (spawnError || !child) {
          const code = (spawnError as NodeJS.ErrnoException | undefined)?.code;
          const message =
            code === "ENOENT"
              ? "anvil not found on PATH; install Foundry (https://getfoundry.sh) or use --backend debug_traceCall"
              : "Failed to spawn anvil";
          return {
            ok: false,
            backend: "anvil",
            capabilities: ANVIL_CAPABILITIES,
            failure: "rpc",
            error: message,
            logs: [],
            stateDiffs: [],
          };
        }

        const anvilUrl = await waitForListeningUrl(child, startupTimeoutMs);
        const remainingMs = Math.max(1, startupTimeoutMs - (Date.now() - startedAt));
        await waitForAnvil(anvilUrl, remainingMs, child, signal);
        signal?.throwIfAborted();

        const sim = createDebugTraceSimulator(anvilUrl, "anvil");
        return await sim.simulate(tx, signal);
      } catch (err) {
        return {
          ok: false,
          backend: "anvil",
          capabilities: ANVIL_CAPABILITIES,
          failure: signal?.aborted ? "cancelled" : "rpc",
          error: signal?.aborted
            ? "Simulation cancelled"
            : err instanceof AnvilError
              ? err.message
              : "Anvil fork unavailable",
          logs: [],
          stateDiffs: [],
        };
      } finally {
        signal?.removeEventListener("abort", cancel);
        try {
          if (child?.pid) await stopAnvil(child);
        } finally {
          inFlight--;
          if (workdir) await rm(workdir, { recursive: true, force: true, maxRetries: 2 });
        }
      }
    },
  });
}
