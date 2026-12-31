import type { Address, Hex } from "viem";

export type { Address, Hex };

export type AuthorizationItem = {
  chainId: bigint | number;
  address: Address;
  nonce: bigint | number;
  r?: Hex | undefined;
  s?: Hex | undefined;
  yParity?: number | undefined;
  authority?: Address | undefined;
  authoritySource?: "recovered" | "supplied" | undefined;
};

export type TxInput = {
  from: Address;
  to?: Address | null | undefined;
  data?: Hex | undefined;
  value?: bigint | undefined;
  nonce?: bigint | undefined;
  accessList?: readonly { address: Address; storageKeys: readonly Hex[] }[] | undefined;
  type?: "legacy" | "eip2930" | "eip1559" | "eip7702" | undefined;
  gas?: bigint | undefined;
  gasPrice?: bigint | undefined;
  maxFeePerGas?: bigint | undefined;
  maxPriorityFeePerGas?: bigint | undefined;
  chainId?: number | undefined;
  authorizationList?: readonly AuthorizationItem[] | undefined;
};

export type SimulatedLog = {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
};

export type CallFrame = {
  type: string;
  from: Address;
  to?: Address | undefined;
  value?: bigint | undefined;
  input?: Hex | undefined;
  output?: Hex | undefined;
  error?: string | undefined;
  calls?: readonly CallFrame[] | undefined;
};

export type StorageDiff = {
  slot: Hex;
  pre: Hex;
  post: Hex;
};

export type AccountStateDiff = {
  address: Address;
  preBalance?: bigint | undefined;
  postBalance?: bigint | undefined;
  preCode?: Hex | undefined;
  postCode?: Hex | undefined;
  storageDiffs: readonly StorageDiff[];
};

export type SimulationBackend = "eth_simulateV1" | "debug_traceCall" | "anvil" | "custom" | "auto";

export type SimulationCapabilities = {
  nativeTransfers?: boolean | undefined;
  callTrace: boolean;
  stateDiffs: boolean;
};

export type SimulationResult = {
  ok: boolean;
  backend: SimulationBackend;
  capabilities?: SimulationCapabilities | undefined;
  chainId?: number | undefined;
  attempts?: readonly SimulationBackend[] | undefined;
  failedMethod?: string | undefined;
  fallbackReason?: string | undefined;
  failure?:
    | "unsupported-method"
    | "invalid-response"
    | "invalid-transaction"
    | "chain-mismatch"
    | "rpc"
    | "cancelled"
    | undefined;
  blockNumber?: bigint | undefined;
  gasUsed?: bigint | undefined;
  revertReason?: string | undefined;
  error?: string | undefined;
  logs: readonly SimulatedLog[];
  callTrace?: CallFrame | undefined;
  stateDiffs: readonly AccountStateDiff[];
};

export type NativeTransferEffect = {
  from: Address;
  to: Address | null;
  value: bigint;
};

export type Erc20TransferEffect = {
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
};

export type Erc721TransferEffect = {
  token: Address;
  from: Address;
  to: Address;
  tokenId: bigint;
};

export type Erc1155TransferEffect = {
  token: Address;
  operator: Address;
  from: Address;
  to: Address;
  id: bigint;
  amount: bigint;
};

export type ApprovalEffect = {
  standard: "ERC20" | "ERC721" | "ERC721/1155" | "PERMIT2";
  token: Address;
  owner: Address;
  spender: Address;
  amount?: bigint | undefined;
  tokenId?: bigint | undefined;
  approved?: boolean | undefined;
  expiration?: bigint | undefined;
  isUnlimited: boolean;
};

export type ProxySlotName = "implementation" | "admin" | "beacon";

export type ProxySlotChangeEffect = {
  contract: Address;
  slotName: ProxySlotName;
  slot: Hex;
  before: Hex;
  after: Hex;
};

export type Eip7702DelegationEffect = {
  account: Address | null;
  attribution: "observed" | "recovered" | "supplied" | "unknown";
  delegate: Address;
  source: "authorizationList" | "stateDiff";
};

export type DelegateCallEffect = {
  opcode: "DELEGATECALL" | "CALLCODE";
  caller: Address;
  target: Address;
};

export type SelfDestructEffect = {
  contract: Address;
  beneficiary?: Address | undefined;
};

export type TransactionEffects = {
  reverted: boolean;
  revertReason?: string | undefined;
  nativeTransfers: readonly NativeTransferEffect[];
  erc20Transfers: readonly Erc20TransferEffect[];
  erc721Transfers: readonly Erc721TransferEffect[];
  erc1155Transfers: readonly Erc1155TransferEffect[];
  approvals: readonly ApprovalEffect[];
  proxySlotChanges: readonly ProxySlotChangeEffect[];
  eip7702Delegations: readonly Eip7702DelegationEffect[];
  delegateCalls: readonly DelegateCallEffect[];
  selfDestructs: readonly SelfDestructEffect[];
  touchedContracts: readonly Address[];
};

export type PolicyAction = "ALLOW" | "WARN" | "BLOCK";

export type RuleSeverity = "WARN" | "BLOCK";

export type PolicyFinding = {
  rule: string;
  severity: RuleSeverity;
  message: string;
  details?: Record<string, unknown> | undefined;
};

export type RuleCheck = {
  rule: string;
  status: "passed" | "incomplete" | "WARN" | "BLOCK";
  missing?: readonly string[] | undefined;
};

export type VetoReport = {
  schemaVersion: 2;
  policyName: string;
  checks: readonly RuleCheck[];
  coverage: "complete" | "partial" | "failed";
  maxExecutionFeeWei?: bigint | undefined;
  calls?: readonly TxInput[] | undefined;
  children?: readonly VetoReport[] | undefined;
  decision: PolicyAction;
  tx: TxInput;
  simulation: SimulationResult;
  effects: TransactionEffects;
  findings: readonly PolicyFinding[];
  evaluatedAt: string;
};

export interface Simulator {
  readonly name: SimulationBackend;
  simulate(tx: TxInput, signal?: AbortSignal): Promise<SimulationResult>;
  /** One execution in wallet order on shared state. Return one result per call, pinned to a common chain and block. */
  simulateCalls?(
    calls: readonly TxInput[],
    signal?: AbortSignal,
  ): Promise<readonly SimulationResult[]>;
}
