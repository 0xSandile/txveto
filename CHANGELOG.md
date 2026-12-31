# Changelog

All notable changes to `txveto` will be documented in this file.

## 0.1.0 - 2026-12-31

### Added

- Deterministic transaction effect extractor (`src/extractor`): ERC-20, ERC-721, ERC-1155 transfers, ERC-20/721 and Permit2 (`Approval`/`Permit`) approvals (with unlimited threshold detection), `ApprovalForAll`, EIP-1967 proxy slot changes (`implementation`, `admin`, `beacon`), EIP-7702 delegations (`authorizationList` with recovered authority and `0xef0100` code diffs), `DELEGATECALL`/`CALLCODE`, and `SELFDESTRUCT`.
- Pluggable simulation backends (`src/simulator`): `debug_traceCall` (`callTracer` + `prestateTracer` diff mode pinned to a single block), `eth_simulateV1`, ephemeral `anvil` fork fallback, and `auto` mode preferring `debug_traceCall` and falling back to `eth_simulateV1` when unsupported.
- Strict Zod v4 declarative YAML policy schema, loader, fail-closed evaluator (`allowPartialSimulation: false` capability checks, `watchedAccounts`, `maxGasFeeEth`, validated `severityOverrides` rule IDs, deny-all empty allowlists), and presets (`strict-agent`, `multisig`, `ci-deploy`).
- Terminal report formatter and BigInt-safe JSON serializer.
- `viem` middleware (`txveto/viem`) via `createTxVetoTransport` supporting `eth_sendTransaction`, signed `eth_sendRawTransaction`, `eth_sendRawTransactionSync`, `wallet_sendTransaction`, and `wallet_sendCalls`.
- Local JSON-RPC guardrail proxy (`txveto/proxy`) binding to `127.0.0.1` by default, with `application/json` CSRF protection, request body limits, default-deny for uninspected private/bundle submission methods, and JSON-RPC batch inspection rejecting multi-write batches.
- CLI (`txveto`) with `demo`, `init`, `check` (exit codes `0` allow/warn, `2` block, `3` strict warn, `1` error), and `proxy` commands.
