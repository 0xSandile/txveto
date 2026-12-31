import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { checkRelease } from "../integration/check-release.mjs";
import { configure, rulesets } from "../integration/configure-github.mjs";

const sha = "a".repeat(40);
const env = {
  GITHUB_SHA: sha,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "0xSandile/txveto",
  VERSION: "0.3.0",
};
const owner = { login: "0xSandile", id: 1 };
const settings = {
  can_admins_bypass: false,
  deployment_branch_policy: { custom_branch_policies: true },
  protection_rules: [
    { type: "required_reviewers", reviewers: [{ type: "User", reviewer: owner }] },
  ],
};
const branches = { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] };
const release = {
  tag_name: "v0.3.0",
  draft: false,
  prerelease: false,
  published_at: "2026-12-31T00:00:00Z",
};
const success = { head_sha: sha, conclusion: "success", status: "completed" };
const runs = { workflow_runs: [{ ...success, id: 123, run_attempt: 2 }] };
const jobs = ["verify (22)", "verify (24)", "Dependency audit", "CodeQL analysis"].map((name) => ({
  ...success,
  name,
}));
function verify(options = {}) {
  const git = (command, ...args) => {
    if (command === "rev-parse") {
      if (args[1] === "HEAD") return options.head ?? sha;
      expect(args).toContain("refs/tags/v0.3.0^{commit}");
      return sha;
    }
    expect(args[0]).toBe(`${sha}:package.json`);
    return JSON.stringify({ name: "txveto", version: "0.3.0", ...options.pkg });
  };
  const api = (path) => {
    if (path === "releases/tags/v0.3.0") return { ...release, ...options.release };
    if (path === "environments/npm") return options.settings ?? settings;
    if (path === "environments/npm/deployment-branch-policies") return options.branches ?? branches;
    if (path === "actions/runs/123/attempts/2/jobs?per_page=100")
      return { jobs: options.jobs ?? jobs };
    expect(path).toContain(`branch=main&event=push&head_sha=${sha}`);
    return options.runs ?? runs;
  };
  return checkRelease({ ...env, ...options.env }, git, api);
}
it("accepts the CI-verified commit of an approved stable release", () => {
  expect(verify()).toBe(sha);
});
it.each([
  { env: { GITHUB_EVENT_NAME: "release" } },
  { env: { GITHUB_REF: "refs/tags/v0.3.0" } },
  { env: { VERSION: "0.3.0-beta.1" } },
  { env: { VERSION: "v0.3.0" } },
  { env: { VERSION: "00.3.0" } },
  { pkg: { version: "0.4.0" } },
  { pkg: { name: "other" } },
  { head: "b".repeat(40) },
  { env: { GITHUB_SHA: "b".repeat(40) } },
  { env: { GITHUB_SHA: undefined } },
  { jobs: jobs.slice(0, 2) },
  { jobs: [...jobs, jobs[0]] },
  ...jobs.flatMap((job, i) =>
    ["skipped", "cancelled", "failure"].map((conclusion) => ({
      jobs: jobs.with(i, { ...job, conclusion }),
    })),
  ),
  { jobs: jobs.with(0, { ...jobs[0], head_sha: "b".repeat(40) }) },
  { settings: { ...settings, can_admins_bypass: true } },
  { settings: { ...settings, can_admins_bypass: undefined } },
  { settings: { ...settings, protection_rules: undefined } },
  { release: { draft: true } },
  { release: { prerelease: true } },
  { release: { tag_name: "v0.1.0" } },
  { runs: { workflow_runs: [] } },
  { runs: { workflow_runs: [{ head_sha: sha, conclusion: "failure" }] } },
  { settings: { protection_rules: [] } },
  {
    settings: {
      ...settings,
      protection_rules: [
        {
          type: "required_reviewers",
          reviewers: [
            { type: "User", reviewer: owner },
            { type: "User", reviewer: { login: "another" } },
          ],
        },
      ],
    },
  },
  { branches: { total_count: 2 } },
])("rejects unsafe publication inputs %#", (options) => {
  expect(() => verify(options)).toThrow();
});

it("keeps release events separate from npm and requires approval", () => {
  const workflow = parse(readFileSync(".github/workflows/npm.yml", "utf8"));
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(workflow.on.workflow_dispatch.inputs.version.required).toBe(true);
  expect(workflow.jobs.publish.environment).toBe("npm");
  expect(workflow.jobs.publish.needs).toEqual(["verify", "pack"]);
  expect(workflow.jobs.pack.permissions?.["id-token"]).toBeUndefined();
  expect(workflow.jobs.publish.permissions["id-token"]).toBe("write");
  expect(workflow.jobs.publish.steps.at(-1).run).toContain('if [[ -n "$NODE_AUTH_TOKEN" ]]');
  expect(workflow.jobs.publish.steps.at(-1).run).toContain("--provenance");
  for (const job of [workflow.jobs.verify, workflow.jobs.publish])
    expect(job.steps.some((step) => step.run === "node integration/check-release.mjs")).toBe(true);
});
it("checks every destination in a pre-push batch", () => {
  const zeros = "0".repeat(40);
  const push = (...refs) =>
    spawnSync(".githooks/pre-push", [], {
      input: refs.map((ref) => `HEAD ${sha} ${ref}\n`).join(""),
    }).status;
  const feature = `refs/heads/feature/test ${zeros}`;
  expect(push(feature)).toBe(0);
  expect(push(feature, `refs/heads/main ${sha}`)).toBe(1);
  expect(push(`refs/tags/v0.3.0 ${sha}`)).toBe(1);
  expect(push(`refs/tags/v0.4.0 ${zeros}`)).toBe(0);
});
it("creates the protections once and verifies subsequent runs without overwriting settings", () => {
  const state = new Map([
    ["", { owner, default_branch: "main", permissions: { admin: true } }],
    ["/rulesets?per_page=100", []],
    ["/environments?per_page=100", { environments: [] }],
  ]);
  const api = vi.fn((path, method = "GET", body) => {
    if (method === "GET") return state.get(path);
    if (path === "/rulesets") {
      const list = state.get("/rulesets?per_page=100");
      const item = { id: list.length + 1, ...structuredClone(body) };
      list.push(item);
      state.set(`/rulesets/${item.id}`, item);
      return item;
    }
    if (path === "/environments/npm") {
      expect(body.reviewers).toEqual([{ type: "User", id: owner.id }]);
      state.set(path, settings);
      state.set("/environments?per_page=100", { environments: [{ name: "npm" }] });
      state.set(`${path}/deployment-branch-policies`, { total_count: 0 });
    } else state.set(path, branches);
  });
  configure(api);
  api.mockClear();
  configure(api);
  expect(api.mock.calls.every((call) => call.length === 1)).toBe(true);
  for (const can_admins_bypass of [true, undefined]) {
    state.set("/environments/npm", { ...settings, can_admins_bypass });
    expect(() => configure(api)).toThrow("administrator bypass");
  }
  state.set("/environments/npm", settings);
  const main = state.get("/rulesets/1");
  expect(main.rules).toEqual(rulesets[0].rules);
  main.enforcement = "disabled";
  expect(() => configure(api)).toThrow("Review existing ruleset");
});

it("requires all CI jobs and the separate CodeQL result for PRs to main", () => {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const { verify, audit, codeql } = workflow.jobs;
  const contexts = rulesets[0].rules.find((r) => r.type === "required_status_checks").parameters;
  expect(contexts.strict_required_status_checks_policy).toBe(true);
  expect(contexts.required_status_checks).toEqual([
    ...[
      ...verify.strategy.matrix["node-version"].map((v) => `verify (${v})`),
      audit.name,
      codeql.name,
    ].map((context) => ({ context, integration_id: 15368 })),
    { context: "CodeQL", integration_id: 57789 },
  ]);
  expect(rulesets[0].bypass_actors).toEqual([]);
  expect(rulesets[0].rules).toContainEqual(expect.objectContaining({ type: "pull_request" }));
});
