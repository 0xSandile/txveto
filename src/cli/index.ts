import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { isAddress, isHex, padHex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import pkg from "../../package.json" with { type: "json" };
import { extractEffects } from "../extractor/index.js";
import { formatReport, serializeReportJson, toJsonSafe } from "../formatter/index.js";
import { vetoTransaction } from "../index.js";
import { evaluatePolicy } from "../policy/evaluator.js";
import { renderPresetYaml, resolvePolicy } from "../policy/loader.js";
import { getPreset, isPresetName, PRESET_NAMES, type PresetName } from "../policy/presets.js";
import { startProxyServer } from "../proxy/index.js";
import { createSimulator, type SimulatorBackendOption } from "../simulator/index.js";
import type { Address, AuthorizationItem, Hex, TxInput } from "../types.js";
import { DEMO_SCENARIOS } from "./demo-scenarios.js";

const DECIMAL_UINT_RE = /^\d+$/;
const HEX_UINT_RE = /^0x[0-9a-fA-F]+$/;
const SIGNATURE_HEX_RE = /^0x[0-9a-fA-F]{1,64}$/;

function isEvenHex(value: unknown): value is Hex {
  return typeof value === "string" && isHex(value, { strict: true }) && value.length % 2 === 0;
}

function parseNonNegativeBigInt(value: unknown, fieldName: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error(`${fieldName} must be non-negative`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${fieldName} must be a non-negative integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    if (DECIMAL_UINT_RE.test(value) || HEX_UINT_RE.test(value)) {
      return BigInt(value);
    }
  }
  throw new Error(`${fieldName} must be a non-negative integer or 0x-prefixed hex quantity`);
}

async function parseTxFileAuthorizationList(rawList: unknown): Promise<AuthorizationItem[]> {
  if (!Array.isArray(rawList)) {
    throw new Error("tx-file 'authorizationList' must be an array");
  }
  const result: AuthorizationItem[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`tx-file 'authorizationList[${i}]' must be an object`);
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.address !== "string" || !isAddress(item.address)) {
      throw new Error(`tx-file 'authorizationList[${i}].address' must be a valid address`);
    }
    const chainId = parseNonNegativeBigInt(item.chainId, `authorizationList[${i}].chainId`) ?? 0n;
    const nonce = parseNonNegativeBigInt(item.nonce, `authorizationList[${i}].nonce`) ?? 0n;

    let r: Hex | undefined;
    if (item.r !== undefined) {
      if (typeof item.r !== "string" || !SIGNATURE_HEX_RE.test(item.r)) {
        throw new Error(`tx-file 'authorizationList[${i}].r' must be a valid hex quantity`);
      }
      r = padHex(item.r as Hex, { size: 32 });
    }

    let s: Hex | undefined;
    if (item.s !== undefined) {
      if (typeof item.s !== "string" || !SIGNATURE_HEX_RE.test(item.s)) {
        throw new Error(`tx-file 'authorizationList[${i}].s' must be a valid hex quantity`);
      }
      s = padHex(item.s as Hex, { size: 32 });
    }

    let yParity: number | undefined;
    if (item.yParity !== undefined) {
      const parsed = parseNonNegativeBigInt(item.yParity, `authorizationList[${i}].yParity`);
      if (parsed === undefined || parsed > 255n) {
        throw new Error(`tx-file 'authorizationList[${i}].yParity' must be between 0 and 255`);
      }
      yParity = Number(parsed);
    } else if (item.v !== undefined) {
      const parsedV = parseNonNegativeBigInt(item.v, `authorizationList[${i}].v`);
      if (parsedV === 0n || parsedV === 1n) {
        yParity = Number(parsedV);
      } else if (parsedV === 27n || parsedV === 28n) {
        yParity = Number(parsedV - 27n);
      } else {
        throw new Error(`tx-file 'authorizationList[${i}].v' must be 0, 1, 27, or 28`);
      }
    }

    let authority: Address | undefined;
    if (item.authority !== undefined) {
      if (typeof item.authority !== "string" || !isAddress(item.authority)) {
        throw new Error(`tx-file 'authorizationList[${i}].authority' must be a valid address`);
      }
      authority = item.authority;
    } else if (
      r !== undefined &&
      s !== undefined &&
      yParity !== undefined &&
      chainId <= BigInt(Number.MAX_SAFE_INTEGER) &&
      nonce <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      try {
        authority = await recoverAuthorizationAddress({
          authorization: {
            address: item.address,
            chainId: Number(chainId),
            nonce: Number(nonce),
            r,
            s,
            yParity,
          },
        });
      } catch {
        // Ignore unrecoverable EIP-7702 authorization tuples
      }
    }

    result.push({
      chainId,
      address: item.address,
      nonce,
      ...(r !== undefined ? { r } : {}),
      ...(s !== undefined ? { s } : {}),
      ...(yParity !== undefined ? { yParity } : {}),
      ...(authority !== undefined ? { authority } : {}),
    });
  }
  return result;
}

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

async function buildTxFromFlags(opts: {
  txFile?: string;
  from?: string;
  to?: string;
  data?: string;
  value?: string;
}): Promise<TxInput> {
  if (opts.txFile) {
    if (
      opts.from !== undefined ||
      opts.to !== undefined ||
      opts.data !== undefined ||
      opts.value !== undefined
    ) {
      throw new Error("Cannot combine --tx-file with --from, --to, --data, or --value");
    }

    const parsedJson: unknown = JSON.parse(await readFile(opts.txFile, "utf8"));
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new Error("tx-file must contain a JSON object");
    }
    const raw = parsedJson as Record<string, unknown>;

    if (typeof raw.from !== "string" || !isAddress(raw.from)) {
      throw new Error("tx-file must include a valid 'from' address");
    }

    const to =
      raw.to === undefined || raw.to === null
        ? raw.to
        : typeof raw.to === "string" && isAddress(raw.to)
          ? raw.to
          : (() => {
              throw new Error("tx-file 'to' must be a valid address or null");
            })();

    if (raw.data !== undefined && !isEvenHex(raw.data)) {
      throw new Error("tx-file 'data' must be a valid even-length 0x-prefixed hex string");
    }
    if (raw.input !== undefined && !isEvenHex(raw.input)) {
      throw new Error("tx-file 'input' must be a valid even-length 0x-prefixed hex string");
    }
    if (
      raw.data !== undefined &&
      raw.input !== undefined &&
      raw.data.toLowerCase() !== raw.input.toLowerCase()
    ) {
      throw new Error("tx-file cannot specify conflicting 'data' and 'input' fields");
    }
    const data = (raw.input ?? raw.data) as Hex | undefined;

    const value = parseNonNegativeBigInt(raw.value, "tx-file 'value'");
    const gas = parseNonNegativeBigInt(raw.gas, "tx-file 'gas'");
    const gasPrice = parseNonNegativeBigInt(raw.gasPrice, "tx-file 'gasPrice'");
    const maxFeePerGas = parseNonNegativeBigInt(raw.maxFeePerGas, "tx-file 'maxFeePerGas'");
    const maxPriorityFeePerGas = parseNonNegativeBigInt(
      raw.maxPriorityFeePerGas,
      "tx-file 'maxPriorityFeePerGas'",
    );

    const chainIdBig = parseNonNegativeBigInt(raw.chainId, "tx-file 'chainId'");
    if (chainIdBig !== undefined && chainIdBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("tx-file 'chainId' exceeds safe integer range");
    }

    const authorizationList =
      raw.authorizationList !== undefined
        ? await parseTxFileAuthorizationList(raw.authorizationList)
        : undefined;

    return {
      from: raw.from,
      ...(to !== undefined ? { to } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(gas !== undefined ? { gas } : {}),
      ...(gasPrice !== undefined ? { gasPrice } : {}),
      ...(maxFeePerGas !== undefined ? { maxFeePerGas } : {}),
      ...(maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas } : {}),
      ...(chainIdBig !== undefined ? { chainId: Number(chainIdBig) } : {}),
      ...(authorizationList && authorizationList.length > 0 ? { authorizationList } : {}),
    };
  }

  if (!opts.from || !isAddress(opts.from)) {
    throw new Error("Provide --tx-file <json> or a valid --from <address>");
  }
  if (opts.to !== undefined && !isAddress(opts.to)) {
    throw new Error(`Invalid --to address: ${opts.to}`);
  }
  if (opts.data !== undefined && !isEvenHex(opts.data)) {
    throw new Error("Invalid --data hex string (must be an even-length 0x-prefixed hex string)");
  }
  const value = parseNonNegativeBigInt(opts.value, "--value");

  return {
    from: opts.from,
    ...(opts.to !== undefined ? { to: opts.to as Address } : {}),
    ...(opts.data !== undefined ? { data: opts.data as Hex } : {}),
    ...(value !== undefined ? { value } : {}),
  };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("txveto")
    .description("Local EVM transaction simulation and declarative policy firewall")
    .version(pkg.version);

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
    .option(
      "--backend <backend>",
      "Simulation backend (auto | debug_traceCall | eth_simulateV1 | anvil)",
      "auto",
    )
    .option("--json", "Output JSON report")
    .option("--strict", "Exit with code 3 on WARN verdict as well")
    .action(
      async (opts: {
        rpc: string;
        policy?: string;
        preset?: string;
        txFile?: string;
        from?: string;
        to?: string;
        data?: string;
        value?: string;
        backend: string;
        json?: boolean;
        strict?: boolean;
      }) => {
        const policy = await resolvePolicyFlag(opts);
        const tx = await buildTxFromFlags(opts);
        const backend = validateBackend(opts.backend);
        const simulator = createSimulator({ rpcUrl: opts.rpc, backend });
        const report = await vetoTransaction({ tx, policy, simulator });

        if (opts.json) {
          process.stdout.write(`${serializeReportJson(report)}\n`);
        } else {
          process.stdout.write(`${formatReport(report)}\n`);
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
    .option("--host <host>", "Host interface to bind", "127.0.0.1")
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
          `txveto proxy listening on ${running.url} -> ${opts.rpc} (policy: ${policy.name ?? "custom"})\n`,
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
