import { type Hex, isAddress, isHex, padHex } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import type { AuthorizationItem, TxInput } from "./types.js";

export const transactionTypes = {
  legacy: "0x0",
  eip2930: "0x1",
  eip1559: "0x2",
  eip7702: "0x4",
} as const;

export function validateContext(tx: TxInput): string | undefined {
  if (!isAddress(tx.from) || (tx.to != null && !isAddress(tx.to)))
    return "Invalid transaction address";
  if (tx.data !== undefined && !isEvenHex(tx.data)) return "Invalid transaction data";
  if (tx.authorizationList?.length && !tx.to) return "EIP-7702 requires a recipient";
  if (
    "blobs" in tx ||
    "blobVersionedHashes" in tx ||
    "maxFeePerBlobGas" in tx ||
    (tx.type && !Object.hasOwn(transactionTypes, tx.type))
  )
    return "Unsupported transaction type or blob context";
  if (tx.chainId !== undefined && (!Number.isSafeInteger(tx.chainId) || tx.chainId < 0))
    return "Invalid chain ID";
  for (const key of [
    "gas",
    "value",
    "gasPrice",
    "maxFeePerGas",
    "maxPriorityFeePerGas",
    "nonce",
  ] as const) {
    const value = tx[key];
    if (value !== undefined && (typeof value !== "bigint" || value < 0n))
      return "Invalid transaction quantity";
  }
  const dynamic = tx.maxFeePerGas !== undefined || tx.maxPriorityFeePerGas !== undefined;
  if (tx.gasPrice !== undefined && dynamic) return "Cannot mix legacy and dynamic fees";
  if (
    tx.maxPriorityFeePerGas !== undefined &&
    (tx.maxFeePerGas === undefined || tx.maxPriorityFeePerGas > tx.maxFeePerGas)
  )
    return "Priority fee requires a sufficient maxFeePerGas";
  if (tx.type === "legacy" && tx.accessList !== undefined)
    return "Legacy transactions cannot include access lists";
  if ((tx.type === "legacy" || tx.type === "eip2930") && dynamic)
    return "Dynamic fees require a compatible transaction type";
  if (
    (tx.type === "eip1559" || tx.type === "eip7702" || tx.authorizationList?.length) &&
    tx.gasPrice !== undefined
  )
    return "Legacy gasPrice is incompatible with this transaction";
  if (tx.authorizationList?.length && tx.type && tx.type !== "eip7702")
    return "Authorization list requires EIP-7702";
  if (tx.type === "eip7702" && !tx.authorizationList?.length)
    return "Missing EIP-7702 authorization list";
  if (
    tx.accessList !== undefined &&
    (!Array.isArray(tx.accessList) ||
      !tx.accessList.every(
        (entry) =>
          entry &&
          typeof entry.address === "string" &&
          isAddress(entry.address) &&
          Array.isArray(entry.storageKeys) &&
          entry.storageKeys.every(
            (key: unknown) => typeof key === "string" && /^0x[0-9a-f]{64}$/i.test(key),
          ),
      ))
  )
    return "Invalid access list";
}

export function isEvenHex(value: unknown): value is Hex {
  return typeof value === "string" && isHex(value, { strict: true }) && value.length % 2 === 0;
}

function quantity(
  value: unknown,
  field: string,
  mode: "rpc" | "file" = "file",
): bigint | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value === "string" &&
    (/^0x[0-9a-fA-F]+$/.test(value) || (mode === "file" && /^\d+$/.test(value)))
  )
    return BigInt(value);
  if (
    mode === "file" &&
    ((typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
      (typeof value === "bigint" && value >= 0n))
  )
    return BigInt(value);
  throw new Error(`Invalid non-negative integer for ${field}`);
}

function signatureWord(value: unknown): Hex | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value))
    throw new Error("Invalid authorization signature");
  return padHex(value as Hex, { size: 32 });
}

function authorization(item: Record<string, unknown>, mode: "rpc" | "file"): AuthorizationItem {
  if (!item || typeof item.address !== "string" || !isAddress(item.address))
    throw new Error("Invalid authorization address");
  const amount = (value: unknown) =>
    quantity(value, "authorization", typeof value === "string" ? mode : "file");
  let parity = amount(item.yParity ?? item.v);
  if (item.yParity === undefined && (parity === 27n || parity === 28n)) parity -= 27n;
  if (parity !== undefined && parity > 1n) throw new Error("Invalid authorization parity");
  const authority = mode === "file" ? item.authority : undefined;
  if (authority !== undefined && (typeof authority !== "string" || !isAddress(authority)))
    throw new Error("Invalid supplied authority");
  return {
    address: item.address,
    nonce: amount(item.nonce) ?? 0n,
    chainId: amount(item.chainId) ?? 0n,
    r: signatureWord(item.r),
    s: signatureWord(item.s),
    yParity: parity === undefined ? undefined : Number(parity),
    ...(authority ? { authority, authoritySource: "supplied" } : {}),
  };
}

export async function enrichAuthorizationAuthorities(tx: TxInput): Promise<TxInput> {
  if (!tx.authorizationList?.length) return tx;
  const authorizationList = await Promise.all(
    tx.authorizationList.map(async (auth): Promise<AuthorizationItem> => {
      if (
        !auth.r ||
        !auth.s ||
        auth.yParity === undefined ||
        !Number.isSafeInteger(Number(auth.chainId)) ||
        !Number.isSafeInteger(Number(auth.nonce))
      )
        return auth;
      try {
        const authority = await recoverAuthorizationAddress({
          authorization: {
            address: auth.address,
            chainId: Number(auth.chainId),
            nonce: Number(auth.nonce),
            r: padHex(auth.r, { size: 32 }),
            s: padHex(auth.s, { size: 32 }),
            yParity: auth.yParity,
          },
        });
        return { ...auth, authority, authoritySource: "recovered" };
      } catch {
        return auth;
      }
    }),
  );
  return { ...tx, authorizationList };
}

export function parseTransactionObject(
  raw: Record<string, unknown>,
  mode: "rpc" | "file",
): TxInput {
  if (!raw || Array.isArray(raw) || typeof raw.from !== "string" || !isAddress(raw.from))
    throw new Error("Invalid transaction sender");
  if (raw.to != null && (typeof raw.to !== "string" || !isAddress(raw.to)))
    throw new Error("Invalid transaction recipient");
  if (raw.data !== undefined && !isEvenHex(raw.data)) throw new Error("Invalid transaction data");
  if (raw.input !== undefined && !isEvenHex(raw.input))
    throw new Error("Invalid transaction input");
  if (
    raw.data !== undefined &&
    raw.input !== undefined &&
    raw.data.toLowerCase() !== raw.input.toLowerCase()
  )
    throw new Error("Conflicting data and input");
  if ("blobs" in raw || "blobVersionedHashes" in raw || "maxFeePerBlobGas" in raw)
    throw new Error("Blob transactions are unsupported");
  const readQuantity = (key: string) => quantity(raw[key], key, mode);
  const chainId = readQuantity("chainId");
  const type = Object.entries(transactionTypes).find(
    ([key, hex]) =>
      raw.type === hex || (mode === "file" && (raw.type === key || raw.type === Number(hex))),
  )?.[0] as TxInput["type"];
  if (raw.type !== undefined && !type) throw new Error("Unsupported transaction type");
  if (raw.authorizationList !== undefined && !Array.isArray(raw.authorizationList))
    throw new Error("Invalid authorization list");
  const tx: TxInput = {
    from: raw.from,
    to: raw.to ?? null,
    data: raw.input ?? raw.data,
    value: readQuantity("value"),
    nonce: readQuantity("nonce"),
    gas: readQuantity("gas"),
    gasPrice: readQuantity("gasPrice"),
    maxFeePerGas: readQuantity("maxFeePerGas"),
    maxPriorityFeePerGas: readQuantity("maxPriorityFeePerGas"),
    chainId: chainId === undefined ? undefined : Number(chainId),
    type,
    accessList: raw.accessList as TxInput["accessList"],
    authorizationList: raw.authorizationList?.map((item) => authorization(item, mode)),
  };
  const error = validateContext(tx);
  if (error) throw new Error(error);
  return tx;
}
