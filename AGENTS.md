# Working on txveto

- Start each change from the latest `origin/main` on a dedicated topic branch. Keep work on that branch while addressing feedback on an open PR.
- Never push directly to `main`, force-push shared branches, or move or delete published version tags. Respect the local pre-push hook and GitHub rulesets.
- Follow CONTRIBUTING.md for verification. Test failures need investigation. Keep secrets, signed payloads and live provider URLs out of logs and PRs.
- For changes going to GitHub, open a PR against `main`. Review the final diff, check GitHub Actions, and report the results to the maintainer. Leave the PR open until the maintainer explicitly requests a merge.
- Merging, creating a tag, publishing a GitHub Release and publishing to npm are separate actions. Only perform the actions explicitly requested.
