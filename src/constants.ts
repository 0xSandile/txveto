import type { Address, Hex, ProxySlotName } from "./types.js";

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC: Hex =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** keccak256("Approval(address,address,uint256)") */
export const APPROVAL_TOPIC: Hex =
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";

/** keccak256("ApprovalForAll(address,address,bool)") */
export const APPROVAL_FOR_ALL_TOPIC: Hex =
  "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";

/** keccak256("TransferSingle(address,address,address,uint256,uint256)") */
export const ERC1155_TRANSFER_SINGLE_TOPIC: Hex =
  "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";

/** keccak256("TransferBatch(address,address,address,uint256[],uint256[])") */
export const ERC1155_TRANSFER_BATCH_TOPIC: Hex =
  "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

/** Permit2 keccak256("Approval(address,address,address,uint160,uint48)") */
export const PERMIT2_APPROVAL_TOPIC: Hex =
  "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b";

/** Permit2 keccak256("Permit(address,address,address,uint160,uint48,uint48)") */
export const PERMIT2_PERMIT_TOPIC: Hex =
  "0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec";

/** Sentinel address emitted by eth_simulateV1 (traceTransfers: true) for native ETH Transfer logs */
export const ETH_SIMULATE_NATIVE_ADDRESS: Address = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

/** EIP-1967 implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1) */
export const EIP1967_IMPLEMENTATION_SLOT: Hex =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** EIP-1967 admin slot: bytes32(uint256(keccak256('eip1967.proxy.admin')) - 1) */
export const EIP1967_ADMIN_SLOT: Hex =
  "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

/** EIP-1967 beacon slot: bytes32(uint256(keccak256('eip1967.proxy.beacon')) - 1) */
export const EIP1967_BEACON_SLOT: Hex =
  "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";

export const EIP1967_SLOTS: Readonly<Record<string, ProxySlotName>> = {
  [EIP1967_IMPLEMENTATION_SLOT]: "implementation",
  [EIP1967_ADMIN_SLOT]: "admin",
  [EIP1967_BEACON_SLOT]: "beacon",
};

/** EIP-7702 delegation designator prefix (0xef0100 + 20-byte address = 48 hex chars including 0x) */
export const EIP7702_DELEGATION_PREFIX = "0xef0100";
export const EIP7702_CODE_LENGTH = 48;

/** Threshold catching type(uint256).max, max - 1, and >= 2^255 bypass patterns */
export const UNLIMITED_APPROVAL_THRESHOLD = 1n << 255n;

/** Threshold catching Permit2 type(uint160).max and >= 2^159 bypass patterns */
export const PERMIT2_UNLIMITED_THRESHOLD = 1n << 159n;

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
export const ZERO_SLOT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
