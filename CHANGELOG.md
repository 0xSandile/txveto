# Changelog

All notable changes to `txveto` will be documented in this file.

## [0.3.1](https://github.com/0xSandile/txveto/compare/v0.3.0...v0.3.1) - 2026-12-31

### Policy and integration changes

- Honor explicit `insufficient-simulation-coverage` overrides in partial mode. The default presets still require complete evidence.
- Respect cancellation during viem write inspection and callbacks. Reject invalid access lists, classify uncloneable transactions as input errors and check wallet group support before processing calls.
- Treat an undefined wallet data suffix as absent. Respect explicit native transfer capability flags and keep unknown delegation authorities distinct.
- Bound and sanitize veto summaries. Preserve full structured evidence and provide a fallback for empty revert reasons.
- Accept loopback Host aliases with matching browser origins. Check the receiving address for wildcard binds and close interrupted HTTP requests.
- Isolate Anvil forks from caller project settings and report backend capabilities consistently.

### Release checks

- Require pull requests and CI checks for main, protect published version tags and separate manual npm publication from GitHub Releases.
- Run coverage, dependency audits and CodeQL in CI. Give routine npm updates a one-day Dependabot cooldown.
- Match the release tag to the dispatch commit and verify all four push CI jobs and the protected npm environment. Configure registry token authentication only when a token is supplied.
- Check both packed consumers with declaration checking enabled. Verify allowed transfers and isolation against a local Anvil chain.

## [0.3.0](https://github.com/0xSandile/txveto/compare/v0.2.0...v0.3.0) - 2026-12-31

### Migration

- Requires viem `>=2.49.0 <3` for cancellation. Automatic simulators report a stable `name` of `auto`. Read `simulation.backend` for the actual backend.
- Custom adapters must supply validated evidence. Declare `nativeTransfers` for complete synthetic ETH transfer logs. Invalid evidence and thrown exceptions block even with `failOpen`.
- Boolean rule severity overrides activate their checks. Both write guards reject unsupported namespaced send methods and wallet execution overrides. Authorizations are limited to 64 per transaction or wallet group.
- Policy YAML remains at version 1 and the report schema remains at version 2.

### Fixed

- Validate gas ceilings, fee fields, quantity bounds, signed authorization context and cumulative wallet fees. Preserve explicit zero fee rates in signed transactions.
- Check denied Permit2 tokens and EIP-1967 targets. Prevent duplicate native effects and filter reverted wallet logs. Reject inconsistent trace positions and incomplete successful simulation responses.
- Validate proxy request headers and deadlines, bound shutdown and handle upstream redirects and disconnects. Protect Anvil fork URLs in child arguments and preserve parent signal handlers.
- Sanitize terminal reports and custom simulator diagnostics. Reject blank CLI options and count each check once.

### Verification

- Exercise the installed package, cancellation and Anvil on Node 22 and 24 in CI. Require matching stable tags and successful verification before publication.

## [0.2.0](https://github.com/0xSandile/txveto/compare/v0.1.0...v0.2.0) - 2026-12-31

### Migration

- Requires viem `>=2.24.0 <3`. Policy YAML stays at version 1. JSON reports use schema version 2 with policy, evidence, fee and per-rule status fields. Unknown delegation authorities now have a null account.
- Custom simulators must declare trace and state coverage for dependent rules. Multi-call wallet groups require an ordered, shared-state `simulateCalls` adapter. The built-in backends reject unsupported groups.
- Missing gas limits or fee rates now trigger a finding when a maximum fee is configured. Conflicting fee fields, unsupported blob contexts and chain mismatches are rejected.
- Proxy veto responses contain a summary. Use a private report callback for complete transaction details. The proxy timeout covers the full request.

### Fixed

- Preserve transaction type, nonce, access list and fee context in simulation. Validate chain identity, tracer evidence, simulation status and pinned block selection.
- Avoid phantom transfers on reverts and failures. Preserve nested log positions and distinguish CALLCODE from DELEGATECALL. Track requested and observed EIP-7702 authority provenance.
- Normalize simulator failures, remove provider exceptions and URLs from generated diagnostics, propagate cancellation and bound concurrent Anvil forks.

### Added

- Wallet group accounting with indexed child reports, CLI fee and chain flags, full address display, transaction and Safe examples, migration and troubleshooting guidance.
- Local Anvil parity tests and installed-tarball checks for both viem versions across all four supported signed transaction types.

## 0.1.0 - 2026-12-31

### Added

- Deterministic transaction effect extractor (`src/extractor`): ERC-20, ERC-721, ERC-1155 transfers, ERC-20/721 and Permit2 (`Approval`/`Permit`) approvals (with unlimited threshold detection), `ApprovalForAll`, EIP-1967 proxy slot changes (`implementation`, `admin`, `beacon`), EIP-7702 delegations (`authorizationList` with recovered authority and `0xef0100` code diffs), `DELEGATECALL`/`CALLCODE`, and `SELFDESTRUCT`.
- Pluggable simulation backends (`src/simulator`): `debug_traceCall` (`callTracer` + `prestateTracer` diff mode pinned to a single block), `eth_simulateV1`, ephemeral `anvil` fork fallback, and `auto` mode preferring `debug_traceCall` and falling back to `eth_simulateV1` when unsupported.
- Strict Zod v4 declarative YAML policy schema, loader, fail-closed evaluator (`allowPartialSimulation: false` capability checks, `watchedAccounts`, `maxGasFeeEth`, validated `severityOverrides` rule IDs, deny-all empty allowlists), and presets (`strict-agent`, `multisig`, `ci-deploy`).
- Terminal report formatter and BigInt-safe JSON serializer.
- `viem` middleware (`txveto/viem`) via `createTxVetoTransport` supporting `eth_sendTransaction`, signed `eth_sendRawTransaction`, `eth_sendRawTransactionSync`, `wallet_sendTransaction`, and `wallet_sendCalls`.
- Local JSON-RPC guardrail proxy (`txveto/proxy`) binding to `127.0.0.1` by default, with `application/json` CSRF protection, request body limits, default-deny for uninspected private/bundle submission methods, and JSON-RPC batch inspection rejecting multi-write batches.
- CLI (`txveto`) with `demo`, `init`, `check` (exit codes `0` allow/warn, `2` block, `3` strict warn, `1` error), and `proxy` commands.
