import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { requiredJobs } from "./ci-jobs.mjs";

// Explicitly scope this one-time setup to the upstream repository.
const repo = "0xSandile/txveto";
const owner = "0xSandile";
const base = { enforcement: "active", bypass_actors: [] };
export const rulesets = [
  {
    ...base,
    name: "txveto main pull requests",
    target: "branch",
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          // GitHub Actions reports job completion. Advanced Security reports the findings separately.
          required_status_checks: [
            ...requiredJobs.map((context) => ({ context, integration_id: 15368 })),
            { context: "CodeQL", integration_id: 57789 },
          ],
        },
      },
    ],
  },
  {
    ...base,
    name: "txveto immutable version tags",
    target: "tag",
    conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
    rules: [{ type: "deletion" }, { type: "update" }],
  },
];

function request(path, method = "GET", body) {
  const args = ["api", "--method", method, `repos/${repo}${path}`];
  if (body) args.push("--input", "-");
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", input: JSON.stringify(body) }));
}

export function configure(api) {
  const repository = api("");
  if (
    repository.owner.login !== owner ||
    repository.default_branch !== "main" ||
    !repository.permissions.admin
  )
    throw new Error("Expected admin access to 0xSandile/txveto with default branch main");
  const existing = api("/rulesets?per_page=100");
  for (const desired of rulesets) {
    const prior = existing.find((item) => item.name === desired.name);
    // Preserve existing protections. Stop for manual review on conflicting settings.
    const actual = prior ? api(`/rulesets/${prior.id}`) : api("/rulesets", "POST", desired);
    if (!matches(actual, desired)) throw new Error(`Review existing ruleset ${desired.name}`);
    console.log(`Active ruleset: ${actual.name}`);
  }
  const hasEnvironment = api("/environments?per_page=100").environments.some(
    (e) => e.name === "npm",
  );
  const settings = {
    reviewers: [{ type: "User", id: repository.owner.id }],
    prevent_self_review: false,
    can_admins_bypass: false,
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  if (!hasEnvironment) api("/environments/npm", "PUT", settings);
  const env = api("/environments/npm");
  const review = env.protection_rules?.find((rule) => rule.type === "required_reviewers");
  if (
    env.can_admins_bypass !== false ||
    !env.deployment_branch_policy?.custom_branch_policies ||
    review?.reviewers?.length !== 1 ||
    !review.reviewers.some((r) => r.type === "User" && r.reviewer.id === repository.owner.id)
  )
    throw new Error(
      "Review the existing npm environment and require owner approval without administrator bypass",
    );
  const path = "/environments/npm/deployment-branch-policies";
  let policies = api(path);
  if (policies.total_count === 0) {
    api(path, "POST", { type: "branch", name: "main" });
    policies = api(path);
  }
  if (
    policies.total_count !== 1 ||
    !matches(policies.branch_policies[0], { type: "branch", name: "main" })
  )
    throw new Error("Review deployment policies. Only main should deploy to npm");
  console.log("Verified npm approval and main branch restriction");
}

// GitHub adds IDs and metadata and can reorder the rules when reading them back.
function matches(actual, expected) {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value) => actual.some((item) => matches(item, value)))
    );
  if (expected && typeof expected === "object")
    return Object.entries(expected).every(([k, v]) => matches(actual?.[k], v));
  return actual === expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "--apply") configure(request);
    else console.log(JSON.stringify(rulesets, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
