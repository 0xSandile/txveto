# Contributing to txveto

Thanks for helping make EVM transactions safer for developers, multisigs, and AI agents!

## Development Setup

```bash
corepack enable
pnpm install
```

## Common Commands

```bash
pnpm run typecheck   # TypeScript strict typecheck
pnpm run lint        # Biome lint & format check
pnpm run format      # Auto-format with Biome
pnpm run build       # Bundle ESM library, .d.ts, and CLI with tsup
pnpm run test        # Run Vitest unit & integration tests (includes dist/ checks after build)
```

## Good First Contributions

- Additional protocol-specific policy presets (e.g., DeFi routers, DAO governance)
- Additional event/slot decoders (e.g., WETH9, Safe modules, EIP-7201 namespaces)
- Framework adapters (e.g., MCP server wrapper, GitHub Action)
- Regression test fixtures for real-world exploit/mistake patterns

## Pull Request Checklist

1. Keep changes minimal, strictly typed, and covered by Vitest tests.
2. Never introduce fail-open defaults or silently ignore unknown policy keys.
3. Run `pnpm run typecheck && pnpm run lint && pnpm run build && pnpm run test` before opening a PR.
