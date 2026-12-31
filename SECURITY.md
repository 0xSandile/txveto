# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in `txveto` — such as a policy bypass, raw transaction decoding flaw, EIP-7702 detection gap, or JSON-RPC batch bypass — please report it via a [private security advisory](https://github.com/0xSandile/txveto/security/advisories/new) instead of opening a public issue.

Please include:

- A minimal reproduction (transaction payload, simulation fixture, or policy YAML)
- Expected verdict (`BLOCK` / `WARN`) vs. actual verdict
- Node.js and `txveto` versions

## Scope & Security Model

- `txveto` defaults to **fail-closed** (`failOpen: false`, `allowPartialSimulation: false`). Simulation errors, insufficient backend coverage for active trace/diff rules, malformed raw transactions, and unknown policy YAML keys produce errors or `BLOCK` verdicts.
- The local RPC proxy binds to `127.0.0.1` by default, requires `Content-Type: application/json` (returning HTTP `415` otherwise to mitigate browser CSRF), enforces a request body size limit (HTTP `413`), rejects multi-write JSON-RPC batches fail-closed, and should not be exposed directly to untrusted public networks.
- Simulation results depend on the fidelity of the configured upstream RPC or local `anvil` fork. For high-value transactions, verify against a trusted archive/full node supporting `debug_traceCall`.
