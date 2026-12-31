import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { encodeAbiParameters, maxUint256, padHex } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "../src/cli/index.js";
import {
  APPROVAL_TOPIC,
  formatReport,
  getPreset,
  loadPolicyFromFile,
  serializeReportJson,
} from "../src/index.js";
import type { Address, VetoReport } from "../src/types.js";

const execFileAsync = promisify(execFile);
const DIST_DIR = path.resolve(import.meta.dirname, "../dist");
const CLI_ENTRY = path.resolve(DIST_DIR, "cli/index.js");

const ALICE: Address = "0x1111111111111111111111111111111111111111";
const BOB: Address = "0x2222222222222222222222222222222222222222";
const USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ATTACKER: Address = "0xdead00000000000000000000000000000000beef";

type InProcessResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: unknown;
};

async function runCliInProcess(args: readonly string[]): Promise<InProcessResult> {
  const prevExitCode = process.exitCode;
  let stdout = "";
  let stderr = "";

  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });

  process.exitCode = 0;
  try {
    const program = createProgram();
    program.exitOverride();
    program.configureOutput({
      writeOut: (str) => {
        stdout += str;
      },
      writeErr: (str) => {
        stderr += str;
      },
    });
    await program.parseAsync(["node", "txveto", ...args]);
    const code = typeof process.exitCode === "number" ? process.exitCode : 0;
    return { stdout, stderr, exitCode: code };
  } catch (error) {
    return { stdout, stderr, exitCode: 1, error };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = prevExitCode;
  }
}

async function startMockCheckRpc(mode: "allow" | "warn" | "block") {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: unknown;
        method?: string;
        params?: unknown[];
      };

      const send = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));
      };

      if (body.method === "eth_chainId") {
        send("0x1");
        return;
      }
      if (body.method === "eth_blockNumber") {
        send("0x10");
        return;
      }

      if (body.method === "debug_traceCall") {
        const config = (body.params?.[2] as { tracer?: string } | undefined) ?? {};
        if (config.tracer === "prestateTracer") {
          send({ pre: {}, post: {} });
          return;
        }
        if (mode === "allow") {
          send({
            type: "CALL",
            from: ALICE,
            to: BOB,
            value: (body.params?.[0] as { value?: string } | undefined)?.value ?? "0x0",
            gasUsed: "0x5208",
          });
          return;
        }
        if (mode === "warn") {
          send({
            type: "CALL",
            from: ALICE,
            to: BOB,
            value: "0x0",
            gasUsed: "0x6000",
            calls: [{ type: "DELEGATECALL", from: BOB, to: ATTACKER }],
          });
          return;
        }
        send({
          type: "CALL",
          from: ALICE,
          to: USDC,
          value: "0x0",
          gasUsed: "0x7000",
          logs: [
            {
              address: USDC,
              topics: [APPROVAL_TOPIC, padHex(ALICE, { size: 32 }), padHex(ATTACKER, { size: 32 })],
              data: encodeAbiParameters([{ type: "uint256" }], [maxUint256]),
            },
          ],
        });
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          error: { code: -32601, message: `Method not found: ${String(body.method)}` },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock check RPC server");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("formatter & serialization", () => {
  it("serializes BigInt values safely and formats reports", () => {
    const report: VetoReport = {
      schemaVersion: 2,
      policyName: "test",
      coverage: "complete",
      checks: [],
      decision: "ALLOW",
      tx: {
        from: ALICE,
        to: BOB,
        value: 123456789012345678901234n,
      },
      simulation: {
        ok: true,
        backend: "custom",
        gasUsed: 21000n,
        logs: [],
        stateDiffs: [],
      },
      effects: {
        reverted: false,
        nativeTransfers: [],
        erc20Transfers: [],
        erc721Transfers: [],
        erc1155Transfers: [],
        approvals: [],
        proxySlotChanges: [],
        eip7702Delegations: [],
        delegateCalls: [],
        selfDestructs: [],
        touchedContracts: [],
      },
      findings: [],
      evaluatedAt: "2026-12-31T00:00:00.000Z",
    };

    const json = serializeReportJson(report);
    const parsed = JSON.parse(json) as { tx: { value: string }; simulation: { gasUsed: string } };
    expect(parsed.tx.value).toBe("123456789012345678901234");
    expect(parsed.simulation.gasUsed).toBe("21000");

    const formatted = formatReport(report, { color: false });
    expect(formatted).toContain("[ALLOW]");
    expect(getPreset("strict-agent").failOpen).toBe(false);
  });
});

describe("cli commands (in-process via createProgram)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("runs `demo --json` and returns 3 BLOCK and 1 ALLOW verdicts", async () => {
    const res = await runCliInProcess(["demo", "--json"]);
    expect(res.exitCode).toBe(0);
    const results = JSON.parse(res.stdout) as {
      id: string;
      expectedDecision: string;
      report: { decision: string };
    }[];
    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r.report.decision).toBe(r.expectedDecision);
    }
  });

  it("writes valid starter YAML with `init`, refuses overwrite without --force, and allows --force", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "txveto-cli-init-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const outPath = path.join(tmpDir, "policy.yaml");
    const first = await runCliInProcess(["init", "--preset", "multisig", "--out", outPath]);
    expect(first.exitCode).toBe(0);

    const content = await readFile(outPath, "utf8");
    expect(content).toContain("name: multisig");
    const parsed = await loadPolicyFromFile(outPath);
    expect(parsed.name).toBe("multisig");
    expect(parsed.failOpen).toBe(false);

    const overwriteBlocked = await runCliInProcess(["init", "--out", outPath]);
    expect(overwriteBlocked.exitCode).toBe(1);

    const overwriteForced = await runCliInProcess([
      "init",
      "--preset",
      "strict-agent",
      "--out",
      outPath,
      "--force",
    ]);
    expect(overwriteForced.exitCode).toBe(0);
    const overwritten = await loadPolicyFromFile(outPath);
    expect(overwritten.name).toBe("strict-agent");
  });

  it("runs `check` with exit codes 0 (ALLOW/WARN), 3 (WARN + --strict), 2 (BLOCK), and 1 (invalid input)", async () => {
    const allowRpc = await startMockCheckRpc("allow");
    cleanups.push(allowRpc.close);

    const allowRes = await runCliInProcess([
      "check",
      "--rpc",
      allowRpc.url,
      "--preset",
      "strict-agent",
      "--from",
      ALICE,
      "--to",
      BOB,
      "--value",
      "0",
      "--json",
    ]);
    expect(allowRes.exitCode).toBe(0);
    const allowReport = JSON.parse(allowRes.stdout) as { decision: string };
    expect(allowReport.decision).toBe("ALLOW");

    const warnRpc = await startMockCheckRpc("warn");
    cleanups.push(warnRpc.close);

    const warnRes = await runCliInProcess([
      "check",
      "--rpc",
      warnRpc.url,
      "--preset",
      "strict-agent",
      "--from",
      ALICE,
      "--to",
      BOB,
      "--json",
    ]);
    expect(warnRes.exitCode).toBe(0);
    expect((JSON.parse(warnRes.stdout) as { decision: string }).decision).toBe("WARN");

    const strictWarnRes = await runCliInProcess([
      "check",
      "--rpc",
      warnRpc.url,
      "--preset",
      "strict-agent",
      "--from",
      ALICE,
      "--to",
      BOB,
      "--strict",
      "--json",
    ]);
    expect(strictWarnRes.exitCode).toBe(3);
    expect((JSON.parse(strictWarnRes.stdout) as { decision: string }).decision).toBe("WARN");

    const blockRpc = await startMockCheckRpc("block");
    cleanups.push(blockRpc.close);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "txveto-cli-check-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const txFile = path.join(tmpDir, "tx.json");
    await writeFile(
      txFile,
      JSON.stringify({ from: ALICE, to: USDC, data: "0x095ea7b3", value: "0" }),
      "utf8",
    );

    const blockRes = await runCliInProcess([
      "check",
      "--rpc",
      blockRpc.url,
      "--preset",
      "strict-agent",
      "--tx-file",
      txFile,
      "--json",
    ]);
    expect(blockRes.exitCode).toBe(2);
    const blockReport = JSON.parse(blockRes.stdout) as {
      decision: string;
      findings: { rule: string }[];
    };
    expect(blockReport.decision).toBe("BLOCK");
    expect(blockReport.findings.map((f) => f.rule)).toContain("deny-unlimited-approval");

    const invalidRes = await runCliInProcess([
      "check",
      "--rpc",
      allowRpc.url,
      "--from",
      "not-an-address",
    ]);
    expect(invalidRes.exitCode).toBe(1);
    expect(invalidRes.error).toBeDefined();
  });
});

describe.runIf(existsSync(DIST_DIR) || Boolean(process.env.CI))(
  "compiled CLI binary smoke tests",
  { timeout: 15000 },
  () => {
    it("executes `demo --json` cleanly via symlinked bin path (npx / node_modules/.bin)", async () => {
      expect(existsSync(CLI_ENTRY), "Expected built dist/cli/index.js").toBe(true);
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "txveto-bin-symlink-"));
      try {
        const binLink = path.join(tmpDir, "txveto");
        await symlink(CLI_ENTRY, binLink);
        const { stdout } = await execFileAsync(binLink, ["demo", "--json"]);
        expect(stdout.trim().length).toBeGreaterThan(0);
        const results = JSON.parse(stdout) as {
          expectedDecision: string;
          report: { decision: string };
        }[];
        expect(results).toHaveLength(4);
        for (const r of results) {
          expect(r.report.decision).toBe(r.expectedDecision);
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("exits with code 1 on invalid `check` input via compiled bin", async () => {
      let exitCode: number | undefined;
      try {
        await execFileAsync(process.execPath, [
          CLI_ENTRY,
          "check",
          "--rpc",
          "http://127.0.0.1:1",
          "--from",
          "invalid-address",
        ]);
      } catch (err) {
        exitCode = (err as { code?: number }).code;
      }
      expect(exitCode).toBe(1);
    });
  },
);

it("reports missing fee evidence in JSON, then checks an explicit fee bound", async () => {
  const rpc = await startMockCheckRpc("allow");
  const dir = await mkdtemp(path.join(os.tmpdir(), "txveto-fees-"));
  try {
    const file = path.join(dir, "fee.yaml");
    await writeFile(file, 'rules:\n  maxGasFeeEth: "0.02"\n');
    const args = [
      "check",
      "--rpc",
      rpc.url,
      "--from",
      ALICE,
      "--to",
      BOB,
      "--policy",
      file,
      "--json",
      "--chain-id",
      "1",
    ];
    const missing = await runCliInProcess(args);
    expect(missing.exitCode).toBe(2);
    expect(JSON.parse(missing.stdout)).toMatchObject({ coverage: "partial", decision: "BLOCK" });
    const bounded = await runCliInProcess([
      ...args,
      "--gas",
      "21000",
      "--max-fee-per-gas",
      "10",
      "--max-priority-fee-per-gas",
      "1",
    ]);
    expect(bounded.exitCode).toBe(0);
    expect(JSON.parse(bounded.stdout)).toMatchObject({
      schemaVersion: 2,
      coverage: "complete",
      maxExecutionFeeWei: "210000",
    });
  } finally {
    await rpc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("checks the example transfer and rejects empty CLI arguments", async () => {
  const rpc = await startMockCheckRpc("allow");
  try {
    const args = ["check", "--rpc", rpc.url, "--json"];
    for (const option of ["--tx-file", "--policy", "--preset"]) {
      const result = await runCliInProcess([...args, option, "", "--from", ALICE]);
      expect(result.error).toBeInstanceOf(Error);
      expect(String(result.error)).toContain("Empty value");
    }
    for (const name of ["safe", "agent-strict", "multisig"]) {
      const r = await runCliInProcess([
        ...args,
        "--tx-file",
        "examples/transfer.json",
        "--policy",
        `examples/${name}.policy.yaml`,
      ]);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({
        decision: "ALLOW",
        tx: { gas: "21000", value: "10000000000000000" },
      });
    }
  } finally {
    await rpc.close();
  }
});
