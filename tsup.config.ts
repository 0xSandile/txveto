import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      "viem/index": "src/viem/index.ts",
      "proxy/index": "src/proxy/index.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: false,
    target: "node22",
    splitting: true,
  },
  {
    entry: {
      "cli/index": "src/cli/index.ts",
    },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    clean: false,
    target: "node22",
    splitting: false,
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
]);
