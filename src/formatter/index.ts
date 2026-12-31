import pc from "picocolors";
import { formatEther } from "viem";
import type { VetoReport } from "../types.js";

function shortAddr(addr: string): string {
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function bigIntReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function toJsonSafe<T>(value: T): unknown {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value, bigIntReplacer);
  if (serialized === undefined) return undefined;
  return JSON.parse(serialized);
}

export function serializeReportJson(report: VetoReport): string {
  return JSON.stringify(report, bigIntReplacer, 2);
}

export function formatReport(
  report: VetoReport,
  options: { color?: boolean; title?: string } = {},
): string {
  const useColor = options.color ?? process.stdout.isTTY ?? false;
  const paint = useColor ? pc.createColors(true) : null;

  const badge = (() => {
    if (report.decision === "ALLOW") {
      return paint ? paint.bold(paint.green(" ALLOW ")) : "[ALLOW]";
    }
    if (report.decision === "WARN") {
      return paint ? paint.bold(paint.yellow(" WARN  ")) : "[WARN]";
    }
    return paint ? paint.bold(paint.red(" BLOCK ")) : "[BLOCK]";
  })();

  const dim = (s: string) => (paint ? paint.dim(s) : s);
  const bold = (s: string) => (paint ? paint.bold(s) : s);
  const red = (s: string) => (paint ? paint.red(s) : s);
  const yellow = (s: string) => (paint ? paint.yellow(s) : s);

  const lines: string[] = [];
  const header = options.title ? `${badge} ${bold(options.title)}` : `${badge} txveto verdict`;
  lines.push(header);
  lines.push(
    `  ${dim("from:")} ${shortAddr(report.tx.from)}  ${dim("to:")} ${report.tx.to ? shortAddr(report.tx.to) : "<create>"}  ${dim("backend:")} ${report.simulation.backend}`,
  );

  const { effects } = report;
  const effectLines: string[] = [];

  if (effects.reverted) {
    effectLines.push(`REVERTED: ${effects.revertReason ?? "execution reverted"}`);
  }

  for (const t of effects.nativeTransfers) {
    const recipient = t.to ? shortAddr(t.to) : "<create>";
    effectLines.push(
      `ETH transfer: ${formatEther(t.value)} ETH (${shortAddr(t.from)} -> ${recipient})`,
    );
  }
  for (const t of effects.erc20Transfers) {
    effectLines.push(
      `ERC-20 transfer: ${t.amount.toString()} raw of ${shortAddr(t.token)} (${shortAddr(t.from)} -> ${shortAddr(t.to)})`,
    );
  }
  for (const t of effects.erc721Transfers) {
    effectLines.push(
      `ERC-721 transfer: #${t.tokenId.toString()} of ${shortAddr(t.token)} (${shortAddr(t.from)} -> ${shortAddr(t.to)})`,
    );
  }
  for (const t of effects.erc1155Transfers) {
    effectLines.push(
      `ERC-1155 transfer: id ${t.id.toString()} x${t.amount.toString()} of ${shortAddr(t.token)} (${shortAddr(t.from)} -> ${shortAddr(t.to)})`,
    );
  }
  for (const a of effects.approvals) {
    if (a.standard === "ERC20") {
      const label = a.isUnlimited ? "UNLIMITED" : (a.amount?.toString() ?? "0");
      effectLines.push(
        `ERC-20 approval: ${label} on ${shortAddr(a.token)} -> spender ${shortAddr(a.spender)}`,
      );
    } else if (a.standard === "PERMIT2") {
      const label = a.isUnlimited ? "UNLIMITED" : (a.amount?.toString() ?? "0");
      effectLines.push(
        `Permit2 approval: ${label} on ${shortAddr(a.token)} -> spender ${shortAddr(a.spender)}`,
      );
    } else if (a.standard === "ERC721") {
      effectLines.push(
        `ERC-721 approval: #${a.tokenId?.toString() ?? "?"} on ${shortAddr(a.token)} -> ${shortAddr(a.spender)}`,
      );
    } else {
      effectLines.push(
        `ApprovalForAll(${String(a.approved)}) on ${shortAddr(a.token)} -> operator ${shortAddr(a.spender)}`,
      );
    }
  }
  for (const p of effects.proxySlotChanges) {
    effectLines.push(`EIP-1967 ${p.slotName} slot changed on ${shortAddr(p.contract)}`);
  }
  for (const d of effects.eip7702Delegations) {
    effectLines.push(
      `EIP-7702 delegation: ${shortAddr(d.account)} -> ${shortAddr(d.delegate)} (${d.source})`,
    );
  }
  for (const dc of effects.delegateCalls) {
    effectLines.push(`DELEGATECALL: ${shortAddr(dc.caller)} -> ${shortAddr(dc.target)}`);
  }
  for (const sd of effects.selfDestructs) {
    effectLines.push(
      `SELFDESTRUCT: ${shortAddr(sd.contract)}${sd.beneficiary ? ` -> ${shortAddr(sd.beneficiary)}` : ""}`,
    );
  }

  if (effectLines.length > 0) {
    lines.push(`  ${dim("effects:")}`);
    for (const item of effectLines) {
      lines.push(`    - ${item}`);
    }
  }

  if (report.findings.length > 0) {
    lines.push(`  ${dim("findings:")}`);
    for (const f of report.findings) {
      const tag = f.severity === "BLOCK" ? red("BLOCK") : yellow("WARN");
      lines.push(`    [${tag}] ${bold(f.rule)}: ${f.message}`);
    }
  } else {
    lines.push(`  ${dim("findings:")} none (all policy rules passed)`);
  }

  return lines.join("\n");
}
