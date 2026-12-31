# Contributing to txveto

## Development setup

Use Node 24.11+ or Node 22.18+ for development. The distributed CLI supports Node 22.12+. Corepack selects the pnpm version pinned in package.json.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test
```

Build before running Vitest so the distribution and CLI checks use fresh bundles. Use `pnpm run test:watch` during development and `pnpm run format` to apply Biome fixes.

## Integration checks

Run these from the repository root after building.

- `pnpm run test:anvil` needs Anvil on PATH. CI uses Foundry 1.7.1. The test creates a disposable chain bound to loopback and forks that local chain. It checks fee context, native transfers, reverts, event logs, proxy storage changes and the HTTP proxy. It needs no funded wallet or external chain.
- `pnpm run test:package` needs Bash, npm and registry access. It installs a local tarball into temporary projects at the minimum and development viem versions. It loads all public entry points, runs the installed demo, and signs and decodes four transaction types offline using temporary test accounts. It also type-checks a consumer and verifies cancellation and write rejection through the installed API.

## Reviewing changes

For each new rule, define activation and evidence requirements in `src/policy/coverage.ts`. Exercise passing, warning, blocking and incomplete outcomes as applicable. Keep integer precision throughout. Include a regression fixture for each behavioral fix and use local Anvil for changes that affect RPC semantics.

Keep provider URLs, signed payloads and signing material out of logs and issues. Follow [SECURITY.md](SECURITY.md) for private reports. Update the README, examples and changelog when changing public behavior.

Before tagging, verify both integration checks, confirm package and tag versions agree, and review the packed file list. Publishing a stable GitHub release or manually dispatching the publish workflow at a matching stable tag runs both CI jobs before npm publication. A tag push alone does not publish the package.
