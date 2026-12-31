import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { isAddress } from "viem";

import { extractEffects } from "../extractor/index.js";
import { formatReport, serializeReportJson, toJsonSafe } from "../formatter/index.js";
import { vetoTransaction } from "../index.js";
import { evaluatePolicy } from "../policy/evaluator.js";
import { renderPresetYaml, resolvePolicy } from "../policy/loader.js";
import { getPreset, isPresetName, PRESET_NAMES, type PresetName } from "../policy/presets.js";
import { startProxyServer } from "../proxy/index.js";
import { createSimulator, type SimulatorBackendOption } from "../simulator/index.js";
import { parseTransactionObject } from "../transaction.js";
import { DEMO_SCENARIOS } from "./demo-scenarios.js";

declare const __TXVETO_VERSION__: string;
const DECIMAL_UINT_RE = /^\d+$/;
function validateBackend(value: string): SimulatorBackendOption {
  if (
    value === "auto" ||
    value === "eth_simulateV1" ||
    value === "debug_traceCall" ||
    value === "anvil"
  ) {
    return value;
  }
  throw new Error(
    `Invalid backend "${value}". Expected one of: auto, eth_simulateV1, debug_traceCall, anvil`,
  );
}

async function resolvePolicyFlag(opts: { policy?: string; preset?: string }) {
  if (opts.policy && opts.preset) {
    throw new Error("Provide either --policy <file> or --preset <name>, not both");
  }
  if (opts.policy) {
    return await resolvePolicy(opts.policy);
  }
  const presetName = opts.preset ?? "strict-agent";
  if (!isPresetName(presetName)) {
    throw new Error(`Invalid preset "${presetName}". Expected one of: ${PRESET_NAMES.join(", ")}`);
  }
  return getPreset(presetName);
}

type TxFlags = {
  txFile?: string;
  from?: string;
  to?: string;
  data?: string;
  value?: string;
  gas?: string;
  gasPrice?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  chainId?: string;
  nonce?: string;
};
async function buildTxFromFlags(opts: TxFlags) {
  const {
    from,
    to,
    data,
    value,
    gas,
    gasPrice,
    maxFeePerGas,
    maxPriorityFeePerGas,
    chainId,
    nonce,
  } = opts;
  const fields = {
    from,
    to,
    data,
    value,
    gas,
    gasPrice,
    maxFeePerGas,
    maxPriorityFeePerGas,
    chainId,
    nonce,
  };
  if (opts.txFile && Object.values(fields).some((v) => v !== undefined))
    throw new Error("Cannot combine --tx-file with transaction flags");
  if (!opts.txFile && (!from || !isAddress(from)))
    throw new Error("Provide --tx-file <json> or a valid --from <address>");
  const raw = opts.txFile ? JSON.parse(await readFile(opts.txFile, "utf8")) : fields;
  return parseTransactionObject(raw, "file");
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("txveto")
    .description("Local EVM transaction simulation and declarative policy firewall")
    .version(typeof __TXVETO_VERSION__ === "undefined" ? "development" : __TXVETO_VERSION__)
    .hook("preAction", (_, command) => {
      for (const [key, value] of Object.entries(command.opts())) {
        if (typeof value === "string" && !value.trim())
          throw new Error(
            `Empty value for --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
          );
      }
    });

  program
    .command("demo")
    .description("Run built-in offline attack and safe transaction scenarios (no RPC required)")
    .option("--json", "Output JSON instead of formatted terminal report")
    .action((opts: { json?: boolean }) => {
      const policy = getPreset("strict-agent");
      const reports = DEMO_SCENARIOS.map((scenario) => {
        const effects = extractEffects(scenario.tx, scenario.simulation);
        const report = evaluatePolicy(scenario.tx, scenario.simulation, effects, policy);
        return { scenario, report };
      });

      if (opts.json) {
        const output = reports.map(({ scenario, report }) => ({
          id: scenario.id,
          title: scenario.title,
          expectedDecision: scenario.expectedDecision,
          report: toJsonSafe(report),
        }));
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
        return;
      }

      process.stdout.write("txveto offline demo (preset: strict-agent)\n\n");
      for (const { scenario, report } of reports) {
        process.stdout.write(`${formatReport(report, { title: scenario.title })}\n\n`);
      }
    });

  program
    .command("init")
    .description("Write a starter declarative policy YAML file")
    .option("--preset <name>", `Preset (${PRESET_NAMES.join(" | ")})`, "strict-agent")
    .option("--out <file>", "Output file path", "txveto.policy.yaml")
    .option("--force", "Overwrite output file if it already exists")
    .action(async (opts: { preset: string; out: string; force?: boolean }) => {
      if (!isPresetName(opts.preset)) {
        throw new Error(
          `Invalid preset "${opts.preset}". Expected one of: ${PRESET_NAMES.join(", ")}`,
        );
      }
      const yaml = renderPresetYaml(opts.preset as PresetName);
      await writeFile(opts.out, yaml, {
        encoding: "utf8",
        flag: opts.force ? "w" : "wx",
      });
      process.stdout.write(`Wrote ${opts.preset} policy to ${opts.out}\n`);
    });

  program
    .command("check")
    .description("Simulate a transaction and evaluate it against a policy")
    .requiredOption("--rpc <url>", "Upstream EVM JSON-RPC URL")
    .option("--policy <file>", "Path to YAML policy file")
    .option("--preset <name>", `Built-in preset (${PRESET_NAMES.join(" | ")})`)
    .option("--tx-file <file>", "JSON file describing the transaction")
    .option("--from <address>", "Sender address")
    .option("--to <address>", "Recipient contract/EOA address")
    .option("--data <hex>", "Calldata hex string")
    .option("--value <wei>", "ETH value in wei")
    .option("--chain-id <id>", "Required chain ID")
    .option("--nonce <number>", "Transaction nonce")
    .option("--gas <units>", "Transaction gas limit")
    .option("--gas-price <wei>", "Legacy fee per gas")
    .option("--max-fee-per-gas <wei>", "EIP-1559 maximum fee per gas")
    .option("--max-priority-fee-per-gas <wei>", "EIP-1559 priority fee per gas")
    .option("--full-addresses", "Display unabridged addresses")
    .option(
      "--backend <backend>",
      "Simulation backend (auto | debug_traceCall | eth_simulateV1 | anvil)",
      "auto",
    )
    .option("--json", "Output JSON report")
    .option("--strict", "Exit with code 3 on WARN verdict as well")
    .action(
      async (
        opts: TxFlags & {
          rpc: string;
          policy?: string;
          preset?: string;
          fullAddresses?: boolean;
          backend: string;
          json?: boolean;
          strict?: boolean;
        },
      ) => {
        const policy = await resolvePolicyFlag(opts);
        const tx = await buildTxFromFlags(opts);
        const backend = validateBackend(opts.backend);
        const simulator = createSimulator({ rpcUrl: opts.rpc, backend });
        const report = await vetoTransaction({ tx, policy, simulator });

        if (opts.json) {
          process.stdout.write(`${serializeReportJson(report)}\n`);
        } else {
          process.stdout.write(`${formatReport(report, { fullAddresses: opts.fullAddresses })}\n`);
        }

        if (report.decision === "BLOCK") {
          process.exitCode = 2;
        } else if (report.decision === "WARN" && opts.strict) {
          process.exitCode = 3;
        }
      },
    );

  program
    .command("proxy")
    .description("Start a local JSON-RPC firewall proxy in front of an upstream RPC")
    .requiredOption("--rpc <url>", "Upstream EVM JSON-RPC URL")
    .option(
      "--host <host>",
      "Bind address (wildcards expose the proxy on all interfaces)",
      "127.0.0.1",
    )
    .option("--port <port>", "Port to listen on", "8546")
    .option("--policy <file>", "Path to YAML policy file")
    .option("--preset <name>", `Built-in preset (${PRESET_NAMES.join(" | ")})`)
    .option(
      "--backend <backend>",
      "Simulation backend (auto | debug_traceCall | eth_simulateV1 | anvil)",
      "auto",
    )
    .option("--block-on-warn", "Block transactions that trigger WARN findings")
    .action(
      async (opts: {
        rpc: string;
        host: string;
        port: string;
        policy?: string;
        preset?: string;
        backend: string;
        blockOnWarn?: boolean;
      }) => {
        const policy = await resolvePolicyFlag(opts);
        const backend = validateBackend(opts.backend);
        if (!DECIMAL_UINT_RE.test(opts.port)) {
          throw new Error(`Invalid port: ${opts.port}`);
        }
        const port = Number(opts.port);
        if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
          throw new Error(`Invalid port: ${opts.port}`);
        }

        const running = await startProxyServer({
          upstreamRpcUrl: opts.rpc,
          host: opts.host,
          port,
          policy,
          backend,
          blockOnWarn: opts.blockOnWarn,
          onReport(report) {
            process.stdout.write(`${formatReport(report)}\n\n`);
          },
        });

        process.stdout.write(
          `txveto proxy listening on ${running.url} (policy: ${policy.name ?? "custom"})\n`,
        );

        let closing = false;
        const shutdown = () => {
          if (closing) return;
          closing = true;
          running
            .close()
            .then(() => {
              process.exit(0);
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              process.stderr.write(`Error closing proxy: ${msg}\n`);
              process.exit(1);
            });
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      },
    );

  return program;
}

function isMainModule(): boolean {
  if (typeof process === "undefined" || process.argv[1] === undefined) {
    return false;
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  createProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    });
}
