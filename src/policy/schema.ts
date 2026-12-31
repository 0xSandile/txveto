import { isAddress } from "viem";
import { z } from "zod";
import type { Address } from "../types.js";

const rawAddressSchema = z
  .string()
  .refine((value) => isAddress(value), { message: "Invalid Ethereum address" });

const addressSchema = rawAddressSchema.transform((value) => value.toLowerCase() as Address);

const nonNegativeDecimalSchema = z
  .string()
  .regex(
    /^\d+(\.\d{1,18})?$/,
    "Expected non-negative decimal ETH amount with up to 18 decimals (e.g. '0.5')",
  );

const nonNegativeIntStringSchema = z
  .string()
  .regex(/^\d+$/, "Expected non-negative integer amount string");

const maxTokenOutSchema = z
  .record(rawAddressSchema, nonNegativeIntStringSchema)
  .superRefine((record, ctx) => {
    const seen = new Map<string, string>();
    for (const key of Object.keys(record)) {
      const lower = key.toLowerCase();
      const prev = seen.get(lower);
      if (prev !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Duplicate token address "${key}" conflicts with "${prev}" (case-insensitive)`,
        });
      } else {
        seen.set(lower, key);
      }
    }
  })
  .transform((record) => {
    const normalized: Record<Address, string> = {};
    for (const [key, value] of Object.entries(record)) {
      normalized[key.toLowerCase() as Address] = value;
    }
    return normalized;
  });

export const POLICY_RULE_IDS = [
  "simulation-failed",
  "insufficient-simulation-coverage",
  "tx-reverted",
  "allowed-targets",
  "denied-target",
  "max-eth-out",
  "max-gas-fee-eth",
  "max-token-out",
  "deny-unlimited-approval",
  "deny-approval-for-all",
  "allowed-spenders",
  "proxy-upgrade",
  "deny-eip7702-delegation",
  "delegate-call",
  "deny-self-destruct",
] as const;

export type PolicyRuleId = (typeof POLICY_RULE_IDS)[number];

export const policyRuleIdSchema = z.enum(POLICY_RULE_IDS);

export const ruleSeveritySchema = z.enum(["WARN", "BLOCK"]);

export const policyRulesSchema = z
  .strictObject({
    allowRevert: z.boolean().default(false),
    allowPartialSimulation: z.boolean().default(false),
    watchedAccounts: z.array(addressSchema).min(1).optional(),
    maxEthOut: nonNegativeDecimalSchema.optional(),
    maxGasFeeEth: nonNegativeDecimalSchema.optional(),
    maxTokenOut: maxTokenOutSchema.optional(),
    denyUnlimitedApproval: z.boolean().default(true),
    denyApprovalForAll: z.boolean().default(true),
    allowedTargets: z.array(addressSchema).optional(),
    deniedTargets: z.array(addressSchema).optional(),
    allowedSpenders: z.array(addressSchema).optional(),
    denyProxyUpgrade: z.boolean().default(true),
    denyEip7702Delegation: z.boolean().default(true),
    allowedDelegates: z.array(addressSchema).optional(),
    denyDelegateCall: z.boolean().default(false),
    warnOnDelegateCall: z.boolean().default(true),
    denySelfDestruct: z.boolean().default(true),
    severityOverrides: z.partialRecord(policyRuleIdSchema, ruleSeveritySchema).optional(),
  })
  .default({
    allowRevert: false,
    allowPartialSimulation: false,
    denyUnlimitedApproval: true,
    denyApprovalForAll: true,
    denyProxyUpgrade: true,
    denyEip7702Delegation: true,
    denyDelegateCall: false,
    warnOnDelegateCall: true,
    denySelfDestruct: true,
  });

export const policySchema = z.strictObject({
  version: z.literal(1).default(1),
  name: z.string().min(1).optional(),
  failOpen: z.boolean().default(false),
  rules: policyRulesSchema,
});

export type PolicyConfig = z.output<typeof policySchema>;
export type PolicyInput = z.input<typeof policySchema>;
export type PolicyRules = z.output<typeof policyRulesSchema>;
