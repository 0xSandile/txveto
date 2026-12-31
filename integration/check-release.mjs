import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const { GITHUB_REF, GITHUB_EVENT_PATH, GITHUB_EVENT_NAME } = process.env;
const { release } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8"));
const tag = `v${version}`;
if (
  !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) ||
  GITHUB_REF !== `refs/tags/${tag}` ||
  (GITHUB_EVENT_NAME !== "workflow_dispatch" &&
    (GITHUB_EVENT_NAME !== "release" || release?.prerelease !== false || release?.tag_name !== tag))
) {
  throw new Error("Publishing requires a matching stable version tag");
}
