# txveto

Local EVM transaction simulation and declarative policy firewall for **AI agents**, **Safe multisigs**, and **CI deployment checks**.

Simulate any transaction before signing or broadcasting, extract exact asset/approval (ERC-20, ERC-721, ERC-1155, Permit2), storage (EIP-1967), call-trace (`DELEGATECALL`/`CALLCODE`/`SELFDESTRUCT`), and EIP-7702 delegation effects, and enforce a strict fail-closed YAML policy — with zero API keys.

## Quickstart (zero RPC required)

Try the built-in offline demo showing 3 real attack patterns blocked and 1 safe transfer allowed:

```bash
npx txveto demo
```

## Install

```bash
pnpm add txveto viem
```

Requires Node.js `>=22.12.0` and `viem` `>=2.23.0 <3.0.0` (peer dependency).

## Usage

### 1. CLI — check a transaction against an RPC

```bash
# Generate a starter policy file
txveto init --preset strict-agent --out txveto.policy.yaml

# Check a transaction
# Exit codes: 0 = ALLOW (or WARN without --strict), 2 = BLOCK, 3 = WARN with --strict, 1 = error
txveto check \
  --rpc https://eth.llamarpc.com \
  --policy txveto.policy.yaml \
  --from 0xYourAddress \
  --to 0xContractAddress \
  --data 0x... \
  --value 0 \
  --strict \
  --json

# Or load transaction fields (including EIP-7702 authorizationList) from a JSON file
txveto check \
  --rpc https://eth.llamarpc.com \
  --preset strict-agent \
  --tx-file ./tx.json
```

Supported simulation backends (`--backend`):

- `auto` _(default)_ — tries `debug_traceCall` first for full call-trace and state-diff coverage, falling back to `eth_simulateV1` if unsupported
- `debug_traceCall` — `callTracer` + `prestateTracer` diff mode (full trace + storage/code diff coverage)
- `eth_simulateV1` — standard RPC simulation (log + native transfer coverage; does not emit call traces or storage diffs)
- `anvil` — spawns an ephemeral local Foundry fork

> **Fail-closed capability enforcement:** By default (`allowPartialSimulation: false`), if active policy rules require `callTrace` or `stateDiffs` (such as `denyProxyUpgrade`, `denyDelegateCall`, `warnOnDelegateCall`, `denySelfDestruct`, or `deniedTargets`) and the backend does not provide them (e.g., `eth_simulateV1`), `txveto` emits an `insufficient-simulation-coverage` `BLOCK` finding. Set `allowPartialSimulation: true` only when you intentionally accept partial coverage.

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
    console.error("Blocked:", blocked.report.findings);
  } else {
    throw err;
  }
}
```

### 3. Local JSON-RPC firewall proxy

```bash
txveto proxy \
  --rpc https://eth.llamarpc.com \
  --port 8546 \
  --preset strict-agent
```

Point any wallet, script, or agent framework at `http://127.0.0.1:8546` using `Content-Type: application/json`. Read calls pass through untouched; write methods (`eth_sendTransaction`, `eth_sendRawTransaction`, `eth_sendRawTransactionSync`, `wallet_sendTransaction`, `wallet_sendCalls`) are simulated and vetoed with JSON-RPC error `-32003` if they violate policy. Private/bundle submission methods are denied by default, and JSON-RPC batches containing more than one write transaction are rejected fail-closed so earlier writes cannot mutate state for later ones.

## Built-in Presets

- `strict-agent` — fail-closed, `0.1 ETH` cap, denies reverts, unlimited ERC-20 & Permit2 approvals, `ApprovalForAll`, proxy upgrades, EIP-7702 delegations, `SELFDESTRUCT`; warns on `DELEGATECALL`/`CALLCODE`.
- `multisig` — fail-closed, denies reverts, unlimited ERC-20 & Permit2 approvals, `ApprovalForAll`, EIP-7702 delegations, `SELFDESTRUCT`; warns on proxy upgrades and `DELEGATECALL`/`CALLCODE`.
- `ci-deploy` — fail-closed, denies reverts, EIP-7702 delegations, and `SELFDESTRUCT`; warns on proxy upgrades.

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

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).

## License

MIT
