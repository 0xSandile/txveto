// The separate CodeQL findings check runs on PRs, not on pushes to main.
export const requiredJobs = ["verify (22)", "verify (24)", "Dependency audit", "CodeQL analysis"];
