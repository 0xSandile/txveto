# Security policy

## Private reporting

Use a [private security advisory](https://github.com/0xSandile/txveto/security/advisories/new) for suspected policy or simulation defects with security impact. Include expected and observed verdicts, versions, backend and a minimal synthetic fixture. Never include credentials, signed payloads, private keys or live provider URLs.

## Trust boundaries

- Simulation describes execution on a particular node and snapshot. State, block conditions, transaction ordering and wallet behavior can change before inclusion. Trust the selected chain, RPC provider and any custom adapter. A block number alone cannot guarantee stability through a reorganization.
- The policy defaults to blocking operational failures and missing required evidence. Review explicit partial coverage, fail-open settings, severity overrides and warning enforcement. Invalid transactions, malformed evidence, cancellations, detected chain mismatches and unsupported wallet groups are rejected regardless of fail-open settings.
- A transport sees locally signed transactions at submission. Use the library to evaluate a fully prepared transaction before signing when that is required. The guard applies only to traffic routed through it and the methods it recognizes.
- Keep the HTTP proxy local. It binds to loopback by default, checks Host, Origin and JSON content type, limits request size, and rejects multiple submissions in a JSON-RPC batch. It does not authenticate clients. Only expose the upstream RPC methods needed by trusted callers.
- Treat CLI JSON, report callbacks and simulation traces as sensitive. They include transaction inputs and may contain authorizations. The built-in adapters omit raw provider exceptions from diagnostics. Upstream JSON-RPC replies, custom adapters, host process arguments and third-party logs remain separate trust boundaries. Anvil resolves its fork URL from a child environment variable. Processes with access to the environment or the parent CLI arguments may still see sensitive information. Use a local authenticated relay if the upstream URL itself contains credentials.
- A timeout ends inspection or waiting for an upstream reply. Once submission has started, check transaction status before retrying. Cancellation cannot undo a broadcast.
