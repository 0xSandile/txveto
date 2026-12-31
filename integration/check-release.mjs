import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { requiredJobs } from "./ci-jobs.mjs";

const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const run = (program, ...args) => execFileSync(program, args, { encoding: "utf8" }).trim();

// npm provenance uses the dispatch SHA, even when the pack job checks out a tag.
export function checkRelease(env, git, api) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY, VERSION } = env;
  if (
    GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    GITHUB_REF !== "refs/heads/main" ||
    !stable.test(VERSION)
  )
    throw Error("Dispatch from main with a stable version such as 0.3.1");

  const tag = `v${VERSION}`;
  const sha = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`);
  if (sha !== env.GITHUB_SHA || sha !== git("rev-parse", "--verify", "HEAD"))
    throw Error("The release tag, dispatch commit and checkout must match");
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
  const latest = runs.workflow_runs?.[0];
  if (
    latest?.head_sha !== sha ||
    latest.status !== "completed" ||
    latest.conclusion !== "success" ||
    !Number.isSafeInteger(latest.id) ||
    !Number.isSafeInteger(latest.run_attempt)
  )
    throw Error("The selected commit must have passed main CI");
  const { jobs } = api(
    `actions/runs/${latest.id}/attempts/${latest.run_attempt}/jobs?per_page=100`,
  );
  for (const name of requiredJobs) {
    const matches = jobs.filter((job) => job.name === name);
    const [job] = matches;
    if (
      matches.length !== 1 ||
      job.head_sha !== sha ||
      job.status !== "completed" ||
      job.conclusion !== "success"
    )
      throw Error(`A full successful CI run is required. Check ${name}`);
  }

  // A missing environment would otherwise be created automatically without any protection.
  const environment = api("environments/npm");
  const owner = GITHUB_REPOSITORY.split("/")[0];
  const reviewers = environment.protection_rules?.find(
    (r) => r.type === "required_reviewers",
  )?.reviewers;
  if (
    environment.can_admins_bypass !== false ||
    reviewers?.length !== 1 ||
    !reviewers.some(
      (r) => r.type === "User" && r.reviewer.login.toLowerCase() === owner.toLowerCase(),
    ) ||
    !environment.deployment_branch_policy?.custom_branch_policies
  )
    throw Error(
      "Require owner approval, no admin bypass and branch restrictions on the npm environment",
    );
  const branches = api("environments/npm/deployment-branch-policies");
  if (
    branches.total_count !== 1 ||
    branches.branch_policies[0]?.type !== "branch" ||
    branches.branch_policies[0]?.name !== "main"
  )
    throw Error("Only main may deploy to npm");
  return sha;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.GITHUB_OUTPUT) throw Error("Missing GitHub Actions output path");
  const sha = checkRelease(
    process.env,
    (...args) => run("git", ...args),
    (path) => JSON.parse(run("gh", "api", `repos/${process.env.GITHUB_REPOSITORY}/${path}`)),
  );
  if (process.env.EXPECTED_SHA && process.env.EXPECTED_SHA !== sha)
    throw Error("The tag changed after verification");
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
}
