import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

it("restricts publication to the exact stable release tag", () => {
  const dir = mkdtempSync(join(tmpdir(), "txveto-release-"));
  try {
    const event = join(dir, "event.json");
    const tag = `v${pkg.version}`;
    const valid = { tag_name: tag, prerelease: false };
    function check(ref: string, release?: object) {
      writeFileSync(event, JSON.stringify({ release }));
      return spawnSync(process.execPath, ["integration/check-release.mjs"], {
        env: {
          ...process.env,
          GITHUB_EVENT_PATH: event,
          GITHUB_REF: ref,
          GITHUB_EVENT_NAME: release ? "release" : "workflow_dispatch",
        },
      }).status;
    }
    const ref = `refs/tags/${tag}`;
    expect(check(ref, valid)).toBe(0);
    expect(check(ref)).toBe(0);
    expect(check("refs/heads/main")).toBe(1);
    expect(check(ref, { ...valid, prerelease: true })).toBe(1);
    expect(check(ref, { ...valid, tag_name: "v1.0.0-rc.1" })).toBe(1);
    expect(check("refs/tags/v0.2.0", valid)).toBe(1);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
