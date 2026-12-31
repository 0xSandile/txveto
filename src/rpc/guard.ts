import {
  type Hex,
  isAddress,
  parseTransaction,
  recoverTransactionAddress,
  type TransactionSerialized,
} from "viem";
import { ZERO_ADDRESS } from "../constants.js";
import { inspectTransaction } from "../inspection.js";
import { inspectGroup } from "../policy/group.js";
import { resolvePolicy } from "../policy/loader.js";
import type { PresetName } from "../policy/presets.js";
import type { PolicyConfig } from "../policy/schema.js";
import { backendName } from "../simulator/evidence.js";
import {
  enrichAuthorizationAuthorities,
  isEvenHex,
  MAX_AUTHORIZATIONS,
  parseTransactionObject,
  validateContext,
} from "../transaction.js";
import type { AuthorizationItem, Simulator, TxInput, VetoReport } from "../types.js";

export type TxVetoGuardOptions = {
  simulator: Simulator;
  signal?: AbortSignal | undefined;
  policy: PolicyConfig | PresetName | string;
  blockOnWarn?: boolean | undefined;
  onReport?: ((report: VetoReport) => void | Promise<void>) | undefined;
};

export type RawRpcAuthorization = {
  chainId?: string | number | bigint | undefined;
  address?: string | undefined;
  nonce?: string | number | bigint | undefined;
  r?: string | undefined;
  s?: string | undefined;
  yParity?: string | number | bigint | undefined;
  v?: string | number | bigint | undefined;
};

export type RawRpcTxObject = {
  from?: string | undefined;
  to?: string | null | undefined;
  data?: string | undefined;
  input?: string | undefined;
  value?: string | undefined;
  gas?: string | undefined;
  nonce?: string | undefined;
  type?: string | undefined;
  accessList?: TxInput["accessList"];
  gasPrice?: string | undefined;
  maxFeePerGas?: string | undefined;
  maxPriorityFeePerGas?: string | undefined;
  chainId?: string | undefined;
  authorizationList?: readonly RawRpcAuthorization[] | undefined;
};

const supportedWrites = new Set([
  "eth_sendTransaction",
  "eth_sendRawTransaction",
  "eth_sendRawTransactionSync",
  "wallet_sendTransaction",
  "wallet_sendCalls",
]);

export const INSPECTED_WRITE_METHODS: ReadonlySet<string> = new Set(supportedWrites);

export function isWriteMethod(method: string) {
  return /^[a-z0-9_.-]+_send/i.test(method);
}

export function isInspectedWriteMethod(method: string): boolean {
  return supportedWrites.has(method);
}

export function txInputFromRpcObject(raw: RawRpcTxObject): TxInput | undefined {
  try {
    return parseTransactionObject(raw, "rpc");
  } catch {
    return undefined;
  }
}

export async function txInputFromRawSignedTx(rawHex: Hex, signal?: AbortSignal): Promise<TxInput> {
  if (rawHex.length > 2 * 1024 * 1024 + 2 || !isEvenHex(rawHex)) {
    throw new Error("Signed transaction must be an even-length 0x-prefixed hex string");
  }
  const serialized = rawHex as TransactionSerialized;
  const parsed = parseTransaction(serialized);
  if (parsed.type === "eip4844") throw new Error("Blob transactions are unsupported");
  if ("authorizationList" in parsed && (parsed.authorizationList?.length ?? 0) > MAX_AUTHORIZATIONS)
    throw new Error("Oversized authorization list");
  signal?.throwIfAborted();
  const from = await recoverTransactionAddress({ serializedTransaction: serialized });

  const authorizationList: AuthorizationItem[] = [];
  if ("authorizationList" in parsed && Array.isArray(parsed.authorizationList)) {
    for (const auth of parsed.authorizationList) {
      const address = auth?.address;
      if (!auth || typeof address !== "string" || !isAddress(address)) {
        throw new Error("Invalid authorizationList entry in signed EIP-7702 transaction");
      }
      const r = typeof auth.r === "string" ? (auth.r as Hex) : undefined;
      const s = typeof auth.s === "string" ? (auth.s as Hex) : undefined;
      const yParity =
        typeof auth.yParity === "number"
          ? auth.yParity
          : typeof auth.v === "bigint" && (auth.v === 27n || auth.v === 28n)
            ? Number(auth.v - 27n)
            : undefined;
      const item: AuthorizationItem = {
        chainId: BigInt(auth.chainId ?? 0),
        address,
        nonce: BigInt(auth.nonce ?? 0),
        ...(r !== undefined ? { r } : {}),
        ...(s !== undefined ? { s } : {}),
        ...(yParity !== undefined ? { yParity } : {}),
      };
      authorizationList.push(item);
    }
  }

  const gasPrice =
    "gasPrice" in parsed && typeof parsed.gasPrice === "bigint" ? parsed.gasPrice : undefined;
  const maxFeePerGas =
    "maxFeePerGas" in parsed && typeof parsed.maxFeePerGas === "bigint"
      ? parsed.maxFeePerGas
      : undefined;
  const maxPriorityFeePerGas =
    "maxPriorityFeePerGas" in parsed && typeof parsed.maxPriorityFeePerGas === "bigint"
      ? parsed.maxPriorityFeePerGas
      : undefined;

  const tx: TxInput = {
    from,
    type: parsed.type,
    nonce: parsed.nonce === undefined ? undefined : BigInt(parsed.nonce),
    accessList: "accessList" in parsed ? parsed.accessList : undefined,
    ...(parsed.to !== undefined ? { to: parsed.to } : {}),
    ...(parsed.data !== undefined ? { data: parsed.data } : {}),
    ...(parsed.value !== undefined ? { value: parsed.value } : {}),
    gas: parsed.gas ?? 0n,
    // In a recovered signed envelope the RLP fee slots are mandatory. Empty means zero.
    ...(parsed.type === "legacy" || parsed.type === "eip2930"
      ? { gasPrice: gasPrice ?? 0n }
      : { maxFeePerGas: maxFeePerGas ?? 0n, maxPriorityFeePerGas: maxPriorityFeePerGas ?? 0n }),
    ...(parsed.chainId !== undefined ? { chainId: parsed.chainId } : {}),
    ...(authorizationList.length > 0 ? { authorizationList } : {}),
  };
  const error = validateContext(tx);
  if (error) throw new Error(error);
  return enrichAuthorizationAuthorities(tx, signal);
}

function buildInvalidTxReport(
  options: TxVetoGuardOptions,
  resolvedPolicy: PolicyConfig,
  errorMessage: string,
  findingMessage: string,
  rule: "invalid-transaction" | "insufficient-simulation-coverage" = "invalid-transaction",
): VetoReport {
  const severity = "BLOCK";
  return {
    schemaVersion: 2,
    policyName: resolvedPolicy.name ?? "custom",
    coverage: "failed",
    checks: [{ rule, status: severity }],
    decision: severity,
    tx: { from: ZERO_ADDRESS },
    simulation: {
      ok: false,
      backend: backendName(options.simulator),
      failure: rule === "invalid-transaction" ? "invalid-transaction" : "invalid-response",
      error: errorMessage,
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
    findings: [
      {
        rule,
        severity,
        message: findingMessage,
      },
    ],
    evaluatedAt: new Date().toISOString(),
  };
}

function unsupportedCapabilities(value: object) {
  const caps = Reflect.get(value, "capabilities");
  return (
    Reflect.get(value, "dataSuffix") !== undefined ||
    (caps !== undefined &&
      (!caps || typeof caps !== "object" || Array.isArray(caps) || Object.keys(caps).length > 0))
  );
}

async function inspectWalletSendCalls(
  param: unknown,
  options: TxVetoGuardOptions,
  policy: PolicyConfig,
): Promise<VetoReport> {
  const invalid = () =>
    buildInvalidTxReport(
      options,
      policy,
      "Invalid wallet_sendCalls payload",
      "Wallet calls require a consistent sender and chain, valid transactions and no unsupported capabilities",
    );
  if (!param || typeof param !== "object" || Array.isArray(param)) return invalid();
  const { from, chainId, calls } = param as { from?: unknown; chainId?: unknown; calls?: unknown };
  if (typeof from !== "string" || !isAddress(from) || !Array.isArray(calls) || !calls.length)
    return invalid();
  if (chainId === null || unsupportedCapabilities(param)) return invalid();
  const unsupportedGroup = () =>
    buildInvalidTxReport(
      options,
      policy,
      "Unsupported wallet group",
      "Wallet group needs a successful shared-state simulateCalls adapter on one chain and block",
      "insufficient-simulation-coverage",
    );
  if (calls.length > 1 && !options.simulator.simulateCalls)
    return { ...unsupportedGroup(), tx: { from } };
  let authorizations = 0;
  const txs: TxInput[] = [];
  for (const call of calls) {
    if (!call || typeof call !== "object" || Array.isArray(call)) return invalid();
    if (
      unsupportedCapabilities(call) ||
      call.chainId === null ||
      (call.from !== undefined &&
        (typeof call.from !== "string" || call.from.toLowerCase() !== from.toLowerCase())) ||
      (call.chainId !== undefined && call.chainId !== chainId)
    )
      return invalid();
    const tx = txInputFromRpcObject({ ...call, from, chainId });
    if (!tx) return invalid();
    authorizations += tx.authorizationList?.length ?? 0;
    if (authorizations > MAX_AUTHORIZATIONS) return invalid();
    if (tx.authorizationList && authorizations > tx.authorizationList.length)
      await new Promise<void>((resolve) => setImmediate(resolve));
    options.signal?.throwIfAborted();
    txs.push(await enrichAuthorizationAuthorities(tx, options.signal));
  }
  const first = txs[0];
  if (!first) return invalid();
  if (txs.length === 1) return inspectTransaction(first, policy, options.simulator, options.signal);
  try {
    const report = await inspectGroup(txs, options.simulator, policy, options.signal);
    if (report) return report;
  } catch {
    // A group without complete sequential evidence is never safe to forward.
  }
  return {
    ...unsupportedGroup(),
    tx: { from, chainId: first.chainId },
    calls: txs,
  };
}

export async function inspectRpcWriteMethod(
  method: string,
  params: unknown,
  options: TxVetoGuardOptions,
): Promise<VetoReport | undefined> {
  if (!isWriteMethod(method)) return;
  return inspectResolvedWrite(method, params, options, await resolvePolicy(options.policy));
}

export async function inspectResolvedWrite(
  method: string,
  params: unknown,
  options: TxVetoGuardOptions,
  policy: PolicyConfig,
): Promise<VetoReport | undefined> {
  if (!isWriteMethod(method)) return;
  options.signal?.throwIfAborted();
  const first = Array.isArray(params) ? params[0] : undefined;
  let report: VetoReport;
  if (!isInspectedWriteMethod(method)) {
    report = buildInvalidTxReport(
      options,
      policy,
      "Unsupported write method",
      "Unsupported write method blocked",
    );
  } else if (method === "wallet_sendCalls") {
    report = await inspectWalletSendCalls(first, options, policy);
  } else {
    let tx: TxInput | undefined;
    if (method === "eth_sendTransaction" || method === "wallet_sendTransaction") {
      const parsed = txInputFromRpcObject(first);
      if (parsed) tx = await enrichAuthorizationAuthorities(parsed, options.signal);
    } else if (isEvenHex(first)) {
      try {
        tx = await txInputFromRawSignedTx(first, options.signal);
      } catch {
        // Decoder messages may contain the entire signed transaction.
      }
    }
    report = tx
      ? await inspectTransaction(tx, policy, options.simulator, options.signal)
      : buildInvalidTxReport(
          options,
          policy,
          `Invalid ${method} payload`,
          `Could not parse ${method} transaction or unsupported transaction type`,
        );
  }
  options.signal?.throwIfAborted();
  if (options.onReport) await options.onReport(structuredClone(report));
  options.signal?.throwIfAborted();
  return report;
}
