import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const run = (program, ...args) => execFileSync(program, args, { encoding: "utf8" }).trim();

// Run the guard from main, including when publishing an older tagged release.
export function checkRelease(env, git, api) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, VERSION } = env;
  if (
    GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    GITHUB_REF !== "refs/heads/main" ||
    !stable.test(VERSION)
  )
    throw Error("Dispatch from main with a stable version such as 0.3.0");

  const tag = `v${VERSION}`;
  const sha = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
  git("merge-base", "--is-ancestor", sha, "HEAD");
  const pkg = JSON.parse(git("show", `${sha}:package.json`));
  if (pkg.name !== "txveto" || pkg.version !== VERSION)
    throw Error("The tag and package must match the requested txveto version");
  const release = api(`releases/tags/${tag}`);
  if (
    release.tag_name !== tag ||
    release.draft !== false ||
    release.prerelease !== false ||
    !release.published_at
  )
    throw Error("A published stable GitHub Release is required");
  const runs = api(
    `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`,
  );
  const latest = runs.workflow_runs[0];
  if (latest?.head_sha !== sha || latest.conclusion !== "success")
    throw Error("The selected commit must have passed main CI");

  // A missing environment would otherwise be created automatically without any protection.
  const environment = api("environments/npm");
  const owner = GITHUB_REPOSITORY.split("/")[0];
  const reviewers = environment.protection_rules.find(
    (r) => r.type === "required_reviewers",
  )?.reviewers;
  if (
    reviewers?.length !== 1 ||
    !reviewers.some(
      (r) => r.type === "User" && r.reviewer.login.toLowerCase() === owner.toLowerCase(),
    ) ||
    !environment.deployment_branch_policy?.custom_branch_policies
  )
    throw Error("Configure required owner approval and branch restrictions on the npm environment");
  const branches = api("environments/npm/deployment-branch-policies");
  if (
    branches.total_count !== 1 ||
    branches.branch_policies[0]?.type !== "branch" ||
    branches.branch_policies[0]?.name !== "main"
  )
    throw Error("Only main may deploy to npm");
  return sha;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sha = checkRelease(
    process.env,
    (...args) => run("git", ...args),
    (path) => JSON.parse(run("gh", "api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`)),
  );
  if (process.env.EXPECTED_SHA && process.env.EXPECTED_SHA !== sha)
    throw Error("The tag changed after verification");
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
}
