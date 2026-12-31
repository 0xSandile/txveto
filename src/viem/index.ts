import {
  type Hex,
  isAddress,
  isHex,
  padHex,
  parseTransaction,
  recoverTransactionAddress,
  type TransactionSerialized,
  type Transport,
} from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import { TxVetoBlockedError, vetoTransaction } from "../index.js";
import { resolvePolicy } from "../policy/loader.js";
import type { PresetName } from "../policy/presets.js";
import type { PolicyConfig } from "../policy/schema.js";
import type { Address, AuthorizationItem, Simulator, TxInput, VetoReport } from "../types.js";

export { TxVetoBlockedError };

export type TxVetoGuardOptions = {
  simulator: Simulator;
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
  gasPrice?: string | undefined;
  maxFeePerGas?: string | undefined;
  maxPriorityFeePerGas?: string | undefined;
  chainId?: string | undefined;
  authorizationList?: readonly RawRpcAuthorization[] | undefined;
};

export const INSPECTED_WRITE_METHODS: ReadonlySet<string> = new Set([
  "eth_sendTransaction",
  "eth_sendRawTransaction",
  "eth_sendRawTransactionSync",
  "wallet_sendTransaction",
  "wallet_sendCalls",
]);

export function isInspectedWriteMethod(method: string): boolean {
  return INSPECTED_WRITE_METHODS.has(method);
}

const STRICT_HEX_QUANTITY_RE = /^0x[0-9a-fA-F]+$/;
const SIGNATURE_HEX_RE = /^0x[0-9a-fA-F]{1,64}$/;
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

function isEvenHex(value: unknown): value is Hex {
  return typeof value === "string" && isHex(value, { strict: true }) && value.length % 2 === 0;
}

function parseStrictHexQuantity(
  value: unknown,
): { ok: true; value: bigint | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || !STRICT_HEX_QUANTITY_RE.test(value)) {
    return { ok: false };
  }
  try {
    return { ok: true, value: BigInt(value) };
  } catch {
    return { ok: false };
  }
}

function parseAuthQuantity(value: unknown): { ok: true; value: bigint } | { ok: false } {
  if (value === undefined) return { ok: true, value: 0n };
  if (typeof value === "bigint") {
    return value >= 0n ? { ok: true, value } : { ok: false };
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0
      ? { ok: true, value: BigInt(value) }
      : { ok: false };
  }
  if (typeof value === "string" && STRICT_HEX_QUANTITY_RE.test(value)) {
    try {
      return { ok: true, value: BigInt(value) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

function parseAuthYParity(
  yParity: unknown,
  v: unknown,
): { ok: true; value: number | undefined } | { ok: false } {
  if (yParity !== undefined) {
    const parsed = parseAuthQuantity(yParity);
    if (!parsed.ok || parsed.value > 255n) return { ok: false };
    return { ok: true, value: Number(parsed.value) };
  }
  if (v !== undefined) {
    const parsed = parseAuthQuantity(v);
    if (!parsed.ok) return { ok: false };
    if (parsed.value === 0n || parsed.value === 1n) {
      return { ok: true, value: Number(parsed.value) };
    }
    if (parsed.value === 27n || parsed.value === 28n) {
      return { ok: true, value: Number(parsed.value - 27n) };
    }
    return { ok: false };
  }
  return { ok: true, value: undefined };
}

function parseSignatureWord(value: unknown): { ok: true; value: Hex | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || !SIGNATURE_HEX_RE.test(value)) {
    return { ok: false };
  }
  try {
    return { ok: true, value: padHex(value as Hex, { size: 32 }) };
  } catch {
    return { ok: false };
  }
}

async function recoverAuthAuthority(auth: AuthorizationItem): Promise<Address | undefined> {
  if (auth.authority !== undefined) return auth.authority;
  if (auth.r === undefined || auth.s === undefined || auth.yParity === undefined) {
    return undefined;
  }
  const chainIdBig = BigInt(auth.chainId);
  const nonceBig = BigInt(auth.nonce);
  if (
    chainIdBig < 0n ||
    chainIdBig > BigInt(Number.MAX_SAFE_INTEGER) ||
    nonceBig < 0n ||
    nonceBig > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return undefined;
  }
  try {
    return await recoverAuthorizationAddress({
      authorization: {
        address: auth.address,
        chainId: Number(chainIdBig),
        nonce: Number(nonceBig),
        r: padHex(auth.r, { size: 32 }),
        s: padHex(auth.s, { size: 32 }),
        yParity: auth.yParity,
      },
    });
  } catch {
    return undefined;
  }
}

async function enrichAuthorizationAuthorities(tx: TxInput): Promise<TxInput> {
  if (!tx.authorizationList || tx.authorizationList.length === 0) {
    return tx;
  }
  const enriched = await Promise.all(
    tx.authorizationList.map(async (auth) => {
      const authority = await recoverAuthAuthority(auth);
      return authority !== undefined ? { ...auth, authority } : auth;
    }),
  );
  return { ...tx, authorizationList: enriched };
}

export function txInputFromRpcObject(raw: RawRpcTxObject): TxInput | undefined {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    if (typeof raw.from !== "string" || !isAddress(raw.from)) return undefined;

    const to =
      raw.to === null || raw.to === undefined
        ? null
        : typeof raw.to === "string" && isAddress(raw.to)
          ? raw.to
          : undefined;
    if (raw.to !== undefined && raw.to !== null && to === undefined) return undefined;

    if (raw.data !== undefined && !isEvenHex(raw.data)) return undefined;
    if (raw.input !== undefined && !isEvenHex(raw.input)) return undefined;
    if (
      raw.data !== undefined &&
      raw.input !== undefined &&
      raw.data.toLowerCase() !== raw.input.toLowerCase()
    ) {
      return undefined;
    }
    const data = (raw.input ?? raw.data) as Hex | undefined;

    const valueRes = parseStrictHexQuantity(raw.value);
    const gasRes = parseStrictHexQuantity(raw.gas);
    const gasPriceRes = parseStrictHexQuantity(raw.gasPrice);
    const maxFeeRes = parseStrictHexQuantity(raw.maxFeePerGas);
    const maxPriorityFeeRes = parseStrictHexQuantity(raw.maxPriorityFeePerGas);
    const chainIdRes = parseStrictHexQuantity(raw.chainId);

    if (
      !valueRes.ok ||
      !gasRes.ok ||
      !gasPriceRes.ok ||
      !maxFeeRes.ok ||
      !maxPriorityFeeRes.ok ||
      !chainIdRes.ok
    ) {
      return undefined;
    }

    if (chainIdRes.value !== undefined && chainIdRes.value > BigInt(Number.MAX_SAFE_INTEGER)) {
      return undefined;
    }

    const authList: AuthorizationItem[] = [];
    if (raw.authorizationList !== undefined) {
      if (!Array.isArray(raw.authorizationList)) return undefined;
      for (const item of raw.authorizationList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
        if (typeof item.address !== "string" || !isAddress(item.address)) return undefined;

        const authChainId = parseAuthQuantity(item.chainId);
        const authNonce = parseAuthQuantity(item.nonce);
        const authYParity = parseAuthYParity(item.yParity, item.v);
        const authR = parseSignatureWord(item.r);
        const authS = parseSignatureWord(item.s);
        if (!authChainId.ok || !authNonce.ok || !authYParity.ok || !authR.ok || !authS.ok) {
          return undefined;
        }

        authList.push({
          chainId: authChainId.value,
          address: item.address,
          nonce: authNonce.value,
          ...(authR.value !== undefined ? { r: authR.value } : {}),
          ...(authS.value !== undefined ? { s: authS.value } : {}),
          ...(authYParity.value !== undefined ? { yParity: authYParity.value } : {}),
        });
      }
    }

    return {
      from: raw.from,
      ...(to !== undefined ? { to } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(valueRes.value !== undefined ? { value: valueRes.value } : {}),
      ...(gasRes.value !== undefined ? { gas: gasRes.value } : {}),
      ...(gasPriceRes.value !== undefined ? { gasPrice: gasPriceRes.value } : {}),
      ...(maxFeeRes.value !== undefined ? { maxFeePerGas: maxFeeRes.value } : {}),
      ...(maxPriorityFeeRes.value !== undefined
        ? { maxPriorityFeePerGas: maxPriorityFeeRes.value }
        : {}),
      ...(chainIdRes.value !== undefined ? { chainId: Number(chainIdRes.value) } : {}),
      ...(authList.length > 0 ? { authorizationList: authList } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function txInputFromRawSignedTx(rawHex: Hex): Promise<TxInput> {
  if (!isEvenHex(rawHex)) {
    throw new Error("Signed transaction must be an even-length 0x-prefixed hex string");
  }
  const serialized = rawHex as TransactionSerialized;
  const parsed = parseTransaction(serialized);
  const from = await recoverTransactionAddress({ serializedTransaction: serialized });

  const authorizationList: AuthorizationItem[] = [];
  if ("authorizationList" in parsed && Array.isArray(parsed.authorizationList)) {
    for (const auth of parsed.authorizationList) {
      if (!auth || typeof auth.address !== "string" || !isAddress(auth.address)) {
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
        address: auth.address,
        nonce: BigInt(auth.nonce ?? 0),
        ...(r !== undefined ? { r } : {}),
        ...(s !== undefined ? { s } : {}),
        ...(yParity !== undefined ? { yParity } : {}),
      };
      const authority = await recoverAuthAuthority(item);
      authorizationList.push(authority !== undefined ? { ...item, authority } : item);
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

  return {
    from,
    ...(parsed.to !== undefined ? { to: parsed.to } : {}),
    ...(parsed.data !== undefined ? { data: parsed.data } : {}),
    ...(parsed.value !== undefined ? { value: parsed.value } : {}),
    ...(parsed.gas !== undefined ? { gas: parsed.gas } : {}),
    ...(gasPrice !== undefined ? { gasPrice } : {}),
    ...(maxFeePerGas !== undefined ? { maxFeePerGas } : {}),
    ...(maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas } : {}),
    ...(parsed.chainId !== undefined ? { chainId: parsed.chainId } : {}),
    ...(authorizationList.length > 0 ? { authorizationList } : {}),
  };
}

function buildInvalidTxReport(
  options: TxVetoGuardOptions,
  resolvedPolicy: PolicyConfig,
  errorMessage: string,
  findingMessage: string,
): VetoReport {
  const severity = resolvedPolicy.failOpen ? "WARN" : "BLOCK";
  return {
    decision: severity,
    tx: { from: ZERO_ADDRESS },
    simulation: {
      ok: false,
      backend: options.simulator.name,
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
        rule: "invalid-transaction",
        severity,
        message: findingMessage,
      },
    ],
    evaluatedAt: new Date().toISOString(),
  };
}

async function inspectWalletSendCalls(
  firstParam: unknown,
  options: TxVetoGuardOptions,
  resolvedPolicy: PolicyConfig,
): Promise<VetoReport> {
  if (!firstParam || typeof firstParam !== "object" || Array.isArray(firstParam)) {
    const report = buildInvalidTxReport(
      options,
      resolvedPolicy,
      "Invalid wallet_sendCalls payload",
      "wallet_sendCalls requires a request object with 'from' and 'calls'",
    );
    await options.onReport?.(report);
    return report;
  }

  const req = firstParam as {
    from?: unknown;
    chainId?: unknown;
    calls?: unknown;
  };
  if (typeof req.from !== "string" || !isAddress(req.from)) {
    const report = buildInvalidTxReport(
      options,
      resolvedPolicy,
      "Invalid wallet_sendCalls 'from' address",
      "wallet_sendCalls requires a valid 'from' address",
    );
    await options.onReport?.(report);
    return report;
  }
  if (!Array.isArray(req.calls) || req.calls.length === 0) {
    const report = buildInvalidTxReport(
      options,
      resolvedPolicy,
      "Invalid wallet_sendCalls 'calls' array",
      "wallet_sendCalls requires a non-empty 'calls' array",
    );
    await options.onReport?.(report);
    return report;
  }

  const txs: TxInput[] = [];
  for (const callItem of req.calls) {
    if (!callItem || typeof callItem !== "object" || Array.isArray(callItem)) {
      const report = buildInvalidTxReport(
        options,
        resolvedPolicy,
        "Invalid call entry in wallet_sendCalls",
        "Each entry in wallet_sendCalls 'calls' must be a valid call object",
      );
      await options.onReport?.(report);
      return report;
    }
    const callRec = callItem as RawRpcTxObject;
    const tx = txInputFromRpcObject({
      ...callRec,
      from: req.from,
      ...(req.chainId !== undefined ? { chainId: req.chainId as string } : {}),
    });
    if (!tx) {
      const report = buildInvalidTxReport(
        options,
        resolvedPolicy,
        "Could not parse call in wallet_sendCalls",
        "wallet_sendCalls contains an invalid call payload",
      );
      await options.onReport?.(report);
      return report;
    }
    txs.push(await enrichAuthorizationAuthorities(tx));
  }

  let decisiveReport: VetoReport | undefined;
  for (const tx of txs) {
    const report = await vetoTransaction({
      tx,
      policy: resolvedPolicy,
      simulator: options.simulator,
    });
    await options.onReport?.(report);

    if (report.decision === "BLOCK") {
      return report;
    }
    if (report.decision === "WARN") {
      if (options.blockOnWarn === true) {
        return report;
      }
      decisiveReport = report;
    } else if (!decisiveReport) {
      decisiveReport = report;
    }
  }

  // txs is guaranteed non-empty above
  return decisiveReport as VetoReport;
}

export async function inspectRpcWriteMethod(
  method: string,
  params: unknown,
  options: TxVetoGuardOptions,
): Promise<VetoReport | undefined> {
  if (!isInspectedWriteMethod(method)) {
    return undefined;
  }

  const resolvedPolicy = await resolvePolicy(options.policy);
  const firstParam = Array.isArray(params) ? params[0] : undefined;

  if (method === "wallet_sendCalls") {
    return await inspectWalletSendCalls(firstParam, options, resolvedPolicy);
  }

  let tx: TxInput | undefined;
  if (method === "eth_sendTransaction" || method === "wallet_sendTransaction") {
    if (firstParam && typeof firstParam === "object") {
      const parsedTx = txInputFromRpcObject(firstParam as RawRpcTxObject);
      if (parsedTx) {
        tx = await enrichAuthorizationAuthorities(parsedTx);
      }
    }
    if (!tx) {
      const report = buildInvalidTxReport(
        options,
        resolvedPolicy,
        `Invalid ${method} payload`,
        `Could not parse ${method} payload`,
      );
      await options.onReport?.(report);
      return report;
    }
  } else {
    // eth_sendRawTransaction / eth_sendRawTransactionSync
    if (!isEvenHex(firstParam)) {
      const report = buildInvalidTxReport(
        options,
        resolvedPolicy,
        `Invalid ${method} hex payload`,
        `${method} requires a valid hex-encoded signed transaction`,
      );
      await options.onReport?.(report);
      return report;
    }

    try {
      tx = await txInputFromRawSignedTx(firstParam);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const report = buildInvalidTxReport(
        options,
        resolvedPolicy,
        `Failed to decode signed transaction: ${msg}`,
        `Failed to decode signed transaction: ${msg}`,
      );
      await options.onReport?.(report);
      return report;
    }
  }

  const report = await vetoTransaction({
    tx,
    policy: resolvedPolicy,
    simulator: options.simulator,
  });
  await options.onReport?.(report);
  return report;
}

export function createTxVetoTransport(upstream: Transport, options: TxVetoGuardOptions): Transport {
  return (config) => {
    const inner = upstream(config);
    return {
      config: inner.config,
      value: inner.value,
      async request(args, opts) {
        const req = args as { method: string; params?: unknown };
        const report = await inspectRpcWriteMethod(req.method, req.params, options);
        if (report) {
          const shouldBlock =
            report.decision === "BLOCK" ||
            (options.blockOnWarn === true && report.decision === "WARN");
          if (shouldBlock) {
            throw new TxVetoBlockedError(report);
          }
        }
        return inner.request(args, opts);
      },
    };
  };
}
