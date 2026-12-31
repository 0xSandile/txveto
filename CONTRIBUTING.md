# Contributing to txveto

## Start a change

Create a short-lived branch from the current main branch. Use a descriptive prefix such as `feature/`, `fix/`, `security/`, `ci/`, `release/` or `hotfix/`.

```bash
git fetch origin main
git switch --no-track -c feature/my-change origin/main
```

In each new clone, run `git config --local core.hooksPath .githooks` to guard against accidental direct pushes to main and updates or deletions of version tags. If your clone already has custom hooks, integrate the pre-push check into those hooks instead. This local check is optional and bypassable. Only active GitHub rules can enforce the policy for everyone.

## Development setup

Use Node 24.11+ or Node 22.18+ for development. The distributed CLI supports Node 22.12+. Corepack selects the pnpm version pinned in package.json.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run test:coverage
pnpm audit --audit-level high
```

Build before running Vitest so the distribution and CLI checks use fresh bundles. Use `pnpm run test:watch` during development and `pnpm run format` to apply Biome fixes.

## Integration checks

Run these from the repository root after building.

- `pnpm run test:anvil` needs Anvil on PATH. CI uses Foundry 1.7.1. The test creates a disposable chain bound to loopback and forks that local chain. It checks fee context, native transfers, reverts, event logs, proxy storage changes and the HTTP proxy. It needs no funded wallet or external chain.
- `pnpm run test:package` needs Bash, npm and registry access. It installs a local tarball into temporary projects at the minimum and development viem versions. It checks declarations without `skipLibCheck`, loads all public entry points, runs the installed demo, and signs and decodes four transaction types offline using temporary test accounts. It also type-checks a consumer and verifies cancellation and write rejection through the installed API.

## Reviewing changes

For each new rule, define activation and evidence requirements in `src/policy/coverage.ts`. Exercise passing, warning, blocking and incomplete outcomes as applicable. Keep integer precision throughout. Include a regression fixture for each behavioral fix and use local Anvil for changes that affect RPC semantics.

Keep provider URLs, signed payloads and signing material out of logs and issues. Follow [SECURITY.md](SECURITY.md) for private reports. Update the README, examples and changelog when changing public behavior.

## Pull requests

Push the topic branch with `git push -u origin HEAD` and open a PR against `main`. A draft PR runs the checks while work is in progress. You can also run CI manually against a branch from the Actions page after this workflow lands.

- Node 22 and 24 each run type checking, linting, the build, Vitest coverage, both packed consumers and Anvil integration tests.
- The project-wide minimums for source files are 82% statements, 77% branches, 82% functions and 84% lines.
- The dependency audit fails for high or critical findings. CodeQL analyzes JavaScript and TypeScript. Review the results and any alerts before merging. Dependabot opens weekly npm and GitHub Actions update PRs.

Review the final diff, resolve conversations, and update the branch with main before merging. The maintainer decides when to merge. No workflow merges PRs.

## One-time GitHub setup for the owner

Use a trusted checkout containing these files and an authenticated GitHub CLI with repository administration and environment write permissions. Review the script before running it. The first command prints the intended rulesets. The second applies the settings to `0xSandile/txveto`.

```bash
node integration/configure-github.mjs
node integration/configure-github.mjs --apply
```

The script creates two active rulesets with no bypass actors. Main requires a PR with resolved conversations, an up-to-date branch, and the four CI jobs plus the separate CodeQL findings check. Direct pushes, force pushes and deletion are blocked. Version tags matching `v*` may be created but cannot be moved or deleted. The sole maintainer can merge without another approver. Increase the approval count when another reviewer joins.

The script also configures an `npm` environment restricted to main with the owner as required reviewer and administrator bypass disabled. The owner may approve their own manual run. Conflicting settings require manual review. Check Settings → Rules → Rulesets and Settings → Environments before relying on enforcement.

## Release procedure

1. Submit the version and changelog update through a PR. After merging, confirm that CI passed on the exact main commit. Review `npm pack --dry-run`.
2. When a release is requested, create a fresh annotated tag `vX.Y.Z` matching the package version. Push that tag and explicitly publish the GitHub Release using the verified tag. Neither action starts the new npm workflow. Keep the legacy automatic publisher disabled.
3. Only when npm publication is separately requested, select **Manual npm publication** in Actions, choose **main** and enter the version without the v prefix. Configure npm trusted publishing for `npm.yml` and the `npm` environment, or use an environment-scoped `NPM_TOKEN`.
4. Dispatch while the tag still points to the tip of main. The workflow checks that the tag, checkout and dispatch commit match so npm provenance identifies the source used to pack the tarball. If main advances before dispatch, prepare a new version and tag. Never move a published tag.
5. The workflow requires a published stable GitHub Release, a matching package version and owner approval with administrator bypass disabled. The latest push CI attempt for the release commit must pass both Node jobs, Dependency audit and CodeQL analysis. Rerun all jobs if a partial retry omitted any of them. The separate CodeQL findings check runs on PRs.
6. The workflow builds from the verified commit and checks the installed package. Review the version and artifact before approving the environment deployment. The publish job verifies the tag and archive digest again before publishing with provenance to npm’s latest channel.
