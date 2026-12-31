# txveto

Local EVM transaction simulation and declarative policy firewall for **AI agents**, **Safe multisigs**, and **CI deployment checks**.

Evaluate a prepared EVM transaction against a YAML policy. txveto uses token events, call traces, EIP-1967 storage changes and EIP-7702 authorizations to explain a verdict. The offline demo needs no credentials. Live checks require a trusted JSON-RPC endpoint.

**Read the coverage field alongside the decision.** An ALLOW describes the checks that passed on one simulation snapshot. Event-derived amounts depend on what contracts emit, and state can change before inclusion.

## Quickstart (zero RPC required)

To run [v0.3.1](https://github.com/0xSandile/txveto/releases/tag/v0.3.1) from source, use Node.js 22.18+ or 24.11+ with Corepack. The offline demo blocks three transactions and allows one safe transfer.

```bash
git clone --branch v0.3.1 --depth 1 https://github.com/0xSandile/txveto.git
cd txveto
corepack pnpm install --frozen-lockfile
corepack pnpm run build
node dist/cli/index.js demo
```

## Install

The following commands use the version available on npm. GitHub releases and npm publication are separate.

```bash
pnpm add txveto viem
pnpm exec txveto demo
```

Requires Node.js `>=22.12.0` and `viem` `>=2.49.0 <3.0.0` (peer dependency).

## Usage

### 1. CLI — check a transaction against an RPC

```bash
# Generate a starter policy file
txveto init --preset strict-agent --out txveto.policy.yaml

# Check a transaction
# Exit codes: 0 = ALLOW (or WARN without --strict), 2 = BLOCK, 3 = WARN with --strict, 1 = error
txveto check \
  --rpc "$RPC_URL" \
  --policy txveto.policy.yaml \
  --from 0xYourAddress \
  --to 0xContractAddress \
  --data 0x... \
  --value 0 \
  --strict \
  --json

# Or load transaction fields (including EIP-7702 authorizationList) from a JSON file
txveto check \
  --rpc "$RPC_URL" \
  --preset strict-agent \
  --tx-file ./examples/transfer.json
```

Use a node for the intended chain and replace example addresses with your own. The [transaction file](examples/transfer.json) demonstrates a 0.01 ETH transfer on chain 1. File quantities accept decimal strings, hex quantities and safe unsigned JSON integers. Use strings for large values. The flag equivalents include `--chain-id`, `--nonce`, `--gas`, `--gas-price`, `--max-fee-per-gas` and `--max-priority-fee-per-gas`. Use `--full-addresses` for manual review.

Legacy, EIP-2930, EIP-1559 and EIP-7702 transaction contexts are supported. Use a file for access lists or authorization tuples. Blob transactions are rejected. Never combine legacy gas price with dynamic fee fields. A supplied chain ID must match the simulation chain. Explicit gas limits must be at least 21,000 and cover simulated usage. Signed zero fee rates are preserved. Live RPC simulations require signed EIP-7702 tuples. A transaction or wallet group can contain at most 64 authorizations.

### Backend compatibility

| Backend           | Trace  | State diff | Built-in presets                                   |
| ----------------- | ------ | ---------- | -------------------------------------------------- |
| `debug_traceCall` | Yes    | Yes        | All three when both tracers return valid evidence  |
| `anvil`           | Yes    | Yes        | All three on a compatible local fork               |
| `eth_simulateV1`  | No     | No         | All three block for incomplete coverage by default |
| `auto`            | Varies | Varies     | Uses the selected backend's coverage               |

Backend details for `--backend`

- `auto` _(default)_ — tries `debug_traceCall` first for full call-trace and state-diff coverage, falling back to `eth_simulateV1` if unsupported
- `debug_traceCall` — `callTracer` + `prestateTracer` diff mode (full trace + storage/code diff coverage)
- `eth_simulateV1` — standard RPC simulation (log + native transfer coverage; does not emit call traces or storage diffs)
- `anvil` — spawns an ephemeral local Foundry fork

> **Fail-closed capability enforcement:** By default (`allowPartialSimulation: false`), if active policy rules require `callTrace` or `stateDiffs` (such as `denyProxyUpgrade`, `denyDelegateCall`, `warnOnDelegateCall`, `denySelfDestruct`, or `deniedTargets`) and the backend does not provide them (e.g., `eth_simulateV1`), `txveto` emits an `insufficient-simulation-coverage` `BLOCK` finding. Set `allowPartialSimulation: true` only when you intentionally accept partial coverage. An explicit `severityOverrides["insufficient-simulation-coverage"]` takes precedence even in partial mode. Use `WARN` to report missing evidence or `BLOCK` to require it.

If the provider rejects debug tracing, use a trusted provider supporting both tracers or install Foundry and use `--backend anvil`. Trace pairs require a successful block lookup. A report with `fallbackReason` explains a switch to partial evidence. Logs follow tracer positions where available. Providers omitting positions cannot guarantee nested event order.

### 2. `viem` middleware (for AI agents & scripts)

Wrap your `viem` transport with `createTxVetoTransport`. It intercepts `eth_sendTransaction`, `eth_sendRawTransaction`, `eth_sendRawTransactionSync`, `wallet_sendTransaction`, and `wallet_sendCalls` before broadcasting.

```ts
import { BaseError, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { createSimulator } from "txveto";
import { createTxVetoTransport, TxVetoBlockedError } from "txveto/viem";

const rpcUrl = process.env.RPC_URL!;
const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);

const client = createWalletClient({
  account,
  chain: mainnet,
  transport: createTxVetoTransport(http(rpcUrl), {
    simulator: createSimulator({ rpcUrl }),
    policy: "strict-agent", // or path to ./txveto.policy.yaml
  }),
});

try {
  await client.sendTransaction({
    to: "0x000000000000000000000000000000000000dEaD",
    value: 0n,
  });
} catch (err) {
  const blocked =
    err instanceof BaseError
      ? err.walk((e) => e instanceof TxVetoBlockedError)
      : err instanceof TxVetoBlockedError
        ? err
        : null;

  if (blocked instanceof TxVetoBlockedError) {
    console.error(blocked.message);
  } else {
    throw err;
  }
}
```

A local account signs before the transport receives the raw transaction. For a pre-signing decision, call `vetoTransaction({tx, simulator, policy})` on the prepared input and enforce the returned decision before signing. Set `blockOnWarn: true` in the transport to refuse warnings. A policy path is resolved for each inspected request. Write inspection honors both the transport signal and the per-request signal. Cancelling either stops a pending write before forwarding. A cancellation after submission cannot undo a broadcast.

### 3. Local JSON-RPC firewall proxy

```bash
txveto proxy \
  --rpc "$RPC_URL" \
  --port 8546 \
  --preset strict-agent
```

Point any wallet, script, or agent framework at `http://127.0.0.1:8546` using `Content-Type: application/json`. Read calls pass through untouched; write methods (`eth_sendTransaction`, `eth_sendRawTransaction`, `eth_sendRawTransactionSync`, `wallet_sendTransaction`, `wallet_sendCalls`) are simulated and vetoed with JSON-RPC error `-32003` if they violate policy. Both the proxy and the viem transport reject other namespaced `*_send…` methods, including case variants and private submissions, and JSON-RPC batches containing more than one write transaction are rejected fail-closed so earlier writes cannot mutate state for later ones.

The proxy checks the HTTP Host and port. On loopback it accepts `localhost`, `127.0.0.1` and `[::1]` for requests that reach the listener. A browser Origin must match the request’s HTTP host and port, including the chosen alias. Wildcard binds (`0.0.0.0` or `::`) accept the address of the receiving interface and print a loopback URL for local use. The proxy has no client authentication. Keep it on loopback and restrict access to trusted clients.

The proxy loads its policy once at startup. Restart it after changing a file. Use `--block-on-warn` for strict enforcement. The programmatic `upstreamTimeoutMs` defaults to 30 seconds across body reading, inspection, callbacks and forwarding. The header timeout is capped at the shorter of this setting and 10 seconds. Each Anvil fork runs in a temporary directory with its own Foundry project and ignores caller `FOUNDRY_*` and `DAPP_*` settings. Each simulator allows two concurrent forks by default. Configure `anvilOptions.maxConcurrentForks` to change the limit.

### Wallet groups and custom simulators

A single `wallet_sendCalls` item follows normal inspection. Supply the sender and chain at the wallet level. Conflicting call fields, null chain IDs, calldata suffixes and nonempty wallet capabilities are rejected. Multiple calls require an adapter implementing `simulateCalls(calls, signal)` that models the wallet’s actual ordered execution with shared state. Built-in adapters reject multi-call groups. A custom adapter must return one result per call in order, using the same observed chain and block throughout. Independent simulations cannot establish this guarantee. The group report includes `calls` and `children` in input order and evaluates ETH, ERC-20 and execution-fee limits across the group. The report callback fires once per group.

Custom simulators should honor the optional abort signal, return normalized logs and state diffs, and declare `capabilities: { callTrace, stateDiffs }`. Supply the root frame when claiming trace coverage and the observed chain ID when the input requests a chain. An empty diff array with explicit coverage represents a checked, unchanged state. Missing capability declarations leave dependent checks incomplete.

Only declare `nativeTransfers: true` when the adapter supplies complete native transfer evidence via synthetic Transfer logs at `0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`. Otherwise `maxEthOut` requires a call trace. A successful `eth_simulateV1` response must include its logs array, even when empty. Reverted calls can omit logs.

## Upgrading to 0.3

- Upgrade viem to at least 2.49.0 for HTTP cancellation. The automatic simulator now has a stable name of `auto`. Read each report’s `simulation.backend` to identify the selected backend.
- Use matching adapter names and result backends. Custom errors and revert strings are replaced with generic messages. Thrown exceptions and malformed evidence always block. Return a typed operational failure such as `failure: "rpc"` for an outage.
- An explicit severity override activates its boolean check. Review policies that previously disabled the check while keeping an override. Rules with limits or lists still require their parameters.
- `deniedTargets` includes tokens granted through Permit2 and new EIP-1967 implementation, beacon and admin addresses. Full coverage requires both traces and state diffs.

## Reading reports

- Policy files remain at `version: 1`. JSON reports use `schemaVersion: 2`. Bigints serialize as decimal strings.
- Inspect `policyName`, `simulation.chainId`, `simulation.blockNumber`, `coverage` and `checks`. Coverage is `complete`, `partial` or `failed`. Each active check reports `passed`, `incomplete`, `WARN` or `BLOCK`. A check can have a finding and still list missing evidence. Explicit partial coverage or a severity override can permit a partial report.
- `maxGasFeeEth` uses gas limit times maximum fee per gas or legacy gas price. Missing operands produce a finding that blocks by default. Simulated usage cannot establish the maximum. The limit covers execution gas only. It excludes additional rollup data charges.
- EIP-7702 effects have nullable `account` and an attribution of `observed`, `recovered`, `supplied` or `unknown`. An unknown authority is kept separate from observed accounts even when the delegate matches. Requested authorizations may be present even when execution reverts. Call effects retain the original delegate opcode.
- Proxy and viem veto errors include a bounded, single-line summary. Structured reports can contain untrusted revert text. Use a trusted `onReport` callback for full reports. Treat transaction data and traces as sensitive. See [security and trust boundaries](SECURITY.md).

## Built-in Presets

- `strict-agent` — fail-closed, `0.1 ETH` cap, denies reverts, unlimited ERC-20 & Permit2 approvals, `ApprovalForAll`, proxy upgrades, EIP-7702 delegations, `SELFDESTRUCT`; warns on `DELEGATECALL`/`CALLCODE`.
- `multisig` — fail-closed, denies reverts, unlimited ERC-20 & Permit2 approvals, `ApprovalForAll`, EIP-7702 delegations, `SELFDESTRUCT`; warns on proxy upgrades and `DELEGATECALL`/`CALLCODE`.
- `ci-deploy` — fail-closed, denies reverts, EIP-7702 delegations, and `SELFDESTRUCT`; warns on proxy upgrades.

## Writing a policy

Start with `txveto init --preset strict-agent`. Set caps in ETH or raw token units, quote addresses and amounts, then test the policy with `check --strict --json`. `allowedTargets` checks the top-level target. `deniedTargets` also checks observed interactions, recipients, active approvals and delegates. Empty allowlists deny all applicable entries.

For a Safe, simulate the fully encoded outer call to the Safe with the real executor as `from`. Use [the treasury example](examples/safe.policy.yaml), replacing the watched address with your Safe. It caps the Safe's aggregate outgoing ETH and mainnet USDC while checking the outer execution fee. A successful outer call alone cannot establish that a Safe inner operation succeeded. Review Safe events and traces.

## Policy YAML Reference

Unknown keys fail validation loudly via Zod strict schemas, `failOpen` defaults to `false` (simulation failures produce `BLOCK`), and `allowPartialSimulation` defaults to `false`.

```yaml
version: 1
name: strict-agent
failOpen: false
rules:
  allowRevert: false
  allowPartialSimulation: false
  maxEthOut: "0.1"
  maxGasFeeEth: "0.02"
  # Optional accounts to track for maxEthOut / maxTokenOut (defaults to [tx.from], e.g., Safe address):
  # watchedAccounts:
  #   - "0x1111111111111111111111111111111111111111"
  maxTokenOut:
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "100000000"
  denyUnlimitedApproval: true
  denyApprovalForAll: true
  denyProxyUpgrade: true
  denyEip7702Delegation: true
  denyDelegateCall: false
  warnOnDelegateCall: true
  denySelfDestruct: true
  # Optional allow/deny lists (WARNING: empty allowlists `[]` enforce deny-all):
  # allowedTargets: []
  # deniedTargets: []
  # allowedSpenders: []
  # allowedDelegates: []
  # Optional per-rule severity overrides (overrides rule defaults such as denyProxyUpgrade):
  # severityOverrides:
  #   proxy-upgrade: WARN
```

## Contributing

Use a topic branch and a pull request for each change. See the [development and release workflow](./CONTRIBUTING.md) for local checks, CI and manual npm publication. Report sensitive issues privately as described in [SECURITY.md](./SECURITY.md).

## License

MIT
