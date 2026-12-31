import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: { statements: 82, branches: 77, functions: 82, lines: 84 },
    },
    include: ["test/**/*.test.{ts,mjs}"],
  },
});
